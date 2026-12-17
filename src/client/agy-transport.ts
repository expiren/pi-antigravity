import { Buffer } from "node:buffer";
import * as net from "node:net";
import { PassThrough, Readable, Transform } from "node:stream";
import * as tls from "node:tls";
import { createGunzip } from "node:zlib";
import { antigravityEnv } from "../utils/util.js";
import { defaultUserAgent } from "./fingerprint.js";

const DEFAULT_HTTPS_PORT = 443;
const DEFAULT_HTTP_PROXY_PORT = 8080;
const DEFAULT_HTTPS_PROXY_PORT = 443;

// Per attempt. Measured response headers arrive within single-digit seconds for
// both Claude (1.4-3.1 s) and Gemini (about 3.7 s even before a 50-66 s think),
// because thinking streams after the headers. So this only catches an attempt
// that never starts answering.
export const DEFAULT_AGY_RESPONSE_HEADER_TIMEOUT_MS = 180_000;
// Max time the response body may stall (no bytes received) before the socket is
// destroyed. Streaming responses emit data far more frequently than this; a
// truly hung body would otherwise hold the socket open indefinitely.
export const DEFAULT_AGY_IDLE_TIMEOUT_MS = 180_000;

export type AgyTransportOptions = {
  /**
   * Maximum time to wait for the request to connect and receive HTTP response headers.
   * The response body/stream is not bounded by this timeout.
   */
  timeoutMs?: number;
  /**
   * Maximum time the response body may stall (no bytes) before the socket is
   * destroyed. Resets on every received chunk. Defaults to
   * DEFAULT_AGY_IDLE_TIMEOUT_MS.
   */
  idleTimeoutMs?: number;
  signal?: AbortSignal | null;
  onDebug?: (message: string) => void;
};

export type AgyTransportFn = (
  url: string,
  init?: RequestInit,
  options?: AgyTransportOptions,
) => Promise<Response>;

let agyTransportOverride: AgyTransportFn | undefined;

/** Test hook: override the v1internal transport for deterministic unit tests. */
export function _setAgyTransport(fn: AgyTransportFn | undefined): void {
  agyTransportOverride = fn;
}

/** Return the active v1internal transport override, if one is installed. */
export function getAgyTransportOverride(): AgyTransportFn | undefined {
  return agyTransportOverride;
}

type HeaderPair = readonly [string, string];

type ParsedResponseHead = {
  status: number;
  statusText: string;
  headers: Headers;
  chunked: boolean;
  gzip: boolean;
  contentLength?: number;
};

const TCP_KEEP_ALIVE_DELAY_MS = 15_000;

function configureConnectedSocket(socket: net.Socket): void {
  // Keep-alive + no-delay prevent silent NAT/ISP drops during long prefill/thinking waits.
  socket.setKeepAlive(true, TCP_KEEP_ALIVE_DELAY_MS);
  socket.setNoDelay(true);
}

function socketErrorWithContext(error: unknown, hostname: string, phase: string): Error {
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ECONNRESET" || /ECONNRESET/i.test(err.message)) {
    if (!err.message.includes(hostname)) {
      const wrapped = new Error(`${err.message} (${hostname} during ${phase})`, { cause: err });
      if (code) (wrapped as NodeJS.ErrnoException).code = code;
      return wrapped;
    }
  }
  return err;
}

function ignoreSocketError(): void {}

function safeDestroySocket(socket: net.Socket): void {
  // Keep a fallback error listener so late destroy/reset errors never escape as unhandled.
  if (socket.listenerCount("error") === 0) {
    socket.on("error", ignoreSocketError);
  }
  socket.destroy();
}

function abortErrorForSignal(signal?: AbortSignal | null): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("The operation was aborted", "AbortError");
}

function combineSignals(a?: AbortSignal | null, b?: AbortSignal | null): AbortSignal | undefined {
  if (a && b && a !== b) return AbortSignal.any([a, b]);
  return a ?? b ?? undefined;
}

function headersToRecord(headers?: RequestInit["headers"]): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;

  const normalized = new Headers(headers);
  normalized.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

function getHeader(headers: Record<string, string>, name: string): string | undefined {
  return headers[name.toLowerCase()];
}

function bodyToBuffer(body: RequestInit["body"]): Buffer {
  if (body == null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error("agy transport only supports string/byte request bodies");
}

export function buildAgyCliHeaderPairs(url: string, init: RequestInit = {}): HeaderPair[] {
  return agyCliHeaderPairs(new URL(url), init, bodyToBuffer(init.body).byteLength);
}

function agyCliHeaderPairs(parsedUrl: URL, init: RequestInit, bodyLength: number): HeaderPair[] {
  const headers = headersToRecord(init.headers);
  const host = parsedUrl.port ? `${parsedUrl.hostname}:${parsedUrl.port}` : parsedUrl.hostname;
  const userAgent =
    getHeader(headers, "User-Agent") ?? (antigravityEnv("USER_AGENT") || defaultUserAgent());
  const authorization = getHeader(headers, "Authorization");
  const contentType = getHeader(headers, "Content-Type") ?? "application/json";
  const acceptEncoding = getHeader(headers, "Accept-Encoding") ?? "gzip";

  const pairs: HeaderPair[] = [
    ["Host", host],
    ["User-Agent", userAgent],
    ["Content-Length", String(bodyLength)],
  ];

  if (authorization) {
    pairs.push(["Authorization", authorization]);
  }
  pairs.push(["Content-Type", contentType]);
  pairs.push(["Accept-Encoding", acceptEncoding]);

  return pairs;
}

function noProxyIncludes(hostname: string): boolean {
  const raw = process.env.NO_PROXY || process.env.no_proxy || "";
  if (!raw) return false;
  const host = hostname.toLowerCase();
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .some((entry) => {
      if (!entry) return false;
      if (entry === "*") return true;
      const withoutPort = entry.replace(/:\d+$/, "");
      if (withoutPort.startsWith(".")) return host.endsWith(withoutPort);
      return host === withoutPort || host.endsWith(`.${withoutPort}`);
    });
}

function getHttpsProxy(url: URL): URL | undefined {
  if (url.protocol !== "https:" || noProxyIncludes(url.hostname)) return undefined;
  const rawProxy = (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ""
  ).trim();
  if (!rawProxy) return undefined;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawProxy) ? rawProxy : `http://${rawProxy}`;
    return new URL(withScheme);
  } catch {
    return undefined;
  }
}

export class AgyResponseHeaderTimeoutError extends Error {}
export class AgyResponseIdleTimeoutError extends Error {}

function waitForHead(
  socket: net.Socket,
  timeoutMs: number,
  onTimeout: () => void,
  signal?: AbortSignal,
): Promise<{ head: string; leftover: Buffer }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy();
      reject(abortErrorForSignal(signal));
      return;
    }

    let buffer = Buffer.alloc(0);
    let settled = false;

    const cleanup = (finish: () => void) => {
      if (settled) return;
      settled = true;
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onClosed);
      socket.off("close", onClosed);
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timeout);
      finish();
    };

    const timeout = setTimeout(() => {
      onTimeout();
      cleanup(() =>
        reject(
          new AgyResponseHeaderTimeoutError(
            `Antigravity request timed out waiting for response headers after ${timeoutMs}ms`,
          ),
        ),
      );
    }, timeoutMs);

    const onAbort = () => {
      const error = abortErrorForSignal(signal);
      cleanup(() => {
        safeDestroySocket(socket);
        reject(error);
      });
    };
    const onError = (error: Error) => cleanup(() => reject(error));
    const onClosed = () =>
      cleanup(() => reject(new Error("Socket closed before response headers")));
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const marker = buffer.indexOf("\r\n\r\n");
      if (marker === -1) return;
      const head = buffer.subarray(0, marker).toString("latin1");
      const leftover = buffer.subarray(marker + 4);
      cleanup(() => resolve({ head, leftover }));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("end", onClosed);
    socket.once("close", onClosed);
  });
}

function sniServername(hostname: string): string | undefined {
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return net.isIP(bare) === 0 ? bare : undefined;
}

async function connectViaProxy(
  proxyUrl: URL,
  targetUrl: URL,
  timeoutMs: number,
  signal?: AbortSignal,
  onDebug?: (message: string) => void,
): Promise<tls.TLSSocket> {
  if (proxyUrl.protocol !== "http:" && proxyUrl.protocol !== "https:") {
    throw new Error(`Unsupported proxy protocol for Antigravity transport: ${proxyUrl.protocol}`);
  }

  const proxyHost =
    proxyUrl.hostname.startsWith("[") && proxyUrl.hostname.endsWith("]")
      ? proxyUrl.hostname.slice(1, -1)
      : proxyUrl.hostname;
  const proxyPort = Number(
    proxyUrl.port ||
      (proxyUrl.protocol === "https:" ? DEFAULT_HTTPS_PROXY_PORT : DEFAULT_HTTP_PROXY_PORT),
  );

  const proxySocket: net.Socket =
    proxyUrl.protocol === "https:"
      ? tls.connect({
          host: proxyHost,
          port: proxyPort,
          servername: sniServername(proxyUrl.hostname),
          ALPNProtocols: ["http/1.1"],
        })
      : net.connect({
          host: proxyHost,
          port: proxyPort,
        });

  const connectEvent = proxyUrl.protocol === "https:" ? "secureConnect" : "connect";

  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      proxySocket.destroy();
      reject(abortErrorForSignal(signal));
      return;
    }

    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      proxySocket.off(connectEvent, onConnect);
      proxySocket.off("error", onError);
      proxySocket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      configureConnectedSocket(proxySocket);
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Proxy socket closed before connect"));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const error = abortErrorForSignal(signal);
      cleanup();
      safeDestroySocket(proxySocket);
      reject(error);
    };
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      onDebug?.(`agy transport proxy connect timeout after ${timeoutMs}ms`);
      cleanup();
      safeDestroySocket(proxySocket);
      reject(
        new Error(`Antigravity request timed out connecting to HTTPS proxy after ${timeoutMs}ms`),
      );
    }, timeoutMs);

    proxySocket.once(connectEvent, onConnect);
    proxySocket.once("error", onError);
    proxySocket.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  const targetHost = targetUrl.hostname;
  const targetPort = Number(targetUrl.port || DEFAULT_HTTPS_PORT);
  const auth = proxyUrl.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString("base64")}\r\n`
    : "";

  proxySocket.write(
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
      `Host: ${targetHost}:${targetPort}\r\n` +
      auth +
      "\r\n",
  );

  const { head, leftover } = await waitForHead(
    proxySocket,
    timeoutMs,
    () => {
      onDebug?.(`agy transport proxy CONNECT response timeout after ${timeoutMs}ms`);
      proxySocket.destroy();
    },
    signal,
  );
  if (!/^HTTP\/1\.[01] 2\d\d\b/.test(head)) {
    proxySocket.destroy();
    throw new Error(`Proxy CONNECT failed: ${head.split("\r\n")[0] ?? "unknown"}`);
  }
  if (leftover.length > 0) {
    proxySocket.unshift(leftover);
  }

  return await new Promise<tls.TLSSocket>((resolve, reject) => {
    if (signal?.aborted) {
      proxySocket.destroy();
      reject(abortErrorForSignal(signal));
      return;
    }

    const tlsSocket = tls.connect({
      socket: proxySocket,
      servername: sniServername(targetHost),
      ALPNProtocols: ["http/1.1"],
    });

    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      tlsSocket.off("secureConnect", onSecureConnect);
      tlsSocket.off("error", onError);
      tlsSocket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onSecureConnect = () => {
      if (settled) return;
      settled = true;
      configureConnectedSocket(proxySocket);
      configureConnectedSocket(tlsSocket);
      cleanup();
      resolve(tlsSocket);
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Tunneled TLS socket closed during handshake"));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const error = abortErrorForSignal(signal);
      cleanup();
      safeDestroySocket(tlsSocket);
      safeDestroySocket(proxySocket);
      reject(error);
    };
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      onDebug?.(`agy transport proxy TLS handshake timeout after ${timeoutMs}ms`);
      cleanup();
      safeDestroySocket(tlsSocket);
      safeDestroySocket(proxySocket);
      reject(
        new Error(`Antigravity request timed out during proxy TLS handshake after ${timeoutMs}ms`),
      );
    }, timeoutMs);

    tlsSocket.once("secureConnect", onSecureConnect);
    tlsSocket.once("error", onError);
    tlsSocket.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function connectDirect(
  targetUrl: URL,
  timeoutMs: number,
  signal?: AbortSignal,
  onDebug?: (message: string) => void,
): Promise<tls.TLSSocket> {
  return await new Promise<tls.TLSSocket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorForSignal(signal));
      return;
    }

    const host =
      targetUrl.hostname.startsWith("[") && targetUrl.hostname.endsWith("]")
        ? targetUrl.hostname.slice(1, -1)
        : targetUrl.hostname;
    const socket = tls.connect({
      host,
      port: Number(targetUrl.port || DEFAULT_HTTPS_PORT),
      servername: sniServername(targetUrl.hostname),
      ALPNProtocols: ["http/1.1"],
    });

    let settled = false;
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("secureConnect", onSecureConnect);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const onSecureConnect = () => {
      if (settled) return;
      settled = true;
      configureConnectedSocket(socket);
      cleanup();
      resolve(socket);
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("TLS socket closed before secureConnect"));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const error = abortErrorForSignal(signal);
      cleanup();
      safeDestroySocket(socket);
      reject(error);
    };
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      onDebug?.(`agy transport TLS connect timeout after ${timeoutMs}ms`);
      cleanup();
      safeDestroySocket(socket);
      reject(new Error(`Antigravity request timed out connecting after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.once("secureConnect", onSecureConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function connectTls(
  targetUrl: URL,
  timeoutMs: number,
  signal?: AbortSignal,
  onDebug?: (message: string) => void,
): Promise<tls.TLSSocket> {
  const proxyUrl = getHttpsProxy(targetUrl);
  return proxyUrl
    ? await connectViaProxy(proxyUrl, targetUrl, timeoutMs, signal, onDebug)
    : await connectDirect(targetUrl, timeoutMs, signal, onDebug);
}

function serializeRequest(url: URL, init: RequestInit, body: Buffer): Buffer {
  const method = init.method ?? "POST";
  const path = `${url.pathname || "/"}${url.search}`;
  const headerLines = agyCliHeaderPairs(url, init, body.byteLength)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\r\n");
  const head = Buffer.from(`${method} ${path} HTTP/1.1\r\n${headerLines}\r\n\r\n`);

  return body.byteLength === 0 ? head : Buffer.concat([head, body]);
}

function parseResponseHead(head: string): ParsedResponseHead {
  const lines = head.split("\r\n");
  const statusLine = lines.shift() ?? "";
  const match = /^HTTP\/1\.[01]\s+(\d{3})\s*(.*)$/.exec(statusLine);
  if (!match) {
    throw new Error(`Invalid HTTP response: ${statusLine}`);
  }

  const headers = new Headers();
  let chunked = false;
  let gzip = false;
  let contentLength: number | undefined;
  for (const line of lines) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const key = line.slice(0, index);
    const value = line.slice(index + 1).trim();
    const lowerKey = key.toLowerCase();
    const lowerValue = value.toLowerCase();
    if (lowerKey === "transfer-encoding" && lowerValue.includes("chunked")) {
      chunked = true;
      continue;
    }
    if (lowerKey === "content-encoding" && lowerValue.includes("gzip")) {
      gzip = true;
      continue;
    }
    if (lowerKey === "content-length") {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        contentLength = parsed;
      }
    }
    headers.append(key, value);
  }

  // Drop content-length from the surfaced headers when gzip is set, since
  // the decoded body length differs from the wire length.
  if (gzip) {
    headers.delete("content-length");
  }

  return {
    status: Number(match[1]),
    statusText: match[2] ?? "",
    headers,
    chunked,
    gzip,
    contentLength,
  };
}

/** A body decoder that knows whether its HTTP framing has fully arrived. */
interface FramedBodyStream extends Transform {
  readonly complete: boolean;
}

export class ContentLengthStream extends Transform implements FramedBodyStream {
  private remaining: number;

  constructor(contentLength: number) {
    super();
    this.remaining = contentLength;
    // An empty body is complete at the headers: a keep-alive peer sends
    // nothing more, so waiting for socket EOF would never end it.
    if (this.remaining <= 0) this.push(null);
  }

  get complete(): boolean {
    return this.remaining <= 0;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.remaining <= 0) {
      callback();
      return;
    }
    if (chunk.length <= this.remaining) {
      this.remaining -= chunk.length;
      this.push(chunk);
    } else {
      // Emit only up to the declared length; discard any trailing bytes that
      // belong to the next keep-alive response.
      this.push(chunk.subarray(0, this.remaining));
      this.remaining = 0;
    }
    if (this.remaining <= 0) {
      this.push(null);
    }
    callback();
  }

  override _flush(callback: (error?: Error | null) => void): void {
    // The input ended before the declared length: the body is truncated and
    // must not be delivered as a complete one.
    callback(
      this.remaining > 0
        ? new Error("Antigravity response ended before its declared length")
        : null,
    );
  }
}

class ChunkedDecodeStream extends Transform implements FramedBodyStream {
  private buffer = Buffer.alloc(0);
  private finished = false;

  get complete(): boolean {
    return this.finished;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    // Bytes after the last chunk belong to the next keep-alive response.
    if (this.finished) {
      callback();
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    try {
      this.flushAvailableChunks();
      callback();
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  override _flush(callback: (error?: Error | null) => void): void {
    try {
      if (!this.finished) this.flushAvailableChunks();
      // Without the zero-size last chunk the body was cut off mid-transfer.
      callback(
        this.finished ? null : new Error("Antigravity response ended before its final chunk"),
      );
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private flushAvailableChunks(): void {
    while (true) {
      const lineEnd = this.buffer.indexOf("\r\n");
      if (lineEnd === -1) return;
      const sizeLine = this.buffer.subarray(0, lineEnd).toString("latin1");
      const sizeText = sizeLine.split(";", 1)[0]?.trim() ?? "";
      const size = Number.parseInt(sizeText, 16);
      if (!Number.isFinite(size)) {
        throw new Error(`Invalid chunk size: ${sizeLine}`);
      }
      if (size === 0) {
        // The last chunk is followed by optional trailer lines and one empty
        // line; the body is complete only once that empty line has arrived.
        if (this.buffer.indexOf("\r\n\r\n", lineEnd) === -1) return;
        this.finished = true;
        this.buffer = Buffer.alloc(0);
        this.push(null);
        return;
      }
      const chunkStart = lineEnd + 2;
      const chunkEnd = chunkStart + size;
      const nextOffset = chunkEnd + 2;
      if (this.buffer.length < nextOffset) return;
      this.push(this.buffer.subarray(chunkStart, chunkEnd));
      this.buffer = this.buffer.subarray(nextOffset);
    }
  }
}

/** The parts of a response head that decide how its body is read. */
export type AgyResponseFraming = Pick<ParsedResponseHead, "chunked" | "gzip" | "contentLength">;

/**
 * Turns the socket after the response head into the Web body. The body and
 * the socket share one lifetime: a socket error, a premature close, the idle
 * watchdog or caller abort errors the body, so a pending read rejects instead
 * of hanging; a finished, failed or cancelled body destroys the socket.
 * Exported for the transport tests, which drive it over plain sockets.
 */
export function buildResponseStream(
  socket: net.Socket,
  leftover: Buffer,
  head: AgyResponseFraming,
  signal?: AbortSignal | null,
  idleTimeoutMs?: number,
  onDebug?: (message: string) => void,
  hostname?: string,
): ReadableStream<Uint8Array> {
  const source = new PassThrough();
  const stages: Readable[] = [source];
  let framing: FramedBodyStream | undefined;
  let responseBody: Readable = source;
  if (head.chunked) {
    framing = new ChunkedDecodeStream();
  } else if (typeof head.contentLength === "number") {
    // Non-chunked with a known length: emit exactly contentLength bytes then
    // end, rather than reading until socket EOF (which over-reads on keep-alive
    // connections and never ends if the server keeps the socket open).
    framing = new ContentLengthStream(head.contentLength);
  }
  if (framing) {
    responseBody = responseBody.pipe(framing);
    stages.push(framing);
  }
  if (head.gzip) {
    responseBody = responseBody.pipe(createGunzip());
    stages.push(responseBody);
  }

  let framingEnded = false;
  framing?.once("end", () => {
    framingEnded = true;
  });
  const isFramingComplete = (): boolean => Boolean(framingEnded || framing?.complete);
  const contextualizeBodyError = (error: unknown): Error => {
    const err = error instanceof Error ? error : new Error(String(error));
    return hostname ? socketErrorWithContext(err, hostname, "response body") : err;
  };

  // If leftover already holds the full declared Content-Length (including 0) or
  // the complete chunked body, finish source immediately and close the socket
  // without piping so a trailing TCP RST cannot destroy already-received bytes.
  const hasCompleteContentLength =
    typeof head.contentLength === "number" && leftover.byteLength >= head.contentLength;
  let completedFromLeftover = false;
  if (hasCompleteContentLength) {
    const bodyBytes = leftover.subarray(0, head.contentLength);
    if (bodyBytes.length > 0) {
      source.write(bodyBytes);
    }
    source.end();
    safeDestroySocket(socket);
    completedFromLeftover = true;
  } else {
    if (leftover.length > 0) {
      source.write(leftover);
    }
    if (isFramingComplete()) {
      source.end();
      safeDestroySocket(socket);
      completedFromLeftover = true;
    } else if (socket.readableEnded) {
      source.end();
    } else {
      socket.pipe(source);
    }
  }

  let settled = false;
  let socketEnded = socket.readableEnded;
  let idleFailure: AgyResponseIdleTimeoutError | undefined;
  let pendingSocketError: Error | undefined;

  // Idle-read watchdog: if no body bytes arrive within idleTimeoutMs, fail the
  // body so a hung/stalled response can't hold the connection forever.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const armIdle = () => {
    if (completedFromLeftover || !idleTimeoutMs || idleTimeoutMs <= 0) return;
    clearIdle();
    idleTimer = setTimeout(() => {
      onDebug?.(`agy transport idle timeout after ${idleTimeoutMs}ms with no body data`);
      idleFailure = new AgyResponseIdleTimeoutError(
        "Antigravity response stalled: no body data within the limit",
      );
      // Stop receiving bytes but let the decoder drain what it already has.
      // Destroying the readable with an error also drops bytes queued for a
      // consumer that has not started reading yet.
      clearIdle();
      socket.off("data", armIdle);
      socket.unpipe(source);
      socket.destroy();
      source.end();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const abort = () => settle(abortErrorForSignal(signal));
  const onSocketEnd = () => {
    // EOF: the framing decoders now decide whether the body was complete.
    socketEnded = true;
  };
  const detachSocket = () => {
    clearIdle();
    socket.off("data", armIdle);
    socket.off("end", onSocketEnd);
    socket.off("close", onSocketClose);
    socket.unpipe(source);
    safeDestroySocket(socket);
  };
  const hasQueuedFramingBytes = (): boolean =>
    Boolean(
      framing &&
        (source.readableLength > 0 || source.writableLength > 0 || framing.writableLength > 0),
    );
  const onSocketClose = () => {
    if (settled || idleFailure || socketEnded) return;
    if (isFramingComplete()) {
      detachSocket();
      if (!source.writableEnded) source.end();
      return;
    }
    const closeError = new Error("Antigravity response connection closed before the body ended");
    if (hasQueuedFramingBytes()) {
      pendingSocketError = closeError;
      detachSocket();
      if (!source.writableEnded) source.end();
      return;
    }
    settle(closeError);
  };
  const onSocketError = (error: unknown) => {
    if (settled || idleFailure) return;
    if (isFramingComplete()) {
      onDebug?.(
        `agy transport ignoring trailing socket error after complete body${hostname ? ` from ${hostname}` : ""}: ${error instanceof Error ? error.message : String(error)}`,
      );
      detachSocket();
      if (!source.writableEnded) source.end();
      return;
    }
    const contextual = contextualizeBodyError(error);
    if (hasQueuedFramingBytes()) {
      pendingSocketError = contextual;
      detachSocket();
      if (!source.writableEnded) source.end();
      return;
    }
    onDebug?.(
      `agy transport response body error${hostname ? ` from ${hostname}` : ""}: ${contextual.message}`,
    );
    settle(contextual);
  };
  const onStageError = (error: unknown) => {
    if (!isFramingComplete() && pendingSocketError) {
      settle(pendingSocketError);
      return;
    }
    settle(error instanceof Error ? error : new Error(String(error)));
  };

  // Ends the body's ownership of the socket, once. With an error, the body is
  // errored with it so the reader sees the real cause.
  function settle(error?: Error): void {
    if (settled) return;
    settled = true;
    clearIdle();
    socket.off("data", armIdle);
    socket.off("end", onSocketEnd);
    socket.off("close", onSocketClose);
    signal?.removeEventListener("abort", abort);
    socket.unpipe(source);
    safeDestroySocket(socket);
    for (const stage of stages) {
      if (stage !== responseBody && !stage.destroyed) stage.destroy();
    }
    if (!responseBody.destroyed) {
      if (error) responseBody.destroy(error);
      else if (!responseBody.readableEnded) responseBody.destroy();
    }
  }

  if (!completedFromLeftover) {
    // The socket keeps this listener after settling: a late socket error must
    // never become an unhandled 'error' event.
    socket.on("error", onSocketError);
    socket.on("data", armIdle);
    socket.once("end", onSocketEnd);
    socket.once("close", onSocketClose);
  }
  for (const stage of stages) stage.on("error", onStageError);
  responseBody.once("end", () => settle());
  // A cancelled Web body destroys its Node stream without an end or error.
  responseBody.once("close", () => settle());
  armIdle();
  if (!completedFromLeftover && socket.destroyed && !socketEnded && !isFramingComplete()) {
    onSocketClose();
  } else if (signal?.aborted) {
    abort();
  } else {
    signal?.addEventListener("abort", abort, { once: true });
  }

  const body = Readable.toWeb(responseBody) as unknown as ReadableStream<Uint8Array>;
  const reader = body.getReader();
  return new ReadableStream(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (!next.done) {
            controller.enqueue(next.value);
            return;
          }
          if (idleFailure) throw idleFailure;
          controller.close();
        } catch (error) {
          controller.error(idleFailure ?? error);
        }
        reader.releaseLock();
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

export async function fetchWithAgyCliTransport(
  url: string,
  init: RequestInit = {},
  options: AgyTransportOptions = {},
): Promise<Response> {
  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== "https:") {
    throw new Error(`agy transport only supports https URLs: ${url}`);
  }

  const signal = combineSignals(options.signal, init.signal);
  if (signal?.aborted) {
    throw abortErrorForSignal(signal);
  }

  const body = bodyToBuffer(init.body);
  const requestBytes = serializeRequest(parsedUrl, init, body);
  const timeoutMs = options.timeoutMs ?? DEFAULT_AGY_RESPONSE_HEADER_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_AGY_IDLE_TIMEOUT_MS;
  options.onDebug?.(
    `agy transport connecting to ${parsedUrl.hostname} with header timeout ${timeoutMs}ms`,
  );
  const socket = await connectTls(parsedUrl, timeoutMs, signal, options.onDebug);

  let writeError: Error | undefined;
  const onEarlyError = (error: Error) => {
    writeError ??= socketErrorWithContext(error, parsedUrl.hostname, "request write");
    options.onDebug?.(
      `agy transport socket error during request write to ${parsedUrl.hostname}: ${writeError.message}`,
    );
  };
  socket.on("error", onEarlyError);
  try {
    if (signal?.aborted) {
      throw abortErrorForSignal(signal);
    }
    // Start waitForHead before writing so synchronous/immediate write errors cannot race past it.
    const headPromise = waitForHead(
      socket,
      timeoutMs,
      () => {
        options.onDebug?.(`agy transport response header timeout after ${timeoutMs}ms`);
        safeDestroySocket(socket);
      },
      signal,
    ).catch((err: unknown) => {
      const contextual = socketErrorWithContext(
        writeError ?? err,
        parsedUrl.hostname,
        "response header wait",
      );
      options.onDebug?.(
        `agy transport error waiting for headers from ${parsedUrl.hostname}: ${contextual.message}`,
      );
      throw contextual;
    });
    try {
      socket.write(requestBytes, (err) => {
        if (err && !writeError) onEarlyError(err);
      });
    } catch (err) {
      const thrown = socketErrorWithContext(err, parsedUrl.hostname, "request write");
      onEarlyError(thrown);
      void headPromise.catch(() => undefined);
      throw writeError ?? thrown;
    }
    if (writeError) {
      void headPromise.catch(() => undefined);
      throw writeError;
    }
    options.onDebug?.(`agy transport request dispatched (${requestBytes.byteLength} bytes)`);

    const { head, leftover } = await headPromise;
    socket.off("error", onEarlyError);
    const parsedHead = parseResponseHead(head);
    options.onDebug?.(
      `agy transport response headers received: ${parsedHead.status} ${parsedHead.statusText}`,
    );
    const bodyStream = buildResponseStream(
      socket,
      leftover,
      parsedHead,
      signal,
      idleTimeoutMs,
      options.onDebug,
      parsedUrl.hostname,
    );
    return new Response(bodyStream, {
      status: parsedHead.status,
      statusText: parsedHead.statusText,
      headers: parsedHead.headers,
    });
  } catch (error) {
    socket.off("error", onEarlyError);
    safeDestroySocket(socket);
    throw socketErrorWithContext(error, parsedUrl.hostname, "request");
  }
}

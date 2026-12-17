import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { getEventListeners } from "node:events";
import * as net from "node:net";
import * as tls from "node:tls";
import { gzipSync } from "node:zlib";
import {
  type AgyResponseFraming,
  AgyResponseHeaderTimeoutError,
  AgyResponseIdleTimeoutError,
  buildAgyCliHeaderPairs,
  buildResponseStream,
  ContentLengthStream,
  DEFAULT_AGY_IDLE_TIMEOUT_MS,
  DEFAULT_AGY_RESPONSE_HEADER_TIMEOUT_MS,
  fetchWithAgyCliTransport,
} from "../src/client/agy-transport.js";
import { defaultUserAgent } from "../src/client/fingerprint.js";

const EXPECTED_AGY_1528_HEADER_ORDER = [
  "Host",
  "User-Agent",
  "Content-Length",
  "Authorization",
  "Content-Type",
  "Accept-Encoding",
];

const savedProxyEnv = {
  HTTP_PROXY: process.env.HTTP_PROXY,
  http_proxy: process.env.http_proxy,
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  https_proxy: process.env.https_proxy,
  ALL_PROXY: process.env.ALL_PROXY,
  all_proxy: process.env.all_proxy,
  NO_PROXY: process.env.NO_PROXY,
  no_proxy: process.env.no_proxy,
};

function restoreProxyEnv(): void {
  for (const [key, value] of Object.entries(savedProxyEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function disableProxyEnv(): void {
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;
  process.env.NO_PROXY = "*";
  process.env.no_proxy = "*";
}

function setProxyEnv(port: number, key: "HTTPS_PROXY" | "HTTP_PROXY" = "HTTPS_PROXY"): void {
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  delete process.env.ALL_PROXY;
  delete process.env.all_proxy;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;
  process.env[key] = `http://127.0.0.1:${port}`;
}

type SocketProbe = {
  server: net.Server;
  accepted: Promise<net.Socket>;
  peerClosed: Promise<void>;
  getPeer(): net.Socket | undefined;
};

function createSocketProbe(
  onData: (socket: net.Socket, chunk: Buffer) => void = () => {},
): SocketProbe {
  let peer: net.Socket | undefined;
  let acceptPeer: (socket: net.Socket) => void;
  let markPeerClosed: () => void;
  const accepted = new Promise<net.Socket>((resolve) => {
    acceptPeer = resolve;
  });
  const peerClosed = new Promise<void>((resolve) => {
    markPeerClosed = resolve;
  });
  const server = net.createServer((socket) => {
    peer = socket;
    socket.on("data", (chunk) => onData(socket, chunk));
    socket.once("close", () => markPeerClosed());
    acceptPeer(socket);
  });
  return { server, accepted, peerClosed, getPeer: () => peer };
}

async function listen(server: net.Server, host: string): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

async function closeServer(server: net.Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

async function closeSocketProbe(probe: SocketProbe): Promise<void> {
  probe.getPeer()?.destroy();
  await closeServer(probe.server);
}

async function collect(stream: ContentLengthStream, inputs: Buffer[]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve) => stream.on("end", resolve));
  for (const input of inputs) stream.write(input);
  stream.end();
  await done;
  return Buffer.concat(chunks);
}

async function settledWithin(
  pending: Promise<unknown>,
  ms = 500,
): Promise<{ value: unknown } | { error: string } | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending.then(
        (value) => ({ value }),
        (error: unknown) => ({
          error: error instanceof Error ? error.name : String(error),
        }),
      ),
      new Promise<"pending">((resolve) => {
        timer = setTimeout(() => resolve("pending"), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function withBodyPeer(
  wire: string | Buffer,
  end: boolean,
  check: (peer: { client: net.Socket; peerClosed: Promise<void> }) => Promise<void>,
): Promise<void> {
  let markClosed!: () => void;
  const peerClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  let peer: net.Socket | undefined;
  const server = net.createServer((socket) => {
    peer = socket;
    socket.on("error", () => {});
    socket.once("close", () => markClosed());
    if (end) socket.end(wire);
    else if (wire.length > 0) socket.write(wire);
  });
  const port = await listen(server, "127.0.0.1");
  const client = net.connect({ host: "127.0.0.1", port });
  client.on("error", () => {});
  await new Promise<void>((resolve) => client.once("connect", resolve));
  try {
    await check({ client, peerClosed });
  } finally {
    client.destroy();
    peer?.destroy();
    await closeServer(server);
  }
}

describe("agy transport", () => {
  afterEach(() => {
    restoreProxyEnv();
  });

  it("has bounded default header and idle timeouts", () => {
    expect(DEFAULT_AGY_RESPONSE_HEADER_TIMEOUT_MS).toBe(180_000);
    expect(DEFAULT_AGY_IDLE_TIMEOUT_MS).toBe(180_000);
  });

  it("preserves the exact 6-header agy 1.5.28 wire order and strips extra headers", () => {
    const body = JSON.stringify({ request: { contents: [] } });
    const pairs = buildAgyCliHeaderPairs(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: {
          "Accept-Encoding": "gzip",
          "Content-Type": "application/json",
          Authorization: "Bearer token",
          "X-Goog-Api-Client": "should-be-dropped",
          "Client-Metadata": "should-be-dropped",
          Accept: "*/*",
          "x-extra-header": "should-be-dropped",
        },
        body,
      },
    );

    expect(pairs.map(([name]) => name)).toEqual(EXPECTED_AGY_1528_HEADER_ORDER);
    expect(pairs).toEqual([
      ["Host", "daily-cloudcode-pa.googleapis.com"],
      ["User-Agent", defaultUserAgent()],
      ["Content-Length", String(Buffer.byteLength(body))],
      ["Authorization", "Bearer token"],
      ["Content-Type", "application/json"],
      ["Accept-Encoding", "gzip"],
    ]);
  });

  it("writes HTTP/1.1 with exact 6-header wire framing and decodes gzip chunked SSE", async () => {
    disableProxyEnv();
    const ssePayload =
      `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "hello " }] } }] } })}\n\n` +
      `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "world" }] }, finishReason: "STOP" }] } })}\n\n` +
      "data: [DONE]\n\n";
    const compressed = gzipSync(Buffer.from(ssePayload, "utf8"));
    const chunkA = compressed.subarray(0, 12);
    const chunkB = compressed.subarray(12);

    let capturedRequestHead = "";
    let capturedRequestBody = "";
    const server = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const headEnd = buf.indexOf("\r\n\r\n");
        if (headEnd === -1) return;
        const headText = buf.subarray(0, headEnd).toString("latin1");
        const contentLenMatch = /Content-Length:\s*(\d+)/i.exec(headText);
        const expectedLen = contentLenMatch ? Number(contentLenMatch[1]) : 0;
        const bodyBuf = buf.subarray(headEnd + 4);
        if (bodyBuf.length < expectedLen) return;
        capturedRequestHead = headText;
        capturedRequestBody = bodyBuf.subarray(0, expectedLen).toString("utf8");

        socket.write(
          "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/event-stream\r\n" +
            "Content-Length: 9999\r\n" +
            "Content-Encoding: gzip\r\n" +
            "Transfer-Encoding: chunked\r\n" +
            "\r\n",
        );
        socket.write(`${chunkA.length.toString(16)}\r\n`);
        socket.write(chunkA);
        socket.write("\r\n");
        setTimeout(() => {
          socket.write(`${chunkB.length.toString(16)}\r\n`);
          socket.write(chunkB);
          socket.write("\r\n0\r\n\r\n");
        }, 10);
      });
    });

    const port = await listen(server, "127.0.0.1");
    let capturedTlsOptions: tls.ConnectionOptions | undefined;
    const connectSpy = spyOn(tls, "connect").mockImplementation(((
      options: tls.ConnectionOptions,
    ) => {
      capturedTlsOptions = options;
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.once("connect", () => sock.emit("secureConnect"));
      return sock as unknown as tls.TLSSocket;
    }) as typeof tls.connect);

    try {
      const reqBody = JSON.stringify({ hello: "world" });
      const res = await fetchWithAgyCliTransport(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer ya29.test",
            "Content-Type": "application/json",
            "Accept-Encoding": "gzip",
            Accept: "*/*",
            "X-Goog-Api-Client": "drop-me",
          },
          body: reqBody,
        },
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBeNull();
      const text = await res.text();
      expect(text).toBe(ssePayload);
      expect(capturedRequestBody).toBe(reqBody);
      expect(capturedTlsOptions).toMatchObject({
        servername: "daily-cloudcode-pa.googleapis.com",
        ALPNProtocols: ["http/1.1"],
      });

      const lines = capturedRequestHead.split("\r\n");
      expect(lines[0]).toBe("POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1");
      const headerNames = lines.slice(1).map((line) => line.split(":", 1)[0]);
      expect(headerNames).toEqual(EXPECTED_AGY_1528_HEADER_ORDER);
      expect(lines[1]).toBe("Host: daily-cloudcode-pa.googleapis.com");
      expect(lines[2]).toBe(`User-Agent: ${defaultUserAgent()}`);
      expect(lines[3]).toBe(`Content-Length: ${Buffer.byteLength(reqBody)}`);
      expect(lines[4]).toBe("Authorization: Bearer ya29.test");
      expect(lines[5]).toBe("Content-Type: application/json");
      expect(lines[6]).toBe("Accept-Encoding: gzip");
    } finally {
      connectSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("supports HTTP_PROXY and NO_PROXY routing", async () => {
    let connectLine = "";
    const probe = createSocketProbe((socket, chunk) => {
      connectLine += chunk.toString("latin1");
      if (connectLine.includes("\r\n\r\n")) {
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      }
    });
    const port = await listen(probe.server, "127.0.0.1");
    setProxyEnv(port, "HTTP_PROXY");

    try {
      await expect(
        fetchWithAgyCliTransport(
          "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
          { method: "POST", body: "{}" },
          { timeoutMs: 1_000 },
        ),
      ).rejects.toThrow(/Proxy CONNECT failed: HTTP\/1\.1 502/);
      expect(connectLine).toContain("CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1");
    } finally {
      await closeSocketProbe(probe);
    }
  });

  it("rejects immediately when signal is already aborted (both options.signal and init.signal)", async () => {
    const c1 = new AbortController();
    c1.abort();
    await expect(
      fetchWithAgyCliTransport("https://example.com/x", { method: "POST" }, { signal: c1.signal }),
    ).rejects.toThrow(/aborted/i);

    const c2 = new AbortController();
    c2.abort();
    await expect(
      fetchWithAgyCliTransport("https://example.com/x", { method: "POST", signal: c2.signal }),
    ).rejects.toThrow(/aborted/i);
  });

  it("destroys a direct TLS connection when aborted and leaks no abort listeners", async () => {
    const connect = spyOn(tls, "connect");
    disableProxyEnv();
    const probe = createSocketProbe();
    const port = await listen(probe.server, "localhost");
    const controller = new AbortController();
    const request = fetchWithAgyCliTransport(
      `https://localhost:${port}/v1internal:streamGenerateContent`,
      { method: "POST" },
      { signal: controller.signal, timeoutMs: 2_000 },
    );

    try {
      await probe.accepted;
      controller.abort();
      await expect(request).rejects.toThrow(/aborted/i);
      await probe.peerClosed;
      expect(connect.mock.calls[0]?.[0]).toMatchObject({
        ALPNProtocols: ["http/1.1"],
      });
      expect(getEventListeners(controller.signal, "abort").length).toBe(0);
    } finally {
      connect.mockRestore();
      await closeSocketProbe(probe);
    }
  });

  it("destroys a proxy connection when aborted before CONNECT responds", async () => {
    const probe = createSocketProbe();
    const port = await listen(probe.server, "127.0.0.1");
    setProxyEnv(port);
    const controller = new AbortController();
    const request = fetchWithAgyCliTransport(
      "https://example.com/v1internal:streamGenerateContent",
      { method: "POST" },
      { signal: controller.signal, timeoutMs: 2_000 },
    );

    try {
      await probe.accepted;
      controller.abort();
      await expect(request).rejects.toThrow(/aborted/i);
      await probe.peerClosed;
      expect(getEventListeners(controller.signal, "abort").length).toBe(0);
    } finally {
      await closeSocketProbe(probe);
    }
  });

  it("destroys a tunneled TLS connection when aborted during handshake", async () => {
    const connect = spyOn(tls, "connect");
    let connected = false;
    let markTunnelStarted: () => void;
    const tunnelStarted = new Promise<void>((resolve) => {
      markTunnelStarted = resolve;
    });
    const probe = createSocketProbe((socket) => {
      if (!connected) {
        connected = true;
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        return;
      }
      markTunnelStarted();
    });
    const port = await listen(probe.server, "127.0.0.1");
    setProxyEnv(port);
    const controller = new AbortController();
    const request = fetchWithAgyCliTransport(
      "https://example.com/v1internal:streamGenerateContent",
      { method: "POST" },
      { signal: controller.signal, timeoutMs: 2_000 },
    );

    try {
      await tunnelStarted;
      controller.abort();
      await expect(request).rejects.toThrow(/aborted/i);
      await probe.peerClosed;
      expect(connect.mock.calls[0]?.[0]).toMatchObject({
        ALPNProtocols: ["http/1.1"],
      });
    } finally {
      connect.mockRestore();
      await closeSocketProbe(probe);
    }
  });

  it("times out while waiting for response headers", async () => {
    const server = net.createServer((socket) => {
      socket.on("data", () => {
        // Accept the connection but never respond.
      });
    });
    const port = await listen(server, "127.0.0.1");
    setProxyEnv(port);

    const debugLines: string[] = [];
    try {
      const error = await fetchWithAgyCliTransport(
        "https://example.com/v1internal:streamGenerateContent",
        {
          method: "POST",
          body: JSON.stringify({ x: 1 }),
        },
        {
          timeoutMs: 20,
          onDebug: (line) => debugLines.push(line),
        },
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(AgyResponseHeaderTimeoutError);
      expect((error as Error).message).toBe(
        "Antigravity request timed out waiting for response headers after 20ms",
      );
      expect(
        debugLines.some((l) => l.includes("proxy CONNECT response timeout after 20ms")),
      ).toBe(true);
    } finally {
      await closeServer(server);
    }
  });

  it("rejects when the peer closes before response headers", async () => {
    const probe = createSocketProbe((socket) => {
      socket.end();
    });
    const port = await listen(probe.server, "127.0.0.1");
    setProxyEnv(port);
    const request = fetchWithAgyCliTransport(
      "https://example.com/v1internal:streamGenerateContent",
      { method: "POST", body: "{}" },
      { timeoutMs: 750 },
    ).catch((error: unknown) => error);

    try {
      const error = await request;
      await probe.peerClosed;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("Socket closed before response headers");
    } finally {
      await closeSocketProbe(probe);
    }
  });

  it("enables TCP keep-alive and disables Nagle on connected TLS sockets and attaches context on ECONNRESET", async () => {
    disableProxyEnv();
    const keepAliveCalls: Array<{ enable?: boolean; initialDelay?: number }> = [];
    const noDelayCalls: Array<{ noDelay?: boolean }> = [];
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 200 OK\r\n" +
            "Content-Length: 2\r\n" +
            "\r\n" +
            "ok",
        );
      });
    });
    const port = await listen(server, "127.0.0.1");
    let capturedTlsOptions: tls.ConnectionOptions | undefined;
    const connectSpy = spyOn(tls, "connect").mockImplementation(((
      options: tls.ConnectionOptions,
    ) => {
      capturedTlsOptions = options;
      const sock = net.connect({ host: "127.0.0.1", port });
      const origKeepAlive = sock.setKeepAlive.bind(sock);
      const origNoDelay = sock.setNoDelay.bind(sock);
      sock.setKeepAlive = ((enable?: boolean, initialDelay?: number) => {
        keepAliveCalls.push({ enable, initialDelay });
        return origKeepAlive(enable, initialDelay);
      }) as typeof sock.setKeepAlive;
      sock.setNoDelay = ((noDelay?: boolean) => {
        noDelayCalls.push({ noDelay });
        return origNoDelay(noDelay);
      }) as typeof sock.setNoDelay;
      sock.once("connect", () => sock.emit("secureConnect"));
      return sock as unknown as tls.TLSSocket;
    }) as typeof tls.connect);

    try {
      const res = await fetchWithAgyCliTransport(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        { method: "POST", body: "{}" },
      );
      expect(await res.text()).toBe("ok");
      expect(capturedTlsOptions?.ALPNProtocols).toEqual(["http/1.1"]);
      expect(keepAliveCalls).toEqual([{ enable: true, initialDelay: 15_000 }]);
      expect(noDelayCalls).toEqual([{ noDelay: true }]);
    } finally {
      connectSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("rejects cleanly with hostname context on ECONNRESET during header wait/write without unhandled error events", async () => {
    disableProxyEnv();
    const debugLines: string[] = [];
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => {
        socket.resetAndDestroy();
      });
    });
    const port = await listen(server, "127.0.0.1");
    const connectSpy = spyOn(tls, "connect").mockImplementation((() => {
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.once("connect", () => sock.emit("secureConnect"));
      return sock as unknown as tls.TLSSocket;
    }) as typeof tls.connect);

    try {
      const err = await fetchWithAgyCliTransport(
        "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        { method: "POST", body: "{}" },
        { timeoutMs: 2_000, onDebug: (line) => debugLines.push(line) },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).toMatch(/ECONNRESET|Socket closed before response headers/i);
      if (/ECONNRESET/i.test(message)) {
        expect(message).toContain("cloudcode-pa.googleapis.com");
      }
      expect(
        debugLines.some((l) => l.includes("cloudcode-pa.googleapis.com")),
      ).toBe(true);
    } finally {
      connectSpy.mockRestore();
      await closeServer(server);
    }
  });

  describe("ContentLengthStream", () => {
    it("emits exactly contentLength bytes and ends", async () => {
      const out = await collect(new ContentLengthStream(5), [Buffer.from("hello")]);
      expect(out.toString()).toBe("hello");
    });

    it("discards trailing bytes belonging to the next keep-alive response", async () => {
      const out = await collect(new ContentLengthStream(5), [
        Buffer.from("helloEXTRA_NEXT_RESPONSE"),
      ]);
      expect(out.toString()).toBe("hello");
    });

    it("reassembles a body split across chunks", async () => {
      const out = await collect(new ContentLengthStream(6), [
        Buffer.from("foo"),
        Buffer.from("bar"),
        Buffer.from("baz"),
      ]);
      expect(out.toString()).toBe("foobar");
    });

    it("rejects a body that ends before its declared length", async () => {
      const stream = new ContentLengthStream(9);
      const failed = new Promise<Error>((resolve) => stream.on("error", resolve));
      stream.on("data", () => {});
      stream.write(Buffer.from("abc"));
      stream.end();
      expect((await failed).message).toBe(
        "Antigravity response ended before its declared length",
      );
    });

    it("ends an empty body without waiting for more input", async () => {
      const stream = new ContentLengthStream(0);
      const ended = new Promise<void>((resolve) => stream.on("end", resolve));
      stream.resume();
      expect(await settledWithin(ended)).toEqual({ value: undefined });
    });
  });

  describe("response body lifetime", () => {
    const chunked: AgyResponseFraming = { chunked: true, gzip: false };
    const length = (contentLength: number): AgyResponseFraming => ({
      chunked: false,
      gzip: false,
      contentLength,
    });

    it("caller abort rejects a pending read and closes the peer", async () => {
      await withBodyPeer("", false, async ({ client, peerClosed }) => {
        const caller = new AbortController();
        const body = buildResponseStream(
          client,
          Buffer.alloc(0),
          chunked,
          caller.signal,
          30_000,
        );
        const read = settledWithin(new Response(body).text());
        caller.abort();
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined });
        expect(await read).toEqual({ error: "AbortError" });
      });
    });

    it("the idle watchdog rejects a pending read and closes the peer", async () => {
      await withBodyPeer("", false, async ({ client, peerClosed }) => {
        const body = buildResponseStream(client, Buffer.alloc(0), chunked, undefined, 40);
        const read = settledWithin(
          new Response(body).text().catch((err: unknown) => {
            expect(err).toBeInstanceOf(AgyResponseIdleTimeoutError);
            throw err;
          }),
        );
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined });
        expect(await read).toEqual({ error: "Error" });
      });
    });

    it("decodes gzipped fixed-length bodies", async () => {
      const gz = gzipSync(Buffer.from("hello-gzip", "utf8"));
      await withBodyPeer(gz, false, async ({ client, peerClosed }) => {
        const body = buildResponseStream(
          client,
          Buffer.alloc(0),
          { chunked: false, gzip: true, contentLength: gz.length },
          undefined,
          30_000,
        );
        expect(await settledWithin(new Response(body).text())).toEqual({ value: "hello-gzip" });
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined });
      });
    });

    for (const [label, wire, framing] of [
      ["a short fixed-length body", "abc", length(9)],
      ["a chunked body without its last chunk", "3\r\nabc\r\n", chunked],
      ["a chunked body cut inside a chunk", "9\r\nabc", chunked],
    ] as const) {
      it(`rejects ${label} at EOF`, async () => {
        await withBodyPeer(wire, true, async ({ client }) => {
          const body = buildResponseStream(client, Buffer.alloc(0), framing);
          expect(await settledWithin(new Response(body).text())).toEqual({
            error: "Error",
          });
        });
      });
    }

    for (const [label, wire, framing] of [
      ["fixed length", "abc", length(3)],
      ["chunked", "3\r\nabc\r\n0\r\n\r\n", chunked],
      ["chunked with a trailer", "3\r\nabc\r\n0\r\nX-Trailer: y\r\n\r\n", chunked],
    ] as const) {
      it(`completes a ${label} body on a keep-alive peer and closes it`, async () => {
        await withBodyPeer(wire, false, async ({ client, peerClosed }) => {
          const body = buildResponseStream(client, Buffer.alloc(0), framing, undefined, 30_000);
          expect(await settledWithin(new Response(body).text())).toEqual({
            value: "abc",
          });
          expect(await settledWithin(peerClosed)).toEqual({ value: undefined });
        });
      });
    }

    it("ends a zero content-length body without waiting for bytes", async () => {
      await withBodyPeer("", false, async ({ client }) => {
        const body = buildResponseStream(client, Buffer.alloc(0), length(0), undefined, 30_000);
        expect(await settledWithin(new Response(body).text())).toEqual({
          value: "",
        });
      });
    });

    it("a cancelled Web body closes the peer", async () => {
      await withBodyPeer("", false, async ({ client, peerClosed }) => {
        const body = buildResponseStream(client, Buffer.alloc(0), chunked, undefined, 30_000);
        expect(await settledWithin(body.cancel())).toEqual({ value: undefined });
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined });
      });
    });

    it("a decoder error before gunzip rejects the read instead of escaping", async () => {
      await withBodyPeer("zz\r\nabc\r\n", false, async ({ client, peerClosed }) => {
        const body = buildResponseStream(client, Buffer.alloc(0), {
          chunked: true,
          gzip: true,
        });
        expect(await settledWithin(new Response(body).text())).toEqual({
          error: "Error",
        });
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined });
      });
    });

    it("preserves complete Content-Length body in leftover when socket immediately resets", async () => {
      const payload = JSON.stringify({ error: { code: 403, message: "forbidden" } });
      await withBodyPeer("", false, async ({ client }) => {
        const body = buildResponseStream(
          client,
          Buffer.from(payload, "utf8"),
          length(Buffer.byteLength(payload)),
          undefined,
          30_000,
          undefined,
          "cloudcode-pa.googleapis.com",
        );
        const resetErr = new Error("read ECONNRESET");
        (resetErr as NodeJS.ErrnoException).code = "ECONNRESET";
        client.emit("error", resetErr);
        expect(await settledWithin(new Response(body).text())).toEqual({
          value: payload,
        });
      });
    });

    it("preserves complete chunked body when socket emits trailing ECONNRESET", async () => {
      const payload = JSON.stringify({ error: { code: 429, message: "quota" } });
      const chunk = `${Buffer.byteLength(payload).toString(16)}\r\n${payload}\r\n0\r\n\r\n`;
      await withBodyPeer("", false, async ({ client }) => {
        const body = buildResponseStream(
          client,
          Buffer.alloc(0),
          chunked,
          undefined,
          30_000,
          undefined,
          "cloudcode-pa.googleapis.com",
        );
        const textPromise = new Response(body).text();
        client.push(Buffer.from(chunk, "utf8"));
        await new Promise((resolve) => setImmediate(resolve));
        const resetErr = new Error("read ECONNRESET");
        (resetErr as NodeJS.ErrnoException).code = "ECONNRESET";
        client.emit("error", resetErr);
        expect(await settledWithin(textPromise)).toEqual({
          value: payload,
        });
      });
    });

    it("rejects genuinely incomplete body on ECONNRESET with hostname and response body context", async () => {
      await withBodyPeer("", false, async ({ client }) => {
        const body = buildResponseStream(
          client,
          Buffer.from("partial", "utf8"),
          length(50),
          undefined,
          30_000,
          undefined,
          "daily-cloudcode-pa.googleapis.com",
        );
        const resetErr = new Error("read ECONNRESET");
        (resetErr as NodeJS.ErrnoException).code = "ECONNRESET";
        setImmediate(() => {
          client.emit("error", resetErr);
        });
        let caught: unknown;
        try {
          await new Response(body).text();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toContain("ECONNRESET");
        expect((caught as Error).message).toContain("daily-cloudcode-pa.googleapis.com");
        expect((caught as Error).message).toContain("response body");
      });
    });
  });
});

import {
  fetchWithAgyCliTransport,
  getAgyTransportOverride,
  type AgyTransportOptions,
} from "../client/agy-transport.js";
import { antigravityEnv } from "./util.js";

/**
 * Node's built-in fetch keeps an idle socket for only 4 seconds unless the server
 * advertises a longer `Keep-Alive: timeout=`. The Cloud Code Assist endpoint sends no
 * such header, and interactive coding turns are almost always more than 4 seconds
 * apart, so without a dedicated pool every message pays a fresh DNS + TCP + TLS
 * handshake. A long-lived dispatcher removes that per-turn setup cost.
 *
 * The dispatcher is scoped to this provider's requests rather than installed with
 * `setGlobalDispatcher`, so it never changes HTTP behaviour for the rest of the host
 * process or for other extensions.
 *
 * Node 22+ global `fetch` cannot take an npm `undici.Agent` (handler mismatch).
 * Those runtimes already pool connections natively, so we skip the custom Agent.
 */
const KEEP_ALIVE_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_MAX_TIMEOUT_MS = 5 * 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const PREWARM_TIMEOUT_MS = 5_000;

/** `dispatcher` is an undici extension to RequestInit that Node's fetch honours. */
type DispatcherInit = RequestInit & { dispatcher?: unknown };

let dispatcherPromise: Promise<unknown> | undefined;
let prewarmStarted = false;

function hasProxyConfiguration(): boolean {
  return ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"].some(
    (name) => Boolean(process.env[name]?.trim()),
  );
}

async function getDispatcher(): Promise<unknown> {
  dispatcherPromise ??= (async () => {
    // Pi configures a proxy-aware global dispatcher. Passing a private Agent here
    // would bypass it and make Antigravity requests connect directly instead.
    if (antigravityEnv("NO_KEEPALIVE") === "1" || hasProxyConfiguration()) {
      return undefined;
    }
    const nodeMajor = Number(process.versions.node?.split(".")[0]);
    if (!Number.isNaN(nodeMajor) && nodeMajor >= 22) {
      return undefined;
    }
    try {
      const { Agent } = await import("undici");
      return new Agent({
        keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
        keepAliveMaxTimeout: KEEP_ALIVE_MAX_TIMEOUT_MS,
        connections: 8,
        connect: { timeout: CONNECT_TIMEOUT_MS },
        // HTTP/2 is opt-in: the endpoint negotiates it, but moving SSE onto h2 is a
        // transport change we do not want to force on every user.
        allowH2: antigravityEnv("HTTP2") === "1",
      });
    } catch {
      // undici unavailable — fall back to Node's default fetch behaviour.
      return undefined;
    }
  })();
  return dispatcherPromise;
}

const INITIAL_GLOBAL_FETCH = globalThis.fetch;
const OFFLINE_FETCH_SYMBOL = Symbol.for("pi-antigravity.offline-fetch");

function isV1InternalHttpsUrl(input: string | URL): boolean {
  try {
    const parsed = input instanceof URL ? input : new URL(input);
    return parsed.protocol === "https:" && parsed.pathname.includes("/v1internal:");
  } catch {
    return false;
  }
}

function isOfflineFetchGuard(fn: typeof globalThis.fetch): boolean {
  return Boolean((fn as unknown as Record<symbol, unknown>)[OFFLINE_FETCH_SYMBOL]);
}

function isLoopbackHost(input: string | URL): boolean {
  try {
    const parsed = input instanceof URL ? input : new URL(input);
    return ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Fetch bound to the raw HTTP/1.1 agy transport for `v1internal:*` calls, or
 * this provider's keep-alive connection pool for non-v1internal requests.
 */
export async function antigravityFetch(
  input: string | URL,
  init: RequestInit = {},
  transportOptions?: AgyTransportOptions,
): Promise<Response> {
  if (isV1InternalHttpsUrl(input)) {
    const urlString = input instanceof URL ? input.toString() : input;
    const override = getAgyTransportOverride();
    if (override) {
      return override(urlString, init, transportOptions);
    }
    if (globalThis.fetch !== INITIAL_GLOBAL_FETCH) {
      return globalThis.fetch(input, init);
    }
    if (isOfflineFetchGuard(globalThis.fetch) && !isLoopbackHost(input)) {
      return globalThis.fetch(input, init);
    }
    return fetchWithAgyCliTransport(urlString, init, transportOptions);
  }

  const dispatcher = await getDispatcher();
  if (!dispatcher) return fetch(input, init);
  return fetch(input, { ...init, dispatcher } as DispatcherInit);
}

/**
 * Open the TLS connection on the first Antigravity request so that turn does not
 * pay the handshake. Not called at extension load: an unauthenticated HEAD to the
 * endpoint can stall Node's event loop until connect timeout and freeze Pi startup.
 * Best-effort: failures are ignored. Subsequent calls are no-ops.
 */
export function prewarmConnection(url: string): void {
  if (antigravityEnv("NO_PREWARM") === "1") return;
  if (prewarmStarted) return;
  prewarmStarted = true;
  void (async () => {
    try {
      const res = await antigravityFetch(url, {
        method: "HEAD",
        signal: AbortSignal.timeout(PREWARM_TIMEOUT_MS),
      });
      // Release the socket back to the pool even though HEAD carries no body.
      await res.arrayBuffer();
    } catch {
      // Warm-up only; the real request will establish the connection instead.
    }
  })();
}

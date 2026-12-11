import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model, Tool } from "@earendil-works/pi-ai";
import {
  bootstrapSessionProjects,
  clearAccountSessionCache,
  getActiveApiKey,
  listAccounts,
  loadAccountStore,
  readAccountApiKeys,
  rolloverActiveAccount,
} from "../src/auth/accounts.js";
import {
  _setOAuthFetch,
  _setOAuthRetrySleep,
  getApiKey,
  OAuthRefreshError,
  refreshAntigravityToken,
} from "../src/auth/oauth.js";
import {
  _setAgyTransport,
  AGY_CLI_CHANGE_LIST,
  AGY_CLI_VERSION,
  antigravityHeaders,
  clearProjectCache,
  defaultUserAgent,
  fetchAvailableModelsCatalog,
  loadCodeAssistDetails,
  parseApiKey,
  resolveProjectId,
  stableProjectId,
  streamGenerateContent,
} from "../src/client/index.js";
import { HealthPoolError } from "../src/health/selection.js";
import { HealthStore } from "../src/health/store.js";
import { getModelEnum } from "../src/models/models.js";
import {
  AccountCredentialSource,
  PersistentCredentialSource,
  resolveAccountRoutingMode,
  resolveMaxStickyHops,
} from "../src/runtime/index.js";
import { buildRequest, streamAntigravity } from "../src/stream/stream.js";
import { AntigravityDashboardComponent, runAccountsDashboard } from "../src/ui/dashboard.js";
import { fetchAccountUsage } from "../src/usage/usage.js";
import { antigravityRequestEnvelope, clearSessionTrajectoryMap } from "../src/utils/util.js";

const testModel: Model<Api> = {
  id: "gemini-4-hydrogen",
  name: "Gemini 4 Hydrogen",
  provider: "antigravity",
  api: "antigravity-api",
  baseUrl: "https://daily-cloudcode-pa.googleapis.com",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
  contextWindow: 1_048_576,
  maxTokens: 262_144,
};

const readTool: Tool = {
  name: "read_file",
  description: "Read a file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
} as Tool;

describe("agy 1.5.28 wire alignment", () => {
  afterEach(() => {
    _setAgyTransport(undefined);
    clearProjectCache();
    clearSessionTrajectoryMap();
  });

  it("emits agy 1.5.28 User-Agent and zero non-agy headers", () => {
    expect(AGY_CLI_VERSION).toBe("1.5.28");
    expect(AGY_CLI_CHANGE_LIST).toBe("1040625269");
    expect(defaultUserAgent("win32", "x64")).toBe(
      "antigravity/cli/1.5.28 (aidev_client; os_type=windows; arch=amd64; cl=1040625269; auth_method=consumer)",
    );
    expect(defaultUserAgent("darwin", "arm64")).toBe(
      "antigravity/cli/1.5.28 (aidev_client; os_type=darwin; arch=arm64; cl=1040625269; auth_method=consumer)",
    );

    const headers = antigravityHeaders("tok-123");
    expect(Object.keys(headers).sort()).toEqual([
      "Accept-Encoding",
      "Authorization",
      "Content-Type",
      "User-Agent",
    ]);
    expect(headers["Accept-Encoding"]).toBe("gzip");
    expect(headers["X-Goog-Api-Client"]).toBeUndefined();
    expect(headers["Client-Metadata"]).toBeUndefined();
    expect(headers.Accept).toBeUndefined();
  });

  it("maps required model enums including hydrogen, flash-lite, and nano-banana-3", () => {
    expect(getModelEnum("gemini-4-hydrogen-low")).toBe("MODEL_PLACEHOLDER_M527");
    expect(getModelEnum("gemini-4-hydrogen-medium")).toBe("MODEL_PLACEHOLDER_M526");
    expect(getModelEnum("gemini-4-hydrogen-high")).toBe("MODEL_PLACEHOLDER_M525");
    expect(getModelEnum("gemini-4-hydrogen-xhigh")).toBe("MODEL_PLACEHOLDER_M528");
    expect(getModelEnum("gemini-3.5-flash-lite")).toBe("MODEL_PLACEHOLDER_M198");
    expect(getModelEnum("gemini-nano-banana-3")).toBe("MODEL_PLACEHOLDER_M470");
  });

  it("aligns top-level keys, request keys, toolConfig omission, and exact 10 alphabetical labels", () => {
    const context: Context = {
      systemPrompt: "Be concise.",
      tools: [readTool],
      messages: [{ role: "user", content: "Reply with OK.", timestamp: 1700000000000 }],
    };

    const req = buildRequest(
      testModel,
      context,
      "aicode-consumers",
      {
        reasoning: "medium",
        sessionId: "pi-session-xyz",
        toolChoice: "none",
        enabledCreditTypes: ["GOOGLE_ONE_AI"],
      },
      "gemini-4-hydrogen-medium",
    );

    expect(Object.keys(req)).toEqual([
      "project",
      "requestId",
      "request",
      "model",
      "userAgent",
      "requestType",
      "enabledCreditTypes",
    ]);
    expect(req.project).toBe("aicode-consumers");
    expect(req.model).toBe("gemini-4-hydrogen-medium");
    expect(req.userAgent).toBe("antigravity");
    expect(req.requestType).toBe("agent");
    expect(req.enabledCreditTypes).toEqual(["GOOGLE_ONE_AI"]);

    expect(Object.keys(req.request)).toEqual([
      "contents",
      "systemInstruction",
      "tools",
      "labels",
      "generationConfig",
      "sessionId",
    ]);
    expect(req.request.toolConfig).toBeUndefined();
    expect(req.request.systemInstruction?.role).toBe("user");
    expect(req.request.tools).toHaveLength(1);
    expect(req.request.tools?.[0]?.functionDeclarations.map((d) => d.name)).toEqual(["read_file"]);
    expect(req.request.sessionId).toMatch(/^-?\d+$/);

    const labels = req.request.labels!;
    expect(Object.keys(labels)).toEqual([
      "cascade_id",
      "last_step_index",
      "model_enum",
      "request_id",
      "root_cascade_id",
      "trajectory_id",
      "trajectory_source",
      "used_claude",
      "used_claude_conservative",
      "used_non_gemini_model",
    ]);
    expect(labels.cascade_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(labels.root_cascade_id).toBe(labels.cascade_id);
    expect(labels.trajectory_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(labels.last_step_index).toBe("0");
    expect(labels.model_enum).toBe("MODEL_PLACEHOLDER_M526");
    expect(labels.request_id).toBe(`${labels.trajectory_id}-0`);
    expect(labels.trajectory_source).toBe("CORTEX_TRAJECTORY_SOURCE_CLI");
    expect(labels.used_claude).toBe("false");
    expect(labels.used_claude_conservative).toBe("false");
    expect(labels.used_non_gemini_model).toBe("false");

    expect(req.requestId).toMatch(
      new RegExp(`^agent/${labels.cascade_id}/\\d+/${labels.trajectory_id}/1$`),
    );

    // Omitting enabledCreditTypes omits the property entirely from JSON.
    const withoutCredits = buildRequest(
      testModel,
      context,
      "aicode-consumers",
      { reasoning: "medium" },
      "gemini-4-hydrogen-medium",
    );
    expect("enabledCreditTypes" in withoutCredits).toBe(false);
    expect(Object.keys(withoutCredits)).toEqual([
      "project",
      "requestId",
      "request",
      "model",
      "userAgent",
      "requestType",
    ]);
  });

  it("keeps cascadeId, trajectoryId, and signed int64 sessionId stable across turns while advancing step/request_id", () => {
    const turn1: Context = {
      messages: [{ role: "user", content: "first", timestamp: 1700000000000 }],
    };
    const turn2: Context = {
      messages: [
        { role: "user", content: "first", timestamp: 1700000000000 },
        {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          api: "antigravity-api",
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 1700000001000,
        },
        { role: "user", content: "second", timestamp: 1700000002000 },
      ],
    };

    const req1 = buildRequest(testModel, turn1, "proj", {}, "gemini-4-hydrogen-low");
    const req2 = buildRequest(testModel, turn2, "proj", {}, "gemini-4-hydrogen-low");
    expect(req2.request.labels?.cascade_id).toBe(req1.request.labels?.cascade_id);
    expect(req2.request.labels?.root_cascade_id).toBe(req1.request.labels?.cascade_id);
    expect(req2.request.labels?.trajectory_id).toBe(req1.request.labels?.trajectory_id);
    expect(req2.request.sessionId).toBe(req1.request.sessionId);
    expect(req1.request.labels?.last_step_index).toBe("0");
    expect(req2.request.labels?.last_step_index).toBe("2");
    expect(req1.request.labels?.request_id).toBe(`${req1.request.labels?.trajectory_id}-0`);
    expect(req2.request.labels?.request_id).toBe(`${req2.request.labels?.trajectory_id}-1`);
    expect(req1.requestId.endsWith("/1")).toBe(true);
    expect(req2.requestId.endsWith("/3")).toBe(true);
  });

  it("sets used_claude, used_claude_conservative, and used_non_gemini_model for Claude models", () => {
    const env = antigravityRequestEnvelope("claude-opus-5-5", { isClaude: true, step: 1 });
    expect(env.labels.model_enum).toBe("MODEL_PLACEHOLDER_M538");
    expect(env.labels.used_claude).toBe("true");
    expect(env.labels.used_claude_conservative).toBe("true");
    expect(env.labels.used_non_gemini_model).toBe("true");
    expect(env.labels.trajectory_source).toBe("CORTEX_TRAJECTORY_SOURCE_CLI");
  });

  it("routes all v1internal calls through the injectable transport and honors paidTier.availableCredits", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    _setAgyTransport(async (url, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, headers, body });

      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({
          cloudaicompanionProject: "aicode-consumers",
          paidTier: {
            id: "g1-pro-tier",
            name: "Google AI Pro",
            availableCredits: [{ creditType: "GOOGLE_ONE_AI", minimumCreditAmountForUsage: "50" }],
          },
        });
      }
      if (url.endsWith(":fetchAvailableModels")) {
        return Response.json({
          models: {
            "gemini-4-hydrogen-low": {
              displayName: "Gemini 4 Hydrogen (Low)",
              model: "MODEL_PLACEHOLDER_M527",
            },
          },
        });
      }
      if (url.endsWith(":retrieveUserQuotaSummary")) {
        return Response.json({ groups: [] });
      }
      if (url.includes(":streamGenerateContent")) {
        return new Response(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
            },
          })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const assist = await loadCodeAssistDetails("tok-pro");
    expect(assist.projectId).toBe("aicode-consumers");
    expect(assist.enabledCreditTypes).toEqual(["GOOGLE_ONE_AI"]);

    await fetchAvailableModelsCatalog("tok-pro", "aicode-consumers");
    await fetchAccountUsage(JSON.stringify({ token: "tok-pro", projectId: "aicode-consumers" }));

    const result = await streamAntigravity(
      testModel,
      { messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }] },
      {
        apiKey: JSON.stringify({ token: "tok-pro", projectId: "aicode-consumers" }),
        reasoning: "low",
      },
    ).result();
    expect(result.stopReason).toBe("stop");

    const streamCall = calls.find((c) => c.url.includes(":streamGenerateContent"));
    expect(streamCall).toBeDefined();
    expect((streamCall!.body as Record<string, unknown>).enabledCreditTypes).toEqual([
      "GOOGLE_ONE_AI",
    ]);
    expect(streamCall!.headers.accept).toBeUndefined();

    await streamGenerateContent({
      apiKey: JSON.stringify({ token: "tok-free", projectId: "free-proj" }),
      model: "gemini-3.5-flash-lite",
      request: {
        contents: [{ role: "user", parts: [{ text: "search query" }] }],
        tools: [{ google_search: {} }],
      },
    });
    const searchCall = calls.filter((c) => c.url.includes(":streamGenerateContent")).at(-1)!;
    const searchBody = searchCall.body as Record<string, unknown>;
    expect(Object.keys(searchBody)).toEqual([
      "project",
      "requestId",
      "request",
      "model",
      "userAgent",
      "requestType",
    ]);
    const searchReq = searchBody.request as Record<string, unknown>;
    expect(Object.keys(searchReq)).toEqual(["contents", "tools", "labels", "sessionId"]);
    expect((searchReq.labels as Record<string, string>).model_enum).toBe("MODEL_PLACEHOLDER_M198");

    expect(
      calls.every((c) => c.headers.accept === undefined && c.headers["x-goog-api-client"] === undefined),
    ).toBe(true);
    expect(parseApiKey(JSON.stringify({ token: "t", projectId: "p" }))).toEqual({
      token: "t",
      projectId: "p",
    });
  });
});

describe("projectId reconciliation and persistence", () => {
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevProjectId = process.env.ANTIGRAVITY_PROJECT_ID;
  const prevNoAgyProjectId = process.env.NOAGY_PROJECT_ID;
  const prevBaseUrl = process.env.ANTIGRAVITY_BASE_URL;
  const tempDirs: string[] = [];

  function makeIsolatedStoreDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-antigravity-project-reconcile-"));
    tempDirs.push(dir);
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
    delete process.env.ANTIGRAVITY_PROJECT_ID;
    delete process.env.NOAGY_PROJECT_ID;
    return dir;
  }

  afterEach(() => {
    _setAgyTransport(undefined);
    _setOAuthFetch((...args) => globalThis.fetch(...args));
    clearProjectCache();
    clearAccountSessionCache();
    clearSessionTrajectoryMap();
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevProjectId === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
    else process.env.ANTIGRAVITY_PROJECT_ID = prevProjectId;
    if (prevNoAgyProjectId === undefined) delete process.env.NOAGY_PROJECT_ID;
    else process.env.NOAGY_PROJECT_ID = prevNoAgyProjectId;
    if (prevBaseUrl === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
    else process.env.ANTIGRAVITY_BASE_URL = prevBaseUrl;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("reconciles stale stored projectId on session bootstrap, persists it, and caches for the session", async () => {
    const dir = makeIsolatedStoreDir();
    writeFileSync(
      join(dir, "pi-antigravity.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "user@example.com",
        accounts: {
          "user@example.com": {
            accountId: "user@example.com",
            email: "user@example.com",
            access: "tok-stale",
            refresh: "ref-1",
            expires: Date.now() + 3_600_000,
            projectId: "parabolic-triumph-ghh41",
            addedAt: 1000,
            lastUsedAt: 2000,
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify({
        antigravity: {
          type: "oauth",
          email: "user@example.com",
          access: "tok-stale",
          refresh: "ref-1",
          expires: Date.now() + 3_600_000,
          projectId: "parabolic-triumph-ghh41",
        },
      }),
    );

    let loadCodeAssistCalls = 0;
    const streamProjects: unknown[] = [];
    _setAgyTransport(async (url, init) => {
      if (url.endsWith(":loadCodeAssist")) {
        loadCodeAssistCalls++;
        return Response.json({
          cloudaicompanionProject: "aicode-consumers",
          paidTier: {
            id: "g1-pro-tier",
            availableCredits: [{ creditType: "GOOGLE_ONE_AI" }],
          },
        });
      }
      if (url.includes(":streamGenerateContent")) {
        const parsed = JSON.parse(String(init?.body)) as { project?: unknown };
        streamProjects.push(parsed.project);
        return new Response(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
            },
          })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    await bootstrapSessionProjects();
    // Repeated session bootstraps reuse cached account details instead of repeating loadCodeAssist.
    await bootstrapSessionProjects();
    expect(loadCodeAssistCalls).toBe(1);

    const persistedStore = JSON.parse(readFileSync(join(dir, "pi-antigravity.json"), "utf8")) as {
      accounts: Record<string, { projectId?: string; enabledCreditTypes?: string[] }>;
    };
    expect(persistedStore.accounts["user@example.com"]?.projectId).toBe("aicode-consumers");
    expect(persistedStore.accounts["user@example.com"]?.enabledCreditTypes).toEqual([
      "GOOGLE_ONE_AI",
    ]);

    const persistedAuth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as {
      antigravity?: { projectId?: string };
    };
    expect(persistedAuth.antigravity?.projectId).toBe("aicode-consumers");

    const apiKey = await getActiveApiKey();
    expect(apiKey.projectId).toBe("aicode-consumers");
    expect(apiKey.projectIdIsFallback).toBeUndefined();
    expect(apiKey.enabledCreditTypes).toEqual(["GOOGLE_ONE_AI"]);

    await streamAntigravity(
      testModel,
      { messages: [{ role: "user", content: "Reply OK.", timestamp: Date.now() }] },
      { apiKey: JSON.stringify(apiKey), reasoning: "low" },
    ).result();
    expect(streamProjects).toEqual(["aicode-consumers"]);
    expect(loadCodeAssistCalls).toBe(1);
  });

  it("reconciles stale stored projectId from legacy antigravity-accounts.json on token refresh", async () => {
    const dir = makeIsolatedStoreDir();
    writeFileSync(
      join(dir, "antigravity-accounts.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "legacy@example.com",
        accounts: {
          "legacy@example.com": {
            accountId: "legacy@example.com",
            email: "legacy@example.com",
            access: "expired-access",
            refresh: "ref-legacy",
            expires: 0,
            projectId: "parabolic-triumph-ghh41",
            addedAt: 1000,
            lastUsedAt: 2000,
          },
        },
      }),
    );

    _setOAuthFetch(async () =>
      Response.json({
        access_token: "fresh-access",
        expires_in: 3600,
      }),
    );
    _setAgyTransport(async (url) => {
      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({
          cloudaicompanionProject: "aicode-consumers",
        });
      }
      return new Response("not found", { status: 404 });
    });

    const apiKey = await getActiveApiKey();
    expect(apiKey.token).toBe("fresh-access");
    expect(apiKey.projectId).toBe("aicode-consumers");

    const store = loadAccountStore();
    expect(store.accounts["legacy@example.com"]?.projectId).toBe("aicode-consumers");
    const disk = JSON.parse(readFileSync(join(dir, "pi-antigravity.json"), "utf8")) as {
      accounts: Record<string, { projectId?: string }>;
    };
    expect(disk.accounts["legacy@example.com"]?.projectId).toBe("aicode-consumers");
  });

  it("honors explicit ANTIGRAVITY_PROJECT_ID override over stored and discovered projects", async () => {
    const dir = makeIsolatedStoreDir();
    process.env.ANTIGRAVITY_PROJECT_ID = "explicit-env-project";
    writeFileSync(
      join(dir, "pi-antigravity.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "env@example.com",
        accounts: {
          "env@example.com": {
            accountId: "env@example.com",
            email: "env@example.com",
            access: "tok-env",
            refresh: "ref-env",
            expires: Date.now() + 3_600_000,
            projectId: "parabolic-triumph-ghh41",
            addedAt: 1000,
            lastUsedAt: 2000,
          },
        },
      }),
    );

    let loadCodeAssistCalls = 0;
    _setAgyTransport(async (url) => {
      if (url.endsWith(":loadCodeAssist")) {
        loadCodeAssistCalls++;
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      return new Response("not found", { status: 404 });
    });

    await bootstrapSessionProjects();
    expect(loadCodeAssistCalls).toBe(0);

    // Even direct loadCodeAssistDetails does not mutate stored projectId while override is set.
    await loadCodeAssistDetails("tok-env");
    const store = loadAccountStore();
    expect(store.accounts["env@example.com"]?.projectId).toBe("parabolic-triumph-ghh41");

    const apiKey = await getActiveApiKey();
    expect(apiKey.projectId).toBe("explicit-env-project");
    expect(
      resolveProjectId({
        token: "tok-env",
        warmedProject: "aicode-consumers",
        credentialProjectId: "parabolic-triumph-ghh41",
      }),
    ).toBe("explicit-env-project");
  });

  it("never persists synthetic fallback projectIds on transient loadCodeAssist errors, and reconciles once recovered", async () => {
    const dir = makeIsolatedStoreDir();
    const syntheticId = stableProjectId("transient@example.com");
    writeFileSync(
      join(dir, "pi-antigravity.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "transient@example.com",
        accounts: {
          "transient@example.com": {
            accountId: "transient@example.com",
            email: "transient@example.com",
            access: "expired-transient",
            refresh: "ref-transient",
            expires: 0,
            projectId: syntheticId,
            addedAt: 1000,
            lastUsedAt: 2000,
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify({
        antigravity: {
          type: "oauth",
          email: "transient@example.com",
          access: "expired-transient",
          refresh: "ref-transient",
          expires: 0,
          projectId: syntheticId,
        },
      }),
    );

    _setOAuthFetch(async () =>
      Response.json({
        access_token: "recovered-token",
        expires_in: 3600,
      }),
    );
    let failLoadCodeAssist = true;
    const sentProjects: unknown[] = [];
    _setAgyTransport(async (url, init) => {
      if (url.endsWith(":loadCodeAssist")) {
        if (failLoadCodeAssist) {
          return new Response("upstream unavailable", { status: 503 });
        }
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      if (url.includes(":streamGenerateContent")) {
        sentProjects.push((JSON.parse(String(init?.body)) as { project?: unknown }).project);
        return new Response(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
            },
          })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const refreshed = await refreshAntigravityToken({
      access: "expired-transient",
      refresh: "ref-transient",
      expires: 0,
      email: "transient@example.com",
      projectId: syntheticId,
    } as Parameters<typeof refreshAntigravityToken>[0]);
    expect(refreshed.projectId).toBeUndefined();

    // Even getApiKey still provides a deterministic in-memory fallback project without persisting it.
    const serializedKey = JSON.parse(getApiKey(refreshed)) as { projectId?: string };
    expect(serializedKey.projectId).toBe(syntheticId);

    const apiKey = await getActiveApiKey();
    expect(apiKey.projectId).toBe(syntheticId);
    expect(apiKey.projectIdIsFallback).toBe(true);

    const storeAfterTransient = JSON.parse(
      readFileSync(join(dir, "pi-antigravity.json"), "utf8"),
    ) as {
      accounts: Record<string, { projectId?: string }>;
    };
    expect(storeAfterTransient.accounts["transient@example.com"]?.projectId).toBeUndefined();
    const authAfterTransient = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as {
      antigravity?: { projectId?: string };
    };
    expect(authAfterTransient.antigravity?.projectId).toBeUndefined();

    // Once loadCodeAssist recovers, the fallback flag triggers server discovery on stream start.
    failLoadCodeAssist = false;
    await streamAntigravity(
      testModel,
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      {
        credentialSource: {
          current: async () => await getActiveApiKey(),
          rotate: async () => undefined,
        },
        reasoning: "low",
      },
    ).result();

    expect(sentProjects).toEqual(["aicode-consumers"]);
    const storeAfterRecovery = JSON.parse(
      readFileSync(join(dir, "pi-antigravity.json"), "utf8"),
    ) as {
      accounts: Record<string, { projectId?: string }>;
    };
    expect(storeAfterRecovery.accounts["transient@example.com"]?.projectId).toBe(
      "aicode-consumers",
    );
  });
});

describe("active-only readAccountApiKeys and dashboard preload prevention", () => {
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevProjectId = process.env.ANTIGRAVITY_PROJECT_ID;
  const prevNoAgyProjectId = process.env.NOAGY_PROJECT_ID;
  const prevBaseUrl = process.env.ANTIGRAVITY_BASE_URL;
  const tempDirs: string[] = [];

  function seedThreeExpiredAccounts() {
    const dir = mkdtempSync(join(tmpdir(), "pi-antigravity-active-only-"));
    tempDirs.push(dir);
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
    delete process.env.ANTIGRAVITY_PROJECT_ID;
    delete process.env.NOAGY_PROJECT_ID;

    writeFileSync(
      join(dir, "pi-antigravity.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "active@example.com",
        accounts: {
          "idle1@example.com": {
            accountId: "idle1@example.com",
            email: "idle1@example.com",
            access: "expired-idle1",
            refresh: "refresh-idle1",
            expires: 0,
            projectId: "proj-idle1",
            addedAt: 1000,
            lastUsedAt: 1000,
          },
          "active@example.com": {
            accountId: "active@example.com",
            email: "active@example.com",
            access: "expired-active",
            refresh: "refresh-active",
            expires: 0,
            projectId: "proj-active",
            addedAt: 2000,
            lastUsedAt: 2000,
          },
          "idle2@example.com": {
            accountId: "idle2@example.com",
            email: "idle2@example.com",
            access: "expired-idle2",
            refresh: "refresh-idle2",
            expires: 0,
            projectId: "proj-idle2",
            addedAt: 3000,
            lastUsedAt: 3000,
          },
        },
      }),
    );
    writeFileSync(join(dir, "auth.json"), JSON.stringify({}));
    return dir;
  }

  afterEach(() => {
    _setAgyTransport(undefined);
    _setOAuthFetch((...args) => globalThis.fetch(...args));
    clearProjectCache();
    clearAccountSessionCache();
    clearSessionTrajectoryMap();
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevProjectId === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
    else process.env.ANTIGRAVITY_PROJECT_ID = prevProjectId;
    if (prevNoAgyProjectId === undefined) delete process.env.NOAGY_PROJECT_ID;
    else process.env.NOAGY_PROJECT_ID = prevNoAgyProjectId;
    if (prevBaseUrl === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
    else process.env.ANTIGRAVITY_BASE_URL = prevBaseUrl;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("readAccountApiKeys() refreshes only the active account by default, supports explicit targets, and keeps listAccounts() offline", async () => {
    seedThreeExpiredAccounts();
    const oauthRefreshes: string[] = [];
    const loadCodeAssistTokens: string[] = [];

    _setOAuthFetch(async (_input, init) => {
      const body = String(init?.body ?? "");
      const match = /refresh_token=([^&]+)/.exec(body);
      const refresh = decodeURIComponent(match?.[1] ?? "unknown");
      oauthRefreshes.push(refresh);
      const who = refresh.replace("refresh-", "");
      return Response.json({
        access_token: `fresh-${who}`,
        expires_in: 3600,
      });
    });

    _setAgyTransport(async (url, init) => {
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (url.endsWith(":loadCodeAssist")) {
        loadCodeAssistTokens.push(token);
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      return new Response("not found", { status: 404 });
    });

    // listAccounts is strictly offline.
    const listed = listAccounts();
    expect(listed.map((a) => a.accountId)).toEqual([
      "idle1@example.com",
      "active@example.com",
      "idle2@example.com",
    ]);
    expect(oauthRefreshes).toEqual([]);
    expect(loadCodeAssistTokens).toEqual([]);

    // Default readAccountApiKeys() refreshes and probes only the 1 active account.
    const activeRows = await readAccountApiKeys();
    expect(activeRows.length).toBe(1);
    expect(activeRows[0]?.accountId).toBe("active@example.com");
    expect(activeRows[0]?.active).toBe(true);
    expect(oauthRefreshes).toEqual(["refresh-active"]);
    expect(loadCodeAssistTokens).toEqual(["fresh-active"]);

    // Explicit [targetId] refreshes only that 1 requested inactive account and keeps active unchanged.
    const targetedRows = await readAccountApiKeys(["idle2@example.com"]);
    expect(targetedRows.length).toBe(1);
    expect(targetedRows[0]?.accountId).toBe("idle2@example.com");
    expect(targetedRows[0]?.active).toBe(false);
    expect(oauthRefreshes).toEqual(["refresh-active", "refresh-idle2"]);
    expect(loadCodeAssistTokens).toEqual(["fresh-active", "fresh-idle2"]);
    expect(listAccounts().find((a) => a.active)?.accountId).toBe("active@example.com");
  });

  it("non-TUI/RPC dashboard lists all accounts but probes only the active account", async () => {
    seedThreeExpiredAccounts();
    const oauthRefreshes: string[] = [];
    const transportTokens: Array<{ endpoint: string; token: string }> = [];

    _setOAuthFetch(async (_input, init) => {
      const body = String(init?.body ?? "");
      const match = /refresh_token=([^&]+)/.exec(body);
      const refresh = decodeURIComponent(match?.[1] ?? "");
      oauthRefreshes.push(refresh);
      return Response.json({
        access_token: `fresh-${refresh.replace("refresh-", "")}`,
        expires_in: 3600,
      });
    });

    _setAgyTransport(async (url, init) => {
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      transportTokens.push({ endpoint: url.split("/v1internal:")[1] ?? url, token });
      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      if (url.endsWith(":retrieveUserQuotaSummary")) {
        return Response.json({ groups: [] });
      }
      if (url.endsWith(":fetchAvailableModels")) {
        return Response.json({
          models: {
            "gemini-4-hydrogen-low": {
              displayName: "Gemini 4 Hydrogen (Low)",
              quotaInfo: { remainingFraction: 0.9 },
            },
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const originalLog = console.log;
    const emitted: string[] = [];
    console.log = (...args: unknown[]) => {
      emitted.push(args.join(" "));
    };
    try {
      const rpcCtx = {
        hasUI: false,
        mode: "rpc",
      } as unknown as Parameters<typeof runAccountsDashboard>[0];
      await runAccountsDashboard(rpcCtx);
    } finally {
      console.log = originalLog;
    }

    expect(oauthRefreshes).toEqual(["refresh-active"]);
    expect(transportTokens.every((t) => t.token === "fresh-active")).toBe(true);
    const outText = emitted.join("\n");
    expect(outText).toContain("active");
    expect(outText).toContain("idle1");
    expect(outText).toContain("idle2");
    expect(outText).toContain("idle (not loaded)");
  });

  it("TUI dashboard loads only active account on open and loads an idle account only on explicit refresh", async () => {
    seedThreeExpiredAccounts();
    const oauthRefreshes: string[] = [];
    const quotaTokens: string[] = [];

    _setOAuthFetch(async (_input, init) => {
      const body = String(init?.body ?? "");
      const match = /refresh_token=([^&]+)/.exec(body);
      const refresh = decodeURIComponent(match?.[1] ?? "");
      oauthRefreshes.push(refresh);
      return Response.json({
        access_token: `fresh-${refresh.replace("refresh-", "")}`,
        expires_in: 3600,
      });
    });

    _setAgyTransport(async (url, init) => {
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      if (url.endsWith(":retrieveUserQuotaSummary")) {
        quotaTokens.push(token);
        return Response.json({ groups: [] });
      }
      if (url.endsWith(":fetchAvailableModels")) {
        return Response.json({
          models: {
            "gemini-4-hydrogen-low": {
              displayName: "Gemini 4 Hydrogen (Low)",
              quotaInfo: { remainingFraction: 0.8 },
            },
          },
        });
      }
      return new Response("not found", { status: 404 });
    });

    let component!: AntigravityDashboardComponent;
    let done!: (res: { action: "close" }) => void;
    let resolveOpened!: () => void;
    const opened = new Promise<void>((r) => {
      resolveOpened = r;
    });
    const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const listeners: Array<() => void> = [];
    const waitUntil = (pred: () => boolean) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (!pred()) return false;
          resolve();
          return true;
        };
        if (check()) return;
        listeners.push(() => {
          if (check()) {
            const idx = listeners.indexOf(check);
            if (idx >= 0) listeners.splice(idx, 1);
          }
        });
      });
    const notifyChanged = () => {
      for (const fn of [...listeners]) fn();
    };

    const tuiCtx = {
      hasUI: true,
      mode: "tui",
      ui: {
        custom: (factory: (...args: unknown[]) => AntigravityDashboardComponent) =>
          new Promise((resolve) => {
            done = resolve;
            component = factory(
              { requestRender: notifyChanged },
              plainTheme,
              {
                matches: (data: string, action: string) => {
                  if (action === "tui.select.up") return data === "\x1b[A";
                  if (action === "tui.select.down") return data === "\x1b[B";
                  return false;
                },
              },
              resolve,
            );
            const origUpdateUsage = component.updateRowUsage.bind(component);
            component.updateRowUsage = (...args) => {
              origUpdateUsage(...args);
              notifyChanged();
            };
            const origUpdateDoctor = component.updateDoctor.bind(component);
            component.updateDoctor = (...args) => {
              origUpdateDoctor(...args);
              notifyChanged();
            };
            resolveOpened();
          }),
      },
    } as unknown as Parameters<typeof runAccountsDashboard>[0];

    const running = runAccountsDashboard(tuiCtx, { initialTab: "accounts" });
    await opened;

    await waitUntil(() => quotaTokens.includes("fresh-active"));
    // Give microtasks a beat to confirm no background refresh for idle accounts started.
    await new Promise((r) => setTimeout(r, 20));
    expect(oauthRefreshes).toEqual(["refresh-active"]);
    expect(quotaTokens).toEqual(["fresh-active"]);

    const initialRender = component.render(120).join("\n");
    expect(initialRender).toContain("idle1");
    expect(initialRender).toContain("active");
    expect(initialRender).toContain("idle2");
    expect(initialRender).toContain("idle (not loaded)");

    // Explicitly move cursor from active (index 1) to idle2 (index 2) and press 'r' to refresh only idle2.
    component.handleInput("j");
    component.handleInput("r");
    await waitUntil(() => quotaTokens.includes("fresh-idle2"));
    expect(oauthRefreshes).toEqual(["refresh-active", "refresh-idle2"]);
    expect(quotaTokens).toEqual(["fresh-active", "fresh-idle2"]);

    done({ action: "close" });
    await running;
  });
});

describe("accountRouting modes and sticky-failover rollover", () => {
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevRouting = process.env.ANTIGRAVITY_ACCOUNT_ROUTING;
  const prevNoAgyRouting = process.env.NOAGY_ACCOUNT_ROUTING;
  const prevMaxHops = process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
  const prevNoAgyMaxHops = process.env.NOAGY_MAX_STICKY_HOPS;
  const prevProjectId = process.env.ANTIGRAVITY_PROJECT_ID;
  const prevNoAgyProjectId = process.env.NOAGY_PROJECT_ID;
  const prevBaseUrl = process.env.ANTIGRAVITY_BASE_URL;
  const tempDirs: string[] = [];

  type AccountSpec = {
    id: string;
    access?: string;
    refresh?: string;
    expires?: number;
    projectId?: string;
    addedAt?: number;
  };

  function seedAccountsStore(
    specs: AccountSpec[],
    activeAccountId = specs[0]?.id,
    extraSettings: Record<string, unknown> = {},
  ): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-antigravity-routing-mode-"));
    tempDirs.push(dir);
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
    delete process.env.ANTIGRAVITY_PROJECT_ID;
    delete process.env.NOAGY_PROJECT_ID;
    delete process.env.ANTIGRAVITY_ACCOUNT_ROUTING;
    delete process.env.NOAGY_ACCOUNT_ROUTING;
    delete process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
    delete process.env.NOAGY_MAX_STICKY_HOPS;

    const accounts = Object.fromEntries(
      specs.map((spec, idx) => [
        spec.id,
        {
          accountId: spec.id,
          email: spec.id,
          access: spec.access ?? `tok-${spec.id}`,
          refresh: spec.refresh ?? `ref-${spec.id}`,
          expires: spec.expires ?? Date.now() + 3_600_000,
          projectId: spec.projectId ?? `proj-${spec.id.split("@")[0]}`,
          addedAt: spec.addedAt ?? (idx + 1) * 1000,
          lastUsedAt: 1000,
        },
      ]),
    );
    writeFileSync(
      join(dir, "pi-antigravity.json"),
      JSON.stringify({
        version: 1,
        activeAccountId,
        accounts,
        ...extraSettings,
      }),
    );
    const active = activeAccountId ? accounts[activeAccountId] : undefined;
    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify(
        active
          ? {
              antigravity: {
                type: "oauth",
                email: active.email,
                access: active.access,
                refresh: active.refresh,
                expires: active.expires,
                projectId: active.projectId,
              },
            }
          : {},
      ),
    );
    return dir;
  }

  afterEach(() => {
    _setAgyTransport(undefined);
    _setOAuthFetch((...args) => globalThis.fetch(...args));
    _setOAuthRetrySleep(async () => {});
    clearProjectCache();
    clearAccountSessionCache();
    clearSessionTrajectoryMap();
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
    if (prevRouting === undefined) delete process.env.ANTIGRAVITY_ACCOUNT_ROUTING;
    else process.env.ANTIGRAVITY_ACCOUNT_ROUTING = prevRouting;
    if (prevNoAgyRouting === undefined) delete process.env.NOAGY_ACCOUNT_ROUTING;
    else process.env.NOAGY_ACCOUNT_ROUTING = prevNoAgyRouting;
    if (prevMaxHops === undefined) delete process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
    else process.env.ANTIGRAVITY_MAX_STICKY_HOPS = prevMaxHops;
    if (prevNoAgyMaxHops === undefined) delete process.env.NOAGY_MAX_STICKY_HOPS;
    else process.env.NOAGY_MAX_STICKY_HOPS = prevNoAgyMaxHops;
    if (prevProjectId === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
    else process.env.ANTIGRAVITY_PROJECT_ID = prevProjectId;
    if (prevNoAgyProjectId === undefined) delete process.env.NOAGY_PROJECT_ID;
    else process.env.NOAGY_PROJECT_ID = prevNoAgyProjectId;
    if (prevBaseUrl === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
    else process.env.ANTIGRAVITY_BASE_URL = prevBaseUrl;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("resolves accountRouting precedence (env -> pi-antigravity.json -> sticky-failover) and bounded sticky hops", () => {
    seedAccountsStore([{ id: "a@example.com" }]);
    expect(resolveAccountRoutingMode()).toBe("sticky-failover");
    expect(resolveMaxStickyHops()).toBe(2);

    const dir = seedAccountsStore([{ id: "a@example.com" }], "a@example.com", {
      accountRouting: "active-only",
    });
    expect(resolveAccountRoutingMode()).toBe("active-only");

    process.env.ANTIGRAVITY_ACCOUNT_ROUTING = "POOL";
    expect(resolveAccountRoutingMode()).toBe("pool");

    process.env.ANTIGRAVITY_ACCOUNT_ROUTING = "Sticky-Failover";
    expect(resolveAccountRoutingMode()).toBe("sticky-failover");

    // Invalid env falls back cleanly to sticky-failover.
    process.env.ANTIGRAVITY_ACCOUNT_ROUTING = "invalid-mode";
    expect(resolveAccountRoutingMode()).toBe("sticky-failover");

    delete process.env.ANTIGRAVITY_ACCOUNT_ROUTING;
    writeFileSync(
      join(dir, "pi-antigravity.json"),
      JSON.stringify({ version: 1, accountRouting: "invalid", accounts: {} }),
    );
    expect(resolveAccountRoutingMode()).toBe("sticky-failover");

    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "4";
    expect(resolveMaxStickyHops()).toBe(4);
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "99";
    expect(resolveMaxStickyHops()).toBe(5);
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "0";
    expect(resolveMaxStickyHops()).toBe(1);
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "bad";
    expect(resolveMaxStickyHops()).toBe(2);
  });

  it("sticky-failover pins parallel subagents to the active account with no reservation splitting or idle refreshes", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
        { id: "c@example.com", access: "expired-c", refresh: "ref-c", expires: 0 },
      ],
      "a@example.com",
    );

    const oauthCalls: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      oauthCalls.push(String(init?.body ?? ""));
      return new Response("unexpected refresh", { status: 500 });
    });

    const store = new HealthStore(join(dir, "antigravity-account-health.json"));
    const s1 = new PersistentCredentialSource("gemini-4-hydrogen-low", store);
    const s2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store);
    const s3 = new PersistentCredentialSource("gemini-4-hydrogen-low", store);

    const [k1, k2, k3] = await Promise.all([s1.current(), s2.current(), s3.current()]);
    expect([k1.token, k2.token, k3.token]).toEqual(["tok-a", "tok-a", "tok-a"]);
    expect(oauthCalls).toEqual([]);
    expect(Object.keys(store.snapshot().reservations)).toEqual([]);
  }, 15_000);

  it("sticky-failover does NOT roll over or wake idle accounts on transient 429, 5xx, or timeouts", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
        { id: "c@example.com", access: "expired-c", refresh: "ref-c", expires: 0 },
      ],
      "a@example.com",
    );

    const oauthCalls: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      oauthCalls.push(String(init?.body ?? ""));
      return Response.json({ access_token: "fresh-b", expires_in: 3600 });
    });

    let now = Date.now() - 1_000_000;
    const store = new HealthStore(join(dir, "antigravity-account-health.json"), {
      now: () => now,
    });
    const s1 = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    await s1.current();
    const canRetryTransient = await s1.failed({
      runtimeModel: "gemini-4-hydrogen-low",
      projectId: "proj-a",
      status: 429,
      body: "Rate limit exceeded per minute",
    });
    expect(canRetryTransient).toBe(false);
    expect(await s1.rotate(new Set(["tok-a"]))).toBeUndefined();

    // During A's transient cooldown, s2 stays pinned (HealthPoolError cooldown) without waking B/C.
    const s2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    await expect(s2.current()).rejects.toThrow(HealthPoolError);
    expect(oauthCalls).toEqual([]);

    now += 61_000;
    expect((await s2.current()).token).toBe("tok-a");
    const canRetryGeneric = await s2.failed({
      runtimeModel: "gemini-4-hydrogen-low",
      projectId: "proj-a",
      status: 429,
      body: "Resource has been exhausted (e.g. check quota).",
    });
    expect(canRetryGeneric).toBe(false);
    expect(await s2.rotate(new Set(["tok-a"]))).toBeUndefined();

    const acctSource = new AccountCredentialSource();
    await acctSource.current();
    expect(
      await acctSource.failed({
        runtimeModel: "gemini-4-hydrogen-low",
        projectId: "proj-a",
        status: 429,
        body: "Rate limit exceeded per minute",
      }),
    ).toBe(false);
    expect(await acctSource.rotate(new Set(["tok-a"]))).toBeUndefined();

    expect(oauthCalls).toEqual([]);
    expect(loadAccountStore().activeAccountId).toBe("a@example.com");

    // End-to-end streamAntigravity also stays pinned on transient 429 without waking B/C.
    const seenTokens: string[] = [];
    _setAgyTransport(async (_url, init) => {
      const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      seenTokens.push(tok);
      return new Response("Rate limit exceeded per minute", { status: 429 });
    });

    const errResult = await streamAntigravity(
      testModel,
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      { credentialSource: new AccountCredentialSource(), reasoning: "low" },
    ).result();
    expect(errResult.stopReason).toBe("error");
    expect(seenTokens).toEqual(["tok-a"]);
    expect(oauthCalls).toEqual([]);
    expect(loadAccountStore().activeAccountId).toBe("a@example.com");
  }, 15_000);

  it("sticky-failover coalesces 3 concurrent hard-quota rollovers into 1 switch A -> B leaving C untouched", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
        { id: "c@example.com", access: "expired-c", refresh: "ref-c", expires: 0 },
      ],
      "a@example.com",
    );

    const refreshedTokens: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      const body = String(init?.body ?? "");
      const match = /refresh_token=([^&]+)/.exec(body);
      const ref = decodeURIComponent(match?.[1] ?? "");
      refreshedTokens.push(ref);
      // Small async yield ensures all 3 concurrent subagents overlap mid-rollover.
      await new Promise((r) => setTimeout(r, 15));
      return Response.json({
        access_token: `fresh-${ref.replace("ref-", "")}`,
        expires_in: 3600,
      });
    });

    const seenStreamTokens: string[] = [];
    _setAgyTransport(async (url, init) => {
      const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      if (url.includes(":streamGenerateContent")) {
        seenStreamTokens.push(tok);
        if (tok === "tok-a") {
          return new Response("Individual quota reached. Resets in 4h.", { status: 429 });
        }
        return new Response(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { parts: [{ text: `ok-from-${tok}` }] }, finishReason: "STOP" }],
            },
          })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const results = await Promise.all([
      streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "subagent 1", timestamp: Date.now() }] },
        { credentialSource: new AccountCredentialSource(), reasoning: "low" },
      ).result(),
      streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "subagent 2", timestamp: Date.now() }] },
        { credentialSource: new AccountCredentialSource(), reasoning: "low" },
      ).result(),
      streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "subagent 3", timestamp: Date.now() }] },
        { credentialSource: new AccountCredentialSource(), reasoning: "low" },
      ).result(),
    ]);

    for (const res of results) {
      expect(res.stopReason).toBe("stop");
    }
    // Exactly 1 rollover A -> B happened (B refreshed once, C never refreshed or touched).
    expect(refreshedTokens).toEqual(["ref-b"]);
    expect(seenStreamTokens.filter((t) => t === "tok-a").length).toBe(3);
    expect(seenStreamTokens.filter((t) => t === "fresh-b").length).toBe(3);
    expect(seenStreamTokens.some((t) => t.includes("c"))).toBe(false);

    const diskStore = JSON.parse(readFileSync(join(dir, "pi-antigravity.json"), "utf8")) as {
      activeAccountId?: string;
    };
    expect(diskStore.activeAccountId).toBe("b@example.com");
    const diskAuth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as {
      antigravity?: { email?: string; access?: string };
    };
    expect(diskAuth.antigravity?.email).toBe("b@example.com");
    expect(diskAuth.antigravity?.access).toBe("fresh-b");

    // A late follower still referencing fromAccountId="a@example.com" adopts B without switching to C.
    const lateAdopted = await rolloverActiveAccount("a@example.com");
    expect(lateAdopted?.token).toBe("fresh-b");
    expect(loadAccountStore().activeAccountId).toBe("b@example.com");
    expect(refreshedTokens).toEqual(["ref-b"]);
  }, 20_000);

  it("sticky-failover enforces ANTIGRAVITY_MAX_STICKY_HOPS cap on multi-failure cascade", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "tok-b", refresh: "ref-b" },
        { id: "c@example.com", access: "tok-c", refresh: "ref-c" },
        { id: "d@example.com", access: "expired-d", refresh: "ref-d", expires: 0 },
      ],
      "a@example.com",
    );
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "2";

    const refreshedRefs: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      refreshedRefs.push(String(init?.body ?? ""));
      return new Response("unexpected refresh", { status: 500 });
    });

    const attemptedTokens: string[] = [];
    _setAgyTransport(async (url, init) => {
      const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (url.includes(":streamGenerateContent")) {
        attemptedTokens.push(tok);
        return new Response("Your account is not eligible for Gemini Code Assist at this time.", {
          status: 403,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const res = await streamAntigravity(
      testModel,
      { messages: [{ role: "user", content: "cascade", timestamp: Date.now() }] },
      { credentialSource: new AccountCredentialSource(), reasoning: "low" },
    ).result();

    expect(res.stopReason).toBe("error");
    // Initial A + hop 1 (B) + hop 2 (C) = 3 attempts; D must never be touched or refreshed.
    expect(attemptedTokens).toEqual(["tok-a", "tok-b", "tok-c"]);
    expect(refreshedRefs).toEqual([]);
    expect(loadAccountStore().accounts["d@example.com"]?.access).toBe("expired-d");
    const storeSnapshot = new HealthStore(join(dir, "antigravity-account-health.json")).snapshot();
    expect(Object.keys(storeSnapshot.reservations)).toEqual([]);
  }, 15_000);

  it("sticky-failover recovers once from permanent invalid_grant OAuthRefreshError without skipping transient OAuth errors", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "expired-a", refresh: "ref-a", expires: 0 },
        { id: "b@example.com", access: "tok-b", refresh: "ref-b" },
        { id: "c@example.com", access: "expired-c", refresh: "ref-c", expires: 0 },
      ],
      "a@example.com",
    );

    const refreshBodies: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      const body = String(init?.body ?? "");
      refreshBodies.push(body);
      if (body.includes("ref-a")) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return Response.json({ access_token: "fresh-other", expires_in: 3600 });
    });

    const source = new PersistentCredentialSource(
      "gemini-4-hydrogen-low",
      new HealthStore(join(dir, "antigravity-account-health.json")),
    );
    const key = await source.current();
    expect(key.token).toBe("tok-b");
    expect(refreshBodies.length).toBe(1);
    expect(loadAccountStore().activeAccountId).toBe("b@example.com");

    // Transient 500 OAuth error in sticky-failover must NOT roll over to C.
    writeFileSync(
      join(dir, "pi-antigravity.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "b@example.com",
        accounts: {
          "b@example.com": {
            accountId: "b@example.com",
            email: "b@example.com",
            access: "expired-b",
            refresh: "ref-b",
            expires: 0,
            projectId: "proj-b",
            addedAt: 2000,
            lastUsedAt: 2000,
          },
          "c@example.com": {
            accountId: "c@example.com",
            email: "c@example.com",
            access: "expired-c",
            refresh: "ref-c",
            expires: 0,
            projectId: "proj-c",
            addedAt: 3000,
            lastUsedAt: 3000,
          },
        },
      }),
    );
    refreshBodies.length = 0;
    _setOAuthFetch(async (_input, init) => {
      refreshBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ error: "internal_failure" }), { status: 500 });
    });

    const transientSource = new PersistentCredentialSource(
      "gemini-4-hydrogen-low",
      new HealthStore(join(dir, "antigravity-account-health.json")),
    );
    let transientErr: unknown;
    try {
      await transientSource.current();
    } catch (err) {
      transientErr = err;
    }
    expect(transientErr instanceof OAuthRefreshError && transientErr.retryable).toBe(true);
    expect(refreshBodies.every((b) => b.includes("ref-b"))).toBe(true);
    expect(loadAccountStore().activeAccountId).toBe("b@example.com");
  }, 15_000);

  it("active-only mode never rotates or refreshes idle accounts even on hard quota or permanent auth failure", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
        { id: "c@example.com", access: "expired-c", refresh: "ref-c", expires: 0 },
      ],
      "a@example.com",
      { accountRouting: "active-only" },
    );

    const oauthCalls: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      oauthCalls.push(String(init?.body ?? ""));
      return Response.json({ access_token: "unexpected", expires_in: 3600 });
    });

    const store = new HealthStore(join(dir, "antigravity-account-health.json"));
    const s1 = new PersistentCredentialSource("gemini-4-hydrogen-low", store);
    const s2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store);
    expect((await Promise.all([s1.current(), s2.current()])).map((k) => k.token)).toEqual([
      "tok-a",
      "tok-a",
    ]);

    expect(
      await s1.failed({
        runtimeModel: "gemini-4-hydrogen-low",
        projectId: "proj-a",
        status: 429,
        body: "Individual quota reached. Resets in 4h.",
      }),
    ).toBe(false);
    expect(await s1.rotate(new Set(["tok-a"]))).toBeUndefined();

    const acctSource = new AccountCredentialSource();
    await acctSource.current();
    expect(
      await acctSource.failed({
        runtimeModel: "gemini-4-hydrogen-low",
        projectId: "proj-a",
        status: 429,
        body: "Individual quota reached. Resets in 4h.",
      }),
    ).toBe(false);
    expect(await acctSource.rotate(new Set(["tok-a"]))).toBeUndefined();

    expect(oauthCalls).toEqual([]);
    expect(loadAccountStore().activeAccountId).toBe("a@example.com");
  }, 15_000);

  it("pool opt-in restores concurrent reservation splitting and multi-account failover", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "tok-b", refresh: "ref-b" },
        { id: "c@example.com", access: "tok-c", refresh: "ref-c" },
      ],
      "a@example.com",
    );
    process.env.ANTIGRAVITY_ACCOUNT_ROUTING = "pool";

    const store = new HealthStore(join(dir, "antigravity-account-health.json"));
    const [k1, k2, k3] = await Promise.all([
      new PersistentCredentialSource("gemini-4-hydrogen-low", store).current(),
      new PersistentCredentialSource("gemini-4-hydrogen-low", store).current(),
      new PersistentCredentialSource("gemini-4-hydrogen-low", store).current(),
    ]);
    expect(new Set([k1.token, k2.token, k3.token]).size).toBe(3);
    expect(Object.keys(store.snapshot().reservations).length).toBe(3);
  }, 15_000);
});

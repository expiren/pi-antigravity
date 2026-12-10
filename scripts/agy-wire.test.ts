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
} from "../src/auth/accounts.js";
import { _setOAuthFetch, getApiKey, refreshAntigravityToken } from "../src/auth/oauth.js";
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
import { getModelEnum } from "../src/models/models.js";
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

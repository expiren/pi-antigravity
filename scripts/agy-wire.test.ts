import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Context, Model, Tool } from "@earendil-works/pi-ai";
import {
  activateAccount,
  bootstrapSessionProjects,
  clearAccountSessionCache,
  getActiveApiKey,
  listAccounts,
  loadAccountStore,
  readAccountApiKeys,
  removeAccount,
  rolloverActiveAccount,
} from "../src/auth/accounts.js";
import { loadQuarantineStore } from "../src/auth/quarantine.js";
import {
  _setOAuthFetch,
  _setOAuthRetrySleep,
  getApiKey,
  OAuthRefreshError,
  refreshAntigravityToken,
} from "../src/auth/oauth.js";
import {
  getLastDiagnostics,
  resetDiagnosticsForTests,
  runWithDiagnostics,
  setLastError,
} from "../src/diagnostics/index.js";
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
import {
  classifyHealthFailure,
  isIneligibleAccountFailure,
  isTransientLicenseError,
} from "../src/health/classification.js";
import { healthScope } from "../src/health/scope.js";
import { blockingRecord, HealthPoolError, selectAccount } from "../src/health/selection.js";
import { HealthStore } from "../src/health/store.js";
import { getModelEnum, getThinkingConfig } from "../src/models/models.js";
import {
  AccountCredentialSource,
  listAccountRoutingOverrides,
  PersistentCredentialSource,
  resetRuntimeSettings,
  resolveAccountRouting,
  resolveAccountRoutingMode,
  resolveImageSettings,
  resolveMaxStickyHops,
  resolveStreamMaxAccountChanges,
  setAccountRoutingOverride,
  setGlobalAccountRouting,
  setMaxStickyHops,
  setStreamMaxAccountChanges,
  updateImageSettings,
} from "../src/runtime/index.js";
import { loadAntigravitySettings } from "../src/settings.js";
import { _setImageRetryDelayMs } from "../src/tools/index.js";
import {
  _rotationSleep,
  _setRotationSleep,
  buildRequest,
  streamAntigravity,
} from "../src/stream/stream.js";
import {
  AntigravityDashboardComponent,
  buildDoctorSnapshot,
  formatDoctorReport,
  formatDoctorTab,
  runAccountsDashboard,
} from "../src/ui/dashboard.js";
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

describe("agy 1.6.1 wire alignment", () => {
  afterEach(() => {
    _setAgyTransport(undefined);
    clearProjectCache();
    clearSessionTrajectoryMap();
  });

  it("emits agy 1.6.1 User-Agent and zero non-agy headers", () => {
    expect(AGY_CLI_VERSION).toBe("1.6.1");
    expect(AGY_CLI_CHANGE_LIST).toBe("1048171266");
    expect(defaultUserAgent("win32", "x64")).toBe(
      "antigravity/cli/1.6.1 (aidev_client; os_type=windows; arch=amd64; cl=1048171266; auth_method=consumer)",
    );
    expect(defaultUserAgent("darwin", "arm64")).toBe(
      "antigravity/cli/1.6.1 (aidev_client; os_type=darwin; arch=arm64; cl=1048171266; auth_method=consumer)",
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
  it("emits agy 1.6.1 thinkingLevel configs and maxOutputTokens-first key order for helium and gemini-4", () => {
    const context: Context = {
      messages: [{ role: "user", content: "hi", timestamp: 1700000000000 }],
    };
    const heliumModel: Model<Api> = {
      ...testModel,
      id: "gemini-helium",
      name: "Gemini Helium",
      contextWindow: 524_288,
      maxTokens: 262_144,
    };
    for (const [model, runtime, reasoning, expectedLevel] of [
      [heliumModel, "gemini-helium-low", "low", "LOW"],
      [heliumModel, "gemini-helium-medium", "medium", "MEDIUM"],
      [heliumModel, "gemini-helium-high", "high", "HIGH"],
      [heliumModel, "gemini-helium-xhigh", "xhigh", 100],
      [testModel, "gemini-4-hydrogen-low", "low", "LOW"],
      [testModel, "gemini-4-hydrogen-medium", "medium", "MEDIUM"],
      [testModel, "gemini-4-hydrogen-high", "high", "HIGH"],
      [testModel, "gemini-4-hydrogen-xhigh", "xhigh", 100],
    ] as const) {
      const req = buildRequest(model, context, "aicode-consumers", { reasoning }, runtime);
      const genConfig = req.request.generationConfig!;
      expect(Object.keys(genConfig)).toEqual(["maxOutputTokens", "thinkingConfig"]);
      expect(genConfig.maxOutputTokens).toBe(262_144);
      expect(genConfig.thinkingConfig).toEqual({
        includeThoughts: true,
        thinkingLevel: expectedLevel,
      });
      expect("thinkingBudget" in genConfig.thinkingConfig!).toBe(false);
    }
    // Suffixed runtime IDs preserve their level when effort is omitted or "off".
    for (const [runtime, expectedLevel] of [
      ["gemini-helium-low", "LOW"],
      ["gemini-helium-medium", "MEDIUM"],
      ["gemini-helium-high", "HIGH"],
      ["gemini-helium-xhigh", 100],
      ["gemini-4-hydrogen-low", "LOW"],
      ["gemini-4-hydrogen-xhigh", 100],
    ] as const) {
      expect(getThinkingConfig(runtime, undefined)).toEqual({
        includeThoughts: true,
        thinkingLevel: expectedLevel,
      });
      expect(getThinkingConfig(runtime, "off")).toEqual({
        includeThoughts: true,
        thinkingLevel: expectedLevel,
      });
      const req = buildRequest(testModel, context, "aicode-consumers", {}, runtime);
      expect(req.request.generationConfig?.thinkingConfig).toEqual({
        includeThoughts: true,
        thinkingLevel: expectedLevel,
      });
      expect("thinkingBudget" in req.request.generationConfig!.thinkingConfig!).toBe(false);
    }
    // Unsuffixed helium/gemini-4 with off/undefined omit thinkingConfig completely.
    for (const unsuffixed of ["gemini-helium", "gemini-4-hydrogen"]) {
      expect(getThinkingConfig(unsuffixed, undefined)).toBeUndefined();
      expect(getThinkingConfig(unsuffixed, "off")).toBeUndefined();
      const req = buildRequest(testModel, context, "aicode-consumers", { reasoning: "off" }, unsuffixed);
      expect(req.request.generationConfig?.thinkingConfig).toBeUndefined();
      expect("thinkingConfig" in req.request.generationConfig!).toBe(false);
    }
    // Disabled variants retain thinkingBudget: 0.
    expect(getThinkingConfig("gemini-helium-disabled", "off")).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    });
    expect(getThinkingConfig("gemini-4-hydrogen-disabled", "off")).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    });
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
  const prevStreamMaxChanges = process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES;
  const prevNoAgyStreamMaxChanges = process.env.NOAGY_STREAM_MAX_ACCOUNT_CHANGES;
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
    delete process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES;
    delete process.env.NOAGY_STREAM_MAX_ACCOUNT_CHANGES;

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
    if (prevStreamMaxChanges === undefined) delete process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES;
    else process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES = prevStreamMaxChanges;
    if (prevNoAgyStreamMaxChanges === undefined) delete process.env.NOAGY_STREAM_MAX_ACCOUNT_CHANGES;
    else process.env.NOAGY_STREAM_MAX_ACCOUNT_CHANGES = prevNoAgyStreamMaxChanges;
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
    expect(resolveMaxStickyHops()).toBe(50);
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "0";
    expect(resolveMaxStickyHops()).toBe(0);
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "bad";
    expect(resolveMaxStickyHops()).toBe(2);
    delete process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
    expect(setMaxStickyHops(7)).toBe(7);
    expect(resolveMaxStickyHops()).toBe(7);
    expect(setMaxStickyHops(-3)).toBe(0);
    expect(resolveMaxStickyHops()).toBe(0);
    expect(setMaxStickyHops(99)).toBe(50);
    expect(resolveMaxStickyHops()).toBe(50);
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "3";
    expect(resolveMaxStickyHops()).toBe(3);
    delete process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
    // streamMaxAccountChanges precedence: env -> saved -> max(3, resolveMaxStickyHops()), bounded 0..50.
    expect(setMaxStickyHops(2)).toBe(2);
    expect(resolveStreamMaxAccountChanges()).toBe(3);
    expect(setMaxStickyHops(10)).toBe(10);
    expect(resolveStreamMaxAccountChanges()).toBe(10);
    expect(setMaxStickyHops(20)).toBe(20);
    expect(loadAntigravitySettings().maxStickyHops).toBe(20);
    expect(resolveStreamMaxAccountChanges()).toBe(20);
    expect(setStreamMaxAccountChanges(7)).toBe(7);
    expect(resolveStreamMaxAccountChanges()).toBe(7);
    expect(setStreamMaxAccountChanges(20)).toBe(20);
    expect(loadAntigravitySettings().streamMaxAccountChanges).toBe(20);
    expect(resolveStreamMaxAccountChanges()).toBe(20);
    expect(setStreamMaxAccountChanges(-3)).toBe(0);
    expect(resolveStreamMaxAccountChanges()).toBe(0);
    expect(setStreamMaxAccountChanges(99)).toBe(50);
    expect(resolveStreamMaxAccountChanges()).toBe(50);
    process.env.NOAGY_STREAM_MAX_ACCOUNT_CHANGES = "6";
    expect(resolveStreamMaxAccountChanges()).toBe(6);
    process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES = "4";
    expect(resolveStreamMaxAccountChanges()).toBe(4);
    process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES = "99";
    expect(resolveStreamMaxAccountChanges()).toBe(50);
    process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES = "0";
    expect(resolveStreamMaxAccountChanges()).toBe(0);
    process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES = "bad";
    expect(resolveStreamMaxAccountChanges()).toBe(3);
    delete process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES;
    delete process.env.NOAGY_STREAM_MAX_ACCOUNT_CHANGES;
    expect(setStreamMaxAccountChanges(undefined)).toBe(20);
    expect(resolveStreamMaxAccountChanges()).toBe(20);
    resetRuntimeSettings();
    expect(resolveMaxStickyHops()).toBe(2);
    expect(resolveStreamMaxAccountChanges()).toBe(3);

    expect(resolveImageSettings()).toEqual({
      imageAccountRouting: "sticky-separate",
      imageSwitchOnQuota: true,
      imageRetriesPerAccount: 1,
      imageRetryDelayMs: 1000,
      imageMaxAccountSwitches: 5,
      imageAllowFallback: false,
    });
    const clampedImage = updateImageSettings({
      imageAccountRouting: "shared",
      imageSwitchOnQuota: false,
      imageRetriesPerAccount: 99,
      imageRetryDelayMs: 99_999,
      imageMaxAccountSwitches: 120,
      imageAllowFallback: true,
    });
    expect(clampedImage).toEqual({
      imageAccountRouting: "shared",
      imageSwitchOnQuota: false,
      imageRetriesPerAccount: 5,
      imageRetryDelayMs: 30_000,
      imageMaxAccountSwitches: 50,
      imageAllowFallback: true,
    });
    resetRuntimeSettings();
    expect(resolveMaxStickyHops()).toBe(2);
    expect(resolveImageSettings()).toEqual({
      imageAccountRouting: "sticky-separate",
      imageSwitchOnQuota: true,
      imageRetriesPerAccount: 1,
      imageRetryDelayMs: 1000,
      imageMaxAccountSwitches: 5,
      imageAllowFallback: false,
    });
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

    // During A's transient cooldown, transient_429 is recorded for diagnostics/Doctor,
    // yet single-account sticky-failover allows immediate retry on A without HealthPoolError lockout or waking B/C.
    const aScope = healthScope("a@example.com", "proj-a", "gemini-4-hydrogen-low");
    const transientRec = Object.values(store.snapshot().records).find(
      (rec) => rec.accountId === aScope.accountId && rec.model === aScope.model,
    );
    expect(transientRec?.status).toBe("transient_429");
    expect((transientRec?.cooldownUntil ?? 0) > now).toBe(true);
    const s2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    expect((await s2.current()).token).toBe("tok-a");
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

  it("enforces routing override precedence (env > account > global > default), sanitization, Apply to all, Inherit global, and removeAccount cleanup", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "tok-b", refresh: "ref-b" },
      ],
      "a@example.com",
    );

    // 1. Built-in default
    expect(resolveAccountRouting()).toEqual({
      mode: "sticky-failover",
      source: "default",
      globalMode: "sticky-failover",
    });

    // 2. Global setting
    setGlobalAccountRouting("pool");
    expect(resolveAccountRouting()).toEqual({
      mode: "pool",
      source: "global",
      globalMode: "pool",
    });
    expect(resolveAccountRouting("a@example.com")).toEqual({
      mode: "pool",
      source: "global",
      globalMode: "pool",
    });

    // 3. Per-account override takes precedence over global for active/explicit account, not others
    setAccountRoutingOverride("a@example.com", "active-only");
    setAccountRoutingOverride("b@example.com", "sticky-failover");
    expect(resolveAccountRouting()).toEqual({
      mode: "active-only",
      source: "account",
      globalMode: "pool",
      accountOverride: "active-only",
    });
    expect(resolveAccountRoutingMode()).toBe("active-only");
    expect(resolveAccountRouting("b@example.com")).toEqual({
      mode: "sticky-failover",
      source: "account",
      globalMode: "pool",
      accountOverride: "sticky-failover",
    });

    // 4. Env var overrides both account and global
    process.env.ANTIGRAVITY_ACCOUNT_ROUTING = "sticky-failover";
    expect(resolveAccountRouting("a@example.com")).toEqual({
      mode: "sticky-failover",
      source: "env",
      envMode: "sticky-failover",
      globalMode: "pool",
      accountOverride: "active-only",
    });
    delete process.env.ANTIGRAVITY_ACCOUNT_ROUTING;

    // 5. Sanitization drops invalid override modes on load/save
    const rawSettings = JSON.parse(readFileSync(join(dir, "pi-antigravity.json"), "utf8")) as Record<
      string,
      unknown
    >;
    rawSettings.accountRoutingOverrides = {
      "a@example.com": "ACTIVE-ONLY",
      "b@example.com": "not-a-valid-mode",
      "  ": "pool",
    };
    writeFileSync(join(dir, "pi-antigravity.json"), JSON.stringify(rawSettings));
    expect(loadAntigravitySettings().accountRoutingOverrides).toEqual({
      "a@example.com": "active-only",
    });
    expect(resolveAccountRouting("b@example.com")).toEqual({
      mode: "pool",
      source: "global",
      globalMode: "pool",
    });

    // 6. Inherit global clears one account override without touching global or others
    setAccountRoutingOverride("b@example.com", "sticky-failover");
    setAccountRoutingOverride("a@example.com", undefined);
    expect(listAccountRoutingOverrides()).toEqual({ "b@example.com": "sticky-failover" });
    expect(resolveAccountRouting("a@example.com")).toEqual({
      mode: "pool",
      source: "global",
      globalMode: "pool",
    });

    // 7. removeAccount prunes stale override for the removed account while keeping other overrides
    setAccountRoutingOverride("a@example.com", "active-only");
    await removeAccount("a@example.com");
    const afterRemoveDisk = JSON.parse(
      readFileSync(join(dir, "pi-antigravity.json"), "utf8"),
    ) as { accountRoutingOverrides?: Record<string, string> };
    expect(afterRemoveDisk.accountRoutingOverrides).toEqual({ "b@example.com": "sticky-failover" });

    // 8. Apply to all sets global and clears overrides
    setGlobalAccountRouting("sticky-failover", { clearOverrides: true });
    const afterApplyAllDisk = JSON.parse(
      readFileSync(join(dir, "pi-antigravity.json"), "utf8"),
    ) as { accountRouting?: string; accountRoutingOverrides?: Record<string, string> };
    expect(afterApplyAllDisk.accountRouting).toBe("sticky-failover");
    expect(afterApplyAllDisk.accountRoutingOverrides).toBeUndefined();
    expect(listAccountRoutingOverrides()).toEqual({});
  });

  it("runtime honors per-account active-only override on A while global sticky-failover works after switching to B", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "tok-b", refresh: "ref-b" },
        { id: "c@example.com", access: "tok-c", refresh: "ref-c" },
      ],
      "a@example.com",
      {
        accountRouting: "sticky-failover",
        accountRoutingOverrides: { "a@example.com": "active-only" },
      },
    );

    const oauthCalls: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      oauthCalls.push(String(init?.body ?? ""));
      return Response.json({ access_token: "fresh", expires_in: 3600 });
    });

    const seenTokens: string[] = [];
    _setAgyTransport(async (url, init) => {
      const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      if (url.includes(":streamGenerateContent")) {
        seenTokens.push(tok);
        if (tok === "tok-a" || tok === "tok-b") {
          return new Response("Individual quota reached. Resets in 4h.", { status: 429 });
        }
        return new Response(
          `data: ${JSON.stringify({
            response: {
              candidates: [{ content: { parts: [{ text: `ok-${tok}` }] }, finishReason: "STOP" }],
            },
          })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    // Account A has active-only override -> hard quota refuses rollover; B & C untouched.
    const store = new HealthStore(join(dir, "antigravity-account-health.json"));
    const srcA = new PersistentCredentialSource("gemini-4-hydrogen-low", store);
    await srcA.current();
    expect(
      await srcA.failed({
        runtimeModel: "gemini-4-hydrogen-low",
        projectId: "proj-a",
        status: 429,
        body: "Individual quota reached. Resets in 4h.",
      }),
    ).toBe(false);
    expect(await srcA.rotate(new Set(["tok-a"]))).toBeUndefined();
    expect(loadAccountStore().activeAccountId).toBe("a@example.com");

    const acctA = new AccountCredentialSource();
    await acctA.current();
    expect(
      await acctA.failed({
        runtimeModel: "gemini-4-hydrogen-low",
        projectId: "proj-a",
        status: 429,
        body: "Individual quota reached. Resets in 4h.",
      }),
    ).toBe(false);
    expect(await acctA.rotate(new Set(["tok-a"]))).toBeUndefined();
    expect(oauthCalls).toEqual([]);

    // Switch active account to B (no override -> inherits global sticky-failover).
    await activateAccount("b@example.com");
    expect(resolveAccountRoutingMode()).toBe("sticky-failover");

    const resB = await streamAntigravity(
      testModel,
      { messages: [{ role: "user", content: "from b", timestamp: Date.now() }] },
      { credentialSource: new AccountCredentialSource(), reasoning: "low" },
    ).result();
    expect(resB.stopReason).toBe("stop");
    expect(seenTokens).toEqual(["tok-b", "tok-c"]);
    expect(loadAccountStore().activeAccountId).toBe("c@example.com");
    expect(oauthCalls).toEqual([]);
  }, 15_000);

  it("Control Center TUI m picker, row badges, headless menu, env notice, and 4 Doctor readout persist changes with zero network calls", async () => {
    const dir = seedAccountsStore(
      [
        { id: "alice@example.com", access: "expired-a", refresh: "ref-a", expires: 0 },
        { id: "bob@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
      ],
      "alice@example.com",
    );

    let oauthCount = 0;
    let transportCount = 0;
    _setOAuthFetch(async () => {
      oauthCount++;
      return Response.json({ access_token: "unexpected", expires_in: 3600 });
    });
    _setAgyTransport(async () => {
      transportCount++;
      return new Response("unexpected", { status: 500 });
    });

    const plainTheme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
    const kb = {
      matches: (data: string, action: string) => {
        if (action === "tui.select.cancel") return data === "\x1b";
        if (action === "tui.select.up") return data === "\x1b[A";
        if (action === "tui.select.down") return data === "\x1b[B";
        if (action === "tui.select.confirm") return data === "\r";
        return false;
      },
    } as unknown as ConstructorParameters<typeof AntigravityDashboardComponent>[3];

    const component = new AntigravityDashboardComponent(
      [
        {
          index: 1,
          accountId: "alice@example.com",
          email: "alice@example.com",
          shortLabel: "alice",
          active: true,
        },
        {
          index: 2,
          accountId: "bob@example.com",
          email: "bob@example.com",
          shortLabel: "bob",
          active: false,
        },
      ],
      0,
      plainTheme,
      kb,
      () => {},
      { initialTab: "accounts" },
    );

    const initialOut = component.render(120).join("\n");
    expect(initialOut).toContain("Routing: sticky-failover (default)");
    expect(initialOut).toContain("m Routing");
    expect(initialOut).not.toContain("[active-only]");
    expect(initialOut).not.toContain("[pool]");

    // Open 'm' picker and verify Esc cancels cleanly without modifying store.
    component.handleInput("m");
    const scopeOut = component.render(120).join("\n");
    expect(scopeOut).toContain("Step 1/2 · Choose scope:");
    expect(scopeOut).toContain("Selected account (alice)");
    expect(scopeOut).toContain("All accounts (global, clears overrides)");
    component.handleInput("\x1b");
    expect(component.render(120).join("\n")).not.toContain("Step 1/2");

    // Set per-account override on selected account alice -> active-only.
    component.handleInput("m");
    component.handleInput("\r"); // Selected account (alice) -> Step 2
    const modeStepOut = component.render(120).join("\n");
    expect(modeStepOut).toContain("Step 2/2 · Choose routing mode:");
    expect(modeStepOut).not.toContain("Inherit global"); // no override yet
    component.handleInput("\x1b[B"); // move to active-only
    component.handleInput("\r");

    const afterAliceOverride = component.render(120).join("\n");
    expect(afterAliceOverride).toContain("Routing: active-only (account override · global: sticky-failover)");
    expect(afterAliceOverride).toContain("[active-only]");
    expect(afterAliceOverride).not.toContain("[pool]");
    expect(listAccountRoutingOverrides()).toEqual({ "alice@example.com": "active-only" });

    // Switch down to bob, set bob -> pool, inspect badges & 4 Doctor readout (redacted email).
    component.handleInput("j");
    component.handleInput("m");
    component.handleInput("\r"); // Selected account (bob)
    component.handleInput("\x1b[B");
    component.handleInput("\x1b[B"); // pool
    component.handleInput("\r");

    const afterBobOverride = component.render(120).join("\n");
    expect(afterBobOverride).toContain("[active-only]");
    expect(afterBobOverride).toContain("[pool]");
    expect(listAccountRoutingOverrides()).toEqual({
      "alice@example.com": "active-only",
      "bob@example.com": "pool",
    });

    // Check 4 Doctor tab readout and formatDoctorReport output
    component.handleInput("4");
    const doctorTabOut = component.render(120).join("\n");
    expect(doctorTabOut).toContain("Routing");
    expect(doctorTabOut).toContain("active-only (account), maxStickyHops=2, streamMaxAccountChanges=3, overrides=2");
    expect(doctorTabOut).not.toContain("alice@example.com");
    expect(doctorTabOut).not.toContain("bob@example.com");
    const docSnapshot = buildDoctorSnapshot();
    expect(formatDoctorTab(docSnapshot)).toContain("active-only (account), maxStickyHops=2, streamMaxAccountChanges=3, overrides=2");
    const docReport = formatDoctorReport(docSnapshot);
    expect(docReport).toContain("routingMode=active-only");
    expect(docReport).toContain("routingSource=account");
    expect(docReport).toContain("maxStickyHops=2");
    expect(docReport).toContain("streamMaxAccountChanges=3");
    expect(docReport).toContain("routingOverrides=2");
    expect(docReport).not.toContain("alice@example.com");

    // On alice again: Inherit global appears and clears only alice's override.
    component.handleInput("1");
    component.handleInput("k"); // alice
    component.handleInput("m");
    component.handleInput("\r"); // Selected account (alice)
    const inheritMenu = component.render(120).join("\n");
    expect(inheritMenu).toContain("Inherit global (sticky-failover)");
    component.handleInput("\x1b[B"); // pool
    component.handleInput("\x1b[B"); // Inherit global
    component.handleInput("\r");
    expect(listAccountRoutingOverrides()).toEqual({ "bob@example.com": "pool" });
    expect(component.render(120).join("\n")).toContain("Routing: sticky-failover (default)");

    // All accounts (global, clears overrides) -> pool clears bob's override too.
    component.handleInput("m");
    component.handleInput("\x1b[B"); // All accounts (global, clears overrides)
    component.handleInput("\r");
    component.handleInput("\x1b[B"); // pool (default was sticky-failover -> active-only -> pool)
    component.handleInput("\x1b[B");
    component.handleInput("\r");
    expect(listAccountRoutingOverrides()).toEqual({});
    const afterGlobalPool = component.render(120).join("\n");
    expect(afterGlobalPool).toContain("Routing: pool (global)");
    expect(afterGlobalPool).not.toContain("[pool]");

    // Env var precedence notice in picker and status toast, while still persisting locally.
    process.env.ANTIGRAVITY_ACCOUNT_ROUTING = "active-only";
    component.handleInput("m");
    const envPickerOut = component.render(120).join("\n");
    expect(envPickerOut).toContain("ANTIGRAVITY_ACCOUNT_ROUTING=active-only overrides saved config");
    component.handleInput("\x1b[B"); // All accounts
    component.handleInput("\r");
    component.handleInput("\x1b[A");
    component.handleInput("\x1b[A"); // sticky-failover
    component.handleInput("\r");
    const afterEnvSaveOut = component.render(120).join("\n");
    expect(afterEnvSaveOut).toContain("takes precedence until unset");
    expect(afterEnvSaveOut).toContain("Routing: active-only (env override)");
    const savedOnDisk = JSON.parse(readFileSync(join(dir, "pi-antigravity.json"), "utf8")) as {
      accountRouting?: string;
    };
    expect(savedOnDisk.accountRouting).toBe("sticky-failover");
    delete process.env.ANTIGRAVITY_ACCOUNT_ROUTING;

    // Zero OAuth refreshes or provider HTTP calls across all TUI routing actions.
    expect(oauthCount).toBe(0);
    expect(transportCount).toBe(0);

    // Headless / RPC dashboard Configure routing mode flow
    const validRpcDir = seedAccountsStore(
      [
        { id: "alice@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "bob@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
      ],
      "alice@example.com",
    );
    oauthCount = 0;
    transportCount = 0;
    _setAgyTransport(async (url) => {
      transportCount++;
      if (url.endsWith(":loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "aicode-consumers" });
      }
      if (url.endsWith(":retrieveUserQuotaSummary")) {
        return Response.json({ groups: [] });
      }
      if (url.endsWith(":fetchAvailableModels")) {
        return Response.json({ models: {} });
      }
      return new Response("not found", { status: 404 });
    });

    const selectPrompts: string[] = [];
    const notifications: string[] = [];
    const rpcReplies = ["Configure routing mode", "2. bob", "active-only"];
    const rpcCtx = {
      hasUI: true,
      mode: "rpc",
      ui: {
        notify: (msg: string) => {
          notifications.push(msg);
        },
        select: async (title: string, options: string[]) => {
          selectPrompts.push(`${title}: ${options.join(" | ")}`);
          return rpcReplies.shift();
        },
      },
    } as unknown as Parameters<typeof runAccountsDashboard>[0];

    await runAccountsDashboard(rpcCtx);
    expect(oauthCount).toBe(0);
    expect(selectPrompts.some((p) => p.includes("Configure routing mode"))).toBe(true);
    expect(listAccountRoutingOverrides()).toEqual({ "bob@example.com": "active-only" });
    expect(notifications.some((n) => n.includes("Routing override for bob set to active-only"))).toBe(
      true,
    );
    expect(
      JSON.parse(readFileSync(join(validRpcDir, "pi-antigravity.json"), "utf8")).activeAccountId,
    ).toBe("alice@example.com");

    // Second headless run can apply All accounts (global, clears overrides) -> pool
    const rpcRepliesGlobal = [
      "Configure routing mode",
      "All accounts (global, clears overrides)",
      "pool",
    ];
    await runAccountsDashboard({
      hasUI: true,
      mode: "rpc",
      ui: {
        notify: (msg: string) => notifications.push(msg),
        select: async (_title: string) => rpcRepliesGlobal.shift(),
      },
    } as unknown as Parameters<typeof runAccountsDashboard>[0]);
    expect(listAccountRoutingOverrides()).toEqual({});
    expect(resolveAccountRouting("alice@example.com").mode).toBe("pool");
    expect(oauthCount).toBe(0);
  });

  it("ECONNRESET / temporary_unavailable never locks out sole active account in sticky-failover or active-only while pool mode still cools down", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
      ],
      "a@example.com",
    );

    let oauthCalls = 0;
    _setOAuthFetch(async () => {
      oauthCalls++;
      return new Response("unexpected refresh", { status: 500 });
    });

    let now = Date.now() - 1_000_000;
    const store = new HealthStore(join(dir, "antigravity-account-health.json"), {
      now: () => now,
    });
    const s1 = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    await s1.current();
    const canRotate = await s1.failed({
      runtimeModel: "gemini-4-hydrogen-low",
      projectId: "proj-a",
      body: "read ECONNRESET",
    });
    expect(canRotate).toBe(false);

    // Observation is recorded in HealthStore for diagnostics/Doctor.
    const aScope = healthScope("a@example.com", "proj-a", "gemini-4-hydrogen-low");
    const rec = Object.values(store.snapshot().records).find(
      (r) => r.accountId === aScope.accountId && r.model === aScope.model,
    );
    expect(rec?.status).toBe("temporary_unavailable");
    expect((rec?.cooldownUntil ?? 0) > now).toBe(true);

    // Immediate retry in sticky-failover succeeds on pinned A without HealthPoolError or waking B.
    const s2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    expect((await s2.current()).token).toBe("tok-a");

    // Same in active-only mode (even after recording another ECONNRESET).
    setGlobalAccountRouting("active-only");
    const s3 = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    await s3.current();
    await s3.failed({
      runtimeModel: "gemini-4-hydrogen-low",
      projectId: "proj-a",
      body: "socket hang up / ECONNRESET",
    });
    const s4 = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    expect((await s4.current()).token).toBe("tok-a");
    expect(oauthCalls).toBe(0);

    // Pool mode still enforces temporary_unavailable cooldown against single-account pool.
    const singleDir = seedAccountsStore(
      [{ id: "only@example.com", access: "tok-only", refresh: "ref-only" }],
      "only@example.com",
      { accountRouting: "pool" },
    );
    const singleStore = new HealthStore(join(singleDir, "antigravity-account-health.json"), {
      now: () => now,
    });
    const p1 = new PersistentCredentialSource("gemini-4-hydrogen-low", singleStore, () => now);
    await p1.current();
    await p1.failed({
      runtimeModel: "gemini-4-hydrogen-low",
      projectId: "proj-only",
      body: "read ECONNRESET",
    });
    const p2 = new PersistentCredentialSource("gemini-4-hydrogen-low", singleStore, () => now);
    await expect(p2.current()).rejects.toThrow(HealthPoolError);
  }, 15_000);

  it("sticky-failover triggers coalesced rollover at request start when activeAccountId already has hard_quota or auth_error, while active-only refuses", async () => {
    const dir = seedAccountsStore(
      [
        { id: "a@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "b@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
        { id: "c@example.com", access: "expired-c", refresh: "ref-c", expires: 0 },
      ],
      "a@example.com",
    );

    const refreshedRefs: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      const body = String(init?.body ?? "");
      const ref = decodeURIComponent(/refresh_token=([^&]+)/.exec(body)?.[1] ?? "");
      refreshedRefs.push(ref);
      await new Promise((r) => setTimeout(r, 10));
      return Response.json({
        access_token: `fresh-${ref.replace("ref-", "")}`,
        expires_in: 3600,
      });
    });

    let now = Date.now() - 100_000;
    const store = new HealthStore(join(dir, "antigravity-account-health.json"), {
      now: () => now,
    });
    const seed = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    await seed.current();
    await seed.failed({
      runtimeModel: "gemini-4-hydrogen-low",
      projectId: "proj-a",
      status: 429,
      body: "Individual quota reached. Resets in 4h.",
    });

    // In active-only mode, pre-cooled hard_quota must still fail with HealthPoolError without waking B.
    setGlobalAccountRouting("active-only");
    const activeOnlySrc = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    await expect(activeOnlySrc.current()).rejects.toThrow(HealthPoolError);
    expect(refreshedRefs).toEqual([]);

    // In sticky-failover, 3 concurrent requests on pre-cooled A coalesce into 1 rollover A -> B.
    setGlobalAccountRouting("sticky-failover");
    const [k1, k2, k3] = await Promise.all([
      new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now).current(),
      new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now).current(),
      new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now).current(),
    ]);
    expect([k1.token, k2.token, k3.token]).toEqual(["fresh-b", "fresh-b", "fresh-b"]);
    expect(refreshedRefs).toEqual(["ref-b"]);
    expect(loadAccountStore().activeAccountId).toBe("b@example.com");

    // Respects maxStickyHops when consecutive accounts are pre-cooled.
    process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "1";
    const seedB = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    await seedB.current();
    await seedB.failed({
      runtimeModel: "gemini-4-hydrogen-low",
      projectId: "proj-b",
      status: 403,
      body: "Your account is not eligible for Gemini Code Assist at this time.",
    });
    const hopSrc = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    const hopped = await hopSrc.current();
    expect(hopped.token).toBe("fresh-c");
    // After hopSrc used 1 hop (B -> C), a runtime hard_quota on C cannot hop again (maxStickyHops=1).
    expect(
      await hopSrc.failed({
        runtimeModel: "gemini-4-hydrogen-low",
        projectId: "proj-c",
        status: 429,
        body: "Individual quota reached. Resets in 4h.",
      }),
    ).toBe(false);
    expect(await hopSrc.rotate(new Set(["fresh-c"]))).toBeUndefined();
  }, 15_000);

  it("stickyTarget: image coalesces imageActiveAccountId rollover without touching activeAccountId, auth.json, or coding quota, cleans up on removeAccount, and shows in 4 Doctor", async () => {
    const dir = seedAccountsStore(
      [
        { id: "alice@example.com", access: "tok-a", refresh: "ref-a" },
        { id: "bob@example.com", access: "expired-b", refresh: "ref-b", expires: 0 },
        { id: "carol@example.com", access: "expired-c", refresh: "ref-c", expires: 0 },
      ],
      "alice@example.com",
    );

    const refreshedRefs: string[] = [];
    _setOAuthFetch(async (_input, init) => {
      const body = String(init?.body ?? "");
      const ref = decodeURIComponent(/refresh_token=([^&]+)/.exec(body)?.[1] ?? "");
      refreshedRefs.push(ref);
      await new Promise((r) => setTimeout(r, 10));
      return Response.json({
        access_token: `fresh-${ref.replace("ref-", "")}`,
        expires_in: 3600,
      });
    });
    _setAgyTransport(async () => new Response("unexpected transport", { status: 500 }));
    _setImageRetryDelayMs(0);

    let now = Date.now() - 100_000;
    const store = new HealthStore(join(dir, "antigravity-account-health.json"), {
      now: () => now,
    });

    // Concurrent image sources hit hard quota on alice -> coalesce into single image rollover A -> B.
    const img1 = new PersistentCredentialSource("gemini-nano-banana-3", store, () => now, {
      stickyTarget: "image",
    });
    const img2 = new PersistentCredentialSource("gemini-nano-banana-3", store, () => now, {
      stickyTarget: "image",
    });
    expect((await img1.current()).token).toBe("tok-a");
    expect((await img2.current()).token).toBe("tok-a");

    expect(
      await img1.failed({
        runtimeModel: "gemini-nano-banana-3",
        projectId: "proj-a",
        status: 429,
        body: "Individual quota reached. Resets in 4h.",
      }),
    ).toBe(true);
    expect(
      await img2.failed({
        runtimeModel: "gemini-nano-banana-3",
        projectId: "proj-a",
        status: 429,
        body: "Individual quota reached. Resets in 4h.",
      }),
    ).toBe(true);

    const [rot1, rot2] = await Promise.all([
      img1.rotate(new Set(["tok-a"])),
      img2.rotate(new Set(["tok-a"])),
    ]);
    expect([rot1?.token, rot2?.token]).toEqual(["fresh-b", "fresh-b"]);
    expect(refreshedRefs).toEqual(["ref-b"]);

    // Only imageActiveAccountId changed; activeAccountId and auth.json remain on alice; carol untouched.
    const acctDisk = JSON.parse(readFileSync(join(dir, "pi-antigravity.json"), "utf8")) as {
      activeAccountId?: string;
      imageActiveAccountId?: string;
    };
    expect(acctDisk.activeAccountId).toBe("alice@example.com");
    expect(acctDisk.imageActiveAccountId).toBe("bob@example.com");
    const authDisk = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8")) as {
      antigravity?: { email?: string; access?: string };
    };
    expect(authDisk.antigravity?.email).toBe("alice@example.com");
    expect(authDisk.antigravity?.access).toBe("tok-a");
    expect(loadAccountStore().accounts["carol@example.com"]?.access).toBe("expired-c");

    // Image failure record is model-scoped (never projectWide), so coding model on alice is unaffected.
    const imgRec = Object.values(store.snapshot().records).find(
      (r) => r.model === "gemini-nano-banana-3" && r.status === "hard_quota",
    );
    expect(imgRec).toBeDefined();
    expect(imgRec?.projectWide).toBe(false);
    const codingSrc = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    expect((await codingSrc.current()).token).toBe("tok-a");

    // 4 Doctor shows masked image account with zero network calls.
    const docSnap = buildDoctorSnapshot();
    expect(docSnap.activeAccountLabel).toBe("a***e@example.com");
    expect(docSnap.imageAccountLabel).toBe("b***b@example.com");
    expect(formatDoctorTab(docSnap)).toContain("Image account");
    expect(formatDoctorTab(docSnap)).toContain("b***b@example.com");
    expect(formatDoctorReport(docSnap)).toContain("imageAccount=b***b@example.com");
    expect(formatDoctorReport(docSnap)).not.toContain("bob@example.com");

    // active-only mode stays pinned to activeAccountId even when imageActiveAccountId points elsewhere.
    setGlobalAccountRouting("active-only");
    const activeOnlyImg = new PersistentCredentialSource("gemini-nano-banana-3", store, () => now, {
      stickyTarget: "image",
    });
    expect((await activeOnlyImg.current()).token).toBe("tok-a");
    setGlobalAccountRouting("sticky-failover");

    // removeAccount clears stale imageActiveAccountId.
    await removeAccount("bob@example.com");
    const afterRemove = JSON.parse(readFileSync(join(dir, "pi-antigravity.json"), "utf8")) as {
      activeAccountId?: string;
      imageActiveAccountId?: string;
    };
    expect(afterRemove.activeAccountId).toBe("alice@example.com");
    expect(afterRemove.imageActiveAccountId).toBeUndefined();
    const sameSnap = buildDoctorSnapshot();
    expect(sameSnap.imageAccountLabel).toBe("a***e@example.com (same as active)");
  }, 15_000);

  it("stickyTarget=image rolls over on bare 429 Resource has been exhausted when rolloverOnTransient429 is enabled, while chat stickyTarget=global does not", async () => {
    const dir = seedAccountsStore(
      [
        { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
        { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
      ],
      "alice@example.com",
    );
    let now = Date.UTC(2026, 9, 24, 15);
    const store = new HealthStore(join(dir, "antigravity-account-health.json"), {
      now: () => now,
    });
    const bareQuotaBody = JSON.stringify({
      error: {
        code: 429,
        message: "Resource has been exhausted (e.g. check quota).",
        status: "RESOURCE_EXHAUSTED",
      },
    });

    // Chat (stickyTarget: "global") still treats bare 429 as transient and does not roll over.
    const chatSrc = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    expect((await chatSrc.current()).token).toBe("tok-a");
    expect(
      await chatSrc.failed({
        runtimeModel: "gemini-4-hydrogen-low",
        projectId: "proj-a",
        status: 429,
        body: bareQuotaBody,
      }),
    ).toBe(false);
    expect(loadAccountStore().activeAccountId).toBe("alice@example.com");

    // Image (stickyTarget: "image", rolloverOnTransient429: true) promotes bare 429 to image-only hard_quota and rolls over imageActiveAccountId.
    const imgSrc = new PersistentCredentialSource("gemini-nano-banana-3", store, () => now, {
      stickyTarget: "image",
      rolloverOnQuota: true,
      rolloverOnTransient429: true,
      maxHops: 5,
    });
    expect((await imgSrc.current()).token).toBe("tok-a");
    expect(
      await imgSrc.failed({
        runtimeModel: "gemini-nano-banana-3",
        projectId: "proj-a",
        status: 429,
        body: bareQuotaBody,
      }),
    ).toBe(true);
    const rotated = await imgSrc.rotate(new Set(["tok-a"]));
    expect(rotated?.token).toBe("tok-b");
    expect(loadAccountStore().activeAccountId).toBe("alice@example.com");
    expect(loadAccountStore().imageActiveAccountId).toBe("bob@example.com");
    // Coding model on alice remains healthy.
    const chatAfter = new PersistentCredentialSource("gemini-4-hydrogen-low", store, () => now);
    expect((await chatAfter.current()).token).toBe("tok-a");
  });

  it("treats 403 license error as transient (5m authorization_denied, never account_ineligible or quarantined), retries same account first, rolls over on exhaustion in sticky-failover (not active-only), and keeps retrieveUserQuotaSummary 403 out of Doctor Last error", async () => {
    const now = Date.UTC(2026, 9, 24, 12);
    const licenseBody = JSON.stringify({
      error: {
        code: 403,
        message:
          "You do not have a valid license of this product. Please contact your administrator to request a license.",
        status: "PERMISSION_DENIED",
      },
    });
    expect(isTransientLicenseError(403, licenseBody)).toBe(true);
    expect(isIneligibleAccountFailure(403, licenseBody)).toBe(false);
    expect(
      isIneligibleAccountFailure(403, "This account is not eligible for Gemini Code Assist."),
    ).toBe(true);

    const classified = classifyHealthFailure({ status: 403, body: licenseBody, now });
    expect(classified.status).toBe("auth_error");
    expect(classified.reason).toBe("authorization_denied");
    expect(classified.cooldownUntil).toBe(now + 300_000);

    const origFetch = globalThis.fetch;
    const origSleep = _rotationSleep;
    const sleepDelays: number[] = [];
    const attemptedTokens: string[] = [];
    const sseOk = () =>
      new Response(
        `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } })}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );

    _setRotationSleep(async (ms, signal) => {
      if (signal?.aborted) throw new Error("aborted");
      sleepDelays.push(ms);
    });

    try {
      // 0. Transient 403 license flake recovers on the SAME account on retry without switching or recording a failure.
      const dir0 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      setGlobalAccountRouting("sticky-failover");
      let tokACalls = 0;
      attemptedTokens.length = 0;
      sleepDelays.length = 0;
      globalThis.fetch = async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const tok = auth.replace(/^Bearer\s+/i, "");
        attemptedTokens.push(tok);
        if (tok === "tok-a" && tokACalls++ === 0) {
          return new Response(licenseBody, { status: 403 });
        }
        return sseOk();
      };
      const store0 = new HealthStore(join(dir0, "antigravity-account-health.json"), { now: () => now });
      const src0 = new PersistentCredentialSource("gemini-4-hydrogen-low", store0, () => now);
      const s0 = streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src0 },
      );
      const ev0 = [];
      for await (const e of s0) ev0.push(e);
      expect(attemptedTokens).toEqual(["tok-a", "tok-a"]);
      expect(sleepDelays).toEqual([1_000]);
      expect(ev0.at(-1)?.type).toBe("done");
      expect(loadAccountStore().activeAccountId).toBe("alice@example.com");
      expect(loadQuarantineStore().accounts["alice@example.com"]).toBeUndefined();
      const aliceScope0 = healthScope("alice@example.com", "proj-a", "gemini-4-hydrogen-low");
      const aliceRec0 = Object.values(store0.snapshot().records).find(
        (r) => r.accountHash === aliceScope0.accountHash && r.model === "gemini-4-hydrogen-low",
      );
      expect(aliceRec0?.status).toBe("unknown");
      expect(aliceRec0?.cooldownUntil).toBe(0);
      expect(aliceRec0?.lastSuccessAt).toBe(now);

      // 1. Exhausted same-account retries roll over alice -> bob in sticky-failover with 5m authorization_denied and NEVER quarantine alice.
      const dir1 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      setGlobalAccountRouting("sticky-failover");
      attemptedTokens.length = 0;
      sleepDelays.length = 0;
      globalThis.fetch = async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const tok = auth.replace(/^Bearer\s+/i, "");
        attemptedTokens.push(tok);
        if (tok === "tok-a") return new Response(licenseBody, { status: 403 });
        return sseOk();
      };
      const store1 = new HealthStore(join(dir1, "antigravity-account-health.json"), { now: () => now });
      const src1 = new PersistentCredentialSource("gemini-4-hydrogen-low", store1, () => now);
      const s1 = streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src1 },
      );
      const ev1 = [];
      for await (const e of s1) ev1.push(e);
      expect(attemptedTokens).toEqual(["tok-a", "tok-a", "tok-a", "tok-b"]);
      expect(sleepDelays).toEqual([1_000, 2_000]);
      expect(ev1.at(-1)?.type).toBe("done");
      expect(loadAccountStore().activeAccountId).toBe("bob@example.com");
      expect(loadAccountStore().accounts["alice@example.com"]).toBeDefined();
      expect(loadQuarantineStore().accounts["alice@example.com"]).toBeUndefined();
      const aliceScope = healthScope("alice@example.com", "proj-a", "gemini-4-hydrogen-low");
      const aliceRec = Object.values(store1.snapshot().records).find(
        (r) => r.accountHash === aliceScope.accountHash && r.model === "gemini-4-hydrogen-low",
      );
      expect(aliceRec?.status).toBe("auth_error");
      expect(aliceRec?.reason).toBe("authorization_denied");
      expect(aliceRec?.cooldownUntil).toBe(now + 300_000);

      // 2. Generic 403 (authorization_denied) also rolls over in sticky-failover without quarantine.
      const dir2 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      setGlobalAccountRouting("sticky-failover");
      attemptedTokens.length = 0;
      globalThis.fetch = async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const tok = auth.replace(/^Bearer\s+/i, "");
        attemptedTokens.push(tok);
        if (tok === "tok-a") return new Response("Permission denied", { status: 403 });
        return sseOk();
      };
      const store2 = new HealthStore(join(dir2, "antigravity-account-health.json"), { now: () => now });
      const src2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store2, () => now);
      const s2 = streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src2 },
      );
      const ev2 = [];
      for await (const e of s2) ev2.push(e);
      expect(attemptedTokens).toContain("tok-a");
      expect(attemptedTokens.at(-1)).toBe("tok-b");
      expect(ev2.at(-1)?.type).toBe("done");
      expect(loadAccountStore().activeAccountId).toBe("bob@example.com");
      expect(loadQuarantineStore().accounts["alice@example.com"]).toBeUndefined();

      // 3. active-only retries same account first, never rolls over to bob or quarantines alice.
      const dir3 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      setGlobalAccountRouting("active-only");
      globalThis.fetch = async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const tok = auth.replace(/^Bearer\s+/i, "");
        attemptedTokens.push(tok);
        if (tok === "tok-a") return new Response(licenseBody, { status: 403 });
        return sseOk();
      };
      attemptedTokens.length = 0;
      sleepDelays.length = 0;
      const store3 = new HealthStore(join(dir3, "antigravity-account-health.json"), { now: () => now });
      const src3 = new PersistentCredentialSource("gemini-4-hydrogen-low", store3, () => now);
      const s3 = streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src3 },
      );
      const ev3 = [];
      for await (const e of s3) ev3.push(e);
      expect(attemptedTokens).toEqual(["tok-a", "tok-a", "tok-a"]);
      expect(sleepDelays).toEqual([1_000, 2_000]);
      expect(ev3.at(-1)?.type).toBe("error");
      expect(loadAccountStore().activeAccountId).toBe("alice@example.com");
      expect(loadQuarantineStore().accounts["alice@example.com"]).toBeUndefined();

      // 3b. sticky-failover respects maxStickyHops on exhausted 403 license failures (A -> B stops, never wakes C).
      const prevHops = process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
      try {
        const dirHops = seedAccountsStore(
          [
            { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
            { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
            { id: "carol@example.com", access: "tok-c", refresh: "ref-c", projectId: "proj-c" },
          ],
          "alice@example.com",
        );
        process.env.ANTIGRAVITY_MAX_STICKY_HOPS = "1";
        setGlobalAccountRouting("sticky-failover");
        attemptedTokens.length = 0;
        globalThis.fetch = async (_input, init) => {
          const auth = new Headers(init?.headers).get("authorization") ?? "";
          const tok = auth.replace(/^Bearer\s+/i, "");
          attemptedTokens.push(tok);
          return new Response(licenseBody, { status: 403 });
        };
        const storeHops = new HealthStore(join(dirHops, "antigravity-account-health.json"), {
          now: () => now,
        });
        const srcHops = new PersistentCredentialSource("gemini-4-hydrogen-low", storeHops, () => now);
        const sHops = streamAntigravity(
          testModel,
          { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
          { credentialSource: srcHops },
        );
        const evHops = [];
        for await (const e of sHops) evHops.push(e);
        expect(attemptedTokens).toEqual(["tok-a", "tok-a", "tok-a", "tok-b", "tok-b", "tok-b"]);
        expect(evHops.at(-1)?.type).toBe("error");
        expect(loadAccountStore().activeAccountId).toBe("bob@example.com");
        expect(loadQuarantineStore().accounts["alice@example.com"]).toBeUndefined();
        expect(loadQuarantineStore().accounts["bob@example.com"]).toBeUndefined();
      } finally {
        if (prevHops === undefined) delete process.env.ANTIGRAVITY_MAX_STICKY_HOPS;
        else process.env.ANTIGRAVITY_MAX_STICKY_HOPS = prevHops;
      }

      // 4. Optional retrieveUserQuotaSummary 403 captures quotaSummaryError without clobbering Doctor Last error.
      resetDiagnosticsForTests();
      setLastError("stream failed earlier (429)");
      globalThis.fetch = async (input) => {
        const url = String(input);
        if (url.endsWith(":retrieveUserQuotaSummary")) {
          return new Response(licenseBody, { status: 403 });
        }
        if (url.endsWith(":loadCodeAssist")) {
          return Response.json({ paidTier: { id: "workspace", name: "Workspace" } });
        }
        if (url.endsWith(":fetchAvailableModels")) {
          return Response.json({
            models: {
              "gemini-4-hydrogen-low": {
                displayName: "Gemini 4 Hydrogen",
                quotaInfo: { remainingFraction: 0.9 },
              },
            },
          });
        }
        throw new Error(`Unexpected url: ${url}`);
      };
      const usage = await fetchAccountUsage(
        JSON.stringify({ token: "tok-a", projectId: "proj-a" }),
      );
      expect(usage.quotaSummaryError).toContain("valid license");
      expect(getLastDiagnostics().error).toBe("stream failed earlier (429)");
      expect(formatDoctorTab(buildDoctorSnapshot())).toContain("stream failed earlier (429)");
      expect(formatDoctorTab(buildDoctorSnapshot())).not.toContain("retrieveUserQuotaSummary");

      // Also when run inside runWithDiagnostics({ commit: true }) with no prior error: stays clean.
      resetDiagnosticsForTests();
      await runWithDiagnostics(
        () => fetchAccountUsage(JSON.stringify({ token: "tok-a", projectId: "proj-a" })),
        { commit: true },
      );
      expect(getLastDiagnostics().error).toBeUndefined();
      expect(formatDoctorTab(buildDoctorSnapshot()).replace(/\s+/g, " ")).toContain(
        "Last error none",
      );
    } finally {
      _setRotationSleep(origSleep);
      globalThis.fetch = origFetch;
      resetDiagnosticsForTests();
    }
  }, 15_000);
  it("streamAntigravity fails over across endpoints on ECONNRESET, retries same account on pre-output resets, never duplicates after output, and stops immediately on abort", async () => {
    const now = Date.UTC(2026, 9, 25, 10);
    const origFetch = globalThis.fetch;
    const origSleep = _rotationSleep;
    const prevBaseUrl = process.env.ANTIGRAVITY_BASE_URL;
    delete process.env.ANTIGRAVITY_BASE_URL;

    const sseChunk = (text: string, finishReason?: string) =>
      `data: ${JSON.stringify({
        response: {
          candidates: [
            {
              content: { parts: [{ text }] },
              ...(finishReason ? { finishReason } : {}),
            },
          ],
        },
      })}\n\n`;
    const sseOk = (text = "ok") => new Response(`${sseChunk(text, "STOP")}data: [DONE]\n\n`, { status: 200 });
    const econnresetError = () => {
      const err = new Error("read ECONNRESET");
      (err as NodeJS.ErrnoException).code = "ECONNRESET";
      return err;
    };

    const sleepDelays: number[] = [];
    _setRotationSleep(async (ms, signal) => {
      if (signal?.aborted) throw new Error("Request was aborted");
      sleepDelays.push(ms);
    });

    try {
      // 1. ECONNRESET on endpoint #1 (daily-cloudcode-pa) fails over immediately to endpoint #2 (daily-cloudcode-pa.sandbox) on same account.
      const dir1 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      delete process.env.ANTIGRAVITY_BASE_URL;
      setGlobalAccountRouting("sticky-failover");
      const calls1: Array<{ url: string; token: string }> = [];
      sleepDelays.length = 0;
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        calls1.push({ url, token });
        if (url.startsWith("https://daily-cloudcode-pa.googleapis.com")) {
          throw econnresetError();
        }
        return sseOk("from-sandbox");
      };
      const store1 = new HealthStore(join(dir1, "antigravity-account-health.json"), { now: () => now });
      const src1 = new PersistentCredentialSource("gemini-4-hydrogen-low", store1, () => now);
      const ev1 = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src1 },
      )) {
        ev1.push(e);
      }
      expect(ev1.at(-1)?.type).toBe("done");
      expect(calls1.map((c) => new URL(c.url).hostname)).toEqual([
        "daily-cloudcode-pa.googleapis.com",
        "daily-cloudcode-pa.sandbox.googleapis.com",
      ]);
      expect(calls1.every((c) => c.token === "tok-a")).toBe(true);
      expect(sleepDelays).toEqual([]);
      expect(loadAccountStore().activeAccountId).toBe("alice@example.com");
      const aliceScope1 = healthScope("alice@example.com", "proj-a", "gemini-4-hydrogen-low");
      const rec1 = Object.values(store1.snapshot().records).find(
        (r) => r.accountHash === aliceScope1.accountHash && r.model === "gemini-4-hydrogen-low",
      );
      expect(rec1?.cooldownUntil ?? 0).toBe(0);

      // 2. ECONNRESET across all endpoints on pass 1 retries with backoff on same account and succeeds on pass 2 (zero switch, zero cooldown).
      const dir2 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      delete process.env.ANTIGRAVITY_BASE_URL;
      setGlobalAccountRouting("sticky-failover");
      const calls2: Array<{ host: string; token: string }> = [];
      sleepDelays.length = 0;
      let passAttempt = 0;
      globalThis.fetch = async (input, init) => {
        const host = new URL(String(input)).hostname;
        const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        calls2.push({ host, token });
        passAttempt++;
        if (passAttempt <= 3) {
          throw econnresetError();
        }
        return sseOk("pass-2-ok");
      };
      const store2 = new HealthStore(join(dir2, "antigravity-account-health.json"), { now: () => now });
      const src2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store2, () => now);
      const ev2 = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src2 },
      )) {
        ev2.push(e);
      }
      expect(ev2.at(-1)?.type).toBe("done");
      expect(calls2.length).toBe(4);
      expect(calls2.every((c) => c.token === "tok-a")).toBe(true);
      expect(sleepDelays.length).toBe(1);
      expect(sleepDelays[0]).toBeGreaterThanOrEqual(500);
      expect(sleepDelays[0]).toBeLessThanOrEqual(625);
      expect(loadAccountStore().activeAccountId).toBe("alice@example.com");
      const rec2 = Object.values(store2.snapshot().records).find(
        (r) => r.accountHash === healthScope("alice@example.com", "proj-a", "gemini-4-hydrogen-low").accountHash,
      );
      expect(rec2?.cooldownUntil ?? 0).toBe(0);

      // 2b. Pre-output mid-stream ECONNRESET retries same account without duplicate start/text events.
      let preOutCalls = 0;
      sleepDelays.length = 0;
      globalThis.fetch = async () => {
        preOutCalls++;
        if (preOutCalls === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(econnresetError());
              },
            }),
            { status: 200 },
          );
        }
        return sseOk("recovered-pre-output");
      };
      const srcPre = new PersistentCredentialSource("gemini-4-hydrogen-low", store2, () => now);
      const evPre = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: srcPre },
      )) {
        evPre.push(e);
      }
      expect(preOutCalls).toBe(2);
      expect(evPre.at(-1)?.type).toBe("done");
      expect(evPre.filter((e) => e.type === "text_start").length).toBe(1);

      // 3. ECONNRESET AFTER output has started does NOT retry or duplicate output.
      let postOutCalls = 0;
      sleepDelays.length = 0;
      globalThis.fetch = async () => {
        postOutCalls++;
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode(sseChunk("partial")));
              await new Promise((resolve) => setTimeout(resolve, 10));
              controller.error(econnresetError());
            },
          }),
          { status: 200 },
        );
      };
      const src3 = new PersistentCredentialSource("gemini-4-hydrogen-low", store2, () => now);
      const ev3 = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src3 },
      )) {
        ev3.push(e);
      }
      expect(postOutCalls).toBe(1);
      expect(sleepDelays).toEqual([]);
      expect(ev3.filter((e) => e.type === "text_delta").length).toBe(1);
      expect(ev3.at(-1)?.type).toBe("error");

      // 4. Aborting opts.signal during socket-retry backoff stops immediately with zero extra fetches.
      const ac = new AbortController();
      let abortCalls = 0;
      _setRotationSleep(async (_ms, signal) => {
        ac.abort();
        if (signal?.aborted) throw new Error("Request was aborted");
      });
      globalThis.fetch = async () => {
        abortCalls++;
        throw econnresetError();
      };
      const src4 = new PersistentCredentialSource("gemini-4-hydrogen-low", store2, () => now);
      const ev4 = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src4, signal: ac.signal },
      )) {
        ev4.push(e);
      }
      // Only pass 1 endpoints (3), zero pass-2 fetches after abort during backoff.
      expect(abortCalls).toBe(3);
      expect(ev4.at(-1)?.type).toBe("error");
      if (ev4.at(-1)?.type === "error") {
        expect(ev4.at(-1)?.reason).toBe("aborted");
      }
    } finally {
      _setRotationSleep(origSleep);
      globalThis.fetch = origFetch;
      if (prevBaseUrl === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
      else process.env.ANTIGRAVITY_BASE_URL = prevBaseUrl;
      resetDiagnosticsForTests();
    }
  }, 15_000);

  it("streamAntigravity handles 403 whose response.text() throws ECONNRESET via endpoint failover, sticky-failover, and transient-license recovery", async () => {
    const now = Date.UTC(2026, 9, 25, 11);
    const origFetch = globalThis.fetch;
    const origSleep = _rotationSleep;
    const prevBaseUrl = process.env.ANTIGRAVITY_BASE_URL;
    delete process.env.ANTIGRAVITY_BASE_URL;

    const sseOk = (text = "ok") =>
      new Response(
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
          },
        })}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );
    const econnreset403Response = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const err = new Error("read ECONNRESET (daily-cloudcode-pa.googleapis.com during response body)");
            (err as NodeJS.ErrnoException).code = "ECONNRESET";
            controller.error(err);
          },
        }),
        { status: 403 },
      );

    const sleepDelays: number[] = [];
    _setRotationSleep(async (ms, signal) => {
      if (signal?.aborted) throw new Error("Request was aborted");
      sleepDelays.push(ms);
    });

    try {
      // 1. 403 with response.text() throwing ECONNRESET on endpoint #1 fails over to endpoint #2 on same account with zero auth_error cooldown.
      const dir1 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      delete process.env.ANTIGRAVITY_BASE_URL;
      setGlobalAccountRouting("sticky-failover");
      const calls1: Array<{ host: string; token: string }> = [];
      globalThis.fetch = async (input, init) => {
        const host = new URL(String(input)).hostname;
        const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        calls1.push({ host, token });
        if (host === "daily-cloudcode-pa.googleapis.com") {
          return econnreset403Response();
        }
        return sseOk("ep2-ok");
      };
      const store1 = new HealthStore(join(dir1, "antigravity-account-health.json"), { now: () => now });
      const src1 = new PersistentCredentialSource("gemini-4-hydrogen-low", store1, () => now);
      const ev1 = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src1 },
      )) {
        ev1.push(e);
      }
      expect(ev1.at(-1)?.type).toBe("done");
      expect(calls1).toEqual([
        { host: "daily-cloudcode-pa.googleapis.com", token: "tok-a" },
        { host: "daily-cloudcode-pa.sandbox.googleapis.com", token: "tok-a" },
      ]);
      const aliceScope1 = healthScope("alice@example.com", "proj-a", "gemini-4-hydrogen-low");
      const rec1 = Object.values(store1.snapshot().records).find(
        (r) => r.accountHash === aliceScope1.accountHash && r.model === "gemini-4-hydrogen-low",
      );
      expect(rec1?.status).not.toBe("auth_error");
      expect(loadAccountStore().activeAccountId).toBe("alice@example.com");

      // 2. 403 with response.text() throwing ECONNRESET on all endpoints rolls over in sticky-failover cleanly.
      const dir2 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      delete process.env.ANTIGRAVITY_BASE_URL;
      setGlobalAccountRouting("sticky-failover");
      const calls2: Array<{ host: string; token: string }> = [];
      globalThis.fetch = async (input, init) => {
        const host = new URL(String(input)).hostname;
        const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        calls2.push({ host, token });
        if (token === "tok-a") {
          return econnreset403Response();
        }
        return sseOk("bob-ok");
      };
      const store2 = new HealthStore(join(dir2, "antigravity-account-health.json"), { now: () => now });
      const src2 = new PersistentCredentialSource("gemini-4-hydrogen-low", store2, () => now);
      const ev2 = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src2 },
      )) {
        ev2.push(e);
      }
      expect(ev2.at(-1)?.type).toBe("done");
      expect(calls2.some((c) => c.token === "tok-a")).toBe(true);
      expect(calls2.some((c) => c.token === "tok-b")).toBe(true);
      expect(loadAccountStore().activeAccountId).toBe("bob@example.com");
      const aliceScope2 = healthScope("alice@example.com", "proj-a", "gemini-4-hydrogen-low");
      const rec2 = Object.values(store2.snapshot().records).find(
        (r) => r.accountHash === aliceScope2.accountHash && r.model === "gemini-4-hydrogen-low",
      );
      expect(rec2?.reason).toBe("authorization_denied");

      // 3. 403 with "You do not have a valid license..." body survives trailing RST and triggers same-account transient-license retry.
      const dir3 = seedAccountsStore(
        [
          { id: "alice@example.com", access: "tok-a", refresh: "ref-a", projectId: "proj-a" },
          { id: "bob@example.com", access: "tok-b", refresh: "ref-b", projectId: "proj-b" },
        ],
        "alice@example.com",
      );
      delete process.env.ANTIGRAVITY_BASE_URL;
      setGlobalAccountRouting("sticky-failover");
      sleepDelays.length = 0;
      let licenseCalls = 0;
      globalThis.fetch = async () => {
        licenseCalls++;
        if (licenseCalls <= 3) {
          return new Response(
            JSON.stringify({
              error: {
                code: 403,
                message:
                  "You do not have a valid license of this product. Please contact your administrator to request a license.",
              },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return sseOk("license-recovered");
      };
      const store3 = new HealthStore(join(dir3, "antigravity-account-health.json"), { now: () => now });
      const src3 = new PersistentCredentialSource("gemini-4-hydrogen-low", store3, () => now);
      const ev3 = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: src3 },
      )) {
        ev3.push(e);
      }
      expect(ev3.at(-1)?.type).toBe("done");
      expect(licenseCalls).toBe(4);
      expect(sleepDelays).toEqual([1_000]);
      expect(loadAccountStore().activeAccountId).toBe("alice@example.com");
    } finally {
      _setRotationSleep(origSleep);
      globalThis.fetch = origFetch;
      if (prevBaseUrl === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
      else process.env.ANTIGRAVITY_BASE_URL = prevBaseUrl;
      resetDiagnosticsForTests();
    }
  }, 15_000);

  it("sticky-failover rotates past 3+ exhausted accounts with maxStickyHops=10, reports hop-limit exhaustion clearly, and shares hard_quota across reasoning variants", async () => {
    const now = Date.UTC(2026, 9, 25, 12);
    const origFetch = globalThis.fetch;
    const hardQuotaBody = "Individual quota reached. Resets in 3h.";
    const sseOk = (text = "ok") =>
      new Response(
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
          },
        })}\n\ndata: [DONE]\n\n`,
        { status: 200 },
      );

    try {
      // 1. maxStickyHops=10 with unset streamMaxAccountChanges (auto=10) rotates past 5 exhausted accounts to #6.
      const specs = Array.from({ length: 8 }, (_, i) => ({
        id: `acct${i + 1}@example.com`,
        access: `tok-${i + 1}`,
        refresh: `ref-${i + 1}`,
        projectId: `proj-${i + 1}`,
      }));
      const dirAuto = seedAccountsStore(specs, "acct1@example.com");
      setGlobalAccountRouting("sticky-failover");
      setMaxStickyHops(10);
      setStreamMaxAccountChanges(undefined);
      expect(resolveStreamMaxAccountChanges()).toBe(10);

      const seenAuto: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        seenAuto.push(tok);
        if (seenAuto.length <= 5) return new Response(hardQuotaBody, { status: 429 });
        return sseOk("acct6-ok");
      };
      const storeAuto = new HealthStore(join(dirAuto, "antigravity-account-health.json"), {
        now: () => now,
      });
      const srcAuto = new PersistentCredentialSource("gemini-helium-xhigh", storeAuto, () => now);
      const evAuto = [];
      for await (const e of streamAntigravity(
        {
          id: "gemini-helium",
          name: "Gemini Helium (Antigravity)",
          provider: "antigravity",
          api: "antigravity-api",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 524288,
          maxTokens: 262144,
        } as Model<Api>,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: srcAuto, reasoning: "xhigh" },
      )) {
        evAuto.push(e);
      }
      expect(evAuto.at(-1)?.type).toBe("done");
      expect(seenAuto).toEqual(["tok-1", "tok-2", "tok-3", "tok-4", "tok-5", "tok-6"]);
      expect(loadAccountStore().activeAccountId).toBe("acct6@example.com");

      // 2. maxStickyHops=10 with explicit streamMaxAccountChanges=10 rotates past 6 exhausted accounts to #7.
      const dirExplicit = seedAccountsStore(specs, "acct1@example.com");
      setGlobalAccountRouting("sticky-failover");
      setMaxStickyHops(10);
      setStreamMaxAccountChanges(10);
      const seenExplicit: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer\s+/i, "");
        seenExplicit.push(tok);
        if (seenExplicit.length <= 6) return new Response(hardQuotaBody, { status: 429 });
        return sseOk("acct7-ok");
      };
      const storeExplicit = new HealthStore(join(dirExplicit, "antigravity-account-health.json"), {
        now: () => now,
      });
      const srcExplicit = new PersistentCredentialSource(
        "gemini-helium-xhigh",
        storeExplicit,
        () => now,
      );
      const evExplicit = [];
      for await (const e of streamAntigravity(
        {
          id: "gemini-helium",
          name: "Gemini Helium (Antigravity)",
          provider: "antigravity",
          api: "antigravity-api",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 524288,
          maxTokens: 262144,
        } as Model<Api>,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: srcExplicit, reasoning: "xhigh" },
      )) {
        evExplicit.push(e);
      }
      expect(evExplicit.at(-1)?.type).toBe("done");
      expect(seenExplicit).toEqual(["tok-1", "tok-2", "tok-3", "tok-4", "tok-5", "tok-6", "tok-7"]);
      expect(loadAccountStore().activeAccountId).toBe("acct7@example.com");

      // 3. Hop-limit exhaustion emits clear diagnostic in sticky-failover while active-only keeps direct error.
      const dirHop = seedAccountsStore(specs.slice(0, 4), "acct1@example.com");
      setGlobalAccountRouting("sticky-failover");
      setMaxStickyHops(2);
      setStreamMaxAccountChanges(undefined);
      globalThis.fetch = async () => new Response(hardQuotaBody, { status: 429 });
      const storeHop = new HealthStore(join(dirHop, "antigravity-account-health.json"), {
        now: () => now,
      });
      const srcHop = new PersistentCredentialSource("gemini-4-hydrogen-low", storeHop, () => now);
      const evHop = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: srcHop },
      )) {
        evHop.push(e);
      }
      const lastHop = evHop.at(-1);
      expect(lastHop?.type).toBe("error");
      if (lastHop?.type === "error") {
        expect(lastHop.error.errorMessage).toContain("sticky-hop limit reached (2/2 hops)");
        expect(lastHop.error.errorMessage).toContain("maxStickyHops / streamMaxAccountChanges");
      }

      const dirActive = seedAccountsStore(specs.slice(0, 2), "acct1@example.com");
      setGlobalAccountRouting("active-only");
      const storeActive = new HealthStore(join(dirActive, "antigravity-account-health.json"), {
        now: () => now,
      });
      const srcActive = new PersistentCredentialSource(
        "gemini-4-hydrogen-low",
        storeActive,
        () => now,
      );
      const evActive = [];
      for await (const e of streamAntigravity(
        testModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] } as Context,
        { credentialSource: srcActive },
      )) {
        evActive.push(e);
      }
      const lastActive = evActive.at(-1);
      expect(lastActive?.type).toBe("error");
      if (lastActive?.type === "error") {
        expect(lastActive.error.errorMessage).toContain("Quota reached");
        expect(lastActive.error.errorMessage).not.toContain("sticky-hop limit reached");
      }

      // 4. Shared hard_quota across sibling reasoning variants without cross-family or non-hard-quota leakage.
      const dirVariant = seedAccountsStore(specs.slice(0, 2), "acct1@example.com");
      setGlobalAccountRouting("sticky-failover");
      const storeVar = new HealthStore(join(dirVariant, "antigravity-account-health.json"), {
        now: () => now,
      });
      const srcHeliumMed = new PersistentCredentialSource(
        "gemini-helium-medium",
        storeVar,
        () => now,
      );
      await srcHeliumMed.current();
      await srcHeliumMed.failed({
        runtimeModel: "gemini-helium-medium",
        projectId: "proj-1",
        status: 429,
        body: hardQuotaBody,
      });
      const snapVar = storeVar.snapshot();
      expect(
        blockingRecord(snapVar, healthScope("acct1@example.com", "proj-1", "gemini-helium-xhigh"), now)?.status,
      ).toBe("hard_quota");
      expect(
        blockingRecord(snapVar, healthScope("acct1@example.com", "proj-1", "gemini-helium-low"), now)?.status,
      ).toBe("hard_quota");
      expect(
        blockingRecord(snapVar, healthScope("acct1@example.com", "proj-1", "gemini-4-hydrogen-xhigh"), now),
      ).toBeUndefined();
      expect(
        blockingRecord(snapVar, healthScope("acct1@example.com", "proj-1", "claude-opus-4-6-thinking"), now),
      ).toBeUndefined();
      expect(
        blockingRecord(snapVar, healthScope("acct1@example.com", "proj-1", "gemini-nano-banana-3"), now),
      ).toBeUndefined();
      expect(
        blockingRecord(snapVar, healthScope("acct2@example.com", "proj-2", "gemini-helium-xhigh"), now),
      ).toBeUndefined();
      // Different projectId on same account does not block.
      expect(
        blockingRecord(snapVar, healthScope("acct1@example.com", "proj-other", "gemini-helium-xhigh"), now),
      ).toBeUndefined();

      // Transient 429 and auth_error stay variant-scoped.
      const srcHydMed = new PersistentCredentialSource(
        "gemini-4-hydrogen-medium",
        storeVar,
        () => now,
      );
      await srcHydMed.current();
      await srcHydMed.failed({
        runtimeModel: "gemini-4-hydrogen-medium",
        projectId: "proj-1",
        status: 429,
        body: "RESOURCE_EXHAUSTED",
      });
      expect(
        blockingRecord(
          storeVar.snapshot(),
          healthScope("acct1@example.com", "proj-1", "gemini-4-hydrogen-high"),
          now,
        ),
      ).toBeUndefined();
      await srcHydMed.failed({
        runtimeModel: "gemini-4-hydrogen-medium",
        projectId: "proj-1",
        status: 403,
        body: "Permission denied",
      });
      expect(
        blockingRecord(
          storeVar.snapshot(),
          healthScope("acct1@example.com", "proj-1", "gemini-4-hydrogen-high"),
          now,
        ),
      ).toBeUndefined();

      // Hard quota on gemini-4-hydrogen-medium blocks tiered/high variants but not separate sonar pool.
      await srcHydMed.failed({
        runtimeModel: "gemini-4-hydrogen-medium",
        projectId: "proj-1",
        status: 429,
        body: hardQuotaBody,
      });
      expect(
        blockingRecord(
          storeVar.snapshot(),
          healthScope("acct1@example.com", "proj-1", "gemini-4-hydrogen-tiered-high"),
          now,
        )?.status,
      ).toBe("hard_quota");
      expect(
        blockingRecord(
          storeVar.snapshot(),
          healthScope("acct1@example.com", "proj-1", "gemini-4-hydrogen-sonar"),
          now,
        ),
      ).toBeUndefined();

      // selectAccount rolls over acct1 -> acct2 for gemini-helium-xhigh via sibling hard_quota.
      const accounts = Object.values(loadAccountStore(true).accounts);
      const picked = selectAccount({
        state: structuredClone(storeVar.snapshot()),
        accounts,
        activeAccountId: "acct1@example.com",
        model: "gemini-helium-xhigh",
        excluded: new Set(),
        excludedTokens: new Set(),
        reservationId: "variant-check",
        now,
        singleAccountOnly: false,
        skipReservations: true,
      });
      expect(picked instanceof HealthPoolError).toBe(false);
      if (!(picked instanceof HealthPoolError)) {
        expect(picked.account.accountId).toBe("acct2@example.com");
      }

      // PersistentCredentialSource on gemini-helium-xhigh pre-rollovers away from acct1 to acct2.
      const srcHeliumXhigh = new PersistentCredentialSource(
        "gemini-helium-xhigh",
        storeVar,
        () => now,
      );
      expect((await srcHeliumXhigh.current()).token).toBe("tok-2");
    } finally {
      globalThis.fetch = origFetch;
      resetDiagnosticsForTests();
    }
  }, 45_000);
});

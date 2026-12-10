import { afterEach, describe, expect, it } from "bun:test";
import type { Api, Context, Model, Tool } from "@earendil-works/pi-ai";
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
  streamGenerateContent,
} from "../src/client/index.js";
import { getModelEnum } from "../src/models/models.js";
import { buildRequest, streamAntigravity } from "../src/stream/stream.js";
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

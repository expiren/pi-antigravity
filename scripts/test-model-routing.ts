import {
  isRetryableAssistantError,
  type Api,
  type Context,
  type Model,
  type Tool,
} from "@earendil-works/pi-ai";
import {
  antigravityHeaders,
  defaultProjectId,
  defaultUserAgent,
  stableProjectId,
} from "../src/client/index.js";
import { getLastDiagnostics, resetDiagnosticsForTests } from "../src/diagnostics/index.js";
import { StopReason, ToolChoice } from "../src/types/enums.js";
import {
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_ROUTING,
  getContextWindow,
  getMaxOutputTokens,
  getMaxOutputTokens,
  getAntigravityRequestModelId,
  getFallbackRuntimeModel,
  getThinkingConfig,
} from "../src/models/index.js";
import {
  buildRequest,
  convertMessages,
  convertTools,
  friendlyAntigravityError,
  mapStopReason,
  sanitizeSystemPrompt,
  shouldInlineSystem,
  inlineSystemInstruction,
} from "../src/stream/index.js";
import {
  antigravityRequestEnvelope,
  clearSessionTrajectoryMap,
} from "../src/utils/util.js";

function fail(message: string): never {
  throw new Error(message);
}

const assert = {
  equal(actual: unknown, expected: unknown, message?: string) {
    if (actual !== expected) fail(message ?? `expected ${String(expected)}, got ${String(actual)}`);
  },
  notEqual(actual: unknown, expected: unknown) {
    if (actual === expected) fail(`expected values not to be equal: ${String(actual)}`);
  },
  deepEqual(actual: unknown, expected: unknown, message?: string) {
    if (!Bun.deepEquals(actual, expected)) {
      fail(message ?? `expected ${Bun.inspect(expected)}, got ${Bun.inspect(actual)}`);
    }
  },
  ok(value: unknown, message?: string) {
    if (!value) fail(message ?? "expected a truthy value");
  },
  match(actual: string, pattern: RegExp) {
    if (!pattern.test(actual)) fail(`expected ${actual} to match ${pattern}`);
  },
};

const route = (model: string, effort?: string) => getAntigravityRequestModelId(model, effort);

const routeCases: Array<[string, string | undefined, string]> = [
	["gemini-4-hydrogen", undefined, "gemini-4-hydrogen-low"],
	["gemini-4-hydrogen", "off", "gemini-4-hydrogen-low"],
	["gemini-4-hydrogen", "low", "gemini-4-hydrogen-low"],
	["gemini-4-hydrogen", "medium", "gemini-4-hydrogen-medium"],
	["gemini-4-hydrogen", "high", "gemini-4-hydrogen-high"],
	["gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"],
	["gemini-helium", undefined, "gemini-helium-low"],
	["gemini-helium", "off", "gemini-helium-low"],
	["gemini-helium", "minimal", "gemini-helium-low"],
	["gemini-helium", "low", "gemini-helium-low"],
	["gemini-helium", "medium", "gemini-helium-medium"],
	["gemini-helium", "high", "gemini-helium-high"],
	["gemini-helium", "xhigh", "gemini-helium-xhigh"],
	["gemini-3.5-flash-lite", undefined, "gemini-3.5-flash-lite"],
	["gemini-3.5-flash-lite", "off", "gemini-3.5-flash-lite"],
	["gemini-3.5-flash-lite", "high", "gemini-3.5-flash-lite"],
	// Retired models pass through as-is (no static routing)
	["gemini-3.8-flash", "low", "gemini-3.8-flash"],
	["claude-sonnet-4-6", "xhigh", "claude-sonnet-4-6"],
	["claude-opus-4-6", "high", "claude-opus-4-6"],
	["gpt-oss-120b", "high", "gpt-oss-120b"],
	["gemini-3.7-flash", "low", "gemini-3.7-flash"],
	["gemini-3.1-pro", "high", "gemini-3.1-pro"],
	["unknown-model", "high", "unknown-model"],
];

for (const [model, effort, expected] of routeCases) {
  assert.equal(route(model, effort), expected, `${model} (${effort ?? "default"})`);
}

const modelIds = new Set(ANTIGRAVITY_MODELS.map((model) => model.id));
const expectedModels = [
	"gemini-4-hydrogen",
	"gemini-helium",
	"gemini-3.5-flash-lite",
];
assert.equal(
	modelIds.size,
	expectedModels.length,
	`unexpected model count: ${[...modelIds].join(",")}`,
);
for (const expected of expectedModels) {
	assert.ok(modelIds.has(expected), `missing selectable model: ${expected}`);
}

const expectedThinkingLevels: Record<string, string[]> = {
	"gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
	"gemini-helium": ["low", "medium", "high", "xhigh"],
	"gemini-3.5-flash-lite": ["high"],
};
for (const configuredModel of ANTIGRAVITY_MODELS) {
  const map = configuredModel.thinkingLevelMap;
  const supportedLevels = Object.entries(map ?? {})
    .filter(([, value]) => value !== null)
    .map(([level]) => level);
  assert.deepEqual(
    supportedLevels,
    expectedThinkingLevels[configuredModel.id],
    `${configuredModel.id} must only expose backend-supported thinking levels`,
  );
}

const booleanUnionTool = {
  name: "boolean_union",
  description: "Exercises Pi's boolean enum schema shape.",
  parameters: {
    type: "object",
    properties: {
      value: {
        anyOf: [
          { type: "string", enum: ["auto"] },
          { type: "boolean", enum: [false] },
        ],
      },
    },
  },
} as Tool;
const customTools = convertTools([booleanUnionTool], true);
const customDeclaration = customTools?.[0]?.functionDeclarations[0];
assert.ok(customDeclaration?.parameters, "custom backends must use legacy parameters");
assert.deepEqual(customDeclaration?.parameters, {
  type: "object",
  properties: { value: {} },
});
assert.equal(customDeclaration?.parametersJsonSchema, undefined);

const geminiDeclaration = convertTools([booleanUnionTool])?.[0]?.functionDeclarations[0];
assert.ok(geminiDeclaration?.parametersJsonSchema, "Gemini must use parametersJsonSchema");
assert.equal(geminiDeclaration?.parameters, undefined);
assert.deepEqual(geminiDeclaration?.parametersJsonSchema, booleanUnionTool.parameters);

const openObjectTool = {
  name: "todo_like",
  description: "Open object fields",
  parameters: {
    type: "object",
    properties: {
      metadata: {
        type: "object",
        patternProperties: { "^.*$": {} },
        additionalProperties: true,
        description: "Arbitrary metadata",
      },
      label: { type: "string", maxLength: 60, default: "x" },
      limit: { type: "number", default: 3, minimum: 1 },
    },
    additionalProperties: false,
  },
} as Tool;
const openObjectDecl = convertTools([openObjectTool], true)?.[0]?.functionDeclarations[0];
assert.deepEqual(openObjectDecl?.parameters, {
  type: "object",
  properties: {
    metadata: { type: "object", description: "Arbitrary metadata" },
    label: { type: "string" },
    limit: { type: "number" },
  },
});

const nullableTool = {
  name: "nullable_probe",
  description: "OpenAPI-style nullable + type union that Claude bridge rejects.",
  parameters: {
    type: "object",
    properties: {
      path: { type: ["string", "null"], nullable: true, format: "uri" },
      mode: { type: "string", enum: ["a", "b"], default: "a" },
    },
    required: ["path"],
    additionalProperties: false,
  },
} as Tool;
const nullableDecl = convertTools([nullableTool], true)?.[0]?.functionDeclarations[0];
assert.deepEqual(nullableDecl?.parameters, {
  type: "object",
  properties: {
    path: { type: "string" },
    mode: { type: "string", enum: ["a", "b"] },
  },
  required: ["path"],
});

// Test local $ref / $defs dereferencing
const refTool = {
  name: "ref_probe",
  description: "Tool with local $ref and $defs",
  parameters: {
    type: "object",
    properties: {
      status: { $ref: "#/$defs/Status" },
    },
    $defs: {
      Status: { type: "string", enum: ["open", "closed"] },
    },
  },
} as Tool;
const dereferencedGemini = convertTools([refTool])?.[0]?.functionDeclarations[0];
assert.deepEqual(dereferencedGemini?.parametersJsonSchema, {
  type: "object",
  properties: {
    status: { type: "string", enum: ["open", "closed"] },
  },
});
const dereferencedCustom = convertTools([refTool], true)?.[0]?.functionDeclarations[0];
assert.deepEqual(dereferencedCustom?.parameters, {
  type: "object",
  properties: {
    status: { type: "string", enum: ["open", "closed"] },
  },
});

// Resolve complete JSON Pointers, including RFC 6901 escaped property names.
const nestedPointerTool = {
  name: "nested_pointer_probe",
  description: "Tool with an escaped local JSON Pointer",
  parameters: {
    type: "object",
    properties: {
      accent: { $ref: "#/$defs/Theme/properties/accent~1color" },
    },
    $defs: {
      Theme: {
        type: "object",
        properties: {
          "accent/color": { type: "string" },
        },
      },
    },
  },
} as Tool;
assert.deepEqual(convertTools([nestedPointerTool])?.[0]?.functionDeclarations[0]?.parametersJsonSchema, {
  type: "object",
  properties: { accent: { type: "string" } },
});

// One malformed declaration must not prevent healthy tools from being sent.
const danglingRefTool = {
  name: "dangling_ref_probe",
  description: "Tool with a missing local reference",
  parameters: {
    type: "object",
    properties: { theme: { $ref: "#/$defs/DesignTheme" } },
  },
} as Tool;
resetDiagnosticsForTests();
const declarationsWithoutDangling = convertTools([refTool, danglingRefTool])?.[0]?.functionDeclarations;
assert.equal(declarationsWithoutDangling?.length, 1);
assert.equal(declarationsWithoutDangling?.[0]?.name, "ref_probe");
assert.match(getLastDiagnostics().toolSchemaWarnings || "", /dangling_ref_probe.*not present/i);
assert.equal(convertTools([danglingRefTool]), undefined);

// Recursive references cannot be made self-contained for the Antigravity backend.
const cyclicRefTool = {
  name: "cyclic_ref_probe",
  description: "Tool with a circular local reference",
  parameters: {
    type: "object",
    properties: { value: { $ref: "#/$defs/A" } },
    $defs: {
      A: { $ref: "#/$defs/B" },
      B: { $ref: "#/$defs/A" },
    },
  },
} as Tool;
assert.equal(convertTools([cyclicRefTool]), undefined);

/** Return every unresolved reference emitted in a converted declaration. */
function unresolvedRefs(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => unresolvedRefs(item, `${path}[${index}]`));
  }
  if (!value || typeof value !== "object") return [];

  const schema = value as Record<string, unknown>;
  const own = typeof schema.$ref === "string" ? [`${path}: ${schema.$ref}`] : [];
  return [
    ...own,
    ...Object.entries(schema).flatMap(([key, child]) => unresolvedRefs(child, `${path}.${key}`)),
  ];
}

// Regression: mirrors Stitch's design-system schema, including a nested shared definition.
const stitchDesignSystemTool = {
  name: "stitch_design_system_probe",
  description: "Schema representative of Stitch design-system tools",
  parameters: {
    type: "object",
    properties: {
      designSystem: {
        type: "object",
        properties: {
          theme: {
            $ref: "#/$defs/DesignTheme",
            description: "Required theme configuration",
          },
        },
        required: ["theme"],
      },
    },
    required: ["designSystem"],
    $defs: {
      Font: { type: "string", enum: ["INTER", "MANROPE"] },
      DesignTheme: {
        type: "object",
        properties: {
          bodyFont: { $ref: "#/$defs/Font" },
          headlineFont: { $ref: "#/$defs/Font" },
          colorMode: { type: "string", enum: ["LIGHT", "DARK"] },
        },
        required: ["bodyFont", "headlineFont", "colorMode"],
      },
    },
  },
} as Tool;
const stitchSchema = convertTools([stitchDesignSystemTool])?.[0]?.functionDeclarations[0]
  ?.parametersJsonSchema as Record<string, unknown>;
assert.ok(stitchSchema);
assert.deepEqual(unresolvedRefs(stitchSchema), []);
assert.deepEqual(
  (stitchSchema.properties as Record<string, Record<string, unknown>>).designSystem.properties,
  {
    theme: {
      type: "object",
      properties: {
        bodyFont: { type: "string", enum: ["INTER", "MANROPE"] },
        headlineFont: { type: "string", enum: ["INTER", "MANROPE"] },
        colorMode: { type: "string", enum: ["LIGHT", "DARK"] },
      },
      required: ["bodyFont", "headlineFont", "colorMode"],
      description: "Required theme configuration",
    },
  },
);

// Resolve both Draft-07 definitions and repeated nested references without global visitation.
const sharedReferenceTool = {
  name: "shared_reference_probe",
  description: "Tool with repeated references to a shared nested schema",
  parameters: {
    type: "object",
    properties: {
      primary: { $ref: "#/definitions/Theme" },
      secondary: { $ref: "#/definitions/Theme" },
      accents: { type: "array", items: { $ref: "#/definitions/Color" } },
    },
    definitions: {
      Color: { type: "string", enum: ["red", "blue"] },
      Theme: {
        type: "object",
        properties: {
          foreground: { $ref: "#/definitions/Color" },
          background: { $ref: "#/definitions/Color" },
        },
      },
    },
  },
} as Tool;
const sharedSchema = convertTools([sharedReferenceTool])?.[0]?.functionDeclarations[0]
  ?.parametersJsonSchema as Record<string, unknown>;
assert.ok(sharedSchema);
assert.deepEqual(unresolvedRefs(sharedSchema), []);
assert.deepEqual(
  (sharedSchema.properties as Record<string, Record<string, unknown>>).accents.items,
  { type: "string", enum: ["red", "blue"] },
);

// Draft-07 dependencies may contain schemas with references or property-name arrays.
const dependencyReferenceTool = {
  name: "dependency_reference_probe",
  description: "Tool with a referenced dependency schema",
  parameters: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      mode: { type: "string" },
    },
    dependencies: {
      enabled: { $ref: "#/definitions/EnabledOptions" },
      mode: ["enabled"],
    },
    definitions: {
      EnabledOptions: {
        type: "object",
        properties: { threshold: { type: "number" } },
      },
    },
  },
} as Tool;
const dependencySchema = convertTools([dependencyReferenceTool])?.[0]?.functionDeclarations[0]
  ?.parametersJsonSchema as Record<string, unknown>;
assert.ok(dependencySchema);
assert.deepEqual(unresolvedRefs(dependencySchema), []);
assert.deepEqual(dependencySchema.dependencies, {
  enabled: {
    type: "object",
    properties: { threshold: { type: "number" } },
  },
  mode: ["enabled"],
});

// References embedded in JSON Schema combinators are traversed like MCP tool schemas from Zod/Ajv.
const combinatorReferenceTool = {
  name: "combinator_reference_probe",
  description: "Tool with refs in schema combinators",
  parameters: {
    type: "object",
    properties: {
      value: {
        anyOf: [
          { $ref: "#/$defs/Text" },
          { type: "array", items: { $ref: "#/$defs/Text" } },
        ],
      },
      constrained: {
        allOf: [{ $ref: "#/$defs/Text" }],
      },
    },
    $defs: { Text: { type: "string", minLength: 1 } },
  },
} as Tool;
const combinatorSchema = convertTools([combinatorReferenceTool])?.[0]?.functionDeclarations[0]
  ?.parametersJsonSchema;
assert.ok(combinatorSchema);
assert.deepEqual(unresolvedRefs(combinatorSchema), []);

// RFC 6901 supports both '~' and '/' escaping in property names.
const fullyEscapedPointerTool = {
  name: "fully_escaped_pointer_probe",
  description: "Tool with a fully escaped JSON Pointer",
  parameters: {
    type: "object",
    properties: { value: { $ref: "#/$defs/Envelope/properties/a~0b~1c" } },
    $defs: {
      Envelope: { type: "object", properties: { "a~b/c": { type: "boolean" } } },
    },
  },
} as Tool;
assert.deepEqual(
  convertTools([fullyEscapedPointerTool])?.[0]?.functionDeclarations[0]?.parametersJsonSchema,
  { type: "object", properties: { value: { type: "boolean" } } },
);

// RFC 6901 array tokens resolve schemas selected from combinator arrays.
const arrayPointerTool = {
  name: "array_pointer_probe",
  description: "Tool with an array-index local JSON Pointer",
  parameters: {
    type: "object",
    properties: { value: { $ref: "#/$defs/Value/anyOf/0" } },
    $defs: { Value: { anyOf: [{ type: "integer" }, { type: "string" }] } },
  },
} as Tool;
assert.deepEqual(
  convertTools([arrayPointerTool])?.[0]?.functionDeclarations[0]?.parametersJsonSchema,
  { type: "object", properties: { value: { type: "integer" } } },
);

// Property names may themselves be JSON Schema keywords and must remain ordinary property names.
const keywordNamedPropertiesTool = {
  name: "keyword_named_properties_probe",
  description: "Tool with keyword-like property names",
  parameters: {
    type: "object",
    properties: {
      definitions: { type: "string" },
      $ref: { type: "number" },
    },
  },
} as Tool;
assert.deepEqual(
  convertTools([keywordNamedPropertiesTool])?.[0]?.functionDeclarations[0]?.parametersJsonSchema,
  {
    type: "object",
    properties: { definitions: { type: "string" }, $ref: { type: "number" } },
  },
);

// Bound fan-out from untrusted MCP schemas instead of expanding references indefinitely.
const expansionBudgetTool = {
  name: "expansion_budget_probe",
  description: "Tool with excessive repeated references",
  parameters: {
    type: "object",
    properties: {
      value: {
        anyOf: Array.from({ length: 4_000 }, () => ({ $ref: "#/$defs/Value" })),
      },
    },
    $defs: { Value: { type: "string" } },
  },
} as Tool;
resetDiagnosticsForTests();
assert.equal(convertTools([expansionBudgetTool]), undefined);
assert.match(getLastDiagnostics().toolSchemaWarnings || "", /expansion exceeded.*nodes/i);

// MCP servers can expose external or malformed refs. They are isolated instead of poisoning all tools.
const externalRefTool = {
  name: "external_ref_probe",
  description: "Tool with an unsupported external reference",
  parameters: {
    type: "object",
    properties: { value: { $ref: "https://example.test/schema.json#/Value" } },
  },
} as Tool;
const schemasWithExternalRef = convertTools([refTool, externalRefTool])?.[0]?.functionDeclarations;
assert.equal(schemasWithExternalRef?.length, 1);
assert.equal(schemasWithExternalRef?.[0]?.name, "ref_probe");

// The legacy Claude/GPT bridge receives the same fully inlined schema before its allowlist pass.
const legacyStitchSchema = convertTools([stitchDesignSystemTool], true)?.[0]
  ?.functionDeclarations[0]?.parameters as Record<string, unknown>;
assert.ok(legacyStitchSchema);
assert.deepEqual(unresolvedRefs(legacyStitchSchema), []);
assert.deepEqual(
  ((legacyStitchSchema.properties as Record<string, Record<string, unknown>>).designSystem
    .properties as Record<string, Record<string, unknown>>).theme.type,
  "object",
);

assert.match(
  friendlyAntigravityError(400, JSON.stringify({ error: { message: "Unknown name nullable" } })),
  /Unknown name nullable/i,
);

const trailingModelError = friendlyAntigravityError(
  400,
  JSON.stringify({ error: { message: "Requests ending with a model turn are not supported." } }),
);
assert.match(trailingModelError, /message boundary/i);
assert.match(trailingModelError, /new session|user message/i);
assert.ok(!/re-login/i.test(trailingModelError));

const functionCallBoundaryError = friendlyAntigravityError(
  400,
  JSON.stringify({
    error: {
      message:
        "Please ensure that function call turn comes immediately after a user turn or after a function response turn.",
    },
  }),
);
assert.match(functionCallBoundaryError, /function-call message boundary/i);
assert.match(functionCallBoundaryError, /new session/i);
assert.match(functionCallBoundaryError, /re-login is not required/i);
assert.equal(mapStopReason("STOP"), StopReason.Stop);
assert.equal(mapStopReason("MAX_TOKENS"), StopReason.Length);
assert.equal(mapStopReason("OTHER"), StopReason.Error);
assert.equal(mapStopReason(undefined), StopReason.Stop);

assert.match(friendlyAntigravityError(401, "nope"), /authentication failed/i);
assert.match(
  friendlyAntigravityError(429, "Individual quota reached. Resets in 1h"),
  /Quota reached/,
);
// Issue #49: transient 429 with generic "Resource has been exhausted (e.g. check quota)."
// must be classified as rate limited with retryable tokens (429, ResourceExhausted) so Pi retries.
const transient429Error = friendlyAntigravityError(
  429,
  JSON.stringify({
    error: {
      code: 429,
      message: "Resource has been exhausted (e.g. check quota).",
      status: "RESOURCE_EXHAUSTED",
    },
  }),
);
assert.ok(!/Quota reached/i.test(transient429Error), "transient 429 must not be classified as Quota reached");
assert.match(transient429Error, /Rate limited by Antigravity \(429 ResourceExhausted\)/);
assert.match(transient429Error, /retrying automatically/);

// Real quota walls must remain non-retryable Quota reached
const quotaResetError = friendlyAntigravityError(
  429,
  JSON.stringify({ error: { message: "Quota exceeded. Resets in 6 days." } }),
);
assert.match(quotaResetError, /Quota reached\. Please wait 6 days\./);

const quotaWeeklyLimitError = friendlyAntigravityError(
  429,
  JSON.stringify({ error: { message: "You have exceeded your weekly limit." } }),
);
assert.match(quotaWeeklyLimitError, /Quota reached\./);
assert.ok(!/Rate limited/i.test(quotaWeeklyLimitError));

// Transient throttles and rate limits must be classified as retryable rate limits
const plainThrottleError = friendlyAntigravityError(429, "Too many requests, slow down.");
assert.match(plainThrottleError, /Rate limited by Antigravity \(429 ResourceExhausted\)/);

const rateLimitReachedError = friendlyAntigravityError(429, "Rate limit reached, please slow down.");
assert.match(rateLimitReachedError, /Rate limited by Antigravity \(429 ResourceExhausted\)/);
assert.ok(!/Quota reached/i.test(rateLimitReachedError));

// Google Cloud standard per-minute quota exceeded error should also be retryable
const perMinuteQuotaError = friendlyAntigravityError(
  429,
  "Quota exceeded for quota metric 'Generate Content API requests' and limit 'Generate Content API requests per minute'.",
);
assert.match(perMinuteQuotaError, /Rate limited by Antigravity \(429 ResourceExhausted\)/);
assert.ok(!/Quota reached/i.test(perMinuteQuotaError));

// Verify compatibility with Pi's retry classifier
assert.equal(
  isRetryableAssistantError({
    role: "assistant",
    stopReason: "error",
    errorMessage: perMinuteQuotaError,
  } as unknown as Parameters<typeof isRetryableAssistantError>[0]),
  true,
  "per-minute quota error must be retryable by Pi",
);
assert.equal(
  isRetryableAssistantError({
    role: "assistant",
    stopReason: "error",
    errorMessage: transient429Error,
  } as unknown as Parameters<typeof isRetryableAssistantError>[0]),
  true,
  "transient 429 must be retryable by Pi",
);
assert.equal(
  isRetryableAssistantError({
    role: "assistant",
    stopReason: "error",
    errorMessage: quotaResetError,
  } as unknown as Parameters<typeof isRetryableAssistantError>[0]),
  false,
  "quota reset wall must not be retryable by Pi",
);
assert.equal(
  isRetryableAssistantError({
    role: "assistant",
    stopReason: "error",
    errorMessage: quotaWeeklyLimitError,
  } as unknown as Parameters<typeof isRetryableAssistantError>[0]),
  false,
  "quota weekly limit must not be retryable by Pi",
);
assert.equal(
  isRetryableAssistantError({
    role: "assistant",
    stopReason: "error",
    errorMessage: plainThrottleError,
  } as unknown as Parameters<typeof isRetryableAssistantError>[0]),
  true,
  "plain throttle must be retryable by Pi",
);
assert.equal(
  isRetryableAssistantError({
    role: "assistant",
    stopReason: "error",
    errorMessage: rateLimitReachedError,
  } as unknown as Parameters<typeof isRetryableAssistantError>[0]),
  true,
  "rate limit reached must be retryable by Pi",
);

assert.match(
  friendlyAntigravityError(400, JSON.stringify({ error: { message: "Unknown name anyOf" } })),
  /request format was rejected/i,
);
assert.match(
  friendlyAntigravityError(404, "Requested entity was not found"),
  /not available right now/i,
);

const seedA = stableProjectId("user@example.com");
const seedB = stableProjectId("user@example.com");
const seedC = stableProjectId("other@example.com");
assert.equal(seedA, seedB);
assert.notEqual(seedA, seedC);
assert.match(seedA, /^[0-9a-f-]{36}$/);

const model = {
  id: "claude-sonnet-4-6",
  name: "Claude",
  api: "antigravity-api",
  provider: "antigravity",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000,
  maxTokens: 64000,
} as Model<Api>;

const context = {
  messages: [
    { role: "user", content: "hello", timestamp: Date.now() },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", thinkingSignature: "test-signature" },
        { type: "text", text: "hi" },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-sonnet-4-6",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "file contents" }],
      isError: false,
      timestamp: Date.now(),
    },
  ],
} as Context;

const contents = convertMessages(model, context, "claude-sonnet-4-6");
assert.equal(contents.length, 3);
assert.equal(contents[0]?.role, "user");
assert.deepEqual(contents[1]?.parts[0], {
  thought: true,
  text: "plan",
  thoughtSignature: "test-signature",
});
assert.ok(
  contents[1]?.parts.some((part) => "functionCall" in part && part.functionCall.id === "call-1"),
);
assert.ok(
  contents[2]?.parts.some(
    (part) =>
      "functionResponse" in part &&
      part.functionResponse.id === "call-1" &&
      "output" in part.functionResponse.response,
  ),
);

// Test consecutive same-role message merging
const consecutiveContext = {
  messages: [
    { role: "user", content: "question 1", timestamp: Date.now() },
    { role: "user", content: "question 2", timestamp: Date.now() },
    {
      role: "assistant",
      content: [{ type: "text", text: "answer 1" }],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-sonnet-4-6",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "answer 2" }],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-sonnet-4-6",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    },
  ],
} as Context;
const mergedContents = convertMessages(model, consecutiveContext, "claude-sonnet-4-6");
assert.equal(mergedContents.length, 3);
assert.equal(mergedContents[0]?.role, "user");
assert.equal(mergedContents[0]?.parts.length, 2);
assert.equal(mergedContents[1]?.role, "model");
assert.equal(mergedContents[1]?.parts.length, 2);
assert.deepEqual(mergedContents[2], {
  role: "user",
  parts: [{ text: "Continue the active task using the available instructions and context." }],
});

// Test Base64 Image data URL prefix stripping
const imageContext = {
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "check image" },
        { type: "image", data: "data:image/jpeg;base64,/9j/4AAQSkZJRg==", mimeType: "image/jpeg" },
      ],
      timestamp: Date.now(),
    },
  ],
} as Context;
const imageContents = convertMessages(model, imageContext, "gemini-3.7-flash-tiered");
assert.equal(imageContents[0]?.parts.length, 2);
const imgPart = imageContents[0]?.parts[1];
assert.ok(imgPart && "inlineData" in imgPart);
assert.equal(imgPart.inlineData.data, "/9j/4AAQSkZJRg==");
assert.equal(imgPart.inlineData.mimeType, "image/jpeg");

// Test max output token limits per runtime model
assert.equal(getMaxOutputTokens("gemini-3.5-flash-lite", "gemini-3.5-flash-lite"), 65536);
assert.equal(getMaxOutputTokens("gemini-3.8-flash", "gemini-3.8-flash-low"), 65536);
assert.equal(getMaxOutputTokens("gemini-3.7-flash", "gemini-3.7-flash-tiered"), 65536);
assert.equal(getMaxOutputTokens("gemini-3.6-flash", "gemini-3.6-flash-low"), 65536);
assert.equal(getMaxOutputTokens("gemini-3.1-pro", "gemini-3.1-pro-low"), 65535);
assert.equal(getMaxOutputTokens("claude-sonnet-4-6", "claude-sonnet-4-6"), 64000);
assert.equal(getMaxOutputTokens("claude-opus-5-5", "claude-opus-5-5"), 128000);
assert.equal(getMaxOutputTokens("claude-sonnet-5-5", "claude-sonnet-5-5"), 128000);
assert.equal(getMaxOutputTokens("claude-opus-5-5"), 128000);
assert.equal(getMaxOutputTokens("gpt-oss-120b", "gpt-oss-120b-medium"), 32768);
assert.equal(getMaxOutputTokens("gemini-4-hydrogen", "gemini-4-hydrogen-high"), 262144);
assert.equal(getMaxOutputTokens("gemini-4-hydrogen", "gemini-4-hydrogen-xhigh"), 262144);
assert.equal(getMaxOutputTokens("gemini-4-hydrogen", "gemini-4-hydrogen-sonar"), 65536);
assert.equal(ANTIGRAVITY_ROUTING["gemini-helium"]?.defaultRequestId, "gemini-helium-high");
assert.equal(getMaxOutputTokens("gemini-helium", "gemini-helium-high"), 262144);
assert.equal(getContextWindow("gemini-helium", "gemini-helium-high"), 524288);
assert.equal(getContextWindow("gemini-helium", "gemini-helium-xhigh"), 524288);

// Test fallback runtime models — all retired targets removed, everything returns undefined
assert.equal(getFallbackRuntimeModel("gemini-3.8-flash-low"), undefined);
assert.equal(getFallbackRuntimeModel("gemini-3.8-flash-medium"), undefined);
assert.equal(getFallbackRuntimeModel("gemini-3.8-flash-high"), undefined);
assert.equal(getFallbackRuntimeModel("gemini-3.8-flash"), undefined);
assert.equal(getFallbackRuntimeModel("gemini-3.7-flash-low"), undefined);
assert.equal(getFallbackRuntimeModel("claude-sonnet-4-6"), undefined);

// Test buildRequest output token clamping
const dummyContext: Context = {
  messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
};

// Case A: Omitted maxTokens -> uses model's max output token limit
const reqA = buildRequest(model, dummyContext, "test-proj", {}, "claude-sonnet-4-6");
assert.equal(reqA.request.generationConfig?.maxOutputTokens, 64000);

// Case B: Oversized maxTokens (e.g. 100000) -> clamped to model ceiling
const reqB = buildRequest(
  model,
  dummyContext,
  "test-proj",
  { maxTokens: 100000 },
  "claude-sonnet-4-6",
);
assert.equal(reqB.request.generationConfig?.maxOutputTokens, 64000);

// Case C: Small maxTokens (e.g. 2048) -> preserved
const reqC = buildRequest(
  model,
  dummyContext,
  "test-proj",
  { maxTokens: 2048 },
  "claude-sonnet-4-6",
);
assert.equal(reqC.request.generationConfig?.maxOutputTokens, 2048);

// Case D: Gemini 3.1 Pro oversized (e.g. 65536) -> clamped to 65535
const proModel = { ...model, id: "gemini-3.1-pro", maxTokens: 65535 };
const reqD = buildRequest(
  proModel,
  dummyContext,
  "test-proj",
  { maxTokens: 65536 },
  "gemini-3.1-pro-low",
);
assert.equal(reqD.request.generationConfig?.maxOutputTokens, 65535);

// Case D2: Claude 5.5 allows 128000 maxOutputTokens (not clamped to legacy 64000)
const claude55Model = { ...model, id: "claude-opus-5-5", maxTokens: 128000 };
const reqClaude55 = buildRequest(
  claude55Model,
  dummyContext,
  "test-proj",
  { maxTokens: 128000 },
  "claude-opus-5-5",
);
assert.equal(reqClaude55.request.generationConfig?.maxOutputTokens, 128000);

// Case E: Gemini models send thinkingBudget (high: -1, medium: 4000, low: 1000, off: 0)
const flash38Model = { ...model, id: "gemini-3.8-flash", maxTokens: 65536 };
for (const [reasoning, thinkingBudget, runtime] of [
  ["low", 1000, "gemini-3.8-flash-low"],
  ["medium", 4000, "gemini-3.8-flash-medium"],
  ["high", -1, "gemini-3.8-flash-high"],
] as const) {
  const request = buildRequest(flash38Model, dummyContext, "test-proj", { reasoning }, runtime);
  assert.equal(request.request.generationConfig?.thinkingConfig?.thinkingBudget, thinkingBudget);
  assert.equal(request.request.generationConfig?.thinkingConfig?.includeThoughts, true);
}

const heliumModel = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-helium")! as Model<Api>;
assert.equal(heliumModel.contextWindow, 524288);
assert.equal(heliumModel.maxTokens, 262144);
for (const [reasoning, thinkingLevel, runtime] of [
  ["off", "LOW", "gemini-helium-low"],
  ["low", "LOW", "gemini-helium-low"],
  ["medium", "MEDIUM", "gemini-helium-medium"],
  ["high", "HIGH", "gemini-helium-high"],
  ["xhigh", 100, "gemini-helium-xhigh"],
] as const) {
  const req = buildRequest(heliumModel, dummyContext, "test-proj", { reasoning }, runtime);
  const genConfig = req.request.generationConfig!;
  assert.deepEqual(Object.keys(genConfig), ["maxOutputTokens", "thinkingConfig"]);
  assert.deepEqual(genConfig.thinkingConfig, { includeThoughts: true, thinkingLevel });
  assert.equal("thinkingBudget" in genConfig.thinkingConfig!, false);
  assert.equal(genConfig.maxOutputTokens, 262144);
}
const hydrogenRoutingModel = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-hydrogen")! as Model<Api>;
for (const [reasoning, thinkingLevel, runtime] of [
  ["off", "LOW", "gemini-4-hydrogen-low"],
  ["low", "LOW", "gemini-4-hydrogen-low"],
  ["medium", "MEDIUM", "gemini-4-hydrogen-medium"],
  ["high", "HIGH", "gemini-4-hydrogen-high"],
  ["xhigh", 100, "gemini-4-hydrogen-xhigh"],
] as const) {
  const req = buildRequest(hydrogenRoutingModel, dummyContext, "test-proj", { reasoning }, runtime);
  const genConfig = req.request.generationConfig!;
  assert.deepEqual(Object.keys(genConfig), ["maxOutputTokens", "thinkingConfig"]);
  assert.deepEqual(genConfig.thinkingConfig, { includeThoughts: true, thinkingLevel });
  assert.equal("thinkingBudget" in genConfig.thinkingConfig!, false);
  assert.equal(genConfig.maxOutputTokens, 262144);
}
assert.equal(getThinkingConfig("gemini-helium", undefined), undefined);
assert.equal(getThinkingConfig("gemini-helium", "off"), undefined);
assert.equal(getThinkingConfig("gemini-4-hydrogen", undefined), undefined);
assert.equal(getThinkingConfig("gemini-4-hydrogen", "off"), undefined);
assert.deepEqual(getThinkingConfig("gemini-helium-disabled", "off"), {
  includeThoughts: false,
  thinkingBudget: 0,
});
assert.deepEqual(getThinkingConfig("gemini-4-hydrogen-disabled", "off"), {
  includeThoughts: false,
  thinkingBudget: 0,
});
assert.deepEqual(getThinkingConfig("gemini-helium-high", undefined), {
  includeThoughts: true,
  thinkingLevel: "HIGH",
});
assert.deepEqual(getThinkingConfig("gemini-4-hydrogen-xhigh", "off"), {
  includeThoughts: true,
  thinkingLevel: 100,
});

const flash37Model = { ...model, id: "gemini-3.7-flash", maxTokens: 65536 };
const flash37 = buildRequest(flash37Model, dummyContext, "test-proj", { reasoning: "high" }, "gemini-3.7-flash-high");
assert.equal(flash37.request.generationConfig?.thinkingConfig?.thinkingBudget, -1);
assert.equal(flash37.request.generationConfig?.thinkingConfig?.includeThoughts, true);

const flash36 = buildRequest(
  { ...model, id: "gemini-3.6-flash", maxTokens: 65536 },
  dummyContext,
  "test-proj",
  { reasoning: "medium" },
  "gemini-3.6-flash-medium",
);
assert.equal(flash36.request.generationConfig?.thinkingConfig?.thinkingBudget, 4000);
assert.equal(flash36.request.generationConfig?.thinkingConfig?.includeThoughts, true);

const flash37Off = buildRequest(
  flash37Model,
  dummyContext,
  "test-proj",
  { reasoning: "off" },
  "gemini-3.7-flash-low",
);
assert.equal(flash37Off.request.generationConfig?.thinkingConfig?.includeThoughts, false);
assert.equal(flash37Off.request.generationConfig?.thinkingConfig?.thinkingBudget, 0);

const flash35 = buildRequest(
  { ...model, id: "gemini-3.5-flash", maxTokens: 65536 },
  dummyContext,
  "test-proj",
  { reasoning: "medium" },
  "gemini-3.5-flash-low",
);
assert.equal(flash35.request.generationConfig?.thinkingConfig?.thinkingBudget, 4000);
assert.match(flash35.requestId, /^agent\//);
assert.ok(flash35.request.labels?.trajectory_id);

const claudeReq = buildRequest(
  model,
  dummyContext,
  "test-proj",
  { reasoning: "high" },
  "claude-sonnet-4-6",
);
assert.equal(claudeReq.request.generationConfig?.thinkingConfig?.thinkingBudget, 1024);
assert.equal(claudeReq.request.generationConfig?.thinkingConfig?.includeThoughts, true);

const crossProviderOverride = buildRequest(
  flash37Model,
  dummyContext,
  "test-proj",
  { reasoning: "high" },
  "claude-sonnet-4-6",
);
assert.equal(
  crossProviderOverride.request.generationConfig?.thinkingConfig?.thinkingBudget,
  1024,
  "thinking configuration follows the effective runtime override",
);

const gptOssOverrideModel = { ...model, id: "gpt-oss-120b", maxTokens: 32768 };
const gptOssReq = buildRequest(
  gptOssOverrideModel,
  dummyContext,
  "test-proj",
  { reasoning: "medium" },
  "gpt-oss-120b-medium",
);
assert.equal(gptOssReq.request.generationConfig?.thinkingConfig?.thinkingBudget, 8192);
assert.equal(gptOssReq.request.generationConfig?.thinkingConfig?.includeThoughts, true);

const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const geminiRuntime = "gemini-3.7-flash-low";
const validSig = "QkFTRTY0LXRlc3Qtc2lnbmF0dXJlLXRlc3QxMjM0NTY=";


const continuationText = "Continue the active task using the available instructions and context.";

// A normal assistant text reply must not leave the Antigravity request ending in a model turn.
const assistantTailContext = {
  messages: [
    { role: "user", content: "Summarize this file.", timestamp: Date.now() },
    {
      role: "assistant",
      content: [{ type: "text", text: "The file defines the request adapter." }],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "stop",
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const assistantTailContents = convertMessages(flash37Model, assistantTailContext, geminiRuntime);
assert.deepEqual(
  assistantTailContents.map((turn) => turn.role),
  ["user", "model", "user"],
  "a text assistant tail must receive a user continuation",
);
assert.deepEqual(assistantTailContents[1]?.parts, [
  { text: "The file defines the request adapter." },
]);
assert.deepEqual(assistantTailContents[2]?.parts, [{ text: continuationText }]);

const userTailContext = {
  messages: [
    { role: "user", content: "First request.", timestamp: Date.now() },
    { role: "user", content: "Second request.", timestamp: Date.now() },
  ],
} as Context;
const userTailContents = convertMessages(flash37Model, userTailContext, geminiRuntime);
assert.deepEqual(userTailContents, [
  { role: "user", parts: [{ text: "First request." }, { text: "Second request." }] },
]);

const unresolvedToolCallContext = {
  messages: [
    { role: "user", content: "Read package.json.", timestamp: Date.now() },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-missing-result",
          name: "read",
          arguments: { path: "package.json" },
          thoughtSignature: validSig,
        },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
let unresolvedToolCallError: unknown;
try {
  convertMessages(flash37Model, unresolvedToolCallContext, geminiRuntime);
} catch (error) {
  unresolvedToolCallError = error;
}
assert.ok(unresolvedToolCallError instanceof Error);
assert.match(unresolvedToolCallError.message, /missing tool result/i);

// Truncated/compacted history can begin with an assistant function call. Antigravity
// requires that call turn to have an immediately preceding user boundary.
const leadingToolCallContext = {
  messages: [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-leading",
          name: "read",
          arguments: { path: "package.json" },
          thoughtSignature: validSig,
        },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "call-leading",
      toolName: "read",
      content: [{ type: "text", text: "package contents" }],
      isError: false,
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const leadingToolCallContents = convertMessages(
  flash37Model,
  leadingToolCallContext,
  geminiRuntime,
 );
assert.deepEqual(
  leadingToolCallContents.map((turn) => turn.role),
  ["user", "model", "user"],
  "a leading function call must receive a preceding user bridge",
);
assert.deepEqual(leadingToolCallContents[0]?.parts, [{ text: continuationText }]);
assert.ok(leadingToolCallContents[1]?.parts.every((part) => "functionCall" in part));
assert.ok(leadingToolCallContents[2]?.parts.every((part) => "functionResponse" in part));
const multimodalResultContext = {
  messages: [
    { role: "user", content: "take screenshot", timestamp: Date.now() },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-shot",
          name: "screenshot",
          arguments: {},
          thoughtSignature: validSig,
        },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "call-shot",
      toolName: "screenshot",
      content: [
        { type: "text", text: "captured" },
        { type: "image", data: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" },
      ],
      isError: false,
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const convertedMultimodal = convertMessages(flash37Model, multimodalResultContext, geminiRuntime);
assert.equal(convertedMultimodal.length, 3);
assert.equal(convertedMultimodal[2]?.role, "user");
assert.equal(convertedMultimodal[2]?.parts.length, 2);
assert.ok(convertedMultimodal[2]?.parts.some((p) => "functionResponse" in p));
assert.ok(
  convertedMultimodal[2]?.parts.some((p) => "inlineData" in p && p.inlineData.mimeType === "image/png"),
);

const crossThinkingContext = {
  messages: [
    { role: "user", content: "hi", timestamp: Date.now() },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "cross model internal monologue" },
        { type: "text", text: "visible answer" },
      ],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude-opus-4-6",
      usage: zeroUsage,
      stopReason: "stop",
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const convertedCross = convertMessages(flash37Model, crossThinkingContext, geminiRuntime);
assert.equal(convertedCross[1]?.parts.length, 1);
assert.deepEqual(convertedCross[1]?.parts[0], { text: "visible answer" });

const unsignedToolContext = {
  messages: [
    { role: "user", content: "read file", timestamp: Date.now() },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-prev-1", name: "read", arguments: { path: "main.ts" } },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-4o",
      usage: zeroUsage,
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "call-prev-1",
      toolName: "read",
      content: [{ type: "text", text: "file content" }],
      isError: false,
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const convertedUnsigned = convertMessages(flash37Model, unsignedToolContext, geminiRuntime);
assert.equal(convertedUnsigned.length, 1);
assert.equal(convertedUnsigned[0]?.role, "user");
assert.ok(
  convertedUnsigned[0]?.parts.some((p) => "text" in p && p.text.includes("Observation from `read`")),
);

const parallelSignedContext = {
  messages: [
    { role: "user", content: "read two files", timestamp: Date.now() },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call-1",
          name: "read",
          arguments: { path: "a.ts" },
          thoughtSignature: validSig,
        },
        { type: "toolCall", id: "call-2", name: "read", arguments: { path: "b.ts" } },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "toolUse",
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "content a" }],
      isError: false,
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "call-2",
      toolName: "read",
      content: [{ type: "text", text: "content b" }],
      isError: false,
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const convertedParallel = convertMessages(flash37Model, parallelSignedContext, geminiRuntime);
assert.equal(convertedParallel.length, 3);
assert.equal(convertedParallel[1]?.role, "model");
assert.equal(convertedParallel[1]?.parts.length, 2);
assert.ok(
  convertedParallel[1]?.parts.every((p) => "functionCall" in p),
  "all parallel calls in signed turn remain functionCalls",
);
assert.equal(convertedParallel[2]?.role, "user");
assert.equal(convertedParallel[2]?.parts.length, 2);
assert.ok(
  convertedParallel[2]?.parts.every((p) => "functionResponse" in p),
  "all parallel results remain functionResponses",
);

const abortedContext = {
  messages: [
    { role: "user", content: "hi", timestamp: Date.now() },
    {
      role: "assistant",
      content: [{ type: "text", text: "partial" }],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "aborted",
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const convertedAborted = convertMessages(flash37Model, abortedContext, geminiRuntime);
assert.equal(convertedAborted.length, 1);
assert.equal(convertedAborted[0]?.role, "user");

const withPiPrompt = buildRequest(
  flash37Model,
  { ...dummyContext, systemPrompt: "You are Pi. Follow AGENTS.md." },
  "test-proj",
  {},
  "gemini-3.7-flash-low",
);
assert.equal(withPiPrompt.request.systemInstruction.parts.length, 1);
assert.equal(withPiPrompt.request.systemInstruction.parts[0]?.text, "You are Pi. Follow AGENTS.md.");

// Skill-only turns are injected instructions, not user prompts. The request remains
// valid without inventing a user message, and the Skill is preserved as system context.
const skillOnlyContext = {
  messages: [
    {
      role: "user",
      content: '<skill name="smart-commit-grouping">Group commits by intent.</skill>',
      timestamp: Date.now(),
    },
  ],
} as Context;
const skillOnlyRequest = buildRequest(
  flash37Model,
  skillOnlyContext,
  "test-proj",
  {},
  "gemini-3.7-flash-low",
);
// Builtin system parts sum > 126 chars → inlined into user turn
assert.equal(skillOnlyRequest.request.contents.length, 1);
assert.equal(skillOnlyRequest.request.contents[0]?.role, "user");
assert.ok(
  (skillOnlyRequest.request.contents[0]?.parts[0] as { text: string })?.text.includes(
    "You are a coding agent helping the user with their project.",
  ),
  "inlined system instruction must contain builtin persona",
);
assert.ok(
  (skillOnlyRequest.request.contents[0]?.parts[0] as { text: string })?.text.includes("Group commits by intent."),
  "inlined system instruction must contain skill text",
);
assert.equal(skillOnlyRequest.request.systemInstruction, undefined);

const systemOnlyRequest = buildRequest(
  flash37Model,
  { messages: [], systemPrompt: "Follow the repository conventions." } as Context,
  "test-proj",
  {},
  "gemini-3.7-flash-low",
);
assert.equal(systemOnlyRequest.request.contents[0]?.parts[0]?.text, "Apply the active system instructions.");
assert.equal(
  systemOnlyRequest.request.systemInstruction.parts[0]?.text,
  "Follow the repository conventions.",
);

const skillAndUserContext = {
  messages: [
    {
      role: "user",
      content:
        '<skill name="smart-commit-grouping">Group commits by intent.</skill> Commit the staged changes.',
      timestamp: Date.now(),
    },
  ],
} as Context;
const skillAndUserRequest = buildRequest(
  flash37Model,
  skillAndUserContext,
  "test-proj",
  {},
  "gemini-3.7-flash-low",
);
// Builtin system parts sum > 126 chars → inlined; user text preserved after it
assert.ok(
  (skillAndUserRequest.request.contents[0]?.parts[0] as { text: string })?.text.includes(
    "You are a coding agent helping the user with their project.",
  ),
  "inlined system instruction must contain builtin persona",
);
assert.equal(
  (skillAndUserRequest.request.contents[0]?.parts[1] as { text: string })?.text,
  " Commit the staged changes.",
);
assert.equal(skillAndUserRequest.request.systemInstruction, undefined);

// Tool-result-only turns also need no synthetic user text.
const toolResultOnlyContext = {
  messages: [
    {
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "file contents" }],
      isError: false,
      timestamp: Date.now(),
    },
  ],
} as unknown as Context;
const toolResultOnlyRequest = buildRequest(
  flash37Model,
  toolResultOnlyContext,
  "test-proj",
  {},
  "gemini-3.7-flash-low",
);
assert.equal(toolResultOnlyRequest.request.contents.length, 1);
assert.equal(toolResultOnlyRequest.request.contents[0]?.role, "user");
assert.ok(
  toolResultOnlyRequest.request.contents[0]?.parts.some((part) => "functionResponse" in part),
);
// Builtin system parts sum > 126 chars → inlined; continuation text preserved
assert.ok(
  toolResultOnlyRequest.request.contents[0]?.parts.some(
    (part) => "text" in part && part.text.includes("You are a coding agent helping the user"),
  ),
);
assert.ok(
  toolResultOnlyRequest.request.contents[0]?.parts.some(
    (part) => "text" in part && part.text === "Continue the active task using the available instructions and context.",
  ),
);
assert.equal(toolResultOnlyRequest.request.systemInstruction, undefined);

const fallbackPersona = buildRequest(flash37Model, dummyContext, "test-proj", {}, "gemini-3.7-flash-low");
// Builtin system parts sum > 126 chars → inlined; no systemInstruction on wire
assert.equal(fallbackPersona.request.systemInstruction, undefined);
assert.match(
  (fallbackPersona.request.contents[0]?.parts[0] as { text: string })?.text || "",
  /^You are a coding agent helping the user with their project\./,
);
// buildRequest with no systemPrompt must never emit the 429-triggering fingerprint
assert.ok(
  !/pair programming with a user to solve coding tasks|Be concise, practical, and tool-aware/i.test(
    JSON.stringify(fallbackPersona.request),
  ),
  "fallback system instruction must not contain the blocked fingerprint",
);

// Retired models no longer in ANTIGRAVITY_MODELS; verify cold-start seed pricing
const hydrogenCost = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-hydrogen")?.cost;
assert.equal(hydrogenCost?.input, 1.5);
assert.equal(hydrogenCost?.output, 7.5);
const flashLiteCost = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-3.5-flash-lite")?.cost;
assert.equal(flashLiteCost?.input, 0.3);
assert.equal(flashLiteCost?.output, 2.5);
const heliumCost = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-helium")?.cost;
assert.equal(heliumCost?.input, 1.5);
assert.equal(heliumCost?.output, 7.5);
assert.equal(heliumCost?.cacheRead, 0.075);

// Wire fingerprint: User-Agent format (pure agy CLI) & platform/arch normalization
{
  const expectedOs =
    process.platform === "win32"
      ? "windows"
      : process.platform === "darwin"
        ? "darwin"
        : process.platform === "linux"
          ? "linux"
          : process.platform;
  const expectedArch =
    process.arch === "x64" ? "amd64" : process.arch === "ia32" ? "386" : process.arch;
  assert.equal(
    defaultUserAgent(),
    `antigravity/cli/1.6.1 (aidev_client; os_type=${expectedOs}; arch=${expectedArch}; cl=1048171266; auth_method=consumer)`,
  );
  assert.equal(
    defaultUserAgent("win32", "x64"),
    "antigravity/cli/1.6.1 (aidev_client; os_type=windows; arch=amd64; cl=1048171266; auth_method=consumer)",
  );
  assert.equal(
    defaultUserAgent("darwin", "arm64"),
    "antigravity/cli/1.6.1 (aidev_client; os_type=darwin; arch=arm64; cl=1048171266; auth_method=consumer)",
  );
  assert.equal(
    defaultUserAgent("linux", "x64"),
    "antigravity/cli/1.6.1 (aidev_client; os_type=linux; arch=amd64; cl=1048171266; auth_method=consumer)",
  );
  assert.equal(
    defaultUserAgent("linux", "ia32"),
    "antigravity/cli/1.6.1 (aidev_client; os_type=linux; arch=386; cl=1048171266; auth_method=consumer)",
  );
  assert.equal(
    defaultUserAgent("freebsd", "riscv64"),
    "antigravity/cli/1.6.1 (aidev_client; os_type=freebsd; arch=riscv64; cl=1048171266; auth_method=consumer)",
  );
}

// Wire fingerprint: Headers hygiene & environment isolation
const savedUserAgent = process.env.ANTIGRAVITY_USER_AGENT;
const savedNoagyUserAgent = process.env.NOAGY_USER_AGENT;
try {
  delete process.env.ANTIGRAVITY_USER_AGENT;
  delete process.env.NOAGY_USER_AGENT;

  const defaultHeaders = antigravityHeaders("test-token-xyz");
  assert.equal(defaultHeaders.Authorization, "Bearer test-token-xyz");
  assert.equal(defaultHeaders["Content-Type"], "application/json");
  assert.equal(defaultHeaders["User-Agent"], defaultUserAgent());
  assert.equal(defaultHeaders["Accept-Encoding"], "gzip");
  assert.equal(defaultHeaders["X-Goog-Api-Client"], undefined);
  assert.equal(defaultHeaders["Client-Metadata"], undefined);
  assert.equal(defaultHeaders["Accept"], undefined);

  // Wire fingerprint: Custom User-Agent override
  process.env.ANTIGRAVITY_USER_AGENT = "custom-agent/1.0";
  const overriddenHeaders = antigravityHeaders("test-token-xyz");
  assert.equal(overriddenHeaders["User-Agent"], "custom-agent/1.0");
  assert.equal(overriddenHeaders["Accept-Encoding"], "gzip");
} finally {
  if (savedUserAgent !== undefined) process.env.ANTIGRAVITY_USER_AGENT = savedUserAgent;
  else delete process.env.ANTIGRAVITY_USER_AGENT;
  if (savedNoagyUserAgent !== undefined) process.env.NOAGY_USER_AGENT = savedNoagyUserAgent;
  else delete process.env.NOAGY_USER_AGENT;
}
const EXPECTED_10_LABEL_KEYS = [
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
];

// Wire fingerprint: Envelope & labels normalization (agy 1.6.1)
// 1. antigravityRequestEnvelope backwards compatibility and options support
const envDefault = antigravityRequestEnvelope("gemini-3.7-flash-high", false);
assert.deepEqual(Object.keys(envDefault.labels), EXPECTED_10_LABEL_KEYS);
assert.equal(envDefault.labels.last_step_index, "0");
assert.equal(envDefault.labels.request_id, `${envDefault.labels.trajectory_id}-0`);
assert.equal(envDefault.labels.root_cascade_id, envDefault.labels.cascade_id);
assert.equal(envDefault.labels.trajectory_source, "CORTEX_TRAJECTORY_SOURCE_CLI");
assert.equal(envDefault.labels.used_claude, "false");
assert.equal(envDefault.labels.used_claude_conservative, "false");
assert.equal(envDefault.labels.used_non_gemini_model, "false");
assert.equal(envDefault.labels.model_enum, "MODEL_PLACEHOLDER_M298");
assert.match(envDefault.requestId, /^agent\/[0-9a-f-]+\/\d+\/[0-9a-f-]+\/1$/);
assert.ok(envDefault.requestId.startsWith(`agent/${envDefault.labels.cascade_id}/`));

const envClaude = antigravityRequestEnvelope("claude-sonnet-4-6", true);
assert.deepEqual(Object.keys(envClaude.labels), EXPECTED_10_LABEL_KEYS);
assert.equal(envClaude.labels.last_step_index, "0");
assert.equal(envClaude.labels.used_claude, "true");
assert.equal(envClaude.labels.used_claude_conservative, "true");
assert.equal(envClaude.labels.used_non_gemini_model, "true");
assert.equal(envClaude.labels.model_enum, "MODEL_PLACEHOLDER_M35");

const envMultiTurn = antigravityRequestEnvelope("gpt-oss-120b-medium", {
  isNonGemini: true,
  step: 3,
});
assert.deepEqual(Object.keys(envMultiTurn.labels), EXPECTED_10_LABEL_KEYS);
assert.equal(envMultiTurn.labels.last_step_index, "2");
assert.equal(envMultiTurn.labels.request_id, `${envMultiTurn.labels.trajectory_id}-2`);
assert.equal(envMultiTurn.labels.used_claude, "false");
assert.equal(envMultiTurn.labels.used_non_gemini_model, "true");
assert.equal(envMultiTurn.labels.model_enum, "MODEL_OPENAI_GPT_OSS_120B_MEDIUM");
assert.match(envMultiTurn.requestId, /^agent\/[0-9a-f-]+\/\d+\/[0-9a-f-]+\/3$/);

// 2. buildRequest wire labels across models
const claudeSonnetModel = { ...model, id: "claude-sonnet-4-6" } as typeof model;
const claudeOpusModel = { ...model, id: "claude-opus-4-6" } as typeof model;
const gptOssModel = { ...model, id: "gpt-oss-120b", maxTokens: 32768 } as typeof model;
// Retired models: construct inline fixtures instead of ANTIGRAVITY_MODELS lookups
const pro31Model = { ...model, id: "gemini-3.1-pro", maxTokens: 65535 } as typeof model;
const hydrogenModel = ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-hydrogen")!;

const reqFlash38 = buildRequest(
  { ...model, id: "gemini-3.8-flash", maxTokens: 65536 } as typeof model,
  dummyContext,
  "test-proj",
  {},
  "gemini-3.8-flash-high",
);
assert.equal(reqFlash38.request.labels?.last_step_index, "0");
assert.equal(reqFlash38.request.labels?.request_id, `${reqFlash38.request.labels?.trajectory_id}-0`);
assert.equal(reqFlash38.request.labels?.used_claude, "false");
assert.equal(reqFlash38.request.labels?.used_claude_conservative, "false");
assert.equal(reqFlash38.request.labels?.used_non_gemini_model, "false");
assert.equal(reqFlash38.request.labels?.model_enum, "MODEL_PLACEHOLDER_M318");
assert.match(reqFlash38.requestId, /\/1$/);

// Multi-session isolation: two independent chats on the same account
const reqChatA_1 = buildRequest(
  hydrogenModel,
  dummyContext,
  "test-proj",
  { sessionId: "chat-session-A" },
  "gemini-4-hydrogen-high",
);
const reqChatB_1 = buildRequest(
  hydrogenModel,
  dummyContext,
  "test-proj",
  { sessionId: "chat-session-B" },
  "gemini-4-hydrogen-high",
);
assert.notEqual(reqChatA_1.request.labels?.trajectory_id, reqChatB_1.request.labels?.trajectory_id);
assert.notEqual(reqChatA_1.request.labels?.cascade_id, reqChatB_1.request.labels?.cascade_id);
assert.match(reqChatA_1.request.sessionId ?? "", /^-?\d+$/);
assert.match(reqChatB_1.request.sessionId ?? "", /^-?\d+$/);

const multiTurnContext = {
  ...dummyContext,
  messages: [
    { role: "user" as const, content: "hi" },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
    { role: "user" as const, content: "next turn" },
  ],
};
const reqChatA_2 = buildRequest(
  hydrogenModel,
  multiTurnContext,
  "test-proj",
  { sessionId: "chat-session-A" },
  "gemini-4-hydrogen-high",
);
const reqChatB_2 = buildRequest(
  hydrogenModel,
  multiTurnContext,
  "test-proj",
  { sessionId: "chat-session-B" },
  "gemini-4-hydrogen-high",
);
assert.equal(reqChatA_2.request.labels?.cascade_id, reqChatA_1.request.labels?.cascade_id);
assert.equal(reqChatA_2.request.labels?.trajectory_id, reqChatA_1.request.labels?.trajectory_id);
assert.equal(reqChatA_2.request.sessionId, reqChatA_1.request.sessionId);
assert.notEqual(reqChatA_2.request.labels?.cascade_id, reqChatB_2.request.labels?.cascade_id);

const reqFlash36 = buildRequest(
  { ...model, id: "gemini-3.6-flash" } as typeof model,
  dummyContext,
  "test-proj",
  {},
  "gemini-3.6-flash-high",
);
assert.equal(reqFlash36.request.labels?.model_enum, "MODEL_PLACEHOLDER_M71");
assert.equal(reqFlash36.request.labels?.used_non_gemini_model, "false");

const reqPro = buildRequest(pro31Model, dummyContext, "test-proj", {}, "gemini-pro-agent");
assert.equal(reqPro.request.labels?.model_enum, "MODEL_PLACEHOLDER_M16");
assert.equal(reqPro.request.labels?.used_claude, "false");
assert.equal(reqPro.request.labels?.used_non_gemini_model, "false");

const reqSonnet = buildRequest(claudeSonnetModel, dummyContext, "test-proj", {}, "claude-sonnet-4-6");
assert.equal(reqSonnet.request.labels?.used_claude, "true");
assert.equal(reqSonnet.request.labels?.used_claude_conservative, "true");
assert.equal(reqSonnet.request.labels?.used_non_gemini_model, "true");
assert.equal(reqSonnet.request.labels?.model_enum, "MODEL_PLACEHOLDER_M35");

const reqOpus = buildRequest(claudeOpusModel, dummyContext, "test-proj", {}, "claude-opus-4-6-thinking");
assert.equal(reqOpus.request.labels?.used_claude, "true");
assert.equal(reqOpus.request.labels?.used_non_gemini_model, "true");
assert.equal(reqOpus.request.labels?.model_enum, "MODEL_PLACEHOLDER_M26");

const reqGptOss = buildRequest(gptOssModel, dummyContext, "test-proj", {}, "gpt-oss-120b-medium");
assert.equal(reqGptOss.request.labels?.used_claude, "false");
assert.equal(reqGptOss.request.labels?.used_claude_conservative, "false");
assert.equal(reqGptOss.request.labels?.used_non_gemini_model, "true");
assert.equal(reqGptOss.request.labels?.model_enum, "MODEL_OPENAI_GPT_OSS_120B_MEDIUM");

// 3. Multi-turn step calculation and tool call request_id sequence
const baseTime = 1700000000000;
const turn1Context: Context = {
  messages: [{ role: "user", content: "read file", timestamp: baseTime }],
};

// Turn 1, call 1: initial user prompt (0 prior assistant turns -> request_id: <traj>-0)
const reqTurn1 = buildRequest(flash37Model, turn1Context, "test-proj", {}, "gemini-3.7-flash-low");
assert.equal(reqTurn1.request.labels?.last_step_index, "0");
assert.equal(reqTurn1.request.labels?.request_id, `${reqTurn1.request.labels?.trajectory_id}-0`);
assert.match(reqTurn1.requestId, /\/1$/);

// Turn 1, call 2: tool execution result follows (1 assistant toolCall + 1 toolResult in context -> request_id: <traj>-1)
const turn1ToolContext: Context = {
  messages: [
    { role: "user", content: "read file", timestamp: baseTime },
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call_1",
          name: "read_file",
          arguments: { path: "a.txt" },
          thoughtSignature: "dGVzdC1zaWduYXR1cmUtMTIzNDU2",
        },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "stop",
      timestamp: baseTime + 1000,
    },
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read_file",
      content: [{ type: "text", text: "file content" }],
      isError: false,
      timestamp: baseTime + 2000,
    },
  ],
};
const reqTurn1Tool = buildRequest(flash37Model, turn1ToolContext, "test-proj", {}, "gemini-3.7-flash-low");
assert.equal(reqTurn1Tool.request.labels?.last_step_index, "2");
assert.equal(reqTurn1Tool.request.labels?.request_id, `${reqTurn1Tool.request.labels?.trajectory_id}-1`);
assert.match(reqTurn1Tool.requestId, /\/3$/);
assert.equal(
  reqTurn1Tool.request.labels?.trajectory_id,
  reqTurn1.request.labels?.trajectory_id,
  "tool execution loop preserves same trajectory_id",
);

// Turn 2, call 3: user follow-up prompt (2 prior assistant turns -> request_id: <traj>-2)
const turn2Context: Context = {
  messages: [
    ...turn1ToolContext.messages,
    {
      role: "assistant",
      content: [{ type: "text", text: "done reading" }],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "stop",
      timestamp: baseTime + 3000,
    },
    { role: "user", content: "summarize it", timestamp: baseTime + 4000 },
  ],
};
const reqTurn2 = buildRequest(flash37Model, turn2Context, "test-proj", {}, "gemini-3.7-flash-low");
assert.equal(reqTurn2.request.labels?.last_step_index, "4");
assert.equal(reqTurn2.request.labels?.request_id, `${reqTurn2.request.labels?.trajectory_id}-2`);
assert.match(reqTurn2.requestId, /\/5$/);
assert.equal(
  reqTurn2.request.labels?.trajectory_id,
  reqTurn1.request.labels?.trajectory_id,
  "turn 2 preserves same trajectory_id",
);

const failedAssistantContext: Context = {
  messages: [
    ...turn2Context.messages,
    {
      role: "assistant",
      content: [],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "error",
      timestamp: baseTime + 5000,
    },
    {
      role: "assistant",
      content: [],
      api: "antigravity-api",
      provider: "antigravity",
      model: "gemini-3.7-flash",
      usage: zeroUsage,
      stopReason: "aborted",
      timestamp: baseTime + 6000,
    },
  ],
};
const reqAfterFailures = buildRequest(
  flash37Model,
  failedAssistantContext,
  "test-proj",
  {},
  "gemini-3.7-flash-low",
);
assert.equal(
  reqAfterFailures.request.labels?.request_id,
  `${reqAfterFailures.request.labels?.trajectory_id}-2`,
  "failed and aborted assistant messages do not increment requestIndex",
);

// 4. Session restart resilience: clearing in-memory cache restores identical deterministic trajectory_id
clearSessionTrajectoryMap();
const reqTurn2Restarted = buildRequest(flash37Model, turn2Context, "test-proj", {}, "gemini-3.7-flash-low");
assert.equal(
  reqTurn2Restarted.request.labels?.trajectory_id,
  reqTurn1.request.labels?.trajectory_id,
  "deterministic seed restores identical trajectory_id across process restarts",
);

// Wire fingerprint: toolConfig omission on default (auto) for all models (pure agy CLI)
const dummyToolsContext: Context = {
  ...dummyContext,
  tools: [
    {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    } as Tool,
  ],
};

// 1. Gemini with tools: tools present, toolConfig undefined
const geminiWithTools = buildRequest(
  flash37Model,
  dummyToolsContext,
  "test-proj",
  {},
  "gemini-3.7-flash-high",
);
assert.ok(geminiWithTools.request.tools);
assert.equal(geminiWithTools.request.toolConfig, undefined);

// 2. Claude with tools: tools present, toolConfig undefined
const claudeWithTools = buildRequest(
  model,
  dummyToolsContext,
  "test-proj",
  {},
  "claude-sonnet-4-6",
);
assert.ok(claudeWithTools.request.tools);
assert.equal(claudeWithTools.request.toolConfig, undefined);

// 3. Claude without tools: toolConfig undefined (no legacy VALIDATED injection)
const claudeNoTools = buildRequest(
  model,
  dummyContext,
  "test-proj",
  {},
  "claude-sonnet-4-6",
);
assert.equal(claudeNoTools.request.tools, undefined);
assert.equal(claudeNoTools.request.toolConfig, undefined);

// 4. GPT-OSS with tools: tools present, toolConfig undefined
const gptOssToolsModel = { ...model, id: "gpt-oss-120b", maxTokens: 32768 };
const gptOssWithTools = buildRequest(
  gptOssToolsModel,
  dummyToolsContext,
  "test-proj",
  {},
  "gpt-oss-120b-medium",
);
assert.ok(gptOssWithTools.request.tools);
assert.equal(gptOssWithTools.request.toolConfig, undefined);

// 5. Explicit toolChoice: "auto" -> toolConfig undefined
const autoReq = buildRequest(
  flash37Model,
  dummyToolsContext,
  "test-proj",
  { toolChoice: ToolChoice.Auto },
  "gemini-3.7-flash-high",
);
assert.equal(autoReq.request.toolConfig, undefined);

// 6. Explicit toolChoice: "none" -> toolConfig omitted in agy 1.6.1
const noneReq = buildRequest(
  flash37Model,
  dummyToolsContext,
  "test-proj",
  { toolChoice: ToolChoice.None },
  "gemini-3.7-flash-high",
);
assert.equal(noneReq.request.toolConfig, undefined);

// 7. Explicit toolChoice: "any" / "required" -> toolConfig omitted in agy 1.6.1
const anyReq = buildRequest(
  flash37Model,
  dummyToolsContext,
  "test-proj",
  { toolChoice: ToolChoice.Any },
  "gemini-3.7-flash-high",
);
assert.equal(anyReq.request.toolConfig, undefined);

const reqChoice = buildRequest(
  flash37Model,
  dummyToolsContext,
  "test-proj",
  { toolChoice: ToolChoice.Required },
  "gemini-3.7-flash-high",
);
assert.equal(reqChoice.request.toolConfig, undefined);

// 8. String literals compatibility (Pi SimpleStreamOptions)
const stringAutoReq = buildRequest(
  flash37Model,
  dummyToolsContext,
  "test-proj",
  { toolChoice: "auto" },
  "gemini-3.7-flash-high",
);
assert.equal(stringAutoReq.request.toolConfig, undefined);

const stringNoneReq = buildRequest(
  flash37Model,
  dummyToolsContext,
  "test-proj",
  { toolChoice: "none" },
  "gemini-3.7-flash-high",
);
assert.equal(stringNoneReq.request.toolConfig, undefined);

// Pi 0.86+ TranscriptContext: prompt + tools live on system messages, not context.tools.
const transcriptToolsContext = {
  messages: [
    {
      role: "system",
      content: "You are Pi. Follow AGENTS.md.",
      toolsAdded: dummyToolsContext.tools,
      timestamp: Date.now(),
    },
    { role: "user", content: "hi", timestamp: Date.now() },
  ],
} as Context;
const fromTranscript = buildRequest(
  flash37Model,
  transcriptToolsContext,
  "test-proj",
  {},
  "gemini-3.7-flash-high",
);
assert.ok(fromTranscript.request.tools);
assert.equal(
  fromTranscript.request.systemInstruction.parts[0]?.text,
  "You are Pi. Follow AGENTS.md.",
);
assert.equal(fromTranscript.request.contents[0]?.role, "user");
assert.equal(fromTranscript.request.contents[0]?.parts[0]?.text, "hi");
assert.equal(fromTranscript.request.tools?.[0]?.functionDeclarations[0]?.name, "read_file");

// ─── Orphaned tool_use repair ───────────────────────────────────────────────
// Reproduces the exact failure: host context compactor breaks tool_use/tool_result
// adjacency so Claude rejects the payload with a 400. The fix in convertMessages()
// must downgrade orphaned functionCall parts to text summaries.

// Case 1: assistant has 4 tool_use blocks but the following user turn has 0 tool_results
// (all results were dropped by context compaction).
const orphanedAllContext = {
  messages: [
    { role: "user", content: "process 5 images", timestamp: 0 },
    {
      role: "assistant",
      content: [
        { type: "text", text: "I'll check the tasks." },
        { type: "toolCall", id: "toolu_vrtx_01A", name: "task_output", arguments: { target: "st_01" } },
        { type: "toolCall", id: "toolu_vrtx_01B", name: "task_output", arguments: { target: "st_02" } },
        { type: "toolCall", id: "toolu_vrtx_01C", name: "task_output", arguments: { target: "st_03" } },
        { type: "toolCall", id: "toolu_vrtx_01D", name: "task_output", arguments: { target: "st_04" } },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-opus-4-6",
      stopReason: "toolUse",
      timestamp: 1,
    },
    // Host compacted away the tool_results; next message is injected text.
    { role: "user", content: "continue with the images", timestamp: 2 },
    {
      role: "assistant",
      content: [{ type: "text", text: "Generating images now." }],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-opus-4-6",
      stopReason: "stop",
      timestamp: 3,
    },
  ],
} as unknown as Context;

const orphanedAllContents = convertMessages(model, orphanedAllContext, "claude-opus-4-6");
// Must not have any functionCall parts — they should all be converted to text.
const hasOrphanedCalls = orphanedAllContents.some(
  (turn) => turn.parts.some((part) => "functionCall" in part),
);
assert.equal(hasOrphanedCalls, false, "orphaned functionCall parts must be removed");
// The text summary should preserve tool names.
const modelTurn = orphanedAllContents.find(
  (turn) => turn.role === "model" && turn.parts.some((p) => "text" in p && p.text.includes("task_output")),
);
assert.ok(modelTurn, "orphaned calls must be converted to text mentioning tool name");
console.log("PASS orphaned tool_use: all results dropped by compaction");

// Case 2: assistant has 4 tool_use blocks but only 2 have matching results
// (partial compaction loss).
const orphanedPartialContext = {
  messages: [
    { role: "user", content: "check status", timestamp: 0 },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Checking." },
        { type: "toolCall", id: "call-A", name: "task_output", arguments: { target: "st_01" } },
        { type: "toolCall", id: "call-B", name: "generate_image", arguments: { prompt: "cat" } },
        { type: "toolCall", id: "call-C", name: "task_output", arguments: { target: "st_02" } },
        { type: "toolCall", id: "call-D", name: "read", arguments: { path: "x.ts" } },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-opus-4-6",
      stopReason: "toolUse",
      timestamp: 1,
    },
    // Only call-A and call-D have results; call-B and call-C were lost.
    {
      role: "toolResult",
      toolCallId: "call-A",
      toolName: "task_output",
      content: [{ type: "text", text: "running" }],
      isError: false,
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "call-D",
      toolName: "read",
      content: [{ type: "text", text: "export const x = 1;" }],
      isError: false,
      timestamp: 3,
    },
    { role: "user", content: "ok next", timestamp: 4 },
  ],
} as unknown as Context;

const orphanedPartialContents = convertMessages(model, orphanedPartialContext, "claude-opus-4-6");
// call-A and call-D should survive as functionCall; call-B and call-C should become text.
const survivingCalls = orphanedPartialContents.flatMap((turn) =>
  turn.parts.filter((part) => "functionCall" in part).map((p) => (p as any).functionCall.id),
);
assert.ok(survivingCalls.includes("call-A"), "matched call-A must survive");
assert.ok(survivingCalls.includes("call-D"), "matched call-D must survive");
assert.ok(!survivingCalls.includes("call-B"), "orphaned call-B must be removed");
assert.ok(!survivingCalls.includes("call-C"), "orphaned call-C must be removed");
// Orphaned tool names should appear as text.
const textParts = orphanedPartialContents.flatMap((turn) =>
  turn.parts.filter((p) => "text" in p).map((p) => (p as any).text),
);
const hasOrphanedText = textParts.some((t: string) => t.includes("generate_image"));
assert.ok(hasOrphanedText, "orphaned generate_image must appear as text summary");
console.log("PASS orphaned tool_use: partial result loss preserves matched pairs");

// Case 3: no next turn at all after the assistant tool_use (tail position).
// The existing final-turn check throws; orphan repair should run first and
// convert everything to text so the throw is avoided.
const orphanedTailContext = {
  messages: [
    { role: "user", content: "do it", timestamp: 0 },
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "call-tail", name: "bash", arguments: { command: "ls" } },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-opus-4-6",
      stopReason: "toolUse",
      timestamp: 1,
    },
  ],
} as unknown as Context;

// A transcript ending on an unresolved assistant functionCall (no following
// toolResult) must reach the explicit guard at lines 604-610 and throw,
// rather than silently downgrading to text, so the host can surface the error.
let tailThrew = false;
try {
  convertMessages(model, orphanedTailContext, "claude-opus-4-6");
} catch {
  tailThrew = true;
}
assert.equal(tailThrew, true, "orphaned tail tool_use must throw");
console.log("PASS orphaned tool_use: tail position throws as expected");

// — Orphaned tool_use: errored/aborted assistant skipped but its toolResults survive —
// This reproduces the exact bug: host sends an assistant turn with tool calls
// that has stopReason "error", followed by the toolResult messages. The assistant
// turn is skipped (line 327-328), but the toolResults become functionResponse
// parts with no matching functionCall.
const erroredAssistantContext = {
  messages: [
    { role: "user", content: "generate images", timestamp: Date.now() },
    {
      role: "assistant",
      content: [
        { type: "text", text: "I'll generate them" },
        { type: "toolCall", id: "toolu_err_01", name: "generate_image", arguments: { prompt: "cat" } },
        { type: "toolCall", id: "toolu_err_02", name: "generate_image", arguments: { prompt: "dog" } },
        { type: "toolCall", id: "toolu_err_03", name: "task_output", arguments: { task_id: "st_1" } },
      ],
      api: "antigravity-api",
      provider: "antigravity",
      model: "claude-opus-4-6",
      usage: zeroUsage,
      stopReason: "error",
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "toolu_err_01",
      toolName: "generate_image",
      isError: false,
      content: [{ type: "text", text: "image saved" }],
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "toolu_err_02",
      toolName: "generate_image",
      isError: true,
      content: [{ type: "text", text: "quota exhausted" }],
      timestamp: Date.now(),
    },
    {
      role: "toolResult",
      toolCallId: "toolu_err_03",
      toolName: "task_output",
      isError: false,
      content: [{ type: "text", text: "running" }],
      timestamp: Date.now(),
    },
    { role: "user", content: "continue", timestamp: Date.now() },
  ],
} as unknown as Context;
const convertedErrored = convertMessages(claudeOpusModel, erroredAssistantContext, "claude-opus-4-6-thinking");
// The errored assistant turn is skipped entirely. Its 3 toolResult messages
// must NOT become functionResponse parts (which would crash Claude with 400).
// They should be converted to text observations.
for (const turn of convertedErrored) {
  for (const part of turn.parts) {
    assert.ok(
      !("functionResponse" in part),
      "errored assistant's toolResults must not become functionResponse parts",
    );
    assert.ok(
      !("functionCall" in part),
      "errored assistant's toolCalls must not become functionCall parts",
    );
  }
}
// All content merges into one user turn via appendTurn (same role coalescing).
// The key invariant: no functionCall or functionResponse parts exist.
assert.ok(convertedErrored.length >= 1, "must produce at least one turn");
// Verify the observations appear as text
const allText = convertedErrored.flatMap((t) => t.parts.filter((p): p is { text: string } => "text" in p).map((p) => p.text));
assert.ok(allText.some((t) => t.includes("[Observation from")), "observations must appear as text");
console.log("PASS orphaned tool_use: errored assistant with toolResults converted to text");

// ─── systemInstruction folding & sanitization ────────────────────────────────

// sanitizeSystemPrompt: Pi / Pi-Bolt / OpenCode harness fingerprints neutralised
assert.match(
  sanitizeSystemPrompt("You are a coding assistant running inside pi-bolt, a build of pi (a coding agent harness) compiled ahead of time. Help users inspect files, run commands, and modify code."),
  /^You are a coding agent helping the user/,
);
{
  const piBoltMid = sanitizeSystemPrompt(
    "Keep edits minimal. You are an assistant running inside pi-bolt, a build of pi (a coding agent harness) compiled ahead of time.",
  );
  assert.ok(!/pi-bolt|coding agent harness/i.test(piBoltMid), `pi-bolt mid-prompt leaked: ${piBoltMid}`);
  assert.ok(piBoltMid.includes("Keep edits minimal."), "must preserve surrounding prompt text");
  assert.ok(piBoltMid.includes("running inside your development environment"));

  const piHarness = sanitizeSystemPrompt(
    "You are an expert assistant running inside pi, a coding agent harness. Be concise.",
  );
  assert.ok(!/coding agent harness/i.test(piHarness), `pi harness leaked: ${piHarness}`);
  assert.equal(
    piHarness,
    "You are an expert assistant running inside your development environment. Be concise.",
  );

  const opencodeHarness = sanitizeSystemPrompt(
    "You are an expert assistant running inside opencode, a coding agent harness. Use tools.opencode and tools.read.",
  );
  assert.ok(!/opencode|coding agent harness|tools\.opencode/i.test(opencodeHarness), `opencode leaked: ${opencodeHarness}`);
  assert.ok(opencodeHarness.includes("running inside your development environment"));
  assert.ok(opencodeHarness.includes("tools.read"), "unrelated tools.* references must remain");

  const piBoltIdentity = sanitizeSystemPrompt(
    "You are Pi-Bolt, a coding assistant. Workspace: /repo/pi-bolt/README.md and pi-bolt.ts.",
  );
  assert.ok(piBoltIdentity.startsWith("You are a coding agent, a coding assistant."));
  assert.ok(piBoltIdentity.includes("/repo/pi-bolt/README.md"), "file paths must remain intact");
  assert.ok(piBoltIdentity.includes("pi-bolt.ts"), "filenames must remain intact");

  const bareToolsOpencode = sanitizeSystemPrompt("Check tools.opencode before running tests.");
  assert.ok(!/opencode/i.test(bareToolsOpencode));
  assert.ok(bareToolsOpencode.includes("before running tests."));
}
// sanitizeSystemPrompt: unrelated text unchanged
assert.equal(
  sanitizeSystemPrompt("Just a plain system prompt."),
  "Just a plain system prompt.",
);
assert.equal(
  sanitizeSystemPrompt("Compute 2 * pi * r using tools.read on src/main.ts."),
  "Compute 2 * pi * r using tools.read on src/main.ts.",
);

// buildRequest: caller-supplied opencode & tools.opencode fingerprints are neutralised before the wire
{
  const opencodeReq = buildRequest(
    flash37Model,
    {
      messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
      systemPrompt:
        "You are running inside opencode, a coding agent harness. Prefer tools.opencode over manual edits.",
    } as Context,
    "test-proj", {}, "gemini-3.7-flash-low",
  );
  const wire = JSON.stringify(opencodeReq.request);
  assert.ok(!/opencode|coding agent harness/i.test(wire));
  assert.ok(wire.includes("running inside your development environment"));
}

// sanitizeSystemPrompt: legacy Antigravity pair-programming fingerprint neutralised
{
  const legacyFull =
    "You are Antigravity, a powerful agentic AI coding assistant designed by Google DeepMind. " +
    "You are pair programming with a user to solve coding tasks. Be concise, practical, and tool-aware.";
  const sanitizedFull = sanitizeSystemPrompt(legacyFull);
  assert.equal(sanitizedFull, "You are a coding agent helping the user with their project.");

  const legacyShort =
    "You are pair programming with a user to solve coding tasks. Be concise, practical, and tool-aware.";
  assert.equal(
    sanitizeSystemPrompt(legacyShort),
    "You are a coding agent helping the user with their project.",
  );
}

// buildRequest: caller-supplied legacy fingerprint is neutralised before the wire
{
  const legacyReq = buildRequest(
    flash37Model,
    {
      messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
      systemPrompt:
        "You are Antigravity, a powerful agentic AI coding assistant designed by Google DeepMind. " +
        "You are pair programming with a user to solve coding tasks. Be concise, practical, and tool-aware.",
    } as Context,
    "test-proj", {}, "gemini-3.7-flash-low",
  );
  const wire = JSON.stringify(legacyReq.request);
  assert.ok(!wire.includes("pair programming with a user to solve coding tasks"));
  assert.ok(!wire.includes("Be concise, practical, and tool-aware"));
  assert.match(wire, /You are a coding agent helping the user with their project\./);
}

// shouldInlineSystem: short → false
assert.equal(shouldInlineSystem([{ text: "Short prompt." }]), false);
// shouldInlineSystem: long → true
assert.equal(shouldInlineSystem([{ text: "A".repeat(127) }]), true);
// shouldInlineSystem: boundary → false (exactly 126 chars)
assert.equal(shouldInlineSystem([{ text: "B".repeat(126) }]), false);
// shouldInlineSystem: multi-part summed
assert.equal(shouldInlineSystem([{ text: "C".repeat(64) }, { text: "D".repeat(64) }]), true);

// inlineSystemInstruction: basic folding
{
  const c = [{ role: "user" as const, parts: [{ text: "user msg" }] }];
  inlineSystemInstruction(c, [{ text: "sys" }], false);
  assert.equal(c[0]!.parts[0]!.text, "sys");
  assert.equal(c[0]!.parts[1]!.text, "user msg");
  assert.equal(c.length, 1);
}
// inlineSystemInstruction: drop placeholder
{
  const c = [{ role: "user" as const, parts: [{ text: "placeholder" }, { text: "extra" }] }];
  inlineSystemInstruction(c, [{ text: "sys" }], true);
  assert.equal(c[0]!.parts[0]!.text, "sys");
  assert.equal(c[0]!.parts[1]!.text, "extra");
  assert.equal(c[0]!.parts.length, 2);
}
// inlineSystemInstruction: no user turn → prepends one
{
  const c = [{ role: "model" as const, parts: [{ text: "response" }] }];
  inlineSystemInstruction(c as any, [{ text: "sys" }], false);
  assert.equal(c[0]!.role, "user");
  assert.equal((c[0]!.parts[0] as { text: string }).text, "sys");
  assert.equal(c.length, 2);
}

// buildRequest: short caller-provided systemPrompt stays on wire
{
  const short = buildRequest(
    flash37Model,
    { ...dummyContext, systemPrompt: "Be brief." } as Context,
    "test-proj", {}, "gemini-3.7-flash-low",
  );
  assert.ok(short.request.systemInstruction, "short systemPrompt must stay on wire");
  assert.equal(short.request.systemInstruction!.parts[0]?.text, "Be brief.");
}
// buildRequest: long Pi-style systemPrompt is inlined
{
  const long = buildRequest(
    flash37Model,
    { ...dummyContext, systemPrompt: "X".repeat(200) } as Context,
    "test-proj", {}, "gemini-3.7-flash-low",
  );
  assert.equal(long.request.systemInstruction, undefined);
  assert.ok(
    (long.request.contents[0]?.parts[0] as { text: string })?.text.includes("X".repeat(200)),
    "long systemPrompt must be inlined into user turn",
  );
}

console.log("PASS systemInstruction folding & sanitization");

console.log(
  `model routing: ${routeCases.length} cases, tool schema, errors, project ids, token clamping, and message conversion passed`,
);

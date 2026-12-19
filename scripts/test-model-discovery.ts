import type { ModelsRefreshOptions } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { antigravityHeaders, mergeAvailableModelsResults } from "../src/client/index.js";
import {
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_PERSIST_KEY,
  ANTIGRAVITY_ROUTING,
  applyAntigravityCatalog,
  buildAntigravityCatalog,
  buildAntigravityImageModels,
  clearModelEnumCache,
  costForModelId,
  getAntigravityRequestModelId,
  getContextWindow,
  getCurrentAntigravityCatalog,
  getCurrentAntigravityCatalog,
  getMaxOutputTokens,
  getModelEnum,
  hydrateAntigravityCatalog,
  isDisabledModel,
  isExcludedModel,
  RETIRED_MODEL_IDS,
  refreshAntigravityModels,
  registerModelEnum,
  listProviderModels,
  resetAntigravityCatalogForTests,
  snapshotDynamicModelEnums,
  type AntigravityCatalog,
} from "../src/models/index.js";
import { ANTIGRAVITY_IMAGE_API, isAntigravityImageModelId } from "../src/models/image-catalog.js";
import type { ModelInfoRaw } from "../src/types/types.js";
import { refreshModelCatalog } from "../src/ui/dashboard.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

function publishedPersistModels(
  published: unknown,
): Array<{ id?: string; type?: string; api?: string }> | undefined {
  if (!published || typeof published !== "object") return undefined;
  const persist = "persist" in published ? published.persist : undefined;
  if (!persist || typeof persist !== "object" || !("models" in persist)) return undefined;
  return Array.isArray(persist.models) ? persist.models : undefined;
}

const fallback: AntigravityCatalog = { models: ANTIGRAVITY_MODELS, routing: ANTIGRAVITY_ROUTING };
const info = (displayName: string, extra?: Partial<ModelInfoRaw>): ModelInfoRaw => ({
  displayName,
  supportsThinking: true,
  supportsImages: true,
  ...extra,
});

const catalog = buildAntigravityCatalog(
  {
    "gemini-3.9-flash-low": info("Gemini 3.9 Flash (Low)"),
    "gemini-3.9-flash-medium": info("Gemini 3.9 Flash (Medium)"),
    "gemini-3.9-flash-high": info("Gemini 3.9 Flash (High)"),
    chat_hidden: info("Hidden chat"),
    "gemini-3.1-flash-image": info("Gemini 3.1 Flash Image"),
  },
  fallback,
);
const gemini39 = catalog.models.find((model) => model.id === "gemini-3.9-flash");
assert(Boolean(gemini39), "discovers new model families");
assert(
  gemini39?.inputLimits?.images?.resize?.maxWidth === 2000,
  "synthesized model inherits inputLimits from template",
);
const fallbackGemini = fallback.models.find((model) => model.id === "gemini-3.5-flash-lite");
assert(
  fallbackGemini?.inputLimits?.images?.resize?.maxBytes === 4718592,
  "static catalog provides image input limits",
);
assert(!catalog.models.some((model) => model.id === "chat_hidden"), "filters hidden models");
assert(!catalog.models.some((model) => model.id === "gemini-3-pro-image"), "filters image models");
const imageModels = buildAntigravityImageModels({
  "gemini-3-pro-image": info("Gemini 3 Pro Image"),
  "gemini-3-pro-image-preview": info("Gemini 3 Pro Image Preview"),
  "gemini-3.9-flash-low": info("Gemini 3.9 Flash (Low)"),
});
assert(
  imageModels.some((model) => model.id === "gemini-3.1-flash-image" && model.type === "image"),
  "keeps the image seed",
);
assert(
  imageModels.some((model) => model.id === "gemini-3-pro-image" && model.type === "image"),
  "discovery adds advertised image ids from rawModels",
);
assert(
  imageModels.some((model) => model.id === "gemini-3-pro-image-preview" && model.api === ANTIGRAVITY_IMAGE_API),
  "discovery adds advertised image ids",
);
assert(!imageModels.some((model) => model.id === "gemini-3.9-flash-low"), "image catalog ignores chat ids");
const listed = listProviderModels(catalog);
assert(listed.some((model) => model.id === "gemini-3.9-flash"), "provider list keeps chat models");
assert(
  listed.some((model) => model.id === "gemini-3.1-flash-image" && model.type === "image"),
  "provider list appends image models when the chat catalog omitted them",
);
assert(
  catalog.routing["gemini-3.9-flash"]?.routing?.medium === "gemini-3.9-flash-medium",
  "routes discovered thinking variants",
);

// ── Banana model regex ──
assert(isAntigravityImageModelId("gemini-nano-banana-2.1"), "banana model matches image regex");
assert(isAntigravityImageModelId("gemini-nano-banana-2.1-preview"), "banana preview matches image regex");
assert(!isAntigravityImageModelId("gemini-3.9-flash-low"), "chat model does not match image regex");

// ── buildAntigravityImageModels with imageGenerationModelIds ──
const withApiIds = buildAntigravityImageModels(
  {},
  ["gemini-nano-banana-2.1", "gemini-3.1-flash-image"],
);
assert(
  withApiIds.some((model) => model.id === "gemini-nano-banana-2.1" && model.type === "image"),
  "imageGenerationModelIds registers banana models",
);
assert(
  withApiIds.some((model) => model.id === "gemini-3.1-flash-image"),
  "imageGenerationModelIds does not duplicate seed models",
);
const withBadIds = buildAntigravityImageModels({}, [""]);
assert(!withBadIds.some((model) => model.id === ""), "empty string rejected from imageGenerationModelIds");

// ── imageGenerationModelIds ordering leads the image catalog ──
const orderedIds = buildAntigravityImageModels(
  { "gemini-3.1-flash-image": info("Gemini 3.1 Flash Image Renamed") },
  ["gemini-nano-banana-3", "gemini-3.1-flash-image"],
);
assert(
  orderedIds[0]?.id === "gemini-nano-banana-3" && orderedIds[1]?.id === "gemini-3.1-flash-image",
  "imageGenerationModelIds order leads the image catalog",
);
assert(orderedIds[0]?.name === "Nano Banana 3", "seed display name resolves for advertised ids");
assert(
  orderedIds[1]?.name === "Gemini 3.1 Flash Image Renamed",
  "discovered display name wins over the seed name",
);

// Provider-owned persistence restores routing and dynamic enums before offline/network checks.
const dynamicCatalog = buildAntigravityCatalog(
  { "gemini-9.9-flash-low": info("Gemini 9.9 Flash (Low)") },
  fallback,
);
applyAntigravityCatalog(dynamicCatalog);
clearModelEnumCache();
registerModelEnum("gemini-9.9-flash-low", "MODEL_DYNAMIC_999");
const stored = {
  [ANTIGRAVITY_PERSIST_KEY]: {
    catalog: dynamicCatalog,
    checkedAt: Date.now(),
    modelEnums: snapshotDynamicModelEnums(),
  },
};
resetAntigravityCatalogForTests();
clearModelEnumCache();

const originalFetch = globalThis.fetch;
let networkCalled = false;
globalThis.fetch = async () => {
  networkCalled = true;
  throw new Error("offline restart must not fetch");
};
try {
  const offline = await refreshAntigravityModels({
    credential: undefined,
    stored,
    allowNetwork: false,
    force: false,
    signal: new AbortController().signal,
    publish: async () => true,
  });
  assert(
    offline.some((model) => model.id === "gemini-9.9-flash"),
    "dynamic-only models survive an offline restart",
  );
  assert(
    getAntigravityRequestModelId("gemini-9.9-flash", "low") === "gemini-9.9-flash-low",
    "offline restart restores dynamic routing",
  );
  assert(getModelEnum("gemini-9.9-flash-low") === "MODEL_DYNAMIC_999", "restores dynamic enums");
  assert(
    getModelEnum("gemini-9.9-flash") === "MODEL_DYNAMIC_999",
    "base runtime overrides resolve a routed dynamic enum",
  );
  assert(!networkCalled, "offline refresh does not touch the network");
} finally {
  globalThis.fetch = originalFetch;
}

// Fresh persisted state is hydrated before the TTL check.
globalThis.fetch = async () => {
  networkCalled = true;
  throw new Error("fresh catalog should skip network");
};
try {
  await refreshAntigravityModels({
    credential: { type: "api_key", key: JSON.stringify({ token: "fake", projectId: "fake" }) },
    stored,
    allowNetwork: true,
    force: false,
    signal: new AbortController().signal,
    publish: async () => true,
  });
  assert(!networkCalled, "fresh persisted state skips discovery");
} finally {
  globalThis.fetch = originalFetch;
}

// A successful discovery stores all extension-private state in models-store.json.
let published: unknown;
globalThis.fetch = async () =>
  new Response(
    JSON.stringify({
      models: {
        "gemini-4-argon-low": info("Gemini 4 Argon (Low)", { model: "MODEL_ARGON_LOW" }),
        "gemini-4-argon-medium": info("Gemini 4 Argon (Medium)", { model: "MODEL_ARGON_MEDIUM" }),
        "gemini-4-argon-high": info("Gemini 4 Argon (High)", { model: "MODEL_ARGON_HIGH" }),
        "gemini-10.0-flash-low": {
          displayName: "Gemini 10.0 Flash (Low)",
          model: "MODEL_DYNAMIC_1000",
        },
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
try {
  await refreshAntigravityModels({
    credential: { type: "api_key", key: JSON.stringify({ token: "fake", projectId: "fake" }) },
    stored: undefined,
    allowNetwork: true,
    force: true,
    signal: new AbortController().signal,
    publish: async (value: unknown) => {
      published = value;
      return true;
    },
  });
  const persisted = (published as { persist?: Record<string, unknown> } | undefined)?.persist?.[
    ANTIGRAVITY_PERSIST_KEY
  ] as { catalog?: AntigravityCatalog; modelEnums?: Record<string, string> } | undefined;
  assert(persisted?.catalog?.routing, "persists routing with the model list");
  const argon = persisted.catalog.models.find((model) => model.id === "gemini-4-argon");
  assert(argon?.name === "Gemini 4 Argon (Antigravity)", "discovers Argon without a static seed");
  assert(argon && "thinkingLevelMap" in argon, "Argon exposes thinking controls");
  const argonCost = costForModelId("gemini-4-argon");
  assert(
    argonCost &&
      argon.cost.input === argonCost.input &&
      argon.cost.output === argonCost.output &&
      argon.cost.cacheRead === argonCost.cacheRead,
    "Argon uses its resolved pricing instead of the first Flash template",
  );
  const price = (id: string) => ANTIGRAVITY_MODELS.find((model) => model.id === id)?.cost;
  assert(price("gemini-3.5-flash-lite")?.input === 0.3, "Gemini 3.5 Flash Lite price");
  // Retired models removed from ANTIGRAVITY_MODELS; verify via costForModelId
  assert(price("gemini-3.5-flash") === undefined, "Retired gemini-3.5-flash not in static seeds");
  assert(price("gemini-3.8-flash") === undefined, "Retired gemini-3.8-flash not in static seeds");
  assert(price("claude-opus-4-6") === undefined, "Retired claude-opus-4-6 not in static seeds");
  assert(price("claude-sonnet-4-6") === undefined, "Retired claude-sonnet-4-6 not in static seeds");
  assert(price("gpt-oss-120b") === undefined, "Retired gpt-oss-120b not in static seeds");
  assert(costForModelId("claude-opus-5-5")?.input === 4, "Claude Opus 5.5 price");
  assert(costForModelId("claude-sonnet-5-5")?.output === 10, "Claude Sonnet 5.5 price");
  assert(price("gemini-4-hydrogen")?.output === 7.5, "Gemini 4 Hydrogen price output");
  assert(price("gemini-4-hydrogen")?.cacheRead === 0.15, "Gemini 4 Hydrogen price cacheRead");
  for (const level of ["low", "medium", "high"] as const) {
    const runtimeId = `gemini-4-argon-${level}`;
    assert(argon.thinkingLevelMap?.[level] === level, `Argon advertises ${level}`);
    assert(getAntigravityRequestModelId("gemini-4-argon", level) === runtimeId, `routes Argon ${level}`);
    assert(persisted.modelEnums?.[runtimeId] === `MODEL_ARGON_${level.toUpperCase()}`, `persists Argon ${level} enum`);
  }
  assert(
    persisted?.modelEnums?.["gemini-10.0-flash-low"] === "MODEL_DYNAMIC_1000",
    "persists discovered enum values",
  );
  const storedModels = publishedPersistModels(published);
  assert(storedModels?.some((model) => model.id === "gemini-4-argon"), "publishes Argon to Pi");
  const storedImage = storedModels?.find((model) => model.id === "gemini-3.1-flash-image");
  assert(storedImage?.type === "image" && storedImage.api === ANTIGRAVITY_IMAGE_API, "persists image models as image");
  assert(
    storedModels?.some((model) => model.id === "gemini-10.0-flash" && model.type !== "image"),
    "persists discovered chat models without retagging them",
  );
} finally {
  globalThis.fetch = originalFetch;
  resetAntigravityCatalogForTests();
  clearModelEnumCache();
}

assert(hydrateAntigravityCatalog(undefined) === 0, "ignores absent stored data");
assert(hydrateAntigravityCatalog({ [ANTIGRAVITY_PERSIST_KEY]: {} }) === 0, "ignores malformed state");
mergeAvailableModelsResults([
  {
    endpoint: "https://cloudcode-pa.googleapis.com",
    status: 200,
    data: { models: { "catalog-dynamic": { model: "MODEL_CATALOG_DYNAMIC" } } },
  },
]);
assert(getModelEnum("catalog-dynamic") === "MODEL_CATALOG_DYNAMIC", "registers discovery enums");
assert(
  !("Accept" in antigravityHeaders("test-token")),
  "discovery must not inject an Accept header",
);
assert(
  antigravityHeaders("test-token")["Accept-Encoding"] === "gzip",
  "discovery headers must advertise gzip Accept-Encoding",
);

// ── Disabled model filtering ──

// isDisabledModel: info.disabled === true excluded even without -disabled suffix
assert(isDisabledModel("gemini-4-hydrogen", { disabled: true }), "disabled flag rejects model");
assert(!isDisabledModel("gemini-4-hydrogen-sonar"), "non-disabled ID without info passes");
assert(!isDisabledModel("gemini-4-hydrogen-sonar", {}), "non-disabled ID with empty info passes");

// isDisabledModel: -disabled IDs excluded even without disabled flag in info
assert(isDisabledModel("gemini-4-argon-disabled"), "disabled suffix rejects without info");
assert(isDisabledModel("gemini-4-argon-disabled", {}), "disabled suffix rejects with empty info");
assert(isDisabledModel("gemini-4-carbon-disabled", { disabled: false }), "disabled suffix overrides false flag");

// buildAntigravityCatalog excludes disabled models from groups
const disabledCatalog = buildAntigravityCatalog(
  {
    "gemini-4-argon-disabled": info("Gemini 4 Argon (Disabled)", { disabled: true }),
    "gemini-4-carbon-disabled": info("Gemini 4 Carbon (Disabled)"),
    "gemini-4-hydrogen-disabled": info("Gemini 4 Hydrogen (Disabled)", { disabled: true }),
    "gemini-4-neon-disabled": info("Gemini 4 Neon (Disabled)", { disabled: true }),
    "gemini-4-hydrogen-sonar": { supportsThinking: true, supportsImages: true },
    "gemini-3.9-flash-low": info("Gemini 3.9 Flash (Low)"),
  },
  fallback,
);
assert(
  !disabledCatalog.models.some((m) => /-disabled/i.test(m.id)),
  "no -disabled models in catalog",
);
assert(
  disabledCatalog.models.some((m) => m.id === "gemini-4-hydrogen-sonar"),
  "gemini-4-hydrogen-sonar is included as selectable",
);
const sonar = disabledCatalog.models.find((m) => m.id === "gemini-4-hydrogen-sonar");
assert(
  sonar?.name === "Gemini 4 Hydrogen Sonar (Antigravity)",
  "gemini-4-hydrogen-sonar gets clean display name",
);
assert(
  disabledCatalog.models.some((m) => m.id === "gemini-3.9-flash"),
  "non-disabled models still grouped normally",
);

// info.disabled: true excluded even on IDs without -disabled suffix
const flagOnlyCatalog = buildAntigravityCatalog(
  {
    "gemini-4-hydrogen": info("Gemini 4 Hydrogen", { disabled: true }),
    "gemini-3.9-flash-low": info("Gemini 3.9 Flash (Low)"),
  },
  fallback,
);
assert(
  !flagOnlyCatalog.models.some((m) => m.id === "gemini-4-hydrogen"),
  "disabled flag without suffix still excluded",
);

// Stale cached catalog with -disabled entries gets cleaned during hydration
resetAntigravityCatalogForTests();
const staleCatalog: AntigravityCatalog = buildAntigravityCatalog(
  {
    "gemini-3.9-flash-low": info("Gemini 3.9 Flash (Low)"),
  },
  fallback,
);
// Inject a stale -disabled model that slipped into an older persisted catalog
staleCatalog.models.push({
  id: "gemini-4-argon-disabled",
  name: "Gemini 4 Argon Disabled (Antigravity)",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
});
staleCatalog.routing["gemini-4-argon-disabled"] = { defaultRequestId: "gemini-4-argon-disabled" };
hydrateAntigravityCatalog({
  [ANTIGRAVITY_PERSIST_KEY]: {
    catalog: staleCatalog,
    checkedAt: Date.now(),
    modelEnums: {},
  },
});
const afterHydrate = getCurrentAntigravityCatalog();
assert(
  !afterHydrate.models.some((m) => /-disabled/i.test(m.id)),
  "hydration strips stale -disabled models from persisted catalog",
);
assert(
  afterHydrate.models.some((m) => m.id === "gemini-3.9-flash"),
  "hydration preserves non-disabled models from persisted catalog",
);
resetAntigravityCatalogForTests();

// ── Tier-gated (excluded) model filtering ──

assert(isExcludedModel("gemini-2.5-pro"), "gemini-2.5-pro is excluded on starter pools");
assert(!isExcludedModel("gemini-3.5-flash-lite"), "active models are not excluded");
assert(!isExcludedModel("gemini-4-hydrogen-sonar"), "preview models are not excluded");

// env override bypasses the exclusion
process.env.PI_ANTIGRAVITY_ALLOW_BLOCKED_MODELS = "1";
assert(!isExcludedModel("gemini-2.5-pro"), "env override unblocks gemini-2.5-pro");
delete process.env.PI_ANTIGRAVITY_ALLOW_BLOCKED_MODELS;
assert(isExcludedModel("gemini-2.5-pro"), "exclusion restored after env removal");

// buildAntigravityCatalog drops excluded models from discovered groups
const excludedCatalog = buildAntigravityCatalog(
  {
    "gemini-2.5-pro-low": info("Gemini 2.5 Pro (Low)"),
    "gemini-3.9-flash-low": info("Gemini 3.9 Flash (Low)"),
  },
  fallback,
);
assert(
  !excludedCatalog.models.some((m) => m.id === "gemini-2.5-pro"),
  "gemini-2.5-pro excluded from catalog build",
);
assert(
  excludedCatalog.models.some((m) => m.id === "gemini-3.9-flash"),
  "non-excluded models still in catalog",
);

// ── Undiscovered fallback models are NOT re-injected ──

// When discovery returns real models, static seeds that were NOT discovered
// should not appear in the catalog (previous behavior injected them).
const discoveryOnly = buildAntigravityCatalog(
  {
    "gemini-99.0-flash-low": info("Gemini 99.0 Flash (Low)"),
  },
  fallback,
);
assert(
  discoveryOnly.models.some((m) => m.id === "gemini-99.0-flash"),
  "discovered model is in catalog",
);
// Static seeds like gemini-4-hydrogen / gemini-3.5-flash-lite should NOT appear because they were not discovered
assert(
  !discoveryOnly.models.some((m) => m.id === "gemini-4-hydrogen"),
  "undiscovered static seed gemini-4-hydrogen not re-injected",
);
assert(
  !discoveryOnly.models.some((m) => m.id === "gemini-3.5-flash-lite"),
  "undiscovered static seed gemini-3.5-flash-lite not re-injected",
);

// Retired model IDs are not in ANTIGRAVITY_MODELS or ANTIGRAVITY_ROUTING
for (const retired of [
  "gemini-3.1-pro",
  "gemini-3.5-flash",
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "gpt-oss-120b",
]) {
  assert(RETIRED_MODEL_IDS.has(retired), `${retired} present in RETIRED_MODEL_IDS`);
  assert(
    !ANTIGRAVITY_MODELS.some((m) => m.id === retired),
    `${retired} not in ANTIGRAVITY_MODELS`,
  );
  assert(
    !ANTIGRAVITY_ROUTING[retired],
    `${retired} not in ANTIGRAVITY_ROUTING`,
  );
}

// ── Dec 1, 2026 retired 404 models & Claude 5.5 discovery ──
const dec1Catalog = buildAntigravityCatalog(
  {
    "claude-opus-4-6-thinking": info("Claude Opus 4.6 (Thinking)"),
    "claude-sonnet-4-6": info("Claude Sonnet 4.6 (Thinking)"),
    "gemini-3.8-flash-low": info("Gemini 3.8 Flash (Low)"),
    "gemini-3.8-flash-medium": info("Gemini 3.8 Flash (Medium)"),
    "gemini-3.8-flash-high": info("Gemini 3.8 Flash (High)"),
    "gpt-oss-120b-medium": info("GPT-OSS 120B (Medium)"),
    "gemini-4-hydrogen-low": info("Gemini 4 Hydrogen (Low)"),
    "gemini-3.5-flash-lite": info("Gemini 3.5 Flash Lite", { supportsThinking: true }),
    "claude-opus-5-5-disabled": info("Claude Opus 5.5", { disabled: true, maxOutputTokens: 128000 }),
    "claude-sonnet-5-5-disabled": info("Claude Sonnet 5.5", { maxOutputTokens: 128000 }),
  },
  fallback,
);
for (const deadId of ["claude-opus-4-6", "claude-sonnet-4-6", "gemini-3.8-flash", "gpt-oss-120b"]) {
  assert(
    !dec1Catalog.models.some((m) => m.id === deadId),
    `live buildAntigravityCatalog excludes retired ${deadId}`,
  );
  assert(!dec1Catalog.routing[deadId], `live routing excludes retired ${deadId}`);
}
assert(
  !dec1Catalog.models.some((m) => m.id.startsWith("claude-opus-5-5") || m.id.startsWith("claude-sonnet-5-5")),
  "filters -disabled Claude 5.5 variants",
);
assert(dec1Catalog.models.some((m) => m.id === "gemini-4-hydrogen"), "keeps live gemini-4-hydrogen");
const flashLite = dec1Catalog.models.find((m) => m.id === "gemini-3.5-flash-lite");
assert(flashLite?.reasoning === true, "keeps live gemini-3.5-flash-lite with thinking support");
assert(
  flashLite?.type !== "image" &&
    flashLite?.type !== "classifier" &&
    flashLite?.thinkingLevelMap?.high === "high",
  "gemini-3.5-flash-lite exposes high thinking level",
);

// Stale cached catalog with Dec 1 retired models is cleaned during hydration
const staleDec1Catalog: AntigravityCatalog = {
  models: [
    ...fallback.models,
    {
      id: "claude-opus-4-6",
      name: "Claude Opus 4.6 (Antigravity)",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      contextWindow: 250000,
      maxTokens: 64000,
    },
    {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6 (Antigravity)",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200000,
      maxTokens: 64000,
    },
    {
      id: "gemini-3.8-flash",
      name: "Gemini 3.8 Flash (Antigravity)",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
      contextWindow: 1048576,
      maxTokens: 65536,
    },
    {
      id: "gpt-oss-120b",
      name: "GPT-OSS 120B (Antigravity)",
      reasoning: true,
      input: ["text"],
      cost: { input: 0.6, output: 2.4, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 131072,
      maxTokens: 32768,
    },
  ],
  routing: {
    ...fallback.routing,
    "claude-opus-4-6": { defaultRequestId: "claude-opus-4-6-thinking" },
    "claude-sonnet-4-6": { defaultRequestId: "claude-sonnet-4-6" },
    "gemini-3.8-flash": { defaultRequestId: "gemini-3.8-flash-low" },
    "gpt-oss-120b": { defaultRequestId: "gpt-oss-120b-medium" },
  },
};
hydrateAntigravityCatalog({
  [ANTIGRAVITY_PERSIST_KEY]: {
    catalog: staleDec1Catalog,
    checkedAt: Date.now(),
    modelEnums: {},
  },
});
const hydratedDec1 = getCurrentAntigravityCatalog();
for (const deadId of ["claude-opus-4-6", "claude-sonnet-4-6", "gemini-3.8-flash", "gpt-oss-120b"]) {
  assert(
    !hydratedDec1.models.some((m) => m.id === deadId),
    `hydration strips retired ${deadId} from stale cache`,
  );
  assert(!hydratedDec1.routing[deadId], `hydration strips routing for ${deadId}`);
}
resetAntigravityCatalogForTests();

// Unlocked Claude 5.5 models without -disabled expose maxTokens: 128000
const claude55Catalog = buildAntigravityCatalog(
  {
    "claude-opus-5-5": info("Claude Opus 5.5 (Thinking)", {
      model: "MODEL_PLACEHOLDER_M538",
      maxOutputTokens: 128000,
    }),
    "claude-sonnet-5-5": info("Claude Sonnet 5.5 (Thinking)", {
      model: "MODEL_PLACEHOLDER_M539",
      maxOutputTokens: 128000,
    }),
  },
  fallback,
);
const opus55 = claude55Catalog.models.find((m) => m.id === "claude-opus-5-5");
const sonnet55 = claude55Catalog.models.find((m) => m.id === "claude-sonnet-5-5");
assert(opus55?.maxTokens === 128000, "unlocked claude-opus-5-5 exposes maxTokens: 128000");
assert(sonnet55?.maxTokens === 128000, "unlocked claude-sonnet-5-5 exposes maxTokens: 128000");
assert(getModelEnum("claude-opus-5-5") === "MODEL_PLACEHOLDER_M538", "static enum for claude-opus-5-5");
assert(getModelEnum("claude-sonnet-5-5") === "MODEL_PLACEHOLDER_M539", "static enum for claude-sonnet-5-5");
assert(getMaxOutputTokens("claude-opus-5-5", "claude-opus-5-5") === 128000, "max output tokens for claude-opus-5-5");
assert(getMaxOutputTokens("claude-sonnet-5-5", "claude-sonnet-5-5") === 128000, "max output tokens for claude-sonnet-5-5");

// ── Gemini 4 Hydrogen: tiered-variant key-order invariant ──

// Discovery lists -tiered-<level> BEFORE the non-tiered primary.  The non-tiered
// primary must overwrite the slot so routing hits the primary runtime ID.
const hydrogenCatalog = buildAntigravityCatalog(
  {
    "gemini-4-hydrogen-tiered-xhigh": info("Gemini 4 Hydrogen (XHigh)"),
    "gemini-4-hydrogen-xhigh": info("Gemini 4 Hydrogen (XHigh)"),
    "gemini-4-hydrogen-tiered-high": info("Gemini 4 Hydrogen (High)"),
    "gemini-4-hydrogen-high": info("Gemini 4 Hydrogen (High)"),
    "gemini-4-hydrogen-medium": info("Gemini 4 Hydrogen (Medium)"),
    "gemini-4-hydrogen-low": info("Gemini 4 Hydrogen (Low)"),
    "gemini-4-hydrogen-sonar": info("Gemini 4 Hydrogen Sonar"),
  },
  fallback,
);
applyAntigravityCatalog(hydrogenCatalog);

const h4 = hydrogenCatalog.models.find((m) => m.id === "gemini-4-hydrogen");
assert(h4, "hydrogen groups into gemini-4-hydrogen");
assert(h4.maxTokens === 262144, "hydrogen inherits 262144 maxTokens from static seed");

// Non-tiered primary must own the slot (overwrites -tiered- variant).
assert(
  getAntigravityRequestModelId("gemini-4-hydrogen", "xhigh") === "gemini-4-hydrogen-xhigh",
  "non-tiered xhigh overwrites tiered-xhigh",
);
assert(
  getAntigravityRequestModelId("gemini-4-hydrogen", "high") === "gemini-4-hydrogen-high",
  "non-tiered high overwrites tiered-high",
);
assert(
  getAntigravityRequestModelId("gemini-4-hydrogen", "low") === "gemini-4-hydrogen-low",
  "hydrogen routes low",
);

// Sonar is a separate selectable model (no displayName family match).
const h4Sonar = hydrogenCatalog.models.find((m) => m.id === "gemini-4-hydrogen-sonar");
assert(h4Sonar, "sonar is an independent selectable model");

resetAntigravityCatalogForTests();

// ── Gemini Helium: grouping, 512K context window, 256K maxTokens, and top-tier sorting ──
const heliumCatalog = buildAntigravityCatalog(
  {
    "claude-opus-5-5": info("Claude Opus 5.5 (Thinking)", { maxOutputTokens: 128000 }),
    "gemini-3.1-pro": info("Gemini 3.1 Pro"),
    "gemini-4-hydrogen-low": info("Gemini 4 Hydrogen (Low)"),
    "gemini-helium-low": info("Gemini Helium (Low)"),
    "gemini-helium-medium": info("Gemini Helium (Medium)"),
    "gemini-helium-high": info("Gemini Helium (High)"),
    "gemini-helium-xhigh": info("Gemini Helium (XHigh)"),
  },
  fallback,
);
const helium = heliumCatalog.models.find((m) => m.id === "gemini-helium");
assert(helium, "helium groups into gemini-helium");
assert(helium.name === "Gemini Helium (Antigravity)", "helium display name");
assert(helium.contextWindow === 524288, "helium has 524288 context window");
assert(helium.maxTokens === 262144, "helium has 262144 maxTokens");
assert(
  helium.cost.input === 1.5 &&
    helium.cost.output === 7.5 &&
    helium.cost.cacheRead === 0.075 &&
    helium.cost.cacheWrite === 0,
  "helium resolves geminiHeliumCost",
);
assert(
  helium.thinkingLevelMap?.low === "low" &&
    helium.thinkingLevelMap?.medium === "medium" &&
    helium.thinkingLevelMap?.high === "high" &&
    helium.thinkingLevelMap?.xhigh === "xhigh",
  "helium exposes low/medium/high/xhigh thinking levels",
);
assert(
  heliumCatalog.models[0]?.id === "gemini-helium",
  `helium sorts in top tier ahead of hydrogen and claude, got ${heliumCatalog.models[0]?.id}`,
);
assert(
  heliumCatalog.models.findIndex((m) => m.id === "gemini-helium") <
    heliumCatalog.models.findIndex((m) => m.id === "gemini-4-hydrogen"),
  "helium sorts ahead of gemini-4-hydrogen",
);

// Synthesized helium without helium in fallback still gets 524288 contextWindow & 262144 maxTokens.
const fallbackWithoutHelium: AntigravityCatalog = {
  models: fallback.models.filter((m) => m.id !== "gemini-helium"),
  routing: Object.fromEntries(
    Object.entries(fallback.routing).filter(([id]) => id !== "gemini-helium"),
  ),
};
const synthesizedHeliumCatalog = buildAntigravityCatalog(
  {
    "gemini-helium-low": info("Gemini Helium (Low)"),
    "gemini-helium-medium": info("Gemini Helium (Medium)"),
    "gemini-helium-high": info("Gemini Helium (High)"),
    "gemini-helium-xhigh": info("Gemini Helium (XHigh)"),
    "claude-opus-5-5": info("Claude Opus 5.5 (Thinking)", { maxOutputTokens: 128000 }),
  },
  fallbackWithoutHelium,
);
const synthHelium = synthesizedHeliumCatalog.models.find((m) => m.id === "gemini-helium");
assert(synthHelium?.contextWindow === 524288, "synthesized helium keeps 524288 contextWindow");
assert(synthHelium?.maxTokens === 262144, "synthesized helium keeps 262144 maxTokens");
assert(synthHelium?.cost.cacheRead === 0.075, "synthesized helium uses geminiHeliumCost");
assert(
  synthesizedHeliumCatalog.models[0]?.id === "gemini-helium",
  "synthesized helium sorts ahead of claude-opus-5-5",
);
assert(getContextWindow("gemini-helium") === 524288, "getContextWindow resolves gemini-helium");
assert(
  getContextWindow("gemini-helium", "gemini-helium-xhigh") === 524288,
  "getContextWindow resolves gemini-helium-xhigh",
);

resetAntigravityCatalogForTests();

// ── Host modelRegistry refresh explicitly opts into network discovery ──
const refreshCalls: Array<ModelsRefreshOptions | undefined> = [];
const refreshOk = await refreshModelCatalog(
  {
    modelRegistry: {
      refresh: async (options?: ModelsRefreshOptions) => {
        refreshCalls.push(options);
        return { aborted: false, errors: new Map<string, Error>() };
      },
    },
  } as unknown as ExtensionCommandContext,
  JSON.stringify({ token: "fake", projectId: "fake" }),
);
assert(refreshOk.ok === true, "refreshModelCatalog succeeds when registry refresh has no errors");
assert(refreshCalls.length === 1, "refreshModelCatalog calls modelRegistry.refresh once");
assert(refreshCalls[0]?.force === true, "refreshModelCatalog passes force: true");
assert(refreshCalls[0]?.allowNetwork === true, "refreshModelCatalog passes allowNetwork: true");
assert(
  Array.isArray(refreshCalls[0]?.providers) && refreshCalls[0].providers.includes("antigravity"),
  "refreshModelCatalog scopes refresh to antigravity",
);

const refreshErr = await refreshModelCatalog(
  {
    modelRegistry: {
      refresh: async () => ({
        aborted: false,
        errors: new Map([["antigravity", new Error("network failed")]]),
      }),
    },
  } as unknown as ExtensionCommandContext,
  JSON.stringify({ token: "fake", projectId: "fake" }),
);
assert(refreshErr.ok === false && refreshErr.error === "network failed", "refreshModelCatalog surfaces provider refresh errors");

console.log("model discovery: persisted offline catalog, dynamic enums, and TTL passed");

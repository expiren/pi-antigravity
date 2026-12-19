import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { AntigravityRouting, ThinkingWire } from "../types/types.js";
import { ThinkingEffort } from "../types/enums.js";
import type { AntigravityCatalog } from "./grouping.js";
import { ANTIGRAVITY_IMAGE_MODELS } from "./image-catalog.js";
import { gemini4HydrogenCost, geminiFlashLiteCost, geminiHeliumCost } from "./pricing.js";

export const PROVIDER_ID = "antigravity";
export const PROVIDER_NAME = "Antigravity";

/**
 * Public selectable model IDs -> backend request model IDs by thinking effort.
 *
 * Cold-start offline seeds cover live models (`gemini-4-hydrogen`, `gemini-helium`, `gemini-3.5-flash-lite`);
 * full live catalog entries are discovered dynamically via `fetchAvailableModels`.
 */
export const ANTIGRAVITY_ROUTING: Record<string, AntigravityRouting> = {
  "gemini-4-hydrogen": {
    off: "gemini-4-hydrogen-low",
    routing: {
      minimal: "gemini-4-hydrogen-low",
      low: "gemini-4-hydrogen-low",
      medium: "gemini-4-hydrogen-medium",
      high: "gemini-4-hydrogen-high",
      xhigh: "gemini-4-hydrogen-xhigh",
    },
    defaultRequestId: "gemini-4-hydrogen-low",
  },
  "gemini-helium": {
    off: "gemini-helium-low",
    routing: {
      minimal: "gemini-helium-low",
      low: "gemini-helium-low",
      medium: "gemini-helium-medium",
      high: "gemini-helium-high",
      xhigh: "gemini-helium-xhigh",
    },
    defaultRequestId: "gemini-helium-high",
  },
  "gemini-3.5-flash-lite": {
    off: "gemini-3.5-flash-lite",
    routing: {
      minimal: "gemini-3.5-flash-lite",
      low: "gemini-3.5-flash-lite",
      medium: "gemini-3.5-flash-lite",
      high: "gemini-3.5-flash-lite",
      xhigh: "gemini-3.5-flash-lite",
    },
    defaultRequestId: "gemini-3.5-flash-lite",
  },
};

/**
 * Verified maximum output tokens accepted by the Cloud Code Assist backend per model/runtime ID.
 * Requesting more than these limits returns a 400 Bad Request from the API.
 */
export const RUNTIME_MAX_OUTPUT_TOKENS: Record<string, number> = {
  "gemini-3.8-flash": 65536,
  "gemini-3.8-flash-low": 65536,
  "gemini-3.8-flash-medium": 65536,
  "gemini-3.8-flash-high": 65536,
  // Gemini 4 Hydrogen
  "gemini-4-hydrogen": 262144,
  "gemini-4-hydrogen-low": 262144,
  "gemini-4-hydrogen-medium": 262144,
  "gemini-4-hydrogen-high": 262144,
  "gemini-4-hydrogen-xhigh": 262144,
  "gemini-4-hydrogen-tiered-high": 262144,
  "gemini-4-hydrogen-tiered-xhigh": 262144,
  "gemini-4-hydrogen-sonar": 65536,
  // Gemini Helium
  "gemini-helium": 262144,
  "gemini-helium-low": 262144,
  "gemini-helium-medium": 262144,
  "gemini-helium-high": 262144,
  "gemini-helium-xhigh": 262144,
  "gemini-3.7-flash": 65536,
  "gemini-3.7-flash-tiered": 65536,
  // Retain rollout-era IDs for compatibility with pinned runtime overrides.
  "gemini-3.7-flash-low": 65536,
  "gemini-3.7-flash-medium": 65536,
  "gemini-3.7-flash-high": 65536,
  "gemini-3.6-flash": 65536,
  "gemini-3.6-flash-low": 65536,
  "gemini-3.6-flash-medium": 65536,
  "gemini-3.6-flash-high": 65536,
  "gemini-3.5-flash": 65536,
  "gemini-3.5-flash-extra-low": 65536,
  "gemini-3.5-flash-low": 65536,
  "gemini-3-flash-agent": 65536,
  "gemini-3.1-pro": 65535,
  "gemini-3.1-pro-low": 65535,
  "gemini-3.1-pro-high": 65535,
  "gemini-pro-agent": 65535,
  "gemini-3.5-flash-lite": 65536,
  "claude-opus-4-6": 64000,
  "claude-opus-4-6-thinking": 64000,
  "claude-sonnet-4-6": 64000,
  "claude-opus-5-5": 128000,
  "claude-opus-5-5-thinking": 128000,
  "claude-sonnet-5-5": 128000,
  "claude-sonnet-5-5-thinking": 128000,
  "gpt-oss-120b": 32768,
  "gpt-oss-120b-medium": 32768,
};

export const RUNTIME_CONTEXT_WINDOWS: Record<string, number> = {
  "gemini-helium": 524288,
  "gemini-helium-low": 524288,
  "gemini-helium-medium": 524288,
  "gemini-helium-high": 524288,
  "gemini-helium-xhigh": 524288,
};

export function getContextWindow(modelId: string, runtimeModel?: string): number | undefined {
  if (runtimeModel && RUNTIME_CONTEXT_WINDOWS[runtimeModel] !== undefined) {
    return RUNTIME_CONTEXT_WINDOWS[runtimeModel];
  }
  return RUNTIME_CONTEXT_WINDOWS[modelId];
}

const discoveredMaxOutputTokensCache = new Map<string, number>();

export function getMaxOutputTokens(modelId: string, runtimeModel?: string): number {
  if (runtimeModel) {
    const discoveredRuntime = discoveredMaxOutputTokensCache.get(runtimeModel);
    if (discoveredRuntime !== undefined) return discoveredRuntime;
  }
  const discoveredModel = discoveredMaxOutputTokensCache.get(modelId);
  if (discoveredModel !== undefined) return discoveredModel;
  if (runtimeModel && RUNTIME_MAX_OUTPUT_TOKENS[runtimeModel] !== undefined) {
    return RUNTIME_MAX_OUTPUT_TOKENS[runtimeModel];
  }
  if (RUNTIME_MAX_OUTPUT_TOKENS[modelId] !== undefined) {
    return RUNTIME_MAX_OUTPUT_TOKENS[modelId];
  }
  const target = runtimeModel || modelId;
  if (target) {
    if (/^claude-.*-4(?:[-.]|$)/i.test(target)) return 64000;
    if (target.startsWith("claude-")) return 128000;
    if (target.startsWith("gpt-oss-")) return 32768;
    if (target.startsWith("gemini-3.1-pro") || target === "gemini-pro-agent") return 65535;
    if (target.startsWith("gemini-")) return 65536;
  }
  return 8192;
}

const geminiInputLimits: ProviderModelConfig["inputLimits"] = {
  maxRequestBytes: 20971520,
  images: {
    maxPerRequest: 3600,
    resize: {
      maxWidth: 2000,
      maxHeight: 2000,
      maxBytes: 4718592,
      jpegQuality: 80,
    },
  },
};

// A null entry is intentionally hidden by Pi. Do not collapse levels that happen to
// route to the same runtime ID: the UI must reflect the levels the backend advertises.
const thinkingLevelMaps = {
  lowMediumHigh: {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  },
  lowMediumHighXhigh: {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: null,
  },
  lowHigh: {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  },
  thinking: {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  },
  medium: {
    off: null,
    minimal: null,
    low: null,
    medium: "medium",
    high: null,
    xhigh: null,
    max: null,
  },
} satisfies Record<
  string,
  Extract<ProviderModelConfig, { reasoning: boolean }>["thinkingLevelMap"]
>;

/** Cold-start selectable public Pi model seeds. */
export const ANTIGRAVITY_MODELS: ProviderModelConfig[] = [
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen (Antigravity)",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.lowMediumHighXhigh,
    input: ["text", "image"],
    inputLimits: geminiInputLimits,
    cost: gemini4HydrogenCost,
    contextWindow: 1048576,
    maxTokens: 262144,
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium (Antigravity)",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.lowMediumHighXhigh,
    input: ["text", "image"],
    inputLimits: geminiInputLimits,
    cost: geminiHeliumCost,
    contextWindow: 524288,
    maxTokens: 262144,
  },
  {
    id: "gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash Lite (Antigravity)",
    reasoning: true,
    thinkingLevelMap: thinkingLevelMaps.thinking,
    input: ["text", "image"],
    inputLimits: geminiInputLimits,
    cost: geminiFlashLiteCost,
    contextWindow: 1048576,
    maxTokens: 65536,
  },
];

let currentModels: ProviderModelConfig[] = ANTIGRAVITY_MODELS;
let currentRouting: Record<string, AntigravityRouting> = { ...ANTIGRAVITY_ROUTING };
let currentImageModels: ProviderModelConfig[] = ANTIGRAVITY_IMAGE_MODELS;

export function getCurrentAntigravityModels(): ProviderModelConfig[] {
  return currentModels;
}

export function getCurrentAntigravityRouting(): Record<string, AntigravityRouting> {
  return currentRouting;
}

export function getCurrentAntigravityCatalog(): AntigravityCatalog {
  return {
    models: currentModels,
    routing: currentRouting,
    imageModels: currentImageModels,
  };
}

export function applyAntigravityCatalog(catalog: AntigravityCatalog): void {
  currentModels = catalog.models.filter((model) => model.type !== "image");
  currentRouting = catalog.routing;
  if (catalog.imageModels && catalog.imageModels.length > 0) {
    currentImageModels = catalog.imageModels;
  }
}

export function resetAntigravityCatalogForTests(): void {
  currentModels = ANTIGRAVITY_MODELS;
  currentRouting = { ...ANTIGRAVITY_ROUTING };
  currentImageModels = ANTIGRAVITY_IMAGE_MODELS;
}

/** Resolve public model id + thinking effort to Antigravity runtime model id. */
export function getAntigravityRequestModelId(modelId: string, effort: string | undefined): string {
  const r = currentRouting[modelId] ?? ANTIGRAVITY_ROUTING[modelId];
  if (!r) return modelId;

  if (effort === undefined || effort === "off") {
    return r.off ?? r.routing?.minimal ?? r.routing?.low ?? r.defaultRequestId ?? modelId;
  }

  const effortKey = effort as ThinkingEffort;
  if (effortKey === ThinkingEffort.Xhigh) {
    return (
      r.routing?.xhigh ??
      r.routing?.high ??
      r.routing?.low ??
      r.routing?.minimal ??
      r.off ??
      r.defaultRequestId ??
      modelId
    );
  }

  return (
    r.routing?.[effortKey] ??
    r.routing?.low ??
    r.routing?.minimal ??
    r.off ??
    r.defaultRequestId ??
    modelId
  );
}

/**
 * If the requested runtime model is unavailable, provide a fallback runtime
 * model ID that is currently live.  Returns undefined when no fallback exists.
 *
 * Retired cascade targets are removed; no cross-generation fallback exists.
 */
export function getFallbackRuntimeModel(
  _runtimeModel: string,
  _effort?: string,
): string | undefined {
  return undefined;
}

export type { ThinkingWire };

export const ANTIGRAVITY_MODEL_ENUM: Record<string, string> = {
  // Gemini 3.8 Flash
  "gemini-3.8-flash": "MODEL_PLACEHOLDER_M318",
  "gemini-3.8-flash-high": "MODEL_PLACEHOLDER_M318",
  "gemini-3.8-flash-medium": "MODEL_PLACEHOLDER_M319",
  "gemini-3.8-flash-low": "MODEL_PLACEHOLDER_M320",
  "gemini-3.8-flash-tiered": "MODEL_PLACEHOLDER_M322",
  // Gemini 4 Hydrogen
  "gemini-4-hydrogen": "MODEL_PLACEHOLDER_M525",
  "gemini-4-hydrogen-high": "MODEL_PLACEHOLDER_M525",
  "gemini-4-hydrogen-medium": "MODEL_PLACEHOLDER_M526",
  "gemini-4-hydrogen-low": "MODEL_PLACEHOLDER_M527",
  "gemini-4-hydrogen-xhigh": "MODEL_PLACEHOLDER_M528",
  "gemini-4-hydrogen-tiered-high": "MODEL_PLACEHOLDER_M530",
  "gemini-4-hydrogen-tiered-xhigh": "MODEL_PLACEHOLDER_M531",
  "gemini-4-hydrogen-sonar": "MODEL_PLACEHOLDER_M578",
  // Gemini 3.7 Flash
  "gemini-3.7-flash": "MODEL_PLACEHOLDER_M298",
  "gemini-3.7-flash-high": "MODEL_PLACEHOLDER_M298",
  "gemini-3.7-flash-medium": "MODEL_PLACEHOLDER_M299",
  "gemini-3.7-flash-low": "MODEL_PLACEHOLDER_M300",
  "gemini-3.7-flash-tiered": "MODEL_PLACEHOLDER_M301",
  // Gemini 3.6 Flash
  "gemini-3.6-flash": "MODEL_PLACEHOLDER_M71",
  "gemini-3.6-flash-high": "MODEL_PLACEHOLDER_M71",
  "gemini-3.6-flash-medium": "MODEL_PLACEHOLDER_M72",
  "gemini-3.6-flash-low": "MODEL_PLACEHOLDER_M73",
  "gemini-3.6-flash-tiered": "MODEL_PLACEHOLDER_M196",
  // Gemini 3.5 Flash
  "gemini-3.5-flash": "MODEL_PLACEHOLDER_M20",
  "gemini-3.5-flash-extra-low": "MODEL_PLACEHOLDER_M187",
  "gemini-3.5-flash-low": "MODEL_PLACEHOLDER_M20",
  "gemini-3-flash": "MODEL_PLACEHOLDER_M18",
  "gemini-3-flash-agent": "MODEL_PLACEHOLDER_M84",
  "gemini-3.5-flash-lite": "MODEL_PLACEHOLDER_M198",
  "gemini-3.1-flash-lite": "MODEL_PLACEHOLDER_M50",
  "gemini-2.5-flash": "MODEL_GOOGLE_GEMINI_2_5_FLASH",
  "gemini-2.5-flash-thinking": "MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING",
  "gemini-2.5-flash-lite": "MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE",
  // Gemini 4 Neon / Carbon
  "gemini-4-neon": "MODEL_PLACEHOLDER_M536",
  "gemini-4-neon-disabled": "MODEL_PLACEHOLDER_M536",
  "gemini-4-carbon": "MODEL_PLACEHOLDER_M670",
  "gemini-4-carbon-disabled": "MODEL_PLACEHOLDER_M670",
  // Gemini 3.1 Pro
  "gemini-3.1-pro": "MODEL_PLACEHOLDER_M36",
  "gemini-3.1-pro-low": "MODEL_PLACEHOLDER_M36",
  "gemini-3.1-pro-high": "MODEL_PLACEHOLDER_M37",
  "gemini-pro-agent": "MODEL_PLACEHOLDER_M16",
  // Claude
  "claude-sonnet-4-6": "MODEL_PLACEHOLDER_M35",
  "claude-opus-4-6": "MODEL_PLACEHOLDER_M26",
  "claude-opus-4-6-thinking": "MODEL_PLACEHOLDER_M26",
  "claude-opus-5-5": "MODEL_PLACEHOLDER_M538",
  "claude-opus-5-5-thinking": "MODEL_PLACEHOLDER_M538",
  "claude-sonnet-5-5": "MODEL_PLACEHOLDER_M539",
  "claude-sonnet-5-5-thinking": "MODEL_PLACEHOLDER_M539",
  // GPT-OSS
  "gpt-oss-120b": "MODEL_OPENAI_GPT_OSS_120B_MEDIUM",
  "gpt-oss-120b-medium": "MODEL_OPENAI_GPT_OSS_120B_MEDIUM",
  // Gemini image
  "gemini-nano-banana-3": "MODEL_PLACEHOLDER_M470",
  "gemini-3.1-flash-image": "MODEL_PLACEHOLDER_M21",
};

const modelEnumCache = new Map<string, string>();

/** Register dynamically discovered model enum (e.g. from fetchAvailableModels). */
export function registerModelEnum(wireModelId: string, modelEnum: string): void {
  if (wireModelId && modelEnum) {
    modelEnumCache.set(wireModelId, modelEnum);
  }
}

/** Register batch of discovered model enums and output limits from fetchAvailableModels. */
export function registerDiscoveredModelEnums(
  models: Record<string, { model?: unknown; maxOutputTokens?: unknown }> | undefined,
): void {
  if (!models) return;
  for (const [wireId, info] of Object.entries(models)) {
    if (typeof info?.model === "string" && info.model) {
      modelEnumCache.set(wireId, info.model);
    }
    if (
      typeof info?.maxOutputTokens === "number" &&
      Number.isFinite(info.maxOutputTokens) &&
      info.maxOutputTokens > 0
    ) {
      discoveredMaxOutputTokensCache.set(wireId, info.maxOutputTokens);
    }
  }
}

/** Get model_enum label for a given wire model id (dynamic cache first, then static fallback). */
export function getModelEnum(wireModelId: string): string | undefined {
  const direct = modelEnumCache.get(wireModelId) || ANTIGRAVITY_MODEL_ENUM[wireModelId];
  if (direct) return direct;

  // Runtime overrides may name a public/base model while discovery only returned
  // an enum for its selected runtime variant (for example `-low`).
  const routed = getAntigravityRequestModelId(wireModelId, undefined);
  return modelEnumCache.get(routed) || ANTIGRAVITY_MODEL_ENUM[routed];
}

/** Return a serializable snapshot of model enums learned from discovery. */
export function snapshotDynamicModelEnums(): Record<string, string> {
  return Object.fromEntries(modelEnumCache);
}

/** Replace dynamically learned model enums with a previously persisted snapshot. */
export function restoreDynamicModelEnums(modelEnums: Record<string, string>): void {
  modelEnumCache.clear();
  for (const [wireModelId, modelEnum] of Object.entries(modelEnums)) {
    if (wireModelId && modelEnum) modelEnumCache.set(wireModelId, modelEnum);
  }
}

export function clearModelEnumCache(): void {
  modelEnumCache.clear();
  discoveredMaxOutputTokensCache.clear();
}

export function getThinkingConfig(
  modelId: string,
  effort: string | undefined,
): ThinkingWire | undefined {
  if (modelId.startsWith("claude-")) {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    return { includeThoughts: true, thinkingBudget: 1024 };
  }
  if (modelId.startsWith("gpt-oss-")) {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    return { includeThoughts: true, thinkingBudget: 8192 };
  }
  if (modelId.startsWith("gemini-3.5-flash") || modelId === "gemini-3-flash-agent") {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    const thinkingBudget =
      effort === "high" || effort === "xhigh" ? 10_000 : effort === "medium" ? 4_000 : 1_000;
    return { includeThoughts: true, thinkingBudget };
  }
  if (modelId.startsWith("gemini-3.1-pro") || modelId === "gemini-pro-agent") {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    return {
      includeThoughts: true,
      thinkingBudget: effort === "high" || effort === "xhigh" ? 10_001 : 1_001,
    };
  }
  if (modelId.startsWith("gemini-helium") || modelId.startsWith("gemini-4-")) {
    if (modelId.endsWith("-disabled")) return { includeThoughts: false, thinkingBudget: 0 };
    let thinkingLevel: "LOW" | "MEDIUM" | "HIGH" | 100 | undefined;
    if (effort === "xhigh") thinkingLevel = 100;
    else if (effort === "high") thinkingLevel = "HIGH";
    else if (effort === "medium") thinkingLevel = "MEDIUM";
    else if (effort === "low" || effort === "minimal") thinkingLevel = "LOW";
    else if (modelId.endsWith("-xhigh")) thinkingLevel = 100;
    else if (modelId.endsWith("-high")) thinkingLevel = "HIGH";
    else if (modelId.endsWith("-medium")) thinkingLevel = "MEDIUM";
    else if (modelId.endsWith("-low")) thinkingLevel = "LOW";
    if (thinkingLevel === undefined) return undefined;
    return { includeThoughts: true, thinkingLevel };
  }
  if (modelId.startsWith("gemini-")) {
    if (!effort || effort === "off") return { includeThoughts: false, thinkingBudget: 0 };
    const thinkingBudget =
      effort === "high" || effort === "xhigh" ? -1 : effort === "medium" ? 4_000 : 1_000;
    return { includeThoughts: true, thinkingBudget };
  }
  return undefined;
}

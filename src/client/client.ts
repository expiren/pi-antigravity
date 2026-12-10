import { createHash } from "node:crypto";
import {
  getCurrentAvailableModels,
  getCurrentEndpoint,
  getCurrentMatchedModelDebug,
  setLastAvailableModels,
  setLastEndpoint,
  setLastError,
  setLastMatchedModelDebug,
  setLastStatus,
} from "../diagnostics/diagnostics.js";
import { assertSafeApiBaseUrl, safeError } from "../utils/security.js";
import type { AntigravityApiKey, AvailableModelsRaw, DynamicModelInfo } from "../types/types.js";
import { antigravityEnv, asString, escapeRegExp, isRecord } from "../utils/util.js";
import { antigravityFetch } from "../utils/http.js";
import { registerDiscoveredModelEnums, registerModelEnum } from "../models/models.js";
import { antigravityHeaders } from "./fingerprint.js";

export {
  AGY_CLI_CHANGE_LIST,
  AGY_CLI_VERSION,
  antigravityHeaders,
  defaultUserAgent,
} from "./fingerprint.js";

export const DEFAULT_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
export const ENDPOINT_FALLBACKS = [
  DEFAULT_ENDPOINT,
  "https://daily-cloudcode-pa.sandbox.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
];

const PROJECT_CACHE_TTL_MS = 30 * 60 * 1000;
type LoadCodeAssistCacheEntry = {
  projectId: string | undefined;
  enabledCreditTypes?: string[];
  expiresAt: number;
};
const projectCache = new Map<string, LoadCodeAssistCacheEntry>();

const MODEL_CACHE_TTL_MS = 30 * 60 * 1000;
const modelCache = new Map<string, { result: DynamicModelInfo | undefined; expiresAt: number }>();

/** Metadata lookups (project/model discovery) must be fast; a stalled endpoint should
 * fall through to the next candidate instead of hanging the whole request. */
const DISCOVERY_TIMEOUT_MS = 8000;

/** In-flight de-dupe: concurrent requests for the same (token, project, model) share one probe. */
const inFlightModelLookups = new Map<string, Promise<DynamicModelInfo | undefined>>();

/** UUID-shaped stable id from a seed (account email preferred over cwd). */
export function stableProjectId(seed: string): string {
  const bytes = createHash("sha1").update(`antigravity:${seed}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Return true when `projectId` equals one of the deterministic synthetic fallback
 * IDs derived locally by `stableProjectId()` rather than a server-assigned project.
 */
export function isSyntheticProjectId(projectId: string | undefined, email?: string): boolean {
  const trimmed = projectId?.trim();
  if (!trimmed) return false;
  if (trimmed === stableProjectId("antigravity-default")) return true;
  const trimmedEmail = email?.trim();
  if (trimmedEmail) {
    if (trimmed === stableProjectId(trimmedEmail)) return true;
    if (trimmed === stableProjectId(trimmedEmail.toLowerCase())) return true;
  }
  return false;
}

/**
 * Fallback project id when discovery fails.
 * Prefer ANTIGRAVITY_PROJECT_ID, then a stable seed (email), never process.cwd().
 */
export function defaultProjectId(seed = "antigravity-default"): string {
  return antigravityEnv("PROJECT_ID")?.trim() || stableProjectId(seed);
}

/** @deprecated Use defaultProjectId(seed); kept for scripts that imported the old constant. */
export const DEFAULT_PROJECT_ID = defaultProjectId();

export function endpointCandidates(): string[] {
  const explicit = antigravityEnv("BASE_URL")?.trim();
  return explicit ? [assertSafeApiBaseUrl(explicit)] : ENDPOINT_FALLBACKS;
}

// User-Agent and header constants live in ./fingerprint.ts (re-exported above).

export function jsonOrTextError(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string; status?: string; code?: number };
    };
    if (parsed.error?.message) return parsed.error.message;
  } catch {
    // not JSON
  }
  return text;
}

export function parseApiKey(apiKeyRaw: string | undefined): AntigravityApiKey {
  if (!apiKeyRaw) {
    throw new Error("No Antigravity OAuth credentials. Run /login antigravity.");
  }
  try {
    const parsed = JSON.parse(apiKeyRaw) as Partial<AntigravityApiKey>;
    if (!parsed.token || !parsed.projectId) throw new Error("missing token or projectId");
    const enabledCreditTypes = Array.isArray(parsed.enabledCreditTypes)
      ? parsed.enabledCreditTypes.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )
      : undefined;
    return {
      token: parsed.token,
      projectId: parsed.projectId,
      ...(enabledCreditTypes && enabledCreditTypes.length > 0 ? { enabledCreditTypes } : {}),
    };
  } catch (error) {
    throw new Error(
      `Invalid Antigravity credentials. Run /login antigravity. (${safeError(error)})`,
      { cause: error },
    );
  }
}

/** Extract unique credit types from `loadCodeAssist` response `paidTier.availableCredits`. */
export function extractEnabledCreditTypes(data: unknown): string[] | undefined {
  if (!isRecord(data) || !isRecord(data.paidTier)) return undefined;
  const available = data.paidTier.availableCredits;
  if (!Array.isArray(available)) return undefined;
  const types: string[] = [];
  for (const item of available) {
    if (!isRecord(item)) continue;
    const creditType = asString(item.creditType)?.trim();
    if (creditType && !types.includes(creditType)) {
      types.push(creditType);
    }
  }
  return types.length > 0 ? types : undefined;
}

export function extractProjectId(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined;
  const direct =
    data.antigravityProjectId ??
    data.projectId ??
    data.backendProjectId ??
    data.userDefinedCloudaicompanionProject ??
    data.cloudaicompanionProject ??
    data.project;
  const directId = asString(direct);
  if (directId) return directId;
  if (isRecord(direct)) {
    const nestedId = asString(direct.id);
    if (nestedId) return nestedId;
  }
  for (const key of ["projects", "projectIds", "cloudaicompanionProjects"]) {
    const value = data[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        const nested = extractProjectId(item);
        if (nested) return nested;
        const itemId = asString(item);
        if (itemId) return itemId;
      }
    }
  }
  return undefined;
}

async function listCloudAICompanionProjects(token: string): Promise<string | undefined> {
  for (const endpoint of endpointCandidates()) {
    try {
      const res = await antigravityFetch(`${endpoint}/v1internal:listCloudAICompanionProjects`, {
        method: "POST",
        headers: antigravityHeaders(token),
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      setLastStatus(res.status);
      setLastEndpoint(endpoint);
      if (!res.ok) continue;
      return extractProjectId(await res.json());
    } catch (error) {
      setLastError(safeError(error));
    }
  }
  return undefined;
}

function collectModelLabels(value: unknown, out: string[] = []): string[] {
  if (!value || out.length > 50) return out;
  if (typeof value === "string") {
    if (/gemini|claude|gpt-oss/i.test(value)) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectModelLabels(item, out);
    return out;
  }
  if (isRecord(value)) {
    for (const key of ["id", "name", "label", "displayName", "model", "modelId"]) {
      collectModelLabels(value[key], out);
    }
    for (const nested of Object.values(value)) {
      if (nested && typeof nested === "object") collectModelLabels(nested, out);
    }
  }
  return out;
}

function summarizeModelCandidate(value: unknown): string {
  if (!isRecord(value)) return String(value ?? "none");
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (/token|auth|credential|secret|email/i.test(key)) continue;
    if (raw === null || ["string", "number", "boolean"].includes(typeof raw)) out[key] = raw;
    else if (Array.isArray(raw)) out[key] = `[array:${String(raw.length)}]`;
    else if (isRecord(raw)) {
      out[key] = `{${Object.keys(raw).slice(0, 12).join(",")}}`;
    }
  }
  return JSON.stringify(out).slice(0, 1200);
}

/** Runtime ids look like gemini-*, claude-*, gpt-oss-*, never MODEL_PLACEHOLDER_* enums. */
export function isUsableRuntimeModelId(id: string): boolean {
  return /^(gemini-|claude-|gpt-oss-)/i.test(id) && !/\s/.test(id) && !/^MODEL_/i.test(id);
}

function buildModelMatchRegex(requestedId: string): RegExp {
  const req = requestedId.toLowerCase();
  // Display names from fetchAvailableModels (keys are the real runtime ids):
  //   gemini-3.8-flash-low       → "Gemini 3.8 Flash (Low)"
  //   gemini-3.8-flash-medium    → "Gemini 3.8 Flash (Medium)"
  //   gemini-3.8-flash-high      → "Gemini 3.8 Flash (High)"
  //   gemini-3.7-flash-low       → "Gemini 3.7 Flash (Low)"
  //   gemini-3.7-flash-medium    → "Gemini 3.7 Flash (Medium)"
  //   gemini-3.7-flash-high      → "Gemini 3.7 Flash (High)"
  //   gemini-3.6-flash-low       → "Gemini 3.6 Flash (Low)"
  //   gemini-3.6-flash-medium    → "Gemini 3.6 Flash (Medium)"
  //   gemini-3.6-flash-high      → "Gemini 3.6 Flash (High)"
  //   gemini-3.5-flash-extra-low → "Gemini 3.5 Flash (Low)"
  //   gemini-3.5-flash-low       → "Gemini 3.5 Flash (Medium)"
  //   gemini-3-flash-agent       → "Gemini 3.5 Flash (High)"
  if (req === "gemini-3.8-flash-low") return /gemini[- ]3\.8[- ]flash \(low\)/i;
  if (req === "gemini-3.8-flash-medium") return /gemini[- ]3\.8[- ]flash \(medium\)/i;
  if (req === "gemini-3.8-flash-high") return /gemini[- ]3\.8[- ]flash \(high\)/i;
  if (req === "gemini-3.7-flash-low") return /gemini[- ]3\.7[- ]flash \(low\)/i;
  if (req === "gemini-3.7-flash-medium") return /gemini[- ]3\.7[- ]flash \(medium\)/i;
  if (req === "gemini-3.7-flash-high") return /gemini[- ]3\.7[- ]flash \(high\)/i;
  if (req === "gemini-3.6-flash-low") return /gemini[- ]3\.6[- ]flash \(low\)/i;
  if (req === "gemini-3.6-flash-medium") return /gemini[- ]3\.6[- ]flash \(medium\)/i;
  if (req === "gemini-3.6-flash-high") return /gemini[- ]3\.6[- ]flash \(high\)/i;
  if (req === "gemini-3.5-flash-extra-low") return /gemini[- ]3\.5[- ]flash \(low\)/i;
  if (req === "gemini-3.5-flash-low" || req === "gemini-3.5-flash-medium")
    return /gemini[- ]3\.5[- ]flash \(medium\)/i;
  if (req === "gemini-3.5-flash-high" || req === "gemini-3-flash-agent")
    return /gemini[- ]3\.5[- ]flash \(high\)/i;
  if (req.includes("claude-opus-4-6")) return /claude.*opus.*4\.6/i;
  if (req.includes("claude-sonnet-4-6")) return /claude.*sonnet.*4\.6/i;
  if (req.includes("gpt-oss-120b")) return /gpt.*oss.*120b/i;
  if (req.includes("claude-opus-5-5")) return /claude.*opus.*5\.5/i;
  if (req.includes("claude-sonnet-5-5")) return /claude.*sonnet.*5\.5/i;
  if (req === "gemini-3.1-pro-low") return /gemini[- ]3\.1[- ]pro \(low\)/i;
  if (req === "gemini-3.1-pro-high" || req === "gemini-pro-agent")
    return /gemini[- ]3\.1[- ]pro \(high\)/i;
  const escaped = escapeRegExp(req).replace(/\\-/g, "[- ]");
  return new RegExp(escaped, "i");
}

function dynamicModelFromInfo(modelId: string, info: unknown): DynamicModelInfo {
  if (!isRecord(info)) return { id: modelId };
  setLastMatchedModelDebug(summarizeModelCandidate({ modelId, ...info }));
  const experiments = Array.isArray(info.modelExperiments)
    ? info.modelExperiments.filter((item): item is string => typeof item === "string")
    : undefined;
  const modelEnum = asString(info.model);
  if (modelEnum) {
    registerModelEnum(modelId, modelEnum);
  }
  return {
    id: modelId,
    experiments,
    apiProvider: asString(info.apiProvider),
    modelProvider: asString(info.modelProvider),
    model: modelEnum,
  };
}

/**
 * Resolve a requested runtime model against fetchAvailableModels payload.
 * The real runtime ids are the keys of `data.models`; the nested `model` field is often
 * a MODEL_PLACEHOLDER_* enum that 404s on streamGenerateContent.
 */
function findDynamicModel(value: unknown, requestedId: string): DynamicModelInfo | undefined {
  if (!value) return undefined;

  if (isRecord(value) && isRecord(value.models)) {
    const modelsMap = value.models;
    if (isUsableRuntimeModelId(requestedId) && requestedId in modelsMap) {
      return dynamicModelFromInfo(requestedId, modelsMap[requestedId]);
    }

    const targetRegex = buildModelMatchRegex(requestedId);
    for (const [modelId, info] of Object.entries(modelsMap)) {
      if (!isUsableRuntimeModelId(modelId)) continue;
      if (targetRegex.test(modelId)) return dynamicModelFromInfo(modelId, info);
      if (isRecord(info)) {
        const label = info.label ?? info.displayName ?? info.name;
        if (typeof label === "string" && targetRegex.test(label)) {
          return dynamicModelFromInfo(modelId, info);
        }
      }
    }
    return undefined;
  }

  const targetRegex = buildModelMatchRegex(requestedId);

  if (typeof value === "string") {
    return targetRegex.test(value) && isUsableRuntimeModelId(value) ? { id: value } : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDynamicModel(item, requestedId);
      if (found) return found;
    }
    return undefined;
  }
  if (isRecord(value)) {
    for (const nested of Object.values(value)) {
      if (nested && typeof nested === "object") {
        const found = findDynamicModel(nested, requestedId);
        if (found) return found;
      }
    }
  }
  return undefined;
}

async function fetchAvailableRuntimeModelUncached(
  token: string,
  projectId: string,
  requestedRuntimeModel: string,
): Promise<DynamicModelInfo | undefined> {
  const body = JSON.stringify({ project: projectId });
  const endpoints = endpointCandidates();
  let lastLabels = "";

  // Try endpoints in priority order (production first). If the primary endpoint
  // resolves the model, return immediately without waiting on slower sandbox endpoints.
  for (const endpoint of endpoints) {
    try {
      const res = await antigravityFetch(`${endpoint}/v1internal:fetchAvailableModels`, {
        method: "POST",
        headers: antigravityHeaders(token),
        body,
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      setLastStatus(res.status);
      if (!res.ok) continue;
      setLastEndpoint(endpoint);
      const data: unknown = await res.json();
      if (isRecord(data) && isRecord(data.models)) {
        registerDiscoveredModelEnums(
          data.models as Record<string, { model?: unknown; maxOutputTokens?: unknown }>,
        );
      }
      const labels = [...new Set(collectModelLabels(data))].slice(0, 16);
      if (labels.length) lastLabels = labels.join(",");
      const found = findDynamicModel(data, requestedRuntimeModel);
      if (found) {
        if (lastLabels) setLastAvailableModels(lastLabels);
        return found;
      }
    } catch (error) {
      setLastError(safeError(error));
    }
  }

  if (lastLabels) setLastAvailableModels(lastLabels);
  return undefined;
}

export async function fetchAvailableRuntimeModel(
  token: string,
  projectId: string,
  requestedRuntimeModel: string,
): Promise<DynamicModelInfo | undefined> {
  const cacheKey = `${token}::${projectId}::${requestedRuntimeModel}`;
  const cached = modelCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  // De-dupe concurrent lookups for the same key (e.g. parallel requests right after
  // startup) so they share one probe instead of each firing their own round-trips.
  const inFlight = inFlightModelLookups.get(cacheKey);
  if (inFlight) return inFlight;

  const promise = fetchAvailableRuntimeModelUncached(token, projectId, requestedRuntimeModel).then(
    (result) => {
      modelCache.set(cacheKey, { result, expiresAt: Date.now() + MODEL_CACHE_TTL_MS });
      return result;
    },
  );
  inFlightModelLookups.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    inFlightModelLookups.delete(cacheKey);
    // Evict expired entries; bound map size to avoid unbounded growth.
    if (modelCache.size > 64) {
      const now = Date.now();
      for (const [key, entry] of modelCache) {
        if (entry.expiresAt <= now) modelCache.delete(key);
      }
    }
  }
}

export function clearModelCache(): void {
  modelCache.clear();
}

async function fetchAvailableModelsFromEndpoint(
  endpoint: string,
  token: string,
  projectId: string,
  signal?: AbortSignal,
): Promise<{ endpoint: string; status: number; data: unknown } | undefined> {
  try {
    const res = await antigravityFetch(`${endpoint}/v1internal:fetchAvailableModels`, {
      method: "POST",
      headers: antigravityHeaders(token),
      body: JSON.stringify({ project: projectId }),
      signal: catalogSignal(signal),
    });
    const text = await res.text();
    let data: unknown;
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const message =
        isRecord(data) && isRecord(data.error) && typeof data.error.message === "string"
          ? data.error.message
          : text;
      setLastError(message);
      return undefined;
    }
    return { endpoint, status: res.status, data };
  } catch (error) {
    setLastError(safeError(error));
    return undefined;
  }
}

function catalogSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Merge catalog payloads from one or more fetchAvailableModels responses. */
export function mergeAvailableModelsResults(
  results: Array<{ endpoint: string; status: number; data: unknown } | undefined>,
): { endpoint: string; status: number; data: AvailableModelsRaw } {
  const mergedModels: Record<string, unknown> = {};
  const imageIds = new Set<string>();
  let defaultAgentModelId: string | undefined;
  let defaultAgentModel: string | undefined;
  let lastEndpoint = "";
  let lastStatus = 0;

  for (const result of results) {
    if (!result) continue;
    setLastEndpoint(result.endpoint);
    setLastStatus(result.status);
    lastEndpoint = result.endpoint;
    lastStatus = result.status;
    const data = result.data;
    if (isRecord(data) && isRecord(data.models)) {
      Object.assign(mergedModels, data.models);
      registerDiscoveredModelEnums(
        data.models as Record<string, { model?: unknown; maxOutputTokens?: unknown }>,
      );
    }
    if (isRecord(data) && Array.isArray(data.imageGenerationModelIds)) {
      for (const id of data.imageGenerationModelIds) {
        if (typeof id === "string" && id.length > 0) imageIds.add(id);
      }
    }
    if (isRecord(data) && typeof data.defaultAgentModelId === "string") {
      defaultAgentModelId = data.defaultAgentModelId;
    }
    if (isRecord(data) && typeof data.defaultAgentModel === "string") {
      defaultAgentModel = data.defaultAgentModel;
    }
  }

  if (!lastEndpoint) {
    throw new Error(`/v1internal:fetchAvailableModels failed: no endpoint available`);
  }

  return {
    endpoint: lastEndpoint,
    status: lastStatus,
    data: {
      models: mergedModels as AvailableModelsRaw["models"],
      defaultAgentModelId,
      defaultAgentModel,
      imageGenerationModelIds: imageIds.size > 0 ? [...imageIds] : undefined,
    },
  };
}

export type AvailableModelsResult = ReturnType<typeof mergeAvailableModelsResults>;

type CatalogLookup = {
  controller: AbortController;
  listeners: Set<(result: AvailableModelsResult) => void>;
  latest?: AvailableModelsResult;
  promise: Promise<AvailableModelsResult>;
  users: number;
  settled: boolean;
};

const inFlightCatalogs = new Map<string, CatalogLookup>();

/**
 * Share concurrent catalog reads (including Pi registry refreshes). Publish each
 * successful endpoint immediately, but still merge all endpoints in priority
 * order so slow sandbox-only models are not lost. Cancellation belongs to each
 * subscriber; only the last subscriber leaving cancels the shared probes.
 */
export function fetchAvailableModelsCatalog(
  token: string,
  projectId: string,
  signal?: AbortSignal,
  onUpdate?: (result: AvailableModelsResult) => void,
): Promise<AvailableModelsResult> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
    );
  }
  const endpoints = endpointCandidates();
  const key = JSON.stringify([token, projectId, endpoints]);
  let lookup = inFlightCatalogs.get(key);
  if (!lookup) {
    const controller = new AbortController();
    const results: Array<Awaited<ReturnType<typeof fetchAvailableModelsFromEndpoint>>> = [];
    const entry: CatalogLookup = {
      controller,
      listeners: new Set(),
      users: 0,
      settled: false,
      promise: Promise.all(
        endpoints.map(async (endpoint, index) => {
          const result = await fetchAvailableModelsFromEndpoint(
            endpoint,
            token,
            projectId,
            controller.signal,
          );
          if (!result) return;
          results[index] = result;
          entry.latest = mergeAvailableModelsResults(results);
          for (const listener of [...entry.listeners]) listener(entry.latest);
        }),
      )
        .then(() => mergeAvailableModelsResults(results))
        .finally(() => {
          entry.settled = true;
          if (inFlightCatalogs.get(key) === entry) inFlightCatalogs.delete(key);
        }),
    };
    lookup = entry;
    inFlightCatalogs.set(key, entry);
  }
  const entry = lookup;
  entry.users++;
  return new Promise((resolve, reject) => {
    let finished = false;
    const cleanup = () => {
      finished = true;
      entry.listeners.delete(update);
      signal?.removeEventListener("abort", abort);
      entry.users--;
      if (entry.users === 0 && !entry.settled) {
        if (inFlightCatalogs.get(key) === entry) inFlightCatalogs.delete(key);
        entry.controller.abort();
      }
    };
    const update = (result: AvailableModelsResult) => {
      if (finished) return;
      try {
        onUpdate?.(result);
      } catch (error) {
        cleanup();
        reject(error instanceof Error ? error : new Error(safeError(error)));
      }
    };
    const abort = () => {
      if (finished) return;
      cleanup();
      reject(
        signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"),
      );
    };
    entry.listeners.add(update);
    signal?.addEventListener("abort", abort, { once: true });
    entry.promise.then(
      (result) => {
        if (finished) return;
        cleanup();
        setLastEndpoint(result.endpoint);
        setLastStatus(result.status);
        resolve(result);
      },
      (error: unknown) => {
        if (finished) return;
        cleanup();
        reject(error instanceof Error ? error : new Error(safeError(error)));
      },
    );
    if (signal?.aborted) abort();
    else if (entry.latest) update(entry.latest);
  });
}

export type LoadCodeAssistDetails = {
  projectId: string | undefined;
  enabledCreditTypes?: string[];
};

export type LoadCodeAssistReconciler = (token: string, details: LoadCodeAssistDetails) => void;

const loadCodeAssistReconcilers = new Set<LoadCodeAssistReconciler>();

/**
 * Register a listener invoked whenever `loadCodeAssist` discovers a server
 * projectId or credit metadata for an access token (used to reconcile account
 * storage without introducing a client -> auth circular import).
 */
export function onLoadCodeAssistReconciled(listener: LoadCodeAssistReconciler): () => void {
  loadCodeAssistReconcilers.add(listener);
  return () => {
    loadCodeAssistReconcilers.delete(listener);
  };
}

function notifyLoadCodeAssistReconciled(token: string, details: LoadCodeAssistDetails): void {
  if (antigravityEnv("PROJECT_ID")?.trim()) return;
  if (!details.projectId && !details.enabledCreditTypes?.length) return;
  for (const listener of loadCodeAssistReconcilers) {
    try {
      listener(token, details);
    } catch {
      // Never fail discovery callers if an external reconciler throws.
    }
  }
}

function cacheLoadCodeAssistEntry(
  token: string,
  entry: Omit<LoadCodeAssistCacheEntry, "expiresAt">,
): void {
  if (!entry.projectId && !entry.enabledCreditTypes?.length) return;
  projectCache.set(token, {
    ...entry,
    expiresAt: Date.now() + PROJECT_CACHE_TTL_MS,
  });

  // Evict oldest entry when the cache exceeds 32 entries (O(1) — Map preserves insertion order).
  if (projectCache.size > 32) {
    const oldestKey = projectCache.keys().next().value;
    if (oldestKey !== undefined) projectCache.delete(oldestKey);
  }
}

/** Record an externally fetched `loadCodeAssist` response in the in-memory LRU cache. */
export function recordLoadCodeAssistResult(token: string, data: unknown): LoadCodeAssistDetails {
  const projectId = extractProjectId(data);
  const enabledCreditTypes = extractEnabledCreditTypes(data);
  const existing = projectCache.get(token);
  const merged: LoadCodeAssistDetails = {
    projectId: projectId ?? existing?.projectId,
    enabledCreditTypes: enabledCreditTypes ?? existing?.enabledCreditTypes,
  };
  cacheLoadCodeAssistEntry(token, merged);
  if (projectId || enabledCreditTypes?.length) {
    notifyLoadCodeAssistReconciled(token, merged);
  }
  return merged;
}

/** Return cached `loadCodeAssist` details for an access token if known and unexpired. */
export function getCachedLoadCodeAssistDetails(token: string): LoadCodeAssistDetails | undefined {
  const cached = projectCache.get(token);
  if (!cached || cached.expiresAt <= Date.now()) return undefined;
  return {
    projectId: cached.projectId,
    enabledCreditTypes: cached.enabledCreditTypes,
  };
}

/** Return cached `enabledCreditTypes` for an access token if known and unexpired. */
export function getCachedEnabledCreditTypes(token: string): string[] | undefined {
  return getCachedLoadCodeAssistDetails(token)?.enabledCreditTypes;
}

async function loadCodeAssistUncached(token: string): Promise<LoadCodeAssistDetails> {
  const body = JSON.stringify({
    metadata: {
      ideType: "ANTIGRAVITY",
    },
  });

  for (const endpoint of endpointCandidates()) {
    try {
      const res = await antigravityFetch(`${endpoint}/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: antigravityHeaders(token),
        body,
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      setLastStatus(res.status);
      setLastEndpoint(endpoint);
      if (!res.ok) continue;
      const data: unknown = await res.json();
      const enabledCreditTypes = extractEnabledCreditTypes(data);
      const project = extractProjectId(data);
      if (project) return { projectId: project, enabledCreditTypes };
      const fallbackProject = await listCloudAICompanionProjects(token);
      return { projectId: fallbackProject, enabledCreditTypes };
    } catch (error) {
      setLastError(safeError(error));
    }
  }
  return { projectId: undefined };
}

/** Discover project id and available credit types with a short in-memory LRU cache. */
export async function loadCodeAssistDetails(token: string): Promise<LoadCodeAssistDetails> {
  const cached = projectCache.get(token);
  if (cached && cached.expiresAt > Date.now()) {
    // Refresh LRU order: delete and re-insert so newest is at the end.
    projectCache.delete(token);
    projectCache.set(token, cached);
    const details: LoadCodeAssistDetails = {
      projectId: cached.projectId,
      enabledCreditTypes: cached.enabledCreditTypes,
    };
    notifyLoadCodeAssistReconciled(token, details);
    return details;
  }

  const details = await loadCodeAssistUncached(token);
  cacheLoadCodeAssistEntry(token, details);
  notifyLoadCodeAssistReconciled(token, details);
  return details;
}

/** Discover project id with a short in-memory LRU cache keyed by access token. */
export async function loadCodeAssist(token: string): Promise<string | undefined> {
  return (await loadCodeAssistDetails(token)).projectId;
}

export function clearProjectCache(): void {
  projectCache.clear();
}

export function resolveProjectId(opts: {
  token: string;
  credentialProjectId?: string;
  email?: string;
  warmedProject?: string | null;
}): string {
  const envOverride = antigravityEnv("PROJECT_ID")?.trim();
  if (envOverride) return envOverride;
  const cached = opts.token ? getCachedLoadCodeAssistDetails(opts.token) : undefined;
  return (
    opts.warmedProject ||
    cached?.projectId ||
    opts.credentialProjectId ||
    defaultProjectId(opts.email || "antigravity-default")
  );
}

/** Build a diagnostic suffix using the active request bag. */
export function formatRequestDiagnostics(extra: {
  projectId: string;
  runtimeModel: string;
}): string {
  return `endpoint=${getCurrentEndpoint() || "unknown"}, project=${extra.projectId}, runtimeModel=${extra.runtimeModel}, matched=${getCurrentMatchedModelDebug() || "none"}, available=${getCurrentAvailableModels() || "unknown"}`;
}

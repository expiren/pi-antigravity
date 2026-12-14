import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { loadAccountStore } from "../auth/accounts.js";
import { AnalyzeFileSchema, executeAnalyzeFile } from "../files/index.js";
import { classifyHealthFailure } from "../health/classification.js";
import { PersistentCredentialSource } from "../runtime/persistent-credential-source.js";
import {
  loadAntigravitySettings,
  resolveImageSettings,
  updateAntigravitySettings,
  type ImageRuntimeSettings,
} from "../settings.js";
import type { CredentialFailure } from "../types/types.js";
import { maskAccountLabel } from "../utils/security.js";
import {
  assertSafeAspectRatio,
  assertSafeBackgroundMode,
  assertSafeImageSize,
  assertSafeThinkingLevel,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_SIZE,
  imageModelCandidates,
  requestAntigravityImage,
  resolveImageSavePath,
  saveGeneratedImages,
  IMAGE_ASPECT_RATIO_OPTIONS,
  IMAGE_BACKGROUND_MODES,
  IMAGE_SIZE_OPTIONS,
  IMAGE_THINKING_LEVELS,
  type GeneratedImage,
  type ImageBackgroundMode,
  type ImageSizeTier,
  type ImageThinkingLevel,
} from "../image/index.js";
import {
  executeUrlContext,
  executeWebSearch,
  UrlContextSchema,
  WebSearchSchema,
} from "../search/index.js";

const NO_CREDENTIALS = "No Antigravity credentials. Run /login antigravity first.";

export type AntigravityToolName = "web_search" | "url_context" | "generate_image" | "analyze_file";

export type AntigravityToolMeta = {
  name: AntigravityToolName;
  label: string;
  summary: string;
};

export type AntigravityToolState = AntigravityToolMeta & {
  enabled: boolean;
};

export const ANTIGRAVITY_TOOLS: readonly AntigravityToolMeta[] = [
  {
    name: "web_search",
    label: "Web Search",
    summary: "Google web search and real-time information retrieval",
  },
  {
    name: "url_context",
    label: "URL Context",
    summary: "Web page, document, and YouTube video content extraction",
  },
  {
    name: "generate_image",
    label: "Generate Image",
    summary: "Gemini image generation (saves to .pi/generated-images/)",
  },
  {
    name: "analyze_file",
    label: "Analyze File",
    summary: "Local PDF, audio, and video multimodal analysis",
  },
];

const KNOWN_TOOL_NAMES = new Set<string>(ANTIGRAVITY_TOOLS.map((t) => t.name));

export type ToolActivationController = Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">;

const registeredToolDefinitions = new Map<AntigravityToolName, { defaultActive?: boolean }>();

function isAntigravityToolName(value: unknown): value is AntigravityToolName {
  return typeof value === "string" && KNOWN_TOOL_NAMES.has(value);
}

export function loadDisabledTools(): Set<AntigravityToolName> {
  const list = loadAntigravitySettings().disabledTools;
  return new Set(Array.isArray(list) ? list.filter(isAntigravityToolName) : []);
}

function saveDisabledTools(disabled: Iterable<AntigravityToolName>): void {
  updateAntigravitySettings({
    disabledTools: [...new Set(disabled)].filter(isAntigravityToolName),
  });
}

export function isAntigravityToolEnabled(name: AntigravityToolName): boolean {
  return !loadDisabledTools().has(name);
}

export function getAntigravityToolStates(): AntigravityToolState[] {
  const disabled = loadDisabledTools();
  return ANTIGRAVITY_TOOLS.map((tool) => ({
    ...tool,
    enabled: !disabled.has(tool.name),
  }));
}

function syncDefinitionDefaultActive(disabled: Set<AntigravityToolName>): void {
  for (const tool of ANTIGRAVITY_TOOLS) {
    const def = registeredToolDefinitions.get(tool.name);
    if (def) {
      def.defaultActive = !disabled.has(tool.name);
    }
  }
}

function applyToolStatesToSession(
  pi: ToolActivationController | undefined,
  disabled: Set<AntigravityToolName>,
  explicitToggle?: { names: AntigravityToolName[]; enabled: boolean },
): void {
  syncDefinitionDefaultActive(disabled);
  if (!pi || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") {
    return;
  }
  try {
    const current = pi.getActiveTools();
    const next = new Set(current);
    for (const name of disabled) {
      next.delete(name);
    }
    if (explicitToggle?.enabled) {
      for (const name of explicitToggle.names) {
        if (!disabled.has(name)) next.add(name);
      }
    }
    const nextList = [...next];
    if (nextList.length !== current.length || nextList.some((name, idx) => name !== current[idx])) {
      pi.setActiveTools(nextList);
    }
  } catch {
    // Host may not have bound the session tool registry yet during early load.
  }
}

export function syncAntigravityToolsWithSession(pi?: ToolActivationController): void {
  const disabled = loadDisabledTools();
  applyToolStatesToSession(pi, disabled);
}

export function setAntigravityToolEnabled(
  name: AntigravityToolName,
  enabled: boolean,
  pi?: ToolActivationController,
): boolean {
  const disabled = loadDisabledTools();
  if (enabled) disabled.delete(name);
  else disabled.add(name);
  saveDisabledTools(disabled);
  applyToolStatesToSession(pi, disabled, { names: [name], enabled });
  return enabled;
}

export function toggleAntigravityTool(
  name: AntigravityToolName,
  pi?: ToolActivationController,
): boolean {
  const nextEnabled = !isAntigravityToolEnabled(name);
  return setAntigravityToolEnabled(name, nextEnabled, pi);
}

export function setAllAntigravityToolsEnabled(
  enabled: boolean,
  pi?: ToolActivationController,
): void {
  const allNames = ANTIGRAVITY_TOOLS.map((t) => t.name);
  const disabled = new Set<AntigravityToolName>(enabled ? [] : allNames);
  saveDisabledTools(disabled);
  applyToolStatesToSession(pi, disabled, { names: allNames, enabled });
}

type PreferredImage = {
  images: GeneratedImage[];
  text: string[];
  model: string;
  modelVersion?: string;
  requestedModel: string;
  imageSize?: ImageSizeTier;
  thinkingLevel?: ImageThinkingLevel;
  background?: ImageBackgroundMode;
};

let imageRetryDelayOverrideMs: number | undefined;

/** Test hook: adjust retry backoff delay for deterministic image retry tests. */
export function _setImageRetryDelayMs(ms: number | undefined): void {
  imageRetryDelayOverrideMs = ms;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) throw new Error("Request was aborted");
    return;
  }
  if (signal?.aborted) throw new Error("Request was aborted");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Request was aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Preference order for the tool only, with account rotation on quota exhaustion or permanent auth errors.
 * Uses PersistentCredentialSource so image generation honors configured image routing and retry/switch caps.
 */
async function generateWithPreference(options: {
  credentialSource: PersistentCredentialSource;
  imageSettings: ImageRuntimeSettings;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  thinkingLevel?: string;
  background?: string;
  images?: Array<{ data: string; mimeType: string }>;
  model?: string;
  allowFallback?: boolean;
  signal?: AbortSignal;
}): Promise<PreferredImage> {
  const candidates = imageModelCandidates(options.model, { allowFallback: options.allowFallback });
  const requestedModel = candidates[0] ?? DEFAULT_IMAGE_MODEL;
  const aspectRatio =
    options.aspectRatio !== undefined ? assertSafeAspectRatio(options.aspectRatio) : undefined;
  const imageSize =
    options.imageSize !== undefined ? assertSafeImageSize(options.imageSize) : DEFAULT_IMAGE_SIZE;
  const thinkingLevel =
    options.thinkingLevel !== undefined
      ? assertSafeThinkingLevel(options.thinkingLevel)
      : undefined;
  const background =
    options.background !== undefined ? assertSafeBackgroundMode(options.background) : undefined;
  const triedTokens = new Set<string>();
  const maxRotations = options.imageSettings.imageMaxAccountSwitches;
  const maxAttemptsPerCandidate = 1 + options.imageSettings.imageRetriesPerAccount;
  const retryDelayMs =
    imageRetryDelayOverrideMs !== undefined
      ? imageRetryDelayOverrideMs
      : options.imageSettings.imageRetryDelayMs;
  const switchOnQuota = options.imageSettings.imageSwitchOnQuota;
  let rotations = 0;
  let lastError = "Antigravity image generation failed.";
  let lastObservation: CredentialFailure | undefined;

  let creds = await options.credentialSource.current();
  triedTokens.add(creds.token);

  while (true) {
    let rotatableObservation: CredentialFailure | undefined;
    let stopCandidates = false;
    for (const id of candidates) {
      if (stopCandidates) break;
      if (options.signal?.aborted) throw new Error("Request was aborted");

      for (let attempt = 0; attempt < maxAttemptsPerCandidate; attempt++) {
        if (attempt > 0 && options.signal?.aborted) throw new Error("Request was aborted");
        const apiKey = JSON.stringify({ token: creds.token, projectId: creds.projectId });
        const attempted = await requestAntigravityImage({
          apiKey,
          model: id,
          prompt: options.prompt,
          aspectRatio,
          imageSize,
          thinkingLevel,
          background,
          images: options.images,
          signal: options.signal,
        });
        if (attempted.ok) {
          await options.credentialSource.succeeded();
          return {
            images: attempted.images,
            text: attempted.text,
            model: attempted.model,
            ...(attempted.modelVersion ? { modelVersion: attempted.modelVersion } : {}),
            requestedModel,
            ...(attempted.imageSize ? { imageSize: attempted.imageSize } : {}),
            ...(thinkingLevel && attempted.model === DEFAULT_IMAGE_MODEL ? { thinkingLevel } : {}),
            ...(background && background !== "AUTO" && attempted.model === DEFAULT_IMAGE_MODEL
              ? { background }
              : {}),
          };
        }
        if (attempted.aborted) throw new Error("Request was aborted");
        lastError = attempted.message;
        const observation: CredentialFailure = {
          runtimeModel: id,
          projectId: creds.projectId ?? "",
          ...(attempted.status !== undefined ? { status: attempted.status } : {}),
          body: attempted.body ?? attempted.message,
          ...(attempted.headers ? { headers: attempted.headers } : {}),
          ...(attempted.timeout ? { timeout: true } : {}),
        };
        lastObservation = observation;

        const classified = classifyHealthFailure({
          ...observation,
          now: Date.now(),
        });
        if (classified.status === "auth_error") {
          rotatableObservation = observation;
          stopCandidates = true;
          break;
        }
        if (classified.status === "hard_quota" && switchOnQuota) {
          rotatableObservation = observation;
          break;
        }
        const isQuotaOr429 =
          attempted.status === 429 ||
          /resource has been exhausted|RESOURCE_EXHAUSTED/i.test(observation.body ?? "");
        if (isQuotaOr429 && switchOnQuota) {
          rotatableObservation = observation;
        }

        // 404 / not-found: model does not exist on this endpoint, skip to next candidate.
        if (attempted.status === 404 || /not.?found|404/i.test(lastError)) break;

        if (attempt < maxAttemptsPerCandidate - 1 && retryDelayMs > 0) {
          await sleepWithAbort(retryDelayMs * (attempt + 1), options.signal);
        }
      }
    }

    const failureObservation = rotatableObservation ?? lastObservation;
    if (!failureObservation || rotations >= maxRotations) break;

    const canRetry = await options.credentialSource.failed(failureObservation);
    if (!canRetry) break;

    const next = await options.credentialSource.rotate(triedTokens);
    if (!next || triedTokens.has(next.token)) break;

    rotations++;
    triedTokens.add(next.token);
    creds = next;
  }

  await options.credentialSource.release();
  throw new Error(`Antigravity image generation failed: ${lastError}`);
}

function registerManagedTool<TParams extends ReturnType<typeof Type.Object>, TDetails = unknown>(
  pi: ExtensionAPI,
  name: AntigravityToolName,
  definition: ToolDefinition<TParams, TDetails>,
): void {
  const managed: ToolDefinition<TParams, TDetails> = {
    ...definition,
    defaultActive: isAntigravityToolEnabled(name),
  };
  registeredToolDefinitions.set(name, managed);
  pi.registerTool(managed);
}

export function registerAntigravityTools(pi: ExtensionAPI): void {
  registerManagedTool(pi, "analyze_file", {
    name: "analyze_file",
    label: "Analyze File",
    description:
      "Analyze a local PDF, audio, or video with Gemini via Antigravity when local reading is difficult. Specify exactly what to extract or produce and the desired format; returns only text, including code or structured data. Sends the file to Google without mounting it.",
    promptSnippet:
      "Analyze local PDFs, audio, and video with Gemini; return task-specific text or code",
    promptGuidelines: [
      "Use analyze_file for local PDFs, audio, or video that are difficult to read locally. Keep instruction scoped to the information or output you need. For public URLs or YouTube, use url_context.",
      "Timestamps, verbatim transcription, speaker labels, and reconstructed layouts may be approximate. This tool does not extract original binary assets.",
    ],
    parameters: AnalyzeFileSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider("antigravity");
      if (!apiKey) throw new Error(NO_CREDENTIALS);
      return executeAnalyzeFile({
        apiKey,
        cwd: ctx.cwd,
        path: params.path,
        instruction: params.instruction,
        signal,
        onUpdate,
      });
    },
  });

  registerManagedTool(pi, "generate_image", {
    name: "generate_image",
    label: "Generate image",
    description:
      "Generate an image via Antigravity using the signed-in Google account. Saves under .pi/generated-images/ unless path is set.",
    promptSnippet: "Generate images via Antigravity OAuth (Gemini image models)",
    promptGuidelines: [
      "Use generate_image when the user asks to create, draw, or generate an image.",
      "generate_image saves the file and accepts aspectRatio. models.generateImages can call the same Antigravity image models when codemode is on, including with reference images, but that path neither saves files nor sets a ratio.",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "Image description." }),
      aspectRatio: Type.Optional(
        StringEnum(IMAGE_ASPECT_RATIO_OPTIONS, {
          description:
            "Output aspect ratio ('auto' default lets the model decide; fixed ratios: 1:1, 9:16, 16:9, 3:4, 4:3, 3:2, 2:3, 5:4, 4:5, 21:9, 4:1, 1:4, 8:1, 1:8).",
        }),
      ),
      imageSize: Type.Optional(
        StringEnum(IMAGE_SIZE_OPTIONS, {
          description:
            "Output resolution tier ('2K' default, 'auto' lets the model decide, '1K', '2K', '4K', or '8K' on Nano Banana 3).",
        }),
      ),
      thinkingLevel: Type.Optional(
        StringEnum(IMAGE_THINKING_LEVELS, {
          description:
            "Optional Nano Banana 3 reasoning depth ('MINIMAL' for fast drafts, 'MEDIUM' default, 'HIGH' for complex scenes/typography/multi-reference edits).",
        }),
      ),
      background: Type.Optional(
        StringEnum(IMAGE_BACKGROUND_MODES, {
          description:
            "Background mode ('AUTO' default, 'TRANSPARENT' for 4-channel RGBA PNGs with alpha transparency, or 'OPAQUE'; accepts auto/transparent/opaque).",
        }),
      ),
      referenceImages: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Local file paths to reference images (PNG, JPEG, WEBP) for image editing or conditioning.",
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: `Image model id. Default: ${DEFAULT_IMAGE_MODEL}.`,
        }),
      ),
      allowFallback: Type.Optional(
        Type.Boolean({
          description:
            "Allow falling back to gemini-3.1-flash-image if the requested model fails (default false). Fallback drops 8K, extreme ratios, thinkingLevel, and transparent background.",
        }),
      ),
      path: Type.Optional(
        Type.String({
          description: "Project-relative file or directory to save the image.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const hostKey = await ctx.modelRegistry.getApiKeyForProvider("antigravity");
      if (!hostKey) throw new Error(NO_CREDENTIALS);
      const imageSettings = resolveImageSettings();
      const effectiveAllowFallback = params.allowFallback ?? imageSettings.imageAllowFallback;
      const runtimeModel =
        imageModelCandidates(params.model, { allowFallback: effectiveAllowFallback })[0] ??
        DEFAULT_IMAGE_MODEL;
      const aspectRatio =
        params.aspectRatio !== undefined ? assertSafeAspectRatio(params.aspectRatio) : undefined;
      const imageSize =
        params.imageSize !== undefined ? assertSafeImageSize(params.imageSize) : DEFAULT_IMAGE_SIZE;
      const thinkingLevel =
        params.thinkingLevel !== undefined
          ? assertSafeThinkingLevel(params.thinkingLevel)
          : undefined;
      const background =
        params.background !== undefined ? assertSafeBackgroundMode(params.background) : undefined;
      const effectiveStickyTarget =
        imageSettings.imageAccountRouting === "shared" ? "global" : "image";
      const credentialSource = new PersistentCredentialSource(runtimeModel, {
        stickyTarget: effectiveStickyTarget,
        maxHops: imageSettings.imageMaxAccountSwitches,
        rolloverOnQuota: imageSettings.imageSwitchOnQuota,
        rolloverOnTransient429: imageSettings.imageSwitchOnQuota,
      });
      if (params.path) resolveImageSavePath(ctx.cwd, params.path);
      const images: Array<{ data: string; mimeType: string }> = [];
      if (params.referenceImages?.length) {
        const fs = await import("node:fs");
        const nodePath = await import("node:path");
        const MIME: Record<string, string> = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
        };
        for (const ref of params.referenceImages) {
          const abs = nodePath.resolve(ctx.cwd, ref);
          const ext = nodePath.extname(abs).toLowerCase();
          const mimeType = MIME[ext];
          if (!mimeType) throw new Error(`Unsupported reference image format: ${ext}`);
          const data = fs.readFileSync(abs).toString("base64");
          images.push({ data, mimeType });
        }
      }
      onUpdate?.({ content: [{ type: "text", text: "Generating image…" }], details: {} });
      const result = await generateWithPreference({
        credentialSource,
        imageSettings,
        prompt: params.prompt,
        aspectRatio,
        imageSize,
        thinkingLevel,
        background,
        images: images.length ? images : undefined,
        model: params.model,
        allowFallback: effectiveAllowFallback,
        signal,
      });
      const savedPaths = await saveGeneratedImages(ctx.cwd, result.images, params.path);
      const usedAccountId = credentialSource.selectedAccountId();
      let imageAccountLabel: string | undefined;
      if (usedAccountId) {
        try {
          const store = loadAccountStore(true);
          if (store.activeAccountId && usedAccountId !== store.activeAccountId) {
            imageAccountLabel = maskAccountLabel(
              usedAccountId,
              store.accounts[usedAccountId]?.email,
            );
          }
        } catch {
          // Never fail image output if the account label lookup is unavailable.
        }
      }
      const servedModel = result.modelVersion || result.model;
      const modelInfo = [
        `model: ${servedModel}`,
        ...(result.model !== result.requestedModel
          ? [`fallback from ${result.requestedModel}`]
          : []),
        ...(imageAccountLabel ? [`account: ${imageAccountLabel}`] : []),
        ...(result.imageSize ? [`imageSize: ${result.imageSize}`] : []),
        ...(result.thinkingLevel ? [`thinkingLevel: ${result.thinkingLevel}`] : []),
        ...(result.background ? [`background: ${result.background}`] : []),
      ].join(", ");
      const notes = result.text.join(" ").trim();
      return {
        content: [
          {
            type: "text" as const,
            text: `Saved image to ${savedPaths.join(", ")} (${modelInfo})${notes ? `. ${notes}` : ""}`,
          },
        ],
        details: {
          model: result.model,
          ...(result.modelVersion ? { modelVersion: result.modelVersion } : {}),
          ...(result.model !== result.requestedModel
            ? { fallbackFrom: result.requestedModel }
            : {}),
          ...(imageAccountLabel ? { account: imageAccountLabel } : {}),
          ...(result.imageSize ? { imageSize: result.imageSize } : {}),
          ...(result.thinkingLevel ? { thinkingLevel: result.thinkingLevel } : {}),
          ...(result.background ? { background: result.background } : {}),
          savedPaths,
        },
      };
    },
  });

  registerManagedTool(pi, "web_search", {
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web using Google Search via Antigravity for current information, news, and answers. Optionally include URLs to analyze alongside search results.",
    promptSnippet: "Search the web via Google Search (Antigravity)",
    promptGuidelines: [
      "Use web_search to find current information, recent events, news, documentation, or answers on the web.",
    ],
    parameters: WebSearchSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider("antigravity");
      if (!apiKey) throw new Error(NO_CREDENTIALS);
      return executeWebSearch({
        apiKey,
        query: params.query,
        urls: params.urls,
        signal,
        onUpdate,
      });
    },
  });

  registerManagedTool(pi, "url_context", {
    name: "url_context",
    label: "URL Context",
    description:
      "Directly analyze, extract, and summarize content from up to 20 public URLs (articles, documentation, web pages, and YouTube videos) via Antigravity.",
    promptSnippet: "Extract and summarize web pages or YouTube videos via Antigravity",
    promptGuidelines: [
      "Use url_context to read, analyze, and extract content from specific URLs or YouTube videos.",
    ],
    parameters: UrlContextSchema,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider("antigravity");
      if (!apiKey) throw new Error(NO_CREDENTIALS);
      return executeUrlContext({
        apiKey,
        urls: params.urls,
        query: params.query,
        signal,
        onUpdate,
      });
    },
  });

  if (typeof pi.on === "function") {
    pi.on("session_start", () => {
      syncAntigravityToolsWithSession(pi);
    });
  }
}

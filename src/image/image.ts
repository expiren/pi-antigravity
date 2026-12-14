import { mkdir, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  AssistantImages,
  ImageApi,
  ImageModel,
  ImagesContext,
  ImagesOptions,
} from "@earendil-works/pi-ai";
import { streamGenerateContent, type StreamGenerateChunk } from "../client/stream-generate.js";
import {
  ANTIGRAVITY_IMAGE_API,
  ANTIGRAVITY_IMAGE_MODELS,
  isAntigravityImageModelId,
} from "../models/image-catalog.js";
import { antigravityRequestEnvelope, sanitizeText } from "../utils/util.js";

export const DEFAULT_IMAGE_MODEL = "gemini-nano-banana-3";
export const DEFAULT_IMAGE_SIZE = "2K";
export const IMAGE_8K_TIMEOUT_MS = 360_000;

export const IMAGE_ASPECT_RATIOS = [
  "1:1",
  "9:16",
  "16:9",
  "3:4",
  "4:3",
  "3:2",
  "2:3",
  "5:4",
  "4:5",
  "21:9",
  "4:1",
  "1:4",
  "8:1",
  "1:8",
] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];
export const IMAGE_ASPECT_RATIO_OPTIONS = ["auto", ...IMAGE_ASPECT_RATIOS] as const;
export type ImageAspectRatioOption = (typeof IMAGE_ASPECT_RATIO_OPTIONS)[number];
const NANO_BANANA_3_ONLY_ASPECT_RATIOS = new Set<ImageAspectRatio>(["4:1", "1:4", "8:1", "1:8"]);

export const IMAGE_SIZE_TIERS = ["1K", "2K", "4K", "8K"] as const;
export type ImageSizeTier = (typeof IMAGE_SIZE_TIERS)[number];
export const IMAGE_SIZE_OPTIONS = ["auto", ...IMAGE_SIZE_TIERS] as const;
export type ImageSizeOption = (typeof IMAGE_SIZE_OPTIONS)[number];

export const IMAGE_THINKING_LEVELS = ["MINIMAL", "MEDIUM", "HIGH"] as const;
export type ImageThinkingLevel = (typeof IMAGE_THINKING_LEVELS)[number];

export const IMAGE_BACKGROUND_MODES = ["AUTO", "TRANSPARENT", "OPAQUE"] as const;
export type ImageBackgroundMode = (typeof IMAGE_BACKGROUND_MODES)[number];
export const IMAGE_BACKGROUND_OPTIONS = ["auto", "transparent", "opaque"] as const;
export type ImageBackgroundOption = (typeof IMAGE_BACKGROUND_OPTIONS)[number];

/**
 * Tool-only preference order, seeded from the image catalog so the two lists
 * cannot drift. The provider operation must not substitute models.
 */
export const IMAGE_MODEL_CANDIDATES: readonly string[] = [
  ...ANTIGRAVITY_IMAGE_MODELS.map((model) => model.id),
];
const IMAGE_SYSTEM_INSTRUCTION =
  "You are an AI image generator. Generate images based on user descriptions. Focus on creating high-quality, visually appealing images that match the user's request.";
const DEFAULT_IMAGE_DIR = join(".pi", "generated-images");
const MAX_PROMPT_CHARS = 8000;

export type GeneratedImage = { data: string; mimeType: string };

export type ImageRequestPart =
  { text: string } | { inlineData: { mimeType: string; data: string } };

export type ImageGenerateRequest = {
  project: string;
  requestId: string;
  request: {
    contents: Array<{ role: "user"; parts: ImageRequestPart[] }>;
    systemInstruction: { role: "user"; parts: Array<{ text: string }> };
    labels: Record<string, string>;
    generationConfig: {
      imageConfig?: {
        aspectRatio?: ImageAspectRatio;
        imageSize?: ImageSizeTier;
        background?: Exclude<ImageBackgroundMode, "AUTO">;
      };
      candidateCount: number;
      thinkingConfig?: {
        thinkingLevel: ImageThinkingLevel;
        includeThoughts: false;
      };
    };
    sessionId: string;
  };
  model: string;
  userAgent: "antigravity";
  requestType: "agent";
};

function imageExtension(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  return "png";
}

export function assertSafeImageModel(modelId: string): string {
  const id = modelId.trim();
  if (!isAntigravityImageModelId(id)) {
    throw new Error(`Unsupported image model: ${id}`);
  }
  return id;
}

export function assertSafeAspectRatio(ratio: string): ImageAspectRatioOption {
  const value = ratio.trim();
  if (/^auto$/i.test(value)) return "auto";
  for (const allowed of IMAGE_ASPECT_RATIOS) {
    if (allowed === value) return allowed;
  }
  throw new Error(
    `Unsupported aspect ratio: ${value}. Use auto or one of ${IMAGE_ASPECT_RATIOS.join(", ")}.`,
  );
}

export function normalizeAspectRatio(ratio?: string): ImageAspectRatio | undefined {
  if (ratio === undefined) return undefined;
  const trimmed = ratio.trim();
  if (!trimmed) return undefined;
  const validated = assertSafeAspectRatio(trimmed);
  return validated === "auto" ? undefined : validated;
}

export function assertSafeImageSize(size: string): ImageSizeOption {
  const trimmed = size.trim();
  if (/^auto$/i.test(trimmed)) return "auto";
  const upper = trimmed.toUpperCase();
  for (const allowed of IMAGE_SIZE_TIERS) {
    if (allowed === upper) return allowed;
  }
  throw new Error(
    `Unsupported image size: ${trimmed}. Use auto or one of ${IMAGE_SIZE_TIERS.join(", ")}.`,
  );
}

export function normalizeImageSize(size?: string): ImageSizeTier | undefined {
  if (size === undefined) return undefined;
  const trimmed = size.trim();
  if (!trimmed) return undefined;
  const validated = assertSafeImageSize(trimmed);
  return validated === "auto" ? undefined : validated;
}

function assertSafeEnum<T extends string>(value: string, allowed: readonly T[], label: string): T {
  const trimmed = value.trim();
  const upper = trimmed.toUpperCase();
  for (const candidate of allowed) {
    if (candidate === upper) return candidate;
  }
  throw new Error(`Unsupported ${label}: ${trimmed}. Use one of ${allowed.join(", ")}.`);
}

export function assertSafeThinkingLevel(level: string): ImageThinkingLevel {
  return assertSafeEnum(level, IMAGE_THINKING_LEVELS, "thinking level");
}

export function assertSafeBackgroundMode(mode: string): ImageBackgroundMode {
  return assertSafeEnum(mode, IMAGE_BACKGROUND_MODES, "background mode");
}

export function resolveImageSavePath(
  cwd: string,
  requested?: string,
  mimeType = "image/png",
  index?: number,
): string {
  const ext = imageExtension(mimeType);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = index === undefined ? "" : `-${index + 1}`;
  const defaultName = `image-${stamp}${suffix}.${ext}`;
  const root = resolve(cwd);
  const target = requested?.trim()
    ? resolve(root, requested.trim())
    : resolve(root, DEFAULT_IMAGE_DIR, defaultName);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Image save path must be inside the working directory.");
  }
  if (!extname(target)) return join(target, defaultName);
  if (index === undefined) return target;
  const currentExt = extname(target);
  return `${target.slice(0, -currentExt.length)}${suffix}${currentExt}`;
}

export function imageModelCandidates(
  preferred?: string,
  options?: { allowFallback?: boolean },
): string[] {
  const id = assertSafeImageModel(preferred?.trim() || DEFAULT_IMAGE_MODEL);
  if (!options?.allowFallback) return [id];
  return [id, ...IMAGE_MODEL_CANDIDATES.filter((candidate) => candidate !== id)];
}

export function inlineImageData(
  data: string,
  mimeType = "image/png",
): { mimeType: string; data: string } {
  const match = data.match(/^data:([^;]+);base64,(.+)$/s);
  if (!match) return { mimeType, data: data.trim() };
  return { mimeType: match[1] || mimeType, data: match[2].trim() };
}

function imageRequestBody(
  prompt: string,
  aspectRatio: string | undefined,
  images: Array<{ data: string; mimeType: string }>,
  imageSize?: string,
  thinkingLevel?: string,
  model?: string,
  background?: string,
): Omit<ImageGenerateRequest["request"], "labels" | "sessionId"> {
  const normalizedAspectRatio = normalizeAspectRatio(aspectRatio);
  const normalizedImageSize = normalizeImageSize(imageSize);
  const normalizedThinkingLevel =
    thinkingLevel !== undefined ? assertSafeThinkingLevel(thinkingLevel) : undefined;
  const normalizedBackground =
    background !== undefined ? assertSafeBackgroundMode(background) : undefined;
  const isNanoBanana3 = model === DEFAULT_IMAGE_MODEL;
  // Live v1internal probes show gemini-nano-banana-3 supports 8K, extreme 4:1/1:4/8:1/1:8
  // ratios, thinkingConfig, and imageConfig.background, while fallback models (such as
  // gemini-3.1-flash-image) reject or fail on them.
  const effectiveAspectRatio =
    normalizedAspectRatio &&
    (isNanoBanana3 || !NANO_BANANA_3_ONLY_ASPECT_RATIOS.has(normalizedAspectRatio))
      ? normalizedAspectRatio
      : undefined;
  const effectiveImageSize: ImageSizeTier | undefined =
    normalizedImageSize === "8K" && !isNanoBanana3 ? "4K" : normalizedImageSize;
  const effectiveBackground =
    normalizedBackground !== undefined && normalizedBackground !== "AUTO" && isNanoBanana3
      ? normalizedBackground
      : undefined;
  const applyThinkingConfig = normalizedThinkingLevel !== undefined && isNanoBanana3;
  const imageConfig: NonNullable<
    ImageGenerateRequest["request"]["generationConfig"]["imageConfig"]
  > = {
    ...(effectiveAspectRatio ? { aspectRatio: effectiveAspectRatio } : {}),
    ...(effectiveImageSize ? { imageSize: effectiveImageSize } : {}),
    ...(effectiveBackground ? { background: effectiveBackground } : {}),
  };
  const hasImageConfig = Object.keys(imageConfig).length > 0;
  const parts: ImageRequestPart[] = [];
  for (const image of images) {
    parts.push({ inlineData: inlineImageData(image.data, image.mimeType) });
  }
  parts.push({ text: sanitizeText(prompt) });
  return {
    contents: [{ role: "user", parts }],
    systemInstruction: {
      role: "user",
      parts: [{ text: IMAGE_SYSTEM_INSTRUCTION }],
    },
    generationConfig: {
      ...(hasImageConfig ? { imageConfig } : {}),
      candidateCount: 1,
      ...(applyThinkingConfig
        ? {
            thinkingConfig: {
              thinkingLevel: normalizedThinkingLevel,
              includeThoughts: false,
            },
          }
        : {}),
    },
  };
}

export function buildImageGenerateRequest(
  prompt: string,
  model: string,
  projectId: string,
  aspectRatio?: string,
  images: Array<{ data: string; mimeType: string }> = [],
  imageSize?: string,
  thinkingLevel?: string,
  background?: string,
): ImageGenerateRequest {
  const envelope = antigravityRequestEnvelope(model, false);
  const body = imageRequestBody(
    prompt,
    aspectRatio,
    images,
    imageSize,
    thinkingLevel,
    model,
    background,
  );
  return {
    project: projectId,
    requestId: envelope.requestId,
    request: {
      contents: body.contents,
      systemInstruction: body.systemInstruction,
      labels: envelope.labels,
      generationConfig: body.generationConfig,
      sessionId: envelope.sessionId,
    },
    model,
    userAgent: "antigravity",
    requestType: "agent",
  };
}

type ImageResponsePart = {
  thought?: boolean;
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
};

function collectImagesFromParts(
  parts: ImageResponsePart[] | undefined,
  images: GeneratedImage[],
  text: string[],
): void {
  for (const part of parts || []) {
    // Thought parts may include intermediate drafts; only surface final outputs.
    if (part.thought === true) continue;
    if (part.text) text.push(part.text);
    if (part.inlineData?.data) {
      images.push({
        data: part.inlineData.data,
        mimeType: part.inlineData.mimeType || "image/png",
      });
    }
  }
}

async function writeImage(filePath: string, image: GeneratedImage): Promise<string> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.from(image.data, "base64"));
  return filePath;
}

export async function saveGeneratedImages(
  cwd: string,
  images: GeneratedImage[],
  requestedPath?: string,
): Promise<string[]> {
  const saved: string[] = [];
  const many = images.length > 1;
  for (const [index, image] of images.entries()) {
    saved.push(
      await writeImage(
        resolveImageSavePath(cwd, requestedPath, image.mimeType, many ? index : undefined),
        image,
      ),
    );
  }
  return saved;
}

export type ImageRequestResult =
  | {
      ok: true;
      images: GeneratedImage[];
      text: string[];
      model: string;
      modelVersion?: string;
      imageSize?: ImageSizeTier;
    }
  | {
      ok: false;
      aborted: boolean;
      message: string;
      status?: number;
      body?: string;
      headers?: Headers;
      timeout?: boolean;
    };

function chunkModelVersion(chunk: StreamGenerateChunk): string | undefined {
  const nested = chunk.response;
  const nestedVersion =
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? (nested as { modelVersion?: unknown }).modelVersion
      : undefined;
  const raw =
    typeof nestedVersion === "string"
      ? nestedVersion
      : typeof chunk.modelVersion === "string"
        ? chunk.modelVersion
        : undefined;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function imagesFromChunks(chunks: StreamGenerateChunk[]): {
  images: GeneratedImage[];
  text: string[];
  modelVersion?: string;
} {
  const images: GeneratedImage[] = [];
  const text: string[] = [];
  let modelVersion: string | undefined;
  for (const chunk of chunks) {
    const version = chunkModelVersion(chunk);
    if (version) modelVersion = version;
    for (const candidate of chunk.candidates ?? []) {
      const content = candidate.content;
      if (!content || typeof content !== "object") continue;
      const parts = (content as { parts?: unknown }).parts;
      if (!Array.isArray(parts)) continue;
      collectImagesFromParts(parts as ImageResponsePart[], images, text);
    }
  }
  return { images, text, ...(modelVersion ? { modelVersion } : {}) };
}

function aspectRatioFromMetadata(
  metadata: Record<string, unknown> | undefined,
  explicit?: string,
): { ok: true; ratio: ImageAspectRatio | undefined } | { ok: false; message: string } {
  const raw = explicit ?? metadata?.aspectRatio;
  if (raw === undefined) return { ok: true, ratio: undefined };
  if (typeof raw !== "string") return { ok: false, message: "aspectRatio must be a string." };
  try {
    return { ok: true, ratio: normalizeAspectRatio(raw) };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Unsupported aspect ratio.",
    };
  }
}

function validateOptionalEnum<T extends string>(
  raw: unknown,
  name: string,
  assertFn: (value: string) => T,
): { ok: true; value: T | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, message: `${name} must be a string.` };
  try {
    return { ok: true, value: assertFn(raw) };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : `Unsupported ${name}.`,
    };
  }
}

/**
 * One named model. Does not throw and does not try another model.
 * Callers that want a preference order, including `generate_image`, own that loop.
 */
export async function requestAntigravityImage(options: {
  apiKey: string;
  model: string;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  thinkingLevel?: string;
  background?: string;
  images?: Array<{ data: string; mimeType: string }>;
  signal?: AbortSignal;
}): Promise<ImageRequestResult> {
  const prompt = options.prompt.trim();
  if (!prompt) return { ok: false, aborted: false, message: "Image prompt is required." };
  if (prompt.length > MAX_PROMPT_CHARS) {
    return {
      ok: false,
      aborted: false,
      message: `Image prompt is too long (max ${MAX_PROMPT_CHARS} characters).`,
    };
  }
  let model: string;
  try {
    model = assertSafeImageModel(options.model);
  } catch (error) {
    return {
      ok: false,
      aborted: false,
      message: error instanceof Error ? error.message : "Unsupported image model.",
    };
  }
  const ratio = aspectRatioFromMetadata(undefined, options.aspectRatio);
  if (!ratio.ok) return { ok: false, aborted: false, message: ratio.message };

  let normalizedSize: ImageSizeTier | undefined;
  if (options.imageSize !== undefined) {
    if (typeof options.imageSize !== "string") {
      return { ok: false, aborted: false, message: "imageSize must be a string." };
    }
    try {
      normalizedSize = normalizeImageSize(
        options.imageSize === "" ? "invalid-empty" : options.imageSize,
      );
    } catch (error) {
      return {
        ok: false,
        aborted: false,
        message: error instanceof Error ? error.message : "Unsupported image size.",
      };
    }
  }

  const thinking = validateOptionalEnum(
    options.thinkingLevel,
    "thinkingLevel",
    assertSafeThinkingLevel,
  );
  if (!thinking.ok) return { ok: false, aborted: false, message: thinking.message };

  const background = validateOptionalEnum(
    options.background,
    "background",
    assertSafeBackgroundMode,
  );
  if (!background.ok) return { ok: false, aborted: false, message: background.message };

  const requestBody = imageRequestBody(
    prompt,
    ratio.ratio,
    options.images ?? [],
    normalizedSize,
    thinking.value,
    model,
    background.value,
  );
  const appliedImageSize = requestBody.generationConfig.imageConfig?.imageSize;
  const streamed = await streamGenerateContent({
    apiKey: options.apiKey,
    model,
    request: requestBody,
    ...(appliedImageSize === "8K"
      ? {
          transportOptions: {
            timeoutMs: IMAGE_8K_TIMEOUT_MS,
            idleTimeoutMs: IMAGE_8K_TIMEOUT_MS,
          },
        }
      : {}),
    signal: options.signal,
  });
  if (!streamed.ok) {
    return {
      ok: false,
      aborted: streamed.aborted,
      message: streamed.message,
      ...(streamed.status !== undefined ? { status: streamed.status } : {}),
      ...(streamed.body !== undefined ? { body: streamed.body } : {}),
      ...(streamed.headers ? { headers: streamed.headers } : {}),
      ...(streamed.timeout ? { timeout: true } : {}),
    };
  }
  const parsed = imagesFromChunks(streamed.chunks);
  if (!parsed.images.length) {
    return {
      ok: false,
      aborted: false,
      message: parsed.text.join(" ").trim() || "No image data returned.",
    };
  }
  return {
    ok: true,
    images: parsed.images,
    text: parsed.text,
    model: streamed.model,
    ...(parsed.modelVersion ? { modelVersion: parsed.modelVersion } : {}),
    ...(appliedImageSize ? { imageSize: appliedImageSize } : {}),
  };
}

function imageResult(
  model: ImageModel<ImageApi>,
  partial: Pick<AssistantImages, "output" | "stopReason" | "errorMessage">,
): AssistantImages {
  return {
    api: model.api || ANTIGRAVITY_IMAGE_API,
    provider: model.provider || "antigravity",
    model: model.id,
    output: partial.output,
    stopReason: partial.stopReason,
    errorMessage: partial.errorMessage,
    timestamp: Date.now(),
  };
}

function inputBlocks(context: ImagesContext): {
  prompt: string;
  images: Array<{ data: string; mimeType: string }>;
} {
  const texts: string[] = [];
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const block of context.input) {
    if (block.type === "text" && block.text.trim()) texts.push(block.text);
    if (block.type === "image" && block.data.trim()) {
      images.push({ data: block.data, mimeType: block.mimeType || "image/png" });
    }
  }
  return { prompt: texts.join("\n").trim(), images };
}

/** Pi image operation. Never throws. Uses the model the caller named. */
export async function generateAntigravityImages(
  model: ImageModel<ImageApi>,
  context: ImagesContext,
  options?: ImagesOptions,
): Promise<AssistantImages> {
  try {
    if (options?.signal?.aborted) {
      return imageResult(model, {
        output: [],
        stopReason: "aborted",
        errorMessage: "Request was aborted",
      });
    }
    const ratio = aspectRatioFromMetadata(options?.metadata);
    if (!ratio.ok) {
      return imageResult(model, { output: [], stopReason: "error", errorMessage: ratio.message });
    }
    const input = inputBlocks(context);
    const requested = await requestAntigravityImage({
      apiKey: options?.apiKey ?? "",
      model: model.id,
      prompt: input.prompt,
      aspectRatio: ratio.ratio,
      images: input.images,
      signal: options?.signal,
    });
    if (!requested.ok) {
      return imageResult(model, {
        output: [],
        stopReason: requested.aborted ? "aborted" : "error",
        errorMessage: requested.message,
      });
    }
    return imageResult(model, {
      output: [
        ...requested.text.map((text) => ({ type: "text" as const, text })),
        ...requested.images.map((image) => ({
          type: "image" as const,
          data: image.data,
          mimeType: image.mimeType,
        })),
      ],
      stopReason: "stop",
    });
  } catch (error) {
    return imageResult(model, {
      output: [],
      stopReason: options?.signal?.aborted ? "aborted" : "error",
      errorMessage: error instanceof Error ? error.message : "Image generation failed.",
    });
  }
}

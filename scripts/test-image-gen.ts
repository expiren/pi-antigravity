import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clearAccountSessionCache, loadAccountStore } from "../src/auth/accounts.js";
import { _setAgyTransport } from "../src/client/agy-transport.js";
import { streamGenerateContent } from "../src/client/stream-generate.js";
import { HealthStore } from "../src/health/store.js";
import {
  assertSafeAspectRatio,
  assertSafeBackgroundMode,
  assertSafeImageModel,
  assertSafeImageSize,
  assertSafeThinkingLevel,
  buildImageGenerateRequest,
  DEFAULT_IMAGE_MODEL,
  DEFAULT_IMAGE_SIZE,
  generateAntigravityImages,
  imageModelCandidates,
  IMAGE_8K_TIMEOUT_MS,
  IMAGE_ASPECT_RATIO_OPTIONS,
  IMAGE_ASPECT_RATIOS,
  IMAGE_BACKGROUND_MODES,
  IMAGE_SIZE_OPTIONS,
  IMAGE_SIZE_TIERS,
  IMAGE_THINKING_LEVELS,
  inlineImageData,
  requestAntigravityImage,
  resolveImageSavePath,
  saveGeneratedImages,
} from "../src/image/index.js";
import { ANTIGRAVITY_IMAGE_API } from "../src/models/image-catalog.js";
import { PersistentCredentialSource } from "../src/runtime/persistent-credential-source.js";
import {
  resetRuntimeSettings,
  setGlobalAccountRouting,
  setMaxStickyHops,
  updateImageSettings,
} from "../src/settings.js";
import { _setImageRetryDelayMs, registerAntigravityTools } from "../src/tools/index.js";
import { buildDoctorSnapshot, formatDoctorReport, formatDoctorTab } from "../src/ui/dashboard.js";
function fail(message: string): never {
  throw new Error(message);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(`FAILED: ${message}`);
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n`;
}

function responseFromChunks(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[i]!));
      i += 1;
    },
  });
  return new Response(body);
}

function imageSse(data: string, mimeType = "image/png"): string {
  return sse({
    response: {
      candidates: [{ content: { parts: [{ inlineData: { mimeType, data } }] } }],
    },
  });
}

async function main() {
  assert(assertSafeImageModel("gemini-3.1-flash-image") === "gemini-3.1-flash-image", "allow gemini image model");
  assert(assertSafeImageModel("imagen-3.0-generate-002") === "imagen-3.0-generate-002", "allow imagen");
  try {
    assertSafeImageModel("claude-opus-4-6");
    fail("expected unsafe model to throw");
  } catch (error) {
    assert(error instanceof Error && /Unsupported image model/.test(error.message), "reject chat model");
  }
  try {
    assertSafeImageModel("https://evil.example/x");
    fail("expected url model to throw");
  } catch {
    // expected
  }

  assert(IMAGE_ASPECT_RATIOS.length === 14, `expected 14 fixed aspect ratios, got ${IMAGE_ASPECT_RATIOS.length}`);
  assert(
    IMAGE_ASPECT_RATIO_OPTIONS[0] === "auto" && IMAGE_ASPECT_RATIO_OPTIONS.length === 15,
    "IMAGE_ASPECT_RATIO_OPTIONS includes auto plus all 14 ratios",
  );
  for (const ratio of [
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
  ]) {
    assert(assertSafeAspectRatio(ratio) === ratio, `allow ${ratio}`);
  }
  assert(assertSafeAspectRatio("auto") === "auto", "allow lowercase auto aspectRatio");
  assert(assertSafeAspectRatio("  AUTO ") === "auto", "normalize AUTO aspectRatio");
  try {
    assertSafeAspectRatio("99:1");
    fail("expected bad ratio to throw");
  } catch (error) {
    assert(error instanceof Error && /Unsupported aspect ratio/.test(error.message), "reject ratio");
  }

  const req = buildImageGenerateRequest("a lighthouse", "gemini-3-pro-image", "proj-1", "16:9");
  assert(req.model === "gemini-3-pro-image", "request model");
  assert(req.project === "proj-1", "request project");
  assert(req.request.generationConfig.imageConfig?.aspectRatio === "16:9", "aspect ratio");
  assert(req.request.contents[0]?.parts[0]?.text === "a lighthouse", "prompt text is sole part when no images");
  assert(/^agent\//.test(req.requestId), "agent request id");

  const reqAutoAll = buildImageGenerateRequest(
    "freeform scene",
    "gemini-nano-banana-3",
    "proj-1",
    "auto",
    [],
    "auto",
    undefined,
    "auto",
  );
  assert(
    !("imageConfig" in reqAutoAll.request.generationConfig),
    "generationConfig omits imageConfig when aspectRatio, imageSize, and background are auto/omitted",
  );

  const reqNanoWide = buildImageGenerateRequest("banner", "gemini-nano-banana-3", "proj-1", "8:1");
  assert(reqNanoWide.request.generationConfig.imageConfig?.aspectRatio === "8:1", "nano banana 3 keeps 8:1");

  const withImage = buildImageGenerateRequest("edit this", "gemini-3-pro-image", "proj-1", "1:1", [
    { data: "data:image/jpeg;base64,/9j/4AAQ", mimeType: "image/png" },
  ]);
  const inlinePart = withImage.request.contents[0]?.parts[0];
  assert(
    inlinePart && "inlineData" in inlinePart && inlinePart.inlineData.mimeType === "image/jpeg",
    "inline image input keeps its own mime type",
  );

  assert(
    imageModelCandidates("gemini-3.1-flash-image")[0] === "gemini-3.1-flash-image",
    "preferred model leads the candidate order",
  );
  assert(
    DEFAULT_IMAGE_MODEL === "gemini-nano-banana-3",
    "nano banana 3 is the default image model",
  );
  assert(
    imageModelCandidates().length === 1 && imageModelCandidates()[0] === "gemini-nano-banana-3",
    "default candidate order stays strictly on the requested model unless allowFallback is true",
  );
  assert(
    imageModelCandidates(undefined, { allowFallback: true })[0] === "gemini-nano-banana-3" &&
      imageModelCandidates(undefined, { allowFallback: true })[1] === "gemini-3.1-flash-image",
    "allowFallback candidate order leads with the advertised model and keeps flash image as fallback",
  );
  const decoded = inlineImageData("data:image/jpeg;base64,/9j/4AAQ", "image/png");
  assert(decoded.mimeType === "image/jpeg" && decoded.data === "/9j/4AAQ", "strip data-url prefix");

  const tmp = await mkdtemp(join(tmpdir(), "pi-antigravity-image-"));
  try {
    const saved = resolveImageSavePath(tmp, "out/cat.png");
    assert(saved === join(tmp, "out/cat.png"), `save path ${saved}`);
    const dirSaved = resolveImageSavePath(tmp, "images", "image/jpeg", 0);
    assert(dirSaved.endsWith("-1.jpg"), `dir save ${dirSaved}`);
    assert(dirSaved.startsWith(join(tmp, "images")), "dir stays in cwd");
    try {
      resolveImageSavePath(tmp, "../escape.png");
      fail("expected path traversal to throw");
    } catch (error) {
      assert(
        error instanceof Error && /inside the working directory/.test(error.message),
        "reject traversal",
      );
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const previousBase = process.env.ANTIGRAVITY_BASE_URL;
  const previousAlias = process.env.NOAGY_BASE_URL;
  delete process.env.ANTIGRAVITY_BASE_URL;
  delete process.env.NOAGY_BASE_URL;
  const apiKey = JSON.stringify({ token: "token", projectId: "proj-1" });
  const originalFetch = globalThis.fetch;
  try {
    // The first endpoint 404s, the second answers with an SSE body split mid-line.
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (!url.includes("daily-cloudcode-pa.sandbox")) return new Response("missing", { status: 404 });
      const body =
        sse({ response: { candidates: [{ content: { parts: [{ text: "ok" }] } }] } }) +
        imageSse(png) +
        "data: [DONE]\n";
      return responseFromChunks([body.slice(0, 40), body.slice(40)]);
    };
    const requested = await requestAntigravityImage({
      apiKey,
      model: "gemini-3-pro-image",
      prompt: "a lighthouse",
      aspectRatio: "16:9",
    });
    assert(requested.ok, "image request succeeds after endpoint fallback");
    assert(requested.images.length === 1, "one image");
    assert(requested.images[0]?.mimeType === "image/png", "png mime");
    assert(requested.images[0]?.data === png, "png data");
    assert(requested.text.join("") === "ok", "sse text");
    assert(requested.model === "gemini-3-pro-image", "keeps the named model");

    const saveDir = await mkdtemp(join(tmpdir(), "pi-antigravity-image-save-"));
    try {
      const savedPaths = await saveGeneratedImages(saveDir, requested.images, "out");
      assert(savedPaths.length === 1 && savedPaths[0]?.endsWith(".png"), `saves image ${savedPaths}`);
    } finally {
      await rm(saveDir, { recursive: true, force: true });
    }

    let calls = 0;
    let sawTools = false;
    globalThis.fetch = async (input, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body));
      if (body.request?.tools) sawTools = true;
      if (String(input).includes("daily-cloudcode-pa.sandbox")) {
        return new Response(imageSse(png), { status: 200 });
      }
      return new Response("missing", { status: 404 });
    };
    const streamed = await streamGenerateContent({
      apiKey,
      model: "gemini-3-pro-image",
      request: {
        contents: [{ role: "user", parts: [{ text: "lighthouse" }] }],
        tools: [{ google_search: {} }],
      },
    });
    assert(streamed.ok, "transport succeeds after endpoint fallback");
    assert(calls >= 2, "retries the next endpoint");
    assert(sawTools, "forwards caller tools for search adoption");
    assert(streamed.ok && streamed.model === "gemini-3-pro-image", "transport keeps the named model");

    const aborted = await streamGenerateContent({
      apiKey,
      model: "gemini-3-pro-image",
      request: { contents: [{ role: "user", parts: [{ text: "x" }] }] },
      signal: AbortSignal.abort(),
    });
    assert(!aborted.ok && aborted.aborted, "abort is a result, not a throw");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousBase === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
    else process.env.ANTIGRAVITY_BASE_URL = previousBase;
    if (previousAlias === undefined) delete process.env.NOAGY_BASE_URL;
    else process.env.NOAGY_BASE_URL = previousAlias;
  }

  const imageModel = {
    id: "gemini-3-pro-image",
    name: "Gemini 3 Pro Image",
    api: ANTIGRAVITY_IMAGE_API,
    provider: "antigravity",
    baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    type: "image" as const,
    input: ["text", "image"] as ("text" | "image")[],
    output: ["text", "image"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  try {
    globalThis.fetch = async () => new Response("bad request", { status: 400 });
    const failed = await generateAntigravityImages(
      imageModel,
      { input: [{ type: "text", text: "a lighthouse" }] },
      { apiKey, metadata: { aspectRatio: "16:9" } },
    );
    assert(failed.stopReason === "error", "provider error does not throw");
    assert(failed.model === "gemini-3-pro-image", "failed call keeps the named model");

    globalThis.fetch = async () => new Response(imageSse(png), { status: 200 });
    const generated = await generateAntigravityImages(
      imageModel,
      { input: [{ type: "text", text: "a lighthouse" }] },
      { apiKey, metadata: { aspectRatio: "16:9" } },
    );
    assert(generated.stopReason === "stop", "provider operation returns image output");
    assert(
      generated.output.some((block) => block.type === "image" && block.data === png),
      "provider output carries inline image data",
    );
    assert(generated.api === ANTIGRAVITY_IMAGE_API, "provider output keeps the image api");

    let fetched = false;
    globalThis.fetch = async () => {
      fetched = true;
      return new Response("no", { status: 500 });
    };
    const badRatio = await generateAntigravityImages(
      imageModel,
      { input: [{ type: "text", text: "a lighthouse" }] },
      { apiKey, metadata: { aspectRatio: "99:1" } },
    );
    assert(
      badRatio.stopReason === "error" && /aspect ratio/i.test(badRatio.errorMessage ?? ""),
      "rejects ratio",
    );
    assert(!fetched, "invalid ratio does not hit the network");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // ── imageSize support (auto, 1K, 2K, 4K, 8K) and fallback guards ──
  assert(IMAGE_SIZE_TIERS.join(",") === "1K,2K,4K,8K", "IMAGE_SIZE_TIERS has 1K, 2K, 4K, 8K");
  assert(
    IMAGE_SIZE_OPTIONS.join(",") === "auto,1K,2K,4K,8K",
    "IMAGE_SIZE_OPTIONS has auto plus all four size tiers",
  );
  assert(DEFAULT_IMAGE_SIZE === "2K", "DEFAULT_IMAGE_SIZE is 2K");
  assert(assertSafeImageSize("auto") === "auto", "accepts lowercase auto imageSize");
  assert(assertSafeImageSize(" 8k ") === "8K", "normalizes lowercase 8k to 8K");
  try {
    assertSafeImageSize("16K");
    fail("expected invalid imageSize to throw");
  } catch (error) {
    assert(error instanceof Error && /Unsupported image size/.test(error.message), "reject invalid imageSize");
  }

  const req4k = buildImageGenerateRequest("hi-res photo", "gemini-3-pro-image", "proj-1", "16:9", [], "4K");
  assert(
    req4k.request.generationConfig.imageConfig?.imageSize === "4K",
    "imageSize 4K is set in generationConfig.imageConfig",
  );
  assert(
    req4k.request.generationConfig.imageConfig?.aspectRatio === "16:9",
    "aspectRatio preserved alongside imageSize",
  );

  const req8kNano = buildImageGenerateRequest("8k art", "gemini-nano-banana-3", "proj-1", "auto", [], "8k");
  assert(
    req8kNano.request.generationConfig.imageConfig?.imageSize === "8K" &&
      !("aspectRatio" in (req8kNano.request.generationConfig.imageConfig ?? {})),
    "nano banana 3 sends 8K imageSize and omits auto aspectRatio",
  );

  const req8kFallback = buildImageGenerateRequest(
    "8k fallback",
    "gemini-3.1-flash-image",
    "proj-1",
    "8:1",
    [],
    "8K",
  );
  assert(
    req8kFallback.request.generationConfig.imageConfig?.imageSize === "4K" &&
      req8kFallback.request.generationConfig.imageConfig?.aspectRatio === undefined,
    "gemini-3.1-flash-image clamps 8K -> 4K and omits nano-banana-3-only 8:1 aspect ratio",
  );

  const reqNoSize = buildImageGenerateRequest("a cat", "gemini-3-pro-image", "proj-1", "1:1");
  assert(
    !("imageSize" in (reqNoSize.request.generationConfig.imageConfig ?? {})),
    "imageSize omitted when not provided",
  );

  // ── Reference images: parts ordering ──
  const refImages = [
    { data: "AAAA", mimeType: "image/png" },
    { data: "BBBB", mimeType: "image/jpeg" },
  ];
  const withRefs = buildImageGenerateRequest("edit", "gemini-3-pro-image", "proj-1", "1:1", refImages, "2K");
  const refParts = withRefs.request.contents[0]!.parts;
  assert(refParts.length === 3, "two ref images + one text = 3 parts");
  assert("inlineData" in refParts[0]! && refParts[0]!.inlineData.mimeType === "image/png", "first ref is PNG");
  assert("inlineData" in refParts[1]! && refParts[1]!.inlineData.data === "BBBB", "second ref data");
  assert("text" in refParts[2]! && refParts[2]!.text === "edit", "text prompt is last part");
  assert(withRefs.request.generationConfig.imageConfig?.imageSize === "2K", "imageSize 2K in ref request");

  // ── 8K extended transport timeouts and split-chunk SSE parsing ──
  assert(IMAGE_8K_TIMEOUT_MS >= 300_000, `IMAGE_8K_TIMEOUT_MS >= 300000, got ${IMAGE_8K_TIMEOUT_MS}`);
  const prevTransportBase = process.env.ANTIGRAVITY_BASE_URL;
  process.env.ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
  try {
    const observedTimeouts: Array<{ timeoutMs?: number; idleTimeoutMs?: number }> = [];
    _setAgyTransport(async (_url, _init, transportOpts) => {
      observedTimeouts.push({
        timeoutMs: transportOpts?.timeoutMs,
        idleTimeoutMs: transportOpts?.idleTimeoutMs,
      });
      const sseLine = imageSse(png);
      return responseFromChunks([sseLine.slice(0, 15), sseLine.slice(15, 35), sseLine.slice(35) + "data: [DONE]\n"]);
    });
    const res8k = await requestAntigravityImage({
      apiKey,
      model: "gemini-nano-banana-3",
      prompt: "ultra detail",
      imageSize: "8k",
    });
    assert(res8k.ok && res8k.imageSize === "8K", "8K request succeeds via transport");
    assert(
      observedTimeouts[0]?.timeoutMs !== undefined &&
        observedTimeouts[0].timeoutMs >= 300_000 &&
        observedTimeouts[0]?.idleTimeoutMs !== undefined &&
        observedTimeouts[0].idleTimeoutMs >= 300_000,
      "8K request extends both response-header and idle transport timeouts >= 300s",
    );
  } finally {
    _setAgyTransport(undefined);
    if (prevTransportBase === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
    else process.env.ANTIGRAVITY_BASE_URL = prevTransportBase;
  }

  // ── requestAntigravityImage passes imageSize through ──
  try {
    let capturedBody: string | undefined;
    globalThis.fetch = async (_input, init) => {
      capturedBody = String(init?.body);
      return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
    };
    const sizeResult = await requestAntigravityImage({
      apiKey,
      model: "gemini-3-pro-image",
      prompt: "4k test",
      aspectRatio: "1:1",
      imageSize: "4K",
    });
    assert(sizeResult.ok, "requestAntigravityImage with imageSize succeeds");
    assert(capturedBody && capturedBody.includes('"imageSize":"4K"'), "imageSize appears in fetch body");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // ── Banana model regex recognition ──
  assert(
    assertSafeImageModel("gemini-nano-banana-2.1") === "gemini-nano-banana-2.1",
    "banana model id accepted",
  );
  assert(
    assertSafeImageModel("gemini-nano-banana-2.1-preview") === "gemini-nano-banana-2.1-preview",
    "banana preview model id accepted",
  );

  // ── 404 fast-fail: model-not-found skips retries and advances to next candidate ──
  try {
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
    };
    const notFound = await requestAntigravityImage({
      apiKey,
      model: "gemini-dead-image",
      prompt: "nothing",
      aspectRatio: "1:1",
    });
    assert(!notFound.ok, "404 model returns failure");
    // With fast-fail, each endpoint should be tried only once per model (no retry backoff).
    // 3 endpoints x 1 attempt = 3 fetches, NOT 3 endpoints x 3 retries = 9.
    assert(fetchCount <= 3, `404 fast-fail: expected at most 3 fetches, got ${fetchCount}`);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // ── thinkingLevel validation and model-gated serialization ──
  assert(
    IMAGE_THINKING_LEVELS.join(",") === "MINIMAL,MEDIUM,HIGH",
    "IMAGE_THINKING_LEVELS matches MINIMAL, MEDIUM, HIGH",
  );
  assert(assertSafeThinkingLevel("MINIMAL") === "MINIMAL", "allow MINIMAL thinkingLevel");
  assert(assertSafeThinkingLevel("  high ") === "HIGH", "normalize lowercase/padded thinkingLevel");
  try {
    assertSafeThinkingLevel("LOW");
    fail("expected invalid thinkingLevel to throw");
  } catch (error) {
    assert(
      error instanceof Error && /Unsupported thinking level/.test(error.message),
      "reject invalid thinkingLevel",
    );
  }
  try {
    buildImageGenerateRequest("test", "gemini-nano-banana-3", "proj-1", "1:1", [], undefined, "ULTRA");
    fail("expected invalid thinkingLevel in buildImageGenerateRequest to throw");
  } catch (error) {
    assert(
      error instanceof Error && /Unsupported thinking level/.test(error.message),
      "buildImageGenerateRequest validates thinkingLevel",
    );
  }

  const nanoThinkingReq = buildImageGenerateRequest(
    "editorial poster with crisp typography",
    "gemini-nano-banana-3",
    "proj-1",
    "16:9",
    [],
    "2K",
    "high",
  );
  assert(
    JSON.stringify(nanoThinkingReq.request.generationConfig.thinkingConfig) ===
      JSON.stringify({ thinkingLevel: "HIGH", includeThoughts: false }),
    "nano banana 3 serializes thinkingConfig with includeThoughts=false",
  );
  for (const forbidden of ["temperature", "topP", "topK", "seed", "background", "imageOutputOptions"]) {
    assert(
      !(forbidden in nanoThinkingReq.request.generationConfig),
      `generationConfig omits unsupported/sampling parameter ${forbidden}`,
    );
  }

  const nanoUnsetThinkingReq = buildImageGenerateRequest(
    "editorial poster",
    "gemini-nano-banana-3",
    "proj-1",
    "1:1",
  );
  assert(
    !("thinkingConfig" in nanoUnsetThinkingReq.request.generationConfig),
    "thinkingConfig omitted when thinkingLevel is unset",
  );

  const flashThinkingReq = buildImageGenerateRequest(
    "fallback image",
    "gemini-3.1-flash-image",
    "proj-1",
    "1:1",
    [],
    undefined,
    "HIGH",
  );
  assert(
    !("thinkingConfig" in flashThinkingReq.request.generationConfig),
    "thinkingConfig omitted on gemini-3.1-flash-image even when thinkingLevel is provided",
  );

  // ── requestAntigravityImage: invalid thinkingLevel, modelVersion capture, thought part skip ──
  const draftPng = Buffer.from([0x01, 0x02, 0x03, 0x04]).toString("base64");
  try {
    let invalidFetched = false;
    globalThis.fetch = async () => {
      invalidFetched = true;
      return new Response("unexpected", { status: 500 });
    };
    const invalidLevelResult = await requestAntigravityImage({
      apiKey,
      model: "gemini-nano-banana-3",
      prompt: "cat",
      thinkingLevel: "INVALID",
    });
    assert(!invalidLevelResult.ok && !invalidLevelResult.aborted, "requestAntigravityImage rejects invalid thinkingLevel");
    assert(
      /Unsupported thinking level/.test(invalidLevelResult.message),
      "invalid thinkingLevel error message surfaced",
    );
    assert(!invalidFetched, "invalid thinkingLevel does not hit network");

    const seenBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const thoughtChunk = sse({
        response: {
          modelVersion: "gemini-nano-banana-3-preview-001",
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: "secret internal reasoning" },
                  { thought: true, inlineData: { mimeType: "image/png", data: draftPng } },
                ],
              },
            },
          ],
        },
      });
      const finalChunk = sse({
        response: {
          modelVersion: "gemini-nano-banana-3-preview-001",
          candidates: [
            {
              content: {
                parts: [
                  { text: "final caption" },
                  { inlineData: { mimeType: "image/png", data: png } },
                ],
              },
            },
          ],
        },
      });
      return new Response(thoughtChunk + finalChunk + "data: [DONE]\n", { status: 200 });
    };

    const nanoResult = await requestAntigravityImage({
      apiKey,
      model: "gemini-nano-banana-3",
      prompt: "draw a compass",
      thinkingLevel: "MEDIUM",
    });
    assert(nanoResult.ok, "requestAntigravityImage succeeds on nano banana 3");
    assert(nanoResult.model === "gemini-nano-banana-3", "preserves requested model");
    assert(
      nanoResult.modelVersion === "gemini-nano-banana-3-preview-001",
      "captures SSE response.modelVersion",
    );
    assert(nanoResult.images.length === 1 && nanoResult.images[0]?.data === png, "skips thought inlineData image");
    assert(nanoResult.text.join(" ") === "final caption", "skips thought text parts");
    const firstGenConfig = (seenBodies[0]?.request as { generationConfig?: Record<string, unknown> })
      ?.generationConfig;
    assert(
      JSON.stringify(firstGenConfig?.thinkingConfig) ===
        JSON.stringify({ thinkingLevel: "MEDIUM", includeThoughts: false }),
      "requestAntigravityImage sends thinkingConfig on gemini-nano-banana-3",
    );

    const flashResult = await requestAntigravityImage({
      apiKey,
      model: "gemini-3.1-flash-image",
      prompt: "fallback draw",
      thinkingLevel: "HIGH",
    });
    assert(flashResult.ok, "requestAntigravityImage succeeds on gemini-3.1-flash-image");
    const secondGenConfig = (seenBodies[1]?.request as { generationConfig?: Record<string, unknown> })
      ?.generationConfig;
    assert(
      secondGenConfig !== undefined && !("thinkingConfig" in secondGenConfig),
      "requestAntigravityImage omits thinkingConfig on gemini-3.1-flash-image",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // ── background mode validation, model-gated serialization, and PNG extension handling ──
  assert(
    IMAGE_BACKGROUND_MODES.join(",") === "AUTO,TRANSPARENT,OPAQUE",
    "IMAGE_BACKGROUND_MODES matches AUTO, TRANSPARENT, OPAQUE",
  );
  assert(assertSafeBackgroundMode("auto") === "AUTO", "normalize lowercase AUTO background");
  assert(
    assertSafeBackgroundMode("  transparent ") === "TRANSPARENT",
    "normalize padded/lowercase TRANSPARENT background",
  );
  assert(assertSafeBackgroundMode("OPAQUE") === "OPAQUE", "allow OPAQUE background");
  try {
    assertSafeBackgroundMode("NONE");
    fail("expected invalid background mode to throw");
  } catch (error) {
    assert(
      error instanceof Error && /Unsupported background mode/.test(error.message),
      "reject invalid background mode",
    );
  }
  try {
    buildImageGenerateRequest(
      "transparent badge",
      "gemini-nano-banana-3",
      "proj-1",
      "1:1",
      [],
      undefined,
      undefined,
      "NONE",
    );
    fail("expected invalid background in buildImageGenerateRequest to throw");
  } catch (error) {
    assert(
      error instanceof Error && /Unsupported background mode/.test(error.message),
      "buildImageGenerateRequest validates background mode",
    );
  }

  const nanoTransparentReq = buildImageGenerateRequest(
    "isolated app icon",
    "gemini-nano-banana-3",
    "proj-1",
    "1:1",
    [],
    "2K",
    "HIGH",
    "transparent",
  );
  assert(
    nanoTransparentReq.request.generationConfig.imageConfig?.background === "TRANSPARENT",
    "nano banana 3 serializes normalized imageConfig.background",
  );
  const nanoOpaqueReq = buildImageGenerateRequest(
    "solid backdrop",
    "gemini-nano-banana-3",
    "proj-1",
    "1:1",
    [],
    "2K",
    undefined,
    "opaque",
  );
  assert(
    nanoOpaqueReq.request.generationConfig.imageConfig?.background === "OPAQUE",
    "nano banana 3 normalizes lowercase opaque to OPAQUE",
  );
  const nanoAutoBgReq = buildImageGenerateRequest(
    "auto backdrop",
    "gemini-nano-banana-3",
    "proj-1",
    "1:1",
    [],
    undefined,
    undefined,
    "auto",
  );
  assert(
    !("background" in (nanoAutoBgReq.request.generationConfig.imageConfig ?? {})),
    "nano banana 3 omits imageConfig.background when auto",
  );
  assert(
    !("imageOutputOptions" in nanoTransparentReq.request.generationConfig),
    "generationConfig omits imageOutputOptions",
  );
  assert(
    !("background" in (nanoUnsetThinkingReq.request.generationConfig.imageConfig ?? {})),
    "imageConfig omits background when unset",
  );

  const flashBackgroundReq = buildImageGenerateRequest(
    "fallback sticker",
    "gemini-3.1-flash-image",
    "proj-1",
    "1:1",
    [],
    undefined,
    "HIGH",
    "TRANSPARENT",
  );
  assert(
    !("background" in (flashBackgroundReq.request.generationConfig.imageConfig ?? {})),
    "imageConfig omits background on gemini-3.1-flash-image fallback model",
  );

  try {
    let invalidBgFetched = false;
    globalThis.fetch = async () => {
      invalidBgFetched = true;
      return new Response("unexpected", { status: 500 });
    };
    const invalidBgRes = await requestAntigravityImage({
      apiKey,
      model: "gemini-nano-banana-3",
      prompt: "logo",
      background: "INVALID",
    });
    assert(!invalidBgRes.ok && !invalidBgRes.aborted, "requestAntigravityImage rejects invalid background");
    assert(
      /Unsupported background mode/.test(invalidBgRes.message),
      "invalid background mode error surfaced",
    );
    assert(!invalidBgFetched, "invalid background mode does not hit network");

    const bgBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      bgBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
    };
    await requestAntigravityImage({
      apiKey,
      model: "gemini-nano-banana-3",
      prompt: "transparent emblem",
      background: "  transparent ",
    });
    const nanoImageConfig = (
      bgBodies[0]?.request as { generationConfig?: { imageConfig?: Record<string, unknown> } }
    )?.generationConfig?.imageConfig;
    assert(
      nanoImageConfig?.background === "TRANSPARENT",
      "requestAntigravityImage sends imageConfig.background on gemini-nano-banana-3",
    );

    await requestAntigravityImage({
      apiKey,
      model: "gemini-3.1-flash-image",
      prompt: "fallback emblem",
      background: "TRANSPARENT",
    });
    const flashImageConfig = (
      bgBodies[1]?.request as { generationConfig?: { imageConfig?: Record<string, unknown> } }
    )?.generationConfig?.imageConfig;
    assert(
      flashImageConfig === undefined,
      "requestAntigravityImage omits imageConfig.background (and empty imageConfig) on gemini-3.1-flash-image",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Default path + background-set PNG filename verification
  const pngSaveDir = await mkdtemp(join(tmpdir(), "pi-antigravity-png-save-"));
  try {
    const defaultPngPath = resolveImageSavePath(pngSaveDir, undefined, "image/png");
    assert(defaultPngPath.endsWith(".png"), `default image/png save path uses .png: ${defaultPngPath}`);
    const savedDefault = await saveGeneratedImages(pngSaveDir, [{ data: png, mimeType: "image/png" }]);
    assert(savedDefault.length === 1 && savedDefault[0]!.endsWith(".png"), "default save uses .png extension");
  } finally {
    await rm(pngSaveDir, { recursive: true, force: true });
  }

  // ── generate_image tool registration, thinkingLevel schema, modelVersion & fallback reporting ──
  const toolTempDir = await mkdtemp(join(tmpdir(), "pi-antigravity-image-tool-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  const prevToolBase = process.env.ANTIGRAVITY_BASE_URL;
  const prevToolAlias = process.env.NOAGY_BASE_URL;
  const prevToolProject = process.env.ANTIGRAVITY_PROJECT_ID;
  const prevToolAliasProject = process.env.NOAGY_PROJECT_ID;
  try {
    process.env.PI_CODING_AGENT_DIR = toolTempDir;
    process.env.ANTIGRAVITY_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
    delete process.env.NOAGY_BASE_URL;
    delete process.env.ANTIGRAVITY_PROJECT_ID;
    delete process.env.NOAGY_PROJECT_ID;
    await writeFile(
      join(toolTempDir, "auth.json"),
      JSON.stringify({
        antigravity: {
          type: "oauth",
          access: "tool-test-token",
          refresh: "tool-test-refresh",
          expires: 8_000_000_000_000_000,
          projectId: "proj-1",
          email: "image-tool@example.com",
        },
      }),
      "utf8",
    );

    const registeredTools: Array<Parameters<ExtensionAPI["registerTool"]>[0]> = [];
    registerAntigravityTools({
      registerTool: (tool) => registeredTools.push(tool),
    } as unknown as ExtensionAPI);
    const imageTool = registeredTools.find((tool) => tool.name === "generate_image");
    assert(imageTool, "generate_image tool is registered");
    const schemaProps = (
      imageTool.parameters as unknown as {
        properties?: Record<string, { enum?: readonly string[] }>;
      }
    ).properties;
    assert(
      JSON.stringify(schemaProps?.aspectRatio?.enum) === JSON.stringify(IMAGE_ASPECT_RATIO_OPTIONS),
      "generate_image schema exposes IMAGE_ASPECT_RATIO_OPTIONS enum (auto + 14 ratios)",
    );
    assert(
      JSON.stringify(schemaProps?.imageSize?.enum) === JSON.stringify(IMAGE_SIZE_OPTIONS),
      "generate_image schema exposes IMAGE_SIZE_OPTIONS enum (auto, 1K, 2K, 4K, 8K)",
    );
    assert(
      JSON.stringify(schemaProps?.thinkingLevel?.enum) === JSON.stringify(IMAGE_THINKING_LEVELS),
      "generate_image schema exposes IMAGE_THINKING_LEVELS enum",
    );
    assert(
      JSON.stringify(schemaProps?.background?.enum) === JSON.stringify(IMAGE_BACKGROUND_MODES),
      "generate_image schema exposes IMAGE_BACKGROUND_MODES enum",
    );

    const toolCtx = {
      cwd: toolTempDir,
      modelRegistry: { getApiKeyForProvider: async () => apiKey },
    } as unknown as ExtensionContext;

    // 1. Primary success on gemini-nano-banana-3 with thinkingLevel + modelVersion
    const primaryRequests: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      primaryRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        sse({
          response: {
            modelVersion: "gemini-nano-banana-3-001",
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, inlineData: { mimeType: "image/png", data: draftPng } },
                    { inlineData: { mimeType: "image/png", data: png } },
                  ],
                },
              },
            ],
          },
        }) + "data: [DONE]\n",
        { status: 200 },
      );
    };
    const primaryToolRes = await imageTool.execute(
      "call-primary",
      { prompt: "sharp signage", thinkingLevel: "HIGH", path: "primary.png" },
      undefined,
      undefined,
      toolCtx,
    );
    const primaryText = primaryToolRes.content[0]?.type === "text" ? primaryToolRes.content[0].text : "";
    const primaryDetails = primaryToolRes.details as Record<string, unknown>;
    assert(
      primaryText.includes("gemini-nano-banana-3-001") && primaryText.includes("thinkingLevel: HIGH"),
      `primary output reports modelVersion and thinkingLevel: ${primaryText}`,
    );
    assert(
      !primaryText.includes("fallback from"),
      `primary output does not falsely claim fallback: ${primaryText}`,
    );
    assert(
      primaryDetails.model === "gemini-nano-banana-3" &&
        primaryDetails.modelVersion === "gemini-nano-banana-3-001" &&
        primaryDetails.imageSize === "2K" &&
        primaryDetails.thinkingLevel === "HIGH",
      "primary details record model, modelVersion, default imageSize 2K, and thinkingLevel",
    );
    assert(
      (
        primaryRequests[0]?.request as {
          generationConfig?: { imageConfig?: Record<string, unknown> };
        }
      )?.generationConfig?.imageConfig?.imageSize === "2K" &&
        !(
          "aspectRatio" in
          ((
            primaryRequests[0]?.request as {
              generationConfig?: { imageConfig?: Record<string, unknown> };
            }
          )?.generationConfig?.imageConfig ?? {})
        ),
      "generate_image defaults imageSize to 2K and omits aspectRatio when omitted",
    );
    assert(
      JSON.stringify(
        (primaryRequests[0]?.request as { generationConfig?: { thinkingConfig?: unknown } })
          ?.generationConfig?.thinkingConfig,
      ) === JSON.stringify({ thinkingLevel: "HIGH", includeThoughts: false }),
      "generate_image primary request forwards thinkingConfig",
    );

    // 2. Default allowFallback=false never falls back silently to gemini-3.1-flash-image
    const noFallbackRequests: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      noFallbackRequests.push(parsed);
      return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
    };
    try {
      await imageTool.execute(
        "call-no-fallback",
        { prompt: "No fallback scene", imageSize: "8K", path: "no-fallback.png" },
        undefined,
        undefined,
        toolCtx,
      );
      fail("expected generate_image without allowFallback to fail instead of falling back");
    } catch (error) {
      assert(
        error instanceof Error && /Antigravity image generation failed/.test(error.message),
        `default allowFallback=false surfaces primary failure: ${error instanceof Error ? error.message : String(error)}`,
      );
      assert(
        noFallbackRequests.length === 1 && noFallbackRequests[0]?.model === "gemini-nano-banana-3",
        `expected exactly 1 primary request without fallback, got ${noFallbackRequests.length}`,
      );
    }

    // 2b. Explicit allowFallback=true from gemini-nano-banana-3 to gemini-3.1-flash-image omits thinkingConfig and reports fallback
    const fallbackRequests: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      fallbackRequests.push(parsed);
      if (parsed.model === "gemini-nano-banana-3") {
        return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
      }
      return new Response(
        sse({
          response: {
            modelVersion: "gemini-3.1-flash-image-002",
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: "image/png", data: png } }],
                },
              },
            ],
          },
        }) + "data: [DONE]\n",
        { status: 200 },
      );
    };
    const fallbackToolRes = await imageTool.execute(
      "call-fallback",
      {
        prompt: "Fallback scene",
        thinkingLevel: "HIGH",
        allowFallback: true,
        path: "fallback.png",
      },
      undefined,
      undefined,
      toolCtx,
    );
    const fallbackText =
      fallbackToolRes.content[0]?.type === "text" ? fallbackToolRes.content[0].text : "";
    const fallbackDetails = fallbackToolRes.details as Record<string, unknown>;
    assert(fallbackRequests.length === 2, `expected primary + fallback request, got ${fallbackRequests.length}`);
    assert(
      fallbackRequests[0]?.model === "gemini-nano-banana-3" &&
        JSON.stringify(
          (fallbackRequests[0]?.request as { generationConfig?: { thinkingConfig?: unknown } })
            ?.generationConfig?.thinkingConfig,
        ) === JSON.stringify({ thinkingLevel: "HIGH", includeThoughts: false }),
      "primary attempt sends thinkingConfig",
    );
    assert(
      fallbackRequests[1]?.model === "gemini-3.1-flash-image" &&
        !(
          "thinkingConfig" in
          ((fallbackRequests[1]?.request as { generationConfig?: Record<string, unknown> })
            ?.generationConfig ?? {})
        ),
      "fallback attempt omits thinkingConfig",
    );
    assert(
      fallbackText.includes("gemini-3.1-flash-image-002") &&
        fallbackText.includes("fallback from gemini-nano-banana-3") &&
        !fallbackText.includes("thinkingLevel:"),
      `fallback output reports served modelVersion and fallback origin: ${fallbackText}`,
    );
    assert(
      fallbackDetails.model === "gemini-3.1-flash-image" &&
        fallbackDetails.modelVersion === "gemini-3.1-flash-image-002" &&
        fallbackDetails.fallbackFrom === "gemini-nano-banana-3" &&
        fallbackDetails.thinkingLevel === undefined,
      "fallback details record fallback model, modelVersion, fallbackFrom, and omit thinkingLevel",
    );

    // 3. Invalid thinkingLevel and background on generate_image reject before hitting network
    let toolInvalidFetched = false;
    globalThis.fetch = async () => {
      toolInvalidFetched = true;
      return new Response("unexpected", { status: 500 });
    };
    try {
      await imageTool.execute(
        "call-invalid",
        { prompt: "bad level", thinkingLevel: "INVALID" } as unknown as {
          prompt: string;
        },
        undefined,
        undefined,
        toolCtx,
      );
      fail("expected invalid thinkingLevel to reject in generate_image");
    } catch (error) {
      assert(
        error instanceof Error && /Unsupported thinking level/.test(error.message),
        "generate_image rejects invalid thinkingLevel",
      );
      assert(!toolInvalidFetched, "generate_image invalid thinkingLevel does not hit network");
    }

    try {
      await imageTool.execute(
        "call-invalid-bg",
        { prompt: "bad bg", background: "CLEAR" } as unknown as {
          prompt: string;
        },
        undefined,
        undefined,
        toolCtx,
      );
      fail("expected invalid background to reject in generate_image");
    } catch (error) {
      assert(
        error instanceof Error && /Unsupported background mode/.test(error.message),
        "generate_image rejects invalid background",
      );
      assert(!toolInvalidFetched, "generate_image invalid background does not hit network");
    }

    // 4. TRANSPARENT background saves default .png output and reports background on primary, omits on fallback
    const transparentRequests: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      transparentRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        sse({
          response: {
            modelVersion: "gemini-nano-banana-3-001",
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: "image/png", data: png } }],
                },
              },
            ],
          },
        }) + "data: [DONE]\n",
        { status: 200 },
      );
    };
    const transparentRes = await imageTool.execute(
      "call-transparent",
      { prompt: "transparent sticker", background: "TRANSPARENT" },
      undefined,
      undefined,
      toolCtx,
    );
    const transparentText =
      transparentRes.content[0]?.type === "text" ? transparentRes.content[0].text : "";
    const transparentDetails = transparentRes.details as {
      background?: string;
      savedPaths?: string[];
    };
    assert(
      transparentText.includes("background: TRANSPARENT"),
      `transparent output reports background mode: ${transparentText}`,
    );
    assert(
      transparentDetails.background === "TRANSPARENT",
      "transparent details include background: TRANSPARENT",
    );
    assert(
      transparentDetails.savedPaths?.length === 1 &&
        transparentDetails.savedPaths[0]!.endsWith(".png"),
      `transparent default output path uses .png: ${transparentDetails.savedPaths?.join(",")}`,
    );
    assert(
      (
        transparentRequests[0]?.request as {
          generationConfig?: { imageConfig?: { background?: string }; imageOutputOptions?: unknown };
        }
      )?.generationConfig?.imageConfig?.background === "TRANSPARENT" &&
        !(
          "imageOutputOptions" in
          ((
            transparentRequests[0]?.request as {
              generationConfig?: Record<string, unknown>;
            }
          )?.generationConfig ?? {})
        ),
      "generate_image primary request sends imageConfig.background without imageOutputOptions",
    );

    const bgFallbackRequests: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bgFallbackRequests.push(parsed);
      if (parsed.model === "gemini-nano-banana-3") {
        return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
      }
      return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
    };
    const bgFallbackRes = await imageTool.execute(
      "call-bg-fallback",
      { prompt: "transparent fallback", background: "TRANSPARENT", allowFallback: true },
      undefined,
      undefined,
      toolCtx,
    );
    const bgFallbackText =
      bgFallbackRes.content[0]?.type === "text" ? bgFallbackRes.content[0].text : "";
    const bgFallbackDetails = bgFallbackRes.details as Record<string, unknown>;
    assert(
      !(
        "background" in
        ((
          bgFallbackRequests[1]?.request as {
            generationConfig?: { imageConfig?: Record<string, unknown> };
          }
        )?.generationConfig?.imageConfig ?? {})
      ),
      "generate_image fallback attempt omits imageConfig.background",
    );
    assert(
      bgFallbackText.includes("fallback from gemini-nano-banana-3") &&
        !bgFallbackText.includes("background:") &&
        bgFallbackDetails.background === undefined,
      `fallback output omits applied background: ${bgFallbackText}`,
    );

    // 5. imageSize='auto' + aspectRatio='auto' omit imageConfig, whereas 8K + 8:1 clamp to 4K & omit 8:1 on fallback, and raw PNG bytes are preserved
    const rgbaSample = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef,
    ]);
    const rgbaB64 = rgbaSample.toString("base64");
    const autoRequests: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      autoRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(imageSse(rgbaB64, "image/png") + "data: [DONE]\n", { status: 200 });
    };
    const autoRes = await imageTool.execute(
      "call-auto-all",
      { prompt: "auto controls", aspectRatio: "auto", imageSize: "auto", background: "auto" },
      undefined,
      undefined,
      toolCtx,
    );
    const autoGenConfig = (
      autoRequests[0]?.request as { generationConfig?: Record<string, unknown> }
    )?.generationConfig;
    assert(
      autoGenConfig !== undefined && !("imageConfig" in autoGenConfig),
      "generate_image with all controls 'auto' omits imageConfig cleanly",
    );
    const savedAutoPath = (autoRes.details as { savedPaths?: string[] }).savedPaths?.[0]!;
    const diskBytes = await readFile(savedAutoPath);
    assert(diskBytes.equals(rgbaSample), "raw PNG bytes are preserved without re-encoding");

    const fallback8kRequests: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      fallback8kRequests.push(parsed);
      if (parsed.model === "gemini-nano-banana-3") {
        return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
      }
      return new Response(imageSse(rgbaB64, "image/png") + "data: [DONE]\n", { status: 200 });
    };
    const fallback8kRes = await imageTool.execute(
      "call-8k-fallback",
      {
        prompt: "ultra wide landscape",
        aspectRatio: "8:1",
        imageSize: "8K",
        background: "opaque",
        allowFallback: true,
      },
      undefined,
      undefined,
      toolCtx,
    );
    const primary8kImageConfig = (
      fallback8kRequests[0]?.request as {
        generationConfig?: { imageConfig?: Record<string, unknown> };
      }
    )?.generationConfig?.imageConfig;
    const secondary4kImageConfig = (
      fallback8kRequests[1]?.request as {
        generationConfig?: { imageConfig?: Record<string, unknown> };
      }
    )?.generationConfig?.imageConfig;
    assert(
      primary8kImageConfig?.imageSize === "8K" &&
        primary8kImageConfig?.aspectRatio === "8:1" &&
        primary8kImageConfig?.background === "OPAQUE",
      "primary nano-banana-3 receives 8K, 8:1, and OPAQUE",
    );
    assert(
      secondary4kImageConfig?.imageSize === "4K" &&
        !("aspectRatio" in (secondary4kImageConfig ?? {})) &&
        !("background" in (secondary4kImageConfig ?? {})),
      "fallback gemini-3.1-flash-image clamps 8K->4K and omits 8:1 & background",
    );
    assert(
      (fallback8kRes.details as { imageSize?: string }).imageSize === "4K",
      "generate_image details report clamped fallback imageSize 4K",
    );

    // 6. Invalid aspectRatio and imageSize reject cleanly before network
    let invalidParamFetched = false;
    globalThis.fetch = async () => {
      invalidParamFetched = true;
      return new Response("unexpected", { status: 500 });
    };
    for (const badParams of [
      { prompt: "bad ratio", aspectRatio: "13:7" },
      { prompt: "bad size", imageSize: "16K" },
    ]) {
      try {
        await imageTool.execute(
          "call-invalid-param",
          badParams as unknown as { prompt: string },
          undefined,
          undefined,
          toolCtx,
        );
        fail(`expected invalid params ${JSON.stringify(badParams)} to throw`);
      } catch (error) {
        assert(
          error instanceof Error && /Unsupported (aspect ratio|image size)/.test(error.message),
          `rejects invalid param cleanly: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    assert(!invalidParamFetched, "invalid aspectRatio / imageSize never hits network");

    // 7. Image hard quota rotates only imageActiveAccountId without touching activeAccountId, auth.json, or coding quota;
    // transient ECONNRESET retries on the same image account; active-only stays pinned.
    const imgIsolationDir = await mkdtemp(join(tmpdir(), "pi-antigravity-image-isolation-"));
    try {
      _setImageRetryDelayMs(0);
      clearAccountSessionCache();
      process.env.PI_CODING_AGENT_DIR = imgIsolationDir;
      await writeFile(
        join(imgIsolationDir, "auth.json"),
        JSON.stringify({
          antigravity: {
            type: "oauth",
            access: "tok-a",
            refresh: "ref-a",
            expires: 8_000_000_000_000_000,
            projectId: "proj-a",
            email: "alice@example.com",
          },
        }),
        "utf8",
      );
      await writeFile(
        join(imgIsolationDir, "pi-antigravity.json"),
        JSON.stringify({
          version: 1,
          activeAccountId: "alice@example.com",
          accounts: {
            "alice@example.com": {
              accountId: "alice@example.com",
              email: "alice@example.com",
              access: "tok-a",
              refresh: "ref-a",
              expires: 8_000_000_000_000_000,
              projectId: "proj-a",
              addedAt: 1000,
              lastUsedAt: 1000,
            },
            "bob@example.com": {
              accountId: "bob@example.com",
              email: "bob@example.com",
              access: "tok-b",
              refresh: "ref-b",
              expires: 8_000_000_000_000_000,
              projectId: "proj-b",
              addedAt: 2000,
              lastUsedAt: 2000,
            },
          },
        }),
        "utf8",
      );

      const seenAuthTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        seenAuthTokens.push(tok);
        if (tok === "tok-a") {
          return new Response("Individual quota reached. Resets in 4h.", { status: 429 });
        }
        return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
      };

      const isoCtx = {
        cwd: imgIsolationDir,
        modelRegistry: { getApiKeyForProvider: async () => apiKey },
      } as unknown as ExtensionContext;
      const rotatedRes = await imageTool.execute(
        "call-img-quota-rotate",
        { prompt: "isolated image quota", path: "iso.png" },
        undefined,
        undefined,
        isoCtx,
      );
      const rotatedText =
        rotatedRes.content[0]?.type === "text" ? rotatedRes.content[0].text : "";
      const rotatedDetails = rotatedRes.details as Record<string, unknown>;
      assert(
        seenAuthTokens.join(",") === "tok-a,tok-b",
        `expected single hard-quota rotation tok-a -> tok-b, got ${seenAuthTokens.join(",")}`,
      );
      assert(
        rotatedText.includes("account: b***b@example.com") &&
          rotatedDetails.account === "b***b@example.com",
        `expected masked image account label in output/details: ${rotatedText}`,
      );

      const diskStore = JSON.parse(
        await readFile(join(imgIsolationDir, "pi-antigravity.json"), "utf8"),
      ) as { activeAccountId?: string; imageActiveAccountId?: string };
      assert(
        diskStore.activeAccountId === "alice@example.com" &&
          diskStore.imageActiveAccountId === "bob@example.com",
        "image quota rollover updated imageActiveAccountId without changing activeAccountId",
      );
      const diskAuth = JSON.parse(await readFile(join(imgIsolationDir, "auth.json"), "utf8")) as {
        antigravity?: { email?: string; access?: string };
      };
      assert(
        diskAuth.antigravity?.email === "alice@example.com" &&
          diskAuth.antigravity?.access === "tok-a",
        "image quota rollover left auth.json untouched on main account",
      );

      // Coding model on alice@example.com remains unaffected by image hard_quota.
      const codingSrc = new PersistentCredentialSource(
        "gemini-4-hydrogen-low",
        new HealthStore(join(imgIsolationDir, "antigravity-account-health.json")),
      );
      assert(
        (await codingSrc.current()).token === "tok-a",
        "coding model stays healthy on alice@example.com after image quota exhaustion",
      );

      // 4 Doctor reflects separate masked image account with zero network calls.
      let doctorFetched = false;
      globalThis.fetch = async () => {
        doctorFetched = true;
        return new Response("unexpected", { status: 500 });
      };
      const docSnap = buildDoctorSnapshot();
      assert(
        docSnap.imageAccountLabel === "b***b@example.com" &&
          formatDoctorTab(docSnap).includes("b***b@example.com") &&
          formatDoctorReport(docSnap).includes("imageAccount=b***b@example.com") &&
          !formatDoctorReport(docSnap).includes("bob@example.com") &&
          !doctorFetched,
        "4 Doctor shows masked imageAccount with zero network calls",
      );

      // Transient ECONNRESET retries on the SAME image account (bob) without rotating.
      const transientTokens: string[] = [];
      let transientCount = 0;
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        transientTokens.push(tok);
        transientCount++;
        if (transientCount === 1) {
          throw new Error("read ECONNRESET");
        }
        return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
      };
      await imageTool.execute(
        "call-img-econnreset-retry",
        { prompt: "transient retry", path: "retry.png" },
        undefined,
        undefined,
        isoCtx,
      );
      assert(
        transientTokens.join(",") === "tok-b,tok-b" &&
          loadAccountStore(true).imageActiveAccountId === "bob@example.com",
        `transient ECONNRESET retried on bob without rotating: ${transientTokens.join(",")}`,
      );

      // active-only stays pinned to activeAccountId (alice) and does NOT rotate on hard quota
      // (both pre-existing cooldown and fresh in-flight 429).
      setGlobalAccountRouting("active-only");
      const activeOnlyTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        activeOnlyTokens.push(tok);
        return new Response("Individual quota reached. Resets in 4h.", { status: 429 });
      };
      try {
        await imageTool.execute(
          "call-img-active-only-cooled",
          { prompt: "active-only pinned cooled", path: "active-only-cooled.png" },
          undefined,
          undefined,
          isoCtx,
        );
        fail("expected active-only pre-cooled image hard quota to throw");
      } catch (err) {
        assert(
          err instanceof Error &&
            activeOnlyTokens.length === 0 &&
            /No eligible Antigravity credential/.test(err.message) &&
            loadAccountStore(true).activeAccountId === "alice@example.com",
          `active-only refused rollover on pre-cooled alice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      await rm(join(imgIsolationDir, "antigravity-account-health.json"), { force: true });
      try {
        await imageTool.execute(
          "call-img-active-only",
          { prompt: "active-only pinned", path: "active-only.png" },
          undefined,
          undefined,
          isoCtx,
        );
        fail("expected active-only image hard quota to throw");
      } catch (err) {
        assert(
          err instanceof Error &&
            activeOnlyTokens.join(",") === "tok-a" &&
            loadAccountStore(true).activeAccountId === "alice@example.com",
          `active-only stayed pinned to alice without rotating: ${activeOnlyTokens.join(",")}`,
        );
      }

      // Bare 429 ("Resource has been exhausted") switches imageActiveAccountId cleanly in sticky-separate mode,
      // honoring imageRetriesPerAccount, imageSwitchOnQuota, imageMaxAccountSwitches, imageAccountRouting, and imageAllowFallback.
      const seedFourAccounts = async () => {
        resetRuntimeSettings();
        setGlobalAccountRouting("sticky-failover");
        await rm(join(imgIsolationDir, "antigravity-account-health.json"), { force: true });
        await writeFile(
          join(imgIsolationDir, "pi-antigravity.json"),
          JSON.stringify({
            version: 1,
            activeAccountId: "alice@example.com",
            accountRouting: "sticky-failover",
            accounts: {
              "alice@example.com": {
                accountId: "alice@example.com",
                email: "alice@example.com",
                access: "tok-a",
                refresh: "ref-a",
                expires: Date.now() + 3_600_000,
                projectId: "proj-a",
                addedAt: 1,
                lastUsedAt: 4,
              },
              "bob@example.com": {
                accountId: "bob@example.com",
                email: "bob@example.com",
                access: "tok-b",
                refresh: "ref-b",
                expires: Date.now() + 3_600_000,
                projectId: "proj-b",
                addedAt: 2,
                lastUsedAt: 3,
              },
              "carol@example.com": {
                accountId: "carol@example.com",
                email: "carol@example.com",
                access: "tok-c",
                refresh: "ref-c",
                expires: Date.now() + 3_600_000,
                projectId: "proj-c",
                addedAt: 3,
                lastUsedAt: 2,
              },
              "dave@example.com": {
                accountId: "dave@example.com",
                email: "dave@example.com",
                access: "tok-d",
                refresh: "ref-d",
                expires: Date.now() + 3_600_000,
                projectId: "proj-d",
                addedAt: 4,
                lastUsedAt: 1,
              },
            },
          }),
        );
        await writeFile(
          join(imgIsolationDir, "auth.json"),
          JSON.stringify({
            antigravity: {
              type: "oauth",
              email: "alice@example.com",
              access: "tok-a",
              refresh: "ref-a",
              expires: Date.now() + 3_600_000,
              projectId: "proj-a",
            },
          }),
        );
        clearAccountSessionCache();
      };

      const bare429Body = JSON.stringify({
        error: {
          code: 429,
          message: "Resource has been exhausted (e.g. check quota).",
          status: "RESOURCE_EXHAUSTED",
        },
      });

      // 1) Default (sticky-separate, switchOnQuota=true, retries=1): retries once on alice, then switches imageActiveAccountId -> bob.
      await seedFourAccounts();
      const bareTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        bareTokens.push(tok);
        if (tok === "tok-a") return new Response(bare429Body, { status: 429 });
        return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
      };
      await imageTool.execute(
        "call-bare-429-default",
        { prompt: "bare 429 default", path: "bare-default.png" },
        undefined,
        undefined,
        isoCtx,
      );
      assert(
        bareTokens.join(",") === "tok-a,tok-a,tok-b" &&
          loadAccountStore(true).activeAccountId === "alice@example.com" &&
          loadAccountStore(true).imageActiveAccountId === "bob@example.com",
        `bare 429 retried once on alice then switched imageActiveAccountId to bob: ${bareTokens.join(",")}`,
      );

      // 2) imageRetriesPerAccount = 0: switches immediately on first bare 429 (no same-account retry).
      await seedFourAccounts();
      updateImageSettings({ imageRetriesPerAccount: 0 });
      const zeroRetryTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        zeroRetryTokens.push(tok);
        if (tok === "tok-a") return new Response(bare429Body, { status: 429 });
        return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
      };
      await imageTool.execute(
        "call-bare-429-zero-retry",
        { prompt: "zero retry", path: "zero-retry.png" },
        undefined,
        undefined,
        isoCtx,
      );
      assert(
        zeroRetryTokens.join(",") === "tok-a,tok-b",
        `imageRetriesPerAccount=0 switched immediately: ${zeroRetryTokens.join(",")}`,
      );

      // 3) imageRetriesPerAccount = 2, imageSwitchOnQuota = false: retries twice on alice, NEVER switches to bob.
      await seedFourAccounts();
      updateImageSettings({ imageRetriesPerAccount: 2, imageSwitchOnQuota: false });
      const noSwitchTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        noSwitchTokens.push(tok);
        return new Response(bare429Body, { status: 429 });
      };
      try {
        await imageTool.execute(
          "call-no-switch-quota",
          { prompt: "no switch", path: "no-switch.png" },
          undefined,
          undefined,
          isoCtx,
        );
        fail("expected imageSwitchOnQuota=false to throw on 429");
      } catch {
        assert(
          noSwitchTokens.join(",") === "tok-a,tok-a,tok-a" &&
            loadAccountStore(true).imageActiveAccountId === undefined,
          `imageSwitchOnQuota=false ran 3 attempts on alice without rotating: ${noSwitchTokens.join(",")}`,
        );
      }

      // 4) imageMaxAccountSwitches = 0 performs 0 switches; imageMaxAccountSwitches = 3 exceeds chat maxStickyHops = 2.
      await seedFourAccounts();
      updateImageSettings({ imageRetriesPerAccount: 0, imageMaxAccountSwitches: 0 });
      const zeroSwitchTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        zeroSwitchTokens.push(tok);
        return new Response(bare429Body, { status: 429 });
      };
      try {
        await imageTool.execute(
          "call-zero-switches",
          { prompt: "zero switches", path: "zero-switches.png" },
          undefined,
          undefined,
          isoCtx,
        );
        fail("expected imageMaxAccountSwitches=0 to fail without switching");
      } catch {
        assert(
          zeroSwitchTokens.join(",") === "tok-a",
          `imageMaxAccountSwitches=0 performed zero rotations: ${zeroSwitchTokens.join(",")}`,
        );
      }

      await seedFourAccounts();
      setMaxStickyHops(2);
      updateImageSettings({ imageRetriesPerAccount: 0, imageMaxAccountSwitches: 3 });
      const threeSwitchTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        threeSwitchTokens.push(tok);
        if (tok === "tok-d") {
          return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
        }
        return new Response(bare429Body, { status: 429 });
      };
      await imageTool.execute(
        "call-three-switches",
        { prompt: "three switches", path: "three-switches.png" },
        undefined,
        undefined,
        isoCtx,
      );
      assert(
        threeSwitchTokens.join(",") === "tok-a,tok-b,tok-c,tok-d" &&
          loadAccountStore(true).imageActiveAccountId === "dave@example.com" &&
          loadAccountStore(true).activeAccountId === "alice@example.com",
        `imageMaxAccountSwitches=3 rolled across 4 accounts independently of chat maxStickyHops=2: ${threeSwitchTokens.join(",")}`,
      );

      // 5) imageAccountRouting = "active-only" stays pinned to activeAccountId even when global routing is sticky-failover.
      await seedFourAccounts();
      updateImageSettings({ imageAccountRouting: "active-only", imageRetriesPerAccount: 0 });
      const imgActiveOnlyTokens: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        imgActiveOnlyTokens.push(tok);
        return new Response(bare429Body, { status: 429 });
      };
      try {
        await imageTool.execute(
          "call-img-setting-active-only",
          { prompt: "img setting active-only", path: "img-active-only.png" },
          undefined,
          undefined,
          isoCtx,
        );
        fail("expected imageAccountRouting=active-only to throw");
      } catch {
        assert(
          imgActiveOnlyTokens.join(",") === "tok-a",
          `imageAccountRouting=active-only pinned to alice: ${imgActiveOnlyTokens.join(",")}`,
        );
      }

      // 6) imageAccountRouting = "shared" rotates activeAccountId + auth.json on quota exhaustion.
      await seedFourAccounts();
      updateImageSettings({ imageAccountRouting: "shared", imageRetriesPerAccount: 0 });
      globalThis.fetch = async (_input, init) => {
        const tok = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
        if (tok === "tok-a") return new Response(bare429Body, { status: 429 });
        return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
      };
      await imageTool.execute(
        "call-img-shared",
        { prompt: "shared routing", path: "shared.png" },
        undefined,
        undefined,
        isoCtx,
      );
      assert(
        loadAccountStore(true).activeAccountId === "bob@example.com",
        "imageAccountRouting=shared updated activeAccountId on rollover",
      );

      // 7) imageAllowFallback = true enables fallback without params.allowFallback; default remains false.
      await seedFourAccounts();
      updateImageSettings({ imageAllowFallback: true, imageRetriesPerAccount: 0 });
      const fallbackModels: string[] = [];
      globalThis.fetch = async (_input, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        fallbackModels.push(parsed.model ?? "");
        if (parsed.model === "gemini-nano-banana-3") {
          return new Response("Not found", { status: 404 });
        }
        return new Response(imageSse(png) + "data: [DONE]\n", { status: 200 });
      };
      const fbRes = await imageTool.execute(
        "call-img-setting-fallback",
        { prompt: "settings fallback", path: "settings-fb.png" },
        undefined,
        undefined,
        isoCtx,
      );
      assert(
        fallbackModels.join(",") === "gemini-nano-banana-3,gemini-3.1-flash-image" &&
          (fbRes.details as Record<string, unknown>).model === "gemini-3.1-flash-image",
        `imageAllowFallback=true enabled fallback: ${fallbackModels.join(",")}`,
      );
    } finally {
      await rm(imgIsolationDir, { recursive: true, force: true });
    }
  } finally {
    _setImageRetryDelayMs(undefined);
    clearAccountSessionCache();
    globalThis.fetch = originalFetch;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevToolBase === undefined) delete process.env.ANTIGRAVITY_BASE_URL;
    else process.env.ANTIGRAVITY_BASE_URL = prevToolBase;
    if (prevToolAlias === undefined) delete process.env.NOAGY_BASE_URL;
    else process.env.NOAGY_BASE_URL = prevToolAlias;
    if (prevToolProject === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
    else process.env.ANTIGRAVITY_PROJECT_ID = prevToolProject;
    if (prevToolAliasProject === undefined) delete process.env.NOAGY_PROJECT_ID;
    else process.env.NOAGY_PROJECT_ID = prevToolAliasProject;
    await rm(toolTempDir, { recursive: true, force: true });
  }

  console.log(
    "image gen: model/path guards, request shape, SSE parse, transport, and image operation passed",
  );
}

void main();
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { streamGenerateContent } from "../src/client/stream-generate.js";
import {
  assertSafeAspectRatio,
  assertSafeBackgroundMode,
  assertSafeImageModel,
  assertSafeThinkingLevel,
  buildImageGenerateRequest,
  DEFAULT_IMAGE_MODEL,
  generateAntigravityImages,
  imageModelCandidates,
  IMAGE_BACKGROUND_MODES,
  IMAGE_SIZE_TIERS,
  IMAGE_THINKING_LEVELS,
  inlineImageData,
  requestAntigravityImage,
  resolveImageSavePath,
  saveGeneratedImages,
} from "../src/image/index.js";
import { ANTIGRAVITY_IMAGE_API } from "../src/models/image-catalog.js";
import { registerAntigravityTools } from "../src/tools/index.js";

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

  assert(assertSafeAspectRatio("16:9") === "16:9", "allow 16:9");
  try {
    assertSafeAspectRatio("99:1");
    fail("expected bad ratio to throw");
  } catch (error) {
    assert(error instanceof Error && /Unsupported aspect ratio/.test(error.message), "reject ratio");
  }

  const req = buildImageGenerateRequest("a lighthouse", "gemini-3-pro-image", "proj-1", "16:9");
  assert(req.model === "gemini-3-pro-image", "request model");
  assert(req.project === "proj-1", "request project");
  assert(req.request.generationConfig.imageConfig.aspectRatio === "16:9", "aspect ratio");
  assert(req.request.contents[0]?.parts[0]?.text === "a lighthouse", "prompt text is sole part when no images");
  assert(/^agent\//.test(req.requestId), "agent request id");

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
    imageModelCandidates()[0] === "gemini-nano-banana-3" &&
      imageModelCandidates()[1] === "gemini-3.1-flash-image",
    "default candidate order leads with the advertised model and keeps flash image as fallback",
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

  // ── imageSize support ──
  assert(IMAGE_SIZE_TIERS.includes("4K"), "IMAGE_SIZE_TIERS includes 4K");
  assert(IMAGE_SIZE_TIERS.includes("1K"), "IMAGE_SIZE_TIERS includes 1K");
  assert(IMAGE_SIZE_TIERS.length === 3, "exactly three size tiers");

  const req4k = buildImageGenerateRequest("hi-res photo", "gemini-3-pro-image", "proj-1", "16:9", [], "4K");
  assert(
    req4k.request.generationConfig.imageConfig.imageSize === "4K",
    "imageSize 4K is set in generationConfig.imageConfig",
  );
  assert(
    req4k.request.generationConfig.imageConfig.aspectRatio === "16:9",
    "aspectRatio preserved alongside imageSize",
  );

  const reqNoSize = buildImageGenerateRequest("a cat", "gemini-3-pro-image", "proj-1", "1:1");
  assert(
    !("imageSize" in reqNoSize.request.generationConfig.imageConfig),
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
  assert(withRefs.request.generationConfig.imageConfig.imageSize === "2K", "imageSize 2K in ref request");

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
    nanoTransparentReq.request.generationConfig.imageConfig.background === "TRANSPARENT",
    "nano banana 3 serializes normalized imageConfig.background",
  );
  assert(
    !("imageOutputOptions" in nanoTransparentReq.request.generationConfig),
    "generationConfig omits imageOutputOptions",
  );
  assert(
    !("background" in nanoUnsetThinkingReq.request.generationConfig.imageConfig),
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
    !("background" in flashBackgroundReq.request.generationConfig.imageConfig),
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
      flashImageConfig !== undefined && !("background" in flashImageConfig),
      "requestAntigravityImage omits imageConfig.background on gemini-3.1-flash-image",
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
        primaryDetails.thinkingLevel === "HIGH",
      "primary details record model, modelVersion, and thinkingLevel",
    );
    assert(
      JSON.stringify(
        (primaryRequests[0]?.request as { generationConfig?: { thinkingConfig?: unknown } })
          ?.generationConfig?.thinkingConfig,
      ) === JSON.stringify({ thinkingLevel: "HIGH", includeThoughts: false }),
      "generate_image primary request forwards thinkingConfig",
    );

    // 2. Fallback from gemini-nano-banana-3 to gemini-3.1-flash-image omits thinkingConfig and reports fallback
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
      { prompt: "Fallback scene", thinkingLevel: "HIGH", path: "fallback.png" },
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
      { prompt: "transparent fallback", background: "TRANSPARENT" },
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
  } finally {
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
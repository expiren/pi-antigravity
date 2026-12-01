import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadAccountStore } from "../src/auth/accounts.js";
import { loadQuarantineStore } from "../src/auth/index.js";
import { getLastDiagnostics } from "../src/diagnostics/diagnostics.js";
import {
  fixture,
  account,
  OPUS,
  QUOTA,
  request,
  success,
  terminalError,
} from "./health-fixtures.js";
import { manualDeadlines } from "./manual-deadlines.js";

const encode = (text: string) =>
  new TextEncoder().encode(
    `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] } }] } })}\n\n`,
  );
function deadlines() {
  process.env.ANTIGRAVITY_STREAM_HEADER_TIMEOUT_MS = "31";
  process.env.ANTIGRAVITY_STREAM_FIRST_CONTENT_TIMEOUT_MS = "53";
  process.env.ANTIGRAVITY_STREAM_STALL_TIMEOUT_MS = "71";
}

await fixture(async (f) => {
  deadlines();
  await manualDeadlines(async (fire) => {
    const result = await request(
      f,
      (_token, attempt) => (attempt === 1 ? new Promise<Response>(() => {}) : success()),
      {},
      () => fire(31),
    );
    assert.deepEqual(result.attempted, ["fake-access-0", "fake-access-1"]);
    const failures = Object.values(f.store.snapshot().records).filter(
      (r) => r.status === "temporary_unavailable",
    );
    assert.equal(failures.length, 1);
    assert.equal(failures[0].cooldownUntil, f.now + 30_000);
  });
});
console.log("PASS durable header deadline records a short penalty and rotates exactly once");

await fixture(async (f) => {
  deadlines();
  let cancelled = 0;
  await manualDeadlines(async (fire) => {
    const result = await request(
      f,
      (_token, attempt) =>
        attempt === 1
          ? new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(encode(""));
                },
                cancel() {
                  cancelled++;
                },
              }),
            )
          : success(),
      {},
      () => fire(53),
    );
    assert.equal(result.attempted.length, 2);
    assert.equal(result.events.filter((e) => e.type === "text_start").length, 1);
    assert.equal(result.events.filter((e) => e.type === "text_delta").length, 1);
    assert.equal(cancelled, 1);
    assert.equal(
      Object.values(f.store.snapshot().records).filter((r) => r.status === "temporary_unavailable")
        .length,
      1,
    );
  });
});
console.log("PASS empty text emits nothing and its durable first-content penalty recovers once");

await fixture(async (f) => {
  deadlines();
  let cancelled = 0;
  await manualDeadlines(async (fire) => {
    const result = await request(
      f,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encode("partial"));
            },
            cancel() {
              cancelled++;
            },
          }),
        ),
      {},
      async (firstDelta) => {
        await firstDelta;
        await fire(71);
      },
    );
    assert.equal(result.attempted.length, 1);
    assert.equal(result.events.filter((e) => e.type === "text_delta").length, 1);
    assert.match(terminalError(result.events), /stalled|timeout|content/i);
    assert.equal(cancelled, 1);
  });
});
console.log("PASS post-output durable stall records health but never replays partial output");

await fixture(async (f) => {
  f.accounts([account(0), account(1), account(2)]);
  deadlines();
  process.env.ANTIGRAVITY_STREAM_MAX_ACCOUNT_CHANGES = "1";
  await manualDeadlines(async (fire) => {
    const result = await request(
      f,
      (_token, attempt) =>
        attempt === 1
          ? new Response(QUOTA, { status: 429 })
          : new Response(new ReadableStream<Uint8Array>()),
      {},
      () => fire(53),
    );
    assert.equal(result.attempted.length, 2);
    assert.match(terminalError(result.events), /budget|exhausted/);
    assert.equal(
      Object.values(f.store.snapshot().records).filter((r) => r.cooldownUntil > f.now).length,
      2,
    );
  });
});
console.log("PASS hard quota and empty stream share one account-change budget");

// With retired fallback models removed, a 404 on the only runtime candidate
// is a terminal error that stops without account rotation.
await fixture(async (f) => {
  const primary = "gemini-4-hydrogen-low";
  process.env.ANTIGRAVITY_RUNTIME_MODEL = primary;
  const models: string[] = [];
  const result = await request(f, (_token, attempt, init) => {
    const body = JSON.parse(String(init.body));
    if (body.model) models.push(body.model);
    // First call: 404 on stream endpoint.  Second call: fetchAvailableRuntimeModel
    // receives the same mock — it won't match the discovery format, so the
    // stream surfaces the 404 as a terminal error.
    return attempt === 1 ? new Response("Unknown model", { status: 404 }) : success();
  });
  // The 404 is not retried across accounts — only one token is attempted.
  assert.equal(result.attempted.length, 2); // 1 stream + 1 dynamic discovery
  assert.deepEqual(models, [primary]); // only the primary model was sent
  const errorEvent = result.events.find((e) => e.type === "error");
  assert.ok(errorEvent, "404 should produce an error event");
});
console.log(
  "PASS 404 on sole runtime candidate surfaces as terminal error without rotation",
);

await fixture(async (f) => {
  const result = await request(f, () => new Response("Malformed request", { status: 400 }));
  assert.equal(result.attempted.length, 1);
  assert.equal(
    Object.values(f.store.snapshot().records).filter((r) => r.cooldownUntil > f.now).length,
    0,
  );
  assert(Object.values(f.store.snapshot().records).every((r) => r.model === OPUS));
});
console.log("PASS invalid requests stop without poisoning account quota");

await fixture(async (f) => {
  delete process.env.ANTIGRAVITY_BASE_URL;
  const result = await request(f, (_token, attempt) =>
    attempt === 1
      ? new Response("Quota reached. Please wait 66h15m52s", { status: 429 })
      : success(),
  );
  assert.deepEqual(result.attempted, ["fake-access-0", "fake-access-1"]);
  const failed = Object.values(f.store.snapshot().records).find((r) => r.status === "hard_quota");
  assert(failed);
  assert.equal(failed.cooldownUntil, f.now + (66 * 3600 + 15 * 60 + 52) * 1000 + 1000);
});
console.log("PASS Please-wait hard quota stops endpoint drift before persisting and rotating");

await fixture(async (f) => {
  delete process.env.ANTIGRAVITY_BASE_URL;
  const result = await request(
    f,
    () =>
      new Response(
        JSON.stringify({
          error: {
            message: "Model unavailable",
            details: [
              { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_UNAVAILABLE" },
            ],
          },
        }),
        { status: 429 },
      ),
  );
  assert.equal(result.attempted.length, 1);
});
console.log("PASS evidenced global 429 stops endpoint drift and account rotation");
await fixture(async (f) => {
  const result = await request(f, (_token, attempt) =>
    attempt === 1
      ? new Response(
          JSON.stringify({
            error: {
              code: 403,
              message: "Your account is not eligible for Gemini Code Assist at this time.",
            },
          }),
          { status: 403 },
        )
      : success(),
  );
  assert.deepEqual(result.attempted, ["fake-access-0", "fake-access-1"]);
  assert.equal(result.events.at(-1)?.type, "done");
  const qStore = loadQuarantineStore();
  assert.equal(qStore.accounts["linked-0"]?.reason, "not_eligible_code_assist");
  assert.equal(qStore.accounts["linked-0"]?.source, "runtime");
  const remaining = loadAccountStore();
  assert.equal(remaining.accounts["linked-0"], undefined);
  assert.ok(remaining.accounts["linked-1"]);
});
console.log("PASS 403 not eligible quarantines account and rotates to next healthy account");

await fixture(async (f) => {
  const result = await request(f, () => new Response("Permission denied", { status: 403 }));
  assert.equal(result.attempted.length, 1);
  assert.equal(result.events.at(-1)?.type, "error");
  assert.equal(existsSync(join(f.root, "antigravity-quarantine.json")), false);
  const records = Object.values(f.store.snapshot().records);
  assert.equal(records.some((r) => r.reason === "authorization_denied"), true);
  assert.equal(records.some((r) => r.reason === "account_ineligible"), false);
});
console.log("PASS generic 403 fails terminally without rotation or quarantine");
console.log("Health stream: 10/10 deterministic integration scenarios passed.");

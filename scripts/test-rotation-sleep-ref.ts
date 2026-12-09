import { expect } from "bun:test";

console.log("Running rotation/oauth sleep ref tests...");

async function runChild(code: string): Promise<{ exitCode: number; stdout: string; stderr: string; wallMs: number }> {
  const start = performance.now();
  const proc = Bun.spawn(["bun", "-e", code], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim(), wallMs: performance.now() - start };
}

// 1. _rotationSleep keeps event loop alive inside fire-and-forget async IIFE (no early beforeExit drain)
{
  const res = await runChild(`
    import { _rotationSleep } from "./src/stream/stream.ts";
    let beforeExitCount = 0;
    let resolved = false;
    process.on("beforeExit", () => {
      beforeExitCount++;
      if (!resolved) {
        console.error("DRAINED_EARLY");
        process.exit(2);
      }
    });
    const start = performance.now();
    void (async () => {
      await _rotationSleep(60);
      resolved = true;
      console.log(JSON.stringify({ resolved, beforeExitCount, elapsed: performance.now() - start }));
    })();
  `);
  expect(res.exitCode).toBe(0);
  expect(res.stderr).toBe("");
  const parsed = JSON.parse(res.stdout) as { resolved: boolean; beforeExitCount: number; elapsed: number };
  expect(parsed.resolved).toBe(true);
  expect(parsed.beforeExitCount).toBe(0);
  expect(parsed.elapsed).toBeGreaterThanOrEqual(45);
}

// 2. Aborting in-flight _rotationSleep(30_000, signal) rejects immediately and clears timer cleanly
{
  const res = await runChild(`
    import { _rotationSleep } from "./src/stream/stream.ts";
    const controller = new AbortController();
    const start = performance.now();
    setTimeout(() => controller.abort(), 15);
    void (async () => {
      try {
        await _rotationSleep(30_000, controller.signal);
        console.error("UNEXPECTED_RESOLVE");
        process.exit(3);
      } catch (err) {
        console.log(JSON.stringify({
          rejected: true,
          message: err instanceof Error ? err.message : String(err),
          elapsed: performance.now() - start,
        }));
      }
    })();
  `);
  expect(res.exitCode).toBe(0);
  expect(res.stderr).toBe("");
  expect(res.wallMs).toBeLessThan(2000);
  const parsed = JSON.parse(res.stdout) as { rejected: boolean; message: string; elapsed: number };
  expect(parsed.rejected).toBe(true);
  expect(parsed.message).toMatch(/aborted/i);
  expect(parsed.elapsed).toBeLessThan(2000);
}

// 3. _oauthRetrySleep also keeps event loop alive inside fire-and-forget async IIFE
{
  const res = await runChild(`
    import { _oauthRetrySleep } from "./src/auth/oauth.ts";
    let beforeExitCount = 0;
    let resolved = false;
    process.on("beforeExit", () => {
      beforeExitCount++;
      if (!resolved) {
        console.error("DRAINED_EARLY");
        process.exit(2);
      }
    });
    const start = performance.now();
    void (async () => {
      await _oauthRetrySleep(60);
      resolved = true;
      console.log(JSON.stringify({ resolved, beforeExitCount, elapsed: performance.now() - start }));
    })();
  `);
  expect(res.exitCode).toBe(0);
  expect(res.stderr).toBe("");
  const parsed = JSON.parse(res.stdout) as { resolved: boolean; beforeExitCount: number; elapsed: number };
  expect(parsed.resolved).toBe(true);
  expect(parsed.beforeExitCount).toBe(0);
  expect(parsed.elapsed).toBeGreaterThanOrEqual(45);
}

console.log("rotation/oauth sleep ref tests: ok");

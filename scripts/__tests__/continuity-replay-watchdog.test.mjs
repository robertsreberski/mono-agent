import { afterEach, expect, it, vi } from "vitest";
import { replayWatchdog } from "./fixtures/continuity-replay-watchdog.mjs";

afterEach(() => vi.useRealTimers());

it("allows two progressing replay stages to span a single stall budget", async () => {
  vi.useFakeTimers();
  const watch = replayWatchdog(100);
  const result = await watch.run("checkpoint", async progress => {
    await vi.advanceTimersByTimeAsync(80);
    progress("probe");
    await vi.advanceTimersByTimeAsync(80);
    return 1;
  });
  expect(result).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects a stalled replay but keeps scratch owned until the writer settles", async () => {
  vi.useFakeTimers();
  const watch = replayWatchdog(100), writer = Promise.withResolvers();
  const failure = expect(watch.run("checkpoint", () => writer.promise)).rejects.toThrow("stalled for 100ms at checkpoint");
  await vi.advanceTimersByTimeAsync(100);
  await failure;
  let cleaned = false;
  const cleanup = watch.drain(() => { cleaned = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(cleaned).toBe(false);
  writer.resolve();
  await cleanup;
  expect(cleaned).toBe(true);
});

it("propagates a replay failure and disarms the stall timer", async () => {
  vi.useFakeTimers();
  const watch = replayWatchdog(100);
  await expect(watch.run("probe", () => { throw Error("fixture failed"); })).rejects.toThrow("fixture failed");
  await watch.drain(() => {});
  expect(vi.getTimerCount()).toBe(0);
});

it("surfaces a late writer failure even when the stall already failed the test", async () => {
  vi.useFakeTimers();
  const watch = replayWatchdog(100), writer = Promise.withResolvers();
  const failure = expect(watch.run("checkpoint", () => writer.promise)).rejects.toThrow("stalled");
  await vi.advanceTimersByTimeAsync(100);
  await failure;
  const cleanup = vi.fn();
  writer.reject(Error("write failed"));
  await expect(watch.drain(cleanup)).rejects.toThrow("write failed");
  expect(cleanup).toHaveBeenCalledOnce();
});

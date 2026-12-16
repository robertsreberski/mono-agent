import { afterEach, expect, it, vi } from "vitest";
import { replayWatchdog } from "./fixtures/continuity-replay-watchdog.mjs";

afterEach(() => vi.useRealTimers());
const context = () => ({ task: {}, signal: new AbortController().signal });
function fixture() {
  const watch = replayWatchdog(100), test = context();
  watch.begin(test);
  return { watch, test };
}

it("allows two progressing replay stages to span a single stall budget", async () => {
  vi.useFakeTimers();
  const { watch, test } = fixture();
  const result = await watch.run("checkpoint", async ({ progress }) => {
    await vi.advanceTimersByTimeAsync(80);
    progress("probe");
    await vi.advanceTimersByTimeAsync(80);
    return 1;
  });
  expect(result).toBe(1);
  await watch.finish(test, { cleanup() {} });
  expect(vi.getTimerCount()).toBe(0);
});

it("rejects a stalled replay but keeps scratch owned until the writer settles", async () => {
  vi.useFakeTimers();
  const { watch, test } = fixture(), writer = Promise.withResolvers();
  const failure = expect(watch.run("checkpoint", () => writer.promise)).rejects.toThrow("stalled for 100ms at checkpoint");
  await vi.advanceTimersByTimeAsync(100);
  await failure;
  let cleaned = false;
  const cleanup = watch.finish(test, { cleanup() { cleaned = true; } });
  await vi.advanceTimersByTimeAsync(0);
  expect(cleaned).toBe(false);
  writer.resolve();
  await cleanup;
  expect(cleaned).toBe(true);
});

it("propagates a replay failure and disarms the stall timer", async () => {
  vi.useFakeTimers();
  const { watch, test } = fixture();
  await expect(watch.run("probe", () => { throw Error("fixture failed"); })).rejects.toThrow("fixture failed");
  await watch.finish(test, { cleanup() {} });
  expect(vi.getTimerCount()).toBe(0);
});

it("surfaces a late writer failure even when the stall already failed the test", async () => {
  vi.useFakeTimers();
  const { watch, test } = fixture(), writer = Promise.withResolvers();
  const failure = expect(watch.run("checkpoint", () => writer.promise)).rejects.toThrow("stalled");
  await vi.advanceTimersByTimeAsync(100);
  await failure;
  const cleanup = vi.fn();
  writer.reject(Error("write failed"));
  await expect(watch.finish(test, { cleanup })).rejects.toThrow("write failed");
  expect(cleanup).toHaveBeenCalledOnce();
});

it("retains guards past the drain deadline and refuses a late second stage without disturbing the next owner", async () => {
  vi.useFakeTimers();
  const { watch, test } = fixture(), second = context(), sizing = Promise.withResolvers();
  const guards = { home: "first-home", preload: "first-guard" }, launch = vi.fn(), remove = vi.fn();
  const reset = vi.fn(() => { guards.home = guards.preload = undefined; });
  const stalled = expect(watch.run("sizing", async ({ next }) => {
    await sizing.promise;
    next("SDK");
    launch();
  })).rejects.toThrow("stalled for 100ms at sizing");
  await vi.advanceTimersByTimeAsync(100);
  await stalled;
  const overdue = expect(watch.finish(test, { reset, cleanup: remove })).rejects.toThrow("did not drain");
  await vi.advanceTimersByTimeAsync(30_001);
  await overdue;
  expect(() => watch.begin(second)).toThrow("still owns");
  await watch.finish(second, { reset, cleanup: remove }); // afterEach after refused beforeEach
  expect(guards).toEqual({ home: "first-home", preload: "first-guard" });
  expect(remove).not.toHaveBeenCalled();
  sizing.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(launch).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
  expect(reset).toHaveBeenCalledOnce();
  watch.begin(second);
  guards.home = "second-home"; guards.preload = "second-guard";
  await vi.runAllTimersAsync();
  expect(guards).toEqual({ home: "second-home", preload: "second-guard" });
  await watch.finish(second, { reset, cleanup: remove });
});

it("honors a Vitest timeout between setup and spawn even before the stage clock expires", async () => {
  vi.useFakeTimers();
  const watch = replayWatchdog(100), controller = new AbortController();
  const test = { task: {}, signal: controller.signal }, setup = Promise.withResolvers();
  const launch = vi.fn(), cleanup = vi.fn();
  watch.begin(test);
  const result = watch.run("sizing", async ({ next }) => {
    await setup.promise;
    next("SDK");
    launch();
  });
  controller.abort(Error("outer timeout"));
  const drain = watch.finish(test, { cleanup });
  setup.resolve();
  await expect(result).rejects.toThrow("outer timeout");
  await expect(drain).rejects.toThrow("outer timeout");
  expect(launch).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("restores globals before removing scratch and fences a slow removal", async () => {
  const { watch, test } = fixture(), second = context(), removal = Promise.withResolvers();
  const reset = vi.fn(), started = Promise.withResolvers();
  const cleanup = watch.finish(test, { reset, cleanup() { started.resolve(); return removal.promise; } });
  await started.promise;
  expect(reset).toHaveBeenCalledOnce();
  expect(() => watch.begin(second)).toThrow("still owns");
  removal.reject(Error("cleanup failed"));
  await expect(cleanup).rejects.toThrow("cleanup failed");
  watch.begin(second);
  await watch.finish(second, { cleanup() {} });
  expect(reset).toHaveBeenCalledOnce();
});

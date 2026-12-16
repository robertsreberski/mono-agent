import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WebConsoleTimeTracking } from "../../src/contracts";
import { api, ApiError, parseConsoleTimeReport } from "./api";
import { CONSOLE_TIME_DEVICE_STORAGE_KEY, ensureConsoleTimeDeviceKey, readConsoleTimeDeviceKey } from "./console-time-device";
import {
  changeConsoleTimeTracking, consoleTimeRecorderForTest, drainConsoleTime, flushConsoleTime, refreshConsoleTimeTracking, renameConsoleTimeDevice, resetConsoleTimeTracker,
  retryConsoleTimeDevice,
  useConsoleTimeRecorder, useConsoleTimeTrackingState, useConsoleTimeTrackingStatus,
} from "./console-time-tracker";
import { resetServerClock, serverNow } from "./server-clock";

const T0 = Date.parse("2026-11-02T10:00:00.000Z");
const EPOCH = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const NEXT = "4a1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const on = (epoch = EPOCH): WebConsoleTimeTracking => ({ state: "on", epoch, since: new Date(T0).toISOString(), retentionDays: 90, hasHistory: false, serverTime: new Date(T0).toISOString() });
const off: WebConsoleTimeTracking = { state: "off", retentionDays: 90, hasHistory: false, serverTime: new Date(T0).toISOString() };
const time = { server: T0, mono: 0 };
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

/** The recorder's 5-second tick, driven by hand (fake timers would also stall `waitFor`). */
const ticks: Array<() => void> = [];
function captureTicks() {
  const original = window.setInterval.bind(window);
  vi.spyOn(window, "setInterval").mockImplementation(((handler: () => void, delay?: number, ...rest: unknown[]) => {
    if (delay === 5_000) { ticks.push(handler); return 9_999; }
    return original(handler, delay, ...rest);
  }) as typeof window.setInterval);
}
async function tick() {
  time.server += 5_000; time.mono += 5_000;
  await act(async () => { for (const handler of ticks) handler(); await Promise.resolve(); });
}

beforeEach(() => {
  ticks.length = 0;
  localStorage.clear();
  vi.spyOn(api, "consoleTimeDevice").mockImplementation(async (input) => ({ device: { deviceId: 1, name: input.name ?? "Browser 1" }, tracking: on() }));
  time.server = T0; time.mono = 0;
  resetConsoleTimeTracker({ server: () => time.server, mono: () => time.mono });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

function activeMinute(threadId?: string) {
  const recorder = consoleTimeRecorderForTest();
  recorder.setAttention(true);
  if (threadId) recorder.setScope(threadId);
  recorder.input();
  for (let i = 0; i < 12; i += 1) { time.server += 5_000; time.mono += 5_000; recorder.tick(); }
}

describe("console time tracker", () => {
  it("installs no activity listeners and sends nothing until tracking is on", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(off);
    const record = vi.spyOn(api, "recordConsoleTime");
    const added = vi.spyOn(window, "addEventListener");
    const { unmount } = renderHook(() => useConsoleTimeRecorder("garden", true));
    await waitFor(() => expect(api.consoleTimeTracking).toHaveBeenCalled());
    expect(added.mock.calls.map(([type]) => type)).not.toContain("pointerdown");
    window.dispatchEvent(new KeyboardEvent("keydown"));
    await flushConsoleTime();
    expect(record).not.toHaveBeenCalled();
    unmount();
  });

  it("counts only trusted input, so synthetic or streamed events never extend time", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const { unmount } = renderHook(() => useConsoleTimeRecorder(null, true));
    await waitFor(() => expect(consoleTimeRecorderForTest().epoch).toBe(EPOCH));
    window.dispatchEvent(new MouseEvent("pointerdown")); // isTrusted is false for dispatched events
    window.dispatchEvent(new WheelEvent("wheel"));
    document.dispatchEvent(new Event("scroll"));
    time.server += 30_000; time.mono += 30_000;
    expect(consoleTimeRecorderForTest().take()).toBeNull();
    unmount();
  });

  it("applies state answers in request order, so a slow read cannot undo a newer pause", async () => {
    const slow = deferred<WebConsoleTimeTracking>();
    vi.spyOn(api, "consoleTimeTracking").mockReturnValueOnce(slow.promise);
    vi.spyOn(api, "changeConsoleTimeTracking").mockResolvedValue({ ...on(NEXT), state: "paused" });
    const { result } = renderHook(() => useConsoleTimeTrackingState());
    const read = refreshConsoleTimeTracking(true);
    await act(async () => { await changeConsoleTimeTracking("pause"); });
    await act(async () => { slow.resolve(on()); await read; });
    expect(result.current?.state).toBe("paused");
    expect(consoleTimeRecorderForTest().epoch).toBeNull();
  });

  it("retries a lost answer with identical timestamps and discards the buffer when tracking changed", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    await refreshConsoleTimeTracking(true);
    activeMinute("garden");
    const record = vi.spyOn(api, "recordConsoleTime").mockRejectedValueOnce(new TypeError("network")).mockResolvedValueOnce(on());
    await flushConsoleTime();
    await flushConsoleTime();
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]![0].segments[0]).toEqual(record.mock.calls[0]![0].segments[0]);
    expect(record.mock.calls[0]![0].segments[0]).toEqual({ start: T0, end: T0 + 60_000, threadId: "garden" });

    activeMinute();
    record.mockRejectedValueOnce(new ApiError("changed", 409, "time_tracking_changed"));
    vi.mocked(api.consoleTimeTracking).mockResolvedValue(on(NEXT));
    await flushConsoleTime();
    expect(consoleTimeRecorderForTest().epoch).toBe(NEXT);
    expect(consoleTimeRecorderForTest().pendingCount).toBe(0);
  });

  it("retries a failed final stretch even if the browser receives no further input", async () => {
    captureTicks();
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const record = vi.spyOn(api, "recordConsoleTime").mockRejectedValueOnce(new TypeError("network")).mockResolvedValue(on());
    const { unmount } = renderHook(() => useConsoleTimeRecorder("garden", true));
    await waitFor(() => expect(consoleTimeRecorderForTest().epoch).toBe(EPOCH));
    activeMinute("garden");
    consoleTimeRecorderForTest().setAttention(false);
    await act(async () => { await flushConsoleTime(); });
    expect(consoleTimeRecorderForTest().hasActivity).toBe(false);
    for (let step = 0; step < 12; step += 1) await tick();
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]![0]).toEqual(record.mock.calls[0]![0]);
    unmount();
  });

  it("sends buffered time before pausing", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    await refreshConsoleTimeTracking(true);
    activeMinute();
    const order: string[] = [];
    vi.spyOn(api, "recordConsoleTime").mockImplementation(async () => { order.push("flush"); return on(); });
    vi.spyOn(api, "changeConsoleTimeTracking").mockImplementation(async () => { order.push("pause"); return { ...on(NEXT), state: "paused" }; });
    await changeConsoleTimeTracking("pause");
    expect(order).toEqual(["flush", "pause"]);
  });

  it("flushes with keepalive when the page is hidden", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const record = vi.spyOn(api, "recordConsoleTime").mockResolvedValue(on());
    const { unmount } = renderHook(() => useConsoleTimeRecorder("garden", true));
    await waitFor(() => expect(consoleTimeRecorderForTest().epoch).toBe(EPOCH));
    activeMinute("garden");
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({ epoch: EPOCH }), true));
    unmount();
  });

  it("sends an uninterrupted session every minute, open stretch included", async () => {
    captureTicks();
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const record = vi.spyOn(api, "recordConsoleTime").mockResolvedValue(on());
    const { unmount } = renderHook(() => useConsoleTimeRecorder("garden", true));
    await waitFor(() => expect(consoleTimeRecorderForTest().epoch).toBe(EPOCH));
    expect(ticks).toHaveLength(1);
    consoleTimeRecorderForTest().input();
    for (let step = 0; step < 25; step += 1) {
      await tick();
      consoleTimeRecorderForTest().input(); // the operator keeps typing: the stretch never closes on its own
    }
    await waitFor(() => expect(record).toHaveBeenCalledTimes(2));
    expect(record.mock.calls[0]![0].segments).toEqual([{ start: T0, end: T0 + 60_000, threadId: "garden" }]);
    expect(record.mock.calls[1]![0].segments).toEqual([{ start: T0 + 60_000, end: T0 + 120_000, threadId: "garden" }]);
    unmount();
  });

  it("drains time captured during an in-flight flush before pausing", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    await refreshConsoleTimeTracking(true);
    activeMinute();
    const first = deferred<WebConsoleTimeTracking>();
    const order: string[] = [];
    const record = vi.spyOn(api, "recordConsoleTime").mockImplementationOnce(async () => { order.push("flush 1"); return await first.promise; })
      .mockImplementation(async () => { order.push("flush 2"); return on(); });
    vi.spyOn(api, "changeConsoleTimeTracking").mockImplementation(async () => { order.push("pause"); return { ...on(NEXT), state: "paused" }; });
    const flushing = flushConsoleTime();
    activeMinute(); // captured while the first flush is in flight
    const pausing = changeConsoleTimeTracking("pause");
    first.resolve(on());
    await act(async () => { await flushing; await pausing; });
    expect(order).toEqual(["flush 1", "flush 2", "pause"]);
    expect(record.mock.calls[1]![0].segments[0]).toEqual({ start: T0 + 60_000, end: T0 + 120_000 });
  });

  it("ignores a late 409 about an epoch it already left, keeping time captured after a clear", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    await refreshConsoleTimeTracking(true);
    activeMinute();
    const late = deferred<WebConsoleTimeTracking>();
    vi.spyOn(api, "recordConsoleTime").mockReturnValueOnce(late.promise);
    const flushing = flushConsoleTime();
    vi.spyOn(api, "changeConsoleTimeTracking").mockResolvedValue({ ...on(NEXT), hasHistory: false });
    await act(async () => { await changeConsoleTimeTracking("clear", true); });
    activeMinute();
    const reread = vi.mocked(api.consoleTimeTracking).mock.calls.length;
    await act(async () => {
      (late as unknown as { resolve: (value: never) => void }).resolve(Promise.reject(new ApiError("changed", 409, "time_tracking_changed")) as never);
      await flushing;
    });
    expect(consoleTimeRecorderForTest().epoch).toBe(NEXT);
    expect(consoleTimeRecorderForTest().hasActivity).toBe(true);
    expect(consoleTimeRecorderForTest().take()?.segments).toEqual([{ start: T0 + 60_000, end: T0 + 120_000 }]);
    expect(vi.mocked(api.consoleTimeTracking).mock.calls.length).toBe(reread);
  });

  it("recovers after a 409 whose state read failed, instead of staying silent while shown as on", async () => {
    captureTicks();
    const read = vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const { unmount, result } = renderHook(() => { useConsoleTimeRecorder(null, true); return useConsoleTimeTrackingStatus(); });
    await waitFor(() => expect(consoleTimeRecorderForTest().epoch).toBe(EPOCH));
    activeMinute();
    vi.spyOn(api, "recordConsoleTime").mockRejectedValueOnce(new ApiError("changed", 409, "time_tracking_changed"));
    read.mockRejectedValueOnce(new TypeError("network"));
    await act(async () => { await flushConsoleTime(); });
    expect(consoleTimeRecorderForTest().epoch).toBeNull();
    expect(result.current).toMatchObject({ failed: true, tracking: { state: "on", epoch: EPOCH } });
    read.mockResolvedValue(on(NEXT));
    for (let step = 0; step < 4; step += 1) await tick(); // the first retry waits out a 15-second backoff
    await waitFor(() => expect(consoleTimeRecorderForTest().epoch).toBe(NEXT));
    expect(result.current).toMatchObject({ failed: false, tracking: { epoch: NEXT } });
    unmount();
  });

  it("keeps an owner action's answer over a read issued while it was in flight", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValueOnce(on());
    await refreshConsoleTimeTracking(true);
    const action = deferred<WebConsoleTimeTracking>();
    vi.spyOn(api, "changeConsoleTimeTracking").mockReturnValueOnce(action.promise);
    const read = deferred<WebConsoleTimeTracking>();
    vi.mocked(api.consoleTimeTracking).mockReturnValueOnce(read.promise);
    const { result } = renderHook(() => useConsoleTimeTrackingState());
    const pausing = changeConsoleTimeTracking("pause");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const reading = refreshConsoleTimeTracking(true); // issued during the action, observes the old state…
    await act(async () => { read.resolve(on()); await reading; }); // …and answers first
    await act(async () => { action.resolve({ ...on(NEXT), state: "paused" }); await pausing; });
    expect(result.current).toMatchObject({ state: "paused", epoch: NEXT });
    expect(consoleTimeRecorderForTest().epoch).toBeNull();
  });

  it("never moves the shared server clock from an activity answer", async () => {
    resetServerClock();
    resetConsoleTimeTracker();
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue({ ...on(), serverTime: "2020-01-01T00:00:00.000Z" });
    vi.spyOn(api, "recordConsoleTime").mockResolvedValue({ ...on(), serverTime: "2020-01-01T00:00:00.000Z" });
    await refreshConsoleTimeTracking(true);
    const recorder = consoleTimeRecorderForTest();
    recorder.setAttention(true); recorder.input();
    await flushConsoleTime();
    expect(Math.abs(serverNow() - Date.now())).toBeLessThan(1_000);
  });
});

describe("console time report parser", () => {
  const valid = {
    schema: "mono-agent.console-time.v1", computedAt: "2026-11-02T10:00:00.000Z", timeZone: "UTC", startDate: "2026-11-02", endDate: "2026-11-02",
    from: "2026-11-02T00:00:00.000Z", to: "2026-11-03T00:00:00.000Z", estimate: { idleCapSeconds: 120, slotSeconds: 5, attention: "visible-focused-input" },
    tracking: on(), retainedFrom: "2026-08-04T10:00:00.000Z", partialRange: false, scope: { kind: "console" },
    totals: { seconds: 60, conversationSeconds: 60, otherSeconds: 0 },
    days: [{ date: "2026-11-02", start: "2026-11-02T00:00:00.000Z", end: "2026-11-03T00:00:00.000Z", seconds: 60, conversationSeconds: 60, otherSeconds: 0 }],
    agents: [{ sourceId: "atlas", label: "Atlas", seconds: 60, unassignedSeconds: 60 }], projects: [],
    conversations: [{ threadId: "fictional-thread", sourceId: "atlas", projectId: null, title: "Garden notes", archived: false, seconds: 60 }],
    devices: [{ deviceId: 2, name: "Kitchen laptop", seconds: 60 }], unattributedDeviceSeconds: 0,
    omitted: { agents: { count: 0, seconds: 0 }, projects: { count: 0, seconds: 0 }, conversations: { count: 0, seconds: 0 }, devices: { count: 0, seconds: 0 } },
  };
  it("accepts a complete report and refuses any missing or malformed rendered field", () => {
    expect(parseConsoleTimeReport(valid)).toBe(valid);
    for (const broken of [
      { ...valid, omitted: { projects: valid.omitted.projects, conversations: valid.omitted.conversations } },
      { ...valid, days: [] }, { ...valid, days: [{ ...valid.days[0], date: 7 }] },
      { ...valid, totals: { ...valid.totals, otherSeconds: -5 } }, { ...valid, scope: { kind: "agent" } },
      { ...valid, conversations: [{ ...valid.conversations[0], archived: "no" }] }, { ...valid, agents: [null] },
      { ...valid, computedAt: "soon" }, { ...valid, partialRange: undefined },
      { ...valid, devices: [{ deviceId: 0, name: "x", seconds: 1 }] }, { ...valid, devices: [{ deviceId: 2, name: "", seconds: 1 }] },
      { ...valid, devices: [{ deviceId: 2, name: "x".repeat(41), seconds: 1 }] }, { ...valid, unattributedDeviceSeconds: undefined },
      { ...valid, omitted: { ...valid.omitted, devices: undefined } },
    ]) expect(() => parseConsoleTimeReport(broken), JSON.stringify(broken).slice(0, 80)).toThrow("Invalid console time report.");
  });
});

describe("console time devices in the browser", () => {
  const storedKey = () => readConsoleTimeDeviceKey();

  it("creates no device key before opt-in, one stable key once on, and forgets it when turned off", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValueOnce(off);
    await refreshConsoleTimeTracking(true);
    expect(localStorage.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY)).toBeNull();
    vi.mocked(api.consoleTimeTracking).mockResolvedValueOnce(on());
    const { result } = renderHook(() => useConsoleTimeTrackingStatus());
    await act(async () => { await refreshConsoleTimeTracking(true); });
    await waitFor(() => expect(result.current.device).toEqual({ status: "named", deviceId: 1, name: "Browser 1" }));
    const key = storedKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/u);
    expect(api.consoleTimeDevice).toHaveBeenCalledWith({ epoch: EPOCH, device: key });
    // Every flush carries the same key, in the body only.
    activeMinute();
    const record = vi.spyOn(api, "recordConsoleTime").mockResolvedValue(on());
    await flushConsoleTime();
    expect(record.mock.calls[0]![0]).toMatchObject({ epoch: EPOCH, device: key });
    vi.spyOn(api, "changeConsoleTimeTracking").mockResolvedValue({ ...off, hasHistory: false });
    await act(async () => { await changeConsoleTimeTracking("disable", true); });
    expect(localStorage.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY)).toBeNull();
    expect(result.current.device).toEqual({ status: "none" });
  });

  it("converges on one key when tabs create it at the same moment", async () => {
    const keys = await Promise.all([ensureConsoleTimeDeviceKey(), ensureConsoleTimeDeviceKey(), ensureConsoleTimeDeviceKey()]);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe(storedKey());
    // A key another tab writes later replaces this tab's on the next flush.
    localStorage.setItem(CONSOLE_TIME_DEVICE_STORAGE_KEY, JSON.stringify({ v: 1, key: "1".repeat(32) }));
    expect(await ensureConsoleTimeDeviceKey()).toBe("1".repeat(32));
  });

  it("keeps counting, unattributed, when site storage is blocked", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const { result } = renderHook(() => useConsoleTimeTrackingStatus());
    await act(async () => { await refreshConsoleTimeTracking(true); });
    await waitFor(() => expect(result.current.device).toEqual({ status: "unavailable" }));
    activeMinute();
    const record = vi.spyOn(api, "recordConsoleTime").mockResolvedValue(on());
    await flushConsoleTime();
    expect(record.mock.calls[0]![0]).not.toHaveProperty("device");
    expect(record.mock.calls[0]![0].segments).toHaveLength(1);
    expect(api.consoleTimeDevice).not.toHaveBeenCalled();
  });

  it("renames only the device whose name is shown, never while its lookup is still pending", async () => {
    const lookup = deferred<{ device: { deviceId: number; name: string }; tracking: WebConsoleTimeTracking }>();
    vi.mocked(api.consoleTimeDevice).mockReturnValueOnce(lookup.promise);
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const { result } = renderHook(() => useConsoleTimeTrackingStatus());
    await act(async () => { await refreshConsoleTimeTracking(true); });
    await waitFor(() => expect(api.consoleTimeDevice).toHaveBeenCalledTimes(1));
    await expect(renameConsoleTimeDevice("Too early")).rejects.toThrow(/device changed/u);
    expect(api.consoleTimeDevice).not.toHaveBeenCalledWith(expect.objectContaining({ name: "Too early" }));
    vi.mocked(api.consoleTimeDevice).mockImplementation(async (input) => ({ device: { deviceId: 1, name: input.name ?? "Browser 1" }, tracking: on() }));
    await waitFor(() => expect(result.current.device).toMatchObject({ status: "named" }));
    await act(async () => { lookup.resolve({ device: { deviceId: 1, name: "Browser 1" }, tracking: on() }); await lookup.promise; });
    await act(async () => { await renameConsoleTimeDevice("Kitchen laptop"); });
    expect(api.consoleTimeDevice).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: EPOCH, name: "Kitchen laptop" }));
    expect(result.current.device).toEqual({ status: "named", deviceId: 1, name: "Kitchen laptop" });
    // A stale epoch is refused by the service and makes the tab re-read the state.
    vi.mocked(api.consoleTimeDevice).mockRejectedValueOnce(new ApiError("changed", 409, "time_tracking_changed"));
    const reads = vi.mocked(api.consoleTimeTracking).mock.calls.length;
    await expect(renameConsoleTimeDevice("Desk")).rejects.toBeInstanceOf(ApiError);
    await waitFor(() => expect(vi.mocked(api.consoleTimeTracking).mock.calls.length).toBeGreaterThan(reads));
  });

  it("drains with at most one new request, however busy the browser is during the round trip", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    await refreshConsoleTimeTracking(true);
    const recorder = consoleTimeRecorderForTest();
    recorder.setAttention(true);
    recorder.input();
    for (let step = 0; step < 4; step += 1) { time.server += 5_000; time.mono += 5_000; recorder.tick(); }
    // Each request takes 300 ms of network time while the operator keeps typing.
    const record = vi.spyOn(api, "recordConsoleTime").mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return on();
    });
    const typing = setInterval(() => { time.server += 100; time.mono += 100; recorder.input(); }, 50);
    try {
      const background = flushConsoleTime(); // a flush already in flight
      await drainConsoleTime(5_000);
      await background;
      expect(record).toHaveBeenCalledTimes(2); // the joined flush and exactly one more
      await drainConsoleTime(5_000);
      expect(record).toHaveBeenCalledTimes(3);
    } finally { clearInterval(typing); }
  });

  it("drops this browser's name and number at once on a new epoch and ignores a late lookup from before", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const { result } = renderHook(() => useConsoleTimeTrackingStatus());
    await act(async () => { await refreshConsoleTimeTracking(true); });
    await waitFor(() => expect(result.current.device).toEqual({ status: "named", deviceId: 1, name: "Browser 1" }));
    // Clear elsewhere: the next answer names a new epoch. A lookup for it is slow.
    const late = deferred<{ device: { deviceId: number; name: string }; tracking: WebConsoleTimeTracking }>();
    vi.mocked(api.consoleTimeDevice).mockReturnValueOnce(late.promise);
    vi.mocked(api.consoleTimeTracking).mockResolvedValue({ ...on(NEXT), hasHistory: false });
    await act(async () => { await refreshConsoleTimeTracking(true); });
    expect(result.current.device).toEqual({ status: "pending" }); // synchronously: no old name or number
    await waitFor(() => expect(api.consoleTimeDevice).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: NEXT })));
    // A further epoch before that lookup answers: its late answer is ignored.
    vi.mocked(api.consoleTimeDevice).mockRejectedValueOnce(new TypeError("network"));
    const third = "5b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
    vi.mocked(api.consoleTimeTracking).mockResolvedValue({ ...on(third), hasHistory: false });
    await act(async () => { await refreshConsoleTimeTracking(true); });
    await act(async () => { late.resolve({ device: { deviceId: 1, name: "Kitchen laptop" }, tracking: on(NEXT) }); await late.promise; });
    await waitFor(() => expect(result.current.device).toEqual({ status: "failed" }));
    // Retry recovers.
    vi.mocked(api.consoleTimeDevice).mockResolvedValueOnce({ device: { deviceId: 1, name: "Browser 1" }, tracking: on(third) });
    act(() => retryConsoleTimeDevice());
    await waitFor(() => expect(result.current.device).toEqual({ status: "named", deviceId: 1, name: "Browser 1" }));
  });

  it("creates no key when tracking is turned off while waiting for the Web Lock", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const locks = { request: async (_name: string, callback: () => Promise<unknown>) => { await gate; return await callback(); } };
    Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
    try {
      vi.spyOn(api, "consoleTimeTracking").mockResolvedValueOnce(on());
      await act(async () => { await refreshConsoleTimeTracking(true); }); // creation waits on the lock
      vi.spyOn(api, "changeConsoleTimeTracking").mockResolvedValue({ ...off, hasHistory: false });
      await act(async () => { await changeConsoleTimeTracking("disable", true); });
      await act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(localStorage.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY)).toBeNull();
      expect(api.consoleTimeDevice).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
    // Without Web Locks the same fence applies to the fallback.
    expect(await ensureConsoleTimeDeviceKey(() => false)).toBeNull();
    expect(localStorage.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY)).toBeNull();
  });

  it("resends an uncertain batch with the key it was first sent with, even after the key changed", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    await act(async () => { await refreshConsoleTimeTracking(true); });
    await waitFor(() => expect(storedKey()).toMatch(/^[0-9a-f]{32}$/u));
    const first = storedKey();
    activeMinute();
    const record = vi.spyOn(api, "recordConsoleTime").mockRejectedValueOnce(new TypeError("lost answer")).mockResolvedValue(on());
    await flushConsoleTime();
    // Site data cleared and another tab made a new key before the retry.
    localStorage.setItem(CONSOLE_TIME_DEVICE_STORAGE_KEY, JSON.stringify({ v: 1, key: "2".repeat(32) }));
    activeMinute();
    await flushConsoleTime();
    expect(record.mock.calls[1]![0]).toEqual(record.mock.calls[0]![0]);
    expect(record.mock.calls[1]![0].device).toBe(first);
    await flushConsoleTime(); // new time goes with the new key
    expect(record.mock.calls[2]![0].device).toBe("2".repeat(32));
    expect(record.mock.calls[2]![0].segments[0]!.start).toBe(record.mock.calls[0]![0].segments[0]!.end);
  });

  it("drops the shown name when another tab changes the key, and never recreates a key removed by a turn-off", async () => {
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(on());
    const { result, unmount } = renderHook(() => { useConsoleTimeRecorder(null, true); return useConsoleTimeTrackingStatus(); });
    await waitFor(() => expect(result.current.device).toMatchObject({ status: "named" }));
    // Another tab turned tracking off: it removed the key.
    vi.mocked(api.consoleTimeTracking).mockResolvedValue({ ...off, hasHistory: false });
    localStorage.removeItem(CONSOLE_TIME_DEVICE_STORAGE_KEY);
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: CONSOLE_TIME_DEVICE_STORAGE_KEY, newValue: null })); });
    expect(result.current.device).toEqual({ status: "pending" });
    await waitFor(() => expect(result.current.device).toEqual({ status: "none" }));
    expect(localStorage.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY)).toBeNull();
    // Still on elsewhere, and another tab replaced the key: this tab resolves the new one.
    vi.mocked(api.consoleTimeTracking).mockResolvedValue(on(NEXT));
    await act(async () => { await refreshConsoleTimeTracking(true); });
    await waitFor(() => expect(result.current.device).toMatchObject({ status: "named" }));
    localStorage.setItem(CONSOLE_TIME_DEVICE_STORAGE_KEY, JSON.stringify({ v: 1, key: "3".repeat(32) }));
    vi.mocked(api.consoleTimeDevice).mockResolvedValueOnce({ device: { deviceId: 7, name: "Browser 7" }, tracking: on(NEXT) });
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: CONSOLE_TIME_DEVICE_STORAGE_KEY })); });
    expect(result.current.device).toEqual({ status: "pending" });
    await waitFor(() => expect(result.current.device).toEqual({ status: "named", deviceId: 7, name: "Browser 7" }));
    expect(api.consoleTimeDevice).toHaveBeenLastCalledWith({ epoch: NEXT, device: "3".repeat(32) });
    unmount();
  });
});

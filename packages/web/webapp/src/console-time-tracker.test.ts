import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WebConsoleTimeTracking } from "../../src/contracts";
import { api, ApiError } from "./api";
import {
  changeConsoleTimeTracking, consoleTimeRecorderForTest, flushConsoleTime, refreshConsoleTimeTracking, resetConsoleTimeTracker,
  useConsoleTimeRecorder, useConsoleTimeTrackingState,
} from "./console-time-tracker";

const T0 = Date.parse("2026-11-02T10:00:00.000Z");
const EPOCH = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const NEXT = "4a1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const on = (epoch = EPOCH): WebConsoleTimeTracking => ({ state: "on", epoch, since: new Date(T0).toISOString(), retentionDays: 90, hasHistory: false, serverTime: new Date(T0).toISOString() });
const off: WebConsoleTimeTracking = { state: "off", retentionDays: 90, hasHistory: false, serverTime: new Date(T0).toISOString() };
const time = { server: T0, mono: 0 };
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

beforeEach(() => {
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
});

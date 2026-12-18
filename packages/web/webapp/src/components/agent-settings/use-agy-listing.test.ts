import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsV2AntigravityModels } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { ApiError } from "../../api";
import { AGY_AUTO_ATTEMPTS, AGY_LISTING_STALE_MS, AGY_RETRY_MS, useAgyListing } from "./use-agy-listing";

// Synthetic agent processes and model IDs only.
const first = { pid: 41, startedAt: "2030-01-02T12:00:00.000Z" };
const second = { pid: 42, startedAt: "2030-01-02T13:00:00.000Z" };
const answer = (process = first, patch: Partial<SettingsV2AntigravityModels> = {}): SettingsV2AntigravityModels => ({ version: 2, process, status: "ok",
  models: [{ id: "example-model-1" }, { id: "example-nova-low", label: "Example Nova (low)" }], checkedAt: "2030-01-02T12:00:00.000Z", ...patch });
const failed = (reason: SettingsV2AntigravityModels["reason"], process = first) => answer(process, { status: "unavailable", reason, models: [] });
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
/** Lets settled promises run their callbacks inside act. */
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
/** One picker's identity, as a model picker passes it. */
const picker = {};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Antigravity model listing for a picker", () => {
  it("lists only when a picker needs it, once at a time, and keeps a fresh usable answer", async () => {
    let now = 1_000;
    const discover = vi.fn(async () => answer());
    const { result } = renderHook(() => useAgyListing(discover, "atlas", first, () => now));
    // Never on load.
    expect(discover).not.toHaveBeenCalled();
    expect(result.current.listing).toBeUndefined();
    act(() => { result.current.ensure!(picker); result.current.ensure!(picker); });
    expect(result.current.loading).toBe(true);
    await flush();
    expect(discover).toHaveBeenCalledOnce();
    expect(typeof result.current.listing === "object" && result.current.listing.status).toBe("ok");
    // Reopened while fresh: nothing is asked again.
    act(() => result.current.ensure!(picker));
    expect(discover).toHaveBeenCalledOnce();
    // Stale on a later reopen: read again, the earlier answer stays on screen meanwhile.
    now += AGY_LISTING_STALE_MS + 1;
    act(() => result.current.ensure!(picker));
    expect(discover).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(true);
    expect(typeof result.current.listing === "object").toBe(true);
    await flush();
    expect(result.current.loading).toBe(false);
  });

  it("follows an empty or transient answer once while the picker waits, stops when it closes, and bounds automatic attempts", async () => {
    const discover = vi.fn(async () => failed("failed"));
    const { result } = renderHook(() => useAgyListing(discover, "atlas", first));
    act(() => result.current.ensure!(picker));
    await flush();
    expect(result.current.listing).toMatchObject({ status: "unavailable", reason: "failed" });
    // One quiet follow-up after the retry delay, never a polling loop.
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS); });
    await flush();
    expect(discover).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS * 10); });
    await flush();
    expect(discover).toHaveBeenCalledTimes(AGY_AUTO_ATTEMPTS);
    // Exhausted: reopening asks nothing by itself; the operator's own button still does.
    act(() => result.current.ensure!(picker));
    expect(discover).toHaveBeenCalledTimes(AGY_AUTO_ATTEMPTS);
    act(() => result.current.list!());
    await flush();
    expect(discover).toHaveBeenCalledTimes(AGY_AUTO_ATTEMPTS + 1);
    // A manual failure is never followed up automatically.
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS * 10); });
    expect(discover).toHaveBeenCalledTimes(AGY_AUTO_ATTEMPTS + 1);
  });

  it("drops the follow-up when the picker closes, and doesn't follow up an answer that won't change by itself", async () => {
    const empty = vi.fn(async () => answer(first, { models: [] }));
    const one = renderHook(() => useAgyListing(empty, "atlas", first));
    act(() => one.result.current.ensure!(picker));
    await flush();
    act(() => one.result.current.release(picker));
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS * 5); });
    expect(empty).toHaveBeenCalledOnce();
    one.unmount();
    const missing = vi.fn(async () => failed("not-found"));
    const two = renderHook(() => useAgyListing(missing, "atlas", first));
    act(() => two.result.current.ensure!(picker));
    await flush();
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS * 5); });
    expect(missing).toHaveBeenCalledOnce();
    // Reopened, it is asked again: it may have been installed meanwhile.
    act(() => two.result.current.ensure!(picker));
    await flush();
    expect(missing).toHaveBeenCalledTimes(2);
  });

  it("ignores a late answer for an earlier agent or process and never shows one process's models for another", async () => {
    const pending = deferred<SettingsV2AntigravityModels>();
    const discover = vi.fn(() => pending.promise);
    const { result, rerender } = renderHook(({ scope, process }) => useAgyListing(discover, scope, process), { initialProps: { scope: "atlas#41", process: first } });
    act(() => result.current.ensure!(picker));
    rerender({ scope: "atlas#42", process: second });
    expect(result.current.listing).toBeUndefined();
    expect(result.current.loading).toBe(false);
    pending.resolve(answer());
    await flush();
    expect(result.current.listing).toBeUndefined();
    // The new process is asked for itself; an answer claiming another process is stale, not models.
    discover.mockImplementation(async () => answer(first));
    act(() => result.current.ensure!(picker));
    await flush();
    expect(result.current.listing).toBe("stale");
    discover.mockImplementation(async () => answer(second));
    act(() => result.current.list!());
    await flush();
    expect(result.current.listing).toMatchObject({ status: "ok", process: second });
  });

  it("keeps one picker's follow-up when another picker closes late, and drops it when its own picker leaves Antigravity", async () => {
    const discover = vi.fn(async () => failed("timeout"));
    const { result } = renderHook(() => useAgyListing(discover, "atlas", first));
    const other = {};
    act(() => result.current.ensure!(picker));
    await flush();
    // A different picker's late close (or unmount) doesn't cancel this one's follow-up.
    act(() => result.current.release(other));
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS); });
    await flush();
    expect(discover).toHaveBeenCalledTimes(2);
    // Its own switch back to Native: no further automatic listing while it isn't needed.
    act(() => result.current.release(picker));
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS * 10); });
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it("drops a pending follow-up when the agent process changes", async () => {
    const discover = vi.fn(async () => failed("failed"));
    const { result, rerender } = renderHook(({ scope, process }) => useAgyListing(discover, scope, process), { initialProps: { scope: "atlas#41", process: first } });
    act(() => result.current.ensure!(picker));
    await flush();
    rerender({ scope: "atlas#42", process: second });
    await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS * 5); });
    expect(discover).toHaveBeenCalledOnce();
    expect(result.current.listing).toBeUndefined();
  });

  it("recovers from a stale answer after exhausted attempts when the settings are read again for the same process", async () => {
    const discover = vi.fn(async () => failed("timeout"));
    let read = {};
    const { result, rerender } = renderHook(() => useAgyListing(discover, "atlas", first, undefined, read));
    act(() => result.current.ensure!(picker));
    for (let attempt = 0; attempt < AGY_AUTO_ATTEMPTS; attempt += 1) {
      await flush();
      await act(async () => { vi.advanceTimersByTime(AGY_RETRY_MS); });
    }
    await flush();
    expect(discover).toHaveBeenCalledTimes(AGY_AUTO_ATTEMPTS);
    act(() => result.current.ensure!(picker));
    expect(discover).toHaveBeenCalledTimes(AGY_AUTO_ATTEMPTS);
    // A console reconnect that keeps the agent's PID and start time: the manual list comes back stale.
    discover.mockImplementation(async () => { throw new ApiError("Settings changed.", 409, "agent_settings_conflict"); });
    act(() => result.current.list!());
    await flush();
    expect(result.current.listing).toBe("stale");
    // The same read again changes nothing; a new successful read clears it and restores the automatic attempts.
    rerender();
    expect(result.current.listing).toBe("stale");
    read = {};
    rerender();
    expect(result.current.listing).toBeUndefined();
    discover.mockImplementation(async () => answer());
    act(() => result.current.ensure!(picker));
    await flush();
    expect(discover).toHaveBeenCalledTimes(AGY_AUTO_ATTEMPTS + 2);
    expect(typeof result.current.listing === "object" && result.current.listing.status).toBe("ok");
  });

  it("reports a request that fails to reach the agent, and offers nothing without a listing endpoint", async () => {
    const discover = vi.fn(async () => { throw new Error("offline"); });
    const { result } = renderHook(() => useAgyListing(discover, "atlas", first));
    act(() => result.current.ensure!(picker));
    await flush();
    expect(result.current.listing).toBe("error");
    // The console's stale-process conflict is told apart: asking again can't help until settings are read again.
    discover.mockImplementation(async () => { throw new ApiError("Settings changed.", 409, "agent_settings_conflict"); });
    act(() => result.current.list!());
    await flush();
    expect(result.current.listing).toBe("stale");
    const none = renderHook(() => useAgyListing(undefined, "atlas", first));
    expect(none.result.current.ensure).toBeUndefined();
    expect(none.result.current.list).toBeUndefined();
  });
});

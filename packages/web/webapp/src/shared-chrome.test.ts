import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "./api";
import { BROWSER_CHANGED_EVENT, sharedChromeChip, useSharedChromeStatus } from "./shared-chrome";

type WebBrowserStatus = import("../../src/contracts.js").WebBrowserStatus;

const thread = { id: "thread-a" };
const status = (patch: Partial<WebBrowserStatus> = {}): WebBrowserStatus => ({
  connected: true, extension: { version: "0.1.0", protocol: 1, connectedAt: "2030-01-02T12:00:00.000Z" }, groups: [], handoffs: [], ...patch,
});
const group = (driver: "agent" | "user" | "idle", threadId = "thread-a") => ({ threadId, tabCount: 3, sharedTabCount: 1, agentConnected: true, driver });
const handoff = { handoffId: "h1", threadId: "thread-a", reason: "Sign in, then press Done.", expiresAt: "2030-01-02T12:10:00.000Z" };

describe("the shared Chrome chip state", () => {
  it("maps the relay status to one conversation's chip", () => {
    expect(sharedChromeChip(status(), thread)).toBeNull();
    expect(sharedChromeChip(status({ groups: [group("idle")] }), thread)).toBeNull();
    expect(sharedChromeChip(status({ groups: [group("agent")] }), thread)).toEqual({ kind: "agent-driving", tabCount: 3 });
    expect(sharedChromeChip(status({ groups: [group("user")] }), thread)).toEqual({ kind: "user-driving", tabCount: 3 });
    // Another conversation's activity is not this one's.
    expect(sharedChromeChip(status({ groups: [group("agent", "thread-b")] }), thread)).toBeNull();
  });

  it("puts a waiting handoff first, even while Chrome is away", () => {
    expect(sharedChromeChip(status({ groups: [group("user")], handoffs: [handoff] }), thread)).toEqual({ kind: "needs-you", handoff });
    expect(sharedChromeChip(status({ connected: false, extension: null, handoffs: [handoff] }), thread)).toEqual({ kind: "needs-you", handoff });
    expect(sharedChromeChip(status({ handoffs: [{ ...handoff, threadId: "thread-b" }] }), thread)).toBeNull();
  });

  it("stays quiet when disconnected, on trigger threads and before the first read", () => {
    const away = status({ connected: false, extension: null });
    expect(sharedChromeChip(away, thread)).toBeNull();
    expect(sharedChromeChip(status({ groups: [group("agent")] }), { ...thread, trigger: { kind: "cron" } })).toBeNull();
    expect(sharedChromeChip(null, thread)).toBeNull();
    expect(sharedChromeChip(status(), null)).toBeNull();
  });
});

describe("the relay status the console follows", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never lets a slow first read overwrite a newer pushed change (Chrome reconnected meanwhile)", async () => {
    let answer!: (value: WebBrowserStatus) => void;
    vi.spyOn(api, "browserStatus").mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => useSharedChromeStatus());
    const newer = status({ extension: { version: "0.1.0", protocol: 1, connectedAt: "2030-01-02T12:05:00.000Z" } });
    act(() => { window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: newer })); });
    await waitFor(() => expect(result.current.status?.extension?.connectedAt).toBe("2030-01-02T12:05:00.000Z"));
    await act(async () => { answer(status({ connected: false, extension: null })); await Promise.resolve(); });
    expect(result.current.status).toEqual(newer);
  });

  it("refreshes after a push, ignoring superseded and disabled reads", async () => {
    const read = vi.spyOn(api, "browserStatus").mockResolvedValueOnce(status());
    const { result, rerender } = renderHook(enabled => useSharedChromeStatus(enabled), { initialProps: true });
    await waitFor(() => expect(result.current.status?.connected).toBe(true));
    act(() => { window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status({ connected: false, extension: null }) })); });
    let answer!: (value: WebBrowserStatus) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; })).mockResolvedValueOnce(status());
    await act(async () => result.current.retry());
    expect(result.current.current()).toBeNull();
    await act(async () => result.current.retry());
    expect(result.current.status?.connected).toBe(true);
    await act(async () => answer(status({ connected: false, extension: null })));
    expect(result.current.status?.connected).toBe(true);
    rerender(false);
    expect(result.current.status).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status() })); });
    expect(result.current.current()).toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("says a failed first read failed, and recovers on retry or on the next pushed change", async () => {
    const read = vi.spyOn(api, "browserStatus").mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => useSharedChromeStatus());
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.status).toBeNull();
    read.mockResolvedValueOnce(status());
    act(() => result.current.retry());
    expect(result.current.failed).toBe(false);
    await waitFor(() => expect(result.current.status?.connected).toBe(true));
    expect(result.current.failed).toBe(false);

    read.mockRejectedValueOnce(new Error("offline"));
    const second = renderHook(() => useSharedChromeStatus());
    await waitFor(() => expect(second.result.current.failed).toBe(true));
    act(() => { window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status({ connected: false, extension: null }) })); });
    expect(second.result.current.failed).toBe(false);
    expect(second.result.current.status?.connected).toBe(false);
  });
});

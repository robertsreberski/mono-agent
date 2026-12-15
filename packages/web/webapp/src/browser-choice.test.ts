import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { browserMode, useBrowserChoice } from "./browser-choice";
import { setSidePanelEmbedForTests } from "./extension-bridge";
import { agent, bootstrap, thread } from "./test/fixtures";

describe("browser intent in this window", () => {
  it("never preselects Chrome in a verified side panel", () => {
    const ids = ["kehghgpcncogfhnhfjcflnclopebgfcj"];
    const selected = agent("alpha");
    const data = { ...bootstrap([selected], []), browserExtension: { ids } };
    Object.defineProperty(window.location, "ancestorOrigins", { value: [`chrome-extension://${ids[0]}`], configurable: true });
    setSidePanelEmbedForTests(true);
    try {
      const { result } = renderHook(() => useBrowserChoice(selected.sourceId, null, data.threads));
      const captured = result.current;
      expect(captured.neutral).toBe(true);
      act(() => result.current.choose("off"));
      act(() => result.current.allowAgent());
      expect(captured.revoked()).toBe(true);
      expect(result.current.neutral).toBe(true);
    } finally {
      setSidePanelEmbedForTests(false);
      Reflect.deleteProperty(window.location, "ancestorOrigins");
    }
  });
  it("retires a legacy captured turn only when the matching authoritative state arrives", () => {
    const chat = thread("first", "alpha");
    const off = vi.fn();
    const { result, rerender } = renderHook((current: typeof chat) => useBrowserChoice("alpha", chat.id, [current], { legacyStop: off }), { initialProps: chat });
    result.current.legacyAccepted!(chat.id, "accepted");
    rerender({ ...chat, runState: { status: "complete", id: "previous" } });
    rerender({ ...chat, runState: { status: "complete", id: "accepted" } });
    act(() => result.current.choose("off"));
    expect(off).not.toHaveBeenCalled();
  });

  it("accepts only known modes and treats legacy recorded drafts as off", () => {
    expect(browserMode(undefined)).toBe("off");
    expect(browserMode("isolated")).toBe("isolated");
    for (const invalid of [true, null, "chrome", 1, {}]) expect(() => browserMode(invalid)).toThrow();
  });
  it("transfers only the originating draft revision, once, and never across sources or windows", () => {
    const a = agent("alpha"), b = agent("beta");
    const first = thread("first", a.sourceId), second = thread("second", a.sourceId);
    const data = bootstrap([a, b], [first, second]);
    const view = (props: { source: typeof a; id: string | null }) => useBrowserChoice(props.source.sourceId, props.id, data.threads);
    const { result, rerender } = renderHook(view, { initialProps: { source: a, id: null } as Parameters<typeof view>[0] });
    act(() => result.current.choose("off"));
    const stale = result.current.birth(a.sourceId);
    act(() => result.current.allowAgent());
    stale(first);
    act(() => result.current.choose("off"));
    const fresh = result.current.birth(a.sourceId);
    fresh(second);
    fresh(first);
    rerender({ source: a, id: first.id }); expect(result.current.neutral).toBe(true);
    rerender({ source: a, id: second.id }); expect(result.current.neutral).toBe(false);
    rerender({ source: a, id: null }); expect(result.current.neutral).toBe(true);
    rerender({ source: b, id: second.id }); expect(result.current.neutral).toBe(true);
    rerender({ source: a, id: second.id }); expect(result.current.neutral).toBe(false);
    expect(renderHook(() => view({ source: a, id: second.id })).result.current.neutral).toBe(true);
  });
});

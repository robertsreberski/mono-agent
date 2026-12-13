import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { browserMode, useBrowserChoice, verifiedPanel } from "./browser-choice";
import { setSidePanelEmbedForTests } from "./extension-bridge";
import { agent, bootstrap, thread } from "./test/fixtures";

describe("browser intent in this window", () => {
  it("requires both the layout hint and the allowed immediate parent origin", () => {
    const ids = ["kehghgpcncogfhnhfjcflnclopebgfcj"];
    const origin = `chrome-extension://${ids[0]}`;
    expect(verifiedPanel(ids, true, origin)).toBe(true);
    expect(verifiedPanel(ids, false, origin)).toBe(false);
    expect(verifiedPanel(ids, true, "")).toBe(false);
    expect(verifiedPanel(ids, true, "https://example.test")).toBe(false);
    expect(verifiedPanel(ids, true, `${origin}x`)).toBe(false);
    expect(verifiedPanel([], true, origin)).toBe(false);
  });
  it("pins an explicit verified-panel opt-out before a slow first status can select Chrome", () => {
    const ids = ["kehghgpcncogfhnhfjcflnclopebgfcj"];
    const selected = agent("alpha");
    const data = { ...bootstrap([selected], []), browserExtension: { ids } };
    Object.defineProperty(window.location, "ancestorOrigins", { value: [`chrome-extension://${ids[0]}`], configurable: true });
    setSidePanelEmbedForTests(true);
    try {
      const { result } = renderHook(() => useBrowserChoice(data, selected.sourceId, null, data.threads, selected));
      expect(result.current.pendingPanel).toBe(true);
      const late = result.current.settlePanel;
      act(() => result.current.choose("off"));
      act(() => late(true));
      expect(result.current.pendingPanel).toBe(false);
      expect(result.current.send).toEqual({ mode: "off" });
    } finally {
      setSidePanelEmbedForTests(false);
      Reflect.deleteProperty(window.location, "ancestorOrigins");
    }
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
    const view = (props: { source: typeof a; id: string | null }) => useBrowserChoice(data, props.source.sourceId, props.id, data.threads, props.source);
    const { result, rerender } = renderHook(view, { initialProps: { source: a, id: null } as Parameters<typeof view>[0] });
    act(() => result.current.choose("shared"));
    const stale = result.current.birth(a.sourceId);
    act(() => result.current.choose("isolated"));
    stale(first);
    const fresh = result.current.birth(a.sourceId);
    fresh(second);
    fresh(first);
    rerender({ source: a, id: first.id }); expect(result.current.mode).toBe("off");
    rerender({ source: a, id: second.id }); expect(result.current.mode).toBe("isolated");
    rerender({ source: a, id: null }); expect(result.current.mode).toBe("off");
    rerender({ source: b, id: second.id }); expect(result.current.mode).toBe("off");
    rerender({ source: a, id: second.id }); expect(result.current.mode).toBe("isolated");
    expect(renderHook(() => view({ source: a, id: second.id })).result.current.mode).toBe("off");
  });
});

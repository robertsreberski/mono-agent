import { afterEach, describe, expect, it, vi } from "vitest";

import {
  attachVisualFrame,
  claimLiveVisual,
  LIVE_VISUAL_LIMIT,
  liveVisualCount,
  noteVisualOpening,
  noteVisualSettled,
  releaseLiveVisual,
  type VisualInstance,
  visualFrozeLastTime,
} from "./visual-instances";

const frames: HTMLIFrameElement[] = [];
const frameWindow = (): Window => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  frames.push(frame);
  return frame.contentWindow!;
};

const instance = (top = 0): VisualInstance & { readonly unload: ReturnType<typeof vi.fn>; readonly receive: ReturnType<typeof vi.fn> } => {
  const element = document.createElement("div");
  element.getBoundingClientRect = () => ({ top, bottom: top + 100 } as DOMRect);
  return { element: () => element, receive: vi.fn(), unload: vi.fn() };
};

afterEach(() => {
  for (const frame of frames.splice(0)) frame.remove();
  localStorage.clear();
});

describe("visual frame messages", () => {
  it("routes a message by its source window and ignores every other window", () => {
    const own = frameWindow();
    const stranger = frameWindow();
    const visual = instance();
    const detach = attachVisualFrame(own, visual);
    window.dispatchEvent(new MessageEvent("message", { source: stranger, data: { source: "mono-visual", type: "ready", controls: true } }));
    window.dispatchEvent(new MessageEvent("message", { source: own, data: { source: "something-else", type: "ready" } }));
    window.dispatchEvent(new MessageEvent("message", { source: own, data: { source: "mono-visual", type: "size", height: "tall" } }));
    expect(visual.receive).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent("message", { source: own, data: { source: "mono-visual", type: "size", height: 240 } }));
    window.dispatchEvent(new MessageEvent("message", { source: own, data: { source: "mono-visual", type: "diagram", id: "0", code: "flowchart LR\n A-->B" } }));
    expect(visual.receive.mock.calls.map(([message]) => message)).toEqual([
      { type: "size", height: 240 },
      { type: "diagram", id: "0", code: "flowchart LR\n A-->B" },
    ]);
    detach();
    window.dispatchEvent(new MessageEvent("message", { source: own, data: { source: "mono-visual", type: "alive" } }));
    expect(visual.receive).toHaveBeenCalledTimes(2);
  });
});

describe("live visuals", () => {
  it("unloads the one farthest from view when a seventh opens", () => {
    const visuals = Array.from({ length: LIVE_VISUAL_LIMIT }, (_, index) => instance(index === 2 ? 5_000 : index * 10));
    for (const visual of visuals) claimLiveVisual(visual);
    expect(liveVisualCount()).toBe(LIVE_VISUAL_LIMIT);
    const seventh = instance(0);
    claimLiveVisual(seventh);
    expect(liveVisualCount()).toBe(LIVE_VISUAL_LIMIT);
    expect(visuals.map((visual) => visual.unload.mock.calls.length)).toEqual([0, 0, 1, 0, 0, 0]);
    for (const visual of [...visuals, seventh]) releaseLiveVisual(visual);
    expect(liveVisualCount()).toBe(0);
  });
});

describe("the opening note", () => {
  it("clears per content only when every instance of it has settled", () => {
    const inline = {};
    const dialog = {};
    noteVisualOpening("sha256:aa", inline);
    noteVisualOpening("sha256:aa", dialog);
    noteVisualOpening("sha256:bb", inline);
    expect(Object.keys(localStorage).sort()).toEqual(["mono-agent.visual-opening.sha256:aa", "mono-agent.visual-opening.sha256:bb"]);
    // Opening in this tab is not a freeze.
    expect(visualFrozeLastTime("sha256:aa")).toBe(false);
    noteVisualSettled("sha256:aa", inline);
    expect(localStorage.getItem("mono-agent.visual-opening.sha256:aa")).toBe("1");
    noteVisualSettled("sha256:aa", dialog);
    noteVisualSettled("sha256:bb", inline);
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it("opens without its note when storage refuses the write after the probe fit", () => {
    const write = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
      if (!key.endsWith(".probe")) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      write.call(this, key, value);
    });
    const instance = {};
    expect(() => noteVisualOpening("sha256:ff", instance)).not.toThrow();
    setItem.mockRestore();
    expect(() => noteVisualSettled("sha256:ff", instance)).not.toThrow();
    expect(Object.keys(localStorage)).toEqual([]);
  });

  it("reports a note left by a tab that died", () => {
    localStorage.setItem("mono-agent.visual-opening.sha256:cc", "1");
    expect(visualFrozeLastTime("sha256:cc")).toBe(true);
    expect(visualFrozeLastTime("sha256:dd")).toBe(false);
  });

  it("forgets every note when the reader leaves normally", () => {
    noteVisualOpening("sha256:ee", {});
    window.dispatchEvent(new Event("pagehide"));
    expect(Object.keys(localStorage)).toEqual([]);
  });
});

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useComputerChoice } from "./computer-choice";
import { agent, thread } from "./test/fixtures";

describe("Use Computer in this window", () => {
  it("starts neutral, keeps an explicit off distinct from the default, and pins on per chat", () => {
    const a = agent("alpha");
    const first = thread("first", a.sourceId), second = thread("second", a.sourceId);
    const view = (props: { id: string | null }) => useComputerChoice(a.sourceId, props.id, [first, second]);
    const { result, rerender } = renderHook(view, { initialProps: { id: first.id } as { id: string | null } });
    expect(result.current.state).toBe("default");
    expect(result.current.on).toBe(false);
    act(() => result.current.choose(true));
    expect(result.current).toMatchObject({ state: "on", on: true });
    rerender({ id: second.id }); expect(result.current.state).toBe("default");
    act(() => result.current.choose(false));
    expect(result.current).toMatchObject({ state: "off", on: false });
    rerender({ id: first.id }); expect(result.current.state).toBe("on");
    // A fresh window (reload) starts neutral again.
    expect(renderHook(() => view({ id: first.id })).result.current.state).toBe("default");
  });

  it("transfers only the originating draft revision, once, and never across sources", () => {
    const a = agent("alpha"), b = agent("beta");
    const first = thread("first", a.sourceId), second = thread("second", a.sourceId);
    const view = (props: { source: string; id: string | null }) => useComputerChoice(props.source, props.id, [first, second]);
    const { result, rerender } = renderHook(view, { initialProps: { source: a.sourceId, id: null } as { source: string; id: string | null } });
    act(() => result.current.choose(true));
    const stale = result.current.birth(a.sourceId);
    act(() => result.current.choose(true));
    act(() => stale(first));
    const fresh = result.current.birth(a.sourceId);
    act(() => fresh(second));
    act(() => fresh(first));
    rerender({ source: a.sourceId, id: first.id }); expect(result.current.state).toBe("default");
    rerender({ source: a.sourceId, id: second.id }); expect(result.current.state).toBe("on");
    rerender({ source: a.sourceId, id: null }); expect(result.current.state).toBe("default");
    rerender({ source: b.sourceId, id: second.id }); expect(result.current.state).toBe("default");
  });

  it("forgets removed and archived chats", () => {
    const a = agent("alpha");
    const first = thread("first", a.sourceId);
    const { result, rerender } = renderHook((props: { threads: ReturnType<typeof thread>[] }) => useComputerChoice(a.sourceId, first.id, props.threads), { initialProps: { threads: [first] } });
    act(() => result.current.choose(true));
    act(() => result.current.forget(first));
    rerender({ threads: [first] });
    expect(result.current.state).toBe("default");
    act(() => result.current.choose(true));
    rerender({ threads: [{ ...first, archivedAt: "2030-01-01T00:00:00.000Z" }] });
    rerender({ threads: [first] });
    expect(result.current.state).toBe("default");
  });
});

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ReplyFigure } from "./ReplyFigure";

describe("ReplyFigure", () => {
  it("captions its content with icon-only, spoken actions", () => {
    const expand = vi.fn();
    render(
      <ReplyFigure title="Latency by release" menu={[{ label: "Reload", icon: "refresh", onSelect: vi.fn() }]} onExpand={expand}>
        <p>Drawn content</p>
      </ReplyFigure>,
    );
    const figure = screen.getByRole("figure", { name: "Latency by release" });
    expect(figure.textContent).toContain("Drawn content");
    const expandButton = screen.getByRole("button", { name: "Expand Latency by release" });
    const more = screen.getByRole("button", { name: "More actions for Latency by release" });
    expect(expandButton.textContent).toBe("");
    expect(more.textContent).toBe("");
    fireEvent.click(expandButton);
    expect(expand).toHaveBeenCalledOnce();
  });

  it("offers no Expand without a handler", () => {
    render(<ReplyFigure title="Request path" menu={[]}><p>Drawn content</p></ReplyFigure>);
    expect(screen.queryByRole("button", { name: "Expand Request path" })).toBeNull();
    expect(screen.getByRole("button", { name: "More actions for Request path" })).toBeTruthy();
  });
});

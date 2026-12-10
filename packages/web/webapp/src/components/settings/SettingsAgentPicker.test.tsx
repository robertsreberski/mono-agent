import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { agent } from "../../test/fixtures";
import { SettingsAgentPicker } from "./SettingsAgentPicker";

it("uses the optional logo, then the original first-two-letter mark if it breaks", () => {
  const alpha = agent("alpha", { label: "Alpha Agent", logoUrl: "/alpha.png" });
  const beta = agent("beta", { label: "Beta Agent" });
  const renderPicker = (selected: typeof alpha) => <SettingsAgentPicker agent={selected} agents={[alpha, beta]} sourceId={selected.sourceId} onSelect={vi.fn()} />;
  const view = render(renderPicker(alpha));
  const current = screen.getByRole("button", { name: "Settings agent: Alpha Agent, online" });
  const image = current.querySelector("img")!;
  expect(image).toHaveAttribute("src", "/alpha.png");
  expect(image).toHaveAttribute("alt", "");
  fireEvent.error(image);
  expect(current).toHaveTextContent("AL");
  expect(current.querySelector("img")).toBeNull();
  view.rerender(renderPicker(beta));
  const other = screen.getByRole("button", { name: "Settings agent: Beta Agent, online" });
  expect(other).toHaveTextContent("BE");
});

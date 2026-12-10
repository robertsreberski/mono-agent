import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { AgentMark } from "./AgentMark";

it("keeps the existing accessible name and resets broken images on URL changes", () => {
  const view = (url?: string) => <button type="button" aria-label="Alpha Agent, online"><AgentMark className="tile" label="Alpha Agent" url={url} /></button>;
  const result = render(view());
  const button = screen.getByRole("button", { name: "Alpha Agent, online" });
  expect(button).toHaveTextContent("AA");
  result.rerender(view("/first.png"));
  const img = button.querySelector("img")!;
  expect(img).toHaveAttribute("alt", "");
  fireEvent.error(img);
  expect(button).toHaveTextContent("AA");
  expect(button.querySelector("img")).toBeNull();
  result.rerender(view("/second.png"));
  expect(button.querySelector("img")).toHaveAttribute("src", "/second.png");
  result.rerender(view("/first.png"));
  expect(button.querySelector("img")).toHaveAttribute("src", "/first.png");
});

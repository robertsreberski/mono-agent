import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";

import { agent } from "../../test/fixtures";
import { AgentAbout } from "./AgentSection";

const build = { version: "1.2.3", commit: "a".repeat(40), sourceState: "clean" } as const;

it("shows different same-version commits and marks a dirty agent build", () => {
  render(<AgentAbout agent={agent("sample", { build: { ...build, commit: "b".repeat(40), sourceState: "dirty" } })} consoleBuild={build} />);
  expect(screen.getByText("1.2.3 · bbbbbbbb · modified")).toHaveAttribute("title", "b".repeat(40));
  expect(screen.getByText("1.2.3 · aaaaaaaa")).toBeVisible();
  expect(screen.getByText("Differs from console")).toBeVisible();
});

it("does not infer a mismatch from an absent or incomparable observation", () => {
  const running = agent("sample", { build });
  const view = render(<AgentAbout agent={running} consoleBuild={{ version: build.version }} />);
  expect(screen.getByText("1.2.3 · commit unknown")).toBeVisible();
  expect(screen.queryByText("Differs from console")).toBeNull();
  view.rerender(<AgentAbout agent={agent("sample", { status: "offline", build })} consoleBuild={build} />);
  expect(screen.getByText("Unknown build")).toBeVisible();
  expect(screen.queryByText("Differs from console")).toBeNull();
  view.rerender(<AgentAbout agent={agent("sample")} consoleBuild={undefined} />);
  expect(within(view.container).getAllByText("Unknown build")).toHaveLength(2);
});

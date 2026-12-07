import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";

import { agent } from "../../test/fixtures";
import { AgentAbout } from "./AgentSection";

const build = { version: "1.2.3", commit: "a".repeat(40), sourceState: "clean" } as const;

it("compares full same-version commits", () => {
  const otherCommit = `${"a".repeat(39)}b`;
  render(<AgentAbout agent={agent("sample", { build: { ...build, commit: otherCommit } })} consoleBuild={build} />);
  expect(screen.getByTitle(otherCommit)).toHaveTextContent("1.2.3 · aaaaaaaa");
  expect(screen.getByText("Differs from console")).toBeVisible();
});

it("marks a dirty build and shows a mismatch even at the same commit", () => {
  render(<AgentAbout agent={agent("sample", { build: { ...build, sourceState: "dirty" } })} consoleBuild={build} />);
  expect(screen.getByText("1.2.3 · aaaaaaaa · modified")).toHaveAttribute("title", build.commit);
  expect(screen.getByText("1.2.3 · aaaaaaaa")).toBeVisible();
  expect(screen.getByText("Differs from console")).toBeVisible();
});

it("reports differing package versions without known commits", () => {
  render(<AgentAbout agent={agent("sample", { build: { version: "1.2.4" } })} consoleBuild={{ version: build.version }} />);
  expect(screen.getByText("Differs from console")).toBeVisible();
});

const runtimeBuild = { ...build, closureId: "b".repeat(16), nodeAbi: "137" };
const otherRuntime = { closureId: "c".repeat(16), nodeAbi: "138" };

it("ignores closure and ABI differences when framework commits are equal", () => {
  render(<AgentAbout agent={agent("sample", { build: runtimeBuild })} consoleBuild={{ ...build, ...otherRuntime }} />);
  expect(screen.getAllByText("1.2.3 · aaaaaaaa")).toHaveLength(2);
  expect(screen.queryByText("Differs from console")).toBeNull();
});

it.each(["agent", "console"])("does not infer a commit mismatch when the %s lacks a commit", (unknownSide) => {
  const missingCommit = { version: build.version, ...otherRuntime };
  const current = unknownSide === "agent" ? missingCommit : runtimeBuild;
  const console = unknownSide === "console" ? missingCommit : runtimeBuild;
  render(<AgentAbout agent={agent("sample", { build: current })} consoleBuild={console} />);
  expect(screen.getByText("1.2.3 · cccccccc")).toBeVisible();
  expect(screen.queryByText("Differs from console")).toBeNull();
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

import type { ComponentProps, ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { backgroundSubagentJob } from "../test/background-subagent-fixtures";
import { chatSubagent, LIVE_THOUGHT, PARITY_CATALOG, parityJob, producerChat, producerJob, SETTLED_THOUGHT, TASK, thoughtfulChat, thoughtfulJob } from "../test/subagent-parity-fixture";
import type { ProcessJobProjection } from "../types";
import "../styles.css";

vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  api: { threadJob: vi.fn() },
}));

import { api } from "../api";
import { ProcessJobPart } from "./ProcessJob";
import { SubagentPart } from "./Subagent";
import { ToolFallback } from "./Messages";
import { RouteCapabilitiesProvider } from "./route-capabilities";
import { ProcessJobSubagentProgress } from "./ProcessJobSubagentProgress";

declare module "@vitest/browser/context" {
  interface BrowserCommands { emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>; parkPointer(): Promise<void>; prepareCapabilityScreenshots(unscaled?: boolean): Promise<void> }
}

/** Opt-in evidence: `VITE_SUBAGENT_PARITY_SHOTS=<absolute dir>` writes the card shots. Synthetic data only. */
const shotDirectory = import.meta.env.VITE_SUBAGENT_PARITY_SHOTS as string | undefined;
const capture = async (name: string, element: Element): Promise<void> => {
  if (!shotDirectory) return;
  await commands.parkPointer();
  // Let a row toggled just before the shot finish its chevron turn.
  await new Promise((resolve) => setTimeout(resolve, 250));
  await page.elementLocator(element).screenshot({ path: `${shotDirectory}/${name}.png` });
};

type ProcessJobProps = Parameters<typeof ProcessJobPart>[0];
type SubagentProps = ComponentProps<typeof SubagentPart>;
const subagent = (data: unknown) => <SubagentPart {...({ data } as unknown as SubagentProps)} />;
const dock = (...jobs: ProcessJobProjection[]) => (
  <section className="process-job-stack"><div className="process-job-stack-body"><div className="process-job-stack-list">
    {jobs.map((job) => <div key={job.jobId} className="process-job-stack-item"><ProcessJobPart {...({ data: { job } } as unknown as ProcessJobProps)} /></div>)}
  </div></div></section>
);
const openAll = (root: Element) => { for (const detail of root.querySelectorAll("details")) detail.setAttribute("open", ""); };
const stepByTool = (root: Element, name: string) => [...root.querySelectorAll<HTMLElement>(".activity-step")].find((step) => step.querySelector(".activity-step-tool")?.textContent === name)!;
const labels = (step: Element) => [...step.querySelectorAll(".activity-payload > span")].map((label) => label.textContent);
const diffLines = (step: Element) => [...step.querySelectorAll(".activity-diff-line")].map((line) => [line.classList.contains("is-removed") ? "removed" : "added", line.textContent]);
/** The evidence frame: two cards side by side on a desktop, stacked on a phone, each under a fixture caption. */
const sideBySide = (width: number, left: ReactNode, right: ReactNode) => <RouteCapabilitiesProvider agent={null} catalogByProvider={PARITY_CATALOG}><div className="parity-frame" style={{ display: "grid", gap: 20, padding: 20, width,
  boxSizing: "border-box", gridTemplateColumns: width >= 900 ? "1fr 1fr" : "1fr", background: "var(--app-bg)", color: "var(--text)" }}>
  <section aria-label="Native model"><p className="settings-row-note">Synthetic fixture · native model</p>{left}</section>
  <section aria-label="Antigravity model"><p className="settings-row-note">Synthetic fixture · Antigravity model</p>{right}</section>
</div></RouteCapabilitiesProvider>;
/** A card's DOM structure without its text: every element's tag, classes and labelling attributes, in order. A
 * screen-reader-only note that an amount is an estimate is data, not structure. */
const structure = (root: Element): string => [root, ...root.querySelectorAll("*")].filter((node) => !node.closest(".sr-only")).map((node) =>
  [node.tagName, node.getAttribute("class") ?? "", node.getAttribute("role") ?? "", node.hasAttribute("open") ? "open" : "",
    node.matches(".activity-payload > span") ? node.textContent : ""].join(":")).join("\n");

beforeEach(async () => {
  vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));
  await commands.emulateColorScheme("light");
});
afterEach(async () => { cleanup(); await commands.emulateColorScheme(null); vi.restoreAllMocks(); });

describe("one subagent card for every harness", () => {
  it.each([{ name: "1440", width: 1_440, height: 1_800 }, { name: "390", width: 390, height: 2_000 }])
  ("renders native and Antigravity transcript cards with the same Read, Grep, Edit diff and Bash steps at $name px", async ({ name, width, height }) => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, height);
    const view = render(sideBySide(width, subagent(chatSubagent("native", "complete")), subagent(chatSubagent("antigravity", "complete"))));
    openAll(view.container);
    const [native, agy] = [screen.getByRole("region", { name: "Native model" }), screen.getByRole("region", { name: "Antigravity model" })];
    for (const card of [native, agy]) {
      // The same steps, names and order on both.
      expect([...card.querySelectorAll(".activity-step-tool")].map((tool) => tool.textContent)).toEqual(["Task", "Read", "Grep", "Edit", "Bash", "Report"]);
      // The Edit's change as the same diff, from a native Edit's old and new text or an Antigravity excerpt, and its
      // own result beside it: one never stands in for the other.
      const edit = stepByTool(card, "Edit");
      expect(labels(edit)).toEqual(["Input", "Diff", "Output"]);
      expect(diffLines(edit)).toEqual([["removed", "-   return roundToDay(raw, \"floor\");\n"], ["added", "+   return roundToDay(raw, \"nearest\");\n"]]);
      expect(edit.querySelector(".activity-step-summary")).toHaveTextContent("schedule/frost.ts");
      // Bash: input then output, as text.
      const bash = stepByTool(card, "Bash");
      expect(labels(bash)).toEqual(["Input", "Output"]);
      expect(bash.querySelectorAll("pre")[1]!.textContent).toContain("Tests  7 passed (7)");
      // The same line: profile, route (model and effort), tools, time, cost. No provider named, no extra pill.
      const head = card.querySelector<HTMLElement>(".activity-row-badge")!;
      expect(head.querySelectorAll(".route-badge")).toHaveLength(1);
      expect(card.querySelector(".process-job-runner")).toBeNull();
      expect(card.querySelector(".activity-row")!.textContent).not.toMatch(/Antigravity|Native/u);
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
    }
    // One plain-text formatter for every harness: the primary argument as text, outputs and the report unquoted.
    for (const card of [native, agy]) {
      expect(stepByTool(card, "Bash").querySelectorAll("pre")[0]!.textContent).toBe("pnpm test -- frost");
      expect(stepByTool(card, "Read").querySelectorAll("pre")[0]!.textContent).toBe("schedule/frost.ts");
      expect(stepByTool(card, "Grep").querySelectorAll("pre")[0]!.textContent).toBe("roundToDay");
      expect(stepByTool(card, "Bash").querySelectorAll("pre")[1]!.textContent).toBe("✓ schedule/frost.test.ts (7 tests)\n\n Test Files  1 passed (1)\n      Tests  7 passed (7)");
      expect(stepByTool(card, "Report").querySelector("pre")!.textContent).toMatch(/^lastFrost now rounds/u);
      expect(card.textContent).not.toMatch(/\{\s*"|\\n|"schedule|"lastFrost/u);
    }
    // The same DOM structure for the same steps, and the same header: profile, model name with effort bars, counts.
    expect(structure(agy.querySelector(".activity-row")!)).toBe(structure(native.querySelector(".activity-row")!));
    expect(native.querySelector(".route-badge-model")!.textContent).toBe("Atlas Standard");
    for (const card of [native, agy]) {
      const badge = card.querySelector<HTMLElement>(".route-badge")!;
      expect(badge.querySelector(".effort-signal")!.getAttribute("data-filled")).toBe("3");
      expect(badge.querySelector(".route-badge-effort")).toBeNull();
      expect(badge.getAttribute("title")).toMatch(/^Subagent route: Ran with (morgan:standard|gemini-4-hydrogen) · High\. Currently available effort: Low → Medium → High → Extra high/u);
    }
    expect(native.querySelector(".activity-row")!.textContent).toMatch(/4 tools · 48\.2s · \$0\.18/u);
    expect(agy.querySelector(".activity-row")!.textContent).toMatch(/4 tools · 52\.7s · \$0\.11/u);
    expect(agy.querySelector(".route-badge-model")!.textContent).toBe("Gemini 4 Hydrogen");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (width >= 900) await capture(`${name}-subagent-cards-transcript`, view.container.firstElementChild!);
    else for (const [card, harness] of [[native, "native"], [agy, "antigravity"]] as const) await capture(`${name}-subagent-cards-transcript-${harness}`, card);
  });

  it("never renders a requested route as executed, on either harness", () => {
    const view = render(<>{subagent(chatSubagent("native", "running"))}{subagent(chatSubagent("antigravity", "running"))}
      {subagent(chatSubagent("antigravity", "complete"))}</>);
    const badges = [...view.container.querySelectorAll<HTMLElement>(".route-badge")];
    expect(badges.map((badge) => /requested, not a confirmed run/u.test(badge.getAttribute("aria-label") ?? ""))).toEqual([true, true, false]);
    // A running Antigravity step shows its input and no output yet.
    openAll(view.container);
    const running = stepByTool(view.container.querySelectorAll(".activity-row")[1]!, "Bash");
    expect(labels(running)).toEqual(["Input"]);
    expect(running.textContent).toMatch(/running/u);
  });

  it.each([
    ["a measured zero as data", { costUsd: 0 }, "$0.00"],
    ["a known part of an unknown total as a minimum", { costUsd: null, knownCostUsd: 0.04 }, "$0.04+"],
    ["an unknown total as unknown", { costUsd: null }, "cost unknown"],
  ] as const)("shows %s, the same on both harnesses", (_label, cost, text) => {
    const view = render(<>{subagent(chatSubagent("native", "complete", cost))}{subagent(chatSubagent("antigravity", "complete", cost))}</>);
    for (const row of view.container.querySelectorAll(".activity-row")) expect(row.querySelector("summary")!.textContent).toContain(text);
    cleanup();
    // Nothing measured: no figure at all, never "$0.00".
    const { costUsd: _a, pricedAs: _b, ...unmeasured } = chatSubagent("antigravity", "complete") as Record<string, unknown>;
    const bare = render(subagent(unmeasured));
    expect(bare.container.querySelector("summary")!.textContent).not.toMatch(/\$|cost/u);
  });

  it.each([{ name: "1440", width: 1_440, height: 1_200 }, { name: "390", width: 390, height: 1_600 }])
  ("renders native and Antigravity background job cards from the same template at $name px", async ({ name, width, height }) => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, height);
    const view = render(sideBySide(width, dock(parityJob("native", false)), dock(parityJob("antigravity", false))));
    for (const card of screen.getAllByRole("group", { name: /background job running/u })) card.setAttribute("open", "");
    const [native, agy] = [screen.getByRole("region", { name: "Native model" }), screen.getByRole("region", { name: "Antigravity model" })];
    const shape = (line: Element) => [...line.children].filter((child) => !child.classList.contains("process-job-meta-separator"))
      .map((child) => child.classList.contains("route-badge") ? "route" : child.classList.contains("process-job-child-profile") ? "profile" : /\$/u.test(child.textContent ?? "") ? "cost" : child.textContent);
    // The same template with no harness branch: what differs is only which shared fields each step carries.
    expect(structure(agy.querySelector(".process-job-live-meta")!)).toBe(structure(native.querySelector(".process-job-live-meta")!));
    for (const card of [native, agy]) {
      const meta = card.querySelector(".process-job-live-meta")!;
      expect(shape(meta)).toEqual(["profile", "route", "4 tools", "cost"]);
      expect(meta.textContent).toMatch(/so far/u);
      expect(meta.textContent).not.toMatch(/Antigravity/u);
      expect([...card.querySelectorAll(".process-job-subagent-progress .activity-step-tool")].map((tool) => tool.textContent)).toEqual(["Read", "Grep", "Edit", "Bash"]);
      expect(card.querySelectorAll(".process-job-runner, .process-job-subagent-calls")).toHaveLength(0);
    }
    openAll(view.container);
    // Job steps carry their input only, on every harness: the same rail, every step's input as plain text.
    for (const card of [native, agy]) {
      for (const tool of ["Read", "Grep", "Edit", "Bash"]) expect(labels(stepByTool(card, tool))).toEqual(["Input"]);
      expect(card.querySelectorAll(".process-job-subagent-progress .activity-diff")).toHaveLength(0);
    }
    expect(structure(agy.querySelector(".process-job-subagent-progress")!)).toBe(structure(native.querySelector(".process-job-subagent-progress")!));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    // Evidence frame only: unclip each rail so every expanded step is in one picture (on screen it scrolls).
    if (shotDirectory) for (const rail of view.container.querySelectorAll<HTMLElement>(".process-job-subagent-progress")) {
      for (let clipped: HTMLElement | null = rail; clipped && clipped !== view.container; clipped = clipped.parentElement) {
        clipped.style.maxHeight = "none"; clipped.style.height = "auto"; clipped.style.overflow = "visible";
      }
    }
    await capture(`${name}-subagent-cards-job`, view.container.firstElementChild!);
  });
  it("renders job steps from the shared fields only: the same steps with the same fields read the same on both harnesses", () => {
    const agyJob = parityJob("antigravity", true), nativeJob = parityJob("native", true);
    const inputOnly = agyJob.subagentProgress!.recent;
    expect(inputOnly.some((step) => step.resultPreview !== undefined)).toBe(false);
    // Current input-only steps, and a historical card that still carries result previews: identical on both harnesses.
    const historical = parityJob("antigravity", true, true).subagentProgress!.recent;
    for (const recent of [inputOnly, historical]) {
      const view = render(<>{dock({ ...nativeJob, jobId: "n", subagentProgress: { ...nativeJob.subagentProgress!, recent } })}
        {dock({ ...agyJob, jobId: "a", subagentProgress: { ...agyJob.subagentProgress!, recent } })}</>);
      for (const card of screen.getAllByRole("group", { name: /background job/u })) card.setAttribute("open", "");
      openAll(view.container);
      const [native, agy] = [...view.container.querySelectorAll(".process-job-subagent-progress")];
      expect(structure(agy!)).toBe(structure(native!));
      expect(agy!.textContent).toBe(native!.textContent);
      cleanup();
    }
  });
});

describe("producer-shaped cards", () => {
  it("renders a completed Antigravity child with only its requested route, and input-only job steps, with the same step rail as native", () => {
    const view = render(<RouteCapabilitiesProvider agent={null} catalogByProvider={PARITY_CATALOG}>
      <section aria-label="Native model">{subagent(producerChat("native"))}{dock(producerJob("native"))}</section>
      <section aria-label="Antigravity model">{subagent(producerChat("antigravity"))}{dock(producerJob("antigravity"))}</section>
    </RouteCapabilitiesProvider>);
    for (const card of screen.getAllByRole("group", { name: /background job/u })) card.setAttribute("open", "");
    openAll(view.container);
    const [native, agy] = [screen.getByRole("region", { name: "Native model" }), screen.getByRole("region", { name: "Antigravity model" })];
    // Every step, transcript and job, has the same structure on both harnesses.
    const steps = (card: Element) => [...card.querySelectorAll(".activity-step")].map(structure);
    expect(steps(agy)).toEqual(steps(native));
    expect(labels(stepByTool(agy.querySelector(".activity-row")!, "Edit"))).toEqual(["Input", "Diff", "Output"]);
    // The requested route is never shown as one that ran; native reports its executed route.
    const [nativeBadge, agyBadge] = [native, agy].map((card) => card.querySelector<HTMLElement>(".activity-row .route-badge")!);
    expect(agyBadge!.getAttribute("aria-label")).toMatch(/requested, not a confirmed run/u);
    expect(agyBadge!.getAttribute("title")).not.toMatch(/Ran with/u);
    expect(nativeBadge!.getAttribute("title")).toMatch(/Ran with morgan:standard/u);
    // Current job steps carry no result preview: every job step shows its input alone.
    expect(producerJob("antigravity").subagentProgress!.recent.every((step) => step.resultPreview === undefined)).toBe(true);
    for (const card of [native, agy]) expect([...card.querySelectorAll(".process-job-subagent-progress .activity-step")].map((step) => [step.querySelector(".activity-step-tool")?.textContent, labels(step)]))
      .toEqual([["Read", ["Input"]], ["Grep", ["Input"]], ["Edit", ["Input"]], ["Bash", ["Input"]], ["Report", []]]);
  });
});

describe("Antigravity turns keep their evidence without a provider badge", () => {
  it("alternates one role's turns between Antigravity and native with one route badge each and the role note in its tooltip", () => {
    const base = parityJob("antigravity", true);
    const turn = (jobId: string, alias: string, fresh: boolean, external: boolean, model: string, effort: string) => {
      const route = { requested: { model, effort }, disposition: "unknown" as const };
      const recent = base.subagentProgress!.recent.slice(0, 2);
      return { ...base, jobId, tool: jobId === "job-1" ? "Agent" : "AgentManage", summary: `Review the fixture · turn ${jobId.slice(-1)}`,
        subagentProgress: { profile: "mixed-reviewer", revision: 3, label: "spoof · same source", route, recent, toolCalls: 2, failedCalls: 0,
          roleTurn: { alias, fresh, source: external ? "antigravity-cli" as const : "native" as const }, answerHead: "The empty case is covered.",
          ...(external ? { runner: "antigravity-cli" as const, costUsd: 0.00318 } : { costUsd: null }) } } satisfies ProcessJobProjection;
    };
    const view = render(dock(turn("job-1", "local-review", true, false, "morgan:fast", "high"), turn("job-2", "external-review", true, true, "gemini-4-hydrogen", "low"),
      turn("job-3", "external-review", false, true, "gemini-4-hydrogen-high", "high")));
    for (const card of screen.getAllByRole("group", { name: /background job/u })) card.setAttribute("open", "");
    const lines = [...view.container.querySelectorAll(".process-job-live-meta")];
    expect(lines.map((line) => line.querySelectorAll(".route-badge").length)).toEqual([1, 1, 1]);
    expect(view.container.querySelectorAll(".process-job-runner, .subagent-turn")).toHaveLength(0);
    for (const line of lines) expect(line.textContent).not.toMatch(/local-review|external-review|fresh session|same source|spoof|Antigravity/u);
    expect(lines[0]!.querySelector(".route-badge")!.getAttribute("title")).toMatch(/Approved model local-review selected for a fresh session/u);
    expect(lines[2]!.querySelector(".route-badge")!.getAttribute("title")).toMatch(/Approved model external-review selected; the conversation continues/u);
    for (const [index, filled] of [[1, "1"], [2, "3"]] as const) {
      const badge = lines[index]!.querySelector<HTMLElement>(".route-badge")!;
      expect(badge.querySelector(".route-badge-model")!.textContent).toBe("Gemini 4 Hydrogen");
      expect(badge.querySelector(".effort-signal")!.getAttribute("data-filled")).toBe(filled);
    }
  });

  it("heads a role's transcript turn like a native one and never shows the parent's switch stamp", () => {
    const view = render(subagent({ type: "subagent", toolCallId: "call-2", name: "mixed-reviewer", roleTurn: { alias: "external-review", source: "antigravity-cli", fresh: true }, status: "complete", runner: "antigravity-cli",
      args: { id: "review", model: "external-review", message: "Check the empty case.", handoff: { from: "7f3a".repeat(16), decisions: [], completed: [], remaining: ["Check the empty case."] } },
      result: `switchStamp: ${"9c1e".repeat(16)}\n<subagent: mixed-reviewer · instance review · turn 2 · external-review · fresh session · ok> Checked.`,
      attribution: { requested: { model: "gemini-4-hydrogen", effort: "low" }, disposition: "unknown", transitions: [], retries: [] }, calls: [] }));
    const head = view.container.querySelector<HTMLElement>(".activity-row-badge")!;
    expect(head.querySelectorAll(".route-badge")).toHaveLength(1);
    expect(head.querySelector(".route-badge")!.getAttribute("title")).toMatch(/Approved model external-review selected for a fresh session/u);
    expect(head.textContent).not.toMatch(/external-review|fresh session|Antigravity/u);
    openAll(view.container);
    expect(view.container.querySelector(".activity-payload")?.textContent).toContain("Checked.");
    expect(view.container.textContent).not.toMatch(/7f3a7f3a|9c1e9c1e|Check the empty case/u);
  });

  it("keeps queued and cancelled admission evidence on the profile without claiming the queued turn ran", async () => {
    const base = backgroundSubagentJob(false, "AgentManage");
    const roleTurn = { alias: "remote", fresh: true, source: "antigravity-cli" as const };
    const progress = { revision: 1, profile: "mixed-reviewer", runner: "antigravity-cli" as const, toolCalls: 0, failedCalls: 0, recent: [] };
    const queued = { ...base, state: "queued" as const, subagentProgress: { ...progress, roleTurn }, timestamps: { ...base.timestamps, startedAt: null, runtimeDeadlineAt: null } };
    const view = render(dock(queued));
    const check = () => {
      const profile = view.container.querySelector(".process-job-child-profile")!;
      expect(profile.getAttribute("title")).toMatch(/Approved model remote selected for a fresh session/u);
      expect(view.container.querySelectorAll(".subagent-turn, .route-badge, .process-job-runner")).toHaveLength(0);
      expect(view.container.querySelector(".process-job-live-meta")!.textContent).not.toMatch(/\$|ran|remote|Antigravity/u);
    };
    check();
    view.rerender(dock({ ...queued, state: "cancelled", cancelRequested: true, subagentProgress: { ...progress, revision: 2 } }));
    await expect.element(page.getByRole("group", { name: /background job cancelled/u })).toBeInTheDocument();
    check();
  });

  it("never promotes an exact legacy label, title, raw argument or report into a role note", () => {
    const label = "local-review · fresh session";
    const base = parityJob("antigravity", true);
    const legacy = { ...base, summary: label, subagentProgress: { ...base.subagentProgress!, label } };
    const claimed = { alias: "local-review", fresh: true, source: "native" };
    const view = render(<>{dock(legacy)}{subagent({ type: "subagent", toolCallId: "old", name: "helper", label, args: { roleTurn: claimed }, result: { roleTurn: claimed }, status: "complete", calls: [] })}</>);
    expect(view.container.querySelectorAll(".subagent-turn, .process-job-runner")).toHaveLength(0);
    for (const titled of view.container.querySelectorAll("[title]")) expect(titled.getAttribute("title")).not.toMatch(/Approved model local-review/u);
  });

  it("does not leak inspect and handoff fields through a legacy generic AgentManage fallback", () => {
    const stamp = "a7".repeat(32);
    const view = render(<ToolFallback {...({ type: "tool-call", toolCallId: "check", toolName: "AgentManage", status: { type: "complete" },
      args: { id: "helper", handoff: { from: stamp, decisions: ["private step"] } }, result: JSON.stringify({ switchStamp: stamp, status: "ready" }),
    } as unknown as ComponentProps<typeof ToolFallback>)} />);
    view.container.querySelector("details")?.setAttribute("open", "");
    expect(view.container.textContent).not.toMatch(/a7a7a7a7|private step|switchStamp/u);
    expect(view.container.textContent).toContain("ready");
  });

  it("keeps historical step names readable and shows each shared input and output as text, only when present", () => {
    const steps = [
      { id: "p1", toolName: "view_file", argsSummary: "notes/orbit.md", resultPreview: "# Orbit\nThe synthetic moon rises at six.", status: "complete" as const, executionMs: 40 },
      { id: "p2", toolName: "Activity", argsSummary: "ls notes", status: "complete" as const, executionMs: 90 },
      { id: "p3", toolName: "Grep", resultPreview: "notes/orbit.md:1: Orbit", status: "complete" as const, executionMs: 30 },
      { id: "p4", toolName: "Read", argsSummary: "notes/tide.md", resultPreview: "<b>Tide</b> {\"level\": 3}", status: "complete" as const, executionMs: 20 },
      { id: "p5", toolName: "Read", argsSummary: "notes/wind.md", status: "complete" as const, executionMs: 25 },
      { id: "p6", toolName: "Edit", status: "failed" as const, executionMs: 15 },
      { id: "p7", toolName: "WebFetch", status: "complete" as const, executionMs: 12 },
    ];
    const base = parityJob("antigravity", true);
    const view = render(dock({ ...base, subagentProgress: { ...base.subagentProgress!, recent: steps, toolCalls: steps.length, failedCalls: 1 } }));
    screen.getByRole("group", { name: /background job succeeded/u }).setAttribute("open", "");
    openAll(view.container);
    const progress = view.container.querySelector(".process-job-subagent-progress")!;
    const first = stepByTool(progress, "view_file");
    expect(labels(first)).toEqual(["Input", "Output"]);
    expect(first.querySelectorAll("pre")[1]!.textContent).toBe("# Orbit\nThe synthetic moon rises at six.");
    expect(labels(stepByTool(progress, "Activity"))).toEqual(["Input"]);
    expect(labels(stepByTool(progress, "Grep"))).toEqual(["Output"]);
    const members = [...stepByTool(progress, "Read ×2").querySelectorAll(".subagent-step-members > li")];
    expect(members.map((member) => [member.querySelector(".subagent-step-member-input")!.textContent, ...[...member.querySelectorAll("pre")].map((pre) => pre.textContent)]))
      .toEqual([["notes/tide.md", "<b>Tide</b> {\"level\": 3}"], ["notes/wind.md"]]);
    expect(progress.querySelector("b")).toBeNull();
    expect(stepByTool(progress, "Edit")).toHaveTextContent("No input or error was shared.");
    expect(stepByTool(progress, "WebFetch")).toHaveTextContent("No input or output was shared.");
    expect(progress.textContent).not.toMatch(/\{\}|undefined|null|Antigravity/u);
  });

  it("keeps an unverified Antigravity model's exact ID and text effort", () => {
    const base = parityJob("antigravity", true);
    const shown = render(dock({ ...base, subagentProgress: { ...base.subagentProgress!, route: { requested: { model: "example-model-1", effort: "high" }, disposition: "unknown" as const } } }));
    const badge = shown.container.querySelector(".process-job-live-meta .route-badge")!;
    expect(badge.querySelector(".route-badge-model")!.textContent).toBe("example-model-1");
    expect(badge.querySelector(".effort-signal")).toBeNull();
    expect(badge.querySelector(".route-badge-effort")!.textContent).toBe("high");
  });
});

it("labels the task, not the provider, on a foreground card", () => {
  const view = render(subagent(chatSubagent("antigravity", "complete")));
  expect(view.container.querySelector(".activity-row summary")!.textContent).toContain(TASK);
  expect(view.container.querySelector("[title^='Estimated from reported tokens at google:gemini-4-hydrogen rates']")).not.toBeNull();
});

/** A card's rail in order: each step by its tool name, each thought by its folded preview, each note by its text. */
const rail = (steps: Element) => [...steps.children].map((row) => row.matches(".activity-step") ? row.querySelector(".activity-step-tool")!.textContent
  : row.matches(".activity-row.is-thinking") ? `thought: ${row.querySelector(".activity-row-summary")!.textContent!.slice(0, 24)}`
  : row.matches("p") ? `note: ${row.textContent}` : row.className);
const transcriptRail = (card: Element) => card.querySelector(".activity-row.is-subagent > .activity-steps")!;
const jobRail = (card: Element) => card.querySelector(".process-job-subagent-progress > .activity-steps")!;
const thoughtRows = (root: Element) => [...root.querySelectorAll<HTMLDetailsElement>("details.activity-row.is-thinking")];
const openSteps = (root: Element, tools: readonly string[]) => {
  for (const step of root.querySelectorAll<HTMLDetailsElement>("details.activity-step")) {
    if (tools.includes(step.querySelector(".activity-step-tool")!.textContent!)) step.open = true;
  }
};
const shown = (pre: Element) => getComputedStyle(pre).whiteSpace;

describe("a child's thoughts between its steps, on every harness", () => {
  const SETTLED = `thought: ${SETTLED_THOUGHT.slice(0, 24)}`, LIVE = `thought: ${LIVE_THOUGHT.slice(0, 24)}`;

  it.each([{ name: "1440", width: 1_440, height: 1_900 }, { name: "390", width: 390, height: 2_000 }])
  ("shows live and settled thoughts in order on native and Antigravity transcript cards at $name px", async ({ name, width, height }) => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, height);
    const frame = (live: boolean) => sideBySide(width, subagent(thoughtfulChat("native", live)), subagent(thoughtfulChat("antigravity", live)));
    const view = render(frame(true));
    for (const card of view.container.querySelectorAll<HTMLDetailsElement>("details.activity-row.is-subagent")) card.open = true;
    const [native, agy] = [screen.getByRole("region", { name: "Native model" }), screen.getByRole("region", { name: "Antigravity model" })];
    for (const card of [native, agy]) {
      // Read, Read cluster; a thought keeps the next Read apart; the live thought follows the last step.
      expect(rail(transcriptRail(card))).toEqual(["Task", "Read ×2", SETTLED, "Read", "Grep", "Edit", "Bash", LIVE]);
      // Thoughts are not tools: the count is the child's six calls.
      expect(card.querySelector(".activity-row.is-subagent > summary")!.textContent).toMatch(/6 tools/u);
      expect(card.textContent).not.toMatch(/No tool calls/u);
      // The live thought is open and its newest text in view; the settled one folds to its one-line preview.
      const [settled, live] = thoughtRows(card);
      expect(live!.open).toBe(true);
      expect(settled!.open).toBe(false);
      expect(live!.querySelector(".activity-thought")!.textContent).toContain("calendar unaffected");
      expect(card.querySelector("[aria-live]")).toBeNull();
    }
    // The reader opens the settled thought by hand, and the steps with output, a diff and a cluster.
    for (const card of [native, agy]) {
      await userEvent.click(thoughtRows(card)[0]!.querySelector("summary")!);
      openSteps(card, ["Read ×2", "Edit", "Bash"]);
    }
    for (const card of [native, agy]) {
      const edit = stepByTool(card, "Edit");
      expect(labels(edit)).toEqual(["Input", "Diff", "Output"]);
      expect(diffLines(edit)).toEqual([["removed", "-   return roundToDay(raw, \"floor\");\n"], ["added", "+   return roundToDay(raw, \"nearest\");\n"]]);
      // Output keeps its line breaks and indentation, and wraps inside the card instead of widening it.
      const reads = [...stepByTool(card, "Read ×2").querySelectorAll(".subagent-step-members pre")];
      expect(reads[0]!.textContent).toBe("export function lastFrost(zone: Zone): Date {\n  const raw = frostTable[zone];\n  return roundToDay(raw, \"floor\");\n}");
      expect(shown(reads[0]!)).toBe("pre-wrap");
      expect(stepByTool(card, "Bash").querySelectorAll("pre")[1]!.textContent).toBe("✓ schedule/frost.test.ts (7 tests)\n\n Test Files  1 passed (1)\n      Tests  7 passed (7)");
      expect(thoughtRows(card)[0]!.open).toBe(true);
      expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
      // A long thought's body is bounded like a step's output, so it never buries the steps after it.
      expect(getComputedStyle(thoughtRows(card)[1]!.querySelector(".activity-thought")!).maxHeight).toBe("280px");
    }
    expect(structure(transcriptRail(agy))).toBe(structure(transcriptRail(native)));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (width >= 900) await capture(`${name}-thoughts-transcript-light`, view.container.firstElementChild!);
    else for (const [card, harness] of [[native, "native"], [agy, "antigravity"]] as const) await capture(`${name}-thoughts-transcript-${harness}`, card);

    // Settling updates the rows in place: the live thought folds, the one the reader opened stays open, nothing moves.
    const before = [native, agy].map((card) => thoughtRows(card));
    view.rerender(frame(false));
    for (const [index, card] of [native, agy].entries()) {
      const after = thoughtRows(card);
      expect(after[0]).toBe(before[index]![0]);
      expect(after[1]).toBe(before[index]![1]);
      expect(after[0]!.open).toBe(true);
      expect(after[1]!.open).toBe(false);
      expect(after[1]!.querySelector(".activity-row-summary")!.textContent).toMatch(/^The 7 frost tests pass/u);
      expect(rail(transcriptRail(card))).toEqual(["Task", "Read ×2", SETTLED, "Read", "Grep", "Edit", "Bash", LIVE, "Report"]);
    }
  });

  it.each([{ name: "1440", width: 1_440, height: 1_600 }, { name: "390", width: 390, height: 2_000 }])
  ("shows the same thoughts between job steps on native and Antigravity background cards at $name px", async ({ name, width, height }) => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, height);
    const view = render(sideBySide(width, dock(thoughtfulJob("native", true)), dock(thoughtfulJob("antigravity", true))));
    for (const card of screen.getAllByRole("group", { name: /background job running/u })) card.setAttribute("open", "");
    const [native, agy] = [screen.getByRole("region", { name: "Native model" }), screen.getByRole("region", { name: "Antigravity model" })];
    for (const card of [native, agy]) {
      expect(rail(jobRail(card))).toEqual(["Read ×2", SETTLED, "Read", "Grep", "Edit", "Bash", LIVE]);
      expect(card.querySelector(".process-job-live-meta")!.textContent).toMatch(/6 tools/u);
      const [settled, live] = thoughtRows(card);
      expect([settled!.open, live!.open]).toEqual([false, true]);
      await userEvent.click(settled!.querySelector("summary")!);
      openSteps(card, ["Read ×2", "Edit", "Bash"]);
    }
    for (const card of [native, agy]) {
      const edit = stepByTool(card, "Edit");
      expect(labels(edit)).toEqual(["Input", "Diff", "Output"]);
      expect(diffLines(edit)).toHaveLength(2);
      expect(stepByTool(card, "Bash").querySelectorAll("pre")[1]!.textContent).toContain("\n      Tests  7 passed (7)");
      expect(thoughtRows(card)[0]!.open).toBe(true);
    }
    expect(structure(jobRail(agy))).toBe(structure(jobRail(native)));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (shotDirectory) for (const progress of view.container.querySelectorAll<HTMLElement>(".process-job-subagent-progress")) {
      for (let clipped: HTMLElement | null = progress; clipped && clipped !== view.container; clipped = clipped.parentElement) {
        clipped.style.maxHeight = "none"; clipped.style.height = "auto"; clipped.style.overflow = "visible";
      }
    }
    if (width >= 900) await capture(`${name}-thoughts-job-light`, view.container.firstElementChild!);
    else for (const [card, harness] of [[native, "native"], [agy, "antigravity"]] as const) await capture(`${name}-thoughts-job-${harness}`, card);
  });

  it("reads the same in the dark scheme: a live and a settled thought, a diff and output on both card types", async () => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await commands.emulateColorScheme("dark");
    await page.viewport(1_440, 1_900);
    const view = render(sideBySide(1_440, subagent(thoughtfulChat("native", true)), dock(thoughtfulJob("antigravity", true))));
    for (const card of view.container.querySelectorAll<HTMLDetailsElement>("details.activity-row.is-subagent")) card.open = true;
    for (const card of screen.getAllByRole("group", { name: /background job running/u })) card.setAttribute("open", "");
    for (const thought of thoughtRows(view.container).filter((row) => !row.open)) await userEvent.click(thought.querySelector("summary")!);
    openSteps(view.container, ["Read ×2", "Edit", "Bash"]);
    expect(thoughtRows(view.container).every((row) => row.open)).toBe(true);
    if (shotDirectory) for (const progress of view.container.querySelectorAll<HTMLElement>(".process-job-subagent-progress")) {
      for (let clipped: HTMLElement | null = progress; clipped && clipped !== view.container; clipped = clipped.parentElement) {
        clipped.style.maxHeight = "none"; clipped.style.height = "auto"; clipped.style.overflow = "visible";
      }
    }
    await capture("1440-thoughts-dark", view.container.firstElementChild!);
  });

  it("opens and closes a thought from the keyboard like any activity row, and never announces it as it streams", async () => {
    const view = render(subagent(thoughtfulChat("antigravity", true)));
    view.container.querySelector<HTMLDetailsElement>("details.activity-row.is-subagent")!.open = true;
    const [settled, live] = thoughtRows(view.container);
    const summary = settled!.querySelector("summary")!;
    summary.focus();
    expect(document.activeElement).toBe(summary);
    await userEvent.keyboard("{Enter}");
    expect(settled!.open).toBe(true);
    await userEvent.keyboard("{Enter}");
    expect(settled!.open).toBe(false);
    // Closing a live thought by hand holds through its updates; it is a disclosure, not a live region.
    live!.querySelector("summary")!.focus();
    await userEvent.keyboard("{Enter}");
    view.rerender(subagent({ ...thoughtfulChat("antigravity", true), thoughts: [thoughtfulChat("antigravity", true).thoughts[0],
      { id: "thought-report", afterTools: 6, revision: 9, text: `${LIVE_THOUGHT}, and the tide module keeps its own rounding.`, status: "running" }] }));
    expect(thoughtRows(view.container)[1]).toBe(live);
    expect(live!.open).toBe(false);
    expect(view.container.querySelector("[aria-live], [role=status], [role=log]")).toBeNull();
  });

  it("keeps the newest text of a long live thought in view until the reader scrolls up in it", async () => {
    await page.viewport(1_440, 1_000);
    const long = (lines: number) => Array.from({ length: lines }, (_, index) => `Line ${String(index + 1)} of the synthetic working-out.`).join("\n");
    const part = (text: string) => ({ ...thoughtfulChat("native", true), thoughts: [{ id: "long", afterTools: 6, revision: text.length, text, status: "running" }] });
    const view = render(subagent(part(long(30))));
    view.container.querySelector<HTMLDetailsElement>("details.activity-row.is-subagent")!.open = true;
    view.rerender(subagent(part(long(31))));
    const body = view.container.querySelector<HTMLElement>(".activity-thought.is-bounded")!;
    const atBottom = () => body.scrollHeight - body.scrollTop - body.clientHeight <= 2;
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    expect(atBottom()).toBe(true);
    view.rerender(subagent(part(long(40))));
    expect(atBottom()).toBe(true);
    body.scrollTop = 0;
    body.dispatchEvent(new Event("scroll"));
    view.rerender(subagent(part(long(48))));
    expect(body.scrollTop).toBe(0);
  });

  it("shows a live thought's newest text when its folded card is opened, with no further update", async () => {
    await page.viewport(1_440, 1_000);
    const text = Array.from({ length: 40 }, (_, index) => `Line ${String(index + 1)} of the synthetic working-out.`).join("\n");
    const view = render(<div data-testid="pane" style={{ display: "none" }}>
      {subagent({ ...thoughtfulChat("native", true), thoughts: [{ id: "long", afterTools: 6, revision: 2, text, status: "running" }] })}</div>);
    const body = view.container.querySelector<HTMLElement>(".activity-thought.is-bounded")!;
    const atNewest = () => body.scrollHeight > body.clientHeight && body.scrollHeight - body.scrollTop - body.clientHeight <= 2;
    // Folded, and in a pane that is not laid out at all (a hidden panel), so nothing could be measured on arrival.
    const card = view.container.querySelector<HTMLDetailsElement>("details.activity-row.is-subagent")!;
    expect(card.open).toBe(false);
    screen.getByTestId("pane").style.display = "block";
    card.open = true;
    await expect.poll(atNewest).toBe(true);
  });

  it("follows a job's live thought when a newer revision replaces it with text of the same length", async () => {
    await page.viewport(1_440, 1_000);
    const job = thoughtfulJob("native", true);
    const progress = (revision: number, text: string) => ({ ...job.subagentProgress!, revision: 11, thoughts: [job.subagentProgress!.thoughts![0]!,
      { id: "thought-report", afterTools: 6, revision, text, status: "running" as const }] });
    const card = (revision: number, text: string) => <div className="process-job-stack-item"><ProcessJobSubagentProgress progress={progress(revision, text)} open /></div>;
    // A base poll advanced the job to revision 11 with the earlier snapshot; the activity read for 11 brings a newer one.
    const flat = "Checking the tide module and its rounding. ".repeat(8);
    const view = render(card(3, flat));
    const region = screen.getByRole("region", { name: "Subagent progress" });
    const atBottom = () => region.scrollHeight - region.scrollTop - region.clientHeight <= 2;
    expect(atBottom()).toBe(true);
    const taller = flat.slice(0, -40).replaceAll(". ", ".\n\n").padEnd(flat.length, ".");
    expect(taller.length).toBe(flat.length);
    view.rerender(card(4, taller));
    expect(region.scrollHeight).toBeGreaterThan(region.clientHeight);
    expect(atBottom()).toBe(true);
  });

  it("follows a job's live thought as its text grows, and leaves a reader who scrolled up where they are", async () => {
    await page.viewport(1_440, 1_000);
    const job = thoughtfulJob("native", true);
    const progress = (text: string) => ({ ...job.subagentProgress!, thoughts: [job.subagentProgress!.thoughts![0]!,
      { id: "thought-report", afterTools: 6, revision: 4, text, status: "running" as const }] });
    const card = (text: string) => <div className="process-job-stack-item"><ProcessJobSubagentProgress progress={progress(text)} open /></div>;
    const view = render(card("Checking the tide module."));
    const region = screen.getByRole("region", { name: "Subagent progress" });
    const atBottom = () => region.scrollHeight - region.scrollTop - region.clientHeight <= 2;
    expect(region.scrollHeight).toBeGreaterThan(region.clientHeight);
    expect(atBottom()).toBe(true);
    // The same revision with more text: a thought streams between progress revisions.
    view.rerender(card(`Checking the tide module.\n\n${"It rounds to the nearest day already. ".repeat(12)}`));
    expect(atBottom()).toBe(true);
    region.scrollTop = 0;
    region.dispatchEvent(new Event("scroll"));
    view.rerender(card(`Checking the tide module.\n\n${"It rounds to the nearest day already. ".repeat(20)}`));
    expect(region.scrollTop).toBe(0);
  });
});

describe("a step's detail in every state, on every harness and both cards", () => {
  const ERROR = "ENOENT: no such file or directory, open 'schedule/missing.ts'";
  const chat = (harness: "native" | "antigravity") => {
    const agy = harness === "antigravity";
    return { ...chatSubagent(harness, "running"), calls: [
      { toolCallId: `${harness}-missing`, toolName: "Read", args: agy ? "schedule/missing.ts" : { file_path: "schedule/missing.ts" }, result: ERROR, status: "failed", executionMs: 3 },
      { toolCallId: `${harness}-tests`, toolName: "Bash", args: agy ? "pnpm test -- frost" : { command: "pnpm test -- frost" }, status: "running" },
    ] };
  };
  const job = (harness: "native" | "antigravity") => {
    const base = parityJob(harness, false);
    const recent = [
      { id: "j-missing", toolName: "Read", argsSummary: "schedule/missing.ts", resultPreview: ERROR, status: "failed" as const, executionMs: 3 },
      { id: "j-tests", toolName: "Bash", argsSummary: "pnpm test -- frost", workdir: "/synthetic/garden", status: "running" as const },
    ];
    return { ...base, jobId: `states-${harness}`, subagentProgress: { ...base.subagentProgress!, toolCalls: 2, failedCalls: 1, recent, thoughts: [] } };
  };

  it.each([{ name: "1440", width: 1_440 }, { name: "390", width: 390 }])
  ("shows a running step's command at once and a failed step's input and error, the same on both harnesses at $name px", async ({ name, width }) => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, width >= 900 ? 1_000 : 2_000);
    const view = render(sideBySide(width, <>{subagent(chat("native"))}{dock(job("native"))}</>, <>{subagent(chat("antigravity"))}{dock(job("antigravity"))}</>));
    for (const card of screen.getAllByRole("group", { name: /background job/u })) card.setAttribute("open", "");
    openAll(view.container);
    const [native, agy] = [screen.getByRole("region", { name: "Native model" }), screen.getByRole("region", { name: "Antigravity model" })];
    for (const card of [native, agy]) {
      for (const steps of [transcriptRail(card), jobRail(card)]) {
        const running = stepByTool(steps, "Bash"), failed = stepByTool(steps, "Read");
        // The command is on the row and in the step while it runs; no output is claimed yet.
        expect(running.querySelector(".activity-step-summary")!.textContent).toContain("pnpm test -- frost");
        expect(labels(running)).toEqual(["Input"]);
        expect(running.querySelector("pre")!.textContent).toBe("pnpm test -- frost");
        // A failure keeps what it was asked and what went wrong.
        expect(labels(failed)).toEqual(["Input", "Error"]);
        expect([...failed.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual(["schedule/missing.ts", ERROR]);
        expect(failed.querySelector(".failed-tag")!.textContent).toBe("failed");
      }
    }
    expect([...agy.querySelectorAll(".activity-step")].map(structure)).toEqual([...native.querySelectorAll(".activity-step")].map(structure));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    // Evidence frame only: unclip each rail so every expanded step is in one picture (on screen it scrolls).
    if (shotDirectory) for (const progress of view.container.querySelectorAll<HTMLElement>(".process-job-subagent-progress")) {
      for (let clipped: HTMLElement | null = progress; clipped && clipped !== view.container; clipped = clipped.parentElement) {
        clipped.style.maxHeight = "none"; clipped.style.height = "auto"; clipped.style.overflow = "visible";
      }
    }
    if (width >= 900) await capture(`${name}-step-states`, view.container.firstElementChild!);
    else for (const [card, harness] of [[native, "native"], [agy, "antigravity"]] as const) await capture(`${name}-step-states-${harness}`, card);
  });
});

describe("a rich job card through base refreshes and a pruned activity window, on every harness", () => {
  const ERROR = "ENOENT: no such file or directory, open 'schedule/missing.ts'";
  type Step = NonNullable<Extract<ProcessJobProjection, { kind: "internal" }>["subagentProgress"]>["recent"][number];
  // One admission per harness: every snapshot is the same job, so the card merges them.
  const admitted = { native: parityJob("native", false), antigravity: parityJob("antigravity", false) };
  const snapshot = (harness: "native" | "antigravity", revision: number, recent: Step[], extra: Record<string, unknown> = {}) => {
    const base = admitted[harness];
    return { ...base, jobId: `refresh-${harness}`, subagentProgress: { ...base.subagentProgress!, revision, toolCalls: recent.length,
      failedCalls: recent.filter((step) => step.status === "failed").length, recent, ...extra } };
  };
  const rich = (harness: "native" | "antigravity") => snapshot(harness, 10, [
    { id: "missing", toolName: "Read", status: "failed", argsSummary: "schedule/missing.ts", resultPreview: ERROR, executionMs: 3 },
    { id: "listing", toolName: "Bash", status: "complete", argsSummary: "ls schedule", resultPreview: "frost.ts\ncalendar.ts", executionMs: 9 },
    { id: "edit", toolName: "Edit", status: "complete", argsSummary: "schedule/frost.ts", resultPreview: "Updated", diffExcerpt: "- floor\n+ nearest", executionMs: 20 },
    { id: "tests", toolName: "Bash", status: "running", argsSummary: "pnpm test -- frost", workdir: "/synthetic/garden" },
  ], { thoughts: [{ id: "live", afterTools: 4, revision: 1, text: "Waiting for the frost tests.", status: "running" }] });
  // The base poll: the same rows with no operator detail, the command step under its generic name, and one more step.
  const base = (harness: "native" | "antigravity") => snapshot(harness, 11, [
    { id: "missing", toolName: "Read", status: "failed", executionMs: 3 },
    { id: "listing", toolName: "Activity", status: "complete", executionMs: 9 },
    { id: "edit", toolName: "Edit", status: "complete", executionMs: 20 },
    { id: "tests", toolName: "Bash", status: "running" },
    { id: "grep", toolName: "Grep", status: "running" },
  ]);
  // A later activity read that pruned the Edit's detail to fit: authoritative, so the card shows what it holds.
  const pruned = (harness: "native" | "antigravity") => snapshot(harness, 12, [
    { id: "missing", toolName: "Read", status: "failed", argsSummary: "schedule/missing.ts", resultPreview: ERROR, executionMs: 3 },
    { id: "listing", toolName: "Bash", status: "complete", argsSummary: "ls schedule", resultPreview: "frost.ts\ncalendar.ts", executionMs: 9 },
    { id: "edit", toolName: "Edit", status: "complete", executionMs: 20 },
    { id: "tests", toolName: "Bash", status: "running", argsSummary: "pnpm test -- frost", workdir: "/synthetic/garden" },
    { id: "grep", toolName: "Grep", status: "running", argsSummary: "roundToDay" },
  ], { thoughts: [{ id: "live", afterTools: 4, revision: 2, text: "Waiting for the frost tests.", status: "complete" }] });
  const frame = (make: (harness: "native" | "antigravity") => ProcessJobProjection) => <RouteCapabilitiesProvider agent={null} catalogByProvider={PARITY_CATALOG}>
    <section aria-label="Native model">{dock(make("native"))}</section><section aria-label="Antigravity model">{dock(make("antigravity"))}</section>
  </RouteCapabilitiesProvider>;
  const cards = () => [screen.getByRole("region", { name: "Native model" }), screen.getByRole("region", { name: "Antigravity model" })];
  const tools = (card: Element) => rail(jobRail(card));
  const steps = (card: Element) => [...jobRail(card).querySelectorAll<HTMLElement>(".activity-step")];
  const open = (root: Element) => { for (const group of root.querySelectorAll("[role=group]")) group.setAttribute("open", ""); for (const step of root.querySelectorAll<HTMLDetailsElement>("details.activity-step")) step.open = true; };

  it("keeps each step's name, command, error, output and diff through a base poll, seals the live thought, and then takes the pruned window as it is", () => {
    const view = render(frame(rich));
    open(view.container);
    for (const card of cards()) expect(tools(card)).toEqual(["Read", "Bash", "Edit", "Bash", "thought: Waiting for the frost te"]);

    view.rerender(frame(base));
    open(view.container);
    for (const card of cards()) {
      // The generic name never replaces the operator's, so the two Bash steps do not regroup or change.
      expect(tools(card)).toEqual(["Read", "Bash", "Edit", "Bash", "thought: Waiting for the frost te", "Grep"]);
      const [missing, listing, edit, tests] = steps(card);
      expect(labels(missing!)).toEqual(["Input", "Error"]);
      expect([...missing!.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual(["schedule/missing.ts", ERROR]);
      expect([...listing!.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual(["ls schedule", "frost.ts\ncalendar.ts"]);
      expect(labels(edit!)).toEqual(["Input", "Diff", "Output"]);
      expect(tests!.querySelector(".activity-step-summary")!.textContent).toContain("pnpm test -- frost");
      expect(labels(tests!)).toEqual(["Input"]);
      // The child started another tool: the thought it was in has ended.
      const thought = card.querySelector<HTMLDetailsElement>("details.activity-row.is-thinking")!;
      expect(thought.open).toBe(false);
      expect(thought).not.toHaveClass("is-running");
    }

    view.rerender(frame(pruned));
    open(view.container);
    for (const card of cards()) {
      const edit = steps(card)[2]!;
      expect(labels(edit)).toEqual([]);
      expect(edit).toHaveTextContent("No input or output was shared.");
      expect(edit.querySelector(".activity-diff")).toBeNull();
      expect(labels(steps(card)[0]!)).toEqual(["Input", "Error"]);
    }
    const [native, agy] = cards();
    expect(structure(jobRail(agy!))).toBe(structure(jobRail(native!)));
  });
});

describe("host-shaped input on a phone-width card", () => {
  const PATH = "garden/schedules/northern-region/zone-seven-b/frost-dates/rounding.ts";
  const ERROR = "EACCES: permission check failed for garden/locked.ts";
  const calls = [
    { toolCallId: "h-edit", toolName: "Edit", args: `${PATH}\nreplace_all=true`, result: "Updated 2 occurrences", diffExcerpt: "- floor\n+ nearest", status: "complete", executionMs: 20 },
    { toolCallId: "h-grep", toolName: "Grep", args: "export class\npath=lib", result: "lib/frost.ts:3:export class FrostTable {", status: "complete", executionMs: 30 },
    { toolCallId: "h-read", toolName: "Read", args: "garden/locked.ts", result: ERROR, status: "failed", executionMs: 2 },
    { toolCallId: "h-bash", toolName: "Bash", args: "pnpm test\ntimeout=30000", status: "running" },
  ];
  const job = () => {
    const base = parityJob("antigravity", false);
    return { ...base, jobId: "host-shaped", subagentProgress: { ...base.subagentProgress!, toolCalls: 4, failedCalls: 1, thoughts: [], recent: [
      { id: "j-edit", toolName: "Edit", argsSummary: `${PATH}\nreplace_all=true`, resultPreview: "Updated 2 occurrences", diffExcerpt: "- floor\n+ nearest", status: "complete" as const, executionMs: 20 },
      { id: "j-grep", toolName: "Grep", argsSummary: "export class\npath=lib", resultPreview: "lib/frost.ts:3:export class FrostTable {", status: "complete" as const, executionMs: 30 },
      { id: "j-read", toolName: "Read", argsSummary: "garden/locked.ts", resultPreview: ERROR, status: "failed" as const, executionMs: 2 },
      { id: "j-bash", toolName: "Bash", argsSummary: "pnpm test\ntimeout=30000", workdir: "/synthetic/garden", status: "running" as const },
    ] } };
  };

  it("summarizes by the primary value, keeps the original input below, and reaches the whole Edit path beside its diff", async () => {
    if (shotDirectory) await commands.prepareCapabilityScreenshots(true);
    await page.viewport(390, 2_000);
    // Both cards are an Antigravity child's, so the frame names the card, not the harness.
    const view = render(<RouteCapabilitiesProvider agent={null} catalogByProvider={PARITY_CATALOG}><div style={{ display: "grid", gap: 20, padding: 20, width: 390,
      boxSizing: "border-box", background: "var(--app-bg)", color: "var(--text)" }}>
      <section aria-label="Transcript card"><p className="settings-row-note">Synthetic fixture · transcript card</p>{subagent({ ...chatSubagent("antigravity", "running"), calls })}</section>
      <section aria-label="Background card"><p className="settings-row-note">Synthetic fixture · background card</p>{dock(job())}</section>
    </div></RouteCapabilitiesProvider>);
    for (const card of screen.getAllByRole("group", { name: /background job/u })) card.setAttribute("open", "");
    openAll(view.container);
    for (const steps of [transcriptRail(view.container), jobRail(view.container)]) {
      const step = (tool: string) => stepByTool(steps, tool);
      expect(step("Grep").querySelector(".activity-step-summary")!.textContent).toBe("export class");
      expect(step("Bash").querySelector(".activity-step-summary")!.textContent).toContain("pnpm test");
      expect(step("Bash").querySelector(".activity-step-summary")!.textContent).not.toContain("timeout");
      expect(step("Grep").querySelector("pre")!.textContent).toBe("export class\npath=lib");
      expect(step("Bash").querySelector("pre")!.textContent).toBe("pnpm test\ntimeout=30000");
      expect(labels(step("Read"))).toEqual(["Input", "Error"]);
      // The row clips the path at this width; the expanded body has all of it, wrapped, and the change beside it.
      const edit = step("Edit");
      const summary = edit.querySelector<HTMLElement>(".activity-step-summary")!;
      // Clipped by the column (transcript) or shortened to fit (job row): either way the row cannot show it all.
      expect(summary.scrollWidth > summary.clientWidth || summary.textContent !== PATH).toBe(true);
      expect(labels(edit)).toEqual(["Input", "Diff", "Output"]);
      const input = edit.querySelector<HTMLElement>("pre")!;
      expect(input.textContent).toBe(`${PATH}\nreplace_all=true`);
      expect(input.scrollWidth).toBeLessThanOrEqual(input.clientWidth + 1);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    if (shotDirectory) for (const progress of view.container.querySelectorAll<HTMLElement>(".process-job-subagent-progress")) {
      for (let clipped: HTMLElement | null = progress; clipped && clipped !== view.container; clipped = clipped.parentElement) {
        clipped.style.maxHeight = "none"; clipped.style.height = "auto"; clipped.style.overflow = "visible";
      }
    }
    await capture("390-host-inputs", view.container.firstElementChild!);
  });
});

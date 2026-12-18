import type { ComponentProps, ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { backgroundSubagentJob } from "../test/background-subagent-fixtures";
import { chatSubagent, PARITY_CATALOG, parityJob, producerChat, producerJob, TASK } from "../test/subagent-parity-fixture";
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

declare module "@vitest/browser/context" {
  interface BrowserCommands { emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>; parkPointer(): Promise<void>; prepareCapabilityScreenshots(unscaled?: boolean): Promise<void> }
}

/** Opt-in evidence: `VITE_SUBAGENT_PARITY_SHOTS=<absolute dir>` writes the card shots. Synthetic data only. */
const shotDirectory = import.meta.env.VITE_SUBAGENT_PARITY_SHOTS as string | undefined;
const capture = async (name: string, element: Element): Promise<void> => {
  if (!shotDirectory) return;
  await commands.parkPointer();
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
      // The Edit's change as the same diff, from a native Edit's old and new text or an Antigravity excerpt.
      const edit = stepByTool(card, "Edit");
      expect(labels(edit)).toEqual(["Diff"]);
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
    expect(labels(stepByTool(agy.querySelector(".activity-row")!, "Edit"))).toEqual(["Diff"]);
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
    expect(stepByTool(progress, "Edit")).toHaveTextContent("No preview is shared for a failed step.");
    expect(stepByTool(progress, "WebFetch")).toHaveTextContent("No input or output was shared for this step.");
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

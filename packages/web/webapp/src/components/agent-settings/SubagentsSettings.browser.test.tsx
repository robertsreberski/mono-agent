import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, parseSettingsV2PreviewInput, type SettingsV2BackgroundProjection, type SettingsV2Field, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Value } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../../api";
import { CapabilityBrowserPreview } from "../../test/CapabilityBrowserPreview";
import { capabilityActions, capabilitySnapshot } from "../../test/capability-fixtures";
import { fixtureSettings } from "../../test/agent-settings-fixture";
import "../../styles.css";

declare module "@vitest/browser/context" { interface BrowserCommands { parkPointer(): Promise<void>; prepareCapabilityScreenshots(unscaled?: boolean): Promise<void> } }
vi.mock("../../console-store", async () => import("../../test/capability-console-store"));

// Simulated state "atlas-fictional": a fictional agent named Atlas with twelve
// fictional profiles, two model choices, shared profile settings, background
// work saved off, a fresh tool policy and no sandbox block. No real data.
const baseline = fixtureSettings();
const shots = import.meta.env.VITE_SUBAGENTS_SHOTS as string | undefined;
const v = (value: unknown) => ({ state: "value", value }) as SettingsV2Value;
const handle = (n: number) => n.toString(16).padStart(64, "0");
const names: readonly [string, string, string?][] = [
  ["reviewer", "Checks a finished draft for mistakes before it is sent.", "fable"],
  ["researcher", "Finds and cites reliable sources for a question."],
  ["planner", "Breaks a large request into ordered steps.", "sprint"],
  ["editor", "Tightens wording and fixes tone."],
  ["translator", "Translates replies, keeping names and units.", "morgan:mini"],
  ["summarizer", "Summarizes long threads into a short brief."],
  ["scheduler", "Proposes meeting times from a calendar export."],
  ["archivist", "Files finished work into the right folder."],
  ["tester", "Runs the test suite and reports failures."],
  ["designer", "Sketches layout options for a page."],
  ["analyst", "Reads spreadsheets and explains the numbers."],
  ["courier", "Prepares a handoff note for another agent."],
];
const profiles = names.map(([name, description, model], i) => ({ handle: handle(i + 1), cells: {
  name, description, ...(i % 3 === 1 ? { promptPath: `prompts/${name}.md` } : { prompt: { bytes: 600 + i * 137, digest: "d".repeat(12) } }),
  ...(model ? { model } : {}), ...(i === 1 ? { allowedTools: ["Read", "Grep", "WebFetch"], timeoutMs: 1_800_000 } : {}), ...(i === 3 ? { disallowedTools: ["WebFetch"] } : {}),
} }));
const background = (patch: Partial<SettingsV2BackgroundProjection> = {}): SettingsV2BackgroundProjection => ({ support: "supported",
  saved: { enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 },
  protection: { required: false, retainedRoots: 0 }, defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 },
  loaded: { state: "off", enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false }, ...patch });
const saved: Partial<Record<SettingsV2Field, SettingsV2Value>> = {
  "subagents.enabled": v(true),
  "subagents.definitions": v(profiles),
  "subagents.models": v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, { handle: handle(91), cells: { name: "sprint", model: "harbor:deep" } }]),
  "subagents.definitions.defaults.model": v("fable"),
  "subagents.definitions.defaults.allowedTools": v(["Read", "Grep", "Glob", "WebFetch", "WebSearch", "Bash"]),
  "subagents.definitions.defaults.disallowedTools": v(["Exec"]),
  "tools.allowedTools": v(["*"]),
};
function fixture(group: SettingsV2Group, jobs = background(), extra: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}): SettingsV2Snapshot {
  return { version: 2, process: baseline.process, revision: baseline.revision, group, undo: "requires-v2-review",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: extra[id] ?? saved[id] ?? { state: "unset" } })),
    knownTools: ["Read", "Grep", "Glob", "Bash", "Exec", "WebFetch", "WebSearch", "Agent", "AgentManage"], callableTools: ["Read"], toolEvidence: "policy", peers: [], mcpServers: [{ name: "harbor-docs", transport: "stdio" }],
    ...(group === "helpers" ? { background: jobs } : {}),
    ...(group === "sandbox" ? { sandbox: { configured: "omitted" as const, effective: "off" as const, network: "all" as const, fallback: "fail-closed" as const, retainedJobs: 0 } } : {}) };
}
const groups: SettingsV2Group[] = ["delegation", "tools", "sandbox", "helpers"];
function mock(read: (group: SettingsV2Group) => Promise<SettingsV2Snapshot> = async (group) => fixture(group)) {
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  return vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => read(group));
}
afterEach(async () => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null); });
async function open(width: number, height: number, settingsGroups = groups) {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, height);
  await commands.emulateColorScheme("light");
  await commands.emulateReducedMotion("reduce");
  render(<CapabilityBrowserPreview width={width} editable initialLeaf="subagents" settingsGroups={settingsGroups} />);
  await screen.findByRole("heading", { name: "Profiles" });
}
const coarse = () => matchMedia("(pointer: coarse)").matches;
async function shot(name: string, width: number) {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const pane = document.querySelector(".settings-content");
  if (pane) expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth + 1);
  if (shots && (width === 390) === coarse()) { await commands.parkPointer(); await page.screenshot({ path: `${shots}/${width}-subagents-${name}.png` }); }
}

it.each([[1440, 1200], [390, 1400]] as const)("shows a compact summary, searchable profiles and New profile above the fold at %ipx", async (width, height) => {
  mock();
  await open(width, height);
  const summary = screen.getByRole("region", { name: "At a glance" });
  expect(within(summary).getByText("Up to 5 while a reply waits")).toBeVisible();
  expect(within(summary).getByText(/Limited by helpers at once per reply \(5\)/u)).toBeVisible();
  expect(within(summary).getByText("Up to 4 hours")).toBeVisible();
  expect(within(summary).getByText("No sandbox configured")).toBeVisible();
  const create = screen.getByRole("button", { name: "New profile" });
  expect(create.getBoundingClientRect().bottom).toBeLessThan(width === 390 ? 844 : 900);
  expect(create).toHaveClass("is-primary");
  const list = screen.getByRole("list", { name: "Profiles" });
  expect(within(list).getAllByRole("button")).toHaveLength(12);
  expect(within(list).getByRole("button", { name: /reviewer/u })).toHaveTextContent("fable");
  expect(within(list).getByRole("button", { name: /researcher/u })).toHaveTextContent("Own");
  // Saved instructions are never shown, only their size.
  expect(list.textContent).not.toMatch(/digest|dddd/u);
  // Disclosures stay closed: one summary, one list, then progressive detail.
  expect([...document.querySelectorAll<HTMLDetailsElement>(".sa-sections > details")].map((d) => [d.querySelector("summary")?.firstChild?.nextSibling?.textContent, d.open]))
    .toEqual([["Background and limits", false], ["Shared profile settings", false], ["Model choices", false], ["What helpers inherit", false]]);
  await shot("overview", width);
  const search = screen.getByRole("searchbox", { name: "Search profiles" });
  await userEvent.type(search, "trans");
  expect(within(list).getAllByRole("button")).toHaveLength(1);
  await userEvent.clear(search);
  await userEvent.type(search, "zzz");
  expect(within(list).getByText(/No profile matches/u)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Why?" }));
  const why = screen.getByRole("region", { name: "What limits helpers at once" });
  expect(within(why).getByText(/configured ceiling, not a promise of free slots/u)).toBeVisible();
});

it.each([[1440, 1100], [390, 844]] as const)("edits a profile in an accessible sheet, keeps the draft, and returns focus at %ipx", async (width, height) => {
  mock();
  await open(width, height);
  const row = screen.getByRole("button", { name: /^reviewer/u });
  await userEvent.click(row);
  const dialog = await screen.findByRole("dialog", { name: "reviewer" });
  await waitFor(() => expect(within(dialog).getByRole("heading", { name: "reviewer" })).toHaveFocus());
  const rect = dialog.getBoundingClientRect();
  if (width === 390) expect([rect.left, rect.width]).toEqual([0, 390]);
  else expect(rect.width).toBe(560);
  expect(within(dialog).getByText("Fixed after the first save.", { exact: false })).toBeVisible();
  const instructions = within(dialog).getByRole("textbox", { name: "Instructions" });
  expect(instructions).toHaveValue("");
  expect(instructions).toHaveAttribute("placeholder", "Saved instructions are hidden. Enter text to replace them.");
  expect(within(dialog).getByText(/600 bytes saved/u)).toBeVisible();
  expect(within(dialog).getByRole("combobox", { name: "Model" })).toHaveValue("choice:fable");
  // Effective tools mark the shared source and the agent-wide block.
  const tools = within(dialog).getByLabelText("Tools this helper can use");
  expect(tools).toHaveTextContent("Bash");
  fireEvent.change(within(dialog).getByLabelText("When to use"), { target: { value: "Checks a finished draft and lists each mistake with a fix." } });
  fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
  // Keyboard stays inside the dialog.
  for (let i = 0; i < 25; i += 1) await userEvent.tab();
  expect(dialog.contains(document.activeElement)).toBe(true);
  await shot("profile-sheet", width);
  if (width === 390) {
    // Browser Back closes the sheet before leaving the page.
    window.history.back();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "Profiles" })).toBeVisible();
  } else {
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  }
  await waitFor(() => expect(screen.getByRole("button", { name: /^reviewer/u })).toHaveFocus());
  expect(screen.getByRole("button", { name: /^reviewer/u })).toHaveTextContent("Edited");
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toHaveTextContent("1 unsaved change");
  // Removing a saved profile offers Restore until saved.
  await userEvent.click(screen.getByRole("button", { name: /^planner/u }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "planner" })).getByRole("button", { name: "Remove profile" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
  expect(await screen.findByRole("button", { name: /^planner/u })).toBeVisible();
});

it.each([[1440, 1500], [390, 1700]] as const)("sets up eight background helpers for four hours each and reviews every shared effect at %ipx", async (width, height) => {
  mock();
  let reviewed: ReturnType<typeof parseSettingsV2PreviewInput> | undefined;
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const input = parseSettingsV2PreviewInput(raw);
    reviewed = input;
    return { version: 2, process: input.process, revision: input.revision, kind: "ready", intent: "edit", expiresAt: new Date(Date.now() + 300_000).toISOString(), receipt: "a".repeat(64),
      issues: [], warnings: [], basicIssues: [], basicChanges: [],
      effects: [{ code: "delegation-expanded" }, { code: "background-enabled", channel: "helpers" }, { code: "background-capacity-expanded", channel: "helpers" }, { code: "background-protection-required", channel: "helpers" }],
      changes: [{ field: "subagents.maxConcurrent", before: { state: "unset" }, after: v(8) }, { field: "processJobs.enabled", before: { state: "unset" }, after: v(true) },
        { field: "processJobs.maxActivePerConversation", before: { state: "unset" }, after: v(8) }] };
  });
  await open(width, height);
  const disclosure = document.getElementById("subagents-background")!.closest("details")!;
  fireEvent.click(disclosure.querySelector("summary")!);
  const setup = within(disclosure);
  expect(setup.getByRole("combobox", { name: "At once" })).toHaveValue("8");
  expect(setup.getByRole("combobox", { name: "Each run up to" })).toHaveValue("14400000");
  const lines = setup.getByRole("list", { name: "Changes setup drafts" });
  expect(within(lines).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Helpers at once per reply5→8", "Background workOff→On", "Background work per conversation4→8"]);
  expect(setup.getByText(/researcher keeps its own 30 minutes per run/u)).toBeVisible();
  expect(setup.getByText("Loaded at start")).toBeVisible();
  // The tile summary for the four shared limits names the binding one only after drafting.
  disclosure.scrollIntoView({ block: "start" });
  await shot("setup", width);
  fireEvent.click(setup.getByRole("button", { name: "Draft 3 changes" }));
  expect(setup.getByText(/Drafted\. Review changes below/u)).toBeVisible();
  expect(screen.getByRole("region", { name: "At a glance" })).toHaveTextContent("Up to 8 in the background");
  expect(screen.getByRole("region", { name: "At a glance" })).toHaveTextContent("Native sandbox required");
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const review = await screen.findByRole("dialog", { name: "Review 3 changes" });
  expect(reviewed?.groups).toContain("helpers");
  expect(reviewed?.intent).toMatchObject({ kind: "edit", edits: expect.arrayContaining([{ kind: "set", field: "processJobs.enabled", value: true }]) });
  for (const text of [/keep running after a reply/u, /More background work can run at once/u, /need native protection/u]) expect(within(review).getAllByText(text).length).toBeGreaterThan(0);
  expect(within(review).getAllByText("Background work").length).toBeGreaterThan(0);
  await shot("review", width);
});

it("keeps background and shared settings read-only for an earlier agent, and pauses profile edits when the shared read fails", async () => {
  mock();
  await open(1440, 1000, ["delegation", "tools", "sandbox"]);
  expect(screen.getByText(/doesn’t offer shared profile settings or background work/u)).toBeVisible();
  cleanup();
  mock(async (group) => { if (group === "helpers") throw new Error("fictional failure"); return fixture(group); });
  await open(1440, 1000);
  expect(await screen.findByText("Shared profile settings couldn’t be read.")).toBeVisible();
  expect(screen.getByRole("button", { name: "New profile" })).toBeDisabled();
});

it("shows unprotected job storage as a warning from the saved posture, never as live readiness", async () => {
  mock(async (group) => fixture(group, background({ saved: { enabled: true, maxActivePerConversation: 8, maxConcurrent: 8, unprotectedState: true, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 },
    loaded: { state: "running", enabled: true, maxActivePerConversation: 8, maxConcurrent: 8, unprotectedState: true } }), { "processJobs.enabled": v(true), "processJobs.maxActivePerConversation": v(8) }));
  await open(1440, 1000);
  const summary = screen.getByRole("region", { name: "At a glance" });
  expect(within(summary).getByText("Unprotected job storage")).toBeVisible();
  expect(within(summary).getByText("Up to 5 in the background")).toBeVisible();
  expect(summary.textContent).not.toMatch(/ready|available now/iu);
});

it("links Capabilities to Subagents instead of a second editor", async () => {
  mock();
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(1440, 1000);
  render(<CapabilityBrowserPreview width={1440} editable initialLeaf="capabilities" settingsGroups={groups} />);
  await screen.findByText("What Atlas can do and how it is configured.");
  const group = document.getElementById("capability-group-delegation-background") as HTMLDetailsElement;
  if (!group.open) group.querySelector("summary")!.click();
  const node = document.getElementById("capability-subagents") as HTMLDetailsElement;
  await waitFor(() => expect(node.querySelector("summary")).toHaveTextContent("12 profiles"));
  node.querySelector("summary")!.click();
  await waitFor(() => expect(within(node).getByRole("link", { name: "Open Subagents" })).toBeVisible());
  expect(within(node).queryByRole("button", { name: "Add profile" })).not.toBeInTheDocument();
});

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { parseSettingsV2PreviewInput } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../../api";
import { CapabilityBrowserPreview } from "../../test/CapabilityBrowserPreview";
import { lateFrames } from "../../test/late-frames";
import { tabInModal } from "../../test/modal-focus";
import { background, baseline, fixture, groups, handle, mock, v } from "../../test/subagents-settings-fixture";
import "../../styles.css";

declare module "@vitest/browser/context" { interface BrowserCommands { parkPointer(): Promise<void>; prepareCapabilityScreenshots(unscaled?: boolean): Promise<void>; emulateForcedColors(value: "active" | "none" | null): Promise<void> } }
vi.mock("../../console-store", async () => import("../../test/capability-console-store"));

const shots = import.meta.env.VITE_SUBAGENTS_SHOTS as string | undefined;
afterEach(async () => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null); await commands.emulateForcedColors(null); });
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
  expect(within(summary).getByText("Up to 5 per reply")).toBeVisible();
  expect(within(summary).getByText(/No background subagents: background work is off/u)).toBeVisible();
  expect(within(summary).getByText(/Inline subagents on · persistent on/u)).toBeVisible();
  expect(within(summary).getByText("Up to 4 hours")).toBeVisible();
  expect(within(summary).getByText("No sandbox set, as saved")).toBeVisible();
  const create = screen.getByRole("button", { name: "New profile" });
  expect(create.getBoundingClientRect().bottom).toBeLessThan(width === 390 ? 844 : 900);
  expect(create).toHaveClass("is-primary");
  const list = screen.getByRole("list", { name: "Profiles" });
  expect(within(list).getAllByRole("button")).toHaveLength(12);
  expect(within(list).getByRole("button", { name: /reviewer/u })).toHaveTextContent("fable");
  // Facts mark only what a profile sets itself.
  expect(within(list).getByRole("button", { name: /researcher/u }).querySelector(".sa-fact.is-own")).toHaveTextContent("3 tools");
  expect(within(list).getByRole("button", { name: /editor/u }).querySelector(".sa-fact.is-own")).toBeNull();
  // Saved instructions are never shown, only their size.
  expect(list.textContent).not.toMatch(/digest|dddd/u);
  // Disclosures stay closed: one summary, one list, then progressive detail.
  expect([...document.querySelectorAll<HTMLDetailsElement>(".sa-sections > details")].map((d) => [d.querySelector("summary")?.firstChild?.nextSibling?.textContent, d.open]))
    .toEqual([["Background and limits", false], ["Shared profile settings", false], ["Approved models", false], ["What subagents inherit", false]]);
  await shot("overview", width);
  const search = screen.getByRole("searchbox", { name: "Search profiles" });
  await userEvent.type(search, "trans");
  expect(within(list).getAllByRole("button")).toHaveLength(1);
  await userEvent.clear(search);
  await userEvent.type(search, "zzz");
  expect(within(list).getByText(/No profile matches/u)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Why?" }));
  const why = screen.getByRole("region", { name: "What limits subagents at once" });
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
  // One model list, no mode menu. Its saved default is a row of its own that says the agent may still pick another
  // native choice; the same alias below is what limits it to that model.
  expect(within(dialog).queryByRole("combobox", { name: "Model" })).toBeNull();
  expect(dialog.querySelector<HTMLInputElement>("[data-pick='@plain'] input")).toBeChecked();
  expect(dialog.querySelector("[data-pick='@plain']")).toHaveTextContent(/default only; Atlas may pick another approved native model per call/u);
  expect(dialog.querySelector<HTMLInputElement>("[data-pick='fable'] input")).not.toBeChecked();
  expect(dialog.querySelector<HTMLInputElement>("[data-pick='@shared'] input")).not.toBeChecked();
  // Effective tools mark the shared source and the agent-wide block.
  const tools = within(dialog).getByLabelText("Tools this subagent can use");
  expect(tools).toHaveTextContent("Bash");
  fireEvent.change(within(dialog).getByLabelText("When to use"), { target: { value: "Checks a finished draft and lists each mistake with a fix." } });
  fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
  // Keyboard stays inside the dialog.
  for (let i = 0; i < 25; i += 1) await tabInModal(dialog);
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

it.each([[1440, 1500], [390, 1700]] as const)("sets up eight background subagents for four hours each and reviews every shared effect at %ipx", async (width, height) => {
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
  // The setup is one step from the summary, before the profile list.
  const shortcut = screen.getByRole("button", { name: "Set up background…" });
  expect(shortcut.compareDocumentPosition(screen.getByRole("list", { name: "Profiles" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await userEvent.click(shortcut);
  const disclosure = document.getElementById("subagents-background")!.closest("details")!;
  expect(disclosure.open).toBe(true);
  const setup = within(disclosure);
  await waitFor(() => expect(setup.getByRole("combobox", { name: "Room for" })).toHaveFocus());
  expect(setup.getByRole("combobox", { name: "Room for" })).toHaveValue("8");
  expect(setup.getByText(/Room for is a target, not a cap/u)).toBeVisible();
  expect(setup.getByRole("combobox", { name: "Each run up to" })).toHaveValue("14400000");
  const lines = setup.getByRole("list", { name: "Changes setup drafts" });
  expect(within(lines).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Subagents at once per reply5→8", "Background workOff→On", "Background work per conversation4→8"]);
  expect(setup.getByText(/researcher keeps its own 30 minutes per run/u)).toBeVisible();
  expect(setup.getByText("Loaded at start")).toBeVisible();
  // The tile summary for the four shared limits names the binding one only after drafting.
  disclosure.scrollIntoView({ block: "start" });
  await shot("setup", width);
  fireEvent.click(setup.getByRole("button", { name: "Draft 3 changes" }));
  expect(setup.getByText(/Drafted\. Review changes below/u)).toBeVisible();
  expect(screen.getByRole("region", { name: "At a glance" })).toHaveTextContent("Up to 8 in the background");
  // A draft is never shown as saved protection.
  expect(screen.getByRole("region", { name: "At a glance" })).toHaveTextContent("No sandbox set, as saved");
  expect(screen.getByRole("region", { name: "At a glance" })).toHaveTextContent("Your unsaved changes may change this");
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

it("guides rather than overwrites persistent subagents turned off, and lets delegation be turned off", async () => {
  mock(async (group) => fixture(group, background({ saved: { enabled: true, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 } }),
    { "subagents.instances.enabled": v(false), "processJobs.enabled": v(true) }));
  await open(1440, 1100);
  const summary = screen.getByRole("region", { name: "At a glance" });
  expect(within(summary).getByText("Up to 5 per reply")).toBeVisible();
  expect(within(summary).getByText(/No background subagents: persistent subagents are off/u)).toBeVisible();
  expect(within(summary).getByText(/Inline subagents on · persistent off/u)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
  const setup = within(document.getElementById("subagents-background")!.closest("details")!);
  const blockers = setup.getByRole("list", { name: "What stops setup" });
  expect(blockers).toHaveTextContent("Persistent subagents are off, as set");
  expect(setup.queryByRole("button", { name: /^Draft/u })).toBeNull();
  // Nothing is drafted until the user chooses the separate fix.
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  await userEvent.click(within(blockers).getByRole("button", { name: "Turn on persistent subagents" }));
  expect(setup.queryByRole("list", { name: "What stops setup" })).toBeNull();
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toHaveTextContent("1 unsaved change");
  expect(setup.getByRole("button", { name: "Draft 2 changes" })).toBeVisible();
  // Delegation can be turned off and back.
  await userEvent.click(within(summary).getByRole("button", { name: "Turn off" }));
  expect(within(summary).getByText("None")).toBeVisible();
  expect(within(summary).getByText("Draft")).toBeVisible();
  await userEvent.click(within(summary).getByRole("button", { name: "Revert" }));
  expect(within(summary).queryByText("Draft")).toBeNull();
});

it("tells no Agent (nothing starts) from no AgentManage (one-off subagents only), and claims nothing from an unreadable block list", async () => {
  const openInherit = () => { const details = [...document.querySelectorAll<HTMLDetailsElement>(".sa-sections > details")].find((d) => d.textContent?.includes("What subagents inherit"))!; details.open = true; return within(details); };
  mock(async (group) => fixture(group, background(), { "tools.disallowedTools": v(["AgentManage"]) }));
  await open(1440, 1100);
  let summary = within(screen.getByRole("region", { name: "At a glance" }));
  expect(summary.getByText("Up to 5 per reply")).toBeVisible();
  expect(summary.getByText(/Inline subagents on · persistent blocked \(AgentManage is blocked: only one-off subagents run, while the reply waits\)/u)).toBeVisible();
  expect(openInherit().getByText(/Configured, but not offered now: persistent subagents can’t run/u)).toBeVisible();
  // The profile sheet shows AskParent as configured but not usable.
  await userEvent.click(screen.getByRole("button", { name: /reviewer/u }));
  const sheet = await screen.findByRole("dialog", { name: "reviewer" });
  expect(within(sheet).getByText("persistent subagents can’t run now")).toBeVisible();
  cleanup();
  mock(async (group) => fixture(group, background(), { "tools.allowedTools": v(["Read", "AgentManage"]) }));
  await open(1440, 1100);
  summary = within(screen.getByRole("region", { name: "At a glance" }));
  expect(summary.getByText("None")).toBeVisible();
  expect(summary.getByText("Can’t start")).toBeVisible();
  expect(summary.getByText("Turned on, but no subagent can start: Agent isn’t on the tool list for Atlas.")).toBeVisible();
  expect(summary.getByText("Atlas’s tool list doesn’t allow Agent, so no subagent can start.")).toBeVisible();
  expect(document.getElementById("subagents-background")).toHaveTextContent("No subagent can start");
  cleanup();
  mock(async (group) => fixture(group, background(), { "tools.disallowedTools": { state: "oversized", count: 300 } }));
  await open(1440, 1100);
  summary = within(screen.getByRole("region", { name: "At a glance" }));
  expect(summary.getByText("Not known")).toBeVisible();
  expect(summary.queryByText(/per reply|in the background/u)).toBeNull();
  expect(openInherit().getByText(/Couldn’t be read here, so nothing is assumed/u)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
  const setup = within(document.getElementById("subagents-background")!.closest("details")!);
  expect(setup.getByRole("list", { name: "What stops setup" })).toHaveTextContent("tool policy couldn’t be read");
  expect(setup.queryByRole("button", { name: /^Draft/u })).toBeNull();
});

it("names what still limits setup instead of claiming success, and tells saved from drafted values", async () => {
  const ready = { "subagents.maxConcurrent": v(8), "processJobs.enabled": v(true), "processJobs.maxActivePerConversation": v(8) };
  const jobs = background({ saved: { enabled: true, maxActivePerConversation: 8, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 } });
  const setupOf = async () => { await userEvent.click(screen.getByRole("button", { name: "Set up background…" })); return within(document.getElementById("subagents-background")!.closest("details")!); };
  mock(async (group) => fixture(group, jobs, ready));
  await open(1440, 1100);
  let setup = await setupOf();
  expect(setup.getByRole("status", { name: "Setup result" })).toHaveTextContent("Saved settings already allow room for 8 at once, 4 hours per run.");
  cleanup();
  mock(async (group) => fixture(group, jobs, { ...ready, "subagents.maxPerTurn": v(2) }));
  await open(1440, 1100);
  setup = await setupOf();
  expect(setup.getByRole("status", { name: "Setup result" })).toHaveTextContent("Saved settings allow up to 2 at once, not 8 for 4 hours.");
  expect(setup.getByRole("status", { name: "Setup result" })).toHaveTextContent(/Starts per reply is 2/u);
  expect(setup.queryByText(/already allow/u)).toBeNull();
  cleanup();
  mock(async (group) => fixture(group, background({ saved: { ...jobs.saved!, maxRuntimeMs: 1_800_000 } }), ready));
  await open(1440, 1100);
  setup = await setupOf();
  expect(setup.getByRole("status", { name: "Setup result" })).toHaveTextContent(/Saved settings allow up to 8 at once, about .+ per run, not 8 for 4 hours\./u);
  cleanup();
  // Values only the draft supplies are never called saved.
  mock();
  await open(1440, 1100);
  expect(document.getElementById("subagents-background")).toHaveTextContent("Background off");
  setup = await setupOf();
  for (const field of ["subagents.maxConcurrent", "processJobs.maxActivePerConversation"]) {
    const input = document.getElementById(`subagent-setting-${field}-input`) as HTMLInputElement;
    await userEvent.clear(input); await userEvent.type(input, "8");
  }
  await userEvent.click(setup.getByRole("checkbox", { name: "Background work" }));
  expect(setup.getByRole("status", { name: "Setup result" })).toHaveTextContent("Your unsaved changes already allow room for 8 at once, 4 hours per run. Save them for this to apply.");
});

it("keeps model choice context, order and picker keyboard control, and reviews them", async () => {
  mock();
  let reviewed: ReturnType<typeof parseSettingsV2PreviewInput> | undefined;
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    reviewed = parseSettingsV2PreviewInput(raw);
    return { version: 2, process: reviewed.process, revision: reviewed.revision, kind: "blocked", intent: "edit", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] };
  });
  await open(1440, 1100);
  const details = document.getElementById("subagents-models")!.closest("details")!;
  fireEvent.click(details.querySelector("summary")!);
  const models = within(details);
  expect(models.getByText(/each with a short alias Atlas is offered\. The order here is only the file’s order/u)).toBeVisible();
  // A used choice can't be removed.
  expect(models.getByRole("button", { name: "Remove fable" })).toBeDisabled();
  expect(models.getByRole("button", { name: "Move fable up" })).toBeDisabled();
  fireEvent.change(models.getByRole("combobox", { name: "Context for sprint" }), { target: { value: "true" } });
  await userEvent.click(models.getByRole("button", { name: "Move sprint up" }));
  await waitFor(() => expect(models.getByRole("button", { name: "Move sprint up" })).toBeDisabled());
  expect([...details.querySelectorAll(".sa-choice-name")].map((node) => node.textContent)).toEqual(["sprint", "fable"]);
  const picker = models.getByRole("button", { name: "Model for fable" });
  await userEvent.click(picker);
  const search = await screen.findByRole("combobox", { name: "Search models" });
  search.focus();
  await closePicker(picker);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(reviewed).toBeDefined());
  expect(reviewed!.intent).toMatchObject({ kind: "edit", edits: [{ kind: "rows", field: "subagents.models", rows: [{ handle: handle(91), cells: { context1M: true } }, { handle: handle(90), cells: {} }] }] });
});

it("keeps the instruction byte limit, inherited limits, duration units and the inline ceiling's ineffective entries", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.inline.allowedTools": v(["Read", "Agent", "TelegramSendFile"]) }));
  await open(1440, 1100);
  // Global limits: change the unit, a value and back to the default.
  await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
  const limits = within(document.getElementById("subagents-background")!.closest("details")!);
  const time = limits.getByLabelText("Time per run");
  expect(time).toHaveAttribute("placeholder", "4");
  fireEvent.change(limits.getByRole("combobox", { name: "Time per run unit" }), { target: { value: "minutes" } });
  expect(time).toHaveAttribute("placeholder", "240");
  fireEvent.change(time, { target: { value: "90" } });
  fireEvent.blur(time);
  expect(time).toHaveValue("90");
  fireEvent.change(limits.getByRole("spinbutton", { name: "Model turns per run" }), { target: { value: "50" } });
  fireEvent.click(limits.getByText("Inline subagents", { selector: "summary" }));
  expect(limits.getByRole("button", { name: "Remove Agent, configured but ineffective" })).toBeVisible();
  expect(limits.getByRole("button", { name: "Remove TelegramSendFile, configured but ineffective" })).toBeVisible();
  expect(within(limits.getByRole("combobox", { name: "Add a tool" })).queryByRole("option", { name: "AgentManage" })).toBeNull();
  // A profile inherits the drafted limits.
  await userEvent.click(screen.getByRole("button", { name: /^editor/u }));
  const dialog = await screen.findByRole("dialog", { name: "editor" });
  expect(within(dialog).getByText(/Uses Atlas’s time per run: 1 hour 30 minutes\./u)).toBeVisible();
  expect(within(dialog).getByRole("spinbutton", { name: "Model turns" })).toHaveAttribute("placeholder", "50");
  const prompt = within(dialog).getByRole("textbox", { name: "Instructions" });
  fireEvent.change(prompt, { target: { value: "界".repeat(2_736) } });
  expect(prompt).toHaveValue("");
  fireEvent.change(prompt, { target: { value: "界".repeat(2_730) } });
  expect(within(dialog).getByText(/8,190 of 8,192 bytes/u)).toBeVisible();
  // Profile tools never offer what no subagent may have.
  fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
  const add = within(dialog).getAllByRole("combobox", { name: "Add a tool" })[0]!;
  expect(within(add).queryByRole("option", { name: "Agent" })).toBeNull();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("locks shared settings, model choices and activation that depend on unreadable profiles", async () => {
  mock(async (group) => {
    const snapshot = fixture(group, background(), { "subagents.enabled": v(false) });
    return { ...snapshot, fields: snapshot.fields.map((field) => field.id === "subagents.definitions" ? { id: field.id, saved: { state: "invalid" as const }, unavailable: { code: "opaque-value" as const } } : field) };
  });
  await open(1440, 1000);
  expect(screen.getByText(/The saved profiles can’t be shown safely here/u)).toBeVisible();
  expect(screen.getByRole("button", { name: "New profile" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Turn on delegation…" })).toBeDisabled();
  fireEvent.click(document.getElementById("subagents-shared")!);
  expect(screen.getByRole("combobox", { name: "Model" })).toBeDisabled();
  fireEvent.click(document.getElementById("subagents-models")!);
  expect(screen.getByRole("button", { name: "Add approved model" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
  expect(screen.getByRole("list", { name: "What stops setup" })).toHaveTextContent("The saved profiles can’t be read here");
});

// ---- One model list for every profile: native and Antigravity model choices, ticked; truthful rows for anything else ----
type Cells = Record<string, unknown>;
const rowsOf = (value: ReturnType<typeof v>) => "value" in value ? value.value as readonly { handle: string; cells: Cells }[] : [];
const unsetDefaults = { "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } } as const;
const antigravityRows = v([
  { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity.", prompt: { bytes: 900, digest: "d".repeat(12) },
    model: "@antigravity-cli", antigravityModel: "example-model-1", antigravityMode: "accept-edits", effort: "high" } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } },
]);
const cliModels = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } },
  { handle: handle(92), cells: { name: "hydrogen-low", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" } },
  { handle: handle(93), cells: { name: "hydrogen-medium", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen-medium" } }]);
const cliProfiles = v([
  { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity.", prompt: { bytes: 900, digest: "d".repeat(12) }, model: "@antigravity-cli", antigravityDefault: "hydrogen-low" } },
  { handle: handle(43), cells: { name: "quick-reader", description: "Reads fictional notes quickly.", prompt: { bytes: 400, digest: "d".repeat(12) }, model: "@antigravity-cli",
    antigravityMode: "read-only", antigravityChoices: ["hydrogen-medium"] } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } }]);
const hydrogenEfforts = ["low", "medium", "high", "xhigh"].map((effort) => `${effort}=gemini-4-hydrogen-${effort}`);
const hydrogenRow = { handle: handle(92), cells: { name: "hydrogen", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen", antigravityEfforts: hydrogenEfforts, label: "Gemini 4 Hydrogen" } };
const mixedModels = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow,
  { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } },
  { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
const sharingProfiles = v([
  { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity.", prompt: { bytes: 900, digest: "d".repeat(12) }, model: "@antigravity-cli", antigravityDefault: "hydrogen", effort: "high" } },
  { handle: handle(43), cells: { name: "quick-reader", description: "Reads fictional notes quickly.", prompt: { bytes: 400, digest: "d".repeat(12) }, model: "@antigravity-cli",
    antigravityMode: "read-only", antigravityChoices: ["hydrogen"], effort: "low" } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) }, model: "sprint" } }]);
// Listed by this agent's own process: an answer from another process is never shown as its models.
const listing = { version: 2, process: baseline.process, status: "ok", checkedAt: "2026-01-02T03:04:05.000Z",
  models: [...["low", "medium", "high", "xhigh"].map((effort) => ({ id: `gemini-4-hydrogen-${effort}` })), { id: "example-model-1" },
    { id: "example-nova-low", label: "Example Nova (low)" }, { id: "example-nova-high", label: "Example Nova (high)" }] };
const reviewing = () => {
  const seen: { intent?: { edits: { field: string; rows: { handle?: string; cells: Record<string, unknown> }[] }[] } } = {};
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const reviewed = parseSettingsV2PreviewInput(raw);
    seen.intent = reviewed.intent as unknown as NonNullable<typeof seen.intent>;
    return { version: 2, process: reviewed.process, revision: reviewed.revision, kind: "blocked", intent: "edit", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] };
  });
  return seen;
};
const modelChoices = () => {
  const details = [...document.querySelectorAll<HTMLDetailsElement>(".sa-sections > details")].find((d) => d.textContent?.includes("Approved models"))!;
  details.open = true;
  return { details, section: within(details), list: details.querySelector<HTMLOListElement>(".sa-model-list")! };
};
const sourceOption = (name: string) => within(screen.getByRole("radiogroup", { name: "Source" })).getByRole("radio", { name });
/** Escape closes the open model picker: the next step starts once it has left the page and given focus back to its trigger. */
const closePicker = async (trigger: HTMLElement) => {
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(document.querySelector("[data-slot='model-selector-content']")).toBeNull());
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(trigger).toHaveFocus();
};
const options = () => [...document.querySelectorAll<HTMLElement>("[data-slot='model-selector-item']")].map((item) => [item.querySelector(".model-selector__item-name")?.textContent, item.getAttribute("aria-disabled") === "true"]);
const roleModels = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow,
  { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } },
  { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
const roleProfiles = v([
  { handle: handle(40), cells: { name: "mixed-reviewer", description: "Reviews a fictional change natively or in Antigravity.", prompt: { bytes: 700, digest: "d".repeat(12) },
    model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint", shareWithAntigravity: true, antigravityMode: "read-only", effort: "high",
    allowedTools: ["Read", "Grep"], maxTurns: 12 } },
  { handle: handle(43), cells: { name: "external-only", description: "Reads fictional notes in Antigravity.", prompt: { bytes: 400, digest: "d".repeat(12) },
    model: "@choices", modelChoices: ["hydrogen", "example"], defaultModel: "hydrogen", shareWithAntigravity: true, effort: "low" } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) }, model: "sprint" } }]);
const roleFixture = (extra: Record<string, unknown> = {}) => async (group: Parameters<typeof fixture>[0]) => fixture(group, background(), { "subagents.definitions": roleProfiles,
  "subagents.models": roleModels, ...unsetDefaults, ...extra });
/** A row of a profile's model list by its key: a choice's alias, or `@shared`, `@direct`, `@pin`, `@later`, `@missing-…`. */
const pick = (dialog: HTMLElement, key: string) => dialog.querySelector<HTMLInputElement>(`[data-pick='${key}'] input`)!;
/** Each row: key, first line, second line, ticked, Antigravity badge. */
const listed = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLElement>(".sa-pick-row")].map((row) => [row.dataset.pick, row.querySelector(".sa-pick-text > span")!.textContent,
  row.querySelector(".sa-pick-text > small")?.textContent ?? "", row.querySelector("input")!.checked, row.querySelector(".sa-pick-source")?.textContent ?? null]);
const ticked = (dialog: HTMLElement) => listed(dialog).filter(([, , , checked]) => checked).map(([key]) => key);
const openProfile = async (name: string) => { await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`, "u") })); return screen.findByRole("dialog", { name }); };
const done = async (dialog: HTMLElement) => { await userEvent.click(within(dialog).getByRole("button", { name: "Done" })); await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument()); };
const reviewedRows = async (seen: ReturnType<typeof reviewing>) => {
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  return seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows;
};
const order = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

it.each([[1440, 1700], [390, 2000]] as const)("shows one model list for new, single and several-model profiles, alias first with the model under it and a quiet Antigravity badge, and no mode menu, at %ipx", async (width, height) => {
  mock(roleFixture());
  await open(width, height);
  const row = screen.getByRole("button", { name: /^mixed-reviewer/u });
  expect(row).toHaveTextContent("2 models · sprint");
  expect(row).toHaveTextContent("Native + Antigravity");
  expect(row).toHaveTextContent("Read only");
  expect(document.body).not.toHaveTextContent(/Antigravity CLI/u);
  await shot("roles-list", width);
  let dialog = await openProfile("mixed-reviewer");
  // No mode menu, no second list, no separate sharing checkbox: the ticked models are the whole model setting.
  expect(within(dialog).queryByRole("combobox", { name: "Model" })).toBeNull();
  expect(within(dialog).queryByRole("checkbox", { name: /Share this|sharing/u })).toBeNull();
  expect(dialog).not.toHaveTextContent(/Antigravity CLI|Several model choices|Specific model|All approved/u);
  expect(within(dialog).getAllByRole("group", { name: "Models" })).toHaveLength(1);
  // Alias first, the model's own name (or exact ID) under it, like native; only Antigravity rows carry the badge.
  expect(listed(dialog)).toEqual([
    ["@shared", "Atlas’s model", "Not set here · the agent’s own model", false, null],
    ["fable", "fable", expect.any(String), false, null],
    ["hydrogen", "hydrogen", "Gemini 4 Hydrogen", true, "Antigravity"],
    ["sprint", "sprint", expect.any(String), true, null],
    ["example", "example", "example-model-1", false, "Antigravity"]]);
  expect(dialog.querySelector("[data-pick='sprint'] .settings-chip")).toHaveTextContent("Default");
  // The default and effort are separate profile settings below the list, alias first.
  const defaults = within(dialog).getByRole("combobox", { name: "Default model" });
  expect(defaults).toHaveValue("sprint");
  expect([...defaults.querySelectorAll("option")].map((option) => option.textContent)).toEqual([expect.stringMatching(/^sprint · /u), "hydrogen · Gemini 4 Hydrogen · Antigravity"]);
  expect(order(within(dialog).getByRole("group", { name: "Models" }), defaults)).toBe(true);
  expect(order(defaults, within(dialog).getByRole("combobox", { name: "Effort" }))).toBe(true);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("high");
  // A short disclosure at the point of choice: telemetry off is not "nothing leaves".
  expect(within(dialog).getByText(/Google receives each task, any handoff and eligible files in the working folder, even with telemetry off/u)).toBeVisible();
  // Switching wording that says what happens, without jargon.
  expect(within(dialog).getByText(/Moving between a native and an Antigravity model starts a fresh session/u)).toBeVisible();
  expect(dialog).not.toHaveTextContent(/same source/u);
  // Two separate permission panels, external first.
  expect(within(dialog).getByRole("heading", { name: "Antigravity turns" })).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(12);
  const more = within(dialog).getByText("What else applies on these turns", { selector: "summary" }).closest("details")!;
  expect(more.open).toBe(false);
  expect(more).toHaveTextContent(/telemetry turned off/u);
  // Each row is a whole touch target, and its words wrap rather than being cut off.
  for (const pickRow of dialog.querySelectorAll<HTMLElement>(".sa-pick-row")) {
    expect(pickRow.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    for (const text of pickRow.querySelectorAll<HTMLElement>(".sa-pick-text > *")) expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth + 1);
  }
  document.getElementById(within(dialog).getByRole("group", { name: "Models" }).getAttribute("aria-labelledby")!)!.scrollIntoView({ block: "start" });
  await shot("roles-profile", width);
  await commands.emulateColorScheme("dark");
  await shot("roles-profile-dark", width);
  await commands.emulateColorScheme("light");
  within(dialog).getByRole("heading", { name: "Antigravity turns" }).scrollIntoView({ block: "start" });
  await shot("roles-permissions", width);
  // Default to the external model: effort narrows to what it supports and the saved one still fits.
  fireEvent.change(defaults, { target: { value: "hydrogen" } });
  expect([...within(dialog).getByRole("combobox", { name: "Effort" }).querySelectorAll("option")].map((option) => option.value)).toEqual(["", "low", "medium", "high", "xhigh"]);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).not.toHaveAttribute("aria-invalid");
  await done(dialog);
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toHaveTextContent("1 unsaved change");
  // A saved default (the plain form): its own truthful row, never claimed as "only this model".
  dialog = await openProfile("reviewer");
  expect(ticked(dialog)).toEqual(["@plain"]);
  expect(within(dialog).getByText(/This is a default only: Atlas may pick another approved native model per call/u)).toBeVisible();
  expect(within(dialog).queryByRole("combobox", { name: "Default model" })).toBeNull();
  expect(within(dialog).queryByRole("heading", { name: "Antigravity turns" })).toBeNull();
  document.getElementById(within(dialog).getByRole("group", { name: "Models" }).getAttribute("aria-labelledby")!)!.scrollIntoView({ block: "start" });
  await shot("plain-default", width);
  await done(dialog);
  // A new profile: the same list, reading the shared model until a choice is ticked.
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(ticked(dialog)).toEqual(["@shared"]);
  expect(pick(dialog, "@shared")).toBeDisabled();
  expect(within(dialog).queryByRole("combobox", { name: "Default model" })).toBeNull();
  document.getElementById(within(dialog).getByRole("group", { name: "Models" }).getAttribute("aria-labelledby")!)!.scrollIntoView({ block: "start" });
  await shot("new-profile-models", width);
});

it("makes ticking an Antigravity model the opt-in, clears it with the model, and grants nothing by opening, unrelated edits or closing", async () => {
  mock(roleFixture());
  const seen = reviewing();
  await open(1440, 1500);
  // Opened and closed: nothing is drafted.
  let dialog = await openProfile("reviewer");
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  dialog = await openProfile("reviewer");
  fireEvent.change(within(dialog).getByLabelText("When to use"), { target: { value: "Checks a fictional draft." } });
  // Ticked: a role of exactly both, the model it ran stays the default, Auto with its honest limits.
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(ticked(dialog)).toEqual(["hydrogen", "sprint"]);
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  expect(within(dialog).getByText(/can approve commands and work outside the working folder/u)).toBeVisible();
  expect(within(dialog).queryByRole("alert")).toBeNull();
  // Unticked again: limited to its one model now, which is its own default, stated rather than offered as a menu.
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(within(dialog).queryByRole("heading", { name: "Antigravity turns" })).toBeNull();
  expect(ticked(dialog)).toEqual(["sprint"]);
  expect(within(dialog).getByText(/^Its only model · sprint/u)).toBeVisible();
  expect(within(dialog).queryByRole("combobox", { name: "Default model" })).toBeNull();
  await done(dialog);
  // Reopened: another Antigravity model, then the native one dropped. Native tools and turns step aside, the opt-in stays.
  dialog = await openProfile("reviewer");
  await userEvent.click(pick(dialog, "example"));
  await userEvent.click(pick(dialog, "sprint"));
  expect(within(dialog).queryByLabelText("Model turns")).toBeNull();
  expect(pick(dialog, "example")).toBeDisabled();
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(41))!.cells).toEqual({ description: "Checks a fictional draft.", model: "@choices", modelChoices: ["example"], shareWithAntigravity: true });
  // Nothing else gained sharing on the way.
  expect(rows.filter((entry) => entry.handle !== handle(41)).map((entry) => entry.cells)).toEqual([{}, {}]);
});

it("keeps a saved role's sharing through native changes, clears it with its last Antigravity model, and only a new tick brings it back, across closing", async () => {
  mock(roleFixture());
  const seen = reviewing();
  await open(1440, 1500);
  let dialog = await openProfile("mixed-reviewer");
  // Without its native model: native tools and turns step aside; the sole external model is the implicit default.
  await userEvent.click(pick(dialog, "sprint"));
  expect(within(dialog).queryByRole("heading", { name: /Native turns/u })).toBeNull();
  expect(within(dialog).getByText(/^Its only model · hydrogen · Gemini 4 Hydrogen · Antigravity$/u)).toBeVisible();
  expect(within(dialog).queryByRole("combobox", { name: "Default model" })).toBeNull();
  // The last model can't be unticked: a profile never runs "no model".
  expect(pick(dialog, "hydrogen")).toBeDisabled();
  // Back with it: its tools and turns come back exactly.
  await userEvent.click(pick(dialog, "sprint"));
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(12);
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  // Its last Antigravity model unticked: external turns and their mode go with it.
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(within(dialog).queryByRole("heading", { name: "Antigravity turns" })).toBeNull();
  expect(dialog).not.toHaveTextContent(/Google isn’t allowed/u);
  await done(dialog);
  // Ticking a different Antigravity model later is the new opt-in; its exact mode comes back, never a guessed Auto.
  dialog = await openProfile("mixed-reviewer");
  await userEvent.click(pick(dialog, "example"));
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(40))!.cells).toEqual({ modelChoices: ["sprint", "example"] });
});

it("asks to confirm a role saved with Antigravity models but without sharing, instead of granting it by an unrelated edit", async () => {
  const unconfirmed = v([{ ...rowsOf(roleProfiles)[0]!, cells: { ...rowsOf(roleProfiles)[0]!.cells, shareWithAntigravity: undefined } }]);
  mock(roleFixture({ "subagents.definitions": unconfirmed }));
  const seen = reviewing();
  await open(1440, 1500);
  const dialog = await openProfile("mixed-reviewer");
  expect(within(dialog).getByRole("alert")).toHaveTextContent(/Google isn’t allowed to handle this role’s Antigravity turns yet/u);
  // A native model ticked is no grant.
  await userEvent.click(pick(dialog, "fable"));
  expect(within(dialog).getByRole("alert")).toBeVisible();
  await userEvent.click(within(dialog).getByRole("button", { name: "Allow Google to handle them" }));
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await done(dialog);
  expect((await reviewedRows(seen))[0]!.cells).toEqual({ modelChoices: ["sprint", "hydrogen", "fable"], shareWithAntigravity: true });
});

it("keeps an earlier Antigravity-only profile in its format until a native model is ticked, with its pin, later approvals and default as truthful rows", async () => {
  const rows = v([...rowsOf(cliProfiles), { handle: handle(44), cells: { name: "pinned-reader", description: "Reads with one fictional model.", prompt: { bytes: 300, digest: "d".repeat(12) },
    model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": rows, "subagents.models": cliModels, ...unsetDefaults }));
  const seen = reviewing();
  await open(1440, 1500);
  expect(screen.getByRole("button", { name: /^pinned-reader/u })).toHaveTextContent("Antigravity · example-model-1");
  // Pinned: one truthful row with the exact ID; the approved models are there to tick.
  let dialog = await openProfile("pinned-reader");
  expect(listed(dialog)).toEqual([
    ["@shared", "Atlas’s model", "Not set here · the agent’s own model", false, null],
    ["@pin", "example-model-1", "Exact Antigravity model ID, pinned for every run · earlier format", true, "Antigravity"],
    ["fable", "fable", expect.any(String), false, null],
    ["hydrogen-low", "hydrogen-low", "Gemini 4 Hydrogen (low)", false, "Antigravity"],
    ["hydrogen-medium", "hydrogen-medium", "gemini-4-hydrogen-medium", false, "Antigravity"]]);
  expect(within(dialog).getByRole("heading", { name: "Tools and permissions" })).toBeVisible();
  within(dialog).getByRole("group", { name: "Models" }).scrollIntoView({ block: "center" });
  await shot("legacy-pin", 1440);
  // Ticking an approved model keeps the earlier format; the pin stays offered as saved.
  await userEvent.click(pick(dialog, "hydrogen-low"));
  expect(ticked(dialog)).toEqual(["hydrogen-low"]);
  expect(within(dialog).getByText(/^Its only model · hydrogen-low/u)).toBeVisible();
  // Back to the pin: exactly as saved, nothing drafted.
  await userEvent.click(pick(dialog, "@pin"));
  expect(ticked(dialog)).toEqual(["@pin"]);
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // Every approved model, including later ones: each approved model ticked, plus a row that says so.
  dialog = await openProfile("gemini-builder");
  expect(ticked(dialog)).toEqual(["@later", "hydrogen-low", "hydrogen-medium"]);
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen-low");
  within(dialog).getByRole("group", { name: "Models" }).scrollIntoView({ block: "center" });
  await shot("legacy-later", 1440);
  // Unticking later approvals narrows to today's two; it never widens.
  await userEvent.click(pick(dialog, "@later"));
  expect(ticked(dialog)).toEqual(["hydrogen-low", "hydrogen-medium"]);
  // With one of today's models unticked, later approvals can't be added: that would also allow the unticked one.
  await userEvent.click(pick(dialog, "hydrogen-medium"));
  expect(pick(dialog, "@later")).toBeDisabled();
  expect(dialog.querySelector("[data-pick='@later']")).toHaveAttribute("title", "Tick every Antigravity model first: this adds only models approved later.");
  await userEvent.click(pick(dialog, "hydrogen-medium"));
  expect(pick(dialog, "@later")).toBeEnabled();
  await done(dialog);
  // A subset: a native model makes it a role, but handoffs between native and Antigravity turns are new, so that waits for a deliberate confirmation.
  dialog = await openProfile("quick-reader");
  expect(ticked(dialog)).toEqual(["hydrogen-medium"]);
  expect(pick(dialog, "@later")).toBeDisabled();
  await userEvent.click(pick(dialog, "fable"));
  expect(within(dialog).getByRole("heading", { name: "Antigravity turns" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen-medium");
  expect(within(dialog).getByRole("alert")).toHaveTextContent(/With a native model, Atlas can hand work between native and Antigravity turns, sending handoffs to Google/u);
  within(dialog).getByRole("alert").scrollIntoView({ block: "center" });
  await shot("legacy-conversion", 1440);
  await userEvent.click(within(dialog).getByRole("button", { name: "Allow Google to handle them" }));
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await done(dialog);
  expect((await reviewedRows(seen)).map((entry) => entry.cells)).toEqual([
    { antigravityChoices: ["hydrogen-low", "hydrogen-medium"] },
    { model: "@choices", antigravityChoices: null, modelChoices: ["hydrogen-medium", "fable"], defaultModel: "hydrogen-medium", shareWithAntigravity: true },
    {}, {}]);
});

it("brings back a saved 'every approved model' only as what it is, never by a later-approvals tick that widens a subset", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": cliProfiles, "subagents.models": cliModels, ...unsetDefaults }));
  const seen = reviewing();
  await open(1440, 1500);
  const dialog = await openProfile("gemini-builder");
  // Turned into a role, the saved setting is offered back under its accurate name: today's models and later ones.
  await userEvent.click(pick(dialog, "fable"));
  expect(dialog.querySelector("[data-pick='@later']")).toHaveTextContent("Every approved Antigravity model, now and laterAs saved: all 2 approved today and any approved later · earlier format");
  await userEvent.click(pick(dialog, "@later"));
  expect(ticked(dialog)).toEqual(["@later", "hydrogen-low", "hydrogen-medium"]);
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // Nothing drafted, nothing to review.
  expect(seen.intent).toBeUndefined();
});

it("limits a saved default to its one model on request, and keeps a role reduced to one model limited to it, in the Review payload", async () => {
  mock(roleFixture());
  const seen = reviewing();
  await open(1440, 1500);
  let dialog = await openProfile("reviewer");
  // Ticking the alias the saved default names: only that model now, no second model needed.
  await userEvent.click(pick(dialog, "sprint"));
  expect(ticked(dialog)).toEqual(["sprint"]);
  expect(dialog.querySelector("[data-pick='@plain']")).toHaveTextContent(/default only/u);
  expect(pick(dialog, "@plain")).not.toBeChecked();
  expect(within(dialog).getByText(/^Its only model · sprint/u)).toBeVisible();
  await done(dialog);
  // A two-model role reduced to one in the draft stays limited to it; it never falls back to an overridable default.
  dialog = await openProfile("mixed-reviewer");
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(ticked(dialog)).toEqual(["sprint"]);
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(41))!.cells).toEqual({ model: "@choices", modelChoices: ["sprint"] });
  expect(rows.find((entry) => entry.handle === handle(40))!.cells).toEqual({ modelChoices: ["sprint"], shareWithAntigravity: null, antigravityMode: null });
});

it("shows a specific model and the shared model as truthful rows, replaces them only when a choice is ticked, and goes back exactly", async () => {
  mock();
  await open(1440, 1300);
  let dialog = await openProfile("translator");
  expect(ticked(dialog)).toEqual(["@direct"]);
  expect(dialog.querySelector("[data-pick='@direct']")).toHaveTextContent(/morgan:mini · specific model, not an approved model/u);
  await userEvent.click(pick(dialog, "sprint"));
  expect(ticked(dialog)).toEqual(["sprint"]);
  await userEvent.click(pick(dialog, "@direct"));
  expect(ticked(dialog)).toEqual(["@direct"]);
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // The shared model is a row of its own, alias first; ticking choices gives the profile its own, the row takes it back.
  dialog = await openProfile("editor");
  expect(ticked(dialog)).toEqual(["@shared"]);
  expect(dialog.querySelector("[data-pick='@shared']")).toHaveTextContent(/^fable.*shared profile setting/u);
  await userEvent.click(pick(dialog, "fable"));
  await userEvent.click(pick(dialog, "sprint"));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("fable");
  await userEvent.click(pick(dialog, "@shared"));
  expect(ticked(dialog)).toEqual(["@shared"]);
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
});

it("runs one model per profile on an agent from before Antigravity, and keeps keyboard and forced-colour focus on the model rows", async () => {
  mock(async (group) => { const { antigravity: _marker, ...earlier } = fixture(group, background(), { "subagents.models": roleModels }); return earlier; });
  await open(1440, 1300);
  const dialog = await openProfile("reviewer");
  expect(pick(dialog, "hydrogen")).toBeDisabled();
  expect(dialog.querySelector("[data-pick='hydrogen']")).toHaveAttribute("title", "This agent doesn’t offer Antigravity here.");
  expect(dialog).not.toHaveTextContent(/Ticking an Antigravity model/u);
  expect(within(dialog).getByText(/saves one default model; Atlas may still pick another approved native model per call/u)).toBeVisible();
  await userEvent.click(pick(dialog, "sprint"));
  expect(ticked(dialog)).toEqual(["sprint"]);
  // The sole ticked model can't be cleared; another row takes the keyboard and forced-colour focus.
  expect(pick(dialog, "sprint")).toBeDisabled();
  const box = pick(dialog, "fable");
  box.focus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}{Tab}");
  expect(box).toHaveFocus();
  const row = box.closest("label")!;
  await commands.emulateForcedColors("active");
  expect(getComputedStyle(row).outlineStyle).toBe("solid");
  await userEvent.keyboard(" ");
  expect(ticked(dialog)).toEqual(["fable"]);
  expect(getComputedStyle(row).boxShadow).toMatch(/inset/u);
});

it.each([[1440, 1100], [390, 844]] as const)("points an empty model list to Model choices and lands on Add model choice, even when frames land late, at %ipx", async (width, height) => {
  mock(async (group) => fixture(group, background(), { "subagents.models": { state: "unset" }, ...unsetDefaults }));
  onTestFinished(lateFrames(16));
  await open(width, height);
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  const dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(listed(dialog)).toEqual([["@shared", "Atlas’s model", "Not set here · the agent’s own model", true, null]]);
  expect(within(dialog).getByText(/No approved models yet/u)).toBeVisible();
  within(dialog).getByText(/No approved models yet/u).scrollIntoView({ block: "center" });
  await shot("empty-models", width);
  await userEvent.click(within(dialog).getByRole("button", { name: "Add an approved model" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => expect(screen.getByRole("button", { name: "Add approved model" })).toHaveFocus());
  expect(document.getElementById("subagents-models")!.closest("details")!.open).toBe(true);
});

it("drops what an Antigravity-only list can't use, names conflicting blocks, brings it all back, and Revert resets every choice", async () => {
  const rows = v([...rowsOf(antigravityRows), { handle: handle(42), cells: { name: "researcher", description: "Collects fictional sources for a brief.", prompt: { bytes: 500, digest: "d".repeat(12) },
    allowedTools: ["Read", "Grep"], disallowedTools: ["Bash"], mcpServers: ["harbor-docs"], maxTurns: 30, effort: "minimal" } }]);
  mock(roleFixture({ "subagents.definitions": rows, "subagents.definitions.defaults.disallowedTools": v(["Exec"]) }));
  await open(1440, 1300);
  const dialog = await openProfile("researcher");
  // Only an Antigravity model: native tools, servers and turns step aside, and the shared Exec block can't be honored.
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(within(dialog).queryByRole("radiogroup", { name: "Tools source" })).toBeNull();
  expect(within(dialog).queryByLabelText("Model turns")).toBeNull();
  expect(within(dialog).getAllByRole("alert").map((alert) => alert.textContent).join(" ")).toMatch(/can’t honor the blocks on Exec/u);
  // Back to the shared model: own tools, blocks, servers and turns are back exactly as saved.
  await userEvent.click(pick(dialog, "@shared"));
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(within(dialog).getByRole("radiogroup", { name: "MCP servers source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(30);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("minimal");
  // Revert puts the sheet back to the saved profile.
  await userEvent.click(pick(dialog, "sprint"));
  await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
  expect(ticked(dialog)).toEqual(["@shared"]);
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(30);
});

it("keeps the latest Antigravity mode of a pinned profile through a native detour, across closing the sheet: Read only, Auto, never a replaced Skip", async () => {
  const pinned = (at: number, name: string, mode: string) => ({ handle: handle(at), cells: { name, description: "Builds a fictional change in Antigravity.", prompt: { bytes: 900, digest: "d".repeat(12) },
    model: "@antigravity-cli", antigravityModel: "example-model-1", antigravityMode: mode } });
  mock(roleFixture({ "subagents.definitions": v([pinned(40, "careful", "read-only"), pinned(41, "risky", "skip-permissions"), pinned(42, "steady", "read-only")]) }));
  const seen = reviewing();
  await open(1440, 1500);
  const detour = async (name: string, mode?: string) => {
    let dialog = await openProfile(name);
    if (mode) await userEvent.click(within(dialog).getByRole("radio", { name: mode }));
    // A native model only: no Antigravity turn, so its mode isn't in use.
    await userEvent.click(pick(dialog, "sprint"));
    expect(within(dialog).queryByRole("radio", { name: "Read only" })).toBeNull();
    await done(dialog);
    dialog = await openProfile(name);
    // Back to the pin it is saved with.
    await userEvent.click(pick(dialog, "@pin"));
    expect(ticked(dialog)).toEqual(["@pin"]);
    return dialog;
  };
  let dialog = await detour("careful");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  dialog = await detour("risky", "Read only");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await done(dialog);
  dialog = await detour("steady", "Auto");
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  await done(dialog);
  expect((await reviewedRows(seen)).map((entry) => entry.cells)).toEqual([{}, { antigravityMode: "read-only" }, { antigravityMode: null }]);
});

it.each(["new", "saved"] as const)("never brings back native settings over an explicit reset after a trip through Antigravity, across closing the sheet, in a %s profile", async (kind) => {
  const saved = { handle: handle(46), cells: { name: "helper", description: "Helps with a fictional task.", prompt: { bytes: 300, digest: "d".repeat(12) }, allowedTools: ["Bash"], maxTurns: 7 } };
  mock(roleFixture({ "subagents.definitions": v(kind === "saved" ? [saved] : []) }));
  const seen = reviewing();
  await open(1440, 1500);
  let dialog: HTMLElement;
  if (kind === "new") {
    await userEvent.click(screen.getByRole("button", { name: "New profile" }));
    dialog = await screen.findByRole("dialog", { name: "New profile" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "helper" } });
    dialog = await screen.findByRole("dialog", { name: "helper" });
    await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
    fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "7" } });
  } else dialog = await openProfile("helper");
  // Native → Antigravity only → native: they come back once.
  await userEvent.click(pick(dialog, "hydrogen"));
  await userEvent.click(pick(dialog, "@shared"));
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(7);
  // Then reset explicitly to what it inherits.
  await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /Read-only set|^Shared/u }));
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "" } });
  await done(dialog);
  dialog = await openProfile("helper");
  await userEvent.click(pick(dialog, "sprint"));
  // The reset is the latest word: no own list, no turn limit.
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /Read-only set|^Shared/u })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(null);
  await done(dialog);
  expect((await reviewedRows(seen)).map((entry) => entry.cells))
    .toEqual([kind === "new" ? { name: "helper", model: "@choices", modelChoices: ["sprint"] } : { model: "@choices", modelChoices: ["sprint"], allowedTools: null, maxTurns: null }]);
});

it("forgets set-aside settings with the draft on Discard, and never hands one new profile's settings to another", async () => {
  mock(roleFixture());
  await open(1440, 1500);
  let dialog = await openProfile("external-only");
  await userEvent.click(pick(dialog, "sprint"));
  await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "7" } });
  await userEvent.click(pick(dialog, "sprint"));
  fireEvent.change(within(dialog).getByRole("textbox", { name: "When to use" }), { target: { value: "Reads fictional notes." } });
  await done(dialog);
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull());
  dialog = await openProfile("external-only");
  await userEvent.click(pick(dialog, "sprint"));
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(null);
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /^Shared|Read-only set/u })).toBeChecked();
  await done(dialog);
  const create = async (name: string) => {
    await userEvent.click(screen.getByRole("button", { name: "New profile" }));
    const sheet = await screen.findByRole("dialog", { name: "New profile" });
    fireEvent.change(within(sheet).getByRole("textbox", { name: "Name" }), { target: { value: name } });
    return screen.findByRole("dialog", { name });
  };
  // The first new profile sets its own turns, then goes Antigravity-only; removing it leaves the second with nothing of it.
  dialog = await create("alpha");
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "3" } });
  await userEvent.click(pick(dialog, "hydrogen"));
  await done(dialog);
  dialog = await create("beta");
  await done(dialog);
  dialog = await openProfile("alpha");
  await userEvent.click(within(dialog).getByRole("button", { name: "Remove profile" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  dialog = await openProfile("beta");
  await userEvent.click(pick(dialog, "hydrogen"));
  await userEvent.click(pick(dialog, "@shared"));
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(null);
});

it("leaves a role exactly as saved when only opened, shows a listed name that isn't a saved choice, and keeps used choices in their source", async () => {
  const unknown = v([...rowsOf(roleProfiles), { handle: handle(44), cells: { name: "stale-role", description: "Lists a fictional choice that was removed.", prompt: { bytes: 300, digest: "d".repeat(12) },
    model: "@choices", modelChoices: ["sprint", "gone"], defaultModel: "sprint" } }]);
  mock(roleFixture({ "subagents.definitions": unknown }));
  const seen = reviewing();
  // Frames land late, as on a loaded device: the sheet's own focus return never lands on a picker opened after it.
  onTestFinished(lateFrames(80));
  await open(1440, 1500);
  for (const name of ["mixed-reviewer", "external-only"]) {
    const dialog = await openProfile(name);
    if (name === "external-only") {
      expect(within(dialog).queryByRole("heading", { name: /Tools$|Native turns/u })).toBeNull();
      expect([...within(dialog).getByRole("combobox", { name: "Effort" }).querySelectorAll("option")].map((option) => option.value)).toEqual(["", "low", "medium", "high", "xhigh"]);
    }
    await done(dialog);
  }
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  const stale = await openProfile("stale-role");
  expect(within(stale).getByRole("alert")).toHaveTextContent("gone isn’t an approved model");
  expect(listed(stale).find(([key]) => key === "@missing-gone")).toEqual(["@missing-gone", "gone", "Not an approved model", true, null]);
  // Unticked, it is gone from the list; nothing else changes.
  await userEvent.click(pick(stale, "@missing-gone"));
  expect(within(stale).queryByRole("alert")).toBeNull();
  await userEvent.click(within(stale).getByRole("button", { name: "Done" }));
  await waitFor(() => { expect(screen.queryByRole("dialog")).not.toBeInTheDocument(); expect(screen.getByRole("button", { name: /^stale-role/u })).toHaveFocus(); });
  const { section } = modelChoices();
  expect(section.getByRole("button", { name: "Remove hydrogen" })).toBeDisabled();
  expect(section.getByRole("button", { name: "Remove example" })).toBeDisabled();
  expect(section.getByRole("button", { name: "Remove fable" })).toBeEnabled();
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  await userEvent.click(section.getByRole("button", { name: "Model for sprint" }));
  expect(sourceOption("Antigravity")).toHaveAttribute("aria-disabled", "true");
  await closePicker(section.getByRole("button", { name: "Model for sprint" }));
  expect((await reviewedRows(seen)).find((entry) => entry.handle === handle(44))!.cells).toEqual({ modelChoices: ["sprint"] });
});

it.each([[1440, 1500], [390, 1900]] as const)("keeps models, sharing and mode as saved, never Native, while model choices can't be read, at %ipx", async (width, height) => {
  const rows = v([...rowsOf(roleProfiles), { ...rowsOf(antigravityRows)[0]!, handle: handle(47) },
    { handle: handle(42), cells: { name: "wide", description: "Uses every fictional approved model.", prompt: { bytes: 300, digest: "d".repeat(12) }, model: "@antigravity-cli", antigravityDefault: "hydrogen" } }]);
  mock(roleFixture({ "subagents.models": { state: "oversized", count: 33 }, "subagents.definitions": rows }));
  await open(width, height);
  const row = () => screen.getByRole("button", { name: /^mixed-reviewer/u });
  expect(row()).toHaveTextContent("Sources not known");
  expect(row()).toHaveTextContent("Read only · shared with Antigravity");
  expect(row()).not.toHaveTextContent(/Native/u);
  const { details, section } = modelChoices();
  expect(details).toHaveTextContent("33 approved models exceed what the console edits");
  expect(section.getByRole("button", { name: "Add approved model" })).toBeDisabled();
  let dialog = await openProfile("mixed-reviewer");
  expect(within(dialog).getByText(/Where its turns run isn’t known here/u)).toBeVisible();
  expect(within(dialog).getByText("Google handles its Antigravity turns")).toBeVisible();
  expect(within(dialog).queryByRole("group", { name: "Models" })).toBeNull();
  expect(within(dialog).getByRole("heading", { name: "Antigravity turns" })).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeDisabled();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toBeDisabled();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "When to use" }), { target: { value: "Reviews a fictional change." } });
  expect(within(dialog).getByText("Google handles its Antigravity turns")).toBeVisible();
  within(dialog).getByRole("heading", { name: "Model" }).scrollIntoView({ block: "start" });
  await shot("roles-unknown", width);
  await done(dialog);
  // A pinned profile stays pinned, every-model stays every model; unrelated edits still work.
  dialog = await openProfile("gemini-builder");
  expect(within(dialog).getByText(/Pinned to/u)).toHaveTextContent("Pinned to example-model-1. Kept as saved.");
  await userEvent.click(within(dialog).getByRole("radio", { name: "Read only" }));
  await done(dialog);
  dialog = await openProfile("wide");
  expect(within(dialog).getByText(/Every approved model/u)).toHaveTextContent("Every approved model, default hydrogen. Kept as saved.");
  await done(dialog);
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toHaveTextContent("1 unsaved change");
});

it("lets a profile's default effort follow its default model, and flags an unsupported one", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, ...unsetDefaults }));
  await open(1440, 1400);
  const dialog = await openProfile("gemini-builder");
  // Every approved model: the default before the effort, the mode after both.
  expect(order(within(dialog).getByRole("combobox", { name: "Default model" }), within(dialog).getByRole("combobox", { name: "Effort" }))).toBe(true);
  expect(order(within(dialog).getByRole("combobox", { name: "Effort" }), within(dialog).getByRole("radiogroup", { name: "Mode" }))).toBe(true);
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "example" } });
  const effort = within(dialog).getByRole("combobox", { name: "Effort" });
  expect([...effort.querySelectorAll("option")].map((option) => option.value)).toEqual(["", "none", "low", "medium", "high", "xhigh", "max"]);
  fireEvent.change(effort, { target: { value: "max" } });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "hydrogen" } });
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveAttribute("aria-invalid", "true");
  expect(within(dialog).getByText(/doesn’t support effort max/u)).toBeInTheDocument();
  // Clearing the default with two models asks for one instead of taking the list order.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "" } });
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveAttribute("aria-invalid", "true");
  expect(within(dialog).getByText(/It can use 2 models, so choose the one it runs/u)).toBeVisible();
});

it.each([[1440, 1300], [390, 1500]] as const)("reviews a newly ticked Antigravity model with an honest disclosure and saves only the reviewed receipt at %ipx", async (width, height) => {
  mock(roleFixture());
  let reviewed: ReturnType<typeof parseSettingsV2PreviewInput> | undefined;
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const input = parseSettingsV2PreviewInput(raw);
    reviewed = input;
    return { version: 2, process: input.process, revision: input.revision, kind: "ready", intent: "edit", expiresAt: new Date(Date.now() + 300_000).toISOString(), receipt: "a".repeat(64),
      issues: [], warnings: [], basicIssues: [], basicChanges: [],
      effects: [{ code: "antigravity-cli" }, { code: "delegation-model-changed" }],
      changes: [{ field: "subagents.definitions", before: roleProfiles, after: roleProfiles }] };
  });
  await open(width, height);
  const dialog = await openProfile("reviewer");
  await userEvent.click(pick(dialog, "hydrogen"));
  await done(dialog);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const review = await screen.findByRole("dialog", { name: /^Review/u });
  const edit = reviewed!.intent as unknown as { edits: { field: string; rows: { handle?: string; cells: Cells }[] }[] };
  expect(edit.edits.find((entry) => entry.field === "subagents.definitions")!.rows.find((entry) => entry.handle === handle(41))!.cells)
    .toEqual({ model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint", shareWithAntigravity: true });
  expect(within(review).getAllByText(/A subagent can run in Antigravity\./u).length).toBeGreaterThan(0);
  expect(review).toHaveTextContent(/telemetry is off, but Google processes its instructions, each task, any handoff and eligible files in its working folder/u);
  expect(review).toHaveTextContent(/must already be saved in your Antigravity settings, or runs are refused/u);
  expect(review).not.toHaveTextContent(/Antigravity CLI/u);
  await shot("roles-review", width);
  await commands.emulateColorScheme("dark");
  await shot("roles-review-dark", width);
  await commands.emulateColorScheme("light");
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockImplementation(async (_source, raw) => {
    expect(raw).toMatchObject({ version: 2, receipt: "a".repeat(64), confirmed: true });
    expect(JSON.stringify(raw)).not.toContain("modelChoices");
    return { version: 2, process: { pid: 1, startedAt: "2026-01-02T03:04:05.000Z" }, kind: "saved", revision: "d".repeat(64), apply: "next-start" } as never;
  });
  fireEvent.click(within(review).getByRole("button", { name: "Save only" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
});

it.each([[1440, 1500], [390, 1900]] as const)("lists Antigravity models by itself when a saved choice's picker opens, follows up an empty first answer once, and keeps the listing fresh, at %ipx", async (width, height) => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, ...unsetDefaults }));
  // A clean install: the first answer lists nothing; the one follow-up does.
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValueOnce({ ...listing, status: "unavailable", reason: "failed", models: [] } as never).mockResolvedValue(listing as never);
  onTestFinished(lateFrames(16));
  await open(width, height);
  const { details, section } = modelChoices();
  // Never on page load or when the section opens.
  expect(discover).not.toHaveBeenCalled();
  expect([...details.querySelectorAll(".sa-choice-name")].map((node) => node.textContent)).toEqual(["fable", "hydrogen", "sprint", "example"]);
  const hydrogen = section.getByRole("button", { name: "Model for hydrogen" });
  expect(hydrogen).toHaveTextContent("Gemini 4 Hydrogen");
  expect(hydrogen.querySelector(".model-selector__source")).toHaveTextContent("Antigravity");
  expect(details).not.toHaveTextContent(/Antigravity CLI|Supports effort|Make default|Price/u);
  expect(section.queryByRole("button", { name: /List/u })).toBeNull();
  await shot("antigravity-models", width);
  // Opening a saved Antigravity choice needs its models: listed by itself, for this agent's process.
  await userEvent.click(hydrogen);
  expect(sourceOption("Antigravity")).toBeChecked();
  expect(sourceOption("Native")).toHaveAttribute("aria-disabled", "true");
  await waitFor(() => expect(discover).toHaveBeenCalledOnce());
  expect(discover.mock.calls[0]![1]).toEqual(expect.objectContaining({ pid: expect.any(Number), startedAt: expect.any(String) }));
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Models couldn’t be listed: Antigravity didn’t list any models/u));
  // The exact saved model stays chosen and usable meanwhile.
  expect(hydrogen).toHaveTextContent("Gemini 4 Hydrogen");
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Antigravity listed 3 models/u), { timeout: 6_000 });
  expect(discover).toHaveBeenCalledTimes(2);
  expect(options()).toEqual([["Gemini 4 Hydrogen", false], ["example-model-1", true], ["Example Nova", false]]);
  await shot("antigravity-model-picker", width);
  await commands.emulateColorScheme("dark");
  await shot("antigravity-model-picker-dark", width);
  await commands.emulateColorScheme("light");
  await closePicker(hydrogen);
  // Reopened while fresh: kept, not asked again; asking again stays one tap away.
  await userEvent.click(hydrogen);
  await waitFor(() => expect(options()).toHaveLength(3));
  expect(discover).toHaveBeenCalledTimes(2);
  await userEvent.click(screen.getByRole("button", { name: "List again" }));
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Antigravity listed 3 models/u));
  await closePicker(hydrogen);
  // A new choice switched to Antigravity reuses the fresh listing.
  await userEvent.click(section.getByRole("button", { name: "Add approved model" }));
  const dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(sourceOption("Antigravity"));
  expect(await screen.findByRole("option", { name: /Example Nova/u })).toBeVisible();
  expect(discover).toHaveBeenCalledTimes(3);
  // Nothing was drafted by listing.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
});

it.each([[1440, 1300], [390, 1500]] as const)("adds a choice in a compact editor: switching to Antigravity lists its models, then a suggested alias, at %ipx", async (width, height) => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, ...unsetDefaults }));
  const seen = reviewing();
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  onTestFinished(lateFrames(16));
  await open(width, height);
  const { section, list } = modelChoices();
  const add = section.getByRole("button", { name: "Add approved model" });
  await userEvent.click(add);
  let dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  expect([...dialog.querySelectorAll(".sa-sheet-field > label")].map((label) => label.textContent)).toEqual(["Model", "Alias"]);
  expect(within(dialog).getByRole("button", { name: "Add" })).toBeDisabled();
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(list.children).toHaveLength(4);
  expect(add).toHaveFocus();
  expect(discover).not.toHaveBeenCalled();
  await userEvent.click(add);
  dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  // Native first, like the composer; native models never ask Antigravity.
  expect(sourceOption("Native")).toBeChecked();
  expect(discover).not.toHaveBeenCalled();
  await userEvent.click(sourceOption("Antigravity"));
  await waitFor(() => expect(discover).toHaveBeenCalledOnce());
  const nova = await screen.findByRole("option", { name: /Example Nova/u });
  expect(document.querySelector("[data-value='model:agy:gemini-4-hydrogen']")).toHaveAttribute("aria-disabled", "true");
  await shot("antigravity-add-picker", width);
  await userEvent.click(nova);
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Model" })).toHaveTextContent("Example Nova"));
  const alias = within(dialog).getByRole("textbox", { name: "Alias" });
  expect(alias).toHaveValue("example-nova");
  expect(dialog).toHaveTextContent(/profiles that use it share that work with Google/u);
  await shot("antigravity-add", width);
  await userEvent.clear(alias);
  await userEvent.type(alias, "hydrogen");
  expect(within(dialog).getByText("Another approved model, profile or route already uses this name.")).toBeVisible();
  await userEvent.clear(alias);
  await userEvent.type(alias, "nova");
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(list.children).toHaveLength(5);
  expect(within(list.lastElementChild as HTMLElement).getByRole("button", { name: "Model for nova" })).toHaveTextContent("Example Nova");
  expect(discover).toHaveBeenCalledOnce();
  // The new alias is offered in a profile at once, unticked: adding a choice grants nothing.
  const profile = await openProfile("reviewer");
  expect(listed(profile).find(([key]) => key === "nova")).toEqual(["nova", "nova", "Example Nova", false, "Antigravity"]);
  await done(profile);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.at(-1)!.cells).toEqual({ name: "nova", model: "@antigravity-cli", antigravityModel: "example-nova",
    antigravityEfforts: ["low=example-nova-low", "high=example-nova-high"], label: "Example Nova" });
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")).toBeUndefined();
});

it("keeps an approved model as the earlier profiles' default when a second one is added, in the same reviewable draft", async () => {
  const one = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow]);
  const profiles = v([
    { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity.", prompt: { bytes: 900, digest: "d".repeat(12) }, model: "@antigravity-cli", effort: "high" } },
    { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": profiles, "subagents.models": one, ...unsetDefaults }));
  const seen = reviewing();
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  await open(1440, 1300);
  const { section } = modelChoices();
  await userEvent.click(section.getByRole("button", { name: "Add approved model" }));
  const dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(sourceOption("Antigravity"));
  // An exact ID that isn't listed is used as written.
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "example-model-9");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “example-model-9”" }));
  expect(within(dialog).getByRole("checkbox", { name: /Keep hydrogen as the default model for gemini-builder/u })).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.at(-1)!.cells).toEqual({ name: "example-model-9", model: "@antigravity-cli", antigravityModel: "example-model-9" });
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows).toEqual([{ handle: handle(40), cells: { antigravityDefault: "hydrogen" } }, { handle: handle(41), cells: {} }]);
});

it("keeps the source of a choice profiles use, stops automatic listing after a few failures but keeps Try again, and lets the 32nd choice be an Antigravity model", async () => {
  const many = v([...rowsOf(mixedModels), ...Array.from({ length: 27 }, (_, i) => ({ handle: handle(100 + i), cells: { name: `extra-${i}`, model: `morgan:extra-${i}` } }))]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": many, ...unsetDefaults }));
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue({ ...listing, status: "unavailable", reason: "timeout", models: [] } as never);
  onTestFinished(lateFrames(16));
  await open(1440, 1600);
  const { section, list } = modelChoices();
  // A native choice a profile uses can't become an Antigravity one; an unused one can. Opening a native picker asks nothing.
  await userEvent.click(section.getByRole("button", { name: "Model for sprint" }));
  expect(sourceOption("Antigravity")).toHaveAttribute("aria-disabled", "true");
  await closePicker(section.getByRole("button", { name: "Model for sprint" }));
  expect(discover).not.toHaveBeenCalled();
  await userEvent.click(section.getByRole("button", { name: "Add approved model" }));
  const dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(sourceOption("Antigravity"));
  // A failed listing says why, is followed up a bounded number of times, then waits for Try again.
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Models couldn’t be listed: Antigravity didn’t answer in time/u));
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(3), { timeout: 8_000 });
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(discover).toHaveBeenCalledTimes(3);
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(4));
  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeVisible());
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "example-nova-low");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “example-nova-low”" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(list.children).toHaveLength(32);
  expect(section.getByRole("button", { name: "Add approved model" })).toBeDisabled();
  expect(section.getByRole("button", { name: "Model for example-nova-low" })).toHaveTextContent("example-nova-low");
});

it("leaves a saved model's narrower effort mapping alone when its own model is picked again, listed or typed", async () => {
  const narrow = { ...hydrogenRow, cells: { ...hydrogenRow.cells, antigravityEfforts: ["low=gemini-4-hydrogen-low", "high=gemini-4-hydrogen-high"] } };
  const models = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, narrow, { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } },
    { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": models, ...unsetDefaults }));
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  await open(1440, 1300);
  const { section } = modelChoices();
  const hydrogen = section.getByRole("button", { name: "Model for hydrogen" });
  await userEvent.click(hydrogen);
  await waitFor(() => expect(discover).toHaveBeenCalledOnce());
  const own = await waitFor(() => { const item = document.querySelector<HTMLElement>("[data-value='model:agy:gemini-4-hydrogen']"); expect(item).not.toBeNull(); return item!; });
  await userEvent.click(own);
  await waitFor(() => expect(hydrogen).toHaveAttribute("aria-expanded", "false"));
  await userEvent.click(hydrogen);
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "gemini-4-hydrogen");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “gemini-4-hydrogen”" }));
  await waitFor(() => expect(hydrogen).toHaveAttribute("aria-expanded", "false"));
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  expect(hydrogen).toHaveTextContent("Gemini 4 Hydrogen");
  expect(discover).toHaveBeenCalledOnce();
});

it("starts no automatic follow-up once the picker is back on Native or closed", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, ...unsetDefaults }));
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue({ ...listing, status: "unavailable", reason: "failed", models: [] } as never);
  await open(1440, 1300);
  const { section } = modelChoices();
  await userEvent.click(section.getByRole("button", { name: "Add approved model" }));
  const dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(sourceOption("Antigravity"));
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Models couldn’t be listed/u));
  // Back on Native: Antigravity models aren't needed, so the follow-up that an empty answer would get never starts.
  await userEvent.click(sourceOption("Native"));
  await new Promise((resolve) => setTimeout(resolve, 2_600));
  expect(discover).toHaveBeenCalledOnce();
  // Needed again: listed again, then the picker closes before its follow-up.
  await userEvent.click(sourceOption("Antigravity"));
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Models couldn’t be listed/u));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(document.querySelector("[data-slot='model-selector-content']")).toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 2_600));
  expect(discover).toHaveBeenCalledTimes(2);
});

// ---- Allow all approved models: offered only where the agent negotiated it (`subagentAllModels`) ----
// Every approved model is one set: native and Antigravity alike, now and later. The list is the exact customization.
const prompt = (bytes: number) => ({ bytes, digest: "d".repeat(12) });
const allProfiles = v([
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: prompt(600), model: "sprint", effort: "high" } },
  { handle: handle(45), cells: { name: "editor", description: "Tightens fictional wording.", prompt: prompt(500) } },
  { handle: handle(46), cells: { name: "translator", description: "Translates fictional replies.", prompt: prompt(450), model: "morgan:mini" } },
  rowsOf(roleProfiles)[0]!,
  { handle: handle(47), cells: { name: "broad", description: "Uses any fictional approved model.", prompt: prompt(300), model: "@choices", modelChoices: "@all", defaultModel: "fable", effort: "medium" } },
  { handle: handle(48), cells: { name: "steady", description: "Uses any fictional approved model, Antigravity edits accepted.", prompt: prompt(320), model: "@choices", modelChoices: "@all", defaultModel: "sprint",
    antigravityMode: "accept-edits" } }]);
const nativeModels = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } }]);
/** The negotiated Delegation read carries the marker; other groups never do. */
const allFixture = (extra: Record<string, unknown> = {}) => async (group: Parameters<typeof fixture>[0]) => {
  const snapshot = fixture(group, background(), { "subagents.definitions": allProfiles, "subagents.models": roleModels, ...unsetDefaults, ...extra } as never);
  return group === "delegation" ? { ...snapshot, subagentAllModels: true as const } : snapshot;
};
/** Preview as a negotiated agent parses it: the all-model value only with the negotiation. */
const reviewingAll = (ready?: { effects: readonly { code: string }[] }, scope: { subagentAllModels: true; subagentAgentDefault?: true } = { subagentAllModels: true }, before = allProfiles) => {
  const seen: { intent?: { edits: { field: string; rows: { handle?: string; cells: Record<string, unknown> }[] }[] } } = {};
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const reviewed = parseSettingsV2PreviewInput(raw, scope);
    seen.intent = reviewed.intent as unknown as NonNullable<typeof seen.intent>;
    const rows = (seen.intent.edits.find((edit) => edit.field === "subagents.definitions")?.rows ?? []);
    const after = v(rowsOf(before).map((row) => ({ ...row, cells: Object.fromEntries(Object.entries({ ...row.cells, ...rows.find((entry) => entry.handle === row.handle)?.cells }).filter(([, cell]) => cell !== null)) })));
    return ready === undefined ? { version: 2, process: reviewed.process, revision: reviewed.revision, kind: "blocked", intent: "edit", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] }
      : { version: 2, process: reviewed.process, revision: reviewed.revision, kind: "ready", intent: "edit", expiresAt: new Date(Date.now() + 300_000).toISOString(), receipt: "a".repeat(64),
        issues: [], warnings: [], basicIssues: [], basicChanges: [], effects: ready.effects as never, changes: [{ field: "subagents.definitions", before, after }] };
  });
  return seen;
};
const allSwitch = (dialog: HTMLElement) => within(dialog).getByRole("switch", { name: "Allow all approved models" });
const scopeNote = (dialog: HTMLElement) => document.getElementById(allSwitch(dialog).getAttribute("aria-describedby")!)!;
const defaultOptions = (dialog: HTMLElement) => [...within(dialog).getByRole("combobox", { name: "Default model" }).querySelectorAll("option")].map((option) => [option.value, option.textContent]);
const closeReview = async () => {
  fireEvent.click(within(screen.getByRole("dialog", { name: /^Review/u })).getByRole("button", { name: /Back|Close|Cancel/u }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Review/u })).toBeNull());
};
/** Adds an approved model through the compact editor, by the catalog model's name (native) or listed name (Antigravity); its alias is suggested. */
const addApproved = async (model: RegExp, source: "Native" | "Antigravity" = "Native", check?: (dialog: HTMLElement) => Promise<void>) => {
  const { section } = modelChoices();
  await userEvent.click(section.getByRole("button", { name: "Add approved model" }));
  const add = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(add).getByRole("button", { name: "Model" }));
  if (source === "Antigravity") await userEvent.click(sourceOption("Antigravity"));
  await userEvent.click(await screen.findByRole("option", { name: model }));
  await waitFor(() => expect(within(add).getByRole("button", { name: "Add" })).toBeEnabled());
  await check?.(add);
  await userEvent.click(within(add).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
};
const addNativeChoice = (model: RegExp) => addApproved(model);

it.each([[1440, 1700], [390, 2000]] as const)("allows every approved model by default, native or Antigravity alike, with the list only when off and default and effort independent, at %ipx", async (width, height) => {
  mock(allFixture());
  const seen = reviewingAll();
  await open(width, height);
  expect(screen.getByRole("button", { name: /^broad/u })).toHaveTextContent("All models · fable");
  expect(screen.getByRole("button", { name: /^broad/u })).toHaveTextContent("Native + Antigravity");
  expect(screen.getByRole("button", { name: /^steady/u })).toHaveTextContent("Accept edits");
  expect(screen.getByRole("button", { name: /^steady/u })).not.toHaveTextContent(/not shared/u);
  let dialog = await openProfile("broad");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(within(dialog).queryByRole("group", { name: "Models" })).toBeNull();
  expect(scopeNote(dialog)).toHaveTextContent("Atlas picks any approved model per call: fable, hydrogen, sprint, example, and any approved later. Moving between a native and an Antigravity model starts a fresh session with only Atlas’s handoff.");
  // One set, no source filter: no include step, no sharing checkbox; a factual note where Antigravity can run.
  expect(within(dialog).queryByRole("button", { name: /Include|include/u })).toBeNull();
  expect(within(dialog).queryByRole("checkbox", { name: /Shar/u })).toBeNull();
  expect(dialog).toHaveTextContent(/Antigravity models run under your Google account\. Google receives each task, any handoff and eligible files in the working folder, even with telemetry off\./u);
  // Every approved model can be its default; the agent's own model isn't one while Antigravity models are approved.
  expect(defaultOptions(dialog)).toEqual([["fable", expect.stringMatching(/^fable · /u)], ["hydrogen", "hydrogen · Gemini 4 Hydrogen · Antigravity"],
    ["sprint", expect.stringMatching(/^sprint · /u)], ["example", "example · example-model-1 · Antigravity"]]);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("medium");
  // Execution permissions stay per source.
  expect(within(dialog).getByRole("heading", { name: "Antigravity turns" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  expect(allSwitch(dialog).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  allSwitch(dialog).scrollIntoView({ block: "start" });
  await shot("all-on", width);
  // Off: exactly every approved model now, in the list's order, its default kept, source badges on the rows.
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["fable", "hydrogen", "sprint", "example"]);
  expect(listed(dialog).map(([key, , , , badge]) => [key, badge])).toEqual([["fable", null], ["hydrogen", "Antigravity"], ["sprint", null], ["example", "Antigravity"]]);
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("fable");
  expect(scopeNote(dialog)).toHaveTextContent(/Only the ticked models; models approved later aren’t added/u);
  expect(within(dialog).queryByRole("alert")).toBeNull();
  allSwitch(dialog).scrollIntoView({ block: "start" });
  await shot("all-off", width);
  await userEvent.click(pick(dialog, "hydrogen"));
  await userEvent.click(pick(dialog, "example"));
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("fable");
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // A plain default leaves the approved Antigravity models out: never labelled all; switching on is the deliberate move.
  dialog = await openProfile("reviewer");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@plain"]);
  expect(scopeNote(dialog)).toHaveTextContent(/^Saved in an earlier form: a default only\. Atlas may pick another native model per call, never an Antigravity one, approved now or later\./u);
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("high");
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(41))!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "sprint" });
  expect(rows.filter((entry) => entry.handle !== handle(41)).every((entry) => Object.keys(entry.cells).length === 0)).toBe(true);
});

it("keeps an earlier form limited to one source off even with nothing of the other source approved, and converts it on request with the default it runs", async () => {
  // Only sprint approved: the plain default reads off, and on is every approved model, now and later, never the plain form again.
  const sprintOnly = v([{ handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } }]);
  mock(allFixture({ "subagents.models": sprintOnly, "subagents.definitions": v(rowsOf(allProfiles).slice(0, 3)) }));
  const seen = reviewingAll();
  await open(1440, 1500);
  expect(screen.getByRole("button", { name: /^reviewer/u })).not.toHaveTextContent("All models");
  let dialog = await openProfile("reviewer");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@plain"]);
  expect(scopeNote(dialog)).toHaveTextContent(/^Saved in an earlier form: a default only\./u);
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(scopeNote(dialog)).toHaveTextContent("Atlas picks any approved model per call: sprint, and any approved later.");
  expect(defaultOptions(dialog)).toEqual([["sprint", expect.stringMatching(/^sprint · /u)]]);
  // Off brings back exactly the saved plain default, nothing unsaved; on again is every approved model once more.
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@plain"]);
  expect(screen.queryByRole("region", { name: "Unsaved changes", hidden: true })).toBeNull();
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  // Choosing the default it is saved with keeps every approved model: never back to the earlier form by itself.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "sprint" } });
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  await done(dialog);
  // The shared model or the agent's own, and a specific model: off too; on asks for a default rather than guessing.
  dialog = await openProfile("editor");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@shared"]);
  await done(dialog);
  dialog = await openProfile("translator");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@direct"]);
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("");
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveAttribute("aria-invalid", "true");
  await userEvent.click(allSwitch(dialog));
  expect(ticked(dialog)).toEqual(["@direct"]);
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(41))!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "sprint" });
  expect(rows.filter((entry) => entry.handle !== handle(41)).every((entry) => Object.keys(entry.cells).length === 0)).toBe(true);
});

it("turns an earlier Antigravity-only profile with its only approved Antigravity model on with that model as its default, never the shared native one", async () => {
  const outsider = { handle: handle(56), cells: { name: "outsider", description: "Works on fictional notes in Antigravity.", prompt: prompt(260), model: "@antigravity-cli" } };
  mock(allFixture({ "subagents.models": v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow]), "subagents.definitions": v([outsider]),
    "subagents.definitions.defaults.model": v("fable") }));
  const seen = reviewingAll();
  await open(1440, 1500);
  let dialog = await openProfile("outsider");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(within(dialog).getByText(/^Its only model · hydrogen · /u)).toBeVisible();
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen");
  await done(dialog);
  expect((await reviewedRows(seen))[0]!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "hydrogen" });
  await closeReview();
  // Back off: exactly as saved.
  dialog = await openProfile("outsider");
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
});

it("keeps a negotiated plain default ticked with the first model ticked beside it, its native settings included, and lets it be unticked explicitly", async () => {
  const keeperPlain = { handle: handle(57), cells: { name: "steward", description: "Keeps fictional notes tidy.", prompt: prompt(250), model: "sprint", effort: "high", allowedTools: ["Read"], maxTurns: 6 } };
  mock(allFixture({ "subagents.definitions": v([keeperPlain]) }));
  const seen = reviewingAll();
  await open(1440, 1500);
  let dialog = await openProfile("steward");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(ticked(dialog)).toEqual(["hydrogen", "sprint"]);
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(6);
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await done(dialog);
  expect((await reviewedRows(seen))[0]!.cells).toEqual({ model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint", shareWithAntigravity: true });
  await closeReview();
  // Unticked explicitly: only hydrogen, its native settings set aside; its effort is one hydrogen supports, so it stays.
  dialog = await openProfile("steward");
  await userEvent.click(pick(dialog, "sprint"));
  expect(ticked(dialog)).toEqual(["hydrogen"]);
  expect(within(dialog).queryByRole("radiogroup", { name: "Tools source" })).toBeNull();
  await done(dialog);
  expect((await reviewedRows(seen))[0]!.cells).toEqual({ model: "@choices", modelChoices: ["hydrogen"], shareWithAntigravity: true, allowedTools: null, maxTurns: null });
});

it("switches off to the form left behind after the last Antigravity model is removed, as far as it still holds, with no stale sharing", async () => {
  const models = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow, { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } }]);
  mock(allFixture({ "subagents.models": models, "subagents.definitions": v([rowsOf(roleProfiles)[0]!, rowsOf(allProfiles)[0]!]) }));
  const seen = reviewingAll();
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  for (const name of ["reviewer", "mixed-reviewer"]) {
    const dialog = await openProfile(name);
    await userEvent.click(allSwitch(dialog));
    expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
    // Nothing depends on hydrogen then: no own Antigravity mode, and not a default.
    if (name === "mixed-reviewer") await userEvent.click(within(dialog).getByRole("radio", { name: "Auto" }));
    await done(dialog);
  }
  await userEvent.click(modelChoices().section.getByRole("button", { name: "Remove hydrogen" }));
  // The plain default it had: off, with the list to customize, not another every-model form.
  let dialog = await openProfile("reviewer");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(within(dialog).getByRole("group", { name: "Models" })).toBeVisible();
  expect(ticked(dialog)).toEqual(["@plain"]);
  expect(listed(dialog).map(([key]) => key)).toEqual(["@plain", "fable", "sprint"]);
  await done(dialog);
  // The list it had, without the removed model; its sharing and Antigravity mode stay cleared.
  dialog = await openProfile("mixed-reviewer");
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["sprint"]);
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(12);
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(41))!.cells).toEqual({});
  expect(rows.find((entry) => entry.handle === handle(40))!.cells).toEqual({ modelChoices: ["sprint"], shareWithAntigravity: null, antigravityMode: null });
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.map((row) => row.handle)).toEqual([handle(90), handle(93)]);
});

it("follows every approved model from a fixed list with no sharing flag, keeps its mode and tools, and narrows with the authorization it had", async () => {
  mock(allFixture());
  const seen = reviewingAll();
  await open(1440, 1500);
  let dialog = await openProfile("mixed-reviewer");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(12);
  await done(dialog);
  let rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(40))!.cells).toEqual({ modelChoices: "@all", shareWithAntigravity: null });
  await closeReview();
  // Back to its list: the same few, its sharing kept because every approved model covered it; nothing unsaved.
  dialog = await openProfile("mixed-reviewer");
  await userEvent.click(allSwitch(dialog));
  expect(ticked(dialog)).toEqual(["hydrogen", "sprint"]);
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // Revert from on brings back exactly what is saved.
  dialog = await openProfile("mixed-reviewer");
  await userEvent.click(allSwitch(dialog));
  await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["hydrogen", "sprint"]);
  await done(dialog);
  // An every-model role narrowed: the exact list, with the sharing a list of Antigravity models needs.
  dialog = await openProfile("broad");
  await userEvent.click(allSwitch(dialog));
  await userEvent.click(pick(dialog, "sprint"));
  await done(dialog);
  rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(47))!.cells).toEqual({ modelChoices: ["fable", "hydrogen", "example"], shareWithAntigravity: true });
  // Narrowed to native models only: no sharing, and its Antigravity mode steps aside.
  await closeReview();
  dialog = await openProfile("steady");
  await userEvent.click(allSwitch(dialog));
  await userEvent.click(pick(dialog, "hydrogen"));
  await userEvent.click(pick(dialog, "example"));
  expect(within(dialog).queryByRole("heading", { name: "Antigravity turns" })).toBeNull();
  await done(dialog);
  rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(48))!.cells).toEqual({ modelChoices: ["fable", "sprint"], antigravityMode: null });
});

it.each([[1440, 1500], [390, 2000]] as const)("reviews every approved model with a factual Google disclosure, the same for an Antigravity default, at %ipx", async (width, height) => {
  mock(allFixture());
  const seen = reviewingAll({ effects: [{ code: "subagent-all-models" }, { code: "antigravity-cli" }] });
  await open(width, height);
  const dialog = await openProfile("editor");
  // The agent's own model leaves approved Antigravity models out: off until switched on deliberately.
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@shared"]);
  await userEvent.click(allSwitch(dialog));
  const defaults = within(dialog).getByRole("combobox", { name: "Default model" });
  expect(defaults).toHaveValue("");
  expect(defaults).toHaveAttribute("aria-invalid", "true");
  fireEvent.change(defaults, { target: { value: "hydrogen" } });
  expect([...within(dialog).getByRole("combobox", { name: "Effort" }).querySelectorAll("option")].map((option) => option.value)).toEqual(["", "low", "medium", "high", "xhigh"]);
  await done(dialog);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const review = await screen.findByRole("dialog", { name: /^Review/u });
  const rows = seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows;
  expect(rows.find((entry) => entry.handle === handle(45))!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "hydrogen" });
  expect(review).toHaveTextContent(/A subagent profile can use every approved model\. New subagents from it can use every approved model, now and any approved later, native or in Antigravity\./u);
  expect(review).toHaveTextContent(/When one runs in Antigravity, Google receives its instructions, each task, any handoff and eligible files in its working folder, with telemetry off\./u);
  expect(review).toHaveTextContent(/A subagent can run in Antigravity\./u);
  expect(review).toHaveTextContent(/Model: Picks per call from its approved models · Models: All approved models, now and later · Default model: hydrogen/u);
  expect(review).not.toHaveTextContent(/null|Antigravity included|@all|@choices|model choice/u);
  await shot("all-review", width);
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockImplementation(async (_source, raw) => {
    expect(raw).toMatchObject({ version: 2, receipt: "a".repeat(64), confirmed: true });
    expect(JSON.stringify(raw)).not.toContain("@all");
    return { version: 2, process: { pid: 1, startedAt: "2026-01-02T03:04:05.000Z" }, kind: "saved", revision: "d".repeat(64), apply: "next-start" } as never;
  });
  fireEvent.click(within(review).getByRole("button", { name: "Save only" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
});

it("starts a new profile with every approved model, Antigravity-only inventories included, asking for a default rather than taking the first", async () => {
  mock(allFixture({ "subagents.definitions.defaults.model": v("fable") }));
  const seen = reviewingAll();
  await open(1440, 1500);
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  let dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("fable");
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "helper" } });
  dialog = await screen.findByRole("dialog", { name: "helper" });
  await done(dialog);
  expect((await reviewedRows(seen)).at(-1)!.cells).toEqual({ name: "helper", model: "@choices", modelChoices: "@all", defaultModel: "fable" });
  cleanup();
  // Only an Antigravity model approved: still every approved model, its default asked for.
  mock(allFixture({ "subagents.models": v([hydrogenRow]), "subagents.definitions": v([]) }));
  const external = reviewingAll();
  await open(1440, 1500);
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(defaultOptions(dialog)).toEqual([["", "Choose a default model"], ["hydrogen", "hydrogen · Gemini 4 Hydrogen · Antigravity"]]);
  expect(within(dialog).getByText(/With every model allowed, it’s never taken from the list order/u)).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Antigravity turns" })).toBeVisible();
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "hydrogen" } });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "outside" } });
  dialog = await screen.findByRole("dialog", { name: "outside" });
  await done(dialog);
  expect((await reviewedRows(external)).at(-1)!.cells).toEqual({ name: "outside", model: "@choices", modelChoices: "@all", defaultModel: "hydrogen" });
});

it("offers only approved models as a new profile's default, and with none approved runs the agent's model until the first one, then allows them all", async () => {
  mock(allFixture({ "subagents.models": v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }]) }));
  await open(1440, 1500);
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  let dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(defaultOptions(dialog)).toEqual([["", "Choose a default model"], ["fable", expect.stringMatching(/^fable · /u)]]);
  await done(dialog);
  cleanup();
  // Nothing approved: the agent's model, said rather than offered, and a route to Approved models.
  mock(allFixture({ "subagents.models": { state: "unset" } }));
  const seen = reviewingAll();
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(scopeNote(dialog)).toHaveTextContent("No approved models yet, so it runs Atlas’s model.");
  expect(within(dialog).queryByRole("combobox", { name: "Default model" })).toBeNull();
  expect(within(dialog).getByText("Atlas’s model", { selector: ".sa-static" })).toBeVisible();
  // A saved profile on the agent's model reads the same, and is never widened later.
  await userEvent.click(within(dialog).getByRole("button", { name: "Add an approved model" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Add approved model" })).toHaveFocus());
  await addApproved(/Atlas Mini/u);
  // The new, unsaved profile now allows every approved model, as it would have been created; its default is asked for.
  await userEvent.click(within(screen.getByRole("list", { name: "Profiles" })).getByRole("button", { name: /^New profile/u }));
  dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(defaultOptions(dialog)).toEqual([["", "Choose a default model"], ["mini", expect.stringMatching(/^mini · /u)]]);
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "mini" } });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "helper" } });
  dialog = await screen.findByRole("dialog", { name: "helper" });
  await done(dialog);
  dialog = await openProfile("editor");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@shared"]);
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.at(-1)!.cells).toEqual({ name: "helper", model: "@choices", modelChoices: "@all", defaultModel: "mini" });
  expect(rows.slice(0, -1).every((entry) => Object.keys(entry.cells).length === 0)).toBe(true);
});

it("keeps an earlier Antigravity-only profile as saved and limited, whatever is approved, and moves it to every approved model on request", async () => {
  const rows = v([...rowsOf(cliProfiles), { handle: handle(44), cells: { name: "pinned-reader", description: "Reads with one fictional model.", prompt: prompt(300), model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen-low" } }]);
  mock(allFixture({ "subagents.definitions": rows, "subagents.models": cliModels }));
  const seen = reviewingAll();
  await open(1440, 1500);
  let dialog = await openProfile("gemini-builder");
  // fable is a native approved model it leaves out: not all, and its earlier row says what it runs.
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@later", "hydrogen-low", "hydrogen-medium"]);
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen-low");
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  await done(dialog);
  dialog = await openProfile("pinned-reader");
  expect(ticked(dialog)).toEqual(["@pin"]);
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen-low");
  await done(dialog);
  dialog = await openProfile("quick-reader");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["hydrogen-medium"]);
  await done(dialog);
  const reviewed = await reviewedRows(seen);
  expect(reviewed.find((entry) => entry.handle === handle(40))!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "hydrogen-low", antigravityDefault: null });
  expect(reviewed.find((entry) => entry.handle === handle(44))!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "hydrogen-low", antigravityModel: null });
  expect(reviewed.find((entry) => entry.handle === handle(43))!.cells).toEqual({});
  await closeReview();
  cleanup();
  // With only Antigravity models approved, the same earlier profile is still limited to them: native models approved later aren't its.
  mock(allFixture({ "subagents.definitions": rows, "subagents.models": v(rowsOf(cliModels).slice(1)) }));
  await open(1440, 1500);
  dialog = await openProfile("gemini-builder");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "false");
  expect(ticked(dialog)).toEqual(["@later", "hydrogen-low", "hydrogen-medium"]);
  expect(scopeNote(dialog)).toHaveTextContent(/^An earlier Antigravity-only profile: it never runs a native model, approved now or later\./u);
  await userEvent.click(allSwitch(dialog));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen-low");
});

it.each([[1440, 1500], [390, 2000]] as const)("lists Approved models with who gets each, removes ordinary ones including the last Antigravity model, and keeps defaults and source settings, at %ipx", async (width, height) => {
  const models = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow, { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } },
    { handle: handle(95), cells: { name: "quill", model: "harbor:deep" } }]);
  mock(allFixture({ "subagents.models": models, "subagents.definitions": v(rowsOf(allProfiles).slice(4)) }));
  const seen = reviewingAll();
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  onTestFinished(lateFrames(16));
  await open(width, height);
  const { details, section, list } = modelChoices();
  expect(details.querySelector("summary")).toHaveTextContent(/Approved models\s*4 models/u);
  expect(section.getByText(/Profiles that allow all approved models get every one, including ones you add later/u)).toBeVisible();
  expect(section.getByRole("button", { name: "Remove fable" })).toBeDisabled();
  expect(section.getByRole("button", { name: "Remove sprint" })).toBeDisabled();
  // steady's own Antigravity mode needs an Antigravity model: its last one stays, saying why.
  expect(section.getByRole("button", { name: "Remove hydrogen" })).toHaveAttribute("title", "Used by steady’s Antigravity mode. Change those first.");
  const quill = [...list.children].find((item) => item.textContent?.includes("quill"))!;
  expect(quill).toHaveTextContent("Offered to broad, steady (all models)");
  quill.scrollIntoView({ block: "center" });
  await shot("approved-models", width);
  await userEvent.click(section.getByRole("button", { name: "Remove quill" }));
  expect(document.body).toHaveTextContent(/quill removed\. broad, steady are no longer offered it\./u);
  // With steady back on Auto, the last Antigravity model is an ordinary member too.
  const dialog = await openProfile("steady");
  await userEvent.click(within(dialog).getByRole("radio", { name: "Auto" }));
  await done(dialog);
  await userEvent.click(modelChoices().section.getByRole("button", { name: "Remove hydrogen" }));
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(48))!.cells).toEqual({ antigravityMode: null });
  expect(rows.find((entry) => entry.handle === handle(47))!.cells).toEqual({});
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.map((row) => row.handle)).toEqual([handle(90), handle(93)]);
});

it("brings a profile that follows every approved model its first Antigravity model with Auto and no sharing flag, and says who gets it", async () => {
  mock(allFixture({ "subagents.models": nativeModels, "subagents.definitions": v([rowsOf(allProfiles)[4]!]) }));
  const seen = reviewingAll();
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  let dialog = await openProfile("broad");
  expect(within(dialog).queryByRole("heading", { name: "Antigravity turns" })).toBeNull();
  await done(dialog);
  await addApproved(/Example Nova/u, "Antigravity", async (add) => {
    expect(add).toHaveTextContent(/profiles that use it share that work with Google\. broad allows all approved models, so it can use it once saved\./u);
  });
  expect([...modelChoices().list.children].at(-1)).toHaveTextContent("Joins broad (all models)");
  dialog = await openProfile("broad");
  expect(within(dialog).getByRole("heading", { name: "Antigravity turns" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  expect(defaultOptions(dialog).map(([value]) => value)).toEqual(["fable", "sprint", "example-nova"]);
  await done(dialog);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")).toBeUndefined();
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.at(-1)!.cells).toMatchObject({ name: "example-nova", model: "@antigravity-cli" });
});

it("keeps the earlier list without the switch on an agent that doesn't offer it, and an every-model role as saved while approved models can't be read", async () => {
  mock(roleFixture());
  await open(1440, 1300);
  let dialog = await openProfile("reviewer");
  expect(within(dialog).queryByRole("switch")).toBeNull();
  expect(ticked(dialog)).toEqual(["@plain"]);
  await done(dialog);
  cleanup();
  mock(allFixture({ "subagents.models": { state: "oversized", count: 33 } }));
  await open(1440, 1300);
  expect(screen.getByRole("button", { name: /^steady/u })).toHaveTextContent("All models · sprint");
  expect(screen.getByRole("button", { name: /^steady/u })).toHaveTextContent("Sources not known");
  dialog = await openProfile("steady");
  expect(within(dialog).queryByRole("switch")).toBeNull();
  expect(within(dialog).getByText(/^All approved models, now and later, default sprint\. Kept as saved\./u)).toBeVisible();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toBeDisabled();
  expect(within(dialog).getByRole("radio", { name: "Accept edits" })).toBeDisabled();
});

// ---- Pool transitions, transient forms and dependent aliases ----
it("brings back a profile's own native restrictions in the same draft when its first native model is approved, never another's and never a sharing flag", async () => {
  const keeper = { handle: handle(51), cells: { name: "keeper", description: "Keeps a fictional reading list.", prompt: prompt(200), allowedTools: ["Read"], disallowedTools: ["WebFetch"],
    mcpServers: ["harbor-docs"], maxTurns: 9 } };
  const plainOne = { handle: handle(52), cells: { name: "plain", description: "Reads fictional notes.", prompt: prompt(210) } };
  mock(allFixture({ "subagents.definitions": v([keeper, plainOne]), "subagents.models": v([hydrogenRow]), "subagents.definitions.defaults.allowedTools": v(["Read", "Write"]) }));
  const seen = reviewingAll();
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  let dialog = await openProfile("keeper");
  await userEvent.click(allSwitch(dialog));
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "hydrogen" } });
  // No native model approved yet: its native settings can't apply, so they are set aside, not dropped.
  expect(within(dialog).queryByRole("radiogroup", { name: "Tools source" })).toBeNull();
  await done(dialog);
  await addNativeChoice(/Atlas Mini/u);
  // Before Review and without reopening: its own tools, blocks, servers and turns are back, so nothing widens to the shared Write.
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(51))!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "hydrogen" });
  expect(rows.find((entry) => entry.handle === handle(52))!.cells).toEqual({});
  await closeReview();
  dialog = await openProfile("keeper");
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(9);
  await done(dialog);
  dialog = await openProfile("plain");
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Shared (2)" })).toBeChecked();
});

it("keeps the last native model of an every-model role with an Antigravity default and its own native settings, saying why, and lets other models go", async () => {
  const split = { handle: handle(53), cells: { name: "split", description: "Splits fictional work.", prompt: prompt(220), model: "@choices", modelChoices: "@all", defaultModel: "hydrogen",
    allowedTools: ["Read"], maxTurns: 7 } };
  const models = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow, { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } },
    { handle: handle(95), cells: { name: "quill", model: "harbor:deep" } }]);
  mock(allFixture({ "subagents.definitions": v([split]), "subagents.models": models }));
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  const { section } = modelChoices();
  expect(section.getByRole("button", { name: "Remove fable" })).toBeEnabled();
  expect(section.getByRole("button", { name: "Remove quill" })).toBeEnabled();
  expect(section.getByRole("button", { name: "Remove example" })).toBeEnabled();
  expect(section.getByRole("button", { name: "Remove hydrogen" })).toBeDisabled();
  await userEvent.click(section.getByRole("button", { name: "Remove quill" }));
  const remove = section.getByRole("button", { name: "Remove fable" });
  expect(remove).toBeDisabled();
  expect(remove).toHaveAttribute("title", "Used by split’s native settings. Change those first.");
  expect(remove.closest("li")).toHaveTextContent("Used by split’s native settings");
  expect(remove.closest("li")).not.toHaveTextContent("Offered to split");
  remove.closest("li")!.scrollIntoView({ block: "center" });
  await shot("all-last-native", 1440);
  await userEvent.click(section.getByRole("button", { name: "Model for fable" }));
  expect(sourceOption("Antigravity")).toHaveAttribute("aria-disabled", "true");
  await closePicker(section.getByRole("button", { name: "Model for fable" }));
  await userEvent.click(section.getByRole("button", { name: "Remove example" }));
  const dialog = await openProfile("split");
  await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /^Shared|Read-only set/u }));
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "" } });
  await done(dialog);
  expect(modelChoices().section.getByRole("button", { name: "Remove fable" })).toBeEnabled();
});

it("brings back a narrowed list after switching back to all models with no other change, across reopening, and forgets it on discard", async () => {
  mock(allFixture());
  await open(1440, 1500);
  let dialog = await openProfile("broad");
  await userEvent.click(allSwitch(dialog));
  for (const name of ["hydrogen", "sprint", "example"]) await userEvent.click(pick(dialog, name));
  expect(ticked(dialog)).toEqual(["fable"]);
  await userEvent.click(allSwitch(dialog));
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  dialog = await openProfile("broad");
  await userEvent.click(allSwitch(dialog));
  expect(ticked(dialog)).toEqual(["fable"]);
  await done(dialog);
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull());
  dialog = await openProfile("broad");
  await userEvent.click(allSwitch(dialog));
  expect(ticked(dialog)).toEqual(["fable", "hydrogen", "sprint", "example"]);
});

it("never brings back an abandoned Skip permissions once nothing is unsaved, through closing or the open sheet", async () => {
  const narrow = { handle: handle(55), cells: { name: "narrow", description: "Uses one fictional model.", prompt: prompt(240), model: "@choices", modelChoices: ["sprint"], defaultModel: "sprint" } };
  mock(allFixture({ "subagents.definitions": v([narrow]) }));
  const seen = reviewingAll();
  await open(1440, 1500);
  let dialog = await openProfile("narrow");
  await userEvent.click(pick(dialog, "hydrogen"));
  await userEvent.click(within(dialog).getByRole("radio", { name: "Skip permissions" }));
  // Unticked again: exactly as saved, nothing unsaved (the bar behind the open sheet included).
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(screen.queryByRole("region", { name: "Unsaved changes", hidden: true })).toBeNull();
  // Ticked again in the same open sheet: Auto, never the abandoned mode.
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  await userEvent.click(pick(dialog, "hydrogen"));
  await done(dialog);
  dialog = await openProfile("narrow");
  await userEvent.click(pick(dialog, "hydrogen"));
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  await done(dialog);
  expect((await reviewedRows(seen))[0]!.cells).toEqual({ modelChoices: ["sprint", "hydrogen"], shareWithAntigravity: true });
});

it("never brings back native grants or limits edited and set aside before the draft ended, and keeps a saved restrictive mode", async () => {
  const external = rowsOf(roleProfiles)[1]!;
  const careful = { handle: handle(54), cells: { name: "careful", description: "Reads fictional notes carefully.", prompt: prompt(230), model: "@choices", modelChoices: ["hydrogen", "example"],
    defaultModel: "hydrogen", shareWithAntigravity: true, antigravityMode: "read-only" } };
  mock(allFixture({ "subagents.definitions": v([external, careful]) }));
  const seen = reviewingAll();
  await open(1440, 1500);
  let dialog = await openProfile("external-only");
  await userEvent.click(pick(dialog, "sprint"));
  await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "3" } });
  await userEvent.click(pick(dialog, "sprint"));
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  dialog = await openProfile("external-only");
  await userEvent.click(pick(dialog, "sprint"));
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /^Shared|Read-only set/u })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(null);
  await done(dialog);
  dialog = await openProfile("careful");
  await userEvent.click(pick(dialog, "fable"));
  await userEvent.click(pick(dialog, "fable"));
  await done(dialog);
  dialog = await openProfile("careful");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await done(dialog);
  expect((await reviewedRows(seen)).map((entry) => entry.cells)).toEqual([{ modelChoices: ["hydrogen", "example", "sprint"] }, {}]);
});

it("locks the alias of a new model while a profile depends on it, so the last native one can't be renamed away, and keeps unused aliases editable", async () => {
  const split = { handle: handle(53), cells: { name: "split", description: "Splits fictional work.", prompt: prompt(220), model: "@choices", modelChoices: "@all", defaultModel: "hydrogen",
    allowedTools: ["Read"], maxTurns: 7 } };
  const models = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow, { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
  mock(allFixture({ "subagents.definitions": v([split]), "subagents.models": models }));
  const seen = reviewingAll();
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  await addNativeChoice(/Atlas Mini/u);
  const { section } = modelChoices();
  expect(section.getByRole("textbox", { name: "Alias for mini" })).toBeEnabled();
  await userEvent.click(section.getByRole("button", { name: "Remove fable" }));
  const alias = section.getByRole("textbox", { name: "Alias for mini" });
  expect(alias).toBeDisabled();
  expect(alias).toHaveAttribute("title", "Used by split’s native settings. Its alias stays until that changes.");
  expect(section.getByRole("button", { name: "Remove mini" })).toBeDisabled();
  fireEvent.change(alias, { target: { value: "" } });
  expect(alias).toHaveValue("mini");
  alias.closest("li")!.scrollIntoView({ block: "center" });
  await shot("all-alias-locked", 1440);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows).toEqual([{ handle: handle(92), cells: {} }, { handle: handle(94), cells: {} },
    { cells: { name: "mini", model: "morgan:mini" } }]);
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")).toBeUndefined();
});

it("locks a new model's alias while a fixed list ticks it, and frees it once unticked", async () => {
  mock(allFixture({ "subagents.definitions": v([rowsOf(roleProfiles)[0]!]) }));
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  await addNativeChoice(/Atlas Mini/u);
  let dialog = await openProfile("mixed-reviewer");
  await userEvent.click(pick(dialog, "mini"));
  await done(dialog);
  expect(modelChoices().section.getByRole("textbox", { name: "Alias for mini" })).toBeDisabled();
  dialog = await openProfile("mixed-reviewer");
  await userEvent.click(pick(dialog, "mini"));
  await done(dialog);
  expect(modelChoices().section.getByRole("textbox", { name: "Alias for mini" })).toBeEnabled();
});

// ---- The agent's default model: offered only where negotiated (`subagentAgentDefault`) on top of every approved model ----
// Stored as every approved model with `defaultModel: "@agent-default"`: never an approved model, never shown raw.
const AGENT_DEFAULT_VALUE = "@agent-default";
const agentScope = { subagentAllModels: true, subagentAgentDefault: true } as const;
const agentFixture = (extra: Record<string, unknown> = {}) => async (group: Parameters<typeof fixture>[0]) => {
  const snapshot = await allFixture(extra)(group);
  return group === "delegation" ? { ...snapshot, subagentAgentDefault: true as const } : snapshot;
};
const anchored = { handle: handle(60), cells: { name: "anchored", description: "Follows the fictional agent’s configured model.", prompt: prompt(280), model: "@choices", modelChoices: "@all",
  defaultModel: AGENT_DEFAULT_VALUE, effort: "low" } };
const defaultSelect = (dialog: HTMLElement) => within(dialog).getByRole("combobox", { name: "Default model" }) as HTMLSelectElement;
/** A native dropdown isn't captured in a screenshot: its options are shown in place for the frame, then restored. */
async function dropdownShot(select: HTMLSelectElement, name: string, width: number) {
  if (!shots) return;
  select.size = select.options.length;
  select.style.height = "auto";
  select.scrollIntoView({ block: "center" });
  await shot(name, width);
  select.size = 0;
  select.style.height = "";
}

it.each([[1440, 1700], [390, 2000]] as const)("offers the agent's default model beside approved models only where negotiated, keeps effort independent, and reviews it by name, at %ipx", async (width, height) => {
  mock(agentFixture());
  const seen = reviewingAll({ effects: [{ code: "subagent-all-models" }] }, agentScope);
  await open(width, height);
  const dialog = await openProfile("broad");
  const select = defaultSelect(dialog);
  expect(defaultOptions(dialog)).toEqual([[AGENT_DEFAULT_VALUE, "Atlas’s default model"], ["fable", expect.stringMatching(/^fable · /u)], ["hydrogen", "hydrogen · Gemini 4 Hydrogen · Antigravity"],
    ["sprint", expect.stringMatching(/^sprint · /u)], ["example", "example · example-model-1 · Antigravity"]]);
  await dropdownShot(select, "agent-default-dropdown", width);
  fireEvent.change(select, { target: { value: AGENT_DEFAULT_VALUE } });
  expect(select).toHaveValue(AGENT_DEFAULT_VALUE);
  expect(select).not.toHaveAttribute("aria-invalid");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(dialog).toHaveTextContent(/A start that names no model runs the model configured for Atlas, not the conversation’s or the shared one\./u);
  // Effort stays the profile's own: kept, from every native effort.
  const effort = within(dialog).getByRole("combobox", { name: "Effort" });
  expect(effort).toHaveValue("medium");
  expect([...effort.querySelectorAll("option")].map((option) => option.value)).toContain("max");
  expect(dialog).toHaveTextContent(/Effort for Atlas’s default model\. Atlas may pick another supported effort per call\./u);
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Antigravity turns" })).toBeVisible();
  expect(dialog.textContent).not.toMatch(/@agent-default/u);
  select.scrollIntoView({ block: "center" });
  await shot("agent-default-selected", width);
  await done(dialog);
  const card = screen.getByRole("button", { name: /^broad/u });
  expect(card).toHaveTextContent("All models · Atlas’s default model");
  expect(card).toHaveTextContent("Native + Antigravity");
  expect(screen.getByRole("list", { name: "Profiles" }).textContent).not.toMatch(/@agent-default/u);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const review = await screen.findByRole("dialog", { name: /^Review/u });
  const rows = seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows;
  expect(rows.find((entry) => entry.handle === handle(47))!.cells).toEqual({ defaultModel: AGENT_DEFAULT_VALUE });
  expect(rows.filter((entry) => entry.handle !== handle(47)).every((entry) => Object.keys(entry.cells).length === 0)).toBe(true);
  expect(review).toHaveTextContent(/Default model: Agent’s default model/u);
  expect(review.textContent).not.toMatch(/@agent-default|@all|@choices|null/u);
  await shot("agent-default-review", width);
});

it("keeps Default model to approved models on an agent that negotiated every approved model but not its default model", async () => {
  mock(allFixture());
  await open(1440, 1500);
  const dialog = await openProfile("broad");
  expect(defaultOptions(dialog).map(([value]) => value)).toEqual(["fable", "hydrogen", "sprint", "example"]);
  await done(dialog);
  cleanup();
  // Nothing approved there: the fallback is said, not offered.
  mock(allFixture({ "subagents.models": { state: "unset" } }));
  await open(1440, 1500);
  const editor = await openProfile("editor");
  expect(within(editor).queryByRole("combobox", { name: "Default model" })).toBeNull();
  expect(within(editor).getByText("Atlas’s model", { selector: ".sa-static" })).toBeVisible();
  // An agent without every approved model has no switch, so nothing to offer it beside.
  cleanup();
  mock(async (group) => ({ ...await roleFixture()(group), ...(group === "delegation" ? { subagentAgentDefault: true as const } : {}) }));
  await open(1440, 1300);
  const reviewer = await openProfile("mixed-reviewer");
  expect(within(reviewer).queryByRole("switch")).toBeNull();
  expect([...defaultSelect(reviewer).options].map((option) => option.value)).not.toContain(AGENT_DEFAULT_VALUE);
});

it("tells aliases of the same model apart from the agent's default model, never guessing one for it, and goes back exactly as saved", async () => {
  const twins = v([{ handle: handle(96), cells: { name: "quick", model: "morgan:fast" } }, { handle: handle(97), cells: { name: "brisk", model: "morgan:fast" } }]);
  mock(agentFixture({ "subagents.models": twins, "subagents.definitions": v([anchored]) }));
  const seen = reviewingAll(undefined, agentScope, v([anchored]));
  await open(1440, 1500);
  expect(screen.getByRole("button", { name: /^anchored/u })).toHaveTextContent("All models · Atlas’s default model");
  expect(screen.getByRole("button", { name: /^anchored/u })).toHaveTextContent("Native");
  let dialog = await openProfile("anchored");
  expect(defaultSelect(dialog)).toHaveValue(AGENT_DEFAULT_VALUE);
  expect(defaultOptions(dialog)).toEqual([[AGENT_DEFAULT_VALUE, "Atlas’s default model"], ["quick", expect.stringMatching(/^quick · /u)], ["brisk", expect.stringMatching(/^brisk · /u)]]);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("low");
  fireEvent.change(defaultSelect(dialog), { target: { value: "brisk" } });
  expect(defaultSelect(dialog)).toHaveValue("brisk");
  fireEvent.change(defaultSelect(dialog), { target: { value: "quick" } });
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("low");
  await done(dialog);
  expect((await reviewedRows(seen))[0]!.cells).toEqual({ defaultModel: "quick" });
  await closeReview();
  // Revert, and choosing it again, are exactly as saved.
  dialog = await openProfile("anchored");
  await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
  expect(defaultSelect(dialog)).toHaveValue(AGENT_DEFAULT_VALUE);
  fireEvent.change(defaultSelect(dialog), { target: { value: "brisk" } });
  fireEvent.change(defaultSelect(dialog), { target: { value: AGENT_DEFAULT_VALUE } });
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // Neither alias is held for it, and it is never listed as an approved model.
  const { section, list } = modelChoices();
  expect(section.getByRole("button", { name: "Remove quick" })).toBeEnabled();
  expect(section.getByRole("button", { name: "Remove brisk" })).toBeEnabled();
  expect(list.textContent).not.toMatch(/agent-default|default model/u);
});

it("keeps the fallback with nothing approved until the agent's default model is chosen, stays on with it, says how to limit it, and adds the first Antigravity model", async () => {
  mock(agentFixture({ "subagents.models": { state: "unset" } }));
  const seen = reviewingAll(undefined, agentScope);
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  // A specific model: offered beside it, and back exactly as saved.
  let dialog = await openProfile("translator");
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(defaultOptions(dialog)).toEqual([["@fallback", expect.stringMatching(/ · specific model$/u)], [AGENT_DEFAULT_VALUE, "Atlas’s default model"]]);
  fireEvent.change(defaultSelect(dialog), { target: { value: AGENT_DEFAULT_VALUE } });
  expect(defaultOptions(dialog)[0]).toEqual(["@fallback", expect.stringMatching(/ · specific model$/u)]);
  fireEvent.change(defaultSelect(dialog), { target: { value: "@fallback" } });
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  dialog = await openProfile("editor");
  expect(defaultOptions(dialog)).toEqual([["@fallback", "Atlas’s model"], [AGENT_DEFAULT_VALUE, "Atlas’s default model"]]);
  expect(defaultSelect(dialog)).toHaveValue("@fallback");
  expect(scopeNote(dialog)).toHaveTextContent("No approved models yet, so it runs Atlas’s model.");
  fireEvent.change(defaultSelect(dialog), { target: { value: AGENT_DEFAULT_VALUE } });
  expect(scopeNote(dialog)).toHaveTextContent("No approved models yet, so it runs Atlas’s default model; models you approve later join it. To limit it, approve a model first.");
  await shot("agent-default-empty", 1440);
  // Off has no list to limit it to: it stays on, as it is, and says so rather than looking limited.
  await userEvent.click(allSwitch(dialog));
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(within(dialog).queryByRole("group", { name: "Models" })).toBeNull();
  expect(within(dialog).getByText(/^No approved models to limit it to yet/u)).toHaveTextContent("No approved models to limit it to yet, so it still allows all approved models with Atlas’s default model. Add an approved model, then turn this off to tick the ones it may use.");
  expect(within(dialog).getByRole("button", { name: "Add an approved model" })).toBeVisible();
  expect(defaultSelect(dialog)).toHaveValue(AGENT_DEFAULT_VALUE);
  await shot("agent-default-cant-limit", 1440);
  await done(dialog);
  expect(screen.getByRole("button", { name: /^editor/u })).toHaveTextContent("All models · Atlas’s default model");
  // The first Antigravity model joins it: Antigravity turns on Auto, native turns still there, no sharing flag.
  await addApproved(/Example Nova/u, "Antigravity");
  dialog = await openProfile("editor");
  expect(defaultSelect(dialog)).toHaveValue(AGENT_DEFAULT_VALUE);
  expect(defaultOptions(dialog).map(([value]) => value)).toEqual([AGENT_DEFAULT_VALUE, "example-nova"]);
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  await done(dialog);
  const rows = await reviewedRows(seen);
  expect(rows.find((entry) => entry.handle === handle(45))!.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: AGENT_DEFAULT_VALUE });
  expect(rows.filter((entry) => entry.handle !== handle(45)).every((entry) => Object.keys(entry.cells).length === 0)).toBe(true);
});

it("gives native turns to an Antigravity-only inventory through the agent's default model, sets their settings aside for an Antigravity default, and keeps the draft across reopening", async () => {
  const outward = { handle: handle(61), cells: { name: "outward", description: "Works on fictional notes, mostly in Antigravity.", prompt: prompt(260), model: "@choices", modelChoices: "@all",
    defaultModel: "hydrogen", antigravityMode: "read-only", effort: "high" } };
  mock(agentFixture({ "subagents.models": v([hydrogenRow]), "subagents.definitions": v([outward]) }));
  const seen = reviewingAll(undefined, agentScope, v([outward]));
  await open(1440, 1500);
  expect(screen.getByRole("button", { name: /^outward/u })).not.toHaveTextContent("Native");
  let dialog = await openProfile("outward");
  const toolsSource = () => within(dialog).queryByRole("radiogroup", { name: "Tools source" });
  expect(toolsSource()).toBeNull();
  expect(defaultOptions(dialog)).toEqual([[AGENT_DEFAULT_VALUE, "Atlas’s default model"], ["hydrogen", "hydrogen · Gemini 4 Hydrogen · Antigravity"]]);
  // An unrelated edit keeps the draft open, so what is set aside stays with it.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Effort" }), { target: { value: "medium" } });
  fireEvent.change(defaultSelect(dialog), { target: { value: AGENT_DEFAULT_VALUE } });
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("medium");
  await userEvent.click(within(toolsSource()!).getByRole("radio", { name: "Own list" }));
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "5" } });
  // An Antigravity default again: native settings are set aside, not dropped, and come back with it after reopening.
  fireEvent.change(defaultSelect(dialog), { target: { value: "hydrogen" } });
  expect(toolsSource()).toBeNull();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await done(dialog);
  dialog = await openProfile("outward");
  expect(defaultSelect(dialog)).toHaveValue("hydrogen");
  fireEvent.change(defaultSelect(dialog), { target: { value: AGENT_DEFAULT_VALUE } });
  expect(within(toolsSource()!).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(5);
  await done(dialog);
  dialog = await openProfile("outward");
  expect(defaultSelect(dialog)).toHaveValue(AGENT_DEFAULT_VALUE);
  expect(within(toolsSource()!).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await done(dialog);
  expect(screen.getByRole("button", { name: /^outward/u })).toHaveTextContent("Native + Antigravity");
  const cells = (await reviewedRows(seen))[0]!.cells;
  expect(cells).toEqual({ defaultModel: AGENT_DEFAULT_VALUE, effort: "medium", allowedTools: expect.arrayContaining(["Read"]), maxTurns: 5 });
  expect(cells).not.toHaveProperty("shareWithAntigravity");
});

it("turns off to the exact approved list with a named default asked for, back on to the agent's default model, and holds no native model for its own settings", async () => {
  const settled = { handle: handle(62), cells: { name: "settled", description: "Keeps fictional notes in order.", prompt: prompt(240), model: "@choices", modelChoices: "@all",
    defaultModel: AGENT_DEFAULT_VALUE, allowedTools: ["Read"], maxTurns: 4 } };
  const models = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow, { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } }]);
  mock(agentFixture({ "subagents.models": models, "subagents.definitions": v([settled]) }));
  const seen = reviewingAll(undefined, agentScope, v([settled]));
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  let dialog = await openProfile("settled");
  await userEvent.click(allSwitch(dialog));
  expect(ticked(dialog)).toEqual(["fable", "hydrogen", "sprint"]);
  expect(defaultSelect(dialog)).toHaveValue("");
  expect(defaultSelect(dialog)).toHaveAttribute("aria-invalid", "true");
  expect(defaultOptions(dialog).map(([value]) => value)).toEqual(["", "fable", "hydrogen", "sprint"]);
  expect(dialog).toHaveTextContent(/Atlas’s default model isn’t an approved model, so a fixed list can’t keep it as the default\. It can use 3 models, so choose the one it runs when Atlas names none\./u);
  // Its Antigravity models stay authorized, and its native settings stay in use.
  expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(4);
  await userEvent.click(allSwitch(dialog));
  expect(defaultSelect(dialog)).toHaveValue(AGENT_DEFAULT_VALUE);
  await done(dialog);
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // Its own native settings run on the agent's default model, so no native model is held for them.
  const { section } = modelChoices();
  await userEvent.click(section.getByRole("button", { name: "Remove fable" }));
  expect(section.getByRole("button", { name: "Remove sprint" })).toBeEnabled();
  await userEvent.click(section.getByRole("button", { name: "Remove sprint" }));
  dialog = await openProfile("settled");
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(4);
  // Narrowed now to the one Antigravity model left, with the authorization every approved model gave it.
  await userEvent.click(allSwitch(dialog));
  expect(ticked(dialog)).toEqual(["hydrogen"]);
  expect(within(dialog).queryByRole("radiogroup", { name: "Tools source" })).toBeNull();
  await done(dialog);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.map((row) => row.handle)).toEqual([handle(92)]);
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows[0]!.cells)
    .toEqual({ modelChoices: ["hydrogen"], defaultModel: null, shareWithAntigravity: true, allowedTools: null, maxTurns: null });
});

it("shows the agent's default model by name while approved models can't be read", async () => {
  mock(agentFixture({ "subagents.models": { state: "oversized", count: 33 }, "subagents.definitions": v([anchored]) }));
  await open(1440, 1300);
  const card = screen.getByRole("button", { name: /^anchored/u });
  expect(card).toHaveTextContent("All models · Atlas’s default model");
  expect(card).toHaveTextContent("Sources not known");
  const dialog = await openProfile("anchored");
  expect(within(dialog).queryByRole("switch")).toBeNull();
  expect(within(dialog).getByText(/^All approved models, now and later, default Atlas’s default model\. Kept as saved\./u)).toBeVisible();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toBeDisabled();
  expect(dialog.textContent).not.toMatch(/@agent-default/u);
});

it("asks for a default when Revert brings back an every-model default whose last alias is gone, offering the fallback or the agent's default model", async () => {
  const solo = { handle: handle(63), cells: { name: "solo", description: "Uses the one fictional approved model.", prompt: prompt(250), model: "@choices", modelChoices: "@all", defaultModel: "fable" } };
  mock(agentFixture({ "subagents.models": v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }]), "subagents.definitions": v([solo]) }));
  const seen = reviewingAll(undefined, agentScope, v([solo]));
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  const review = async () => {
    seen.intent = undefined;
    await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
    await waitFor(() => expect(seen.intent).toBeDefined());
    const edits = seen.intent!.edits;
    await closeReview();
    return { profile: edits.find((edit) => edit.field === "subagents.definitions")?.rows[0]?.cells, models: edits.find((edit) => edit.field === "subagents.models")?.rows };
  };
  let dialog = await openProfile("solo");
  fireEvent.change(defaultSelect(dialog), { target: { value: AGENT_DEFAULT_VALUE } });
  await done(dialog);
  // The agent's default model holds no alias, so the last one can go.
  await userEvent.click(modelChoices().section.getByRole("button", { name: "Remove fable" }));
  dialog = await openProfile("solo");
  expect(defaultSelect(dialog)).toHaveValue(AGENT_DEFAULT_VALUE);
  await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
  // Exactly as saved: its default isn't approved any more, so it is asked for, never shown as the fallback.
  expect(allSwitch(dialog)).toHaveAttribute("aria-checked", "true");
  expect(defaultSelect(dialog)).toHaveValue("");
  expect(defaultSelect(dialog)).toHaveAttribute("aria-invalid", "true");
  expect(defaultOptions(dialog)).toEqual([["", "fable (not one it may use)"], ["@fallback", "Atlas’s model"], [AGENT_DEFAULT_VALUE, "Atlas’s default model"]]);
  expect(dialog).toHaveTextContent(/fable isn’t an approved model now\. Choose what it runs when Atlas names no model\./u);
  expect(scopeNote(dialog)).toHaveTextContent("No approved models yet, so its default can’t run. Choose what it runs below, or approve a model.");
  expect(dialog.textContent).not.toMatch(/@agent-default|@fallback|@all/u);
  defaultSelect(dialog).scrollIntoView({ block: "center" });
  await shot("agent-default-revert-missing", 1440);
  await done(dialog);
  let sent = await review();
  expect(sent.profile).toBeUndefined();
  expect(sent.models).toEqual([]);
  // The fallback it can run: the agent's own model.
  dialog = await openProfile("solo");
  fireEvent.change(defaultSelect(dialog), { target: { value: "@fallback" } });
  expect(defaultSelect(dialog)).toHaveValue("@fallback");
  expect(defaultSelect(dialog)).not.toHaveAttribute("aria-invalid");
  await done(dialog);
  sent = await review();
  expect(sent.profile).toEqual({ model: null, modelChoices: null, defaultModel: null });
  // Or the agent's default model, chosen deliberately.
  dialog = await openProfile("solo");
  fireEvent.change(defaultSelect(dialog), { target: { value: AGENT_DEFAULT_VALUE } });
  await done(dialog);
  sent = await review();
  expect(sent.profile).toEqual({ defaultModel: AGENT_DEFAULT_VALUE });
  expect(sent.models).toEqual([]);
});

it("never drafts an alias typed into a form it can't take, keeping the valid one until corrected, so the agent's default model never leaks from it", async () => {
  mock(agentFixture({ "subagents.models": v([hydrogenRow]), "subagents.definitions": v([anchored]) }));
  const seen = reviewingAll(undefined, agentScope, v([anchored]));
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  // With only an Antigravity model approved, the agent's default model is its native route: moving between them is said.
  let dialog = await openProfile("anchored");
  expect(scopeNote(dialog)).toHaveTextContent("Atlas picks any approved model per call: hydrogen, and any approved later. Moving between a native and an Antigravity model starts a fresh session with only Atlas’s handoff.");
  await done(dialog);
  await addNativeChoice(/Atlas Mini/u);
  const section = () => modelChoices().section;
  const alias = () => section().getByRole("textbox", { name: "Alias for mini" });
  alias().focus();
  fireEvent.change(alias(), { target: { value: AGENT_DEFAULT_VALUE } });
  expect(alias()).toHaveValue(AGENT_DEFAULT_VALUE);
  expect(alias()).toHaveAttribute("aria-invalid", "true");
  expect(alias().closest("li")).toHaveTextContent(/Use lowercase letters, digits and hyphens, up to 40 characters\. Your changes keep mini until it’s fixed\./u);
  alias().closest("li")!.scrollIntoView({ block: "center" });
  await shot("alias-invalid", 1440);
  // In no shared, role or default choice: the draft still holds mini, and a new profile asks for its default.
  const sharedValues = () => [...document.querySelectorAll<HTMLOptionElement>("#sa-shared-model option")].map((option) => option.value);
  expect(sharedValues()).not.toContain(`choice:${AGENT_DEFAULT_VALUE}`);
  expect(sharedValues()).toContain("choice:mini");
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  dialog = await screen.findByRole("dialog", { name: "New profile" });
  expect(defaultOptions(dialog)).toEqual([["", "Choose a default model"], [AGENT_DEFAULT_VALUE, "Atlas’s default model"], ["hydrogen", "hydrogen · Gemini 4 Hydrogen · Antigravity"],
    ["mini", expect.stringMatching(/^mini · /u)]]);
  expect(scopeNote(dialog)).toHaveTextContent("Atlas picks any approved model per call: hydrogen, mini, and any approved later.");
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "helper" } });
  dialog = await screen.findByRole("dialog", { name: "helper" });
  await done(dialog);
  // Leaving the field brought back the alias the draft kept.
  expect(alias()).toHaveValue("mini");
  expect(alias()).not.toHaveAttribute("aria-invalid");
  // A profile's name is refused the same way; corrected, the new alias is offered everywhere.
  fireEvent.change(alias(), { target: { value: "anchored" } });
  expect(alias().closest("li")).toHaveTextContent(/Another approved model, profile or route already uses this name\./u);
  fireEvent.change(alias(), { target: { value: "nova" } });
  expect(section().getByRole("textbox", { name: "Alias for nova" })).not.toHaveAttribute("aria-invalid");
  expect(sharedValues()).toContain("choice:nova");
  dialog = await openProfile("helper");
  expect(defaultOptions(dialog).map(([value]) => value)).toEqual(["", AGENT_DEFAULT_VALUE, "hydrogen", "nova"]);
  fireEvent.change(defaultSelect(dialog), { target: { value: "nova" } });
  await done(dialog);
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.at(-1)!.cells).toEqual({ name: "nova", model: "morgan:mini" });
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows.at(-1)!.cells).toEqual({ name: "helper", model: "@choices", modelChoices: "@all", defaultModel: "nova" });
  expect(JSON.stringify(seen.intent)).not.toContain(AGENT_DEFAULT_VALUE);
});

// ---- An alias edit never takes a model away from a profile that depends on it ----
/** Review the draft as it stands: the profiles and approved models edits sent, then back to editing. */
const reviewNow = async (seen: ReturnType<typeof reviewingAll>) => {
  seen.intent = undefined;
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  const edits = seen.intent!.edits;
  await closeReview();
  return { profiles: edits.find((edit) => edit.field === "subagents.definitions")?.rows, models: edits.find((edit) => edit.field === "subagents.models")?.rows };
};

it("keeps a profile's own native restrictions when one new alias is typed as another's, and holds the last native model for them", async () => {
  const guarded = { handle: handle(64), cells: { name: "guarded", description: "Reads fictional notes with a few tools.", prompt: prompt(260), model: "@choices", modelChoices: "@all",
    defaultModel: "hydrogen", allowedTools: ["Read"], maxTurns: 6 } };
  mock(agentFixture({ "subagents.models": v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow]), "subagents.definitions": v([guarded]) }));
  const seen = reviewingAll(undefined, agentScope, v([guarded]));
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  await addNativeChoice(/Atlas Mini/u);
  await addNativeChoice(/Atlas Standard/u);
  const section = () => modelChoices().section;
  await userEvent.click(section().getByRole("button", { name: "Remove fable" }));
  // Typed as the other new alias: refused before it reaches the draft, so both stay native models it may use.
  const standard = () => section().getByRole("textbox", { name: "Alias for standard" });
  standard().focus();
  fireEvent.change(standard(), { target: { value: "mini" } });
  expect(standard()).toHaveValue("mini");
  expect(standard()).toHaveAttribute("aria-invalid", "true");
  expect(standard()).toBeEnabled();
  expect(standard().closest("li")).toHaveTextContent(/Another approved model, profile or route already uses this name\. Your changes keep standard until it’s fixed\./u);
  expect(section().getByRole("textbox", { name: "Alias for mini" })).not.toHaveAttribute("aria-invalid");
  // Recoverable: leaving keeps standard.
  standard().blur();
  await waitFor(() => expect(standard()).toHaveValue("standard"));
  expect(standard()).not.toHaveAttribute("aria-invalid");
  let sent = await reviewNow(seen);
  expect(sent.profiles).toBeUndefined();
  expect(sent.models).toEqual([{ handle: handle(92), cells: {} }, { cells: { name: "mini", model: "morgan:mini" } }, { cells: { name: "standard", model: "morgan:standard" } }]);
  // A free alias is taken.
  fireEvent.change(standard(), { target: { value: "quill" } });
  const quill = section().getByRole("textbox", { name: "Alias for quill" });
  expect(quill).not.toHaveAttribute("aria-invalid");
  // The other native model left is held for its restrictions; a profile named like it takes nothing away.
  await userEvent.click(section().getByRole("button", { name: "Remove quill" }));
  expect(section().getByRole("button", { name: "Remove mini" })).toBeDisabled();
  expect(section().getByRole("button", { name: "Remove mini" })).toHaveAttribute("title", "Used by guarded’s native settings. Change those first.");
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  let dialog = await screen.findByRole("dialog", { name: "New profile" });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "mini" } });
  dialog = await screen.findByRole("dialog", { name: "mini" });
  await done(dialog);
  expect(section().getByRole("button", { name: "Remove mini" })).toBeDisabled();
  dialog = await openProfile("guarded");
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(6);
  await done(dialog);
  sent = await reviewNow(seen);
  expect(sent.profiles!.find((row) => row.handle === handle(64))!.cells).toEqual({});
  expect(sent.models).toEqual([{ handle: handle(92), cells: {} }, { cells: { name: "mini", model: "morgan:mini" } }]);
  section().getByRole("button", { name: "Remove mini" }).closest("li")!.scrollIntoView({ block: "center" });
  await shot("alias-held", 1440);
});

it("keeps a profile's own Antigravity mode when one new Antigravity alias is typed as another's, and holds the last one for it", async () => {
  const moded = { handle: handle(65), cells: { name: "moded", description: "Edits fictional notes, read only in Antigravity.", prompt: prompt(270), model: "@choices", modelChoices: "@all",
    defaultModel: "fable", antigravityMode: "read-only" } };
  mock(agentFixture({ "subagents.models": v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow]), "subagents.definitions": v([moded]) }));
  const seen = reviewingAll(undefined, agentScope, v([moded]));
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  onTestFinished(lateFrames(16));
  await open(1440, 1500);
  await addApproved(/Example Nova/u, "Antigravity");
  await addApproved(/^example-model-1/u, "Antigravity");
  const section = () => modelChoices().section;
  await userEvent.click(section().getByRole("button", { name: "Remove hydrogen" }));
  const second = () => section().getByRole("textbox", { name: "Alias for example-model-1" });
  second().focus();
  fireEvent.change(second(), { target: { value: "example-nova" } });
  expect(second()).toHaveAttribute("aria-invalid", "true");
  second().blur();
  await waitFor(() => expect(second()).toHaveValue("example-model-1"));
  let sent = await reviewNow(seen);
  expect(sent.profiles).toBeUndefined();
  expect(sent.models!.map((row) => row.cells.name ?? row.handle)).toEqual([handle(90), "example-nova", "example-model-1"]);
  await userEvent.click(section().getByRole("button", { name: "Remove example-model-1" }));
  expect(section().getByRole("button", { name: "Remove example-nova" })).toHaveAttribute("title", "Used by moded’s Antigravity mode. Change those first.");
  const dialog = await openProfile("moded");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await done(dialog);
  sent = await reviewNow(seen);
  expect(sent.profiles).toBeUndefined();
  expect(sent.models!.map((row) => row.cells.name ?? row.handle)).toEqual([handle(90), "example-nova"]);
});

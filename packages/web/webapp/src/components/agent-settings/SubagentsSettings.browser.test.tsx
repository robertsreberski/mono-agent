import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { parseSettingsV2PreviewInput } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../../api";
import { CapabilityBrowserPreview } from "../../test/CapabilityBrowserPreview";
import { lateFrames } from "../../test/late-frames";
import { tabInModal } from "../../test/modal-focus";
import { background, fixture, groups, handle, mock, v } from "../../test/subagents-settings-fixture";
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
    .toEqual([["Background and limits", false], ["Shared profile settings", false], ["Model choices", false], ["What subagents inherit", false]]);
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
  expect(within(dialog).getByRole("combobox", { name: "Model" })).toHaveValue("choice:fable");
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
  expect(models.getByText(/offered choices by name; the order here is only the file’s order/u)).toBeVisible();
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
  expect(screen.getByRole("button", { name: "Add model choice" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
  expect(screen.getByRole("list", { name: "What stops setup" })).toHaveTextContent("The saved profiles can’t be read here");
});

const antigravityRows = v([
  { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity CLI.", prompt: { bytes: 900, digest: "d".repeat(12) },
    model: "@antigravity-cli", antigravityModel: "example-model-1", antigravityMode: "accept-edits", effort: "high" } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } },
]);
it.each([[1440, 1300], [390, 1700]] as const)("edits an Antigravity CLI profile in the same sheet with its own mode, model and effort, and no price field, at %ipx", async (width, height) => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": antigravityRows, "subagents.definitions.defaults.disallowedTools": { state: "unset" } }));
  await open(width, height);
  const row = screen.getByRole("button", { name: /^gemini-builder/u });
  expect(row).toHaveTextContent("Antigravity CLI · example-model-1");
  expect(row).toHaveTextContent("Accept edits · own tools");
  await shot("antigravity-list", width);
  await userEvent.click(row);
  const dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  expect(within(dialog).getByRole("combobox", { name: "Model" })).toHaveValue("antigravity");
  expect(within(dialog).getByRole("textbox", { name: "Antigravity model" })).toHaveValue("example-model-1");
  expect(within(dialog).getByRole("radio", { name: "Accept edits" })).toBeChecked();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("high");
  expect([...within(dialog).getByRole("combobox", { name: "Effort" }).querySelectorAll("option")].map((option) => option.value)).toEqual(["", "none", "low", "medium", "high", "xhigh", "max"]);
  expect(within(dialog).getByRole("heading", { name: "Tools and permissions" })).toBeVisible();
  expect(within(dialog).queryByRole("radiogroup", { name: "Tools source" })).toBeNull();
  expect(within(dialog).queryByRole("radiogroup", { name: "MCP servers source" })).toBeNull();
  expect(within(dialog).queryByLabelText("Model turns")).toBeNull();
  expect(within(dialog).getByText(/never falls back to another model/u)).toBeVisible();
  expect(within(dialog).getAllByRole("radio").filter((radio) => radio.getAttribute("name")?.endsWith("-agy-mode")).map((radio) => radio.parentElement?.textContent)).toEqual(["Read only", "Accept edits", "Auto", "Skip permissions"]);
  expect(within(dialog).queryByRole("combobox", { name: "Price at" })).toBeNull();
  expect(within(dialog).queryByRole("alert")).toBeNull();
  fireEvent.click(within(dialog).getByRole("radio", { name: "Read only" }));
  await shot("antigravity-sheet", width);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toHaveTextContent("1 unsaved change");
});

it("switches a built-in profile to Antigravity CLI, dropping settings its loop cannot use, and names conflicting blocks", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": antigravityRows }));
  await open(1440, 1300);
  await userEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
  const dialog = await screen.findByRole("dialog", { name: "reviewer" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "antigravity" } });
  expect(await within(dialog).findByRole("heading", { name: "Tools and permissions" })).toBeVisible();
  // The fixture shares a block on Exec, which Antigravity's own tools cannot honor.
  expect(within(dialog).getByRole("alert")).toHaveTextContent(/can’t honor the blocks on Exec/u);
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "shared" } });
  expect(within(dialog).queryByRole("heading", { name: "Tools and permissions" })).toBeNull();
  expect(within(dialog).getByRole("radiogroup", { name: "Tools source" })).toBeVisible();
});

it("brings back what a built-in profile had after a round trip through Antigravity CLI, and Revert resets every choice", async () => {
  const rows = v([...(antigravityRows.state === "value" ? antigravityRows.value as readonly { handle: string; cells: Record<string, unknown> }[] : []),
    { handle: handle(42), cells: { name: "researcher", description: "Collects fictional sources for a brief.", prompt: { bytes: 500, digest: "d".repeat(12) },
      allowedTools: ["Read", "Grep"], disallowedTools: ["Bash"], mcpServers: ["harbor-docs"], maxTurns: 30, effort: "minimal" } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": rows, "subagents.definitions.defaults.disallowedTools": { state: "unset" } }));
  await open(1440, 1300);
  await userEvent.click(screen.getByRole("button", { name: /^researcher/u }));
  const dialog = await screen.findByRole("dialog", { name: "researcher" });
  const model = () => within(dialog).getByRole("combobox", { name: "Model" });
  fireEvent.change(model(), { target: { value: "antigravity" } });
  expect(await within(dialog).findByRole("heading", { name: "Tools and permissions" })).toBeVisible();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Antigravity model" }), { target: { value: "example-model-2" } });
  fireEvent.change(model(), { target: { value: "shared" } });
  // Own tools, blocks, servers, turns and effort are back exactly as saved.
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(within(dialog).getByRole("radiogroup", { name: "MCP servers source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(30);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("minimal");
  // Returning to Antigravity CLI brings back its own unsaved model too.
  fireEvent.change(model(), { target: { value: "antigravity" } });
  expect(within(dialog).getByRole("textbox", { name: "Antigravity model" })).toHaveValue("example-model-2");
  // Revert puts the sheet itself back to the saved profile, not just the draft.
  await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
  expect(model()).toHaveValue("shared");
  expect(within(dialog).queryByRole("heading", { name: "Tools and permissions" })).toBeNull();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(30);
});

it("prices Antigravity CLI automatically, so no model choice is used for pricing, and offers the route only when the agent does", async () => {
  const rows = v([{ handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity CLI.", prompt: { bytes: 900, digest: "d".repeat(12) },
    model: "@antigravity-cli", antigravityModel: "example-model-1" } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": rows, "subagents.definitions.defaults.disallowedTools": { state: "unset" } }));
  await open(1440, 1300);
  expect(screen.queryByText(/\(pricing\)/u)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /^gemini-builder/u }));
  const dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  expect(within(dialog).queryByRole("combobox", { name: "Price at" })).toBeNull();
  await userEvent.keyboard("{Escape}");
  cleanup();
  // An agent from before Antigravity CLI never sends the marker: the route isn't offered.
  mock(async (group) => { const { antigravity: _marker, ...earlier } = fixture(group); return earlier; });
  await open(1440, 1300);
  await userEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
  const plain = await screen.findByRole("dialog", { name: "reviewer" });
  expect([...within(plain).getByRole("combobox", { name: "Model" }).querySelectorAll("option")].map((option) => option.value)).not.toContain("antigravity");
});

const cliModels = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } },
  { handle: handle(92), cells: { name: "hydrogen-low", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" } },
  { handle: handle(93), cells: { name: "hydrogen-medium", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen-medium" } }]);
const cliProfiles = v([
  { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity CLI.", prompt: { bytes: 900, digest: "d".repeat(12) }, model: "@antigravity-cli", antigravityDefault: "hydrogen-low" } },
  { handle: handle(43), cells: { name: "quick-reader", description: "Reads fictional notes quickly.", prompt: { bytes: 400, digest: "d".repeat(12) }, model: "@antigravity-cli",
    antigravityMode: "read-only", antigravityChoices: ["hydrogen-medium"] } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } }]);

const hydrogenEfforts = ["low", "medium", "high", "xhigh"].map((effort) => `${effort}=gemini-4-hydrogen-${effort}`);
const hydrogenRow = { handle: handle(92), cells: { name: "hydrogen", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen", antigravityEfforts: hydrogenEfforts, label: "Gemini 4 Hydrogen" } };
const mixedModels = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow,
  { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } },
  { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
const sharingProfiles = v([
  { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity CLI.", prompt: { bytes: 900, digest: "d".repeat(12) }, model: "@antigravity-cli", antigravityDefault: "hydrogen", effort: "high" } },
  { handle: handle(43), cells: { name: "quick-reader", description: "Reads fictional notes quickly.", prompt: { bytes: 400, digest: "d".repeat(12) }, model: "@antigravity-cli",
    antigravityMode: "read-only", antigravityChoices: ["hydrogen"], effort: "low" } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) }, model: "sprint" } }]);
const listing = { version: 2, process: { pid: 1, startedAt: "2026-01-02T03:04:05.000Z" }, status: "ok", checkedAt: "2026-01-02T03:04:05.000Z",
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
  const details = [...document.querySelectorAll<HTMLDetailsElement>(".sa-sections > details")].find((d) => d.textContent?.includes("Model choices"))!;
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

it.each([[1440, 1500], [390, 1900]] as const)("keeps native and Antigravity CLI choices in one list, each with the same model picker and no effort or default, at %ipx", async (width, height) => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  // Frames land late, as on a loaded runner: focus returns once the closed picker has left the page.
  onTestFinished(lateFrames(16));
  await open(width, height);
  const { details, section, list } = modelChoices();
  expect(details.querySelectorAll(".sa-model-list")).toHaveLength(1);
  expect([...list.querySelectorAll(".sa-choice-name")].map((node) => node.textContent)).toEqual(["fable", "hydrogen", "sprint", "example"]);
  // Every row, native or Antigravity CLI, saved or not, has the same model picker; an Antigravity CLI one says so quietly inside it.
  const hydrogen = section.getByRole("button", { name: "Model for hydrogen" });
  expect(hydrogen).toHaveTextContent("Gemini 4 Hydrogen");
  expect(hydrogen.querySelector(".model-selector__source")).toHaveTextContent("Antigravity");
  expect(section.getByRole("button", { name: "Model for fable" }).querySelector(".model-selector__source")).toBeNull();
  expect(section.getByRole("button", { name: "Model for example" })).toHaveTextContent("example-model-1");
  // No effort, default, price or source controls in the list, and no listing or extra buttons outside the pickers.
  expect(details).not.toHaveTextContent(/Supports effort|Make default|Price/u);
  expect(section.queryByText("Default", { exact: true })).toBeNull();
  expect(section.queryByRole("radiogroup")).toBeNull();
  expect(section.queryByRole("button", { name: /List/u })).toBeNull();
  expect(section.getAllByRole("button", { name: "Add model choice" })).toHaveLength(1);
  await shot("antigravity-models", width);
  await commands.emulateColorScheme("dark");
  await shot("antigravity-models-dark", width);
  await commands.emulateColorScheme("light");
  // Opening a saved Antigravity CLI choice's picker lists nothing by itself; listing is a deliberate action inside it.
  await userEvent.click(hydrogen);
  expect(sourceOption("Antigravity CLI")).toBeChecked();
  // Profiles use it, so it keeps its source.
  expect(sourceOption("Native")).toHaveAttribute("aria-disabled", "true");
  expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Not listed yet/u);
  expect(discover).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "List models from agy" }));
  await waitFor(() => expect(discover).toHaveBeenCalledOnce());
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/agy listed 3 models/u));
  const options = () => [...document.querySelectorAll<HTMLElement>("[data-slot='model-selector-item']")].map((item) => [item.querySelector(".model-selector__item-name")?.textContent, item.getAttribute("aria-disabled") === "true"]);
  // Each listed model once: the grouped model is this choice, the exact one is taken by another, the new one is open.
  expect(options()).toEqual([["Gemini 4 Hydrogen", false], ["example-model-1", true], ["Example Nova", false]]);
  await closePicker(hydrogen);
  // Opened again, the listing is kept and nothing is listed again by itself.
  await userEvent.click(hydrogen);
  await waitFor(() => expect(options()).toHaveLength(3));
  expect(discover).toHaveBeenCalledOnce();
  await shot("antigravity-model-picker", width);
  await commands.emulateColorScheme("dark");
  await shot("antigravity-model-picker-dark", width);
  await commands.emulateColorScheme("light");
  await closePicker(hydrogen);
  // Two profiles share the one saved model with their own default model and effort, below it.
  for (const [name, effort] of [["gemini-builder", "high"], ["quick-reader", "low"]] as const) {
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`, "u") }));
    const dialog = await screen.findByRole("dialog", { name });
    const select = within(dialog).getByRole("combobox", { name: "Effort" });
    expect(select).toHaveValue(effort);
    expect([...select.querySelectorAll("option")].map((option) => option.value)).toEqual(["", "low", "medium", "high", "xhigh"]);
    if (name === "gemini-builder") {
      expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen");
      select.scrollIntoView({ block: "center" });
      await shot("antigravity-profile-defaults", width);
      await commands.emulateColorScheme("dark");
      await shot("antigravity-profile-defaults-dark", width);
      await commands.emulateColorScheme("light");
    } else expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveDisplayValue("Its only model · hydrogen");
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  }
});

it.each([[1440, 1300], [390, 1500]] as const)("adds a choice in a compact editor: model with its source chosen inside the picker, then a suggested alias, at %ipx", async (width, height) => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  const seen = reviewing();
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  // Frames land late, as on a loaded runner: the picker's close must still finish before the sheet's next tap.
  onTestFinished(lateFrames(16));
  await open(width, height);
  const { section, list } = modelChoices();
  const add = section.getByRole("button", { name: "Add model choice" });
  await userEvent.click(add);
  let dialog = await screen.findByRole("dialog", { name: "Add model choice" });
  const fields = () => [...dialog.querySelectorAll(".sa-sheet-field > label")].map((label) => label.textContent);
  expect(fields()).toEqual(["Model", "Alias"]);
  expect(within(dialog).getByRole("button", { name: "Add" })).toBeDisabled();
  // Cancel leaves nothing behind.
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(list.children).toHaveLength(4);
  expect(add).toHaveFocus();
  expect(discover).not.toHaveBeenCalled();
  await userEvent.click(add);
  dialog = await screen.findByRole("dialog", { name: "Add model choice" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  // Native first, like the composer; choosing Antigravity CLI inside the picker is what lists agy models.
  expect(sourceOption("Native")).toBeChecked();
  expect(discover).not.toHaveBeenCalled();
  await userEvent.click(sourceOption("Antigravity CLI"));
  await waitFor(() => expect(discover).toHaveBeenCalledOnce());
  const nova = await screen.findByRole("option", { name: /Example Nova/u });
  expect(document.querySelector("[data-value='model:agy:gemini-4-hydrogen']")).toHaveAttribute("aria-disabled", "true");
  await shot("antigravity-add-picker", width);
  await commands.emulateColorScheme("dark");
  await shot("antigravity-add-picker-dark", width);
  await commands.emulateColorScheme("light");
  await userEvent.click(nova);
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Model" })).toHaveTextContent("Example Nova"));
  const alias = within(dialog).getByRole("textbox", { name: "Alias" });
  expect(alias).toHaveValue("example-nova");
  expect(dialog).not.toHaveTextContent(/effort|Default/u);
  await shot("antigravity-add", width);
  await commands.emulateColorScheme("dark");
  await shot("antigravity-add-dark", width);
  await commands.emulateColorScheme("light");
  // Specific inline validation, then the editable alias.
  await userEvent.clear(alias);
  await userEvent.type(alias, "hydrogen");
  expect(within(dialog).getByText("Another model choice, profile or route already uses this name.")).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "Add" })).toBeDisabled();
  await userEvent.clear(alias);
  await userEvent.type(alias, "nova");
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(list.children).toHaveLength(5);
  const added = list.lastElementChild as HTMLElement;
  expect(within(added).getByRole("button", { name: "Model for nova" })).toHaveTextContent("Example Nova");
  expect(added).toHaveTextContent("not saved");
  expect(discover).toHaveBeenCalledOnce();
  // A native model is picked the same way.
  await userEvent.click(add);
  dialog = await screen.findByRole("dialog", { name: "Add model choice" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  const native = [...document.querySelectorAll<HTMLElement>("[data-slot='model-selector-item']")].find((item) => item.getAttribute("aria-disabled") !== "true")!;
  await userEvent.click(native);
  await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Alias" })).not.toHaveValue(""));
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  const rows = seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows;
  expect(rows.at(-2)!.cells).toEqual({ name: "nova", model: "@antigravity-cli", antigravityModel: "example-nova", antigravityEfforts: ["low=example-nova-low", "high=example-nova-high"], label: "Example Nova" });
  expect(rows.at(-1)!.cells).toEqual({ name: expect.any(String), model: expect.stringContaining(":") });
});

it("keeps an approved model as the profiles' default when a second one is added, in the same reviewable draft", async () => {
  const one = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow]);
  const profiles = v([
    { handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity CLI.", prompt: { bytes: 900, digest: "d".repeat(12) }, model: "@antigravity-cli", effort: "high" } },
    { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": profiles, "subagents.models": one, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  const seen = reviewing();
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  await open(1440, 1300);
  const { section } = modelChoices();
  await userEvent.click(section.getByRole("button", { name: "Add model choice" }));
  const dialog = await screen.findByRole("dialog", { name: "Add model choice" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(sourceOption("Antigravity CLI"));
  // An exact ID that isn't listed is used as written.
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "example-model-9");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “example-model-9”" }));
  const keep = within(dialog).getByRole("checkbox", { name: /Keep hydrogen as the default model for gemini-builder/u });
  expect(keep).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.models")!.rows.at(-1)!.cells).toEqual({ name: "example-model-9", model: "@antigravity-cli", antigravityModel: "example-model-9" });
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows).toEqual([{ handle: handle(40), cells: { antigravityDefault: "hydrogen" } }, { handle: handle(41), cells: {} }]);
});

it("asks a profile that can use several models for its default instead of taking the list order, and keeps its model when it gains a second", async () => {
  const rows = v([{ handle: handle(40), cells: { name: "gemini-builder", description: "Builds a fictional change in Antigravity CLI.", prompt: { bytes: 900, digest: "d".repeat(12) }, model: "@antigravity-cli", antigravityChoices: ["hydrogen"] } },
    { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) } } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": rows, "subagents.models": mixedModels, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  await open(1440, 1300);
  await userEvent.click(screen.getByRole("button", { name: /^gemini-builder/u }));
  const dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  const choose = within(dialog).getByRole("combobox", { name: "Default model" });
  expect(choose).toHaveDisplayValue("Its only model · hydrogen");
  // Ticking a second model keeps the one it runs now as its default, explicitly.
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /example/u }));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen");
  // Cleared, it must choose: nothing is taken from the list order.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "" } });
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveAttribute("aria-invalid", "true");
  expect(within(dialog).getByText(/It can use 2 models, so choose the one it runs/u)).toBeVisible();
});

it("keeps the source of a choice profiles use, lists agy only on request, and lets the 32nd choice be an Antigravity CLI model", async () => {
  const many = v([...(mixedModels.state === "value" ? mixedModels.value as readonly { handle: string; cells: Record<string, unknown> }[] : []),
    ...Array.from({ length: 27 }, (_, i) => ({ handle: handle(100 + i), cells: { name: `extra-${i}`, model: `morgan:extra-${i}` } }))]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": many, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue({ ...listing, status: "unavailable", reason: "timeout", models: [] } as never);
  // Frames land late, as on a loaded runner: a closed picker leaves before the next one or the Add editor opens.
  onTestFinished(lateFrames(16));
  await open(1440, 1600);
  const { section, list } = modelChoices();
  // A native choice a profile uses can't become an Antigravity CLI one; an unused one can.
  await userEvent.click(section.getByRole("button", { name: "Model for sprint" }));
  expect(sourceOption("Antigravity CLI")).toHaveAttribute("aria-disabled", "true");
  await closePicker(section.getByRole("button", { name: "Model for sprint" }));
  await userEvent.click(section.getByRole("button", { name: "Model for extra-0" }));
  expect(sourceOption("Antigravity CLI")).not.toHaveAttribute("aria-disabled", "true");
  await closePicker(section.getByRole("button", { name: "Model for extra-0" }));
  expect(discover).not.toHaveBeenCalled();
  // 31 saved: the 32nd is added, then Add stops.
  await userEvent.click(section.getByRole("button", { name: "Add model choice" }));
  const dialog = await screen.findByRole("dialog", { name: "Add model choice" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(sourceOption("Antigravity CLI"));
  // A failed listing says why, keeps the picker usable, and can be asked again.
  await waitFor(() => expect(document.querySelector(".model-selector__status")).toHaveTextContent(/Models couldn’t be listed: agy didn’t answer in time/u));
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "example-nova-low");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “example-nova-low”" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(list.children).toHaveLength(32);
  expect(section.getByRole("button", { name: "Add model choice" })).toBeDisabled();
  expect(section.getByRole("button", { name: "Model for example-nova-low" })).toHaveTextContent("example-nova-low");
});

it("leaves a saved model's narrower effort mapping alone when its own model is picked again, listed or typed", async () => {
  // Saved with low and high only; agy now lists four efforts for the same model.
  const narrow = { ...hydrogenRow, cells: { ...hydrogenRow.cells, antigravityEfforts: ["low=gemini-4-hydrogen-low", "high=gemini-4-hydrogen-high"] } };
  const models = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, narrow, { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } },
    { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": models, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listing as never);
  await open(1440, 1300);
  const { section } = modelChoices();
  const hydrogen = section.getByRole("button", { name: "Model for hydrogen" });
  await userEvent.click(hydrogen);
  await userEvent.click(screen.getByRole("button", { name: "List models from agy" }));
  await waitFor(() => expect(discover).toHaveBeenCalledOnce());
  const own = await waitFor(() => { const item = document.querySelector<HTMLElement>("[data-value='model:agy:gemini-4-hydrogen']"); expect(item).not.toBeNull(); return item!; });
  await userEvent.click(own);
  await waitFor(() => expect(hydrogen).toHaveAttribute("aria-expanded", "false"));
  // Typing its exact ID is the same model too.
  await userEvent.click(hydrogen);
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "gemini-4-hydrogen");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “gemini-4-hydrogen”" }));
  await waitFor(() => expect(hydrogen).toHaveAttribute("aria-expanded", "false"));
  // Nothing changed: no draft, nothing for Review.
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  expect(hydrogen).toHaveTextContent("Gemini 4 Hydrogen");
});

it("keeps model edits locked, and the saved pin and models as they are, when saved model choices can't be read here", async () => {
  const rows = v([...(antigravityRows.state === "value" ? antigravityRows.value as readonly { handle: string; cells: Record<string, unknown> }[] : []),
    { handle: handle(42), cells: { name: "wide", description: "Uses every fictional approved model.", prompt: { bytes: 300, digest: "d".repeat(12) }, model: "@antigravity-cli", antigravityDefault: "hydrogen" } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": rows, "subagents.models": { state: "oversized", count: 33 },
    "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  await open(1440, 1300);
  const { details, section } = modelChoices();
  // Too many to edit is not "none".
  expect(details).toHaveTextContent("33 saved model choices exceed what the console edits");
  expect(details).not.toHaveTextContent("No model choices");
  expect(section.getByRole("button", { name: "Add model choice" })).toBeDisabled();
  expect(document.getElementById("sa-shared-model")).toBeDisabled();
  // A pinned profile's pin can't be cleared into "every model"; its model and effort stay as saved.
  await userEvent.click(screen.getByRole("button", { name: /^gemini-builder/u }));
  let dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  expect(within(dialog).queryByRole("textbox", { name: "Antigravity model" })).toBeNull();
  expect(within(dialog).getByText(/Pinned to/u)).toHaveTextContent("Pinned to example-model-1. Kept as saved.");
  expect(within(dialog).getByRole("combobox", { name: "Model" })).toBeDisabled();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toBeDisabled();
  // Unrelated edits still work.
  await userEvent.click(within(dialog).getByRole("radio", { name: "Read only" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toHaveTextContent("1 unsaved change");
  // A profile using every model isn't shown as pinned to Antigravity's default.
  await userEvent.click(screen.getByRole("button", { name: /^wide/u }));
  dialog = await screen.findByRole("dialog", { name: "wide" });
  expect(within(dialog).getByText(/Every approved model/u)).toHaveTextContent("Every approved model, default hydrogen. Kept as saved.");
  expect(within(dialog).queryByRole("textbox", { name: "Antigravity model" })).toBeNull();
});

it("places an Antigravity CLI profile's effort after the default model it depends on", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  await open(1440, 1400);
  await userEvent.click(screen.getByRole("button", { name: /^gemini-builder/u }));
  const dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  const order = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(order(within(dialog).getByRole("combobox", { name: "Default model" }), within(dialog).getByRole("combobox", { name: "Effort" }))).toBe(true);
  expect(order(within(dialog).getByRole("combobox", { name: "Effort" }), within(dialog).getByRole("radiogroup", { name: "Mode" }))).toBe(true);
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  // A built-in profile keeps its effort right after its model.
  await userEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
  const plain = await screen.findByRole("dialog", { name: "reviewer" });
  expect(order(within(plain).getByRole("combobox", { name: "Model" }), within(plain).getByRole("combobox", { name: "Effort" }))).toBe(true);
});

it("lets a profile's default effort follow its model, flags an unsupported one, and pins the exact ID of its effort", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.definitions": sharingProfiles, "subagents.models": mixedModels, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  await open(1440, 1400);
  await userEvent.click(screen.getByRole("button", { name: /^gemini-builder/u }));
  const dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  expect(within(dialog).getByRole("button", { name: "Pin gemini-4-hydrogen-high instead" })).toBeEnabled();
  // Default to the exact model, which supports no listed efforts: every effort agy takes is offered.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "example" } });
  const effort = within(dialog).getByRole("combobox", { name: "Effort" });
  expect([...effort.querySelectorAll("option")].map((option) => option.value)).toEqual(["", "none", "low", "medium", "high", "xhigh", "max"]);
  fireEvent.change(effort, { target: { value: "max" } });
  // Back to the grouped model: max isn't one of its efforts, so the profile says so.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "hydrogen" } });
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveAttribute("aria-invalid", "true");
  expect(within(dialog).getByText(/doesn’t support effort max/u)).toBeInTheDocument();
});

it("keeps a profile's explicit Antigravity CLI constraints while editing, and Revert brings back the saved ones", async () => {
  const rows = v([...(cliProfiles.state === "value" ? cliProfiles.value as readonly { handle: string; cells: Record<string, unknown> }[] : []),
    { handle: handle(44), cells: { name: "pinned-reader", description: "Reads with one fictional model.", prompt: { bytes: 300, digest: "d".repeat(12) }, model: "@antigravity-cli",
      antigravityModel: "example-model-1" } }]);
  mock(async (group) => fixture(group, background(), { "subagents.definitions": rows, "subagents.models": cliModels, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" } }));
  await open(1440, 1400);
  await userEvent.click(screen.getByRole("button", { name: /^pinned-reader/u }));
  let dialog = await screen.findByRole("dialog", { name: "pinned-reader" });
  const pin = within(dialog).getByRole("textbox", { name: "Antigravity model" });
  // Clearing the pin to retype it stays a pin: no switch to every approved model.
  await userEvent.clear(pin);
  expect(pin).toHaveValue("");
  expect(pin).toHaveAttribute("aria-invalid", "true");
  expect(within(dialog).getByText(/Until then this profile keeps example-model-1/u)).toBeInTheDocument();
  expect(within(dialog).queryByRole("radio", { name: /All approved/u })).toBeNull();
  await userEvent.type(pin, "example-model-2");
  expect(pin).not.toHaveAttribute("aria-invalid", "true");
  // Using approved models instead clears the pin.
  await userEvent.click(within(dialog).getByRole("button", { name: "Use approved models instead" }));
  expect(within(dialog).getByRole("radio", { name: /All approved/u })).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
  expect(within(dialog).getByRole("textbox", { name: "Antigravity model" })).toHaveValue("example-model-1");
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  // A subset survives a trip through "All approved", and Revert restores the saved one.
  await userEvent.click(screen.getByRole("button", { name: /^quick-reader/u }));
  dialog = await screen.findByRole("dialog", { name: "quick-reader" });
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Hydrogen \(low\)/u }));
  await userEvent.click(within(dialog).getByRole("radio", { name: /All approved/u }));
  expect(within(dialog).queryByRole("group", { name: "Approved models this profile may use" })).toBeNull();
  await userEvent.click(within(dialog).getByRole("radio", { name: "Only some" }));
  const checked = () => [...within(dialog).getByRole("group", { name: "Approved models this profile may use" }).querySelectorAll<HTMLInputElement>("input:checked")].map((box) => box.closest("label")?.querySelector("code")?.textContent);
  expect(checked()).toEqual(["gemini-4-hydrogen-low", "gemini-4-hydrogen-medium"]);
  await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
  expect(checked()).toEqual(["gemini-4-hydrogen-medium"]);
  // Gaining a second model keeps the one it ran as its default, so pinning takes that one.
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Hydrogen \(low\)/u }));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen-medium");
  expect(within(dialog).getByRole("button", { name: "Pin gemini-4-hydrogen-medium instead" })).toBeEnabled();
  // Whole rows are the target; the keyboard toggles them, and forced colours keep the checked row and focus visible.
  const low = within(dialog).getByRole("checkbox", { name: /Hydrogen \(low\)/u });
  const row = low.closest("label")!;
  expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await userEvent.click(row.querySelector("code")!);
  expect(low).not.toBeChecked();
  low.focus();
  await userEvent.keyboard(" ");
  expect(low).toBeChecked();
  await commands.emulateForcedColors("active");
  expect(getComputedStyle(row).boxShadow).toMatch(/inset/u);
  expect(getComputedStyle(row).outlineStyle).toBe("solid");
});

// ---- Roles with several model choices (`model: "@choices"`): native and Antigravity CLI in one subset ----
const roleModels = v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, hydrogenRow,
  { handle: handle(93), cells: { name: "sprint", model: "morgan:fast-mini" } },
  { handle: handle(94), cells: { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" } }]);
const roleProfiles = v([
  { handle: handle(40), cells: { name: "mixed-reviewer", description: "Reviews a fictional change natively or in Antigravity CLI.", prompt: { bytes: 700, digest: "d".repeat(12) },
    model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint", shareWithAntigravity: true, antigravityMode: "read-only", effort: "high",
    allowedTools: ["Read", "Grep"], maxTurns: 12 } },
  { handle: handle(43), cells: { name: "external-only", description: "Reads fictional notes in Antigravity CLI.", prompt: { bytes: 400, digest: "d".repeat(12) },
    model: "@choices", modelChoices: ["hydrogen", "example"], defaultModel: "hydrogen", shareWithAntigravity: true, effort: "low" } },
  { handle: handle(41), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", prompt: { bytes: 600, digest: "d".repeat(12) }, model: "sprint" } }]);
const roleFixture = (extra: Record<string, unknown> = {}) => async (group: Parameters<typeof fixture>[0]) => fixture(group, background(), { "subagents.definitions": roleProfiles,
  "subagents.models": roleModels, "subagents.definitions.defaults.disallowedTools": { state: "unset" }, "subagents.definitions.defaults.model": { state: "unset" }, ...extra });
const picked = (dialog: HTMLElement) => [...within(dialog).getByRole("group", { name: "Models" }).querySelectorAll<HTMLInputElement>("input")]
  .map((box) => [box.closest("label")!.querySelector(".sa-pick-text")!.textContent, box.checked, box.closest("label")!.querySelector(".sa-pick-source") !== null]);
const definitionCells = (seen: ReturnType<typeof reviewing>, at: string) => seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows.find((row) => row.handle === at)!.cells;

it.each([[1440, 1700], [390, 2000]] as const)("edits a role's native and Antigravity CLI model choices, default, effort, consent and both permission sets at %ipx", async (width, height) => {
  mock(roleFixture());
  await open(width, height);
  // The list says what a role is: how many models, where they run, its external mode and native tools.
  const row = screen.getByRole("button", { name: /^mixed-reviewer/u });
  expect(row).toHaveTextContent("2 models · sprint");
  expect(row).toHaveTextContent("Native + Antigravity CLI");
  expect(row).toHaveTextContent("Read only");
  await shot("roles-list", width);
  await userEvent.click(row);
  const dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  expect(within(dialog).getByRole("combobox", { name: "Model" })).toHaveValue("choices");
  // One subset of both sources, the external ones marked quietly; nothing implied for choices it doesn't list.
  expect(picked(dialog).map(([, checked, external]) => [checked, external])).toEqual([[false, false], [true, true], [true, false], [false, true]]);
  expect(picked(dialog)[1]![0]).toBe("Gemini 4 Hydrogen · hydrogengemini-4-hydrogen");
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  // Default model above its effort; a native default offers every effort.
  const order = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  expect(order(within(dialog).getByRole("combobox", { name: "Default model" }), within(dialog).getByRole("combobox", { name: "Effort" }))).toBe(true);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("high");
  expect([...within(dialog).getByRole("combobox", { name: "Effort" }).querySelectorAll("option")].map((option) => option.value)).toContain("minimal");
  // Explicit consent, and two separate permission panels.
  expect(within(dialog).getByRole("checkbox", { name: /Share this role’s work with Google’s Antigravity CLI/u })).toBeChecked();
  expect(within(dialog).getByRole("heading", { name: "Antigravity CLI turns" })).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).getByText(/Needs all six deny rules/u)).toBeVisible();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(12);
  expect(dialog).not.toHaveTextContent(/agy models/u);
  // The name and alias of every row stay readable on a narrow sheet, not cut off.
  for (const text of within(dialog).getByRole("group", { name: "Models" }).querySelectorAll<HTMLElement>(".sa-pick-text > span")) expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth + 1);
  expect(within(dialog).getByRole("group", { name: "Models" })).toHaveTextContent("Gemini 4 Hydrogen · hydrogen");
  // Secondary facts about Antigravity CLI turns wait behind one line; the mode's prerequisites and warnings don't.
  const more = within(dialog).getByText("What else applies on these turns", { selector: "summary" }).closest("details")!;
  expect(more.open).toBe(false);
  expect(more).toHaveTextContent(/telemetry turned off/u);
  expect(within(dialog).getByText(/must already be saved there exactly too, or the run is refused/u)).toBeVisible();
  document.getElementById(within(dialog).getByRole("group", { name: "Models" }).getAttribute("aria-labelledby")!)!.scrollIntoView({ block: "start" });
  await shot("roles-profile", width);
  await commands.emulateColorScheme("dark");
  await shot("roles-profile-dark", width);
  await commands.emulateColorScheme("light");
  within(dialog).getByRole("heading", { name: "Antigravity CLI turns" }).scrollIntoView({ block: "start" });
  await shot("roles-permissions", width);
  await commands.emulateColorScheme("dark");
  await shot("roles-permissions-dark", width);
  await commands.emulateColorScheme("light");
  // Default to the external model: effort narrows to what it supports and the saved one still fits.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "hydrogen" } });
  expect([...within(dialog).getByRole("combobox", { name: "Effort" }).querySelectorAll("option")].map((option) => option.value)).toEqual(["", "low", "medium", "high", "xhigh"]);
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).not.toHaveAttribute("aria-invalid");
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toHaveTextContent("1 unsaved change");
});

it("keeps a role's exact mode through a native detour, across closing the sheet, and asks for sharing consent again", async () => {
  mock(roleFixture());
  const seen = reviewing();
  await open(1440, 1500);
  await userEvent.click(screen.getByRole("button", { name: /^mixed-reviewer/u }));
  let dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choice:sprint" } });
  expect(within(dialog).queryByRole("radio", { name: "Read only" })).toBeNull();
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: /^mixed-reviewer/u }));
  dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
  // Its models, default and Read only are back; Auto is never assumed, and consent is asked again.
  expect(picked(dialog).filter(([, checked]) => checked).map(([text]) => text)).toEqual(["Gemini 4 Hydrogen · hydrogengemini-4-hydrogen", "sprintmorgan:fast-mini"]);
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).getByRole("checkbox", { name: /Share this role’s work/u })).not.toBeChecked();
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Share this role’s work/u }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // Given again, nothing else differs from what is saved: no draft.
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // Left for shared and back, without consent: only the consent is missing.
  await userEvent.click(screen.getByRole("button", { name: /^mixed-reviewer/u }));
  dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "shared" } });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(definitionCells(seen, handle(40))).toEqual({ shareWithAntigravity: null });
});

it("brings back a pinned Antigravity CLI model and native limits after a role detour across closing the sheet, never every model", async () => {
  const saved = (value: typeof antigravityRows) => value.state === "value" ? value.value as readonly { handle: string; cells: Record<string, unknown> }[] : [];
  const rows = v([saved(antigravityRows)[0], { ...saved(roleProfiles)[0]!, handle: handle(45) }]);
  mock(roleFixture({ "subagents.definitions": rows }));
  await open(1440, 1500);
  // A pinned profile into a role and out again, with the sheet closed in between.
  await userEvent.click(screen.getByRole("button", { name: /^gemini-builder/u }));
  let dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
  await userEvent.click(within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name: /Gemini 4 Hydrogen/u }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: /^gemini-builder/u }));
  dialog = await screen.findByRole("dialog", { name: "gemini-builder" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "antigravity" } });
  expect(within(dialog).getByRole("textbox", { name: "Antigravity model" })).toHaveValue("example-model-1");
  expect(within(dialog).queryByRole("radio", { name: /All approved/u })).toBeNull();
  expect(within(dialog).getByRole("radio", { name: "Accept edits" })).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // A role without its native model, closed and reopened: its own tools and turns come back with it.
  await userEvent.click(screen.getByRole("button", { name: /^mixed-reviewer/u }));
  dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  const box = (name: RegExp) => within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name });
  await userEvent.click(box(/^sprint/u));
  expect(within(dialog).queryByLabelText("Model turns")).toBeNull();
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: /^mixed-reviewer/u }));
  dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  await userEvent.click(box(/^sprint/u));
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(12);
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(within(dialog).getByRole("checkbox", { name: /Share this role’s work/u })).toBeChecked();
  // Its default went with sprint; the model it ran meanwhile stays its default until sprint is chosen again.
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen");
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "sprint" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // Both sources are back as saved; only the order it was ticked in differs.
  const seen = reviewing();
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows.map((row) => row.cells)).toEqual([{}, { modelChoices: ["hydrogen", "sprint"] }]);
});

it("keeps the latest Antigravity mode of a pinned profile through a native-only role, across closing the sheet: Read only, Auto, never a replaced Skip", async () => {
  const pinned = (at: number, name: string, mode: string) => ({ handle: handle(at), cells: { name, description: "Builds a fictional change in Antigravity CLI.", prompt: { bytes: 900, digest: "d".repeat(12) },
    model: "@antigravity-cli", antigravityModel: "example-model-1", antigravityMode: mode } });
  mock(roleFixture({ "subagents.definitions": v([pinned(40, "careful", "read-only"), pinned(41, "risky", "skip-permissions"), pinned(42, "steady", "read-only")]) }));
  const seen = reviewing();
  await open(1440, 1500);
  const detour = async (name: string, mode?: string) => {
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`, "u") }));
    let dialog = await screen.findByRole("dialog", { name });
    if (mode) await userEvent.click(within(dialog).getByRole("radio", { name: mode }));
    // Into a role with only a native model: no Antigravity CLI turn, so its mode isn't in use.
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
    await userEvent.click(within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name: /^sprint/u }));
    expect(within(dialog).queryByRole("radio", { name: "Read only" })).toBeNull();
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`, "u") }));
    dialog = await screen.findByRole("dialog", { name });
    fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "antigravity" } });
    expect(within(dialog).getByRole("textbox", { name: "Antigravity model" })).toHaveValue("example-model-1");
    return dialog;
  };
  // Saved Read only comes back as Read only: nothing differs from what is saved.
  let dialog = await detour("careful");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  // Skip replaced by Read only stays Read only; Auto chosen over Read only stays Auto.
  dialog = await detour("risky", "Read only");
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  dialog = await detour("steady", "Auto");
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows.map((row) => row.cells))
    .toEqual([{}, { antigravityMode: "read-only" }, { antigravityMode: null }]);
});

it.each(["new", "saved"] as const)("never brings back native settings over an explicit reset after a trip through Antigravity CLI, across closing the sheet, in a %s profile", async (kind) => {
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
    // Its own tools and turn limit over the inherited read-only set.
    await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
    fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "7" } });
  } else {
    await userEvent.click(screen.getByRole("button", { name: /^helper/u }));
    dialog = await screen.findByRole("dialog", { name: "helper" });
  }
  // Native → Antigravity CLI → native: they come back once.
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "antigravity" } });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "shared" } });
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(7);
  // Then reset explicitly to what it inherits.
  await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /Read-only set|^Shared/u }));
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: /^helper/u }));
  dialog = await screen.findByRole("dialog", { name: "helper" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
  await userEvent.click(within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name: /^sprint/u }));
  // The reset is the latest word: no own list, no turn limit.
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /Read-only set|^Shared/u })).toBeChecked();
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(null);
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(seen.intent!.edits.find((edit) => edit.field === "subagents.definitions")!.rows.map((row) => row.cells))
    .toEqual([kind === "new" ? { name: "helper", model: "@choices", modelChoices: ["sprint"] } : { model: "@choices", modelChoices: ["sprint"], allowedTools: null, maxTurns: null }]);
});

it("forgets set-aside settings with the draft on Discard, and never hands one new profile's settings to another", async () => {
  mock(roleFixture());
  await open(1440, 1500);
  // external-only gains a native model with its own tools, then drops it again: the tools are set aside in the draft.
  await userEvent.click(screen.getByRole("button", { name: /^external-only/u }));
  let dialog = await screen.findByRole("dialog", { name: "external-only" });
  const box = (name: RegExp) => within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name });
  await userEvent.click(box(/^sprint/u));
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "hydrogen" } });
  await userEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: "Own list" }));
  fireEvent.change(within(dialog).getByLabelText("Model turns"), { target: { value: "7" } });
  await userEvent.click(box(/^sprint/u));
  fireEvent.change(within(dialog).getByRole("textbox", { name: "When to use" }), { target: { value: "Reads fictional notes." } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull());
  await userEvent.click(screen.getByRole("button", { name: /^external-only/u }));
  dialog = await screen.findByRole("dialog", { name: "external-only" });
  await userEvent.click(box(/^sprint/u));
  // The discarded own list and turn limit don't come back.
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(null);
  expect(within(within(dialog).getByRole("radiogroup", { name: "Tools source" })).getByRole("radio", { name: /^Shared/u })).toBeChecked();
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  // Two new profiles: the first pins a model, then becomes a role; removing it leaves the second with nothing of it.
  const create = async (name: string) => {
    await userEvent.click(screen.getByRole("button", { name: "New profile" }));
    const sheet = await screen.findByRole("dialog", { name: "New profile" });
    fireEvent.change(within(sheet).getByRole("textbox", { name: "Name" }), { target: { value: name } });
    return screen.findByRole("dialog", { name });
  };
  dialog = await create("alpha");
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "antigravity" } });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Default model" }), { target: { value: "hydrogen" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Pin gemini-4-hydrogen-low instead" }));
  expect(within(dialog).getByRole("textbox", { name: "Antigravity model" })).toHaveValue("gemini-4-hydrogen-low");
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  dialog = await create("beta");
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: /^alpha/u }));
  dialog = await screen.findByRole("dialog", { name: "alpha" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Remove profile" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: /^beta/u }));
  dialog = await screen.findByRole("dialog", { name: "beta" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "antigravity" } });
  expect(within(dialog).queryByDisplayValue("gemini-4-hydrogen-low")).toBeNull();
  expect(within(dialog).getByRole("radio", { name: /All approved/u })).toBeChecked();
});

it.each([[1440, 1500], [390, 1900]] as const)("shows a role's saved sharing and mode, never Native, while model choices can't be read, at %ipx", async (width, height) => {
  mock(roleFixture({ "subagents.models": { state: "oversized", count: 33 } }));
  await open(width, height);
  const row = () => screen.getByRole("button", { name: /^mixed-reviewer/u });
  expect(row()).toHaveTextContent("Sources not known");
  expect(row()).toHaveTextContent("Read only · shared with Antigravity CLI");
  expect(row()).not.toHaveTextContent(/Native/u);
  row().scrollIntoView({ block: "center" });
  await shot("roles-unknown-list", width);
  await userEvent.click(row());
  const dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  expect(within(dialog).getByText(/Where its turns run isn’t known here/u)).toBeVisible();
  expect(within(dialog).getByText("Shared with Google’s Antigravity CLI")).toBeVisible();
  // Both permission sets stay in view, the external mode as saved and locked with the models.
  expect(within(dialog).getByRole("heading", { name: "Antigravity CLI turns" })).toBeVisible();
  expect(within(dialog).getByRole("heading", { name: "Native turns: tools" })).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeDisabled();
  expect(within(dialog).getByRole("combobox", { name: "Model" })).toBeDisabled();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toBeDisabled();
  expect(within(dialog).getByRole("combobox", { name: "Effort" })).toHaveValue("high");
  expect(within(dialog).queryByRole("group", { name: "Models" })).toBeNull();
  // Another edit keeps all of it in view.
  fireEvent.change(within(dialog).getByRole("textbox", { name: "When to use" }), { target: { value: "Reviews a fictional change." } });
  expect(within(dialog).getByText("Shared with Google’s Antigravity CLI")).toBeVisible();
  within(dialog).getByRole("heading", { name: "Model" }).scrollIntoView({ block: "start" });
  await shot("roles-unknown", width);
  await commands.emulateColorScheme("dark");
  await shot("roles-unknown-dark", width);
  await commands.emulateColorScheme("light");
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(row()).toHaveTextContent("Read only · shared with Antigravity CLI");
  expect(row()).not.toHaveTextContent(/Native/u);
});

it("sets aside what a source can't use when a role drops it, and never restores sharing consent by itself", async () => {
  mock(roleFixture());
  const seen = reviewing();
  await open(1440, 1500);
  await userEvent.click(screen.getByRole("button", { name: /^mixed-reviewer/u }));
  const dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  const box = (name: RegExp) => within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name });
  // Without a native model: native tools and turns go (set aside), and the sole external model is its implicit default.
  await userEvent.click(box(/^sprint/u));
  expect(within(dialog).queryByRole("heading", { name: /Native turns/u })).toBeNull();
  expect(within(dialog).queryByLabelText("Model turns")).toBeNull();
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveDisplayValue("Its only model · hydrogen");
  // The last model can't be unticked: a role never runs "no model".
  expect(box(/Gemini 4 Hydrogen/u)).toBeDisabled();
  // Back with a native model: its tools and turns come back exactly.
  await userEvent.click(box(/^sprint/u));
  expect(within(dialog).getByLabelText("Model turns")).toHaveValue(12);
  // Without an external model: consent and mode go; with one again, the mode returns but consent must be given again.
  await userEvent.click(box(/Gemini 4 Hydrogen/u));
  expect(within(dialog).queryByRole("checkbox", { name: /Share this role’s work/u })).toBeNull();
  expect(within(dialog).queryByRole("heading", { name: "Antigravity CLI turns" })).toBeNull();
  await userEvent.click(box(/^example/u));
  const consent = within(dialog).getByRole("checkbox", { name: /Share this role’s work/u });
  expect(consent).not.toBeChecked();
  expect(consent).toHaveAttribute("aria-invalid", "true");
  expect(within(dialog).getByText(/Required while it may use an Antigravity CLI model/u)).toBeVisible();
  expect(within(dialog).getByRole("radio", { name: "Read only" })).toBeChecked();
  // Two models and the default was sprint all along: still sprint.
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(definitionCells(seen, handle(40))).toEqual({ modelChoices: ["sprint", "example"], shareWithAntigravity: null });
});

it("turns a native profile into a role deliberately: its model first, a second keeps it as default, and sharing waits for consent", async () => {
  mock(roleFixture());
  const seen = reviewing();
  await open(1440, 1500);
  await userEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
  const dialog = await screen.findByRole("dialog", { name: "reviewer" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
  expect(picked(dialog).filter(([, checked]) => checked)).toHaveLength(1);
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveDisplayValue("Its only model · sprint");
  expect(within(dialog).queryByRole("checkbox", { name: /Share this role’s work/u })).toBeNull();
  await userEvent.click(within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name: /Gemini 4 Hydrogen/u }));
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("sprint");
  expect(within(dialog).getByRole("checkbox", { name: /Share this role’s work/u })).not.toBeChecked();
  // Auto is the external default, with its honest limits.
  expect(within(dialog).getByRole("radio", { name: "Auto" })).toBeChecked();
  expect(within(dialog).getByText(/can approve commands and work outside the working folder/u)).toBeVisible();
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Share this role’s work/u }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.intent).toBeDefined());
  expect(definitionCells(seen, handle(41))).toEqual({ model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint", shareWithAntigravity: true });
});

it("leaves a role exactly as saved when only opened, flags a listed name that isn't a saved choice, and keeps used choices in their source", async () => {
  const unknown = v([...(roleProfiles.state === "value" ? roleProfiles.value as readonly { handle: string; cells: Record<string, unknown> }[] : []),
    { handle: handle(44), cells: { name: "stale-role", description: "Lists a fictional choice that was removed.", prompt: { bytes: 300, digest: "d".repeat(12) }, model: "@choices", modelChoices: ["sprint", "gone"], defaultModel: "sprint" } }]);
  mock(roleFixture({ "subagents.definitions": unknown }));
  // Frames land late, as on a loaded device: the sheet's own focus return never lands on a picker opened after it.
  onTestFinished(lateFrames(80));
  await open(1440, 1500);
  for (const name of ["mixed-reviewer", "external-only"]) {
    await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`, "u") }));
    const dialog = await screen.findByRole("dialog", { name });
    if (name === "external-only") {
      // External only: no native panels, and effort follows its external default.
      expect(within(dialog).queryByRole("heading", { name: /Tools$|Native turns/u })).toBeNull();
      expect(within(dialog).queryByLabelText("Model turns")).toBeNull();
      expect([...within(dialog).getByRole("combobox", { name: "Effort" }).querySelectorAll("option")].map((option) => option.value)).toEqual(["", "low", "medium", "high", "xhigh"]);
    }
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  }
  expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /^stale-role/u }));
  const stale = await screen.findByRole("dialog", { name: "stale-role" });
  expect(within(stale).getByRole("alert")).toHaveTextContent("gone isn’t a saved model choice");
  await userEvent.click(within(stale).getByRole("button", { name: "Done" }));
  // The sheet has left and handed focus back to its row before anything else is opened.
  await waitFor(() => { expect(screen.queryByRole("dialog")).not.toBeInTheDocument(); expect(screen.getByRole("button", { name: /^stale-role/u })).toHaveFocus(); });
  // Choices a role lists are in use: they can't be removed and keep their source.
  const { section } = modelChoices();
  expect(section.getByRole("button", { name: "Remove hydrogen" })).toBeDisabled();
  expect(section.getByRole("button", { name: "Remove example" })).toBeDisabled();
  expect(section.getByRole("button", { name: "Remove fable" })).toBeEnabled();
  await userEvent.click(section.getByRole("button", { name: "Model for sprint" }));
  expect(sourceOption("Antigravity CLI")).toHaveAttribute("aria-disabled", "true");
  await closePicker(section.getByRole("button", { name: "Model for sprint" }));
});

it("offers several model choices only when the agent negotiated them, and keeps forced-colour focus on the consent row", async () => {
  mock(async (group) => { const { antigravity: _marker, ...earlier } = fixture(group, background(), { "subagents.models": roleModels }); return earlier; });
  await open(1440, 1300);
  await userEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
  let dialog = await screen.findByRole("dialog", { name: "reviewer" });
  expect([...within(dialog).getByRole("combobox", { name: "Model" }).querySelectorAll("option")].map((option) => option.value)).not.toContain("choices");
  cleanup();
  mock(roleFixture());
  await open(1440, 1300);
  await userEvent.click(screen.getByRole("button", { name: /^mixed-reviewer/u }));
  dialog = await screen.findByRole("dialog", { name: "mixed-reviewer" });
  const consent = within(dialog).getByRole("checkbox", { name: /Share this role’s work/u });
  consent.focus();
  await userEvent.keyboard(" ");
  expect(consent).not.toBeChecked();
  await commands.emulateForcedColors("active");
  expect(getComputedStyle(consent.closest("label")!).outlineStyle).toBe("solid");
  await userEvent.keyboard(" ");
  expect(consent).toBeChecked();
});

it.each([[1440, 1300], [390, 1500]] as const)("reviews a role's external sharing and model change with honest effects at %ipx", async (width, height) => {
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
  await userEvent.click(screen.getByRole("button", { name: /^reviewer/u }));
  const dialog = await screen.findByRole("dialog", { name: "reviewer" });
  fireEvent.change(within(dialog).getByRole("combobox", { name: "Model" }), { target: { value: "choices" } });
  await userEvent.click(within(within(dialog).getByRole("group", { name: "Models" })).getByRole("checkbox", { name: /Gemini 4 Hydrogen/u }));
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Share this role’s work/u }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const review = await screen.findByRole("dialog", { name: /^Review/u });
  expect(reviewed?.intent).toMatchObject({ kind: "edit", edits: [{ kind: "rows", field: "subagents.definitions" }] });
  expect(within(review).getAllByText(/A subagent can run in Antigravity CLI/u).length).toBeGreaterThan(0);
  expect(review).toHaveTextContent(/any handoff and the files in its working folder/u);
  expect(review).toHaveTextContent(/must already be saved in your Antigravity settings, or runs are refused/u);
  expect(review).toHaveTextContent(/another model on the same source can see a subagent’s earlier conversation/u);
  expect(review).not.toHaveTextContent(/deny rules this agent sends/u);
  await shot("roles-review", width);
  await commands.emulateColorScheme("dark");
  await shot("roles-review-dark", width);
  await commands.emulateColorScheme("light");
  // Saving uses the reviewed receipt, never a direct write of the draft.
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockImplementation(async (_source, raw) => {
    expect(raw).toMatchObject({ version: 2, receipt: "a".repeat(64), confirmed: true });
    expect(JSON.stringify(raw)).not.toContain("modelChoices");
    return { version: 2, process: { pid: 1, startedAt: "2026-01-02T03:04:05.000Z" }, kind: "saved", revision: "d".repeat(64), apply: "next-start" } as never;
  });
  fireEvent.click(within(review).getByRole("button", { name: "Save only" }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
});

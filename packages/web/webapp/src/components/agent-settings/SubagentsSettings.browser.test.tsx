import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { parseSettingsV2PreviewInput, parseSettingsV2Snapshot, SETTINGS_V2_MAX_ROWS } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../../api";
import { CapabilityBrowserPreview } from "../../test/CapabilityBrowserPreview";
import { tabInModal } from "../../test/modal-focus";
import { background, fixture, groups, handle, listed, mock, models as savedModels, notSignedIn, profiles as savedProfiles, v } from "../../test/subagents-settings-fixture";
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
  render(<CapabilityBrowserPreview width={width} editable initialLeaf="subagents" settingsGroups={settingsGroups} synthetic={shots !== undefined} />);
  await screen.findByRole("heading", { name: "Profiles" });
}
const coarse = () => matchMedia("(pointer: coarse)").matches;
async function shot(name: string, width: number) {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const pane = document.querySelector(".settings-content");
  if (pane) expect(pane.scrollWidth).toBeLessThanOrEqual(pane.clientWidth + 1);
  if (shots && (width === 390) === coarse()) { await commands.parkPointer(); await page.screenshot({ path: `${shots}/${width}-subagents-${name}.png` }); }
}


const reviewing = () => {
  const seen: { input?: ReturnType<typeof parseSettingsV2PreviewInput> } = {};
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const input = seen.input = parseSettingsV2PreviewInput(raw, { subagents: true });
    return { version: 2, process: input.process, revision: input.revision, kind: "blocked", intent: "edit", changes: [], basicChanges: [], warnings: [], basicIssues: [], effects: [], issues: [{ code: "candidate-invalid" }] };
  });
  return seen;
};
const review = async (seen: ReturnType<typeof reviewing>, field: "subagents.profiles" | "subagents.models") => {
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(seen.input).toBeDefined());
  const edit = seen.input!.intent.kind === "edit" ? seen.input!.intent.edits.find((item) => item.field === field) : undefined;
  return edit?.kind === "rows" ? edit.rows : undefined;
};
const openProfile = async (name: string) => { await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`, "u") })); return screen.findByRole("dialog", { name }); };
const done = async (dialog: HTMLElement) => { await userEvent.click(within(dialog).getByRole("button", { name: "Done" })); await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument()); };
const approvedModels = () => {
  const details = document.getElementById("subagents-models")!.closest("details")!;
  details.open = true;
  return within(details);
};
/** Each checklist row: alias, model name, provider word, ticked, marked default. */
const checklist = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLElement>(".sa-pick-row")].map((row) => [row.dataset.pick, row.querySelector(".sa-pick-text > small")?.textContent,
  row.querySelector(".sa-source")?.textContent ?? null, row.querySelector("input")!.checked, row.querySelector(".settings-chip")?.textContent === "Default"]);
const optionTexts = (select: HTMLElement) => [...select.querySelectorAll("option")].map((option) => option.textContent);
const chip = (name: string) => within(screen.getByRole("radiogroup", { name: "Filter by provider" })).getByRole("radio", { name });
const items = () => [...document.querySelectorAll<HTMLElement>("[data-slot='model-selector-item']")].map((item) => [item.querySelector(".model-selector__item-name")?.textContent,
  item.querySelector(".model-selector__item-default")?.textContent ?? null]);

it.each([[1440, 1500], [390, 2000]] as const)("lists profiles by models, access and instructions, and one approved-models inventory naming every provider the same way, at %ipx", async (width, height) => {
  mock();
  await open(width, height);
  const summary = screen.getByRole("region", { name: "At a glance" });
  expect(within(summary).getByText("Up to 5 per reply")).toBeVisible();
  expect(within(summary).getByText(/Inline subagents on · persistent on/u)).toBeVisible();
  const create = screen.getByRole("button", { name: "New profile" });
  expect(create).toHaveClass("is-primary");
  const list = screen.getByRole("list", { name: "Profiles" });
  expect(within(list).getAllByRole("button")).toHaveLength(6);
  const facts = (name: string) => [...within(list).getByRole("button", { name: new RegExp(`^${name}`, "u") }).querySelectorAll(".sa-fact")].map((fact) => fact.textContent);
  expect(facts("reviewer")).toEqual(["All models · parent’s model", "Read-only access", "600 B written here"]);
  expect(facts("builder")).toEqual(["3 models · hydrogen", "Auto access", "Tool overrides", "1,011 B written here"]);
  expect(facts("planner")).toEqual(["All models · deep", "Edit access", "874 B written here"]);
  expect(facts("migrator")).toEqual(["1 model · carbon", "Unrestricted access", "prompts/migrator.md"]);
  expect(facts("editor")).toEqual(["Parent’s model only", "Read-only access", "420 B written here"]);
  expect(within(list).getByRole("button", { name: /^migrator/u }).querySelector(".sa-fact.is-danger")).toHaveTextContent("Unrestricted access");
  // Saved instructions are never shown, only their size, and no provider word is a fact of its own.
  expect(list.textContent).not.toMatch(/digest|dddd|Antigravity|Native/u);
  expect([...document.querySelectorAll<HTMLDetailsElement>(".sa-sections > details")].map((d) => [d.querySelector("summary")?.firstChild?.nextSibling?.textContent, d.open]))
    .toEqual([["Background and limits", false], ["Approved models", false], ["What subagents inherit", false]]);
  const models = approvedModels();
  const rows = [...document.querySelectorAll<HTMLElement>(".sa-model-list > li")];
  expect(rows.map((row) => [row.querySelector(".sa-choice-name")?.textContent, row.querySelector("[data-slot='model-selector-trigger'] .sa-source")?.textContent,
    row.querySelector(".model-selector__model-name")?.textContent])).toEqual([["standard", "Morgan Cloud", "Atlas Standard"], ["deep", "Harbor Labs", "Harbor Deep"],
    ["hydrogen", "Antigravity", "Gemini 4 Hydrogen"], ["carbon", "Antigravity", "Gemini 4 Carbon"]]);
  // The context choice shows only where the model offers one.
  expect(models.queryByRole("combobox", { name: "Context for standard" })).toBeNull();
  expect(models.getByRole("combobox", { name: "Context for deep" })).toHaveValue("true");
  expect(models.queryByRole("combobox", { name: "Context for hydrogen" })).toBeNull();
  // Who uses each model; a model a profile names can't be removed, one only offered through "all" can.
  expect(rows[0]).toHaveTextContent("Used by builder · Offered to reviewer, researcher, planner (all models)");
  expect(rows[2]).toHaveTextContent("Used by builder · Offered to reviewer, researcher, planner (all models)");
  expect(models.getByRole("button", { name: "Remove carbon" })).toBeDisabled();
  expect(models.getByRole("button", { name: "Remove carbon" })).toHaveAccessibleDescription(/Used by builder, migrator/u);
  expect(models.getByRole("button", { name: "Remove deep" })).toBeDisabled();
  expect(models.getByRole("button", { name: "Remove standard" })).toBeDisabled();
  await shot("list", width);
  const search = screen.getByRole("searchbox", { name: "Search profiles" });
  await userEvent.type(search, "build");
  expect(within(list).getAllByRole("button")).toHaveLength(1);
  await userEvent.clear(search);
  await userEvent.type(search, "zzz");
  expect(within(list).getByText(/No profile matches/u)).toBeVisible();
});

it.each([[1440, 1700], [390, 2000]] as const)("edits a profile in an accessible sheet: all models, the parent's model, read-only and Advanced closed, at %ipx", async (width, height) => {
  mock();
  await open(width, height);
  const dialog = await openProfile("reviewer");
  await waitFor(() => expect(within(dialog).getByRole("heading", { name: "reviewer" })).toHaveFocus());
  const rect = dialog.getBoundingClientRect();
  if (width === 390) expect([rect.left, rect.width]).toEqual([0, 390]);
  else expect(rect.width).toBe(560);
  // Who it is, then Instructions, Models, Access, Advanced and Limits, in that order.
  expect([...dialog.querySelectorAll(".sa-sheet-group > h3, .sa-advanced > summary")].map((head) => head.textContent)).toEqual(["Who it is", "Instructions", "Models", "Access", "Advanced: native tool overridesNone", "Limits"]);
  expect(within(dialog).getByText("Fixed after the first save.", { exact: false })).toBeVisible();
  const instructions = within(dialog).getByRole("textbox", { name: "Instructions" });
  expect(instructions).toHaveAttribute("placeholder", "Saved instructions are hidden. Enter text to replace them.");
  expect(within(dialog).getByText(/600 bytes saved/u)).toBeVisible();
  expect(within(dialog).getByRole("switch", { name: "Allow all approved models" })).toHaveAttribute("aria-checked", "true");
  expect(within(dialog).queryByRole("group", { name: "Models" })).toBeNull();
  expect(within(dialog).getByText("Atlas picks any approved model per call: standard, deep, hydrogen, carbon, and any approved later.")).toBeVisible();
  const defaultModel = within(dialog).getByRole("combobox", { name: "Default model" });
  expect(defaultModel).toHaveValue("parent");
  // Only the parent's current model or an approved model: never an agent-default choice.
  expect(optionTexts(defaultModel)).toEqual(["Parent’s current model", "standard · Atlas Standard · Morgan Cloud", "deep · Harbor Deep · Harbor Labs",
    "hydrogen · Gemini 4 Hydrogen · Antigravity", "carbon · Gemini 4 Carbon · Antigravity"]);
  expect(within(dialog).getByText("The parent’s current model decides which efforts apply.")).toBeVisible();
  const level = within(dialog).getByRole("radiogroup", { name: "Level" });
  expect(within(level).getByRole("radio", { name: /^Read-only/u })).toBeChecked();
  expect(within(level).getByText("High risk")).toBeVisible();
  expect(dialog.querySelector<HTMLDetailsElement>("details.sa-advanced")!.open).toBe(false);
  expect(within(dialog).queryByRole("alert")).toBeNull();
  await shot("profile-default", width);
  // Keyboard stays inside the dialog.
  for (let i = 0; i < 25; i += 1) await tabInModal(dialog);
  expect(dialog.contains(document.activeElement)).toBe(true);
  fireEvent.change(within(dialog).getByLabelText("When to use"), { target: { value: "Checks a finished draft and lists each mistake with a fix." } });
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
  const planner = await openProfile("planner");
  fireEvent.click(within(planner).getByRole("button", { name: "Remove profile" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
  expect(await screen.findByRole("button", { name: /^planner/u })).toBeVisible();
});

it.each([[1440, 1900], [390, 2000]] as const)("shows a ticked subset with an Antigravity default, its efforts and the native overrides under Advanced, at %ipx", async (width, height) => {
  mock();
  await open(width, height);
  const dialog = await openProfile("builder");
  expect(within(dialog).getByRole("switch", { name: "Allow all approved models" })).toHaveAttribute("aria-checked", "false");
  expect(checklist(dialog)).toEqual([["standard", "Atlas Standard", "Morgan Cloud", true, false], ["deep", "Harbor Deep", "Harbor Labs", false, false],
    ["hydrogen", "Gemini 4 Hydrogen", "Antigravity", true, true], ["carbon", "Gemini 4 Carbon", "Antigravity", true, false]]);
  expect(within(dialog).getByText("Only the ticked models; models approved later aren’t added. Atlas picks one of these per call.")).toBeVisible();
  expect(optionTexts(within(dialog).getByRole("combobox", { name: "Default model" }))).toEqual(["Parent’s current model", "standard · Atlas Standard · Morgan Cloud",
    "hydrogen · Gemini 4 Hydrogen · Antigravity", "carbon · Gemini 4 Carbon · Antigravity"]);
  // Effort offers only what the default model supports.
  const effort = within(dialog).getByRole("combobox", { name: "Effort" });
  expect(effort).toHaveValue("high");
  expect(optionTexts(effort)).toEqual(["Model default", "low", "medium", "high", "xhigh"]);
  expect(within(dialog).getByText("Gemini 4 Hydrogen supports low, medium, high, xhigh. Atlas may pick another supported effort per call.")).toBeVisible();
  expect(within(within(dialog).getByRole("radiogroup", { name: "Level" })).getByRole("radio", { name: /^Auto/u })).toBeChecked();
  const advanced = dialog.querySelector<HTMLDetailsElement>("details.sa-advanced")!;
  expect(advanced.open).toBe(false);
  expect(advanced.querySelector("summary")).toHaveTextContent("3 overrides");
  fireEvent.click(advanced.querySelector("summary")!);
  await waitFor(() => expect(advanced.open).toBe(true));
  const overrides = within(advanced);
  expect(overrides.getByText("Native models only.")).toBeVisible();
  expect(within(overrides.getByRole("radiogroup", { name: "Allowed tools" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  for (const tool of ["Read", "Grep", "Glob", "Edit", "Bash"]) expect(overrides.getByRole("button", { name: `Remove ${tool}` })).toBeVisible();
  // An own list can only narrow the level: it never offers more than Auto allows.
  const add = overrides.getAllByRole("combobox", { name: "Add a tool" })[0]!;
  expect([...add.querySelectorAll("option")].map((option) => option.textContent).filter(Boolean)).not.toContain("NodeRepl");
  expect(overrides.getByRole("button", { name: "Remove WebFetch" })).toBeVisible();
  expect(within(overrides.getByRole("radiogroup", { name: "MCP servers" })).getByRole("radio", { name: "Own list" })).toBeChecked();
  expect(overrides.getByRole("button", { name: "Remove harbor-docs" })).toBeVisible();
  dialog.querySelectorAll(".sa-sheet-group")[2]!.scrollIntoView({ block: "start" });
  await shot("profile-subset-advanced", width);
  // A narrower level flags the tools it no longer allows, and offers to fix the list rather than widening.
  fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Level" })).getByRole("radio", { name: /^Read-only/u }));
  expect(await overrides.findByText(/Edit, Bash aren’t allowed at this access level/u)).toBeVisible();
  expect(dialog.querySelector(".sa-access-row[data-access='read-only'] input")).toBeChecked();
});

it.each([[1440, 1400], [390, 2000]] as const)("marks Unrestricted as high risk with a tinted row and the danger notice, at %ipx", async (width, height) => {
  mock();
  await open(width, height);
  const dialog = await openProfile("migrator");
  const unrestricted = within(within(dialog).getByRole("radiogroup", { name: "Level" })).getByRole("radio", { name: /^Unrestricted/u });
  expect(unrestricted).toBeChecked();
  expect(unrestricted.closest(".sa-access-row")).toHaveClass("is-danger");
  expect(within(dialog).getByRole("note")).toHaveTextContent(/^High risk\. No permission checks on any model/u);
  expect(checklist(dialog).filter(([, , , ticked]) => ticked)).toEqual([["carbon", "Gemini 4 Carbon", "Antigravity", true, true]]);
  // An Antigravity model that doesn't say which efforts it supports runs at its own default.
  expect(optionTexts(within(dialog).getByRole("combobox", { name: "Effort" }))).toEqual(["Model default"]);
  expect(within(dialog).getByText("Antigravity doesn’t say which efforts Gemini 4 Carbon supports, so it runs at its own default.")).toBeVisible();
  dialog.querySelectorAll(".sa-sheet-group")[2]!.scrollIntoView({ block: "start" });
  await shot("profile-unrestricted", width);
  fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Level" })).getByRole("radio", { name: /^Edit/u }));
  expect(within(dialog).queryByRole("note")).toBeNull();
});

it("reviews exactly the edits made: never wider than asked, a last model unticked to none, and a default it can no longer use flagged", async () => {
  mock();
  const seen = reviewing();
  await open(1440, 1400);
  const builder = await openProfile("builder");
  for (const name of ["standard", "carbon", "hydrogen"]) fireEvent.click(builder.querySelector<HTMLInputElement>(`[data-pick='${name}'] input`)!);
  // Unticking the last model leaves none: the switch stays off and the default that is no longer allowed is named, not switched.
  expect(within(builder).getByRole("switch", { name: "Allow all approved models" })).toHaveAttribute("aria-checked", "false");
  expect(within(builder).getByText("hydrogen isn’t one of the models it may use. Choose its default model.")).toBeVisible();
  expect(within(builder).getByRole("combobox", { name: "Default model" })).toHaveValue("hydrogen");
  expect(within(builder).getByRole("combobox", { name: "Default model" })).toBeInvalid();
  fireEvent.change(within(builder).getByRole("combobox", { name: "Default model" }), { target: { value: "parent" } });
  expect(within(builder).queryByText(/isn’t one of the models it may use/u)).toBeNull();
  await done(builder);
  // Reviewer: off freezes what "all" allows now; one model unticked; an approved default and a supported effort.
  const reviewer = await openProfile("reviewer");
  fireEvent.click(within(reviewer).getByRole("switch", { name: "Allow all approved models" }));
  fireEvent.click(reviewer.querySelector<HTMLInputElement>("[data-pick='carbon'] input")!);
  fireEvent.change(within(reviewer).getByRole("combobox", { name: "Default model" }), { target: { value: "standard" } });
  expect(optionTexts(within(reviewer).getByRole("combobox", { name: "Effort" }))).toEqual(["Model default", "none", "low", "medium", "high"]);
  fireEvent.change(within(reviewer).getByRole("combobox", { name: "Effort" }), { target: { value: "medium" } });
  await done(reviewer);
  const rows = await review(seen, "subagents.profiles");
  expect(rows?.find((row) => row.handle === handle(3))?.cells).toEqual({ models: [], default: null });
  expect(rows?.find((row) => row.handle === handle(1))?.cells).toEqual({ models: ["standard", "deep", "hydrogen"], default: "standard", effort: "medium" });
  expect(seen.input!.intent.kind === "edit" && seen.input!.intent.edits.some((edit) => edit.field === "subagents.models")).toBe(false);
});

it("starts a new profile allowing all approved models, on the parent's model, read-only, and says what it still needs", async () => {
  mock();
  const seen = reviewing();
  await open(1440, 1400);
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  const dialog = await screen.findByRole("dialog", { name: "New profile" });
  const needs = within(dialog).getByText("Before it can be saved:").closest("p")!;
  expect(needs).toHaveAttribute("role", "status");
  expect(needs).toHaveTextContent("Before it can be saved: Give it a name. Say when to use it; the parent reads this to decide. Write its instructions or name a file.");
  expect(within(dialog).getByRole("switch", { name: "Allow all approved models" })).toHaveAttribute("aria-checked", "true");
  expect(within(dialog).getByRole("combobox", { name: "Default model" })).toHaveValue("parent");
  expect(within(within(dialog).getByRole("radiogroup", { name: "Level" })).getByRole("radio", { name: /^Read-only/u })).toBeChecked();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "standard" } });
  expect(within(dialog).getByText("An approved model or built-in helper already uses this name.")).toBeVisible();
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "checker" } });
  fireEvent.change(within(dialog).getByLabelText("When to use"), { target: { value: "Checks a fictional thing." } });
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Instructions" }), { target: { value: "Check it." } });
  expect(within(dialog).queryByText("Before it can be saved:")).toBeNull();
  await done(dialog);
  expect(screen.getByRole("button", { name: /^checker/u })).toHaveTextContent("New");
  const rows = await review(seen, "subagents.profiles");
  expect(rows?.at(-1)).toEqual({ cells: { models: "all", access: "read-only", name: "checker", description: "Checks a fictional thing.", prompt: "Check it." } });
});

it.each([[1440, 1000], [390, 1400]] as const)("adds an Antigravity model from its own provider tab with one consent sentence, and reviews the new row, at %ipx", async (width, height) => {
  mock();
  const seen = reviewing();
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listed());
  await open(width, height);
  const models = approvedModels();
  // Listing waits for the operator: nothing is asked on page load or when the picker opens on another tab.
  expect(discover).not.toHaveBeenCalled();
  await userEvent.click(models.getByRole("button", { name: "Add approved model" }));
  const dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  const trigger = within(dialog).getByRole("button", { name: "Model" });
  await userEvent.click(trigger);
  await screen.findByRole("combobox", { name: "Search models" });
  expect(discover).not.toHaveBeenCalled();
  expect([...screen.getByRole("radiogroup", { name: "Filter by provider" }).querySelectorAll("[role='radio']")].map((radio) => radio.textContent)).toEqual(["All", "Morgan Cloud", "Harbor Labs", "Antigravity"]);
  await userEvent.click(chip("Antigravity"));
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
  expect(await screen.findByText("Antigravity listed 3 models.", { exact: false })).toBeVisible();
  expect(screen.getByRole("button", { name: "List again" })).toBeVisible();
  expect(items()).toEqual([["Gemini 4 Hydrogen", "Already approved as hydrogen"], ["Gemini 4 Carbon", "Already approved as carbon"], ["Gemini 4 Neon", null]]);
  await shot("picker-antigravity", width);
  await userEvent.click(screen.getByRole("option", { name: /Gemini 4 Neon/u }));
  await waitFor(() => expect(document.querySelector("[data-slot='model-selector-content']")).toBeNull());
  expect(trigger).toHaveTextContent("AntigravityGemini 4 Neon");
  expect(within(dialog).getByText(/^Approving it is consent: profiles that use it send their tasks and instructions to Google/u)).toBeVisible();
  expect(within(dialog).getByText(/reviewer, researcher, planner allow all approved models, so they can use it once saved\./u)).toBeVisible();
  expect(within(dialog).getByRole("textbox", { name: "Alias" })).toHaveValue("gemini-4-neon");
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Alias" }), { target: { value: "neon" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await waitFor(() => expect(models.getByRole("button", { name: "Add approved model" })).toHaveFocus());
  expect(models.getByRole("textbox", { name: "Alias for neon" })).toHaveValue("neon");
  expect(document.querySelector(".sa-model-list > li:last-child")).toHaveTextContent("Joins reviewer, researcher, planner (all models) · not saved");
  const rows = await review(seen, "subagents.models");
  expect(rows?.at(-1)).toEqual({ cells: { name: "neon", harness: "antigravity-cli", model: "gemini-4-neon", label: "Gemini 4 Neon" } });
});

it.each([[1440, 1000], [390, 1400]] as const)("says how to sign in from a terminal when Antigravity isn't signed in, and keeps exact-ID entry, at %ipx", async (width, height) => {
  mock();
  const discover = vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(notSignedIn());
  await open(width, height);
  await userEvent.click(approvedModels().getByRole("button", { name: "Add approved model" }));
  const dialog = await screen.findByRole("dialog", { name: "Add approved model" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Model" }));
  await userEvent.click(await waitFor(() => chip("Antigravity")));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Antigravity isn’t signed in on this agent’s machine. Run agy in a terminal there and sign in with a Google account, then check again.");
  expect(within(alert).getByRole("button", { name: "Check again" })).toBeVisible();
  expect(screen.queryByText(/Open Providers/u)).toBeNull();
  expect(screen.getByText("No models to show.")).toBeVisible();
  await shot("picker-not-signed-in", width);
  await userEvent.click(within(alert).getByRole("button", { name: "Check again" }));
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
  // An exact ID can still be typed on the Antigravity tab, never on a native one.
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "gemini-4-custom");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “gemini-4-custom”" }));
  await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Alias" })).toHaveValue("gemini-4-custom"));
});

it("keeps every subagent setting read-only for an agent without the v2 subagent grammar, as the snapshot parser admits it", async () => {
  // What the agent sends goes through the real parser: without the echo, no subagent value is projected.
  const wire = (group: Parameters<typeof fixture>[0], negotiated: boolean) => parseSettingsV2Snapshot(JSON.parse(JSON.stringify(fixture(group, background(), {}, negotiated))));
  mock(async (group) => wire(group, false));
  await open(1440, 1000);
  expect(screen.getByText(/uses an earlier subagent format, so its subagent settings are read-only here/u)).toBeVisible();
  expect(screen.getByRole("button", { name: "New profile" })).toBeDisabled();
  expect(screen.getByText("No profiles yet.")).toBeVisible();
  expect(approvedModels().getByRole("button", { name: "Add approved model" })).toBeDisabled();
  cleanup();
  // Saved subagent values without the echo are refused by the parser: nothing is assumed about them.
  mock(async (group) => { const { subagents: _echo, ...snapshot } = fixture(group); return parseSettingsV2Snapshot(JSON.parse(JSON.stringify(snapshot))); });
  await commands.prepareCapabilityScreenshots(true);
  render(<CapabilityBrowserPreview width={1440} editable initialLeaf="subagents" settingsGroups={groups} />);
  expect(await screen.findByText(/Subagent settings couldn’t be read\. Nothing is assumed about them\./u)).toBeVisible();
  expect(screen.queryByRole("button", { name: "New profile" })).toBeNull();
});

it("asks for the same consent when an existing alias is pointed at an Antigravity model", async () => {
  mock();
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(listed());
  await open(1440, 1100);
  const models = approvedModels();
  // Saved Antigravity aliases were approved when saved: no consent is asked again.
  expect(models.queryByText(/^Approving it is consent/u)).toBeNull();
  const trigger = models.getByRole("button", { name: "Model for standard" });
  await userEvent.click(trigger);
  await userEvent.click(await waitFor(() => chip("Antigravity")));
  await userEvent.click(await screen.findByRole("option", { name: /Gemini 4 Neon/u }));
  await waitFor(() => expect(trigger).toHaveTextContent("AntigravityGemini 4 Neon"));
  expect(models.getByText(/^Approving it is consent: profiles that use it send their tasks and instructions to Google, under the Google account signed in to Antigravity on Atlas’s machine\./u)).toBeVisible();
  expect(trigger).toHaveAccessibleDescription(/Used by builder .*Approving it is consent: profiles that use it send their tasks and instructions to Google/u);
});

it("asks for consent again when a mapped Antigravity alias comes back on its base ID by exact ID", async () => {
  mock();
  vi.spyOn(api, "antigravityModelsV2").mockResolvedValue(notSignedIn());
  await open(1440, 1100);
  const models = approvedModels();
  const trigger = models.getByRole("button", { name: "Model for hydrogen" });
  // Away to a native model, then back to the same base ID typed exactly: the saved effort map's exact IDs are no longer approved as saved.
  await userEvent.click(trigger);
  await userEvent.click(await waitFor(() => chip("Morgan Cloud")));
  await userEvent.click(await screen.findByRole("option", { name: /Atlas Fast/u }));
  await waitFor(() => expect(trigger).toHaveTextContent("Morgan CloudAtlas Fast"));
  expect(models.queryByText(/^Approving it is consent/u)).toBeNull();
  await userEvent.click(trigger);
  await userEvent.click(await waitFor(() => chip("Antigravity")));
  await userEvent.type(screen.getByRole("combobox", { name: "Search models" }), "gemini-4-hydrogen");
  await userEvent.click(await screen.findByRole("option", { name: "Use exact ID “gemini-4-hydrogen”" }));
  await waitFor(() => expect(trigger).toHaveTextContent(/^Antigravity/u));
  expect(trigger).toHaveAccessibleDescription(/Approving it is consent: profiles that use it send their tasks and instructions to Google/u);
});

it("opens Advanced, and says why, when a narrower access level leaves a native override it no longer allows", async () => {
  mock();
  await open(1440, 1400);
  const dialog = await openProfile("builder");
  const advanced = dialog.querySelector<HTMLDetailsElement>("details.sa-advanced")!;
  expect(advanced.open).toBe(false);
  fireEvent.click(within(within(dialog).getByRole("radiogroup", { name: "Level" })).getByRole("radio", { name: /^Read-only/u }));
  await waitFor(() => expect(advanced.open).toBe(true));
  expect(within(advanced).getByRole("alert")).toHaveTextContent(/Edit, Bash aren’t allowed at this access level/u);
  expect(advanced.querySelector("summary")).toHaveTextContent("Needs a fix");
});

it("offers no effort for a native model without reasoning, keeps a saved one as a problem, and never calls an unlisted native model Antigravity", async () => {
  // Fictional: Atlas Mini has no reasoning in the fixture catalog; harbor:custom isn't in it at all.
  const extraModels = [...savedModels, { handle: handle(94), cells: { name: "mini", harness: "native", model: "morgan:mini" } }, { handle: handle(95), cells: { name: "custom", harness: "native", model: "harbor:custom" } }];
  const extraProfiles = [...savedProfiles, { handle: handle(7), cells: { name: "quick", description: "Answers short fictional questions.", promptPath: "prompts/quick.md", models: ["mini"], default: "mini", effort: "none" } },
    { handle: handle(8), cells: { name: "odd", description: "Runs on a fictional custom model.", promptPath: "prompts/odd.md", models: ["custom"], default: "custom" } }];
  mock(async (group) => fixture(group, background(), { "subagents.models": v(extraModels), "subagents.profiles": v(extraProfiles) }));
  await open(1440, 1400);
  let dialog = await openProfile("quick");
  const effort = within(dialog).getByRole("combobox", { name: "Effort" });
  expect(optionTexts(effort)).toEqual(["Model default", "none (not supported)"]);
  expect(effort).toBeInvalid();
  expect(effort).toHaveAccessibleDescription("mini doesn’t support none effort. Choose another.");
  fireEvent.change(effort, { target: { value: "" } });
  expect(within(dialog).getByText("Atlas Mini has no reasoning effort, so it runs at its own default.")).toBeVisible();
  await done(dialog);
  dialog = await openProfile("odd");
  expect(checklist(dialog).find(([name]) => name === "custom")).toEqual(["custom", "harbor:custom", "Harbor Labs", true, true]);
  expect(within(dialog).getByText("harbor:custom isn’t in Atlas’s model catalog, so its efforts can’t be checked here. Atlas checks the effort when you save.")).toBeVisible();
  expect(dialog.textContent).not.toMatch(/Antigravity doesn’t say/u);
});

it("restores a removed profile only while there is room for it", async () => {
  // Fictional: the most profiles an agent may have.
  const many = Array.from({ length: SETTINGS_V2_MAX_ROWS }, (_, n) => ({ handle: handle(200 + n), cells: { name: `helper-${n}`, description: "A fictional helper.", promptPath: `prompts/helper-${n}.md`, models: [] } }));
  mock(async (group) => fixture(group, background(), { "subagents.profiles": v(many) }));
  await open(1440, 1400);
  expect(screen.getByRole("button", { name: "New profile" })).toBeDisabled();
  const dialog = await openProfile("helper-5");
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove profile" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Restore" })).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "New profile" }));
  await screen.findByRole("dialog", { name: "New profile" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  const restore = screen.getByRole("button", { name: "Restore" });
  expect(restore).toBeDisabled();
  expect(restore).toHaveAccessibleDescription(`At most ${SETTINGS_V2_MAX_ROWS} profiles. Remove another profile to restore one.`);
});

it("locks profiles, approved models and activation that depend on unreadable profiles", async () => {
  mock(async (group) => {
    const snapshot = fixture(group, background(), { "subagents.enabled": v(false) });
    return { ...snapshot, fields: snapshot.fields.map((field) => field.id === "subagents.profiles" ? { id: field.id, saved: { state: "invalid" as const }, unavailable: { code: "opaque-value" as const } } : field) };
  });
  await open(1440, 1000);
  expect(screen.getAllByText(/The saved profiles can’t be read here/u)[0]).toBeVisible();
  expect(screen.getByRole("button", { name: "New profile" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Turn on delegation…" })).toBeDisabled();
  expect(approvedModels().getByRole("button", { name: "Add approved model" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
  expect(screen.getByRole("list", { name: "What stops setup" })).toHaveTextContent("The saved profiles can’t be read here");
});

it("moves and sets context on approved models, and reviews them", async () => {
  mock();
  const seen = reviewing();
  await open(1440, 1100);
  const models = approvedModels();
  expect(models.getByRole("button", { name: "Move standard up" })).toBeDisabled();
  fireEvent.change(models.getByRole("combobox", { name: "Context for deep" }), { target: { value: "" } });
  await userEvent.click(models.getByRole("button", { name: "Move deep up" }));
  await waitFor(() => expect(models.getByRole("button", { name: "Move deep up" })).toBeDisabled());
  expect([...document.querySelectorAll(".sa-choice-name")].map((node) => node.textContent)).toEqual(["deep", "standard", "hydrogen", "carbon"]);
  const rows = await review(seen, "subagents.models");
  expect(rows).toEqual([{ handle: handle(91), cells: { context1M: null } }, { handle: handle(90), cells: {} }, { handle: handle(92), cells: {} }, { handle: handle(93), cells: {} }]);
});

it("keeps the instruction byte limit, inherited limits, duration units and the inline ceiling's ineffective entries", async () => {
  mock(async (group) => fixture(group, background(), { "subagents.inline.allowedTools": v(["Read", "Agent", "TelegramSendFile"]) }));
  await open(1440, 1100);
  await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
  const limits = within(document.getElementById("subagents-background")!.closest("details")!);
  const time = limits.getByLabelText("Time per run");
  expect(time).toHaveAttribute("placeholder", "4");
  fireEvent.change(limits.getByRole("combobox", { name: "Time per run unit" }), { target: { value: "minutes" } });
  fireEvent.change(time, { target: { value: "90" } });
  fireEvent.blur(time);
  fireEvent.change(limits.getByRole("spinbutton", { name: "Model turns per run" }), { target: { value: "50" } });
  fireEvent.click(limits.getByText("Inline subagents", { selector: "summary" }));
  expect(limits.getByRole("button", { name: "Remove Agent, configured but ineffective" })).toBeVisible();
  // A profile inherits the drafted limits.
  const dialog = await openProfile("editor");
  expect(within(dialog).getByText(/Uses Atlas’s time per run: 1 hour 30 minutes\./u)).toBeVisible();
  fireEvent.click(dialog.querySelector("details.sa-advanced > summary")!);
  expect(await within(dialog).findByRole("spinbutton", { name: "Model turns" })).toHaveAttribute("placeholder", "50");
  // Denied tools never offer what no subagent may have.
  const deny = within(dialog).getAllByRole("combobox", { name: "Add a tool" })[0]!;
  expect(within(deny).queryByRole("option", { name: "Agent" })).toBeNull();
  const prompt = within(dialog).getByRole("textbox", { name: "Instructions" });
  fireEvent.change(prompt, { target: { value: "界".repeat(2_736) } });
  expect(prompt).toHaveValue("");
  fireEvent.change(prompt, { target: { value: "界".repeat(2_730) } });
  expect(within(dialog).getByText(/8,190 of 8,192 bytes/u)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it.each([[1440, 1500], [390, 1700]] as const)("sets up eight background subagents for four hours each and reviews every shared effect at %ipx", async (width, height) => {
  mock();
  let reviewed: ReturnType<typeof parseSettingsV2PreviewInput> | undefined;
  vi.spyOn(api, "previewAgentSettingsV2").mockImplementation(async (_source, raw) => {
    const input = parseSettingsV2PreviewInput(raw, { subagents: true });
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
  await waitFor(() => expect(node.querySelector("summary")).toHaveTextContent("6 profiles"));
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

it("explains when persistent Antigravity subagents can ask the parent and how MCP is limited", async () => {
  mock(async (group) => fixture(group, background()));
  await open(1440, 1100);
  const details = [...document.querySelectorAll<HTMLDetailsElement>(".sa-sections > details")].find((d) => d.textContent?.includes("What subagents inherit"))!;
  details.open = true;
  const askParent = [...details.querySelectorAll("dt")].find((term) => term.textContent === "AskParent")!.nextElementSibling!;
  expect(askParent).toHaveTextContent("Persistent subagents can ask Atlas a question unless tool policy blocks AskParent.");
  expect(askParent).toHaveTextContent("For Antigravity this requires edit, auto or unrestricted access and no MCP deny in saved CLI settings. Antigravity can’t be steered.");
  expect(details).toHaveTextContent("one server with just the ask_parent tool");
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

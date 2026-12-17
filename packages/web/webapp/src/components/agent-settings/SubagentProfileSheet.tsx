import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState, type ReactElement, type ReactNode } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_PROMPT_BYTES, type SettingsV2Issue, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { antigravityModelVariant } from "../../../../../contracts/src/antigravity.js";
import { Icon } from "../Icon";
import type { SettingsCatalog } from "./AgentSettingsField";
import { Duration, Select, Text, Tokens, expandedIssueContent } from "./ExpandedSettings";
import { AGENT_DEFAULT, ALL_CHOICES, ANTIGRAVITY_CAPABLE_TOOLS, ANTIGRAVITY_EFFORTS, ANTIGRAVITY_MODES, PROFILE_NAME, READ_ONLY_TOOLS, SLOT_KEYS, agentDefaultCells, allModelsMode, allModelsOff, allModelsOn, changeCell, fallbackCells, isAgentDefault, choicePool, humanDuration, modelFormOf, neverForProfiles, profileActivity, selectionChange, settledAside, sourceTransition, type ProfileAside, type ProfileView, type RoleChoice, type SharedDefaults, type carryAsides } from "./subagents-model";

const bytes = (value: string) => new TextEncoder().encode(value).length;
const efforts = SETTINGS_V2_FIELDS["subagents.definitions.defaults.effort"][2];
const SHEET_STATE = "monoAgentSubagentSheet";
/** List rows of earlier forms that stood for "all"; where the switch is offered, each shows only while it is the profile's form. */
const ALL_FORM_ROWS: readonly string[] = ["@shared", "@direct", "@plain", "@later"];

/** Names in a sentence: a few in full, a longer list by its first three and a count. */
const nameList = (names: readonly string[]) => names.length <= 4 ? names.join(", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;

/** The quiet source mark on an Antigravity model, as in the model picker. */
const AgyBadge = () => <span className="sa-pick-source" title="Runs in Antigravity"><Icon name="agent" size={12} />Antigravity</span>;

/**
 * One profile, edited in place in the shared draft. A dialog on desktop and a
 * full-screen page on a phone, where browser Back closes it first.
 */
export function SubagentProfileSheet({ profile, index, rows, stored, shared, label, catalog, locked, mobile, promptFileUnavailable, knownTools, servers, names, issues, inherited, antigravityOffered, allModels = false, agentDefault = false, cliChoices = [], roleChoices = [], choicesUnreadable, aside, persist, onClose }: {
  readonly profile: ProfileView; readonly index: number; readonly rows: readonly SettingsV2RowEdit[]; readonly stored: readonly SettingsV2Row[];
  readonly shared: SharedDefaults; readonly label: string; readonly catalog: SettingsCatalog;
  readonly locked: boolean; readonly mobile: boolean; readonly promptFileUnavailable: boolean; readonly knownTools: readonly string[]; readonly servers: readonly string[];
  readonly names: readonly string[]; readonly issues: readonly SettingsV2Issue[];
  /** The run limits this profile inherits, draft-aware. */
  readonly inherited: { readonly timeoutMs: number; readonly maxTurns: number };
  /** The agent negotiated Antigravity models and roles with several approved models with this console. */
  readonly antigravityOffered: boolean;
  /**
   * The agent negotiated "Allow all approved models" (`subagentAllModels`): a switch above the model list, on unless the
   * profile is limited to a few; the list shows only while it is off.
   */
  readonly allModels?: boolean;
  /**
   * The agent also negotiated its configured default model as a profile's default (`subagentAgentDefault`): offered in
   * Default model only while all approved models are allowed, never as an approved model.
   */
  readonly agentDefault?: boolean;
  /** The approved models that run in Antigravity (draft-aware): name, exact ID, label and listed efforts. */
  readonly cliChoices?: readonly { readonly name: string; readonly id: string; readonly label?: string; readonly efforts?: Readonly<Record<string, string>> }[];
  /** Every approved model, native or Antigravity, in the list's order: what a profile may tick. */
  readonly roleChoices?: readonly RoleChoice[];
  /** Why approved models can't be read here; its model, pin and Antigravity models then stay as saved. */
  readonly choicesUnreadable?: string;
  /** What this profile's earlier source changes in this draft set aside; it belongs to the draft, not to this sheet. */
  readonly aside: ProfileAside;
  /** Returns the profile's set-aside when the edit leaves no draft: then only its model forms are kept. */
  readonly persist: (rows: readonly SettingsV2RowEdit[], change?: Parameters<typeof carryAsides>[3]) => ProfileAside | undefined;
  /** `then: "models"` closes the sheet to add an approved model in Approved models. */
  readonly onClose: (announcement?: string, then?: "models") => void;
}) {
  // Without the saved choices, a model edit could drop a pin or widen to "every model" unseen: those stay as saved.
  const modelLocked = locked || choicesUnreadable !== undefined;
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const row = rows[index]!;
  const saved = stored.find(({ handle }) => handle === row.handle);
  const savedCells: Readonly<Record<string, unknown>> = saved?.cells ?? {};
  const cells = profile.cells;
  // Every edit carries what is set aside, so it survives closing this sheet for as long as the draft does.
  const setAside = useRef<ProfileAside>(aside);
  // Once an edit leaves no draft, permissions, tools and limits set aside end with it here too, not only after closing.
  const save = (next: readonly SettingsV2RowEdit[]) => { const kept = persist(next, { edited: index, aside: { ...setAside.current } }); if (kept !== undefined) setAside.current = kept; };
  const set = (key: string, value: SettingsV2Scalar | null) => save(rows.map((item, i) => i === index ? changeCell(item, stored, key, value) : item));
  const [promptMode, setPromptMode] = useState<"prompt" | "promptPath">(typeof cells.promptPath === "string" ? "promptPath" : "prompt");
  const ownModel = typeof cells.model === "string" ? cells.model : undefined;
  // The form is read from the draft, never kept here: what the list shows is what Review sends.
  const form = modelFormOf(cells.model);
  const savedForm = saved === undefined ? undefined : modelFormOf(savedCells.model);
  /** An earlier Antigravity-only profile (`@antigravity-cli`): kept in its format until a deliberate change needs another. */
  const legacy = form === "legacy";
  /** A role choosing among its own listed approved models; each choice decides whether a turn runs natively or in Antigravity. */
  const role = form === "role";
  /** Agents from before Antigravity and roles run exactly one model per profile. */
  const multi = antigravityOffered;
  /** Several cells of this profile in one draft edit. */
  const setCells = (values: Readonly<Record<string, SettingsV2Scalar | null>>) => save(rows.map((item, i) => i === index
    ? Object.entries(values).reduce((next, [key, value]) => changeCell(next, stored, key, value), item) : item));
  const roleOf = (name: string | undefined) => roleChoices.find((choice) => choice.name === name);
  const sourceOf = (name: string) => roleOf(name)?.source;
  /** A fixed list's operator sharing; following every approved model carries none. */
  const roleShared = cells.shareWithAntigravity === true;
  /** Following every approved model, now and later, native or Antigravity alike. */
  const roleAll = role && cells.modelChoices === ALL_CHOICES;
  /** Following every approved model with the agent's configured default model as its default: a native route of its own. */
  const roleAgentDefault = role && isAgentDefault(cells);
  const agentDefaultName = `${label}’s default model`;
  // A role lists approved models by name; names it lists that aren't approved stay as written and are flagged.
  const roleList = roleAll ? roleChoices.map((choice) => choice.name)
    : role && Array.isArray(cells.modelChoices) ? (cells.modelChoices as readonly unknown[]).filter((name): name is string => typeof name === "string") : [];
  const roleNative = roleAgentDefault || roleList.some((name) => sourceOf(name) === "native"), roleAgy = roleList.some((name) => sourceOf(name) === "agy");
  const roleDefaultName = role && typeof cells.defaultModel === "string" ? cells.defaultModel : undefined;
  // Its only model, else the one it names; never the list order. Following every approved model, it always names one: the
  // models it may use change as choices are saved, so even a single one today isn't its default by itself.
  const roleDefault = roleDefaultName !== undefined ? roleList.includes(roleDefaultName) ? roleOf(roleDefaultName) : undefined : roleList.length === 1 && !roleAll ? roleOf(roleList[0]) : undefined;
  const roleNeedsDefault = role && (roleList.length > 1 || roleAll) && roleDefault === undefined && !roleAgentDefault;
  /** A role's default as a person reads it: an approved name, or the agent's default model; never the raw marker. */
  const roleDefaultText = roleAgentDefault ? agentDefaultName : roleDefaultName;
  const roleUnknown = roleList.filter((name) => roleOf(name) === undefined);
  /** Approved models can't be read: where a role's turns run isn't known, so neither side is ruled out. */
  const roleSourcesUnknown = role && choicesUnreadable !== undefined;
  /** Turns that run in Antigravity, and turns that run on a native model: each side has its own permissions. */
  const runsAgy = legacy || (role && (roleAgy || roleSourcesUnknown));
  const runsNative = !legacy && (!role || roleNative || roleSourcesUnknown);
  const splitPanels = role && (roleAgy || roleSourcesUnknown);
  /** Which approved models exist per source; offered to the shared rule only where the agent negotiated "Allow all approved models". */
  const pool = choicePool(roleChoices);
  const allOffered = allModels && antigravityOffered && choicesUnreadable === undefined;
  /** On: it may use every approved model, now and later; off: limited, to the few it ticks or an earlier form. */
  const allMode = allOffered ? allModelsMode(cells, pool) : undefined;
  // Turned off with nothing to tick yet: the list shows, and it stays as it is until a model is ticked.
  const [customizing, setCustomizing] = useState(false);
  // Off asked for while it follows every approved model and none is approved: there is no list to limit it to, so it stays on and says so.
  const [cantLimit, setCantLimit] = useState(false);
  const showAll = allMode === "on" && !customizing;
  // What is in use now is the latest word: a set-aside never shadows it (for example after an edit made elsewhere).
  const settled = useRef(false);
  if (!settled.current) { settled.current = true; setAside.current = settledAside(setAside.current, profileActivity(cells, sourceOf, roleSourcesUnknown, pool), allMode); }
  /**
   * Every change of sources (ticking models, the shared model, going back to a saved one, in any order) goes through
   * one rule, `sourceTransition`: what a source stops using is set aside and cleared, what comes back into use is
   * restored and used up, and what stays in use is the latest word. Only `grant`, a deliberate tick, opts a role in
   * to Google handling its work.
   */
  const shift = (change: Record<string, SettingsV2Scalar | null>, grant = false) => {
    const result = sourceTransition(cells, setAside.current, change, sourceOf, roleSourcesUnknown, grant, allOffered ? pool : undefined);
    setAside.current = result.aside;
    setCells(result.cells);
  };
  // An earlier Antigravity-only profile: one pinned ID (or Antigravity's default when nothing is approved), else its
  // approved models: an own subset, or every approved one including later ones.
  const pinId = legacy && typeof cells.antigravityModel === "string" ? cells.antigravityModel : undefined;
  const pinned = legacy && (pinId !== undefined || cliChoices.length === 0);
  const ownChoices = legacy && Array.isArray(cells.antigravityChoices) ? cells.antigravityChoices as readonly string[] : undefined;
  const allowedChoices = !legacy || pinned ? [] : ownChoices === undefined ? cliChoices : cliChoices.filter((choice) => ownChoices.includes(choice.name));
  const ownDefault = legacy && typeof cells.antigravityDefault === "string" ? cells.antigravityDefault : undefined;
  // The model it runs when none is named: its only model, else the one it names. Never list order.
  const resolvedDefault = ownDefault !== undefined ? allowedChoices.find((choice) => choice.name === ownDefault) : allowedChoices.length === 1 ? allowedChoices[0] : undefined;
  const needsDefault = legacy && !pinned && resolvedDefault === undefined && allowedChoices.length > 1;
  /** A change to the models it may use keeps the model it runs now as its explicit default once it can use several. */
  const keepingDefault = (next: readonly string[]): Readonly<Record<string, SettingsV2Scalar>> => ownDefault === undefined && resolvedDefault !== undefined && next.length > 1 && next.includes(resolvedDefault.name)
    ? { antigravityDefault: resolvedDefault.name } : {};
  /**
   * One approved model by name (`model: "fable"`), or a name that isn't an approved model. It is only a default: the
   * agent may pick another approved native model per call. Where the agent can limit a profile, it is a row of its own, so the
   * ticked rows always mean "only these"; an earlier agent shows its one model ticked, honestly as a default.
   */
  const plain = form === "choice" ? roleOf(ownModel) : undefined;
  const plainDefault = multi && plain?.source === "native";
  // What the list shows ticked among the approved models; anything else it runs is one truthful row of its own.
  const picked: readonly string[] = role ? roleList : form === "choice" ? !multi && ownModel !== undefined ? [ownModel] : [] : allowedChoices.map((choice) => choice.name);
  /** What it runs now is a row of its own (shared, specific, a default only, pinned or unknown): ticking an approved model replaces it. */
  const exclusive = form === "inherit" || form === "direct" || (form === "choice" && (multi || plain === undefined)) || pinned;
  /** It runs a native model by default while the agent may still pick another approved native model per call. */
  const overridable = form === "inherit" || form === "direct" || form === "choice";
  const previousDefault = role ? roleDefault?.name : plain !== undefined ? ownModel : legacy && !pinned ? resolvedDefault?.name : undefined;
  /** Tick or untick one approved model: the list it leaves is what the profile may use, nothing more. */
  const toggle = (name: string, on: boolean) => {
    // A saved default stays in the list a tick starts; anything else of its own (shared, specific, pinned) is replaced.
    const base = plainDefault ? [ownModel!] : exclusive ? [] : picked;
    const next = on ? multi ? [...base.filter((entry) => entry !== name), name] : [name] : base.filter((entry) => entry !== name);
    const change = selectionChange({ cells, next, tickedAgy: on && sourceOf(name) === "agy", sourceOf, previousDefault, limits: multi });
    if (change === undefined) return;
    if (change.kind === "cells") setCells(change.cells);
    else shift(change.cells, change.grant);
  };
  /** Back to the model it is saved with (specific, pinned, every approved): exactly as saved, never a fresh guess. */
  const restoreSaved = () => shift(Object.fromEntries(["model", ...SLOT_KEYS.cli, ...SLOT_KEYS.role].map((key) => [key, (savedCells[key] ?? null) as SettingsV2Scalar | null])));
  // The profile owns its default effort, among what its default model supports: a model agy lists at several
  // efforts offers those, an ID naming its effort only that one, any other ID every effort agy takes.
  const defaultId = pinned ? pinId : resolvedDefault?.id;
  const supported: readonly string[] = !pinned && resolvedDefault?.efforts !== undefined ? Object.keys(resolvedDefault.efforts)
    : defaultId !== undefined && antigravityModelVariant(defaultId) !== undefined ? [antigravityModelVariant(defaultId)!.effort] : ANTIGRAVITY_EFFORTS;
  const ownEffort = typeof cells.effort === "string" ? cells.effort : undefined;
  // A role's effort follows its default model: an Antigravity one offers what it supports, a native one every effort.
  const roleSupported: readonly string[] | undefined = !role || roleDefault?.source !== "agy" ? undefined : roleDefault.efforts !== undefined ? Object.keys(roleDefault.efforts)
    : antigravityModelVariant(roleDefault.id) !== undefined ? [antigravityModelVariant(roleDefault.id)!.effort] : ANTIGRAVITY_EFFORTS;
  const effortAgy = legacy || roleSupported !== undefined;
  const effortOptions: readonly string[] = legacy ? supported : roleSupported ?? efforts;
  const effortUnsupported = effortAgy && ownEffort !== undefined && !effortOptions.includes(ownEffort);
  const agyConflicts = runsAgy ? profile.blocked.filter((entry) => entry.source !== "own" && (ANTIGRAVITY_CAPABLE_TOOLS as readonly string[]).includes(entry.name)) : [];
  const ownTools = Array.isArray(cells.allowedTools) ? cells.allowedTools as readonly string[] : undefined;
  // Read from the draft, so settings brought back from a set-aside show as they are.
  const toolsMode: "shared" | "own" = ownTools === undefined ? "shared" : "own";
  const ownServers = Array.isArray(cells.mcpServers) ? cells.mcpServers as readonly string[] : undefined;
  const serversMode: "shared" | "own" = ownServers === undefined ? "shared" : "own";
  const name = typeof cells.name === "string" ? cells.name : "";
  const fixedName = saved !== undefined && typeof saved.cells.name === "string";
  const nameProblem = !fixedName && name !== "" && !PROFILE_NAME.test(name) ? "Use lowercase letters, digits and hyphens, up to 40 characters." : names.includes(name) && name !== "" ? "Another profile already has this name." : undefined;
  const helperTools = knownTools.filter((tool) => !neverForProfiles(tool));
  const inline = typeof cells.prompt === "string" ? cells.prompt : "";
  const close = useRef(onClose); close.current = onClose;
  // Phone: a history entry for the sheet, so Back closes it before leaving the page.
  const pushed = useRef(false);
  useEffect(() => {
    if (!mobile) return;
    window.history.pushState({ ...(window.history.state ?? {}), [SHEET_STATE]: true }, "");
    pushed.current = true;
    // Close after the console's own history handling, so focus returns to the row.
    const onPop = () => { if (!pushed.current) return; pushed.current = false; window.setTimeout(() => close.current()); };
    window.addEventListener("popstate", onPop);
    return () => { window.removeEventListener("popstate", onPop); };
  }, [mobile]);
  const dismiss = (message?: string, then?: "models") => {
    if (pushed.current && window.history.state?.[SHEET_STATE] === true) {
      pushed.current = false;
      window.addEventListener("popstate", () => window.setTimeout(() => close.current(message, then)), { once: true });
      window.history.back();
      return;
    }
    onClose(message, then);
  };
  const remove = () => {
    persist(rows.filter((_, i) => i !== index), { removed: index });
    dismiss(`${name || "New profile"} removed.${saved ? " Restore is available until you save." : ""}`);
  };
  // Revert also returns every local choice to what is saved.
  const revert = () => {
    const savedPrompt = saved?.cells ?? {};
    setPromptMode(typeof savedPrompt.promptPath === "string" ? "promptPath" : "prompt");
    setAside.current = {};
    setCustomizing(false);
    save(rows.map((item, i) => i === index ? { ...item, cells: {} } : item));
  };
  /** A model's human name under its alias: the catalog's name for a native one, the listed label (else the exact ID) for Antigravity. */
  const human = (choice: RoleChoice) => choice.source === "agy" ? choice.label ?? choice.id : catalog.labels.get(choice.id) ?? choice.id;
  const optionText = (choice: RoleChoice) => `${choice.name} · ${human(choice)}${choice.source === "agy" ? " · Antigravity" : ""}`;
  const sharedChoice = shared.model !== undefined && !shared.model.includes(":") ? roleOf(shared.model) : undefined;
  const blockedOwn = Array.isArray(cells.disallowedTools) ? cells.disallowedTools as readonly string[] : [];
  const effortField = <>
            <div className="sa-sheet-field"><label htmlFor={`${id}-effort`}>Effort</label><div>
              <Select id={`${id}-effort`} disabled={modelLocked} value={ownEffort ?? ""} aria-invalid={effortUnsupported || undefined} aria-describedby={legacy || role ? `${id}-effort-note` : undefined} onChange={(event) => set("effort", event.currentTarget.value || null)}>
                <option value="">{effortAgy ? effortOptions === ANTIGRAVITY_EFFORTS ? "Antigravity’s default" : `Lowest supported · ${effortOptions[0]}` : role ? "Model default" : shared.effort === undefined ? "Model default" : `Shared · ${shared.effort}`}</option>
                {effortOptions.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                {effortUnsupported && <option value={ownEffort}>{ownEffort} (not supported)</option>}</Select>
              {legacy && <p id={`${id}-effort-note`} className={`settings-row-note${effortUnsupported ? " cap-error" : ""}`}>{effortUnsupported
                ? `${defaultId ?? "Its default model"} doesn’t support effort ${ownEffort}; choose one it supports.`
                : `This profile’s default effort${supported === ANTIGRAVITY_EFFORTS ? "" : `, from what ${resolvedDefault?.name ?? defaultId} supports`}. ${label} may pick another supported effort per call.`}</p>}
              {role && <p id={`${id}-effort-note`} className={`settings-row-note${effortUnsupported ? " cap-error" : ""}`}>{effortUnsupported
                ? `${roleDefault?.name ?? "Its default model"} doesn’t support effort ${ownEffort}; choose one it supports.`
                : roleSourcesUnknown ? "Kept as saved while approved models can’t be read." : roleAgentDefault ? `Effort for ${agentDefaultName}. ${label} may pick another supported effort per call.`
                : roleDefault === undefined ? "Effort for its default model, once it has one." : `Effort for ${roleDefault.name}${roleSupported !== undefined && roleSupported !== ANTIGRAVITY_EFFORTS ? `, from what it supports` : ""}. ${label} may pick another supported effort per call.`}</p>}</div></div>
  </>;
  const agyMode = typeof cells.antigravityMode === "string" ? cells.antigravityMode : "auto";
  const modeField = <>
              <div className="sa-sheet-field"><span id={`${id}-agy-mode-label`}>Mode</span><div>
                <div className="sa-segmented sa-modes" role="radiogroup" aria-labelledby={`${id}-agy-mode-label`}>
                  {ANTIGRAVITY_MODES.map(([mode, text]) => <label key={mode} className={`${agyMode === mode ? "is-selected" : ""}${mode === "skip-permissions" ? " is-danger" : ""}`.trim() || undefined}>
                    <input type="radio" name={`${id}-agy-mode`} checked={agyMode === mode} disabled={locked || roleSourcesUnknown} onChange={() => set("antigravityMode", mode === "auto" ? null : mode)} />{text}</label>)}
                </div>
                {agyMode === "skip-permissions"
                  ? <p className="settings-notice cap-error" role="alert"><span><strong>High risk.</strong> Antigravity skips every permission check: it can edit files, run commands and use web pages and MCP tools without asking. Only this agent’s sandbox, when it is on, and the folder it starts in limit it; Antigravity’s deny rules and terminal sandbox aren’t a guarantee in this mode. Only you can choose it, never {label}, and Review flags it. Runs are refused while your Antigravity settings save asks or denies, use strict permissions, or the agent file lists deny rules.</span></p>
                  : <p className="settings-row-note">{agyMode === "read-only" ? <>Needs all six deny rules (<code>write_file(*)</code>, <code>command(*)</code>, <code>mcp(*)</code>, <code>execute_url(*)</code>, <code>download_url(*)</code>, <code>read_url(*)</code>) already saved in your Antigravity settings; without them every run is refused before anything is sent. Reads can still need approval. A permission-rule boundary, not OS isolation.</>
                    : agyMode === "accept-edits" ? "Edits in its working folder can proceed; anything else follows your saved Antigravity permissions, and an action needing approval is declined."
                    : "Antigravity decides: it can approve commands and work outside the working folder. If Auto isn’t offered or confirmed, the task isn’t sent. This agent’s sandbox, when it is on, still limits it."} {label} can’t change the mode per call.</p>}</div></div>
  </>;
  /** One row of the model list. Special rows say truthfully what the profile runs when it isn't a list of approved models. */
  const pickRow = (key: string, props: { readonly checked: boolean; readonly disabled: boolean; readonly title?: string | undefined; readonly onChange: (on: boolean) => void;
    readonly primary: ReactNode; readonly secondary?: ReactNode; readonly agy?: boolean; readonly chip?: ReactNode; readonly problem?: boolean }) =>
    <label key={key} className={`sa-pick-row${props.problem ? " is-problem" : ""}`} title={props.title} data-pick={key}>
      <input type="checkbox" className="settings-checkbox" disabled={props.disabled} checked={props.checked} onChange={(event) => props.onChange(event.currentTarget.checked)} />
      <span className="sa-pick-text"><span>{props.primary}</span>{props.secondary !== undefined && <small>{props.secondary}</small>}</span>
      {props.agy && <AgyBadge />}
      {props.chip}
    </label>;
  const defaultChip = <span className="settings-chip is-accent">Default</span>;
  const sharedRow = pickRow("@shared", {
    checked: form === "inherit", disabled: modelLocked || form === "inherit", title: form === "inherit" ? "Tick an approved model to give this profile its own." : undefined,
    onChange: (on) => { if (on) shift({ model: null }); },
    primary: shared.model === undefined ? `${label}’s model` : sharedChoice !== undefined ? shared.model : catalog.labels.get(shared.model) ?? shared.model,
    secondary: shared.model === undefined ? "Not set here · the agent’s own model" : sharedChoice !== undefined ? `${human(sharedChoice)} · shared profile setting` : "Shared profile setting",
    chip: <span className="settings-chip">Shared</span> });
  const specialRows: ReactNode[] = [sharedRow];
  const directId = form === "direct" ? ownModel : savedForm === "direct" ? savedCells.model as string : undefined;
  if (directId !== undefined) specialRows.push(pickRow("@direct", {
    checked: form === "direct", disabled: modelLocked || form === "direct", title: form === "direct" ? "Tick an approved model to replace it." : "Back to the specific model it is saved with.",
    onChange: (on) => { if (on) restoreSaved(); }, primary: catalog.labels.get(directId) ?? directId,
    secondary: <><code>{directId}</code> · specific model, not an approved model</> }));
  const plainShown = plainDefault ? plain : multi && savedForm === "choice" && form !== "choice" && roleOf(savedCells.model as string)?.source === "native" ? roleOf(savedCells.model as string) : undefined;
  if (plainShown !== undefined) specialRows.push(pickRow("@plain", {
    checked: plainDefault, disabled: modelLocked || plainDefault, title: plainDefault ? `Tick ${plainShown.name} below to allow only it.` : "Back to the default it is saved with.",
    onChange: (on) => { if (on) restoreSaved(); }, primary: plainShown.name,
    secondary: `${human(plainShown)} · default only; ${label} may pick another approved native model per call`, chip: plainDefault ? defaultChip : undefined }));
  if (form === "choice" && plain?.source !== "native" && ownModel !== undefined) specialRows.push(pickRow("@unknown", {
    checked: true, disabled: true, problem: true, onChange: () => undefined, primary: ownModel,
    secondary: plain?.source === "agy" ? "An Antigravity model can’t be a default alone. Tick it below." : "Not an approved model. Tick one to replace it." }));
  const savedPinned = savedForm === "legacy" && (typeof savedCells.antigravityModel === "string" || cliChoices.length === 0);
  const pinShown = pinned ? pinId : typeof savedCells.antigravityModel === "string" ? savedCells.antigravityModel : undefined;
  if (pinned || (savedPinned && !pinned)) specialRows.push(pickRow("@pin", {
    checked: pinned, disabled: modelLocked || pinned, agy: true, title: pinned ? "Tick an approved model to replace it." : "Back to the model it is saved with.",
    onChange: (on) => { if (on) restoreSaved(); },
    primary: pinShown !== undefined ? <code>{pinShown}</code> : "Antigravity’s default model",
    secondary: pinShown !== undefined ? "Exact Antigravity model ID, pinned for every run · earlier format" : "Whichever model Antigravity runs by default · earlier format" }));
  // Later approvals only ever add models approved later: offered once every current one is ticked. Back from another
  // form, the saved "every approved model" comes back as what it is, today's models and later ones.
  const laterCurrent = legacy && !pinned;
  const laterShown = laterCurrent || (savedForm === "legacy" && !savedPinned && !Array.isArray(savedCells.antigravityChoices));
  const everyTicked = laterCurrent && allowedChoices.length === cliChoices.length;
  if (laterShown && cliChoices.length > 0) specialRows.push(pickRow("@later", {
    checked: laterCurrent && ownChoices === undefined, disabled: modelLocked || (laterCurrent && !everyTicked), agy: true,
    title: laterCurrent && !everyTicked ? "Tick every Antigravity model first: this adds only models approved later." : undefined,
    onChange: (on) => {
      if (!laterCurrent) { if (on) restoreSaved(); return; }
      const all = cliChoices.map((choice) => choice.name);
      setCells({ antigravityChoices: on ? null : all, ...keepingDefault(all) });
    },
    primary: laterCurrent ? "Antigravity models approved later" : "Every approved Antigravity model, now and later",
    secondary: laterCurrent ? "Also runs any Antigravity model you approve later · earlier format" : `As saved: all ${cliChoices.length} approved today and any approved later · earlier format` }));
  for (const missing of roleUnknown) specialRows.push(pickRow(`@missing-${missing}`, {
    checked: true, disabled: modelLocked || picked.length === 1, problem: true, onChange: (on) => { if (!on) toggle(missing, false); },
    primary: missing, secondary: "Not an approved model" }));
  const choiceRows = roleChoices.map((choice) => {
    const checked = picked.includes(choice.name);
    // The last model stays until another is ticked: a profile never runs "no model" or widens to every one.
    const last = checked && !exclusive && picked.length === 1;
    const offered = choice.source === "native" || antigravityOffered;
    const isDefault = checked && (role ? roleDefault?.name === choice.name : legacy ? resolvedDefault?.name === choice.name : false);
    return pickRow(choice.name, {
      checked, disabled: modelLocked || last || (!checked && !offered), title: last ? "A profile needs at least one model." : !offered ? "This agent doesn’t offer Antigravity here." : undefined,
      onChange: (on) => toggle(choice.name, on), primary: choice.name,
      secondary: choice.source === "agy" && choice.label === undefined ? <code>{choice.id}</code> : human(choice),
      agy: choice.source === "agy", chip: isDefault ? defaultChip : undefined });
  });
  const agyOffered = antigravityOffered && roleChoices.some((choice) => choice.source === "agy");
  const listedNames = role ? roleList.filter((entry) => roleOf(entry) !== undefined) : legacy ? allowedChoices.map((choice) => choice.name) : [];
  // One model is its own default: shown, not offered as a choice between identical options.
  const sole = role ? !roleAll && listedNames.length === 1 && roleUnknown.length === 0 && (roleDefaultName === undefined || roleDefaultName === listedNames[0]) ? roleOf(listedNames[0]) : undefined
    : legacy && !pinned && allowedChoices.length === 1 && (ownDefault === undefined || ownDefault === allowedChoices[0]!.name) ? roleOf(allowedChoices[0]!.name) : undefined;
  const defaultSelect = sole !== undefined ? <p id={`${id}-default`} className="sa-static">Its only model · {optionText(sole)}</p>
    : roleAgentDefault ? <p id={`${id}-default`} className="sa-static">{agentDefaultName}</p>
    : role ? <Select id={`${id}-default`} disabled={modelLocked || roleList.length === 0} value={roleDefaultName ?? ""} aria-invalid={roleNeedsDefault || (roleDefaultName !== undefined && roleDefault === undefined) || undefined}
      aria-describedby={`${id}-default-note`} onChange={(event) => set("defaultModel", event.currentTarget.value || null)}>
      {roleDefaultName === undefined && <option value="">Choose a default model</option>}
      {roleDefaultName !== undefined && roleDefault === undefined && <option value={roleDefaultName}>{roleDefaultName} (not one it may use)</option>}
      {listedNames.map((entry) => <option key={entry} value={entry}>{optionText(roleOf(entry)!)}</option>)}</Select>
    : legacy && !pinned ? <Select id={`${id}-default`} disabled={modelLocked} value={ownDefault ?? ""} aria-invalid={needsDefault || (ownDefault !== undefined && resolvedDefault === undefined) || undefined}
      aria-describedby={`${id}-default-note`} onChange={(event) => set("antigravityDefault", event.currentTarget.value || null)}>
      {ownDefault === undefined && <option value="">Choose a default model</option>}
      {ownDefault !== undefined && resolvedDefault === undefined && <option value={ownDefault}>{ownDefault} (not one it may use)</option>}
      {allowedChoices.map((choice) => <option key={choice.name} value={choice.name}>{roleOf(choice.name) ? optionText(roleOf(choice.name)!) : choice.name}</option>)}</Select>
    : undefined;
  const needsChoice = role ? roleNeedsDefault : needsDefault;
  /** The earlier-form rows that describe what the profile runs now. */
  const currentRows = [...(form === "inherit" ? ["@shared"] : []), ...(form === "direct" ? ["@direct"] : []), ...(plainDefault ? ["@plain"] : []),
    ...(laterCurrent && ownChoices === undefined ? ["@later"] : [])];
  // A fixed list's Antigravity models need the operator's sharing; following every approved model is its own authorization.
  const consentMissing = role && !roleAll && roleAgy && !roleShared && !roleSourcesUnknown;
  // ---- Allow all approved models: one switch above the list; the list only while it is off ----
  const scope = { choices: roleChoices, sharedModel: shared.model, saved: saved === undefined ? undefined : savedCells };
  /** An earlier form that lets the agent pick any native model per call: shared, the agent's, a specific model or a native default. */
  const existingNative = form === "inherit" || form === "direct" || (form === "choice" && plain?.source === "native");
  const allNames = roleChoices.map((choice) => choice.name);
  const canTurnOn = allMode === "on" || allModelsOn(cells, setAside.current, scope) !== undefined;
  const switchAll = (on: boolean) => {
    if (on) {
      setCustomizing(false);
      if (allMode === "on") return;
      const next = allModelsOn(cells, setAside.current, scope);
      if (next !== undefined) shift(next);
      return;
    }
    const next = allModelsOff(cells, setAside.current, scope);
    // Every approved model, saved as such, with none approved: nothing to limit it to, so it stays on and says why.
    if (next === undefined && roleAll) { setCantLimit(true); return; }
    // Nothing it may use yet: the list shows, and nothing changes until a model is ticked.
    if (next === undefined) { setCustomizing(true); return; }
    setCustomizing(false);
    shift(next);
  };
  /** Following every approved model, it needs one of them (or, where offered, the agent's default model) as its default. */
  const allDefaultProblem = roleAll && roleDefault === undefined && !roleAgentDefault;
  /** "Agent's default model" is offered where negotiated, and shown while it is the profile's default in any case. */
  const agentDefaultShown = (allOffered && agentDefault) || roleAgentDefault;
  // Approved models, and the agent's default model where offered: choosing a default never turns it back into an earlier
  // form limited to one source. The agent's default model adds a native route, so a change to or from it goes through the
  // same source rule as ticking a model.
  const allDefaultSelect = <Select id={`${id}-default`} disabled={modelLocked} value={roleAgentDefault ? AGENT_DEFAULT : roleDefaultName ?? ""} aria-invalid={allDefaultProblem || undefined}
    aria-describedby={`${id}-default-note`} onChange={(event) => { const next = event.currentTarget.value; if (next !== "") shift(next === AGENT_DEFAULT ? agentDefaultCells() : { defaultModel: next }); }}>
    {roleDefaultName === undefined && <option value="">Choose a default model</option>}
    {roleDefaultName !== undefined && roleDefault === undefined && !roleAgentDefault && <option value={roleDefaultName}>{roleDefaultName} (not one it may use)</option>}
    {agentDefaultShown && <option value={AGENT_DEFAULT}>{agentDefaultName}</option>}
    {allNames.map((entry) => <option key={entry} value={entry}>{optionText(roleOf(entry)!)}</option>)}</Select>;
  /** With nothing approved yet it runs the shared, the agent's or a specific model: said, and offered beside the agent's default model where negotiated. */
  const fallbackTextOf = (direct: string | undefined) => direct !== undefined ? `${catalog.labels.get(direct) ?? direct} · specific model`
    : shared.model === undefined ? `${label}’s model` : sharedChoice !== undefined ? `Shared · ${shared.model}` : `Shared · ${catalog.labels.get(shared.model) ?? shared.model}`;
  const fallbackText = fallbackTextOf(form === "direct" ? ownModel : undefined);
  /** What choosing the fallback again goes back to once the agent's default model is chosen: as saved, else the shared or agent's model. */
  const fallbackBack = fallbackCells(saved === undefined ? undefined : savedCells);
  /** Every approved model with an approved default that is gone (say after Revert), and nothing approved now: asked for, never shown as the fallback. */
  const emptyDefaultMissing = roleAll && !roleAgentDefault && allNames.length === 0;
  const allScope = !showAll ? undefined
    : allNames.length === 0 ? roleAgentDefault ? `No approved models yet, so it runs ${agentDefaultName}; models you approve later join it. To limit it, approve a model first.`
      : roleAll ? "No approved models yet, so its default can’t run. Choose what it runs below, or approve a model."
      : `No approved models yet, so it runs ${form === "direct" ? "the specific model below" : shared.model === undefined ? `${label}’s model` : "the shared model"}.`
    : `${label} picks any approved model per call: ${nameList(allNames)}, and any approved later.${(pool.native || roleAgentDefault) && pool.agy ? ` Moving between a native and an Antigravity model starts a fresh session with only ${label}’s handoff.` : ""}`;
  // The default a fixed list can't keep (a specific model, the agent's own or its default model), said where it is asked for.
  const carried = role && !roleAll && roleDefaultName === undefined && roleNeedsDefault ? setAside.current.all : undefined;
  const carriedText = carried === undefined ? undefined : carried.defaultModel === AGENT_DEFAULT ? `${agentDefaultName} isn’t an approved model, so a fixed list can’t keep it as the default. `
    : typeof carried.model === "string" && carried.model.includes(":") ? `${catalog.labels.get(carried.model) ?? carried.model} isn’t an approved model, so a fixed list can’t keep it as the default. `
    : carried.model === null && (shared.model === undefined || !allNames.includes(shared.model)) ? `${shared.model === undefined ? `${label}’s own model` : `The shared model ${shared.model}`} isn’t an approved model, so a fixed list can’t keep it as the default. ` : undefined;
  return <Dialog.Root open onOpenChange={(open) => { if (!open) dismiss(); }}>
    <Dialog.Portal>
      <Dialog.Backdrop className="cap-review-backdrop" />
      <Dialog.Popup className={`settings-surface cap-editor sa-sheet${mobile ? " is-page" : ""}`} initialFocus={title} aria-describedby={`${id}-desc`}>
        <header className="sa-sheet-head">
          {mobile && <button type="button" className="project-back sa-sheet-back" aria-label="Back to profiles" onClick={() => dismiss()}><Icon name="chevron-left" size={18} /></button>}
          <div><Dialog.Title ref={title} tabIndex={-1}>{name || "New profile"}</Dialog.Title>
            <Dialog.Description id={`${id}-desc`}>{profile.isNew ? "New saved profile" : "Saved profile"} · edits join your unsaved changes</Dialog.Description></div>
          {!mobile && <button type="button" className="icon-button" aria-label="Close profile" onClick={() => dismiss()}><Icon name="close" size={16} /></button>}
        </header>
        <div className="cap-v2 sa-sheet-body">
          {issues.map((issue, i) => <p key={i} className="settings-notice cap-error" role="alert">{expandedIssueContent(issue)}</p>)}
          <section className="sa-sheet-group" aria-labelledby={`${id}-who`}><h3 id={`${id}-who`}>Who it is</h3>
            <div className="sa-sheet-field"><label htmlFor={`${id}-name`}>Name</label>
              {fixedName ? <div><code>{name}</code><p className="settings-row-note">Fixed after the first save. {label} starts it by this name.</p></div>
                : <div><Text id={`${id}-name`} maxLength={40} disabled={locked} value={name} placeholder="reviewer" aria-invalid={nameProblem !== undefined} aria-describedby={`${id}-name-note`}
                  onChange={(event) => set("name", event.currentTarget.value.trim() || null)} />
                  <p id={`${id}-name-note`} className={`settings-row-note${nameProblem ? " cap-error" : ""}`}>{nameProblem ?? "Lowercase letters, digits and hyphens. It can’t be changed after the first save."}</p></div>}</div>
            <div className="sa-sheet-field"><label htmlFor={`${id}-description`}>When to use</label>
              <div><textarea className="settings-textarea" id={`${id}-description`} rows={2} maxLength={512} disabled={locked} value={typeof cells.description === "string" ? cells.description : ""} placeholder="Reviews a finished draft for mistakes."
                onChange={(event) => { if (bytes(event.currentTarget.value) <= 512) set("description", event.currentTarget.value || null); }} />
                <p className="settings-row-note">{label} reads this to decide when to start this subagent.</p></div></div>
          </section>
          <section className="sa-sheet-group" aria-labelledby={`${id}-instructions`}><h3 id={`${id}-instructions`}>Instructions</h3>
            <div className="sa-segmented" role="radiogroup" aria-label="Instructions source">
              {([["prompt", "Write here"], ["promptPath", "Use a file"]] as const).map(([mode, text]) => <label key={mode} className={promptMode === mode ? "is-selected" : undefined}>
                <input type="radio" name={`${id}-prompt-mode`} checked={promptMode === mode} disabled={locked || (mode === "promptPath" && promptFileUnavailable)} onChange={() => setPromptMode(mode)} />{text}</label>)}
            </div>
            {promptMode === "prompt" ? <div className="sa-sheet-field is-wide"><label htmlFor={`${id}-prompt`} className="sr-only">Instructions</label>
              <div><textarea className="settings-textarea" id={`${id}-prompt`} rows={6} disabled={locked} maxLength={SETTINGS_V2_PROMPT_BYTES} value={inline}
                placeholder={profile.instructions.kind === "inline-saved" ? "Saved instructions are hidden. Enter text to replace them." : "What should this subagent do, and how should it report back?"}
                onChange={(event) => { if (bytes(event.currentTarget.value) <= SETTINGS_V2_PROMPT_BYTES) set("prompt", event.currentTarget.value || null); }} />
                <p className="settings-row-note">{inline ? `${bytes(inline).toLocaleString()} of ${SETTINGS_V2_PROMPT_BYTES.toLocaleString()} bytes.` : profile.instructions.kind === "inline-saved" ? `${profile.instructions.bytes.toLocaleString()} bytes saved. The console never shows saved instructions; Review shows only their size.` : "Review shows the size, not the text."} Keep long instructions in a Markdown file in the agent folder.</p></div></div>
              : <div className="sa-sheet-field"><label htmlFor={`${id}-path`}>File</label><div><Text id={`${id}-path`} disabled={locked || promptFileUnavailable} maxLength={512} placeholder="prompts/reviewer.md" value={typeof cells.promptPath === "string" ? cells.promptPath : ""}
                onChange={(event) => set("promptPath", event.currentTarget.value || null)} />
                <p className="settings-row-note">{promptFileUnavailable ? "Prompt files aren’t available on Windows." : "A file in the agent folder. Create and edit it there; the console never reads its contents."}</p></div></div>}
          </section>
          <section className="sa-sheet-group" aria-labelledby={`${id}-model`}><h3 id={`${id}-model`}>Model</h3>
            {choicesUnreadable !== undefined ? <>
              <p className="settings-notice" role="note">{choicesUnreadable}</p>
              <div className="sa-sheet-field"><span>Models</span><div>
                <p className="settings-row-note">{role && cells.modelChoices === ALL_CHOICES ? <>All approved models, now and later{roleDefaultText !== undefined ? `, default ${roleDefaultText}` : ""}. Kept as saved. Where its turns run isn’t known here, so both permission sets below apply as saved.</>
                  : role ? <>Only {roleList.join(", ") || "none"}{roleDefaultName !== undefined ? `, default ${roleDefaultName}` : ""}. Kept as saved. Where its turns run isn’t known here, so both permission sets below apply as saved.</>
                  : legacy ? <>{typeof cells.antigravityModel === "string" ? <>Pinned to <code>{cells.antigravityModel}</code>.</>
                    : Array.isArray(cells.antigravityChoices) ? <>Only {(cells.antigravityChoices as readonly string[]).join(", ")}{typeof cells.antigravityDefault === "string" ? `, default ${cells.antigravityDefault}` : ""}.</>
                    : <>Every approved model{typeof cells.antigravityDefault === "string" ? `, default ${cells.antigravityDefault}` : ""}.</>} Kept as saved.</>
                  : <>{ownModel === undefined ? shared.model === undefined ? `${label}’s model` : `Shared · ${shared.model}` : ownModel}. Kept as saved.</>}</p>
                {role && !roleAll && <p className={`settings-row-note${roleShared ? " sa-saved-consent" : ""}`}>{roleShared ? <><strong>Google handles its Antigravity turns</strong> (saved): instructions, each task, any handoff {label} writes and eligible files in its working folder, under your Google account.</>
                  : "Not shared with Google: no Antigravity model can run for it."} Kept as saved.</p>}</div></div>
              {effortField}
            </> : <>
              <div className="sa-sheet-field"><span id={`${id}-models`}>Models</span><div>
                {allOffered && <button type="button" role="switch" aria-checked={showAll} className="sa-all-switch" disabled={modelLocked || !canTurnOn} aria-describedby={`${id}-models-note`}
                  title={!canTurnOn ? "Add an approved model first." : undefined} onClick={() => switchAll(!showAll)}>
                  <span>Allow all approved models</span>
                  <span aria-hidden="true" className="settings-switch" data-checked={showAll || undefined}><span className="settings-switch-thumb" /></span></button>}
                {showAll ? <>
                  <p id={`${id}-models-note`} className="settings-row-note sa-all-scope">{allScope}</p>
                  {cantLimit && allNames.length === 0 && <p className="settings-notice" role="status">No approved models to limit it to yet, so it still allows all approved models{roleAgentDefault ? ` with ${agentDefaultName}` : ""}. Add an approved model, then turn this off to tick the ones it may use.</p>}
                  {pool.agy && <p className="settings-row-note sa-agy-disclosure"><Icon name="agent" size={12} /> Antigravity models run under your Google account. Google receives each task, any handoff and eligible files in the working folder, even with telemetry off.</p>}
                  {allNames.length === 0 && <div className="sa-pick-empty"><p className="settings-row-note">Add the models subagents may use in Approved models, each with a short alias.</p>
                    <button type="button" className="settings-button" disabled={locked} onClick={() => dismiss(undefined, "models")}><Icon name="new" size={14} />Add an approved model</button></div>}
                </> : <>
                <div className="sa-pick is-role" role="group" aria-labelledby={`${id}-models`} aria-describedby={`${id}-models-note`} aria-invalid={roleUnknown.length > 0 || (form === "choice" && plain?.source !== "native") || undefined}>{allOffered ? specialRows.filter((row) => !ALL_FORM_ROWS.includes(String((row as ReactElement).key)) || currentRows.includes(String((row as ReactElement).key))) : specialRows}{choiceRows}</div>
                {roleUnknown.length > 0 && <p className="settings-notice cap-error" role="alert">{roleUnknown.join(", ")} {roleUnknown.length === 1 ? "isn’t an approved model" : "aren’t approved models"}; Review refuses the role until {roleUnknown.length === 1 ? "it’s" : "they’re"} added or unticked.</p>}
                {roleChoices.length === 0 && <div className="sa-pick-empty"><p className="settings-row-note">No approved models yet. Add the models subagents may use in Approved models, each with a short alias; profiles tick them here.</p>
                  <button type="button" className="settings-button" disabled={locked} onClick={() => dismiss(undefined, "models")}><Icon name="new" size={14} />Add an approved model</button></div>}
                <p id={`${id}-models-note`} className="settings-row-note">{!multi ? `This version of ${label} saves one default model; ${label} may still pick another approved native model per call.`
                  : allOffered && allMode === "on" ? `Tick the models it may use. Until one is ticked, it keeps allowing all approved models.`
                  : allOffered && existingNative ? `Saved in an earlier form: a default only. ${label} may pick another native model per call, never an Antigravity one, approved now or later. Tick the models it may use, or allow all approved models.`
                  : allOffered && role ? `Only the ticked models; models approved later aren’t added. ${label} picks one of these per call. Moving between a native and an Antigravity model starts a fresh session with only ${label}’s handoff; otherwise the conversation continues.`
                  : allOffered && !role && !legacy ? "Tick the models it may use."
                  : overridable ? `This is a default only: ${label} may pick another approved native model per call. Tick the models it may use to allow only those.`
                  : role ? `${label} picks one of these per call. Moving between a native and an Antigravity model starts a fresh session with only ${label}’s handoff; otherwise the conversation continues.`
                  : legacy ? `An earlier Antigravity-only profile${allOffered ? ": it never runs a native model, approved now or later" : ""}. It keeps that format while only Antigravity models are ticked.`
                  : null}</p>
                {agyOffered && <p className="settings-row-note sa-agy-disclosure"><Icon name="agent" size={12} /> Antigravity models run under your Google account. Google receives each task, any handoff and eligible files in the working folder, even with telemetry off.</p>}
                </>}
                {consentMissing && <div className="settings-notice cap-error" role="alert"><span>{savedForm === "legacy" && legacy === false
                  ? `With a native model, ${label} can hand work between native and Antigravity turns, sending handoffs to Google. Allow that, or untick its Antigravity models; Review refuses it until then.`
                  : "Google isn’t allowed to handle this role’s Antigravity turns yet, so Review refuses it. Allow it, or untick its Antigravity models."}</span>
                  <button type="button" className="settings-button" disabled={modelLocked} onClick={() => set("shareWithAntigravity", true)}>Allow Google to handle them</button></div>}
              </div></div>
              {showAll && allNames.length === 0 && agentDefaultShown ? <div className="sa-sheet-field"><label htmlFor={`${id}-default`}>Default model</label><div>
                <Select id={`${id}-default`} disabled={modelLocked} value={roleAgentDefault ? AGENT_DEFAULT : roleAll ? "" : "@fallback"} aria-invalid={emptyDefaultMissing || undefined} aria-describedby={`${id}-default-note`}
                  onChange={(event) => { const next = event.currentTarget.value; if (next !== "") shift(next === AGENT_DEFAULT ? agentDefaultCells() : fallbackBack); }}>
                  {emptyDefaultMissing && <option value="">{roleDefaultName === undefined ? "Choose a default model" : `${roleDefaultName} (not one it may use)`}</option>}
                  <option value="@fallback">{roleAll ? fallbackTextOf(typeof fallbackBack.model === "string" ? fallbackBack.model : undefined) : fallbackText}</option>
                  <option value={AGENT_DEFAULT}>{agentDefaultName}</option></Select>
                <p id={`${id}-default-note`} className={`settings-row-note${emptyDefaultMissing ? " cap-error" : ""}`}>{roleAgentDefault ? `A start that names no model runs the model configured for ${label}, not the conversation’s or the shared one.`
                  : emptyDefaultMissing ? `${roleDefaultName === undefined ? "" : `${roleDefaultName} isn’t an approved model now. `}Choose what it runs when ${label} names no model.`
                  : "Kept until you choose. Nothing else to choose until a model is approved."}</p></div></div>
              : showAll && allNames.length === 0 ? <div className="sa-sheet-field"><span>Default model</span><div><p id={`${id}-default`} className="sa-static">{fallbackText}</p>
                <p className="settings-row-note">Nothing to choose until a model is approved.</p></div></div>
              : showAll ? <div className="sa-sheet-field"><label htmlFor={`${id}-default`}>Default model</label><div>{allDefaultSelect}
                <p id={`${id}-default-note`} className={`settings-row-note${allDefaultProblem ? " cap-error" : ""}`}>{allDefaultProblem ? `${roleDefaultName === undefined ? "" : `${roleDefaultName} isn’t one it may use now. `}Choose the model it runs when ${label} names none. With every model allowed, it’s never taken from the list order.`
                  : roleAgentDefault ? `A start that names no model runs the model configured for ${label}, not the conversation’s or the shared one.`
                  : `Used when ${label} names no model.`} Usage is priced from the model each turn selects when its rates are known, otherwise shown as unknown.</p></div></div>
              : defaultSelect !== undefined && <div className="sa-sheet-field">{sole !== undefined ? <span>Default model</span> : <label htmlFor={`${id}-default`}>Default model</label>}<div>{defaultSelect}
                <p id={`${id}-default-note`} className={`settings-row-note${needsChoice ? " cap-error" : ""}`}>{needsChoice ? `${carriedText ?? ""}It can use ${listedNames.length} models, so choose the one it runs when ${label} names none.`
                  : `Used when ${label} names no model.`} Usage is priced from the model each turn selects when its rates are known, otherwise shown as unknown.</p></div></div>}
              {effortField}
            </>}
          </section>
          {runsAgy && <section className="sa-sheet-group" aria-labelledby={`${id}-agy-tools`}><h3 id={`${id}-agy-tools`}>{role ? "Antigravity turns" : "Tools and permissions"}</h3>
            {role && <p className="settings-row-note">Only for turns on an Antigravity model; the native tools, MCP servers and model turns below don’t apply there.</p>}
            {modeField}
            {agyConflicts.length > 0 && <p className="settings-notice cap-error" role="alert">Antigravity uses its own tools, so it can’t honor the blocks on {agyConflicts.map((entry) => entry.name).join(", ")} ({agyConflicts.some((entry) => entry.source === "agent") ? `blocked for ${label}` : "shared blocks"}). Remove them or keep a built-in model.</p>}
            <p className="settings-row-note">{role ? "" : "Instructions, tasks and eligible files in its working folder go to Google’s Antigravity under your Google account and its terms. "}{label} never edits your Antigravity settings: any deny rules in <code>subagents.antigravity.deny</code> in the agent file must already be saved there exactly too, or the run is refused before anything is sent.</p>
            <details className="sa-note-more"><summary>What else applies on these turns</summary>
              <p className="settings-row-note">Antigravity decides with its own tools, your saved settings in <code>~/.gemini/antigravity-cli</code>, its terminal sandbox, and the MCP servers, rules and plugins it trusts in the working folder; {label}’s tool lists and MCP servers don’t apply. A block for {label} or a shared block on a tool Antigravity runs itself stops these turns, except that Read only honors blocks on writes, commands and web access through its saved deny rules.</p>
              <p className="settings-row-note">{label} fixes the mode, a working folder inside the folders allowed in the agent file, a minimal environment, this agent’s sandbox when it is on, and the time per run. Antigravity starts with its telemetry turned off and runs through the official agy over ACP. It can’t ask {label} questions or be steered mid-run.</p>
            </details>
          </section>}
          {runsNative && <>
          <section className="sa-sheet-group" aria-labelledby={`${id}-tools`}><h3 id={`${id}-tools`}>{splitPanels ? "Native turns: tools" : "Tools"}</h3>
            {splitPanels && <p className="settings-row-note">Only for turns on a native model, with {label}’s own sandbox and blocks.</p>}
            <div className="sa-segmented" role="radiogroup" aria-label="Tools source">
              {([["shared", shared.allowedTools ? `Shared (${shared.allowedTools.length})` : "Read-only set"], ["own", "Own list"]] as const).map(([mode, text]) => <label key={mode} className={toolsMode === mode ? "is-selected" : undefined}>
                <input type="radio" name={`${id}-tools-mode`} checked={toolsMode === mode} disabled={locked} onChange={() => { set("allowedTools", mode === "shared" ? null : profile.tools.entries.filter((entry) => !entry.reason?.startsWith("persistent") && entry.reason !== "never").map(({ name }) => name)); }} />{text}</label>)}
            </div>
            {toolsMode === "own" && <Tokens value={ownTools ?? []} options={helperTools} ineffective={neverForProfiles} noun="tool" disabled={locked} set={(list) => set("allowedTools", list)} />}
            <div className="sa-effective" aria-label={toolsMode === "own" ? "Blocked or added for this subagent" : "Tools this subagent can use"}>{(toolsMode === "own" ? profile.tools.entries.filter((entry) => !entry.usable || entry.reason === "persistent") : profile.tools.entries).map((entry) => {
              const why = entry.reason === "never" ? "never for subagents" : entry.reason === "agent" ? `blocked for ${label}` : entry.reason === "persistent" ? "persistent subagents only" : entry.reason === "persistent-unavailable" ? "persistent subagents can’t run now"
                : entry.reason ? `blocked · ${entry.reason}` : profile.tools.source === "read-only" ? "read-only set" : profile.tools.source;
              return <span key={entry.name} className={`sa-chip${entry.usable ? "" : " is-blocked"}`}>{entry.usable ? entry.name : <s>{entry.name}</s>}<small>{why}</small></span>;
            })}</div>
            {profile.tools.source === "read-only" && <p className="settings-row-note">Without a shared or own list, a profile (or one with an empty list) gets the read-only set: {READ_ONLY_TOOLS.join(", ")}.</p>}
            <div className="sa-sheet-field"><label>Also block</label><div><Tokens value={blockedOwn} options={knownTools} noun="tool" disabled={locked} set={(list) => set("disallowedTools", list.length ? list : null)} />
              <p className="settings-row-note">{shared.disallowedTools?.length ? `Shared blocks always apply too: ${shared.disallowedTools.join(", ")}.` : "Shared blocks and tools blocked for the agent always apply too."}</p></div></div>
          </section>
          <section className="sa-sheet-group" aria-labelledby={`${id}-servers`}><h3 id={`${id}-servers`}>{splitPanels ? "Native turns: MCP servers" : "MCP servers"}</h3>
            <div className="sa-segmented" role="radiogroup" aria-label="MCP servers source">
              {([["shared", shared.mcpServers ? `Shared (${shared.mcpServers.length})` : "None"], ["own", "Own list"]] as const).map(([mode, text]) => <label key={mode} className={serversMode === mode ? "is-selected" : undefined}>
                <input type="radio" name={`${id}-servers-mode`} checked={serversMode === mode} disabled={locked} onChange={() => { set("mcpServers", mode === "shared" ? null : [...profile.servers.value]); }} />{text}</label>)}
            </div>
            {serversMode === "own" && <Tokens value={ownServers ?? []} options={servers} noun="server" disabled={locked} set={(list) => set("mcpServers", list)} />}
          </section>
          </>}
          <section className="sa-sheet-group" aria-labelledby={`${id}-limits`}><h3 id={`${id}-limits`}>Limits</h3>
            <div className="sa-sheet-field"><label htmlFor={`${id}-timeout`}>Time per run</label><div><Duration id={`${id}-timeout`} label="Time per run" value={cells.timeoutMs} defaultMs={inherited.timeoutMs} disabled={locked} set={(ms) => set("timeoutMs", ms ?? null)} />
              <p className="settings-row-note">{typeof cells.timeoutMs === "number" ? `Own: ${humanDuration(cells.timeoutMs)}.` : `Uses ${label}’s time per run: ${humanDuration(inherited.timeoutMs)}.`} At most 4 hours.</p></div></div>
            {runsNative && <div className="sa-sheet-field"><label htmlFor={`${id}-turns`}>Model turns</label><div><Text id={`${id}-turns`} type="number" min={1} max={400} step={1} disabled={locked} placeholder={String(inherited.maxTurns)} aria-describedby={`${id}-turns-note`} value={typeof cells.maxTurns === "number" ? cells.maxTurns : ""}
              onChange={(event) => { const raw = event.currentTarget.valueAsNumber; if (event.currentTarget.value === "") set("maxTurns", null); else if (Number.isSafeInteger(raw) && raw >= 1 && raw <= 400) set("maxTurns", raw); }} />
              <p id={`${id}-turns-note`} className="settings-row-note">{typeof cells.maxTurns === "number" ? "Own limit." : `Uses ${label}’s limit: ${inherited.maxTurns}.`}</p></div></div>}
          </section>
          <p className="settings-row-note">Persistent subagents keep the profile they started with until they are closed.</p>
        </div>
        <footer className="sa-sheet-foot">
          <button type="button" className="settings-button is-danger" disabled={locked} onClick={remove}>Remove profile</button>
          {!profile.isNew && profile.dirty && <button type="button" className="settings-button is-ghost" disabled={locked} onClick={revert}>Revert</button>}
          <button type="button" className="settings-button is-primary" onClick={() => dismiss()}>Done</button>
        </footer>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

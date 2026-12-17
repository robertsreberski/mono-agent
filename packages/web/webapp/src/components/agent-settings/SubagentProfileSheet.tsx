import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_PROMPT_BYTES, type SettingsV2Issue, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { antigravityModelVariant } from "../../../../../contracts/src/antigravity.js";
import { Icon } from "../Icon";
import { RoutePicker, type SettingsCatalog } from "./AgentSettingsField";
import { Duration, Select, Text, Tokens, expandedIssueContent } from "./ExpandedSettings";
import { ANTIGRAVITY_CAPABLE_TOOLS, ANTIGRAVITY_EFFORTS, ANTIGRAVITY_MODES, ANTIGRAVITY_ROUTE, CHOICES_ROUTE, PROFILE_NAME, READ_ONLY_TOOLS, changeCell, humanDuration, neverForProfiles, type ProfileAside, type ProfileView, type RoleChoice, type SharedDefaults, type carryAsides } from "./subagents-model";

const bytes = (value: string) => new TextEncoder().encode(value).length;
const efforts = SETTINGS_V2_FIELDS["subagents.definitions.defaults.effort"][2];
const SHEET_STATE = "monoAgentSubagentSheet";
const AGY_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * One profile, edited in place in the shared draft. A dialog on desktop and a
 * full-screen page on a phone, where browser Back closes it first.
 */
export function SubagentProfileSheet({ profile, index, rows, stored, shared, label, choices, catalog, locked, mobile, promptFileUnavailable, knownTools, servers, names, issues, inherited, antigravityOffered, cliChoices = [], roleChoices = [], choicesUnreadable, aside, persist, onClose }: {
  readonly profile: ProfileView; readonly index: number; readonly rows: readonly SettingsV2RowEdit[]; readonly stored: readonly SettingsV2Row[];
  readonly shared: SharedDefaults; readonly label: string; readonly choices: readonly string[]; readonly catalog: SettingsCatalog;
  readonly locked: boolean; readonly mobile: boolean; readonly promptFileUnavailable: boolean; readonly knownTools: readonly string[]; readonly servers: readonly string[];
  readonly names: readonly string[]; readonly issues: readonly SettingsV2Issue[];
  /** The run limits this profile inherits, draft-aware. */
  readonly inherited: { readonly timeoutMs: number; readonly maxTurns: number };
  /** The agent offers Antigravity CLI profiles to this console. */
  readonly antigravityOffered: boolean;
  /** Approved Antigravity CLI models from Model choices (draft-aware): name, exact ID, label and listed efforts. */
  readonly cliChoices?: readonly { readonly name: string; readonly id: string; readonly label?: string; readonly efforts?: Readonly<Record<string, string>> }[];
  /** Every saved, named model choice, native or Antigravity CLI, in the list's order: what a role may list. */
  readonly roleChoices?: readonly RoleChoice[];
  /** Why saved model choices can't be read here; its model, pin and Antigravity models then stay as saved. */
  readonly choicesUnreadable?: string;
  /** What this profile's earlier source changes in this draft set aside; it belongs to the draft, not to this sheet. */
  readonly aside: ProfileAside;
  readonly persist: (rows: readonly SettingsV2RowEdit[], change?: Parameters<typeof carryAsides>[3]) => void; readonly onClose: (announcement?: string) => void;
}) {
  // Without the saved choices, a model edit could drop a pin or widen to "every model" unseen: those stay as saved.
  const modelLocked = locked || choicesUnreadable !== undefined;
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const row = rows[index]!;
  const saved = stored.find(({ handle }) => handle === row.handle);
  const cells = profile.cells;
  // Every edit carries what is set aside, so it survives closing this sheet for as long as the draft does.
  const setAside = useRef<ProfileAside>(aside);
  const save = (next: readonly SettingsV2RowEdit[]) => persist(next, { edited: index, aside: { ...setAside.current } });
  const set = (key: string, value: SettingsV2Scalar | null) => save(rows.map((item, i) => i === index ? changeCell(item, stored, key, value) : item));
  const [promptMode, setPromptMode] = useState<"prompt" | "promptPath">(typeof cells.promptPath === "string" ? "promptPath" : "prompt");
  const ownModel = typeof cells.model === "string" ? cells.model : undefined;
  const modelModeOf = (model: unknown) => typeof model !== "string" ? "shared" as const : model === ANTIGRAVITY_ROUTE ? "antigravity" as const
    : model === CHOICES_ROUTE ? "choices" as const : model.includes(":") ? "model" as const : "choice" as const;
  const [modelMode, setModelMode] = useState<"shared" | "choice" | "model" | "antigravity" | "choices">(modelModeOf(ownModel));
  const antigravity = modelMode === "antigravity";
  /** A role choosing among its own listed model choices; each choice decides whether a turn runs natively or in Antigravity CLI. */
  const role = modelMode === "choices";
  /** Several cells of this profile in one draft edit. */
  const setCells = (values: Readonly<Record<string, SettingsV2Scalar | null>>) => save(rows.map((item, i) => i === index
    ? Object.entries(values).reduce((next, [key, value]) => changeCell(next, stored, key, value), item) : item));
  // Switching between the built-in runtime and Antigravity CLI sets aside what the other can't use and
  // brings it back on the way back, so a round trip before saving loses nothing.
  const BUILTIN_ONLY = ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"] as const;
  const AGY_ONLY = ["antigravityModel", "antigravityMode", "antigravityChoices", "antigravityDefault"] as const;
  const ROLE_ONLY = ["modelChoices", "defaultModel", "shareWithAntigravity"] as const;
  const current = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, (cells[key] ?? null) as SettingsV2Scalar | null]));
  const cleared = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, null]));
  const enterAntigravity = () => {
    const kept = setAside.current.antigravity;
    // From a role, its current mode carries over; nothing kept means its own Antigravity CLI models, never every approved one.
    const { antigravityMode: _mode, ...keptModels } = kept ?? {};
    const agyNames = roleList.filter((name) => roleOf(name)?.source === "agy");
    const restored = !role ? kept ?? {} : kept !== undefined ? keptModels : agyNames.length === 0 ? {} : { antigravityChoices: agyNames,
      ...(agyNames.length > 1 && roleDefault?.source === "agy" ? { antigravityDefault: roleDefault.name } : {}) };
    setAgyPin(typeof restored.antigravityModel === "string");
    // Its mode now carries into any role it becomes; an older role's mode is no longer the one to restore.
    setAside.current.roleMode = undefined;
    const effortKept = typeof cells.effort !== "string" || (ANTIGRAVITY_EFFORTS as readonly string[]).includes(cells.effort);
    if (BUILTIN_ONLY.some((key) => cells[key] !== undefined) || setAside.current.builtin === undefined) setAside.current.builtin = current([...BUILTIN_ONLY, ...(effortKept ? [] : ["effort"])]);
    return { ...cleared([...BUILTIN_ONLY, ...(effortKept ? [] : ["effort"])]), ...restored, model: ANTIGRAVITY_ROUTE };
  };
  const leaveAntigravity = () => {
    setAside.current.antigravity = current(AGY_ONLY);
    return { ...cleared(AGY_ONLY), ...setAside.current.builtin };
  };
  const agyMode = typeof cells.antigravityMode === "string" ? cells.antigravityMode : "auto";
  // One pinned model ID (or Antigravity's default) unless approved model choices exist and the profile uses them.
  // Pin mode is the operator's choice: clearing the ID to retype it never turns it into "all approved".
  const [agyPin, setAgyPin] = useState(typeof cells.antigravityModel === "string");
  const pinned = agyPin || cliChoices.length === 0;
  /** Text being typed into the pin that isn't a valid ID yet; the draft keeps its last valid pin meanwhile. */
  const [pinDraft, setPinDraft] = useState<string>();
  /** The explicit subset, kept while "All approved" is chosen so choosing "Only some" again brings it back. */
  const ownChoices = Array.isArray(cells.antigravityChoices) ? cells.antigravityChoices as readonly string[] : undefined;
  const allowedChoices = ownChoices === undefined ? cliChoices : cliChoices.filter((choice) => ownChoices.includes(choice.name));
  const ownDefault = typeof cells.antigravityDefault === "string" ? cells.antigravityDefault : undefined;
  // The model this profile runs when none is named: its only model, else the one it names. Never list order.
  const resolvedDefault = ownDefault !== undefined ? allowedChoices.find((choice) => choice.name === ownDefault) : allowedChoices.length === 1 ? allowedChoices[0] : undefined;
  const needsDefault = !pinned && resolvedDefault === undefined && allowedChoices.length > 1;
  // A role lists saved model choices by name; names it lists that aren't saved choices stay as written and are flagged.
  const roleList = Array.isArray(cells.modelChoices) ? (cells.modelChoices as readonly unknown[]).filter((name): name is string => typeof name === "string") : [];
  const roleOf = (name: string | undefined) => roleChoices.find((choice) => choice.name === name);
  const sourcesOf = (list: readonly string[]) => ({ native: list.some((name) => roleOf(name)?.source === "native"), agy: list.some((name) => roleOf(name)?.source === "agy") });
  const { native: roleNative, agy: roleAgy } = sourcesOf(roleList);
  const roleDefaultName = typeof cells.defaultModel === "string" ? cells.defaultModel : undefined;
  // Its only model, else the one it names; never the list order.
  const roleDefault = roleDefaultName !== undefined ? roleList.includes(roleDefaultName) ? roleOf(roleDefaultName) : undefined : roleList.length === 1 ? roleOf(roleList[0]) : undefined;
  const roleNeedsDefault = role && roleList.length > 1 && roleDefault === undefined;
  const roleShared = cells.shareWithAntigravity === true;
  const roleUnknown = roleList.filter((name) => roleOf(name) === undefined);
  /** Saved model choices can't be read: where a role's turns run isn't known, so neither side is ruled out. */
  const roleSourcesUnknown = role && choicesUnreadable !== undefined;
  /** Turns that run in Antigravity CLI, and turns that run on a native model: each side has its own permissions. */
  const runsAgy = antigravity || (role && (roleAgy || roleSourcesUnknown));
  const runsNative = !antigravity && (!role || roleNative || roleSourcesUnknown);
  const splitPanels = role && (roleAgy || roleSourcesUnknown);
  /**
   * The role's cells for a new list of choices: its default stays only while listed (a sole default is kept explicitly
   * once it gains a second model), and settings the remaining sources can't use are set aside, never kept.
   * Sharing consent is never restored automatically.
   */
  const roleCells = (next: readonly string[], base: Readonly<Record<string, SettingsV2Scalar | null>> = {}): Record<string, SettingsV2Scalar | null> => {
    const now = sourcesOf(next);
    const out: Record<string, SettingsV2Scalar | null> = { ...base, modelChoices: next.length ? [...next] : null };
    const name = base.defaultModel !== undefined ? base.defaultModel : roleDefaultName;
    if (typeof name === "string" && !next.includes(name)) out.defaultModel = null;
    else if (name === undefined && roleDefault !== undefined && next.length > 1 && next.includes(roleDefault.name)) out.defaultModel = roleDefault.name;
    if (!now.agy && (cells.shareWithAntigravity !== undefined || cells.antigravityMode !== undefined)) {
      setAside.current.roleMode = (cells.antigravityMode ?? null) as SettingsV2Scalar | null; out.shareWithAntigravity = null; out.antigravityMode = null;
    }
    if (now.agy && cells.antigravityMode === undefined && base.antigravityMode === undefined && setAside.current.roleMode != null) out.antigravityMode = setAside.current.roleMode;
    if (!now.native && BUILTIN_ONLY.some((key) => cells[key] !== undefined)) { setAside.current.builtin = current(BUILTIN_ONLY); Object.assign(out, cleared(BUILTIN_ONLY)); }
    if (now.native && setAside.current.builtin && BUILTIN_ONLY.every((key) => cells[key] === undefined)) { Object.assign(out, setAside.current.builtin); setAside.current.builtin = undefined; }
    return out;
  };
  /** Into a role: from a native choice, that choice; from Antigravity CLI models, the ones it could use. No sharing is assumed. */
  const enterRole = () => {
    const kept = setAside.current.role;
    const from = kept?.modelChoices !== undefined && Array.isArray(kept.modelChoices) ? kept.modelChoices as readonly string[]
      : antigravity ? pinned ? [] : (ownChoices ?? cliChoices.map((choice) => choice.name))
      : modelMode === "choice" && ownModel !== undefined && roleOf(ownModel) !== undefined ? [ownModel] : [];
    const preferred = typeof kept?.defaultModel === "string" ? kept.defaultModel : antigravity ? ownDefault : undefined;
    if (antigravity) setAside.current.antigravity = current(AGY_ONLY);
    setModelMode("choices");
    setCells(roleCells(from, { model: CHOICES_ROUTE, antigravityModel: null, antigravityChoices: null, antigravityDefault: null,
      defaultModel: preferred !== undefined && from.includes(preferred) ? preferred : null }));
  };
  /** Out of a role: its list and default are kept aside, and its mode too unless it carries on into Antigravity CLI. Never its consent. */
  const leaveRole = (to: string): Record<string, SettingsV2Scalar | null> => {
    setAside.current.role = current(["modelChoices", "defaultModel"]);
    if (to === "antigravity") setAside.current.roleMode = undefined;
    else if (roleAgy) setAside.current.roleMode = (cells.antigravityMode ?? null) as SettingsV2Scalar | null;
    return { ...cleared(ROLE_ONLY), ...(to === "antigravity" ? {} : { antigravityMode: null }), ...(roleNative ? {} : setAside.current.builtin ?? {}) };
  };
  /** A change to the models it may use keeps the model it runs now as its explicit default once it can use several. */
  const keepingDefault = (next: readonly string[]): Readonly<Record<string, SettingsV2Scalar>> => ownDefault === undefined && resolvedDefault !== undefined && next.length > 1 && next.includes(resolvedDefault.name)
    ? { antigravityDefault: resolvedDefault.name } : {};
  // The profile owns its default effort, among what its default model supports: a model agy lists at several
  // efforts offers those, an ID naming its effort only that one, any other ID every effort agy takes.
  const pinId = typeof cells.antigravityModel === "string" ? cells.antigravityModel : undefined;
  const defaultId = pinned ? pinId : resolvedDefault?.id;
  const supported: readonly string[] = !pinned && resolvedDefault?.efforts !== undefined ? Object.keys(resolvedDefault.efforts)
    : defaultId !== undefined && antigravityModelVariant(defaultId) !== undefined ? [antigravityModelVariant(defaultId)!.effort] : ANTIGRAVITY_EFFORTS;
  const ownEffort = typeof cells.effort === "string" ? cells.effort : undefined;
  // Pinning a model listed at several efforts pins the exact ID of this profile's effort (else its lowest).
  const pinTarget = resolvedDefault === undefined ? undefined : resolvedDefault.efforts === undefined ? resolvedDefault.id
    : resolvedDefault.efforts[ownEffort ?? ""] ?? resolvedDefault.efforts[Object.keys(resolvedDefault.efforts)[0]!];
  // A role's effort follows its default model: an Antigravity CLI one offers what it supports, a native one every effort.
  const roleSupported: readonly string[] | undefined = !role || roleDefault?.source !== "agy" ? undefined : roleDefault.efforts !== undefined ? Object.keys(roleDefault.efforts)
    : antigravityModelVariant(roleDefault.id) !== undefined ? [antigravityModelVariant(roleDefault.id)!.effort] : ANTIGRAVITY_EFFORTS;
  const effortAgy = antigravity || roleSupported !== undefined;
  const effortOptions: readonly string[] = antigravity ? supported : roleSupported ?? efforts;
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
  const dismiss = (message?: string) => {
    if (pushed.current && window.history.state?.[SHEET_STATE] === true) {
      pushed.current = false;
      window.addEventListener("popstate", () => window.setTimeout(() => close.current(message)), { once: true });
      window.history.back();
      return;
    }
    onClose(message);
  };
  const remove = () => {
    persist(rows.filter((_, i) => i !== index), { removed: index });
    dismiss(`${name || "New profile"} removed.${saved ? " Restore is available until you save." : ""}`);
  };
  // Revert also returns every local choice to what is saved.
  const revert = () => {
    const savedCells = saved?.cells ?? {};
    setModelMode(modelModeOf(savedCells.model));
    setPromptMode(typeof savedCells.promptPath === "string" ? "promptPath" : "prompt");
    setAside.current = {};
    setAgyPin(typeof savedCells.antigravityModel === "string"); setPinDraft(undefined);
    save(rows.map((item, i) => i === index ? { ...item, cells: {} } : item));
  };
  const sharedModel = shared.model === undefined ? `${label}’s model` : shared.model.includes(":") ? catalog.labels.get(shared.model) ?? shared.model : `Choice · ${shared.model}`;
  const blockedOwn = Array.isArray(cells.disallowedTools) ? cells.disallowedTools as readonly string[] : [];
  const effortField = <>
            <div className="sa-sheet-field"><label htmlFor={`${id}-effort`}>Effort</label><div>
              <Select id={`${id}-effort`} disabled={modelLocked} value={ownEffort ?? ""} aria-invalid={effortUnsupported || undefined} aria-describedby={antigravity || role ? `${id}-effort-note` : undefined} onChange={(event) => set("effort", event.currentTarget.value || null)}>
                <option value="">{effortAgy ? effortOptions === ANTIGRAVITY_EFFORTS ? "Antigravity’s default" : `Lowest supported · ${effortOptions[0]}` : role ? "Model default" : shared.effort === undefined ? "Model default" : `Shared · ${shared.effort}`}</option>
                {effortOptions.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                {effortUnsupported && <option value={ownEffort}>{ownEffort} (not supported)</option>}</Select>
              {antigravity && <p id={`${id}-effort-note`} className={`settings-row-note${effortUnsupported ? " cap-error" : ""}`}>{effortUnsupported
                ? `${defaultId ?? "Its default model"} doesn’t support effort ${ownEffort}; choose one it supports.`
                : `This profile’s default effort${supported === ANTIGRAVITY_EFFORTS ? "" : `, from what ${resolvedDefault?.label ?? defaultId} supports`}. ${label} may pick another supported effort per call.`}</p>}
              {role && <p id={`${id}-effort-note`} className={`settings-row-note${effortUnsupported ? " cap-error" : ""}`}>{effortUnsupported
                ? `${roleDefault?.name ?? "Its default model"} doesn’t support effort ${ownEffort}; choose one it supports.`
                : roleSourcesUnknown ? "Kept as saved while model choices can’t be read." : roleDefault === undefined ? "Effort for its default model, once it has one." : `Effort for ${roleDefault.name}${roleSupported !== undefined && roleSupported !== ANTIGRAVITY_EFFORTS ? `, from what it supports` : ""}. ${label} may pick another supported effort per call.`}</p>}</div></div>
  </>;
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
            <div className="sa-sheet-field"><label htmlFor={`${id}-model-mode`}>Model</label><div>
              <Select id={`${id}-model-mode`} disabled={modelLocked} value={modelMode === "choice" ? `choice:${ownModel ?? ""}` : modelMode} onChange={(event) => {
                const next = event.currentTarget.value;
                if (next === "choices") { if (!role) enterRole(); return; }
                // A role leaves its list, default and sharing consent behind; going native it also leaves its Antigravity mode.
                const leaving = antigravity && next !== "antigravity" ? leaveAntigravity() : role ? leaveRole(next) : {};
                if (next === "shared") { setModelMode("shared"); setCells({ ...leaving, model: null }); }
                else if (next === "model") { setModelMode("model"); if (antigravity || role) setCells({ ...leaving, model: null }); }
                else if (next === "antigravity") { if (!antigravity) { setModelMode("antigravity"); setCells({ ...leaving, ...enterAntigravity() }); } }
                else { setModelMode("choice"); setCells({ ...leaving, model: next.slice(7) }); }
              }}><option value="shared">Shared · {sharedModel}</option>
                {choices.map((choice) => <option key={choice} value={`choice:${choice}`}>Choice · {choice}</option>)}
                {modelMode === "choice" && ownModel && !choices.includes(ownModel) && <option value={`choice:${ownModel}`}>Choice · {ownModel} (not listed)</option>}
                <option value="model">Specific model</option>
                {(antigravityOffered || antigravity) && <option value="antigravity">Antigravity CLI</option>}
                {(antigravityOffered || role) && (roleChoices.length > 0 || role) && <option value="choices">Several model choices</option>}</Select>
              {modelMode === "model" && <RoutePicker catalog={catalog} used={new Map()} label="Specific model" disabled={modelLocked} empty="Pick a model" route={ownModel?.includes(":") ? { model: ownModel } : undefined} onModel={(model) => set("model", model)} />}
              <p className="settings-row-note">{antigravity ? "Runs in the official Antigravity CLI (agy) installed on this agent’s computer, signed in with your Google account, instead of the built-in runtime."
                : role ? `${label} picks among the model choices below; each one runs natively or in Antigravity CLI. No other model, and no choice you add later, unless you list it here.` : modelMode === "choice" ? "A model choice can be changed in one place for every profile using it." : modelMode === "model" ? "A specific model is pinned here; it doesn’t add a model choice." : shared.model === undefined ? `Uses ${label}’s model.` : "Follows the shared profile setting."}</p></div></div>
            {!antigravity && !role && effortField}
            {choicesUnreadable !== undefined && <p className="settings-notice" role="note">{choicesUnreadable}</p>}
            {role && <>
              {choicesUnreadable !== undefined ? <>
                <div className="sa-sheet-field"><span>Model choices</span><div>
                  <p className="settings-row-note">Only {roleList.join(", ") || "none"}{roleDefaultName !== undefined ? `, default ${roleDefaultName}` : ""}. Kept as saved. Where its turns run isn’t known here, so both permission sets below apply as saved.</p></div></div>
                {effortField}
                <div className="sa-sheet-field"><span>Sharing</span><div>
                  <p className={`settings-row-note${roleShared ? " sa-saved-consent" : ""}`}>{roleShared ? <><strong>Shared with Google’s Antigravity CLI</strong> (saved consent). On an Antigravity CLI model, Google’s agent receives this role’s instructions, each task, any handoff {label} writes and the files in its working folder, under your Google account.</>
                    : "Not shared with Antigravity CLI. No Antigravity CLI model can run for it until you give consent."} Kept as saved.</p></div></div>
              </>
              : <>
                <div className="sa-sheet-field"><span id={`${id}-role-which`}>Models</span><div>
                  <div className="sa-pick is-role" role="group" aria-labelledby={`${id}-role-which`} aria-describedby={`${id}-role-pick-note`} aria-invalid={roleList.length === 0 || undefined}>{roleChoices.map((choice) => {
                    const checked = roleList.includes(choice.name);
                    // The last model stays until another is ticked: a role never runs "no model" or widens to the shared one.
                    const last = checked && roleList.length === 1;
                    const offered = choice.source === "native" || antigravityOffered;
                    return <label key={choice.name} className="sa-pick-row" title={last ? "A role needs at least one model." : !offered ? "This agent doesn’t offer Antigravity CLI here." : undefined}>
                      <input type="checkbox" className="settings-checkbox" disabled={modelLocked || last || (!checked && !offered)} checked={checked} onChange={(event) => {
                        const next = event.currentTarget.checked ? [...roleList, choice.name] : roleList.filter((name) => name !== choice.name);
                        if (next.length === 0) return;
                        setCells(roleCells(next));
                      }} />
                      <span className="sa-pick-text"><span>{choice.label ?? choice.name}{choice.label !== undefined && <span className="sa-pick-alias"> · {choice.name}</span>}</span>
                        {choice.source === "agy" ? <code>{choice.id}</code> : <code>{catalog.labels.get(choice.id) ?? choice.id}</code>}</span>
                      {choice.source === "agy" && <span className="sa-pick-source" title="Runs in Antigravity CLI"><Icon name="agent" size={12} />Antigravity CLI</span>}
                      {roleDefault?.name === choice.name && checked && <span className="settings-chip is-accent">Default</span>}
                    </label>;
                  })}</div>
                  {roleUnknown.length > 0 && <p className="settings-notice cap-error" role="alert">{roleUnknown.join(", ")} {roleUnknown.length === 1 ? "isn’t a" : "aren’t"} saved model choice{roleUnknown.length === 1 ? "" : "s"}; Review refuses the role until {roleUnknown.length === 1 ? "it’s" : "they’re"} added or unticked.</p>}
                  <p id={`${id}-role-pick-note`} className={`settings-row-note${roleList.length === 0 ? " cap-error" : ""}`}>{roleList.length === 0 ? "Tick at least one model. " : "At least one stays ticked. "}
                    {label} may pick among these per call. A model on the same source keeps the conversation, earlier messages and tool results included, even on another native provider; a source change, either way, starts fresh with only {label}’s handoff.</p></div></div>
                <div className="sa-sheet-field"><label htmlFor={`${id}-role-default`}>Default model</label><div>
                  <Select id={`${id}-role-default`} disabled={modelLocked || roleList.length === 0} value={roleDefaultName ?? ""} aria-invalid={roleNeedsDefault || (roleDefaultName !== undefined && roleDefault === undefined) || undefined}
                    aria-describedby={`${id}-role-default-note`} onChange={(event) => set("defaultModel", event.currentTarget.value || null)}>
                    {(roleDefaultName === undefined || roleList.length === 1) && <option value="">{roleList.length === 1 ? `Its only model · ${roleList[0]}` : roleList.length === 0 ? "Tick a model first" : "Choose a default model"}</option>}
                    {roleDefaultName !== undefined && roleDefault === undefined && <option value={roleDefaultName}>{roleDefaultName} (not one it may use)</option>}
                    {roleList.flatMap((name) => { const choice = roleOf(name); return choice === undefined ? [] : [<option key={name} value={name}>{name} · {choice.source === "agy" ? `Antigravity CLI · ${choice.id}` : catalog.labels.get(choice.id) ?? choice.id}</option>]; })}</Select>
                  <p id={`${id}-role-default-note`} className={`settings-row-note${roleNeedsDefault ? " cap-error" : ""}`}>{roleNeedsDefault ? `It can use ${roleList.length} models, so choose the one it runs when ${label} names none.`
                    : `Used when ${label} names no model.`} Usage is priced from the model each turn selects when its rates are known, otherwise shown as unknown.</p></div></div>
                {effortField}
                {roleAgy && <div className="sa-sheet-field"><span id={`${id}-role-share-label`}>Sharing</span><div>
                  <label className="sa-consent"><input type="checkbox" className="settings-checkbox" checked={roleShared} disabled={modelLocked} aria-invalid={!roleShared || undefined}
                    aria-describedby={`${id}-role-share-note`} onChange={(event) => set("shareWithAntigravity", event.currentTarget.checked ? true : null)} />
                    <span>Share this role’s work with Google’s Antigravity CLI</span></label>
                  <p id={`${id}-role-share-note`} className={`settings-row-note${roleShared ? "" : " cap-error"}`}>{roleShared ? "" : "Required while it may use an Antigravity CLI model. "}
                    On an Antigravity CLI model, Google’s agent receives this role’s instructions, each task, any handoff {label} writes and the files in its working folder, under your Google account and its terms. This is consent for the role, not a prompt on each turn.</p></div></div>}
              </>}
            </>}
            {antigravity && <>
              {choicesUnreadable !== undefined ? <div className="sa-sheet-field"><span>Antigravity models</span><div>
                <p className="settings-row-note">{typeof cells.antigravityModel === "string" ? <>Pinned to <code>{cells.antigravityModel}</code>.</>
                  : ownChoices !== undefined ? <>Only {ownChoices.join(", ")}{ownDefault !== undefined ? `, default ${ownDefault}` : ""}.</>
                  : <>Every approved model{ownDefault !== undefined ? `, default ${ownDefault}` : ""}.</>} Kept as saved.</p></div></div>
              : pinned ? <div className="sa-sheet-field"><label htmlFor={`${id}-agy-model`}>Antigravity model</label><div>
                <Text id={`${id}-agy-model`} maxLength={128} disabled={modelLocked} placeholder={cliChoices.length > 0 ? "exact model ID" : "Antigravity’s default"} aria-describedby={`${id}-agy-model-note`}
                  value={pinDraft ?? (typeof cells.antigravityModel === "string" ? cells.antigravityModel : "")} aria-invalid={pinDraft !== undefined}
                  onChange={(event) => {
                    const next = event.currentTarget.value.trim();
                    if (AGY_MODEL_ID.test(next)) { setPinDraft(undefined); set("antigravityModel", next); }
                    else if (next === "" && cliChoices.length === 0) { setPinDraft(undefined); set("antigravityModel", null); }
                    else setPinDraft(event.currentTarget.value);
                  }} />
                <p id={`${id}-agy-model-note`} className={`settings-row-note${pinDraft !== undefined ? " cap-error" : ""}`}>{pinDraft !== undefined
                  ? `Enter one exact model ID (letters, digits, “.”, “_” and “-”). Until then this profile keeps ${typeof cells.antigravityModel === "string" ? cells.antigravityModel : "its current model"}.`
                  : <>One exact Antigravity CLI model ID, pinned for every run. An unknown ID fails the run; it never falls back to another model.</>}</p>
                {cliChoices.length > 0 && <button type="button" className="settings-button is-ghost" disabled={modelLocked} onClick={() => { setAgyPin(false); setPinDraft(undefined); setCells({ antigravityModel: null }); }}>Use approved models instead</button>}
              </div></div>
              : <>
                <div className="sa-sheet-field"><span id={`${id}-agy-which`}>Models</span><div>
                  <div className="sa-segmented" role="radiogroup" aria-labelledby={`${id}-agy-which`}>
                    {([["all", `All approved (${cliChoices.length})`], ["some", "Only some"]] as const).map(([which, text]) => <label key={which} className={(ownChoices === undefined) === (which === "all") ? "is-selected" : undefined}>
                      <input type="radio" name={`${id}-agy-which`} checked={(ownChoices === undefined) === (which === "all")} disabled={modelLocked}
                        onChange={() => {
                          if (which === "all") { setAside.current.lastSubset = ownChoices; setCells({ antigravityChoices: null, ...keepingDefault(cliChoices.map((choice) => choice.name)) }); return; }
                          const kept = setAside.current.lastSubset?.filter((name) => cliChoices.some((choice) => choice.name === name));
                          const next = kept?.length ? [...kept] : allowedChoices.map((choice) => choice.name);
                          setCells({ antigravityChoices: next, ...keepingDefault(next) });
                        }} />{text}</label>)}
                  </div>
                  {ownChoices !== undefined && <div className="sa-pick" role="group" aria-label="Approved models this profile may use" aria-describedby={`${id}-agy-pick-note`}>{cliChoices.map((choice) => {
                    const checked = ownChoices.includes(choice.name);
                    // Never widen on deselection: the last model stays until "All approved" is chosen explicitly.
                    const last = checked && ownChoices.length === 1;
                    return <label key={choice.name} className="sa-pick-row" title={last ? "A profile needs at least one model." : undefined}>
                      <input type="checkbox" className="settings-checkbox" disabled={modelLocked || last} checked={checked} onChange={(event) => {
                        const next = event.currentTarget.checked ? cliChoices.map((entry) => entry.name).filter((name) => name === choice.name || ownChoices.includes(name)) : ownChoices.filter((name) => name !== choice.name);
                        if (next.length === 0) return;
                        setCells({ antigravityChoices: next, ...(ownDefault !== undefined && !next.includes(ownDefault) ? { antigravityDefault: null } : keepingDefault(next)) });
                      }} />
                      <span className="sa-pick-text"><span>{choice.label ?? choice.name}</span><code>{choice.id}</code></span>
                      {resolvedDefault?.name === choice.name && checked && <span className="settings-chip is-accent">Default</span>}
                    </label>;
                  })}</div>}
                  <p id={`${id}-agy-pick-note`} className="settings-row-note">{ownChoices !== undefined ? "At least one stays selected; choose All approved to allow every approved model, including ones approved later. " : "Includes models you approve later. "}{label} may pick among these per call, and change the model or effort of a persistent subagent between turns. Approve models in Model choices; a model Antigravity CLI lists is never used until you approve it there.</p></div></div>
                <div className="sa-sheet-field"><label htmlFor={`${id}-agy-default`}>Default model</label><div>
                  <Select id={`${id}-agy-default`} disabled={modelLocked} value={ownDefault ?? ""} aria-invalid={needsDefault || (ownDefault !== undefined && resolvedDefault === undefined) || undefined}
                    aria-describedby={`${id}-agy-default-note`} onChange={(event) => set("antigravityDefault", event.currentTarget.value || null)}>
                    {(ownDefault === undefined || allowedChoices.length === 1) && <option value="">{allowedChoices.length === 1 ? `Its only model · ${allowedChoices[0]!.name}` : "Choose a default model"}</option>}
                    {ownDefault !== undefined && resolvedDefault === undefined && <option value={ownDefault}>{ownDefault} (not one it may use)</option>}
                    {allowedChoices.map((choice) => <option key={choice.name} value={choice.name}>{choice.name} · {choice.id}</option>)}</Select>
                  <p id={`${id}-agy-default-note`} className={`settings-row-note${needsDefault ? " cap-error" : ""}`}>{needsDefault ? `It can use ${allowedChoices.length} models, so choose the one it runs when ${label} names none.`
                    : `Used when ${label} names no model.`} Usage is priced from the model each turn selects when its rates are known, otherwise shown as unknown.</p>
                  <button type="button" className="settings-button is-ghost" disabled={modelLocked || resolvedDefault === undefined} title={resolvedDefault === undefined ? "Choose a default model first." : undefined}
                    onClick={() => { if (!resolvedDefault) return; setAgyPin(true); setPinDraft(undefined); setCells({ antigravityChoices: null, antigravityDefault: null, antigravityModel: pinTarget! }); }}>
                    {pinTarget === undefined ? "Pin one model ID instead" : `Pin ${pinTarget} instead`}</button></div></div>
              </>}
              {/* The effort depends on the model above, so it follows it. */}
              {effortField}
              {modeField}
            </>}
          </section>
          {runsAgy && <section className="sa-sheet-group" aria-labelledby={`${id}-agy-tools`}><h3 id={`${id}-agy-tools`}>{role ? "Antigravity CLI turns" : "Tools and permissions"}</h3>
            {role && <p className="settings-row-note">Only for turns on an Antigravity CLI model; the native tools, MCP servers and model turns below don’t apply there.</p>}
            {role && modeField}
            {agyConflicts.length > 0 && <p className="settings-notice cap-error" role="alert">Antigravity uses its own tools, so it can’t honor the blocks on {agyConflicts.map((entry) => entry.name).join(", ")} ({agyConflicts.some((entry) => entry.source === "agent") ? `blocked for ${label}` : "shared blocks"}). Remove them or keep a built-in model.</p>}
            <p className="settings-row-note">{role ? "" : "Instructions, tasks and the files in its working folder go to Google’s agent under your Google account and its terms. "}{label} never edits your Antigravity settings: any deny rules in <code>subagents.antigravity.deny</code> in the agent file must already be saved there exactly too, or the run is refused before anything is sent.</p>
            <details className="sa-note-more"><summary>What else applies on these turns</summary>
              <p className="settings-row-note">Antigravity decides with its own tools, your saved settings in <code>~/.gemini/antigravity-cli</code>, its terminal sandbox, and the MCP servers, rules and plugins it trusts in the working folder; {label}’s tool lists and MCP servers don’t apply. A block for {label} or a shared block on a tool Antigravity runs itself stops these turns, except that Read only honors blocks on writes, commands and web access through its saved deny rules.</p>
              <p className="settings-row-note">{label} fixes the mode, a working folder inside the folders allowed in the agent file, a minimal environment, this agent’s sandbox when it is on, and the time per run. Antigravity CLI starts with its telemetry turned off. It can’t ask {label} questions or be steered mid-run.</p>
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

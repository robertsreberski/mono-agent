import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_PROMPT_BYTES, type SettingsV2Issue, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { antigravityModelVariant } from "../../../../../contracts/src/antigravity.js";
import { Icon } from "../Icon";
import { RoutePicker, type SettingsCatalog } from "./AgentSettingsField";
import { Duration, Select, Text, Tokens, expandedIssueContent } from "./ExpandedSettings";
import { ANTIGRAVITY_CAPABLE_TOOLS, ANTIGRAVITY_EFFORTS, ANTIGRAVITY_MODES, ANTIGRAVITY_ROUTE, PROFILE_NAME, READ_ONLY_TOOLS, changeCell, humanDuration, neverForProfiles, type ProfileView, type SharedDefaults } from "./subagents-model";

const bytes = (value: string) => new TextEncoder().encode(value).length;
const efforts = SETTINGS_V2_FIELDS["subagents.definitions.defaults.effort"][2];
const SHEET_STATE = "monoAgentSubagentSheet";
const AGY_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * One profile, edited in place in the shared draft. A dialog on desktop and a
 * full-screen page on a phone, where browser Back closes it first.
 */
export function SubagentProfileSheet({ profile, index, rows, stored, shared, label, choices, catalog, locked, mobile, promptFileUnavailable, knownTools, servers, names, issues, inherited, antigravityOffered, cliChoices = [], choicesUnreadable, persist, onClose }: {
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
  /** Why saved model choices can't be read here; its model, pin and Antigravity models then stay as saved. */
  readonly choicesUnreadable?: string;
  readonly persist: (rows: readonly SettingsV2RowEdit[]) => void; readonly onClose: (announcement?: string) => void;
}) {
  // Without the saved choices, a model edit could drop a pin or widen to "every model" unseen: those stay as saved.
  const modelLocked = locked || choicesUnreadable !== undefined;
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const row = rows[index]!;
  const saved = stored.find(({ handle }) => handle === row.handle);
  const cells = profile.cells;
  const set = (key: string, value: SettingsV2Scalar | null) => persist(rows.map((item, i) => i === index ? changeCell(item, stored, key, value) : item));
  const [promptMode, setPromptMode] = useState<"prompt" | "promptPath">(typeof cells.promptPath === "string" ? "promptPath" : "prompt");
  const ownModel = typeof cells.model === "string" ? cells.model : undefined;
  const modelModeOf = (model: unknown) => typeof model !== "string" ? "shared" as const : model === ANTIGRAVITY_ROUTE ? "antigravity" as const : model.includes(":") ? "model" as const : "choice" as const;
  const [modelMode, setModelMode] = useState<"shared" | "choice" | "model" | "antigravity">(modelModeOf(ownModel));
  const antigravity = modelMode === "antigravity";
  /** Several cells of this profile in one draft edit. */
  const setCells = (values: Readonly<Record<string, SettingsV2Scalar | null>>) => persist(rows.map((item, i) => i === index
    ? Object.entries(values).reduce((next, [key, value]) => changeCell(next, stored, key, value), item) : item));
  // Switching between the built-in runtime and Antigravity CLI sets aside what the other can't use and
  // brings it back on the way back, so a round trip before saving loses nothing.
  const BUILTIN_ONLY = ["allowedTools", "disallowedTools", "mcpServers", "maxTurns"] as const;
  const AGY_ONLY = ["antigravityModel", "antigravityMode", "antigravityChoices", "antigravityDefault"] as const;
  const setAside = useRef<{ builtin?: Record<string, SettingsV2Scalar | null>; antigravity?: Record<string, SettingsV2Scalar | null> }>({});
  const current = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, (cells[key] ?? null) as SettingsV2Scalar | null]));
  const cleared = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, null]));
  const enterAntigravity = () => {
    setAgyPin(typeof setAside.current.antigravity?.antigravityModel === "string");
    const effortKept = typeof cells.effort !== "string" || (ANTIGRAVITY_EFFORTS as readonly string[]).includes(cells.effort);
    setAside.current.builtin = current([...BUILTIN_ONLY, ...(effortKept ? [] : ["effort"])]);
    return { ...cleared([...BUILTIN_ONLY, ...(effortKept ? [] : ["effort"])]), ...setAside.current.antigravity, model: ANTIGRAVITY_ROUTE };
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
  const lastSubset = useRef<readonly string[] | undefined>(undefined);
  const ownChoices = Array.isArray(cells.antigravityChoices) ? cells.antigravityChoices as readonly string[] : undefined;
  const allowedChoices = ownChoices === undefined ? cliChoices : cliChoices.filter((choice) => ownChoices.includes(choice.name));
  const ownDefault = typeof cells.antigravityDefault === "string" ? cells.antigravityDefault : undefined;
  // The model this profile runs when none is named: its only model, else the one it names. Never list order.
  const resolvedDefault = ownDefault !== undefined ? allowedChoices.find((choice) => choice.name === ownDefault) : allowedChoices.length === 1 ? allowedChoices[0] : undefined;
  const needsDefault = !pinned && resolvedDefault === undefined && allowedChoices.length > 1;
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
  const effortUnsupported = antigravity && ownEffort !== undefined && !supported.includes(ownEffort);
  const agyConflicts = antigravity ? profile.blocked.filter((entry) => entry.source !== "own" && (ANTIGRAVITY_CAPABLE_TOOLS as readonly string[]).includes(entry.name)) : [];
  const ownTools = Array.isArray(cells.allowedTools) ? cells.allowedTools as readonly string[] : undefined;
  const [toolsMode, setToolsMode] = useState<"shared" | "own">(ownTools === undefined ? "shared" : "own");
  const ownServers = Array.isArray(cells.mcpServers) ? cells.mcpServers as readonly string[] : undefined;
  const [serversMode, setServersMode] = useState<"shared" | "own">(ownServers === undefined ? "shared" : "own");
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
    persist(rows.filter((_, i) => i !== index));
    dismiss(`${name || "New profile"} removed.${saved ? " Restore is available until you save." : ""}`);
  };
  // Revert also returns every local choice to what is saved.
  const revert = () => {
    const savedCells = saved?.cells ?? {};
    setModelMode(modelModeOf(savedCells.model));
    setPromptMode(typeof savedCells.promptPath === "string" ? "promptPath" : "prompt");
    setToolsMode(Array.isArray(savedCells.allowedTools) ? "own" : "shared");
    setServersMode(Array.isArray(savedCells.mcpServers) ? "own" : "shared");
    setAside.current = {};
    setAgyPin(typeof savedCells.antigravityModel === "string"); setPinDraft(undefined); lastSubset.current = undefined;
    persist(rows.map((item, i) => i === index ? { ...item, cells: {} } : item));
  };
  const sharedModel = shared.model === undefined ? `${label}’s model` : shared.model.includes(":") ? catalog.labels.get(shared.model) ?? shared.model : `Choice · ${shared.model}`;
  const blockedOwn = Array.isArray(cells.disallowedTools) ? cells.disallowedTools as readonly string[] : [];
  const effortField = <>
            <div className="sa-sheet-field"><label htmlFor={`${id}-effort`}>Effort</label><div>
              <Select id={`${id}-effort`} disabled={modelLocked} value={ownEffort ?? ""} aria-invalid={effortUnsupported || undefined} aria-describedby={antigravity ? `${id}-effort-note` : undefined} onChange={(event) => set("effort", event.currentTarget.value || null)}>
                <option value="">{antigravity ? supported === ANTIGRAVITY_EFFORTS ? "Antigravity’s default" : `Lowest supported · ${supported[0]}` : shared.effort === undefined ? "Model default" : `Shared · ${shared.effort}`}</option>
                {(antigravity ? supported : efforts).map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                {effortUnsupported && <option value={ownEffort}>{ownEffort} (not supported)</option>}</Select>
              {antigravity && <p id={`${id}-effort-note`} className={`settings-row-note${effortUnsupported ? " cap-error" : ""}`}>{effortUnsupported
                ? `${defaultId ?? "Its default model"} doesn’t support effort ${ownEffort}; choose one it supports.`
                : `This profile’s default effort${supported === ANTIGRAVITY_EFFORTS ? "" : `, from what ${resolvedDefault?.label ?? defaultId} supports`}. ${label} may pick another supported effort per call.`}</p>}</div></div>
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
                const leaving = antigravity && next !== "antigravity" ? leaveAntigravity() : {};
                if (next === "shared") { setModelMode("shared"); setCells({ ...leaving, model: null }); }
                else if (next === "model") { setModelMode("model"); if (antigravity) setCells({ ...leaving, model: null }); }
                else if (next === "antigravity") { if (!antigravity) { setModelMode("antigravity"); setCells(enterAntigravity()); } }
                else { setModelMode("choice"); setCells({ ...leaving, model: next.slice(7) }); }
              }}><option value="shared">Shared · {sharedModel}</option>
                {choices.map((choice) => <option key={choice} value={`choice:${choice}`}>Choice · {choice}</option>)}
                {modelMode === "choice" && ownModel && !choices.includes(ownModel) && <option value={`choice:${ownModel}`}>Choice · {ownModel} (not listed)</option>}
                <option value="model">Specific model</option>
                {(antigravityOffered || antigravity) && <option value="antigravity">Antigravity CLI</option>}</Select>
              {modelMode === "model" && <RoutePicker catalog={catalog} used={new Map()} label="Specific model" disabled={modelLocked} empty="Pick a model" route={ownModel?.includes(":") ? { model: ownModel } : undefined} onModel={(model) => set("model", model)} />}
              <p className="settings-row-note">{antigravity ? "Runs in the official Antigravity CLI (agy) installed on this agent’s computer, signed in with your Google account, instead of the built-in runtime." : modelMode === "choice" ? "A model choice can be changed in one place for every profile using it." : modelMode === "model" ? "A specific model is pinned here; it doesn’t add a model choice." : shared.model === undefined ? `Uses ${label}’s model.` : "Follows the shared profile setting."}</p></div></div>
            {!antigravity && effortField}
            {choicesUnreadable !== undefined && <p className="settings-notice" role="note">{choicesUnreadable}</p>}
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
                  : <>One exact ID from <code>agy models</code>, pinned for every run. An unknown ID fails the run; it never falls back to another model.</>}</p>
                {cliChoices.length > 0 && <button type="button" className="settings-button is-ghost" disabled={modelLocked} onClick={() => { setAgyPin(false); setPinDraft(undefined); setCells({ antigravityModel: null }); }}>Use approved models instead</button>}
              </div></div>
              : <>
                <div className="sa-sheet-field"><span id={`${id}-agy-which`}>Models</span><div>
                  <div className="sa-segmented" role="radiogroup" aria-labelledby={`${id}-agy-which`}>
                    {([["all", `All approved (${cliChoices.length})`], ["some", "Only some"]] as const).map(([which, text]) => <label key={which} className={(ownChoices === undefined) === (which === "all") ? "is-selected" : undefined}>
                      <input type="radio" name={`${id}-agy-which`} checked={(ownChoices === undefined) === (which === "all")} disabled={modelLocked}
                        onChange={() => {
                          if (which === "all") { lastSubset.current = ownChoices; setCells({ antigravityChoices: null, ...keepingDefault(cliChoices.map((choice) => choice.name)) }); return; }
                          const kept = lastSubset.current?.filter((name) => cliChoices.some((choice) => choice.name === name));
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
                  <p id={`${id}-agy-pick-note`} className="settings-row-note">{ownChoices !== undefined ? "At least one stays selected; choose All approved to allow every approved model, including ones approved later. " : "Includes models you approve later. "}{label} may pick among these per call, and change the model or effort of a persistent subagent between turns. Approve models in Model choices; a model listed by <code>agy models</code> is never used until you approve it there.</p></div></div>
                <div className="sa-sheet-field"><label htmlFor={`${id}-agy-default`}>Default model</label><div>
                  <Select id={`${id}-agy-default`} disabled={modelLocked} value={ownDefault ?? ""} aria-invalid={needsDefault || (ownDefault !== undefined && resolvedDefault === undefined) || undefined}
                    aria-describedby={`${id}-agy-default-note`} onChange={(event) => set("antigravityDefault", event.currentTarget.value || null)}>
                    {(ownDefault === undefined || allowedChoices.length === 1) && <option value="">{allowedChoices.length === 1 ? `Its only model · ${allowedChoices[0]!.name}` : "Choose a default model"}</option>}
                    {ownDefault !== undefined && resolvedDefault === undefined && <option value={ownDefault}>{ownDefault} (not one it may use)</option>}
                    {allowedChoices.map((choice) => <option key={choice.name} value={choice.name}>{choice.name} · {choice.id}</option>)}</Select>
                  <p id={`${id}-agy-default-note`} className={`settings-row-note${needsDefault ? " cap-error" : ""}`}>{needsDefault ? `It can use ${allowedChoices.length} models, so choose the one it runs when ${label} names none.`
                    : `Used when ${label} names no model.`} Usage is priced automatically from the exact model each turn runs, or shown as unknown.</p>
                  <button type="button" className="settings-button is-ghost" disabled={modelLocked || resolvedDefault === undefined} title={resolvedDefault === undefined ? "Choose a default model first." : undefined}
                    onClick={() => { if (!resolvedDefault) return; setAgyPin(true); setPinDraft(undefined); setCells({ antigravityChoices: null, antigravityDefault: null, antigravityModel: pinTarget! }); }}>
                    {pinTarget === undefined ? "Pin one model ID instead" : `Pin ${pinTarget} instead`}</button></div></div>
              </>}
              {/* The effort depends on the model above, so it follows it. */}
              {effortField}
              <div className="sa-sheet-field"><span id={`${id}-agy-mode-label`}>Mode</span><div>
                <div className="sa-segmented sa-modes" role="radiogroup" aria-labelledby={`${id}-agy-mode-label`}>
                  {ANTIGRAVITY_MODES.map(([mode, text]) => <label key={mode} className={`${agyMode === mode ? "is-selected" : ""}${mode === "skip-permissions" ? " is-danger" : ""}`.trim() || undefined}>
                    <input type="radio" name={`${id}-agy-mode`} checked={agyMode === mode} disabled={locked} onChange={() => set("antigravityMode", mode === "auto" ? null : mode)} />{text}</label>)}
                </div>
                {agyMode === "skip-permissions"
                  ? <p className="settings-notice cap-error" role="alert"><span><strong>High risk.</strong> Antigravity skips every permission check: it can edit files, run commands and use web pages and MCP tools without asking. Only this agent’s sandbox, when it is on, and the folder it starts in limit it; Antigravity’s deny rules and terminal sandbox aren’t a guarantee in this mode. Review flags this change, and {label} can never choose it.</span></p>
                  : <p className="settings-row-note">{agyMode === "read-only" ? "Antigravity deny rules turn down writes, commands, MCP tools and web access; it can still read its working folder. A permission rule boundary, not OS isolation."
                    : agyMode === "accept-edits" ? "Edits in its working folder are approved; commands, web pages and MCP tools still need approval, which a headless run declines."
                    : "Antigravity decides: safe commands may run without asking, and Antigravity documents that auto may approve work outside the working folder. This agent’s sandbox, when it is on, still limits it. Auto needs a personal Google account and Antigravity’s terminal sandbox; without them Antigravity keeps asking, which is more limited."} {label} can’t change the mode per call.</p>}</div></div>
            </>}
          </section>
          {antigravity && <section className="sa-sheet-group" aria-labelledby={`${id}-agy-tools`}><h3 id={`${id}-agy-tools`}>Tools and permissions</h3>
            {agyConflicts.length > 0 && <p className="settings-notice cap-error" role="alert">Antigravity uses its own tools, so it can’t honor the blocks on {agyConflicts.map((entry) => entry.name).join(", ")} ({agyConflicts.some((entry) => entry.source === "agent") ? `blocked for ${label}` : "shared blocks"}). Remove them or keep a built-in model.</p>}
            <p className="settings-row-note">Antigravity decides with its own tools, your rules in <code>~/.gemini/antigravity-cli</code>, its terminal sandbox, and the MCP servers, rules and plugins it trusts in the working folder. {label}’s tool lists and MCP servers don’t apply. Blocks still count: a block for {label} or a shared block on a tool Antigravity runs itself stops this profile, except that Read only turns blocks on writes, commands and web access into its deny rules.</p>
            <p className="settings-row-note">Deny rules {label} sends (Read only’s, and any in <code>subagents.antigravity.deny</code> in the agent file) may add to or replace your own Antigravity lists; Antigravity doesn’t document which. Put any deny rule you rely on for subagents in <code>subagents.antigravity.deny</code>.</p>
            <p className="settings-row-note">{label} fixes the mode, a working folder inside the folders allowed in the agent file, a minimal environment, this agent’s sandbox when it is on, and the time per run. Instructions and tasks go to Antigravity under your Google account and its terms. It can’t ask {label} questions or be steered mid-run.</p>
          </section>}
          {!antigravity && <>
          <section className="sa-sheet-group" aria-labelledby={`${id}-tools`}><h3 id={`${id}-tools`}>Tools</h3>
            <div className="sa-segmented" role="radiogroup" aria-label="Tools source">
              {([["shared", shared.allowedTools ? `Shared (${shared.allowedTools.length})` : "Read-only set"], ["own", "Own list"]] as const).map(([mode, text]) => <label key={mode} className={toolsMode === mode ? "is-selected" : undefined}>
                <input type="radio" name={`${id}-tools-mode`} checked={toolsMode === mode} disabled={locked} onChange={() => { setToolsMode(mode); set("allowedTools", mode === "shared" ? null : profile.tools.entries.filter((entry) => !entry.reason?.startsWith("persistent") && entry.reason !== "never").map(({ name }) => name)); }} />{text}</label>)}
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
          <section className="sa-sheet-group" aria-labelledby={`${id}-servers`}><h3 id={`${id}-servers`}>MCP servers</h3>
            <div className="sa-segmented" role="radiogroup" aria-label="MCP servers source">
              {([["shared", shared.mcpServers ? `Shared (${shared.mcpServers.length})` : "None"], ["own", "Own list"]] as const).map(([mode, text]) => <label key={mode} className={serversMode === mode ? "is-selected" : undefined}>
                <input type="radio" name={`${id}-servers-mode`} checked={serversMode === mode} disabled={locked} onChange={() => { setServersMode(mode); set("mcpServers", mode === "shared" ? null : [...profile.servers.value]); }} />{text}</label>)}
            </div>
            {serversMode === "own" && <Tokens value={ownServers ?? []} options={servers} noun="server" disabled={locked} set={(list) => set("mcpServers", list)} />}
          </section>
          </>}
          <section className="sa-sheet-group" aria-labelledby={`${id}-limits`}><h3 id={`${id}-limits`}>Limits</h3>
            <div className="sa-sheet-field"><label htmlFor={`${id}-timeout`}>Time per run</label><div><Duration id={`${id}-timeout`} label="Time per run" value={cells.timeoutMs} defaultMs={inherited.timeoutMs} disabled={locked} set={(ms) => set("timeoutMs", ms ?? null)} />
              <p className="settings-row-note">{typeof cells.timeoutMs === "number" ? `Own: ${humanDuration(cells.timeoutMs)}.` : `Uses ${label}’s time per run: ${humanDuration(inherited.timeoutMs)}.`} At most 4 hours.</p></div></div>
            {!antigravity && <div className="sa-sheet-field"><label htmlFor={`${id}-turns`}>Model turns</label><div><Text id={`${id}-turns`} type="number" min={1} max={400} step={1} disabled={locked} placeholder={String(inherited.maxTurns)} aria-describedby={`${id}-turns-note`} value={typeof cells.maxTurns === "number" ? cells.maxTurns : ""}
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

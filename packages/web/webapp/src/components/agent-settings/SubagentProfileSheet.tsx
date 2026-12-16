import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_PROMPT_BYTES, type SettingsV2Issue, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { Icon } from "../Icon";
import { RoutePicker, type SettingsCatalog } from "./AgentSettingsField";
import { Duration, Select, Text, Tokens, expandedIssueContent } from "./ExpandedSettings";
import { PROFILE_NAME, READ_ONLY_TOOLS, changeCell, humanDuration, neverForProfiles, type ProfileView, type SharedDefaults } from "./subagents-model";

const bytes = (value: string) => new TextEncoder().encode(value).length;
const efforts = SETTINGS_V2_FIELDS["subagents.definitions.defaults.effort"][2];
const SHEET_STATE = "monoAgentSubagentSheet";

/**
 * One profile, edited in place in the shared draft. A dialog on desktop and a
 * full-screen page on a phone, where browser Back closes it first.
 */
export function SubagentProfileSheet({ profile, index, rows, stored, shared, label, choices, catalog, locked, mobile, promptFileUnavailable, knownTools, servers, names, issues, inherited, persist, onClose }: {
  readonly profile: ProfileView; readonly index: number; readonly rows: readonly SettingsV2RowEdit[]; readonly stored: readonly SettingsV2Row[];
  readonly shared: SharedDefaults; readonly label: string; readonly choices: readonly string[]; readonly catalog: SettingsCatalog;
  readonly locked: boolean; readonly mobile: boolean; readonly promptFileUnavailable: boolean; readonly knownTools: readonly string[]; readonly servers: readonly string[];
  readonly names: readonly string[]; readonly issues: readonly SettingsV2Issue[];
  /** The run limits this profile inherits, draft-aware. */
  readonly inherited: { readonly timeoutMs: number; readonly maxTurns: number };
  readonly persist: (rows: readonly SettingsV2RowEdit[]) => void; readonly onClose: (announcement?: string) => void;
}) {
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const row = rows[index]!;
  const saved = stored.find(({ handle }) => handle === row.handle);
  const cells = profile.cells;
  const set = (key: string, value: SettingsV2Scalar | null) => persist(rows.map((item, i) => i === index ? changeCell(item, stored, key, value) : item));
  const [promptMode, setPromptMode] = useState<"prompt" | "promptPath">(typeof cells.promptPath === "string" ? "promptPath" : "prompt");
  const ownModel = typeof cells.model === "string" ? cells.model : undefined;
  const [modelMode, setModelMode] = useState<"shared" | "choice" | "model">(ownModel === undefined ? "shared" : ownModel.includes(":") ? "model" : "choice");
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
  const revert = () => persist(rows.map((item, i) => i === index ? { ...item, cells: {} } : item));
  const sharedModel = shared.model === undefined ? `${label}’s model` : shared.model.includes(":") ? catalog.labels.get(shared.model) ?? shared.model : `Choice · ${shared.model}`;
  const blockedOwn = Array.isArray(cells.disallowedTools) ? cells.disallowedTools as readonly string[] : [];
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
              <Select id={`${id}-model-mode`} disabled={locked} value={modelMode === "choice" ? `choice:${ownModel ?? ""}` : modelMode} onChange={(event) => {
                const next = event.currentTarget.value;
                if (next === "shared") { setModelMode("shared"); set("model", null); }
                else if (next === "model") setModelMode("model");
                else { setModelMode("choice"); set("model", next.slice(7)); }
              }}><option value="shared">Shared · {sharedModel}</option>
                {choices.map((choice) => <option key={choice} value={`choice:${choice}`}>Choice · {choice}</option>)}
                {modelMode === "choice" && ownModel && !choices.includes(ownModel) && <option value={`choice:${ownModel}`}>Choice · {ownModel} (not listed)</option>}
                <option value="model">Specific model</option></Select>
              {modelMode === "model" && <RoutePicker catalog={catalog} used={new Map()} label="Specific model" disabled={locked} empty="Pick a model" route={ownModel?.includes(":") ? { model: ownModel } : undefined} onModel={(model) => set("model", model)} />}
              <p className="settings-row-note">{modelMode === "choice" ? "A model choice can be changed in one place for every profile using it." : modelMode === "model" ? "A specific model is pinned here; it doesn’t add a model choice." : shared.model === undefined ? `Uses ${label}’s model.` : "Follows the shared profile setting."}</p></div></div>
            <div className="sa-sheet-field"><label htmlFor={`${id}-effort`}>Effort</label><div>
              <Select id={`${id}-effort`} disabled={locked} value={typeof cells.effort === "string" ? cells.effort : ""} onChange={(event) => set("effort", event.currentTarget.value || null)}>
                <option value="">{shared.effort === undefined ? "Model default" : `Shared · ${shared.effort}`}</option>{efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</Select></div></div>
          </section>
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
          <section className="sa-sheet-group" aria-labelledby={`${id}-limits`}><h3 id={`${id}-limits`}>Limits</h3>
            <div className="sa-sheet-field"><label htmlFor={`${id}-timeout`}>Time per run</label><div><Duration id={`${id}-timeout`} label="Time per run" value={cells.timeoutMs} defaultMs={inherited.timeoutMs} disabled={locked} set={(ms) => set("timeoutMs", ms ?? null)} />
              <p className="settings-row-note">{typeof cells.timeoutMs === "number" ? `Own: ${humanDuration(cells.timeoutMs)}.` : `Uses ${label}’s time per run: ${humanDuration(inherited.timeoutMs)}.`} At most 4 hours.</p></div></div>
            <div className="sa-sheet-field"><label htmlFor={`${id}-turns`}>Model turns</label><div><Text id={`${id}-turns`} type="number" min={1} max={400} step={1} disabled={locked} placeholder={String(inherited.maxTurns)} aria-describedby={`${id}-turns-note`} value={typeof cells.maxTurns === "number" ? cells.maxTurns : ""}
              onChange={(event) => { const raw = event.currentTarget.valueAsNumber; if (event.currentTarget.value === "") set("maxTurns", null); else if (Number.isSafeInteger(raw) && raw >= 1 && raw <= 400) set("maxTurns", raw); }} />
              <p id={`${id}-turns-note`} className="settings-row-note">{typeof cells.maxTurns === "number" ? "Own limit." : `Uses ${label}’s limit: ${inherited.maxTurns}.`}</p></div></div>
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

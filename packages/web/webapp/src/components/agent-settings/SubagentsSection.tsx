import { useId, useState, type ReactNode } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_MAX_ROWS, type SettingsV2BackgroundProjection, type SettingsV2Edit, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { AgentSummary } from "../../types";
import { Icon } from "../Icon";
import { ModelName, RoutePicker, type SettingsCatalog } from "./AgentSettingsField";
import { AgentSettingsBar, AgentSettingsNotices, AgentSettingsReview } from "./AgentSettingsReview";
import { Checkbox, Duration, More, Select, Text, Tokens, expandedIssueContent, expandedLabels } from "./ExpandedSettings";
import type { useManagedSettingsOwner } from "./ManagedSettingsStatus";
import { SubagentProfileSheet } from "./SubagentProfileSheet";
import {
  DEFAULT_FIELDS, NEVER_FOR_HELPERS, SETUP_RUN_CHOICES, SUBAGENT_DEFAULTS, capacity, choiceUsage, humanDuration, matchesSearch, ownedBySubagents, planSetup,
  profileRows, profileView, reader, rowsEdit, sharedDefaults, shortDuration, strings, type Capacity, type ProfileView,
} from "./subagents-model";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";
import "./subagents.css";

type Navigate = (target: "agent" | "capabilities") => void;
const sourceLabel = { own: "Own", shared: "Shared", default: "Default", "read-only": "Read-only set", agent: "Blocked for the agent" } as const;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Settings → Subagents: a second entry into the same settings draft, never a separate save path. */
export function SubagentsSection({ agent, editor, catalog, navigate, compound, runningCount, mobile }: {
  readonly agent: AgentSummary; readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly navigate: Navigate;
  readonly compound: ReturnType<typeof useManagedSettingsOwner>["save"]; readonly runningCount: number | undefined; readonly mobile: boolean;
}) {
  const label = agent.label;
  const supported = agent.agentSettingsV2Groups?.includes("delegation") === true;
  const helpersOffered = agent.agentSettingsV2Helpers === true;
  const delegation = editor.groups.find(({ group }) => group === "delegation");
  const helpers = editor.groups.find(({ group }) => group === "helpers");
  const r = reader({ groups: editor.groups, expanded: editor.expanded });
  const background = helpers?.background;
  const locked = !editor.canSubmit || !editor.current || editor.drift || editor.flight !== undefined || editor.saving || editor.error;
  const helpersFailed = helpersOffered && editor.groupFailures.helpers !== undefined;
  const definitions = r.projection("subagents.definitions");
  const profilesReadable = definitions !== undefined && !definitions.unavailable && (definitions.saved.state === "value" || definitions.saved.state === "unset");
  // Never edit profiles without the shared settings they inherit: a failed or
  // missing Helpers read would make every effective value a guess.
  const profilesLocked = locked || !profilesReadable || helpersFailed || (helpersOffered && helpers === undefined);
  const shared = sharedDefaults(r);
  const denied = strings(r.value("tools.disallowedTools"));
  const { rows, stored, removed } = profileRows(r, editor.expanded);
  const profiles = rows.map((row, i) => profileView(row, i, stored, shared, denied));
  const cap = capacity(r, background);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string>();
  const [announcement, announce] = useState("");
  const id = useId();
  const persistProfiles = (next: readonly SettingsV2RowEdit[]) => editor.changeExpanded("subagents.definitions", rowsEdit(next, stored));
  const owned = Object.keys(editor.expanded).every((field) => field !== "peers" && ownedBySubagents(field as SettingsV2Field)) && Object.keys(editor.changes).length === 0;
  const onExpandedIssue = (issue: SettingsV2Issue) => {
    if (!issue.field) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const target = document.getElementById(`subagent-setting-${issue.field}`);
      const detail = target?.closest("details");
      if (detail) detail.open = true;
      target?.querySelector<HTMLElement>("input:not(:disabled),select:not(:disabled),button:not(:disabled)")?.focus();
    }));
  };
  if (agent.status !== "online" && !editor.snapshot) return <p className="settings-notice">{label} is offline. Reconnect to view and change its helpers.</p>;
  if (!supported) return <div className="sa-page"><p className="settings-notice">This version of {label} can’t edit helpers here. Update the agent, or use Capabilities → Subagents for manual setup.</p>
    <button type="button" className="settings-button" onClick={() => navigate("capabilities")}>Open Capabilities</button></div>;
  if (editor.groupFailures.delegation !== undefined || (editor.error && !delegation)) return <div className="settings-notice" role="alert">Helper settings couldn’t be read. Nothing is assumed about them.
    <button type="button" className="settings-button" disabled={editor.loading} onClick={editor.refresh}>Retry</button></div>;
  if (!delegation) return <p className="settings-row-note" role="status">Reading helper settings…</p>;
  const visible = profiles.filter((profile) => matchesSearch(profile, query));
  const choices = (() => { const raw = r.saved("subagents.models"); const draft = editor.expanded["subagents.models"];
    const base = Array.isArray(raw) ? raw as readonly SettingsV2Row[] : [];
    return draft?.kind === "rows" ? draft.rows.map((row) => ({ handle: row.handle, cells: { ...base.find(({ handle }) => handle === row.handle)?.cells, ...row.cells } }))
      : base.map(({ handle, cells }) => ({ handle, cells })); })();
  const choiceNames = choices.map(({ cells }) => String(cells.name ?? "")).filter(Boolean);
  const usage = choiceUsage(profiles, shared);
  const sheetProfile = open === undefined ? undefined : profiles.find((profile) => profile.key === open);
  const ownedDrafts = Object.keys(editor.expanded).length;
  return <div className="cap-editor cap-v2 sa-page">
    <span className="sr-only" role="status">{announcement}</span>
    <AgentSettingsNotices editor={editor} catalog={catalog} />
    {!helpersOffered && <p className="settings-notice">This version of {label} doesn’t offer shared profile settings or background work to the console. They stay read-only here; update the agent to change them.</p>}
    {helpersFailed && <div className="settings-notice" role="alert"><strong>Shared profile settings couldn’t be read.</strong> Profile edits are paused so they aren’t made without them.
      <button type="button" className="settings-button" disabled={editor.loading} onClick={editor.refresh}>Retry</button></div>}
    <Summary cap={cap} label={label} r={r} background={background} editor={editor} locked={locked} />
    <section className="sa-profiles" aria-labelledby={`${id}-profiles`}>
      <header className="sa-profiles-head">
        <div><h2 id={`${id}-profiles`}>Profiles</h2><p className="settings-row-note">Named helpers {label} can start. {profiles.length > 0 && `${profiles.length} of ${SETTINGS_V2_MAX_ROWS}.`}</p></div>
        <div className="sa-profiles-tools">
          {profiles.length > 3 && <Text type="search" aria-label="Search profiles" placeholder="Search profiles" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />}
          <button type="button" className="settings-button is-primary sa-new" disabled={profilesLocked || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => {
            const key = `new-${rows.length}`; persistProfiles([...rows, { cells: {} }]); setQuery(""); setOpen(key); announce("New profile added to your changes.");
          }}><Icon name="new" size={14} />New profile</button>
        </div>
      </header>
      <div id="subagent-setting-subagents.definitions">{editor.expandedIssues.filter((issue) => issue.field === "subagents.definitions").map((issue, i) => <p key={i} className="settings-notice cap-error" role="alert">{expandedIssueContent(issue)}</p>)}</div>
      {!profilesReadable ? <p className="settings-notice">{definitions?.saved.state === "oversized" ? `${definitions.saved.count} saved profiles exceed what the console edits.` : "The saved profiles can’t be shown safely here."} They stay intact. Run <code>mono-agent validate</code>, then edit them in the agent folder.</p>
        : profiles.length === 0 && removed.length === 0 ? <div className="sa-empty"><strong>No profiles yet.</strong><p className="settings-row-note">{label} can still start helpers it describes itself. A profile gives a helper a name, instructions, a model and tools you choose.</p></div>
        : <ul className="sa-profile-list" aria-label="Profiles">
          {visible.map((profile) => <li key={profile.key}><ProfileRow profile={profile} catalog={catalog} label={label} onOpen={() => setOpen(profile.key)} /></li>)}
          {query && visible.length === 0 && <li className="settings-row-note sa-no-match">No profile matches “{query}”.</li>}
          {removed.map((row) => { const name = String(row.cells.name ?? "profile"); return <li key={row.handle} className="sa-removed"><s>{name}</s><span>Removed</span>
            <button type="button" className="settings-button" id={`${id}-${row.handle}-restore`} disabled={profilesLocked} onClick={() => {
              const index = stored.indexOf(row), next = [...rows];
              const before = next.findIndex(({ handle }) => stored.findIndex((entry) => entry.handle === handle) > index);
              next.splice(before < 0 ? next.length : before, 0, { handle: row.handle, cells: {} }); persistProfiles(next); announce(`${name} restored.`);
            }}>Restore</button></li>; })}
        </ul>}
    </section>
    <div className="sa-sections">
    <More title="Background and limits" count={cap.background ? `${cap.atOnce} at once · ${shortDuration(cap.run.ms)} per run` : "Off"} summaryId="subagents-background">
      <BackgroundSetup cap={cap} r={r} editor={editor} label={label} helpersOffered={helpersOffered} locked={locked || helpersFailed} profiles={profiles} />
      <LimitFields r={r} editor={editor} locked={locked} helpersOffered={helpersOffered && !helpersFailed} background={background} />
    </More>
    <More title="Shared profile settings" count={Object.keys(shared).length ? plural(Object.keys(shared).length, "setting") + " shared" : "None"} summaryId="subagents-shared">
      <SharedSettings r={r} editor={editor} catalog={catalog} label={label} choices={choiceNames} locked={locked || !helpersOffered || helpersFailed || !helpers} profiles={profiles} />
    </More>
    <More title="Model choices" count={choices.length ? plural(choices.length, "choice") : "None"} summaryId="subagents-models">
      <ModelChoices editor={editor} catalog={catalog} label={label} rows={choices} usage={usage} locked={locked || r.projection("subagents.models")?.unavailable !== undefined} />
    </More>
    <More title="What helpers inherit" count="Read-only" summaryId="subagents-inherit">
      <Inherited label={label} r={r} background={background} denied={denied} navigate={navigate} />
    </More>
    </div>
    {ownedDrafts > 0 && !owned && !editor.flight && <button className="settings-button" type="button" onClick={() => navigate("capabilities")}>Review all changes in Capabilities</button>}
    {owned && <><AgentSettingsBar editor={editor} agent={agent} restartLink={() => navigate("agent")} onDiscard={() => document.querySelector<HTMLElement>(".sa-new")?.focus()} />
      <AgentSettingsReview editor={editor} label={label} catalog={catalog} compound={compound} runningCount={runningCount} onIssue={() => navigate("capabilities")} onExpandedIssue={onExpandedIssue} /></>}
    {sheetProfile && <SubagentProfileSheet key={sheetProfile.key} profile={sheetProfile} index={profiles.indexOf(sheetProfile)} rows={rows} stored={stored} shared={shared} label={label}
      choices={choiceNames} catalog={catalog} locked={profilesLocked} mobile={mobile} promptFileUnavailable={definitions?.promptPathUnavailable !== undefined}
      knownTools={delegation.knownTools} servers={delegation.mcpServers.map(({ name }) => name)} names={profiles.filter((p) => p !== sheetProfile).map(({ name }) => name)}
      issues={editor.expandedIssues.filter((issue) => issue.field === "subagents.definitions")}
      persist={persistProfiles} onClose={(message) => {
        const key = sheetProfile.key; setOpen(undefined); if (message) announce(message);
        requestAnimationFrame(() => (document.getElementById(`subagent-profile-${key}`) ?? document.querySelector<HTMLElement>(".sa-new"))?.focus());
      }} />}
  </div>;
}

function ProfileRow({ profile, catalog, label, onOpen }: { readonly profile: ProfileView; readonly catalog: SettingsCatalog; readonly label: string; readonly onOpen: () => void }) {
  const model = profile.model.value;
  const instructions = profile.instructions;
  return <button type="button" id={`subagent-profile-${profile.key}`} className="sa-profile" onClick={onOpen} aria-haspopup="dialog">
    <span className="sa-profile-main"><span className="sa-profile-name">{profile.name || "New profile"}{profile.isNew ? <span className="settings-chip is-accent">New</span> : profile.dirty && <span className="settings-chip is-warning">Edited</span>}</span>
      <span className="sa-profile-desc">{profile.description || "No description yet"}</span></span>
    <span className="sa-profile-facts">
      <span className="sa-fact" title="Model"><Icon name="agent" size={12} />{model === undefined ? `${label}’s model` : profile.model.choice ? profile.model.choice : <ModelName model={model} catalog={catalog} />}<small>{sourceLabel[profile.model.source]}</small></span>
      <span className="sa-fact" title="Tools"><Icon name="settings" size={12} />{plural(profile.tools.value.length, "tool")}<small>{sourceLabel[profile.tools.source]}</small></span>
      <span className="sa-fact" title="Instructions">{instructions.kind === "file" ? <>File · <code>{instructions.path}</code></> : instructions.kind === "none" ? "No instructions" : `Written here · ${instructions.bytes.toLocaleString()} B`}</span>
    </span>
    <Icon name="chevron" size={14} className="sa-profile-chevron" />
  </button>;
}

function Summary({ cap, label, r, background, editor, locked }: { readonly cap: Capacity; readonly label: string; readonly r: ReturnType<typeof reader>; readonly background: SettingsV2BackgroundProjection | undefined; readonly editor: AgentSettingsEditor; readonly locked: boolean }) {
  const [why, setWhy] = useState(false);
  const binding = cap.binding[0];
  const protection = protectionSummary(r, background, label);
  const delegationDraft = r.dirty("subagents.enabled");
  return <section className="sa-summary" aria-label="At a glance">
    <div className="sa-tile">
      <span className="sa-tile-label">Delegation</span>
      <strong className="sa-tile-value">{cap.delegation ? "On" : "Off"}{delegationDraft && <span className="settings-chip is-warning">Draft</span>}</strong>
      {cap.delegation ? <span className="sa-tile-note">{label} can hand work to helpers.</span>
        : <button type="button" className="settings-button is-accent" disabled={locked || editor.count > 0 || !editor.groups.some((group) => group.group === "tools")} onClick={() => void editor.reviewChanges("subagents-enable")}>Turn on delegation…</button>}
    </div>
    <div className="sa-tile">
      <span className="sa-tile-label">At once</span>
      <strong className="sa-tile-value">{cap.background ? `Up to ${cap.atOnce} in the background` : `Up to ${cap.atOnce} while a reply waits`}</strong>
      <span className="sa-tile-note">In one conversation.{binding ? <> Limited by {binding.label.toLowerCase()} ({binding.value}).</> : null} <button type="button" className="sa-link" aria-expanded={why} onClick={() => setWhy(!why)}>Why?</button></span>
    </div>
    <div className="sa-tile">
      <span className="sa-tile-label">Each run</span>
      <strong className="sa-tile-value">Up to {humanDuration(cap.run.ms)}</strong>
      <span className="sa-tile-note">or {cap.run.turns} model turns, whichever comes first{cap.run.limitedBy === "job-runtime-cap" ? "; capped by the background job limit in the agent folder" : ""}.</span>
    </div>
    <div className={`sa-tile${protection.tone === "danger" ? " is-danger" : protection.tone === "warning" ? " is-warning" : ""}`}>
      <span className="sa-tile-label">Protection</span>
      <strong className="sa-tile-value">{protection.title}</strong>
      <span className="sa-tile-note">{protection.note}</span>
    </div>
    {why && <div className="sa-why" role="region" aria-label="What limits helpers at once">
      <p className="settings-row-note">The smallest of these applies. It is a configured ceiling, not a promise of free slots right now.</p>
      <dl>{cap.limits.map((limit) => <div key={limit.id} className={cap.binding.includes(limit) ? "is-binding" : undefined}><dt>{limit.label}{limit.shared && <span className="settings-chip">Shared</span>}</dt>
        <dd><strong>{limit.value}</strong>{limit.set ? "" : " · default"}{cap.binding.includes(limit) && <span className="settings-chip is-warning">Limits now</span>}<small>{limit.note}</small></dd></div>)}</dl>
      {!cap.background && <p className="settings-row-note">Background work is off: helpers run while the reply waits for them.</p>}
      {cap.queue && <p className="settings-row-note">More background work waits in a queue of {cap.queue.max} for up to {humanDuration(cap.queue.ageMs)}, then fails. A full queue refuses at once. A restart stops all background work.</p>}
    </div>}
  </section>;
}

function protectionSummary(r: ReturnType<typeof reader>, background: SettingsV2BackgroundProjection | undefined, label: string): { readonly title: string; readonly note: string; readonly tone?: "warning" | "danger" } {
  const sandbox = r.group("sandbox")?.sandbox;
  const jobs = r.dirty("processJobs.enabled") ? r.value("processJobs.enabled") === true : background?.saved?.enabled === true;
  if (background?.saved?.unprotectedState) return { title: "Unprotected job storage", tone: "danger", note: "The trusted-host setting in the agent folder keeps background job storage unprotected. Change it there." };
  if (background?.protection?.blocked) return { title: "Needs attention", tone: "danger", note: "Background protection state can’t be read, so commands and turns are refused. Run mono-agent doctor in the agent folder." };
  const configured = r.value("sandbox.mode") ?? sandbox?.configured;
  if (configured === "native") return { title: `Same sandbox as ${label}`, note: "Saved config: native sandbox. The engine isn’t checked here." };
  if (jobs || background?.protection?.required) return { title: "Native sandbox required", tone: "warning", note: "Background work protects its storage with the native sandbox. Without a working sandbox, commands and turns are refused. Not checked here." };
  if (configured === "off") return { title: "No sandbox, as saved", note: `${label}’s saved config turns the sandbox off; helpers inherit that.` };
  return { title: sandbox === undefined ? "Not reported" : "No sandbox configured", note: sandbox === undefined ? "Open Capabilities → Sandbox to check." : `Helpers inherit ${label}’s setting.` };
}

function useField(editor: AgentSettingsEditor, field: SettingsV2Field) {
  return { set: (value: SettingsV2Scalar | undefined) => editor.changeExpanded(field, value === undefined ? { kind: "unset", field } : { kind: "set", field, value }), revert: () => editor.changeExpanded(field) };
}

function FieldRow({ field, label, editor, r, locked, kind, note, fallback, min = 1, max, options, shared }: {
  readonly field: SettingsV2Field; readonly label?: string; readonly editor: AgentSettingsEditor; readonly r: ReturnType<typeof reader>; readonly locked: boolean;
  readonly kind: "number" | "boolean" | "duration" | "tools"; readonly note?: ReactNode; readonly fallback?: number | boolean; readonly min?: number; readonly max?: number;
  readonly options?: readonly string[]; readonly shared?: boolean;
}) {
  const projection = r.projection(field);
  const { set, revert } = useField(editor, field);
  if (!projection) return null;
  const value = r.value(field);
  const controlId = `subagent-setting-${field}-input`;
  const unavailable = projection.unavailable;
  const disabled = locked || unavailable !== undefined;
  const name = label ?? expandedLabels[field];
  const issue = editor.expandedIssues.find((item) => item.field === field);
  let control: ReactNode;
  if (kind === "boolean") control = <Checkbox id={controlId} value={value} disabled={disabled} defaultOn={fallback === true} set={set} accessibleName={name} />;
  else if (kind === "duration") control = <Duration id={controlId} label={name} value={value} defaultMs={typeof fallback === "number" ? fallback : undefined} disabled={disabled} set={set} />;
  else if (kind === "tools") control = <Tokens value={strings(value)} options={options} noun="tool" disabled={disabled} set={set} />;
  else control = <Text id={controlId} type="number" min={min} max={max} step={1} disabled={disabled} placeholder={fallback === undefined ? "Default" : String(fallback)}
    value={typeof value === "number" ? value : ""} onChange={(event) => {
      const raw = event.currentTarget.value;
      if (raw === "") { set(undefined); return; }
      const next = event.currentTarget.valueAsNumber;
      if (Number.isSafeInteger(next) && next >= min && (max === undefined || next <= max)) set(next);
    }} />;
  return <div className="cap-v2-cell sa-field" id={`subagent-setting-${field}`} data-dirty={r.dirty(field) || undefined}>
    <label htmlFor={kind === "tools" ? undefined : controlId}>{name}{shared && <span className="settings-chip">Shared</span>}</label>
    <div>{control}{note && <p className="settings-row-note">{note}</p>}
      {unavailable && <p className="settings-row-note">{unavailable.code === "platform-unsupported" ? "Background work isn’t available on Windows." : unavailable.code === "opaque-value" ? "This saved value can’t be safely shown here. Edit it in the agent folder." : "Not available here."}</p>}
      {issue && <p className="settings-row-note cap-error" role="alert">{expandedIssueContent(issue)}</p>}</div>
    <div className="cap-v2-aside">{value === undefined ? <span>Default</span> : <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Use default for ${name}`} disabled={disabled} onClick={() => set(undefined)}>Use default</button>}
      {r.dirty(field) && <button type="button" className="cap-revert" disabled={locked} onClick={revert}>Revert</button>}</div>
  </div>;
}

function BackgroundSetup({ cap, r, editor, label, helpersOffered, locked, profiles }: { readonly cap: Capacity; readonly r: ReturnType<typeof reader>; readonly editor: AgentSettingsEditor; readonly label: string; readonly helpersOffered: boolean; readonly locked: boolean; readonly profiles: readonly ProfileView[] }) {
  const background = r.group("helpers")?.background;
  const [atOnce, setAtOnce] = useState(8);
  const [runMs, setRunMs] = useState<number>(SUBAGENT_DEFAULTS.timeoutMs);
  const [drafted, setDrafted] = useState(false);
  const plan = planSetup(r, background, { atOnce, runMs }, { label, helpers: helpersOffered, profiles });
  const loaded = background?.loaded;
  const id = useId();
  return <div className="sa-setup">
    <div className="sa-setup-head"><h3>Set up background helpers</h3>
      <p className="settings-row-note">Background helpers keep working after {label} replies and report back to the conversation that started them. Choose how many and for how long; only the settings that need to change are drafted.</p></div>
    <div className="sa-setup-controls">
      <label htmlFor={`${id}-count`}>At once<Select id={`${id}-count`} value={atOnce} disabled={locked} onChange={(event) => { setAtOnce(Number(event.currentTarget.value)); setDrafted(false); }}>
        {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n} value={n}>{n} {n === 1 ? "helper" : "helpers"}</option>)}</Select></label>
      <label htmlFor={`${id}-run`}>Each run up to<Select id={`${id}-run`} value={runMs} disabled={locked} onChange={(event) => { setRunMs(Number(event.currentTarget.value)); setDrafted(false); }}>
        {SETUP_RUN_CHOICES.map((ms) => <option key={ms} value={ms}>{humanDuration(ms)}</option>)}</Select></label>
    </div>
    {plan.blockers.length > 0 ? <ul className="sa-setup-blockers">{plan.blockers.map((text) => <li key={text}>{text}</li>)}</ul>
      : plan.lines.length === 0 ? <p className="settings-row-note sa-ready" role="status"><Icon name="check" size={12} /> {drafted ? "Drafted. Review changes below to see every effect before saving." : "Saved settings already allow this."}</p>
      : <><ul className="sa-setup-lines" aria-label="Changes setup drafts">{plan.lines.map((line) => <li key={line.field}><span>{line.label}</span><span className="cap-before">{line.from}</span><span aria-hidden="true">→</span><strong>{line.to}</strong></li>)}</ul>
        <button type="button" className="settings-button is-primary" disabled={locked} onClick={() => {
          for (const edit of plan.edits) editor.changeExpanded(edit.field, edit);
          setDrafted(true);
        }}>Draft {plural(plan.edits.length, "change")}</button></>}
    {plan.notes.length > 0 && <ul className="sa-setup-notes">{plan.notes.map((text) => <li key={text}>{text}</li>)}</ul>}
    <p className="settings-row-note">Background work is shared: helpers, background commands and background peer calls in every conversation use the same slots. Review shows what this allows before anything is saved.</p>
    {background && <dl className="sa-states" aria-label="Background work states">
      <div><dt>Saved</dt><dd>{background.saved ? background.saved.enabled ? `On · ${background.saved.maxActivePerConversation} per conversation · ${background.saved.maxConcurrent} across the agent` : "Off" : "Can’t be read"}</dd></div>
      {(r.dirty("processJobs.enabled") || r.dirty("processJobs.maxActivePerConversation") || r.dirty("processJobs.maxConcurrent")) && <div><dt>Your draft</dt><dd>{cap.background ? `On · ${r.value("processJobs.maxActivePerConversation") ?? background.defaults.maxActivePerConversation} per conversation · ${r.value("processJobs.maxConcurrent") ?? background.defaults.maxConcurrent} across the agent` : "Off"}</dd></div>}
      <div><dt>Loaded at start</dt><dd>{loaded?.state === "unknown" || loaded === undefined ? "Not reported by the running agent" : loaded.state === "degraded" ? "Started, but background work is degraded" : loaded.enabled ? `On · ${loaded.maxActivePerConversation} per conversation · ${loaded.maxConcurrent} across the agent` : "Off"}</dd></div>
    </dl>}
    {background && <p className="settings-row-note">Saved changes apply after restart. Loaded values say what {label} started with, not that a sandbox or slot is free now.</p>}
  </div>;
}

function LimitFields({ r, editor, locked, helpersOffered, background }: { readonly r: ReturnType<typeof reader>; readonly editor: AgentSettingsEditor; readonly locked: boolean; readonly helpersOffered: boolean; readonly background: SettingsV2BackgroundProjection | undefined }) {
  const inlineTools = r.group("delegation")?.knownTools.filter((tool) => !NEVER_FOR_HELPERS.includes(tool as "Agent")) ?? [];
  const saved = background?.saved;
  return <div className="sa-limits">
    <h3>Background work <span className="settings-chip">Shared by all conversations</span></h3>
    {helpersOffered ? <>
      <FieldRow field="processJobs.enabled" label="Background work" editor={editor} r={r} locked={locked} kind="boolean" fallback={false} note="Lets helpers and commands keep running after a reply." />
      <FieldRow field="processJobs.maxActivePerConversation" label="Per conversation" editor={editor} r={r} locked={locked} kind="number" fallback={background?.defaults.maxActivePerConversation ?? 4} max={background?.caps.maxActivePerConversation ?? 8} note={`Up to ${background?.caps.maxActivePerConversation ?? 8}. Background commands in the conversation count too.`} />
      <FieldRow field="processJobs.maxConcurrent" label="Across the agent" editor={editor} r={r} locked={locked} kind="number" fallback={background?.defaults.maxConcurrent ?? 8} max={background?.caps.maxConcurrent ?? 32} note={`Up to ${background?.caps.maxConcurrent ?? 32}. Every conversation shares these.`} />
    </> : <p className="settings-row-note">Read-only here. Set <code>processJobs.enabled</code>, <code>maxActivePerConversation</code> and <code>maxConcurrent</code> in the agent folder.</p>}
    {saved && <p className="settings-row-note">Set in the agent folder: queue of {saved.maxQueued}, waiting up to {humanDuration(saved.maxQueueAgeMs)}; follow-up chains up to {saved.maxChainDepth}; {saved.maxRuntimeMs === undefined ? "each run’s own time limit, plus a short settle" : `a job runtime cap of ${humanDuration(saved.maxRuntimeMs)}`}.</p>}
    <h3>Each run</h3>
    <FieldRow field="subagents.timeoutMs" label="Time per run" editor={editor} r={r} locked={locked} kind="duration" fallback={SUBAGENT_DEFAULTS.timeoutMs} note="Up to 4 hours. A profile can set its own." />
    <FieldRow field="subagents.maxTurns" label="Model turns per run" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.maxTurns} max={400} />
    <FieldRow field="subagents.maxConcurrent" label="Helpers at once per reply" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.perReply} max={SUBAGENT_DEFAULTS.perReplyMax} />
    <FieldRow field="subagents.maxPerTurn" label="Starts per reply" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.perTurn} note="Every start counts, in the background or not." />
    <More title="Kept, inline and advanced" count="9 settings">
      <FieldRow field="subagents.instances.enabled" label="Kept helpers" editor={editor} r={r} locked={locked} kind="boolean" fallback note="Helpers that keep their own conversation to continue later." />
      <FieldRow field="subagents.instances.maxPerConversation" label="Kept per conversation" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.instances} max={SUBAGENT_DEFAULTS.instancesMax} note="Idle ones count until closed. When full, a new one is refused rather than queued." />
      <FieldRow field="subagents.instances.idleTtlMs" label="Kept while idle" editor={editor} r={r} locked={locked} kind="duration" fallback={SUBAGENT_DEFAULTS.idleTtlMs} />
      <FieldRow field="subagents.instances.maxTurns" label="Turns per kept helper" editor={editor} r={r} locked={locked} kind="number" fallback={60} />
      <FieldRow field="subagents.inline.enabled" label="Helpers it describes itself" editor={editor} r={r} locked={locked} kind="boolean" fallback note="Lets the agent start a helper with instructions it writes, without a profile." />
      <FieldRow field="subagents.inline.allowedTools" label="Their tool ceiling" editor={editor} r={r} locked={locked} kind="tools" options={inlineTools} />
      <FieldRow field="subagents.commandTimeoutMs" label="Command time" editor={editor} r={r} locked={locked} kind="duration" fallback={SUBAGENT_DEFAULTS.commandTimeoutMs} />
      <FieldRow field="subagents.providerRetryBudgetMs" label="Provider retry budget" editor={editor} r={r} locked={locked} kind="duration" />
    </More>
  </div>;
}

function SharedSettings({ r, editor, catalog, label, choices, locked, profiles }: { readonly r: ReturnType<typeof reader>; readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly label: string; readonly choices: readonly string[]; readonly locked: boolean; readonly profiles: readonly ProfileView[] }) {
  const tools = r.group("helpers")?.knownTools.filter((tool) => !NEVER_FOR_HELPERS.includes(tool as "Agent")) ?? r.group("delegation")?.knownTools ?? [];
  const servers = (r.group("helpers") ?? r.group("delegation"))?.mcpServers.map(({ name }) => name) ?? [];
  const model = r.value(DEFAULT_FIELDS.model);
  const using = (key: "model" | "effort" | "tools" | "servers") => profiles.filter((p) => (key === "tools" ? p.tools.source : key === "servers" ? p.servers.source : p[key].source) === "shared").length;
  const optIn = r.saved("subagents.definitions") !== undefined && !Object.values(DEFAULT_FIELDS).some((field) => r.saved(field) !== undefined);
  const efforts = SETTINGS_V2_FIELDS[DEFAULT_FIELDS.effort][2];
  const { set: setModel, revert: revertModel } = useField(editor, DEFAULT_FIELDS.model);
  const { set: setEffort, revert: revertEffort } = useField(editor, DEFAULT_FIELDS.effort);
  return <div className="sa-shared">
    <p className="settings-row-note">Saved profiles use these unless they set their own. A profile’s own value replaces the shared one; blocked tools add up. Helpers {label} describes itself never use them.</p>
    {optIn && <p className="settings-row-note">The first shared setting switches profiles to the shared layout in the config file; removing the last switches back. Earlier agent versions can’t read that layout.</p>}
    <div className="cap-v2-cell sa-field" id={`subagent-setting-${DEFAULT_FIELDS.model}`} data-dirty={r.dirty(DEFAULT_FIELDS.model) || undefined}><label htmlFor="sa-shared-model">Model</label><div>
      <Select id="sa-shared-model" disabled={locked} value={typeof model === "string" ? model.includes(":") ? "model" : `choice:${model}` : ""} onChange={(event) => {
        const next = event.currentTarget.value;
        if (next === "") setModel(undefined); else if (next.startsWith("choice:")) setModel(next.slice(7));
      }}><option value="">{label}’s model</option>{choices.map((name) => <option key={name} value={`choice:${name}`}>Choice · {name}</option>)}{typeof model === "string" && model.includes(":") && <option value="model">Specific model</option>}</Select>
      <RoutePicker catalog={catalog} used={new Map()} label="Shared specific model" disabled={locked} empty="Pick a specific model" route={typeof model === "string" && model.includes(":") ? { model } : undefined} onModel={(next) => setModel(next)} />
      <p className="settings-row-note">Used by {plural(using("model"), "profile")}.</p></div>
      <div className="cap-v2-aside">{r.dirty(DEFAULT_FIELDS.model) && <button type="button" className="cap-revert" disabled={locked} onClick={revertModel}>Revert</button>}</div></div>
    <div className="cap-v2-cell sa-field" id={`subagent-setting-${DEFAULT_FIELDS.effort}`} data-dirty={r.dirty(DEFAULT_FIELDS.effort) || undefined}><label htmlFor="sa-shared-effort">Effort</label><div>
      <Select id="sa-shared-effort" disabled={locked} value={typeof r.value(DEFAULT_FIELDS.effort) === "string" ? String(r.value(DEFAULT_FIELDS.effort)) : ""} onChange={(event) => setEffort(event.currentTarget.value || undefined)}>
        <option value="">Model default</option>{efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</Select>
      <p className="settings-row-note">Used by {plural(using("effort"), "profile")}.</p></div>
      <div className="cap-v2-aside">{r.dirty(DEFAULT_FIELDS.effort) && <button type="button" className="cap-revert" disabled={locked} onClick={revertEffort}>Revert</button>}</div></div>
    <FieldRow field={DEFAULT_FIELDS.allowedTools} label="Tools" editor={editor} r={r} locked={locked} kind="tools" options={tools} note={`Used by ${plural(using("tools"), "profile")}. Without a shared or own list, a profile gets the read-only set.`} />
    <FieldRow field={DEFAULT_FIELDS.disallowedTools} label="Blocked tools" editor={editor} r={r} locked={locked} kind="tools" options={r.group("helpers")?.knownTools ?? tools} note="Added to every saved profile’s own blocks." />
    <FieldRow field={DEFAULT_FIELDS.mcpServers} label="MCP servers" editor={editor} r={r} locked={locked} kind="tools" options={servers} note={`Used by ${plural(using("servers"), "profile")}.`} />
  </div>;
}

function ModelChoices({ editor, catalog, label, rows, usage, locked }: { readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly label: string;
  readonly rows: readonly { readonly handle?: string | undefined; readonly cells: Readonly<Record<string, unknown>> }[]; readonly usage: ReadonlyMap<string, readonly string[]>; readonly locked: boolean }) {
  const field = "subagents.models" as const;
  const saved = editor.groups.flatMap((group) => group.fields).find(({ id }) => id === field);
  const stored = saved?.saved.state === "value" && Array.isArray(saved.saved.value) ? saved.saved.value as readonly SettingsV2Row[] : [];
  const draft = editor.expanded[field];
  const edits: readonly SettingsV2RowEdit[] = draft?.kind === "rows" ? draft.rows : stored.map(({ handle }) => ({ handle, cells: {} }));
  const persist = (next: readonly SettingsV2RowEdit[]) => {
    const same = next.length === stored.length && next.every((row, i) => row.handle === stored[i]?.handle && !Object.keys(row.cells).length);
    editor.changeExpanded(field, same ? undefined : { kind: "rows", field, rows: next } satisfies SettingsV2Edit);
  };
  const change = (index: number, key: string, value: SettingsV2Scalar | null) => persist(edits.map((row, i) => {
    if (i !== index) return row;
    const original = stored.find(({ handle }) => handle === row.handle)?.cells[key];
    const cells = { ...row.cells };
    if (row.handle !== undefined && JSON.stringify(value) === JSON.stringify(original ?? null)) delete cells[key]; else cells[key] = value;
    return { ...row, cells };
  }));
  return <div className="sa-models" id="subagent-setting-subagents.models">
    <p className="settings-row-note">Short names for models helpers may use, in the order {label} is offered them. Listing a model also lets {label} pick it for any helper when it starts one, or switch a kept helper to it. A profile that names one directly doesn’t add it here.</p>
    {saved?.unavailable && <p className="settings-notice">This list can’t be safely shown here. Edit it in the agent folder.</p>}
    <ol className="sa-model-list">{rows.map((row, index) => {
      const name = String(row.cells.name ?? "");
      const users = usage.get(name) ?? [];
      return <li key={row.handle ?? `new-${index}`}>
        {row.handle !== undefined && stored.some((entry) => entry.handle === row.handle && entry.cells.name !== undefined) ? <code className="sa-choice-name">{name}</code>
          : <Text aria-label="Choice name" placeholder="name" maxLength={40} disabled={locked} value={name} onChange={(event) => change(index, "name", event.currentTarget.value || null)} />}
        <RoutePicker catalog={catalog} used={new Map()} label={`Model for ${name || "new choice"}`} disabled={locked} route={typeof row.cells.model === "string" ? { model: row.cells.model } : undefined} onModel={(model) => change(index, "model", model)} />
        <span className="settings-row-note">{users.length ? `Used by ${users.join(", ")}` : "Not used by a profile"}</span>
        <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Remove ${name || "new choice"}`} disabled={locked || users.length > 0} title={users.length ? `Used by ${users.join(", ")}. Change those first.` : undefined}
          onClick={() => persist(edits.filter((_, i) => i !== index))}><Icon name="close" size={14} /></button>
      </li>;
    })}</ol>
    {rows.length === 0 && <p className="settings-row-note">No model choices. Helpers use {label}’s model unless a profile names one.</p>}
    <button type="button" className="settings-button is-ghost cap-drawn" disabled={locked || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => persist([...edits, { cells: {} }])}><Icon name="new" size={14} />Add model choice</button>
  </div>;
}

function Inherited({ label, r, background, denied, navigate }: { readonly label: string; readonly r: ReturnType<typeof reader>; readonly background: SettingsV2BackgroundProjection | undefined; readonly denied: readonly string[]; readonly navigate: Navigate }) {
  const protection = protectionSummary(r, background, label);
  const network = r.value("sandbox.network.mode");
  const networkText: Record<string, string> = { none: "No network", localhost: "This machine only", allowlist: "Listed hosts", all: "Any host" };
  return <div className="sa-inherit">
    <dl>
      <div><dt>Protection</dt><dd><strong>{protection.title}.</strong> {protection.note}</dd></div>
      {typeof network === "string" && <div><dt>Network for commands</dt><dd>{networkText[network] ?? network} (saved)</dd></div>}
      <div><dt>Blocked for {label}</dt><dd>{denied.length ? <>{denied.join(", ")}. Also blocked for every helper.</> : "Nothing is blocked."}</dd></div>
      <div><dt>Never for helpers</dt><dd>Helpers never start or steer other helpers: Agent and AgentManage are never granted.</dd></div>
      <div><dt>MCP servers</dt><dd>Only the servers a profile or the shared settings list.</dd></div>
      {background?.protection && background.protection.retainedRoots > 0 && <div><dt>Earlier job storage</dt><dd>{plural(background.protection.retainedRoots, "folder")} from earlier background work {background.protection.required ? "stay protected" : "remain"}.</dd></div>}
    </dl>
    <p className="settings-row-note">These are saved settings. The sandbox engine isn’t started or checked here.</p>
    <p className="settings-row-note"><strong>Still in the agent folder:</strong> the trusted-host setting <code>processJobs.unsafeAllowUnprotectedState</code>, the job runtime cap and queue, the kept-helper storage folder, prompt file contents, and model pins with 1M context.</p>
    <button type="button" className="settings-button" onClick={() => navigate("capabilities")}>Sandbox and tool policy in Capabilities</button>
  </div>;
}

/** Leaf badge from this page's own drafts and issues only. */
export function subagentsBadgeCount(editor: AgentSettingsEditor): { readonly drafts: number; readonly issues: number } {
  const fields = Object.keys(editor.expanded ?? {}).filter((field) => field !== "peers" && ownedBySubagents(field as SettingsV2Field));
  return { drafts: fields.length, issues: (editor.expandedIssues ?? []).filter((issue) => issue.field !== undefined && issue.field !== "peers" && ownedBySubagents(issue.field)).length };
}

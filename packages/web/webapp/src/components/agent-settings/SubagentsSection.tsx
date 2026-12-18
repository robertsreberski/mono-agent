import { useId, useState } from "react";
import { SETTINGS_V2_MAX_ROWS, type SettingsV2Field, type SettingsV2Issue } from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { AgentSummary } from "../../types";
import { api } from "../../api";
import { Icon } from "../Icon";
import type { SettingsCatalog } from "./AgentSettingsField";
import { AgentSettingsBar, AgentSettingsNotices, AgentSettingsReview } from "./AgentSettingsReview";
import { ApprovedModels } from "./ApprovedModels";
import { expandedIssueContent, More, Text } from "./ExpandedSettings";
import type { useManagedSettingsOwner } from "./ManagedSettingsStatus";
import { catalogEfforts } from "./model-source";
import { refocus } from "./SettingsSheet";
import { SubagentProfileList } from "./SubagentProfileList";
import { SubagentProfileSheet } from "./SubagentProfileSheet";
import { BackgroundSetup, LimitFields } from "./SubagentsLimits";
import { backgroundStatus, Inherited, SETUP_ID, Summary } from "./SubagentsSummary";
import { MODELS_FIELD, profileIssues, profileViews, PROFILES_FIELD, subagentsReducer, table, tableEdit, type SubagentsAction, type SubagentsDraft } from "./subagent-draft";
import { availability, capacity, ownedBySubagents, reader, shortDuration, strings, SUBAGENT_DEFAULTS } from "./subagents-model";
import { useAgyListing } from "./use-agy-listing";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";
import "./subagents.css";

type Navigate = (target: "agent" | "capabilities") => void;

/** Open Approved models and put the keyboard on Add approved model: where a profile with no models points. */
function openModelChoices() {
  const details = document.getElementById("subagents-models")?.closest("details");
  if (details && !details.open) details.open = true;
  requestAnimationFrame(() => {
    details?.scrollIntoView({ block: "start", behavior: "instant" });
    details?.querySelector<HTMLElement>(".sa-add-choice")?.focus({ preventScroll: true });
  });
}
/** Why a table can't be edited here (too large or unreadable), or undefined. */
function unreadable(projection: ReturnType<ReturnType<typeof reader>["projection"]>, noun: string): string | undefined {
  if (projection === undefined || (projection.unavailable === undefined && (projection.saved.state === "value" || projection.saved.state === "unset"))) return undefined;
  return projection.saved.state === "oversized" ? `${projection.saved.count} ${noun} exceed what the console edits, so they stay as saved. Edit them in the agent folder.`
    : `The saved ${noun} can’t be read here, so they stay as saved. Run mono-agent validate, then edit them in the agent folder.`;
}

/** Settings → Subagents: a second entry into the same settings draft, never a separate save path. */
export function SubagentsSection({ agent, editor, catalog, navigate, compound, runningCount, mobile }: {
  readonly agent: AgentSummary; readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly navigate: Navigate;
  readonly compound: ReturnType<typeof useManagedSettingsOwner>["save"]; readonly runningCount: number | undefined; readonly mobile: boolean;
}) {
  const label = agent.label;
  const delegation = editor.groups.find(({ group }) => group === "delegation");
  const helpersOffered = agent.agentSettingsV2Helpers === true;
  const helpers = editor.groups.find(({ group }) => group === "helpers");
  const r = reader({ groups: editor.groups, expanded: editor.expanded });
  const background = helpers?.background;
  // Only an agent that speaks this console's subagent grammar can change anything here.
  const negotiated = delegation?.subagents === 2;
  const locked = !negotiated || !editor.canSubmit || !editor.current || editor.drift || editor.flight !== undefined || editor.saving || editor.error;
  // Why nothing can be changed now, for a sheet that stays open while the page locks.
  const lockReason = !locked ? undefined : !negotiated ? `This version of ${label} uses an earlier subagent format, so nothing can be added here.`
    : !editor.canSubmit ? `${label} isn’t reachable now, so nothing can be added until it is back.`
    : editor.flight !== undefined || editor.saving ? "A save is in progress. Add once it finishes."
    : `${label}’s settings changed or couldn’t be read. Reload them, then add.`;
  const blind = unreadable(r.projection(PROFILES_FIELD), "profiles") ?? unreadable(r.projection(MODELS_FIELD), "approved models");
  const tablesLocked = locked || blind !== undefined;
  const draft: SubagentsDraft = { profiles: table(r.saved(PROFILES_FIELD), editor.expanded[PROFILES_FIELD]), models: table(r.saved(MODELS_FIELD), editor.expanded[MODELS_FIELD]) };
  const views = profileViews(draft);
  const available = availability(r, background, label);
  const cap = capacity(r, background, available);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string>();
  const [announcement, announce] = useState("");
  const id = useId();
  const discovery = useAgyListing(delegation === undefined ? undefined : () => api.antigravityModelsV2(agent.sourceId, delegation.process),
    `${agent.sourceId}\n${delegation?.process.pid}\n${delegation?.process.startedAt}`, delegation?.process, undefined, editor.current);
  /** Applies one edit to the draft; false when the page is locked or the reducer refused it. */
  const dispatch = (action: SubagentsAction): boolean => {
    if (tablesLocked) return false;
    const next = subagentsReducer(draft, action);
    if (next.models !== draft.models) editor.changeExpanded(MODELS_FIELD, tableEdit(MODELS_FIELD, next.models));
    if (next.profiles !== draft.profiles) editor.changeExpanded(PROFILES_FIELD, tableEdit(PROFILES_FIELD, next.profiles));
    return next !== draft;
  };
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
  if (agent.status !== "online" && !editor.snapshot) return <p className="settings-notice">{label} is offline. Reconnect to view and change its subagents.</p>;
  if (agent.agentSettingsV2Groups?.includes("delegation") !== true) return <div className="sa-page"><p className="settings-notice">This version of {label} can’t edit subagents here. Update the agent, or use Capabilities → Subagents for manual setup.</p>
    <button type="button" className="settings-button" onClick={() => navigate("capabilities")}>Open Capabilities</button></div>;
  if (editor.groupFailures.delegation !== undefined || (editor.error && !delegation)) return <div className="settings-notice" role="alert">Subagent settings couldn’t be read. Nothing is assumed about them.
    <button type="button" className="settings-button" disabled={editor.loading} onClick={editor.refresh}>Retry</button></div>;
  if (!delegation) return <p className="settings-row-note" role="status">Reading subagent settings…</p>;
  const sheet = views.find((view) => view.key === open);
  const profileServerIssues = editor.expandedIssues.filter((issue) => issue.field === PROFILES_FIELD);
  return <div className="cap-editor cap-v2 sa-page">
    <span className="sr-only" role="status">{announcement}</span>
    <AgentSettingsNotices editor={editor} catalog={catalog} />
    {!negotiated && <p className="settings-notice">This version of {label} uses an earlier subagent format, so its subagent settings are read-only here. Update the agent to change them.</p>}
    <Summary cap={cap} available={available} label={label} r={r} background={background} editor={editor} locked={locked} activationLocked={blind !== undefined || available.tools === "unknown"} />
    <section className="sa-profiles" aria-labelledby={`${id}-profiles`}>
      <header className="sa-profiles-head">
        <div><h2 id={`${id}-profiles`}>Profiles</h2><p className="settings-row-note">{available.delegation ? `Named subagents ${label} can start.` : "Kept for when delegation is on; not used while it is off."} {views.length > 0 && `${views.length} of ${SETTINGS_V2_MAX_ROWS}.`}</p></div>
        <div className="sa-profiles-tools">
          {views.length > 3 && <Text type="search" aria-label="Search profiles" placeholder="Search profiles" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />}
          <button type="button" className="settings-button is-primary sa-new" disabled={tablesLocked || draft.profiles.rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => {
            dispatch({ type: "profile-add" }); setQuery(""); setOpen(`new-${views.filter((view) => view.isNew).length}`); announce("New profile added to your changes.");
          }}><Icon name="new" size={14} />New profile</button>
        </div>
      </header>
      {blind && <p className="settings-notice">{blind}</p>}
      <div id={`subagent-setting-${PROFILES_FIELD}`}>{profileServerIssues.map((issue, i) => <p key={i} className="settings-notice cap-error" role="alert">{expandedIssueContent(issue)}</p>)}</div>
      <SubagentProfileList views={views} removed={draft.profiles.stored.filter((row) => !draft.profiles.rows.some(({ handle }) => handle === row.handle))} query={query} locked={tablesLocked}
        full={draft.profiles.rows.length >= SETTINGS_V2_MAX_ROWS}
        incomplete={(view) => profileIssues(draft, view, catalogEfforts(catalog)).length > 0} onOpen={(view) => setOpen(view.key)}
        emptyNote={`${available.inline === "on" ? `${label} can still start inline subagents it describes itself. ` : ""}A profile gives a subagent a name, instructions, the models it may use and an access level.`}
        onRestore={(row) => { if (dispatch({ type: "profile-restore", handle: row.handle })) announce(`${String(row.cells.name ?? "Profile")} restored.`); }} />
    </section>
    <div className="sa-sections">
      <More title="Background and limits" count={cap.mode === "background" ? `${cap.atOnce} at once · ${shortDuration(cap.run.ms)} per run` : !available.delegation ? "Delegation off"
        : cap.mode === "off" ? "No subagent can start" : cap.mode === "unknown" ? "Tool policy not read" : backgroundStatus(available)} summaryId={SETUP_ID}>
        <BackgroundSetup r={r} editor={editor} label={label} helpersOffered={helpersOffered} locked={locked} blind={blind} profiles={views} />
        <LimitFields r={r} editor={editor} locked={locked} helpersOffered={helpersOffered && helpers !== undefined} background={background} />
      </More>
      <More title="Approved models" count={blind !== undefined ? "Not shown" : `${draft.models.rows.length} ${draft.models.rows.length === 1 ? "model" : "models"}`} summaryId="subagents-models">
        <ApprovedModels draft={draft} views={views} dispatch={dispatch} catalog={catalog} label={label} locked={tablesLocked} reason={blind} lockReason={lockReason} mobile={mobile} discovery={discovery} />
      </More>
      <More title="What subagents inherit" count="Read-only" summaryId="subagents-inherit">
        <Inherited label={label} r={r} background={background} denied={available.deniedKnown ? strings(r.value("tools.disallowedTools")) : undefined} navigate={navigate} available={available} />
      </More>
    </div>
    {Object.keys(editor.expanded).length > 0 && !owned && !editor.flight && <button className="settings-button" type="button" onClick={() => navigate("capabilities")}>Review all changes in Capabilities</button>}
    {owned && <><AgentSettingsBar editor={editor} agent={agent} restartLink={() => navigate("agent")} onDiscard={() => document.querySelector<HTMLElement>(".sa-new")?.focus()} />
      <AgentSettingsReview editor={editor} label={label} catalog={catalog} compound={compound} runningCount={runningCount} onIssue={() => navigate("capabilities")} onExpandedIssue={onExpandedIssue} /></>}
    {sheet && <SubagentProfileSheet key={sheet.key} draft={draft} view={sheet} dispatch={dispatch} catalog={catalog} label={label} locked={tablesLocked} mobile={mobile}
      promptFileUnavailable={r.projection(PROFILES_FIELD)?.promptPathUnavailable !== undefined} knownTools={delegation.knownTools} servers={delegation.mcpServers.map(({ name }) => name)}
      inherited={{ timeoutMs: typeof r.value("subagents.timeoutMs") === "number" ? r.value("subagents.timeoutMs") as number : SUBAGENT_DEFAULTS.timeoutMs,
        maxTurns: typeof r.value("subagents.maxTurns") === "number" ? r.value("subagents.maxTurns") as number : SUBAGENT_DEFAULTS.maxTurns }}
      issues={profileServerIssues} onClose={(message, then) => {
        const key = sheet.key; setOpen(undefined); if (message) announce(message);
        if (then === "models") { openModelChoices(); return; }
        refocus(() => document.getElementById(`subagent-profile-${key}`) ?? document.querySelector<HTMLElement>(".sa-new"));
      }} />}
  </div>;
}

/** Leaf badge from this page's own drafts and issues only. */
export function subagentsBadgeCount(editor: AgentSettingsEditor): { readonly drafts: number; readonly issues: number } {
  const fields = Object.keys(editor.expanded ?? {}).filter((field) => field !== "peers" && ownedBySubagents(field as SettingsV2Field));
  return { drafts: fields.length, issues: (editor.expandedIssues ?? []).filter((issue) => issue.field !== undefined && issue.field !== "peers" && ownedBySubagents(issue.field)).length };
}

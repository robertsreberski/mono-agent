import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_MAX_ROWS, type SettingsV2BackgroundProjection, type SettingsV2Edit, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { SUBAGENT_HARD_DENY } from "../../../../../contracts/src/subagent-tools.js";
import type { AntigravityListedModel } from "../../../../../contracts/src/antigravity.js";
import type { AgentSummary } from "../../types";
import { api } from "../../api";
import type { SettingsV2AntigravityModels } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { Icon } from "../Icon";
import { ModelName, RoutePicker, type SettingsCatalog } from "./AgentSettingsField";
import { canonicalRef } from "./agent-settings-presentation";
import { ModelChoicePicker, type AgyListing, type ChoiceValue } from "./ModelChoicePicker";
import { useAgyListing } from "./use-agy-listing";
import { AgentSettingsBar, AgentSettingsNotices, AgentSettingsReview } from "./AgentSettingsReview";
import { Checkbox, Duration, More, Select, Text, Tokens, expandedIssueContent, expandedLabels } from "./ExpandedSettings";
import type { useManagedSettingsOwner } from "./ManagedSettingsStatus";
import { SubagentProfileSheet } from "./SubagentProfileSheet";
import {
  ALL_CHOICES, ANTIGRAVITY_MAX_CHOICES, ANTIGRAVITY_MODE_LABEL, ANTIGRAVITY_ROUTE, ASIDES_NOTE, asideKey, type ProfileAside, CHOICES_ROUTE, choiceFollowers, choicePool, mergedCells, modelFormOf, poolTransition, SLOT_KEYS, sourceTransition, asideOf, carryAsides, type ProfileAsides, DEFAULT_FIELDS, SETUP_RUN_CHOICES, SUBAGENT_DEFAULTS, antigravityChoiceName, antigravityEffortCells, antigravityRowEfforts, availability, changeCell, isAntigravityChoice, type RoleChoice, capacity, choiceUsage, humanDuration, matchesSearch, neverForInline, neverForProfiles, ownedBySubagents, planSetup,
  profileRows, profileView, reader, rowsEdit, sharedDefaults, shortDuration, strings, type Availability, type Capacity, type FeatureState, type ProfileView, type Reader, type SetupPlan,
} from "./subagents-model";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";
import "./subagents.css";

type Navigate = (target: "agent" | "capabilities") => void;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const SETUP_ID = "subagents-background";
const SETUP_COUNT_ID = "subagents-setup-count";

/**
 * A frame after a sheet closes, put focus back on its origin, unless the person has already moved on: a picker or
 * sheet opened since (or its trigger), a field being typed in, or any press or key since the sheet closed keep focus.
 * On a loaded device that frame can land late, even after a picker was opened and closed again. Focus left in the
 * closing sheet, lost to the page, or on the page heading after phone Back still returns.
 */
function refocus(target: () => HTMLElement | null | undefined) {
  let pressed = false;
  const press = () => { pressed = true; };
  // The press or key that closed the sheet has already passed the window; only later ones count.
  window.addEventListener("pointerdown", press, { capture: true });
  window.addEventListener("keydown", press, { capture: true });
  requestAnimationFrame(() => {
    window.removeEventListener("pointerdown", press, { capture: true });
    window.removeEventListener("keydown", press, { capture: true });
    const active = document.activeElement;
    const movedOn = active instanceof HTMLElement && active.isConnected && active.closest("[data-closed]") === null
      && (pressed || active.closest("[data-open]") !== null || active.getAttribute("aria-expanded") === "true" || active.matches("input, textarea, select, [contenteditable='true']"));
    if (!movedOn) target()?.focus();
  });
}

/** Open the background setup and put the keyboard on its first control. */
function openSetup() {
  const details = document.getElementById(SETUP_ID)?.closest("details");
  if (details && !details.open) details.open = true;
  requestAnimationFrame(() => {
    details?.scrollIntoView({ block: "start", behavior: "instant" });
    document.getElementById(SETUP_COUNT_ID)?.focus({ preventScroll: true });
  });
}

/** Open Approved models and put the keyboard on Add approved model: where a profile's empty model list points. */
function openModelChoices() {
  const details = document.getElementById("subagents-models")?.closest("details");
  if (details && !details.open) details.open = true;
  requestAnimationFrame(() => {
    details?.scrollIntoView({ block: "start", behavior: "instant" });
    details?.querySelector<HTMLElement>(".sa-add-choice")?.focus({ preventScroll: true });
  });
}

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
  // Profiles, shared settings, approved models and activation depend on each
  // other. When one of them can't be read, edits to the others would be blind.
  const blind = !profilesReadable ? "The saved profiles can’t be read here, so shared settings, approved models and activation that depend on them are locked. Edit them in the agent folder."
    : helpersOffered && helpers === undefined ? "Shared profile settings couldn’t be read, so profiles, approved models and activation are locked until they are. Refresh to try again." : undefined;
  const profilesLocked = locked || blind !== undefined;
  const shared = sharedDefaults(r);
  const available = availability(r, background, label);
  const denied = available.deniedKnown ? strings(r.value("tools.disallowedTools")) : undefined;
  const { rows, stored, removed } = profileRows(r, editor.expanded);
  const profiles = rows.map((row, i) => profileView(row, i, stored, shared, available.denied, available.persistent));
  const cap = capacity(r, background, available);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string>();
  const [announcement, announce] = useState("");
  const id = useId();
  // What a profile's source change set aside lives with the draft itself, per profile: it survives closing the sheet and
  // leaving the page, and goes with the draft on discard, save or a rebase.
  // When an edit here brings the draft back to exactly what is saved, the draft (and its notes) is gone, but the form a
  // profile was narrowed to is still what switching it off should bring back. It is kept only on this page, for this agent
  // process and saved revision, and only while there is no draft at all: any draft carries it in its notes instead, so
  // discard, save, a rebase or Revert can't bring it back. It holds only model forms (which models, never sharing): what a
  // source's permissions, tools or limits set aside ends with the draft, so an abandoned mode or grant never returns.
  const [idle, setIdle] = useState<{ readonly key: string; readonly asides: ProfileAsides }>();
  const idleKey = delegation === undefined ? undefined : `${agent.sourceId}\n${delegation.revision}\n${delegation.process.pid}\n${delegation.process.startedAt}`;
  const drafted = editor.count > 0 || editor.notes !== undefined;
  useEffect(() => { if (drafted && idle !== undefined) setIdle(undefined); });
  const asides = (editor.notes?.[ASIDES_NOTE] as ProfileAsides | undefined) ?? (!drafted && idle !== undefined && idle.key === idleKey ? idle.asides : undefined);
  /** Returns what the edited profile keeps aside once this edit leaves no draft: its model forms only. */
  const persistProfiles = (next: readonly SettingsV2RowEdit[], change?: Parameters<typeof carryAsides>[3]): ProfileAside | undefined => {
    const kept = carryAsides(asides, rows, next, change);
    const edit = rowsEdit(next, stored);
    editor.changeExpanded("subagents.definitions", edit, { ...editor.notes, [ASIDES_NOTE]: kept });
    const others = Object.keys(editor.expanded).some((field) => field !== "subagents.definitions") || Object.keys(editor.changes).length > 0;
    const ended = edit === undefined && !others && idleKey !== undefined;
    const forms = ended ? modelFormsOnly(kept) : {};
    setIdle(ended && Object.keys(forms).length > 0 ? { key: idleKey!, asides: forms } : undefined);
    if (!ended || change === undefined || !("edited" in change)) return undefined;
    const { row: _row, ...aside } = forms[asideKey(next, change.edited)] ?? {};
    return aside;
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
  if (!supported) return <div className="sa-page"><p className="settings-notice">This version of {label} can’t edit subagents here. Update the agent, or use Capabilities → Subagents for manual setup.</p>
    <button type="button" className="settings-button" onClick={() => navigate("capabilities")}>Open Capabilities</button></div>;
  if (editor.groupFailures.delegation !== undefined || (editor.error && !delegation)) return <div className="settings-notice" role="alert">Subagent settings couldn’t be read. Nothing is assumed about them.
    <button type="button" className="settings-button" disabled={editor.loading} onClick={editor.refresh}>Retry</button></div>;
  if (!delegation) return <p className="settings-row-note" role="status">Reading subagent settings…</p>;
  const visible = profiles.filter((profile) => matchesSearch(profile, query));
  const modelsProjection = r.projection("subagents.models");
  // Approved models can be unset or read; anything else (too many to edit here, or unreadable) is not "none":
  // edits that depend on them (a profile's model, pin or Antigravity models, the shared model) stay locked.
  const choicesUnreadable = modelsProjection !== undefined && (modelsProjection.unavailable !== undefined || (modelsProjection.saved.state !== "value" && modelsProjection.saved.state !== "unset"))
    ? modelsProjection.saved.state === "oversized" ? `${modelsProjection.saved.count} approved models exceed what the console edits, so they and the models of profiles stay as saved. Edit them in the agent folder.`
      : "Approved models can’t be read here, so they and the models of profiles stay as saved. Edit them in the agent folder." : undefined;
  const choices = (() => { const raw = r.saved("subagents.models"); const draft = editor.expanded["subagents.models"];
    const base = Array.isArray(raw) ? raw as readonly SettingsV2Row[] : [];
    return draft?.kind === "rows" ? draft.rows.map((row) => ({ handle: row.handle, cells: { ...base.find(({ handle }) => handle === row.handle)?.cells, ...row.cells } }))
      : base.map(({ handle, cells }) => ({ handle, cells })); })();
  // An alias edit here reaches the draft only when it is well formed, not reserved and not another's, so a valid owner is
  // never replaced by an invalid one. An unsaved alias that isn't well formed (say from another editor) is in no pool.
  const savedModels = (() => { const raw = r.saved("subagents.models"); return Array.isArray(raw) ? raw as readonly SettingsV2Row[] : []; })();
  const reservedNames = [...ROUTE_NAMES, ...profiles.map(({ name }) => name).filter(Boolean)];
  const offered = offeredChoices(choices, savedModels);
  // Native and Antigravity approved models share one list and name space, never each other's routes.
  const choiceNames = offered.filter(({ cells }) => !isAntigravityChoice(cells)).map(({ cells }) => String(cells.name ?? "")).filter(Boolean);
  const cliChoices = offered.filter(({ cells }) => isAntigravityChoice(cells) && typeof cells.name === "string" && typeof cells.antigravityModel === "string")
    .map(({ cells }) => ({ name: String(cells.name), id: String(cells.antigravityModel), ...(typeof cells.label === "string" ? { label: cells.label } : {}),
      ...(antigravityRowEfforts(cells) === undefined ? {} : { efforts: antigravityRowEfforts(cells)! }) }));
  const roleChoices = roleChoicesOf(offered);
  // Profiles running their only Antigravity model without naming it: approving a second one offers to keep it as theirs.
  const implicitProfiles = profiles.flatMap((profile, i) => profile.cells.model === ANTIGRAVITY_ROUTE && typeof profile.cells.antigravityModel !== "string"
    && !Array.isArray(profile.cells.antigravityChoices) && typeof profile.cells.antigravityDefault !== "string" && profile.name !== "" ? [i] : []);
  const implicit = cliChoices.length === 1 && implicitProfiles.length > 0 ? { sole: cliChoices[0]!.name, profiles: implicitProfiles.map((i) => profiles[i]!.name),
    keep: (choice: string) => persistProfiles(rows.map((row, i) => implicitProfiles.includes(i) ? changeCell(row, stored, "antigravityDefault", choice) : row)) } : undefined;
  const usage = choiceUsage(profiles, shared, offered.map(({ cells }) => cells));
  /** The agent offers "Allow all approved models" to this console: new profiles start with it on. */
  const allModels = delegation.subagentAllModels === true && delegation.antigravity === true;
  /** On top of that, the agent negotiated its configured default model as a profile's default. Never selected for a profile by itself. */
  const agentDefault = allModels && delegation.subagentAgentDefault === true;
  const followers = allModels ? choiceFollowers(profiles, roleChoices) : new Map<string, readonly string[]>();
  const following = allModels ? profiles.filter((profile) => profile.role?.all === true) : [];
  const joiners = following.map(({ name }) => name || "New profile");
  // A new profile allows every approved model where the agent offers it and approved models can be read: its default is
  // the shared model when that is approved, else asked for (never the list's first). With none approved yet it runs the
  // shared or the agent's own model, and points to Approved models.
  const approvedNames = roleChoices.map(({ name }) => name);
  const newProfileCells: Record<string, SettingsV2Scalar> = allModels && choicesUnreadable === undefined && approvedNames.length > 0
    ? { model: CHOICES_ROUTE, modelChoices: ALL_CHOICES, ...(shared.model !== undefined && approvedNames.includes(shared.model) ? { defaultModel: shared.model } : {}) } : {};
  /**
   * Approved models changed in the draft can give a profile that follows every approved model a source it didn't have, or
   * take one away, without the profile being edited. Its set-aside settings for that source come back (or are set aside)
   * in the same draft at once, so Review never sees it widened to shared tools or left with settings it can't use.
   * A new, unsaved profile that only ran the shared or agent's model because nothing was approved yet starts allowing
   * every approved model with the first one, as it would have been created; its default is asked for unless the shared
   * model is approved. Saved profiles are never widened, and own native settings are never set aside for it.
   */
  const reconcilePools = (next: readonly ChoiceRow[]) => {
    if (!allModels || choicesUnreadable !== undefined || !profilesReadable) return;
    const view = (list: readonly RoleChoice[]) => ({ sourceOf: (name: string) => list.find((choice) => choice.name === name)?.source, pool: choicePool(list) });
    const nextChoices = roleChoicesOf(offeredChoices(next, savedModels));
    const before = view(roleChoices), after = view(nextChoices);
    const nextNames = nextChoices.map(({ name }) => name);
    const firstApproved = approvedNames.length === 0 && nextNames.length > 0;
    let current = rows, kept = asides, changed = false;
    for (let i = 0; i < current.length; i++) {
      const cells = mergedCells(current[i]!, stored), aside = asideOf(kept, current, i) ?? {};
      const widen = firstApproved && current[i]!.handle === undefined && modelFormOf(cells.model) === "inherit" && (after.pool.native || SLOT_KEYS.native.every((key) => cells[key] === undefined));
      const result = widen ? sourceTransition(cells, aside, { model: CHOICES_ROUTE, modelChoices: ALL_CHOICES, defaultModel: shared.model !== undefined && nextNames.includes(shared.model) ? shared.model : null },
        after.sourceOf, false, false, after.pool) : poolTransition(cells, aside, before, after);
      if (result === undefined) continue;
      const nextRows = current.map((row, j) => j === i ? Object.entries(result.cells).reduce((acc, [key, value]) => changeCell(acc, stored, key, value), row) : row);
      kept = carryAsides(kept, current, nextRows, { edited: i, aside: result.aside });
      current = nextRows;
      changed = true;
    }
    if (changed) editor.changeExpanded("subagents.definitions", rowsEdit(current, stored), { ...editor.notes, [ASIDES_NOTE]: kept });
  };
  const sheetProfile = open === undefined ? undefined : profiles.find((profile) => profile.key === open);
  const ownedDrafts = Object.keys(editor.expanded).length;
  return <div className="cap-editor cap-v2 sa-page">
    <span className="sr-only" role="status">{announcement}</span>
    <AgentSettingsNotices editor={editor} catalog={catalog} />
    {!helpersOffered && <p className="settings-notice">This version of {label} doesn’t offer shared profile settings or background work to the console. They stay read-only here; update the agent to change them.</p>}
    {helpersFailed && <div className="settings-notice" role="alert"><strong>Shared profile settings couldn’t be read.</strong> Profiles, approved models and activation are locked so they aren’t changed without them.
      <button type="button" className="settings-button" disabled={editor.loading} onClick={editor.refresh}>Retry</button></div>}
    <Summary cap={cap} available={available} label={label} r={r} background={background} editor={editor} locked={locked} activationLocked={blind !== undefined || available.tools === "unknown"} />
    <section className="sa-profiles" aria-labelledby={`${id}-profiles`}>
      <header className="sa-profiles-head">
        <div><h2 id={`${id}-profiles`}>Profiles</h2><p className="settings-row-note">{available.delegation ? `Named subagents ${label} can start.` : "Kept for when delegation is on; not used while it is off."} {profiles.length > 0 && `${profiles.length} of ${SETTINGS_V2_MAX_ROWS}.`}</p></div>
        <div className="sa-profiles-tools">
          {profiles.length > 3 && <Text type="search" aria-label="Search profiles" placeholder="Search profiles" value={query} onChange={(event) => setQuery(event.currentTarget.value)} />}
          <button type="button" className="settings-button is-primary sa-new" disabled={profilesLocked || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => {
            const key = `new-${rows.length}`; persistProfiles([...rows, { cells: newProfileCells }]); setQuery(""); setOpen(key); announce("New profile added to your changes.");
          }}><Icon name="new" size={14} />New profile</button>
        </div>
      </header>
      {blind && profilesReadable && <p className="settings-notice">{blind}</p>}
      <div id="subagent-setting-subagents.definitions">{editor.expandedIssues.filter((issue) => issue.field === "subagents.definitions").map((issue, i) => <p key={i} className="settings-notice cap-error" role="alert">{expandedIssueContent(issue)}</p>)}</div>
      {!profilesReadable ? <p className="settings-notice">{definitions?.saved.state === "oversized" ? `${definitions.saved.count} saved profiles exceed what the console edits.` : "The saved profiles can’t be shown safely here."} They stay intact, and shared settings, approved models and activation are locked with them. Run <code>mono-agent validate</code>, then edit them in the agent folder.</p>
        : profiles.length === 0 && removed.length === 0 ? <div className="sa-empty"><strong>No profiles yet.</strong><p className="settings-row-note">{available.inline === "on" ? `${label} can still start inline subagents it describes itself. ` : ""}A profile gives a subagent a name, instructions, a model and tools you choose.</p></div>
        : <ul className="sa-profile-list" aria-label="Profiles">
          {visible.map((profile) => <li key={profile.key}><ProfileRow profile={profile} catalog={catalog} label={label} roleChoices={roleChoices} choicesKnown={choicesUnreadable === undefined} allModels={allModels} onOpen={() => setOpen(profile.key)} /></li>)}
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
    <More title="Background and limits" count={cap.mode === "background" ? `${cap.atOnce} at once · ${shortDuration(cap.run.ms)} per run` : !available.delegation ? "Delegation off"
      : cap.mode === "off" ? "No subagent can start" : cap.mode === "unknown" ? "Tool policy not read" : backgroundStatus(available)} summaryId={SETUP_ID}>
      <BackgroundSetup r={r} editor={editor} label={label} helpersOffered={helpersOffered} locked={locked} blind={blind} profiles={profiles} />
      <LimitFields r={r} editor={editor} locked={locked} helpersOffered={helpersOffered && helpers !== undefined} background={background} />
    </More>
    <More title="Shared profile settings" count={Object.keys(shared).length ? plural(Object.keys(shared).length, "setting") + " shared" : "None"} summaryId="subagents-shared">
      <SharedSettings r={r} editor={editor} catalog={catalog} label={label} choices={choiceNames} profiles={profiles} modelLocked={choicesUnreadable !== undefined}
        locked={locked || !helpersOffered || helpers === undefined || !profilesReadable} reason={!helpersOffered ? `Update ${label} to change shared profile settings here.` : blind} />
    </More>
    <More title="Approved models" count={choicesUnreadable !== undefined ? "Not shown" : choices.length ? plural(choices.length, "model") : "None"} summaryId="subagents-models">
      <ModelChoices editor={editor} catalog={catalog} label={label} rows={choices} usage={usage} followers={followers} allModels={allModels} joiners={joiners} onRows={reconcilePools} antigravityOffered={delegation.antigravity === true} mobile={mobile}
        reserved={reservedNames} implicit={implicit}
        discover={() => api.antigravityModelsV2(agent.sourceId, delegation.process)} scope={`${agent.sourceId}\n${delegation.process.pid}\n${delegation.process.startedAt}`} process={delegation.process}
        locked={locked || choicesUnreadable !== undefined || blind !== undefined} reason={choicesUnreadable ?? blind} />
    </More>
    <More title="What subagents inherit" count="Read-only" summaryId="subagents-inherit">
      <Inherited label={label} r={r} background={background} denied={denied} navigate={navigate} available={available} />
    </More>
    </div>
    {ownedDrafts > 0 && !owned && !editor.flight && <button className="settings-button" type="button" onClick={() => navigate("capabilities")}>Review all changes in Capabilities</button>}
    {owned && <><AgentSettingsBar editor={editor} agent={agent} restartLink={() => navigate("agent")} onDiscard={() => document.querySelector<HTMLElement>(".sa-new")?.focus()} />
      <AgentSettingsReview editor={editor} label={label} catalog={catalog} compound={compound} runningCount={runningCount} onIssue={() => navigate("capabilities")} onExpandedIssue={onExpandedIssue} /></>}
    {sheetProfile && <SubagentProfileSheet key={sheetProfile.key} profile={sheetProfile} index={profiles.indexOf(sheetProfile)} rows={rows} stored={stored} shared={shared} label={label}
      catalog={catalog} locked={profilesLocked} mobile={mobile} promptFileUnavailable={definitions?.promptPathUnavailable !== undefined}
      knownTools={delegation.knownTools} servers={delegation.mcpServers.map(({ name }) => name)} names={profiles.filter((p) => p !== sheetProfile).map(({ name }) => name)}
      inherited={{ timeoutMs: typeof r.value("subagents.timeoutMs") === "number" ? r.value("subagents.timeoutMs") as number : SUBAGENT_DEFAULTS.timeoutMs,
        maxTurns: typeof r.value("subagents.maxTurns") === "number" ? r.value("subagents.maxTurns") as number : SUBAGENT_DEFAULTS.maxTurns }}
      issues={editor.expandedIssues.filter((issue) => issue.field === "subagents.definitions")} antigravityOffered={delegation.antigravity === true} allModels={allModels} agentDefault={agentDefault} cliChoices={cliChoices} roleChoices={roleChoices} {...(choicesUnreadable === undefined ? {} : { choicesUnreadable })}
      aside={asideOf(asides, rows, profiles.indexOf(sheetProfile)) ?? {}} persist={persistProfiles} onClose={(message, then) => {
        const key = sheetProfile.key; setOpen(undefined); if (message) announce(message);
        if (then === "models") { openModelChoices(); return; }
        refocus(() => document.getElementById(`subagent-profile-${key}`) ?? document.querySelector<HTMLElement>(".sa-new"));
      }} />}
  </div>;
}

function ProfileRow({ profile, catalog, label, roleChoices, choicesKnown, allModels, onOpen }: { readonly profile: ProfileView; readonly catalog: SettingsCatalog; readonly label: string;
  readonly roleChoices: readonly RoleChoice[]; readonly choicesKnown: boolean; readonly allModels: boolean; readonly onOpen: () => void }) {
  const role = profile.role;
  // Without readable approved models, where a role's turns run is unknown: never "Native", and its saved sharing and mode stay in view.
  // Following every approved model, its sources are those of every approved model.
  // The agent's default model runs natively, whatever is approved.
  const roleSources = role === undefined || !choicesKnown ? undefined : role.all ? { native: role.agentDefault === true || roleChoices.some((choice) => choice.source === "native"), agy: roleChoices.some((choice) => choice.source === "agy") }
    : { native: role.choices.some((name) => roleChoices.some((choice) => choice.name === name && choice.source === "native")),
      agy: role.choices.some((name) => roleChoices.some((choice) => choice.name === name && choice.source === "agy")) };
  const roleModels = role === undefined ? "" : role.all ? `All models${role.agentDefault ? ` · ${label}’s default model` : role.default ? ` · ${role.default}` : ""}`
    : `${plural(role.choices.length, "model")}${role.default ? ` · ${role.default}` : role.choices.length === 1 ? ` · ${role.choices[0]}` : ""}`;
  const roleTitle = role === undefined ? undefined : role.all ? "Every approved model, now and later" : `Picks among ${role.choices.join(", ")}`;
  const model = profile.model.value;
  const instructions = profile.instructions;
  // Facts name only what this profile sets itself; shared values are the norm.
  return <button type="button" id={`subagent-profile-${profile.key}`} className="sa-profile" onClick={onOpen} aria-haspopup="dialog">
    <span className="sa-profile-main"><span className="sa-profile-name">{profile.name || "New profile"}{profile.isNew ? <span className="settings-chip is-accent">New</span> : profile.dirty && <span className="settings-chip is-warning">Edited</span>}</span>
      <span className="sa-profile-desc">{profile.description || "No description yet"}</span></span>
    <span className="sa-profile-facts">
      {role && !roleSources ? <>
        <span className="sa-fact is-own" title={roleTitle}><Icon name="agent" size={12} />{roleModels}</span>
        <span className="sa-fact" title="Approved models can’t be read here">Sources not known</span>
        {(role.shared || role.all || profile.cells.antigravityMode !== undefined) && <span className={`sa-fact${role.mode === "skip-permissions" ? " is-danger" : ""}`} title="Antigravity mode">{ANTIGRAVITY_MODE_LABEL[role.mode] ?? role.mode}{role.shared || role.all ? " · shared with Antigravity" : " · not shared"}</span>}
      </> : role && roleSources ? <>
        <span className={`sa-fact${role.all ? "" : " is-own"}`} title={roleTitle}><Icon name="agent" size={12} />{roleModels}</span>
        <span className="sa-fact" title="Where its turns run">{roleSources.native && roleSources.agy ? "Native + Antigravity" : roleSources.agy ? "Antigravity" : "Native"}</span>
        {roleSources.agy && <span className={`sa-fact${role.mode === "skip-permissions" ? " is-danger" : ""}`} title="Antigravity mode">{ANTIGRAVITY_MODE_LABEL[role.mode] ?? role.mode}{role.shared || role.all ? "" : " · not shared"}</span>}
        {roleSources.native && <span className={`sa-fact${profile.tools.source === "own" ? " is-own" : ""}`} title="Native tools"><Icon name="settings" size={12} />{plural(profile.tools.usable, "tool")}{profile.tools.source === "read-only" ? " · read-only" : ""}</span>}
      </> : profile.antigravity ? <>
        <span className="sa-fact is-own" title="Runs in Antigravity"><Icon name="agent" size={12} />Antigravity{profile.antigravity.model ? ` · ${profile.antigravity.model}`
          : profile.antigravity.choices ? ` · ${plural(profile.antigravity.choices.length, "model")}` : profile.antigravity.default ? ` · ${profile.antigravity.default}` : " · approved models"}</span>
        <span className={`sa-fact${profile.antigravity.mode === "skip-permissions" ? " is-danger" : ""}`} title="Antigravity mode">{ANTIGRAVITY_MODE_LABEL[profile.antigravity.mode] ?? profile.antigravity.mode} · own tools</span>
      </> : <>
      <span className={`sa-fact${profile.model.source === "own" ? " is-own" : ""}`} title={`${profile.model.source === "own" ? "Own model" : "Model"}${allModels ? `; ${label} may pick another approved native model per call` : ""}`}><Icon name="agent" size={12} />{model === undefined ? `${label}’s model` : profile.model.choice ? profile.model.choice : <ModelName model={model} catalog={catalog} />}</span>
      <span className={`sa-fact${profile.tools.source === "own" ? " is-own" : ""}`} title={profile.tools.source === "own" ? "Own tools" : profile.tools.source === "read-only" ? "Read-only set" : "Shared tools"}><Icon name="settings" size={12} />{plural(profile.tools.usable, "tool")}{profile.tools.source === "read-only" ? " · read-only" : ""}</span>
      </>}
      <span className="sa-fact" title="Instructions">{instructions.kind === "file" ? <code>{instructions.path}</code> : instructions.kind === "none" ? "No instructions" : `${instructions.bytes.toLocaleString()} B written here`}</span>
    </span>
    <Icon name="chevron" size={14} className="sa-profile-chevron" />
  </button>;
}

function Summary({ cap, available, label, r, background, editor, locked, activationLocked }: { readonly cap: Capacity; readonly available: Availability; readonly label: string; readonly r: Reader;
  readonly background: SettingsV2BackgroundProjection | undefined; readonly editor: AgentSettingsEditor; readonly locked: boolean; readonly activationLocked: boolean }) {
  const [why, setWhy] = useState(false);
  const binding = cap.binding[0];
  const protection = protectionSummary(r, background, label);
  const delegationDraft = r.dirty("subagents.enabled");
  const savedOn = r.saved("subagents.enabled") === true;
  return <section className="sa-summary" aria-label="At a glance">
    <div className="sa-tile">
      <span className="sa-tile-label">Delegation</span>
      <strong className="sa-tile-value">{available.delegation ? "On" : "Off"}{delegationDraft && <span className="settings-chip is-warning">Draft</span>}
        {available.starts === "blocked" && <span className="settings-chip is-warning">Can’t start</span>}</strong>
      <span className="sa-tile-note">{delegationNote(available, label)}</span>
      <span className="sa-tile-actions">
        {delegationDraft ? <button type="button" className="settings-button is-ghost" disabled={locked} onClick={() => editor.changeExpanded("subagents.enabled")}>Revert</button>
          : savedOn ? <button type="button" className="settings-button is-ghost" disabled={locked} onClick={() => editor.changeExpanded("subagents.enabled", { kind: "set", field: "subagents.enabled", value: false })}>Turn off</button>
          : <button type="button" className="settings-button is-accent" disabled={locked || activationLocked || editor.count > 0} onClick={() => void editor.reviewChanges("subagents-enable")}
            title={editor.count > 0 ? "Review or discard your other changes first." : undefined}>Turn on delegation…</button>}
      </span>
    </div>
    <div className="sa-tile">
      <span className="sa-tile-label">At once</span>
      <strong className="sa-tile-value">{cap.mode === "off" ? "None" : cap.mode === "unknown" ? "Not known" : cap.mode === "background" ? `Up to ${cap.atOnce} in the background` : `Up to ${cap.atOnce} per reply`}</strong>
      <span className="sa-tile-note">{cap.mode === "off" || cap.mode === "unknown" ? available.reasons[0] : cap.mode === "background"
        ? <>In one conversation. Limited by {binding!.label.toLowerCase()} ({binding!.value}).</>
        : <>While the reply waits. No background subagents: {available.reasons[0]?.replace(/\.$/u, "").toLowerCase()}.</>}{" "}
        {(cap.mode === "reply" || cap.mode === "background") && <button type="button" className="sa-link" aria-expanded={why} onClick={() => setWhy(!why)}>Why?</button>}</span>
      <span className="sa-tile-actions"><button type="button" className="settings-button is-accent sa-setup-shortcut" onClick={openSetup}>Set up background…</button></span>
    </div>
    <div className="sa-tile">
      <span className="sa-tile-label">Each run</span>
      <strong className="sa-tile-value">{cap.run.limitedBy === "job-runtime-cap" ? "About" : "Up to"} {humanDuration(cap.run.ms)}</strong>
      <span className="sa-tile-note">or {cap.run.turns} model turns, whichever comes first{cap.run.limitedBy === "job-runtime-cap" ? "; an estimate under the background job limit set in the agent folder" : ""}.</span>
    </div>
    <div className={`sa-tile${protection.tone === "danger" ? " is-danger" : protection.tone === "warning" ? " is-warning" : ""}`}>
      <span className="sa-tile-label">Protection</span>
      <strong className="sa-tile-value">{protection.title}</strong>
      <span className="sa-tile-note">{protection.note}</span>
    </div>
    {why && (cap.mode === "reply" || cap.mode === "background") && <div className="sa-why" role="region" aria-label="What limits subagents at once">
      <p className="settings-row-note">The smallest of these applies. It is a configured ceiling, not a promise of free slots right now.</p>
      <dl>{cap.limits.map((limit) => <div key={limit.id} className={cap.binding.includes(limit) ? "is-binding" : undefined}><dt>{limit.label}{limit.shared && <span className="settings-chip">Shared</span>}</dt>
        <dd><strong>{limit.value}</strong>{limit.set ? "" : " · default"}{cap.binding.includes(limit) && <span className="settings-chip is-warning">Limits now</span>}<small>{limit.note}</small></dd></div>)}</dl>
      {cap.mode === "reply" && <p className="settings-row-note">Background subagents need all of these: {["delegation on", `Agent and AgentManage allowed for ${label}`, "persistent subagents on", "background work on and usable"].join(", ")}. Missing now: {available.reasons.join(" ")}</p>}
      {cap.queue && <p className="settings-row-note">More background work waits in a queue of {cap.queue.max} for up to {humanDuration(cap.queue.ageMs)}, then fails. A full queue refuses at once. A restart stops all background work.</p>}
    </div>}
  </section>;
}

const featureText = (state: FeatureState) => state === "on" ? "on" : state === "off" ? "off" : state === "blocked" ? "blocked" : "not known";

/** Configured settings next to what can actually run, given the agent's own tools. */
function delegationNote(available: Availability, label: string): string {
  if (!available.delegation) return `${label} doesn’t start subagents.`;
  if (available.starts === "blocked") return `Turned on, but no subagent can start: ${available.agentTool === "denied" ? "Agent is always blocked" : "Agent isn’t on the tool list"} for ${label}.`;
  if (available.starts === "unknown") return `Turned on. ${label}’s tool policy couldn’t be read here, so nothing is claimed about what can start.`;
  const persistentWhy = available.persistent === "blocked" ? ` (${available.manageTool === "denied" ? "AgentManage is blocked" : "AgentManage isn’t allowed"}: only one-off subagents run, while the reply waits)`
    : available.persistent === "unknown" ? " (AgentManage couldn’t be checked)" : "";
  return `Inline subagents ${featureText(available.inline)} · persistent ${featureText(available.persistent)}${persistentWhy}.`;
}

/** The background state for the folded section: off is a setting, not unavailability. */
function backgroundStatus(available: Availability): string {
  if (available.persistent !== "on") return available.persistentSet ? "Persistent subagents can’t run" : "Persistent subagents off";
  return available.background === "off" ? "Background off" : available.background === "blocked" ? "Background blocked" : available.background === "unknown" ? "Background not reported" : "Background unavailable";
}

/** Saved protection only; a draft is named as unsaved, and nothing unreported is assumed. */
function protectionSummary(r: Reader, background: SettingsV2BackgroundProjection | undefined, label: string): { readonly title: string; readonly note: string; readonly tone?: "warning" | "danger" } {
  const savedMode = r.saved("sandbox.mode");
  const reported = r.group("sandbox") !== undefined;
  const drafted = r.dirty("sandbox.mode") || r.dirty("processJobs.enabled") ? " Your unsaved changes may change this; Review shows how." : "";
  if (background?.saved?.unprotectedState) return { title: "Unprotected job storage", tone: "danger", note: `The trusted-host setting in the agent folder keeps background job storage unprotected, as saved. Change it there.${drafted}` };
  if (background?.protection?.blocked) return { title: "Needs attention", tone: "danger", note: `Background protection state can’t be read, so commands and turns are refused. Run mono-agent doctor in the agent folder.${drafted}` };
  if (savedMode === "native") return { title: "Native sandbox, as saved", note: `Subagents run inside ${label}’s sandbox. The engine isn’t checked here.${drafted}` };
  if (background?.protection?.required) return { title: "Native sandbox required", tone: "warning", note: `Saved background settings protect job storage with the native sandbox. Without a working sandbox, commands and turns are refused. Not checked here.${drafted}` };
  // Without the background projection, retained job storage may still need protection.
  if (background === undefined || background.support === "invalid" || background.protection === undefined || !reported) {
    return { title: "Not fully reported", note: `Saved sandbox: ${savedMode === "off" ? "off" : savedMode === undefined ? "not set" : String(savedMode)}. This agent doesn’t report whether background job storage needs protection.${drafted}` };
  }
  if (savedMode === "off") return { title: "No sandbox, as saved", note: `${label}’s saved config turns the sandbox off; subagents inherit that.${drafted}` };
  return { title: "No sandbox set, as saved", note: `Subagents inherit ${label}’s setting.${drafted}` };
}

function useField(editor: AgentSettingsEditor, field: SettingsV2Field) {
  return { set: (value: SettingsV2Scalar | undefined) => editor.changeExpanded(field, value === undefined ? { kind: "unset", field } : { kind: "set", field, value }), revert: () => editor.changeExpanded(field) };
}

function FieldRow({ field, label, editor, r, locked, kind, note, fallback, min = 1, max, options, ineffective }: {
  readonly field: SettingsV2Field; readonly label?: string; readonly editor: AgentSettingsEditor; readonly r: Reader; readonly locked: boolean;
  readonly kind: "number" | "boolean" | "duration" | "tools"; readonly note?: ReactNode; readonly fallback?: number | boolean; readonly min?: number; readonly max?: number;
  readonly options?: readonly string[]; readonly ineffective?: (name: string) => boolean;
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
  else if (kind === "tools") control = <Tokens value={strings(value)} options={options} noun="tool" disabled={disabled} set={set} {...(ineffective ? { ineffective } : {})} />;
  else control = <Text id={controlId} type="number" min={min} max={max} step={1} disabled={disabled} placeholder={fallback === undefined ? "Default" : String(fallback)}
    value={typeof value === "number" ? value : ""} onChange={(event) => {
      const raw = event.currentTarget.value;
      if (raw === "") { set(undefined); return; }
      const next = event.currentTarget.valueAsNumber;
      if (Number.isSafeInteger(next) && next >= min && (max === undefined || next <= max)) set(next);
    }} />;
  return <div className="cap-v2-cell sa-field" id={`subagent-setting-${field}`} data-dirty={r.dirty(field) || undefined}>
    <label htmlFor={kind === "tools" ? undefined : controlId}>{name}</label>
    <div>{control}{note && <p className="settings-row-note">{note}</p>}
      {unavailable && <p className="settings-row-note">{unavailable.code === "platform-unsupported" ? "Background work isn’t available on Windows." : unavailable.code === "opaque-value" ? "This saved value can’t be safely shown here. Edit it in the agent folder." : "Not available here."}</p>}
      {issue && <p className="settings-row-note cap-error" role="alert">{expandedIssueContent(issue)}</p>}</div>
    <div className="cap-v2-aside">{value === undefined ? <span>Default</span> : <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Use default for ${name}`} disabled={disabled} onClick={() => set(undefined)}>Use default</button>}
      {r.dirty(field) && <button type="button" className="cap-revert" disabled={locked} onClick={revert}>Revert</button>}</div>
  </div>;
}

function BackgroundSetup({ r, editor, label, helpersOffered, locked, blind, profiles }: { readonly r: Reader; readonly editor: AgentSettingsEditor; readonly label: string; readonly helpersOffered: boolean;
  readonly locked: boolean; readonly blind: string | undefined; readonly profiles: readonly ProfileView[] }) {
  const background = r.group("helpers")?.background;
  const [atOnce, setAtOnce] = useState(8);
  const [runMs, setRunMs] = useState<number>(SUBAGENT_DEFAULTS.timeoutMs);
  const [drafted, setDrafted] = useState(false);
  const plan = planSetup(r, background, { atOnce, runMs }, { label, helpers: helpersOffered, profiles, blind });
  const loaded = background?.loaded;
  const id = useId();
  const draft = (edits: readonly SettingsV2Edit[]) => { for (const edit of edits) editor.changeExpanded(edit.field, edit); };
  return <div className="sa-setup">
    <div className="sa-setup-head"><h3>Set up background subagents</h3>
      <p className="settings-row-note">Background (persistent) subagents keep working after {label} replies, then report back to the conversation that started them. Only the settings that need to change are drafted.</p>
      <p className="settings-row-note">Room for is a target, not a cap, for one conversation: setup raises lower limits to reach it and never lowers a higher one. Time per run is set as chosen.</p></div>
    <div className="sa-setup-controls">
      <label htmlFor={SETUP_COUNT_ID}>Room for<Select id={SETUP_COUNT_ID} value={atOnce} disabled={locked} onChange={(event) => { setAtOnce(Number(event.currentTarget.value)); setDrafted(false); }}>
        {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n} value={n}>{n} at once</option>)}</Select></label>
      <label htmlFor={`${id}-run`}>Each run up to<Select id={`${id}-run`} value={runMs} disabled={locked} onChange={(event) => { setRunMs(Number(event.currentTarget.value)); setDrafted(false); }}>
        {SETUP_RUN_CHOICES.map((ms) => <option key={ms} value={ms}>{humanDuration(ms)}</option>)}</Select></label>
    </div>
    {plan.blockers.length > 0 ? <ul className="sa-setup-blockers" aria-label="What stops setup">{plan.blockers.map((blocker) => <li key={blocker.text}>{blocker.text}
        {blocker.action && <button type="button" className="settings-button" disabled={locked} onClick={() => draft(blocker.action!.edits)}>{blocker.action.label}</button>}</li>)}</ul>
      : <>{plan.lines.length > 0 && <><ul className="sa-setup-lines" aria-label="Changes setup drafts">{plan.lines.map((line) => <li key={line.field}><span>{line.label}</span><span className="cap-before">{line.from}</span><span aria-hidden="true">→</span><strong>{line.to}</strong></li>)}</ul>
        <button type="button" className="settings-button is-primary" disabled={locked} onClick={() => { draft(plan.edits); setDrafted(true); }}>Draft {plural(plan.edits.length, "change")}</button></>}
        <SetupStatus plan={plan} atOnce={atOnce} runMs={runMs} drafted={drafted} /></>}
    {plan.notes.length > 0 && <ul className="sa-setup-notes">{plan.notes.map((text) => <li key={text}>{text}</li>)}</ul>}
    <p className="settings-row-note">Background work is shared: subagents, background commands and background peer calls in every conversation use the same slots. Review shows what this allows before anything is saved.</p>
    {background && <dl className="sa-states" aria-label="Background work states">
      <div><dt>Saved</dt><dd>{background.saved ? background.saved.enabled ? `On · ${background.saved.maxActivePerConversation} per conversation · ${background.saved.maxConcurrent} across the agent` : "Off" : "Can’t be read"}</dd></div>
      {(r.dirty("processJobs.enabled") || r.dirty("processJobs.maxActivePerConversation") || r.dirty("processJobs.maxConcurrent")) && <div><dt>Your draft</dt><dd>{(r.dirty("processJobs.enabled") ? r.value("processJobs.enabled") === true : background.saved?.enabled === true)
        ? `On · ${String(r.value("processJobs.maxActivePerConversation") ?? background.defaults.maxActivePerConversation)} per conversation · ${String(r.value("processJobs.maxConcurrent") ?? background.defaults.maxConcurrent)} across the agent` : "Off"}</dd></div>}
      <div><dt>Loaded at start</dt><dd>{loaded?.state === "unknown" || loaded === undefined ? "Not reported by the running agent" : loaded.state === "degraded" ? "Started, but background work is degraded" : loaded.enabled ? `On · ${loaded.maxActivePerConversation} per conversation · ${loaded.maxConcurrent} across the agent` : "Off"}</dd></div>
    </dl>}
    {background && <p className="settings-row-note">Saved changes apply after restart. Loaded values say what {label} started with, not that a sandbox or slot is free now.</p>}
  </div>;
}

/** What setup reaches: never a success claim when a setting it leaves alone still limits the target. */
function SetupStatus({ plan, atOnce, runMs, drafted }: { readonly plan: SetupPlan; readonly atOnce: number; readonly runMs: number; readonly drafted: boolean }) {
  const short = plan.reach.atOnce < atOnce || plan.reach.runMs < runMs;
  const reach = `up to ${plan.reach.atOnce} at once${plan.reach.runMs < runMs ? `, about ${humanDuration(plan.reach.runMs)} per run` : ""}, not ${atOnce} for ${humanDuration(runMs)}`;
  const who = plan.source === "draft" ? "Your unsaved changes" : "Saved settings";
  if (plan.lines.length > 0) return short ? <div className="settings-row-note sa-short" role="status" aria-label="Setup result"><strong>Even with these changes, {reach}.</strong>
    <ul>{plan.reach.limits.map((text) => <li key={text}>{text}</li>)}</ul></div> : null;
  if (short) return <div className="settings-row-note sa-short" role="status" aria-label="Setup result"><strong>{drafted ? "Drafted, but your settings allow" : `${who} allow`} {reach}.</strong>
    <ul>{plan.reach.limits.map((text) => <li key={text}>{text}</li>)}</ul></div>;
  return <p className="settings-row-note sa-ready" role="status" aria-label="Setup result"><Icon name="check" size={12} /> {drafted ? "Drafted. Review changes below to see every effect before saving."
    : `${who} already allow room for ${atOnce} at once, ${humanDuration(runMs)} per run.`}{plan.source === "draft" && !drafted ? " Save them for this to apply." : ""}</p>;
}

function LimitFields({ r, editor, locked, helpersOffered, background }: { readonly r: Reader; readonly editor: AgentSettingsEditor; readonly locked: boolean; readonly helpersOffered: boolean; readonly background: SettingsV2BackgroundProjection | undefined }) {
  const inlineTools = r.group("delegation")?.knownTools.filter((tool) => !neverForInline(tool)) ?? [];
  const saved = background?.saved;
  return <div className="sa-limits">
    <h3>One reply</h3>
    <FieldRow field="subagents.maxConcurrent" label="Subagents at once per reply" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.perReply} max={SUBAGENT_DEFAULTS.perReplyMax} note="Background subagents started in one reply share these slots." />
    <FieldRow field="subagents.maxPerTurn" label="Starts per reply" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.perTurn} note="Every start counts, in the background or not." />
    <h3>Each run</h3>
    <FieldRow field="subagents.timeoutMs" label="Time per run" editor={editor} r={r} locked={locked} kind="duration" fallback={SUBAGENT_DEFAULTS.timeoutMs} note="Up to 4 hours. A profile can set its own." />
    <FieldRow field="subagents.maxTurns" label="Model turns per run" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.maxTurns} max={400} />
    <h3>Background work <span className="settings-chip">Shared by all conversations</span></h3>
    {helpersOffered ? <>
      <FieldRow field="processJobs.enabled" label="Background work" editor={editor} r={r} locked={locked} kind="boolean" fallback={false} note="Lets persistent subagents and commands keep running after a reply." />
      <FieldRow field="processJobs.maxActivePerConversation" label="Per conversation" editor={editor} r={r} locked={locked} kind="number" fallback={background?.defaults.maxActivePerConversation ?? 4} max={background?.caps.maxActivePerConversation ?? 8} note={`Up to ${background?.caps.maxActivePerConversation ?? 8}. Background commands in the conversation count too.`} />
      <FieldRow field="processJobs.maxConcurrent" label="Across the agent" editor={editor} r={r} locked={locked} kind="number" fallback={background?.defaults.maxConcurrent ?? 8} max={background?.caps.maxConcurrent ?? 32} note={`Up to ${background?.caps.maxConcurrent ?? 32}. Every conversation shares these.`} />
    </> : <p className="settings-row-note">Read-only here. Set <code>processJobs.enabled</code>, <code>maxActivePerConversation</code> and <code>maxConcurrent</code> in the agent folder.</p>}
    {saved && <p className="settings-row-note">Set in the agent folder: queue of {saved.maxQueued}, waiting up to {humanDuration(saved.maxQueueAgeMs)}; follow-up chains up to {saved.maxChainDepth}; {saved.maxRuntimeMs === undefined ? "each run’s own time limit, plus a short settle" : `a job runtime cap of ${humanDuration(saved.maxRuntimeMs)}`}.</p>}
    <More title="Persistent subagents" count="4 settings">
      <FieldRow field="subagents.instances.enabled" label="Persistent subagents" editor={editor} r={r} locked={locked} kind="boolean" fallback note="Subagents that keep their own conversation, to continue later or run in the background." />
      <FieldRow field="subagents.instances.maxPerConversation" label="Per conversation" editor={editor} r={r} locked={locked} kind="number" fallback={SUBAGENT_DEFAULTS.instances} max={SUBAGENT_DEFAULTS.instancesMax} note="Idle ones count until closed. When full, a new one is refused rather than queued." />
      <FieldRow field="subagents.instances.idleTtlMs" label="Kept while idle" editor={editor} r={r} locked={locked} kind="duration" fallback={SUBAGENT_DEFAULTS.idleTtlMs} />
      <FieldRow field="subagents.instances.maxTurns" label="Turns per persistent subagent" editor={editor} r={r} locked={locked} kind="number" fallback={60} />
    </More>
    <More title="Inline subagents" count="2 settings">
      <FieldRow field="subagents.inline.enabled" label="Inline subagents" editor={editor} r={r} locked={locked} kind="boolean" fallback note="Subagents the agent describes itself when it starts them, without a profile." />
      <FieldRow field="subagents.inline.allowedTools" label="Their tool ceiling" editor={editor} r={r} locked={locked} kind="tools" options={inlineTools} ineffective={neverForInline}
        note="Without a ceiling, the agent’s own built-in tools. Agent, AgentManage, AskUser, AskParent and channel-send tools are never granted." />
    </More>
    <More title="Advanced" count="2 settings">
      <FieldRow field="subagents.commandTimeoutMs" label="Command time" editor={editor} r={r} locked={locked} kind="duration" fallback={SUBAGENT_DEFAULTS.commandTimeoutMs} />
      <FieldRow field="subagents.providerRetryBudgetMs" label="Provider retry budget" editor={editor} r={r} locked={locked} kind="duration" />
    </More>
  </div>;
}

function SharedSettings({ r, editor, catalog, label, choices, locked, profiles, reason, modelLocked = false }: { readonly r: Reader; readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly label: string;
  readonly choices: readonly string[]; readonly locked: boolean; readonly profiles: readonly ProfileView[]; readonly reason: string | undefined;
  /** Approved models can't be read, so the shared model (which may name one) stays as saved. */
  readonly modelLocked?: boolean }) {
  const known = r.group("helpers")?.knownTools ?? r.group("delegation")?.knownTools ?? [];
  const tools = known.filter((tool) => !neverForProfiles(tool));
  const servers = (r.group("helpers") ?? r.group("delegation"))?.mcpServers.map(({ name }) => name) ?? [];
  const model = r.value(DEFAULT_FIELDS.model);
  const using = (key: "model" | "effort" | "tools" | "servers") => profiles.filter((p) => (key === "tools" ? p.tools.source : key === "servers" ? p.servers.source : p[key].source) === "shared").length;
  const optIn = r.saved("subagents.definitions") !== undefined && !Object.values(DEFAULT_FIELDS).some((field) => r.saved(field) !== undefined);
  const efforts = SETTINGS_V2_FIELDS[DEFAULT_FIELDS.effort][2];
  const { set: setModel, revert: revertModel } = useField(editor, DEFAULT_FIELDS.model);
  const { set: setEffort, revert: revertEffort } = useField(editor, DEFAULT_FIELDS.effort);
  const sharedTools = r.value(DEFAULT_FIELDS.allowedTools);
  return <div className="sa-shared">
    {reason && <p className="settings-notice">{reason}</p>}
    <p className="settings-row-note">Saved profiles use these unless they set their own. A profile’s own value replaces the shared one; blocked tools add up. Inline subagents never use them.</p>
    {optIn && <p className="settings-row-note">The first shared setting switches profiles to the shared layout in the config file; removing the last switches back. Earlier agent versions can’t read that layout.</p>}
    <div className="cap-v2-cell sa-field" id={`subagent-setting-${DEFAULT_FIELDS.model}`} data-dirty={r.dirty(DEFAULT_FIELDS.model) || undefined}><label htmlFor="sa-shared-model">Model</label><div>
      <Select id="sa-shared-model" disabled={locked || modelLocked} value={typeof model === "string" ? model.includes(":") ? "model" : `choice:${model}` : ""} onChange={(event) => {
        const next = event.currentTarget.value;
        if (next === "") setModel(undefined); else if (next.startsWith("choice:")) setModel(next.slice(7));
      }}><option value="">{label}’s model</option>{choices.map((name) => <option key={name} value={`choice:${name}`}>Approved · {name}</option>)}{typeof model === "string" && model.includes(":") && <option value="model">Specific model</option>}</Select>
      <RoutePicker catalog={catalog} used={new Map()} label="Shared specific model" disabled={locked || modelLocked} empty="Pick a specific model" route={typeof model === "string" && model.includes(":") ? { model } : undefined} onModel={(next) => setModel(next)} />
      <p className="settings-row-note">Used by {plural(using("model"), "profile")}.</p></div>
      <div className="cap-v2-aside">{r.dirty(DEFAULT_FIELDS.model) && <button type="button" className="cap-revert" disabled={locked || modelLocked} onClick={revertModel}>Revert</button>}</div></div>
    <div className="cap-v2-cell sa-field" id={`subagent-setting-${DEFAULT_FIELDS.effort}`} data-dirty={r.dirty(DEFAULT_FIELDS.effort) || undefined}><label htmlFor="sa-shared-effort">Effort</label><div>
      <Select id="sa-shared-effort" disabled={locked} value={typeof r.value(DEFAULT_FIELDS.effort) === "string" ? String(r.value(DEFAULT_FIELDS.effort)) : ""} onChange={(event) => setEffort(event.currentTarget.value || undefined)}>
        <option value="">Model default</option>{efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</Select>
      <p className="settings-row-note">Used by {plural(using("effort"), "profile")}.</p></div>
      <div className="cap-v2-aside">{r.dirty(DEFAULT_FIELDS.effort) && <button type="button" className="cap-revert" disabled={locked} onClick={revertEffort}>Revert</button>}</div></div>
    <FieldRow field={DEFAULT_FIELDS.allowedTools} label="Tools" editor={editor} r={r} locked={locked} kind="tools" options={tools} ineffective={neverForProfiles}
      note={`Used by ${plural(using("tools"), "profile")}. ${Array.isArray(sharedTools) && sharedTools.length === 0 ? "An empty list gives the read-only set. " : "Without a shared or own list, a profile gets the read-only set. "}${SUBAGENT_HARD_DENY.join(", ")} are never granted.`} />
    <FieldRow field={DEFAULT_FIELDS.disallowedTools} label="Blocked tools" editor={editor} r={r} locked={locked} kind="tools" options={known} note="Added to every saved profile’s own blocks." />
    <FieldRow field={DEFAULT_FIELDS.mcpServers} label="MCP servers" editor={editor} r={r} locked={locked} kind="tools" options={servers} note={`Used by ${plural(using("servers"), "profile")}.`} />
  </div>;
}

type ChoiceRow = { readonly handle?: string | undefined; readonly cells: Readonly<Record<string, unknown>> };
/** Set-asides reduced to which models each profile had (lists, pins, all models), without any source's permissions, tools or limits. */
function modelFormsOnly(asides: ProfileAsides): ProfileAsides {
  return Object.fromEntries(Object.entries(asides).flatMap(([key, { native: _native, mode: _mode, ...forms }]) =>
    Object.entries(forms).some(([slot, value]) => slot !== "row" && value !== undefined) ? [[key, forms]] : []));
}
/**
 * Why a row's alias can't be offered yet: a saved alias always can; one typed here needs the same form as when it is added,
 * outside reserved names and other rows' aliases. Undefined when it can.
 */
function aliasProblem(rows: readonly ChoiceRow[], index: number, stored: readonly SettingsV2Row[], reserved: readonly string[]): string | undefined {
  const row = rows[index]!, name = row.cells.name;
  if (typeof name === "string" && row.handle !== undefined && stored.some((entry) => entry.handle === row.handle && entry.cells.name === name)) return undefined;
  if (typeof name !== "string" || name === "") return "Enter an alias.";
  if (!CHOICE_NAME.test(name)) return "Use lowercase letters, digits and hyphens, up to 40 characters.";
  if (reserved.includes(name) || rows.some((other, j) => j !== index && other.cells.name === name)) return "Another approved model, profile or route already uses this name.";
  return undefined;
}
/** Names no approved model takes: the built-in profile and the Antigravity route. */
const ROUTE_NAMES: readonly string[] = ["general-purpose", ANTIGRAVITY_ROUTE];
/**
 * The rows whose aliases profiles, shared settings and defaults may use: every pool is read from these. A profile's name is
 * checked when an alias is typed, never here, so naming a profile can't take an approved model away from another profile.
 */
const offeredChoices = (rows: readonly ChoiceRow[], stored: readonly SettingsV2Row[]) => rows.filter((_, i) => aliasProblem(rows, i, stored, ROUTE_NAMES) === undefined);
/** Every named choice a role may list, in the list's order; a role never lists a bare reference or an unnamed row. */
function roleChoicesOf(choices: readonly ChoiceRow[]): RoleChoice[] {
  return choices.flatMap(({ cells }): RoleChoice[] => typeof cells.name !== "string" ? []
    : isAntigravityChoice(cells) ? typeof cells.antigravityModel === "string" ? [{ name: cells.name, source: "agy" as const, id: cells.antigravityModel,
      ...(typeof cells.label === "string" ? { label: cells.label } : {}), ...(antigravityRowEfforts(cells) === undefined ? {} : { efforts: antigravityRowEfforts(cells)! }) }] : []
    : typeof cells.model === "string" ? [{ name: cells.name, source: "native" as const, id: cells.model }] : []);
}
/** Profiles that run their only Antigravity model without naming it; a second approved model would leave them without a default. */
type ImplicitDefaults = { readonly sole: string; readonly profiles: readonly string[]; readonly keep: (choice: string) => void };
const CHOICE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;

function ModelChoices({ editor, catalog, label, rows, usage, followers = new Map(), allModels = false, joiners = [], onRows, locked, reason, antigravityOffered = false, discover, scope = "", process, mobile, reserved, implicit }: { readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly label: string;
  readonly rows: readonly ChoiceRow[]; readonly usage: ReadonlyMap<string, readonly string[]>; readonly locked: boolean; readonly reason: string | undefined;
  /** Profiles offered each choice because they allow all approved models: an impact of changes, never a reason to keep one. */
  readonly followers?: ReadonlyMap<string, readonly string[]>;
  /** The agent offers "Allow all approved models". */
  readonly allModels?: boolean;
  /** Profiles that would be offered a newly added choice of each source. */
  readonly joiners?: readonly string[];
  /** The choices as this edit leaves them (saved cells with the draft's), so profiles that follow every approved model keep up. */
  readonly onRows?: (rows: readonly ChoiceRow[]) => void;
  /** The agent offers Antigravity models to this console. */
  readonly antigravityOffered?: boolean;
  /** The agent reads its Antigravity model IDs over ACP with telemetry off, without a prompt. Called when a picker needs them, never on load. */
  readonly discover?: () => Promise<SettingsV2AntigravityModels>;
  /** The agent and process a listing belongs to; an answer for another is never shown. */
  readonly scope?: string; readonly process?: { readonly pid: number; readonly startedAt: string };
  readonly mobile: boolean;
  /** Names a choice can't take: profiles and reserved routes. */
  readonly reserved: readonly string[];
  readonly implicit: ImplicitDefaults | undefined }) {
  const field = "subagents.models" as const;
  const saved = editor.groups.flatMap((group) => group.fields).find(({ id }) => id === field);
  const stored = saved?.saved.state === "value" && Array.isArray(saved.saved.value) ? saved.saved.value as readonly SettingsV2Row[] : [];
  const draft = editor.expanded[field];
  const edits: readonly SettingsV2RowEdit[] = draft?.kind === "rows" ? draft.rows : stored.map(({ handle }) => ({ handle, cells: {} }));
  const [announcement, announce] = useState("");
  const [adding, setAdding] = useState(false);
  /** An alias being typed that can't be taken (malformed, reserved or another row's): shown and explained, never drafted. */
  const [typing, setTyping] = useState<{ readonly index: number; readonly text: string }>();
  const addButton = useRef<HTMLButtonElement>(null);
  const id = useId();
  const persist = (next: readonly SettingsV2RowEdit[]) => {
    setTyping(undefined);
    const same = next.length === stored.length && next.every((row, i) => row.handle === stored[i]?.handle && !Object.keys(row.cells).length);
    editor.changeExpanded(field, same ? undefined : { kind: "rows", field, rows: next } satisfies SettingsV2Edit);
    onRows?.(next.map((row) => ({ handle: row.handle, cells: { ...stored.find(({ handle }) => handle === row.handle)?.cells, ...row.cells } })));
  };
  const changeCells = (index: number, values: Readonly<Record<string, SettingsV2Scalar | null>>) => persist(edits.map((row, i) => {
    if (i !== index) return row;
    const cells = { ...row.cells };
    for (const [key, value] of Object.entries(values)) {
      const original = stored.find(({ handle }) => handle === row.handle)?.cells[key];
      // A new row simply drops a cleared cell, so changing its source leaves nothing of the other behind.
      if (row.handle === undefined ? value === null : JSON.stringify(value) === JSON.stringify(original ?? null)) delete cells[key]; else cells[key] = value;
    }
    return { ...row, cells };
  }));
  const change = (index: number, key: string, value: SettingsV2Scalar | null) => changeCells(index, { [key]: value });
  const { listing, loading, list, ensure, release } = useAgyListing(discover, scope, process);
  const agyPicker = { listing, loading, ...(list === undefined ? {} : { list }), ...(ensure === undefined ? {} : { ensure }), release };
  const isSaved = (row: { readonly handle?: string | undefined }) => row.handle !== undefined && stored.some((entry) => entry.handle === row.handle);
  const kinds = rows.map(({ cells }) => isAntigravityChoice(cells));
  const cliCount = kinds.filter(Boolean).length;
  const cliFull = cliCount >= ANTIGRAVITY_MAX_CHOICES ? `At most ${ANTIGRAVITY_MAX_CHOICES} Antigravity models.` : undefined;
  // A listed model is already a choice when a row uses its model or any of its exact IDs: saved, or only in this draft.
  const ids = (cells: Readonly<Record<string, unknown>>) => [String(cells.antigravityModel ?? ""), ...Object.values(antigravityRowEfforts(cells) ?? {})];
  const takenBy = (model: AntigravityListedModel, except: number) => {
    const wanted = [model.model, ...Object.values(model.efforts ?? {})];
    const row = rows.findIndex((entry, i) => i !== except && isAntigravityChoice(entry.cells) && ids(entry.cells).some((exact) => wanted.includes(exact)));
    return row < 0 ? undefined : isSaved(rows[row]!) ? "Already approved" : "Added · not saved";
  };
  const usedNative = (except: number) => new Map(rows.flatMap(({ cells }, i) => i !== except && !isAntigravityChoice(cells) && typeof cells.model === "string"
    ? [[canonicalRef(cells.model), `approved${typeof cells.name === "string" ? ` as ${cells.name}` : ""}`] as const] : []));
  const agyCells = (model: AntigravityListedModel) => ({ model: ANTIGRAVITY_ROUTE, context1M: null, antigravityModel: model.model,
    antigravityEfforts: model.efforts === undefined ? null : antigravityEffortCells(model.efforts), label: model.label ?? null });
  const nativeCells = (model: string) => ({ model, antigravityModel: null, antigravityEfforts: null, label: null });
  const move = (index: number, delta: -1 | 1, name: string) => {
    const next = [...edits]; next.splice(index + delta, 0, next.splice(index, 1)[0]!); persist(next);
    announce(`${name} moved to position ${index + delta + 1} of ${edits.length}.`);
    requestAnimationFrame(() => document.getElementById(`${id}-${index + delta}-${delta < 0 ? "up" : "down"}`)?.focus());
  };
  const names = rows.flatMap(({ cells }) => typeof cells.name === "string" ? [cells.name] : []);
  return <div className="sa-models" id="subagent-setting-subagents.models">
    {reason && <p className="settings-notice">{reason}</p>}
    <p className="settings-row-note">The models subagents may use, native or in Antigravity, each with a short alias {label} is offered. The order here is only the file’s order. {allModels
      ? "Profiles that allow all approved models get every one, including ones you add later; a profile can instead tick exactly the ones it may use. Each sets its own default model and effort."
      : "Each profile ticks exactly the ones it may use and sets its own default model and effort."}</p>
    <ol className="sa-model-list">{rows.map((row, index) => {
      const name = String(row.cells.name ?? "");
      const typed = typing?.index === index ? typing.text : undefined;
      const withName = (text: string) => rows.map((entry, i) => i === index ? { ...entry, cells: { ...entry.cells, name: text } } : entry);
      // Typed text is checked as it would be added; an alias in the draft only for what keeps it out of every pool, so a
      // profile named like it later takes nothing away. One in no pool depends on nothing: another row's users never lock it.
      const problem = typed === undefined ? aliasProblem(rows, index, stored, ROUTE_NAMES) : aliasProblem(withName(typed), index, stored, reserved);
      const users = problem !== undefined && typed === undefined ? [] : usage.get(name) ?? [];
      // Profiles following every approved model that don't depend on this one: they gain or lose it, nothing blocks.
      const offered = (followers.get(name) ?? []).filter((profile) => !users.some((user) => user === profile || user.startsWith(`${profile}’s `)));
      const display = name || "new approved model";
      const agy = kinds[index]!;
      const fresh = !isSaved(row);
      const model = typeof row.cells.antigravityModel === "string" ? row.cells.antigravityModel : "";
      return <li key={row.handle ?? `new-${index}`} className={agy ? "is-agy" : undefined}>
        {row.handle !== undefined && stored.some((entry) => entry.handle === row.handle && entry.cells.name !== undefined) ? <code className="sa-choice-name">{name}</code>
          // A profile that depends on this choice (its default, a list, its last native or Antigravity model) keeps its alias:
          // renaming or clearing it would drop the choice from under the profile just as removing it would.
          : <Text aria-label={`Alias for ${display}`} placeholder="alias" maxLength={40} disabled={locked || users.length > 0} value={typed ?? name}
            aria-invalid={problem !== undefined || undefined} aria-describedby={`${id}-${index}-note`}
            title={users.length > 0 ? `Used by ${users.join(", ")}. Its alias stays until that changes.` : undefined}
            onChange={(event) => {
              if (users.length > 0) return;
              const text = event.currentTarget.value;
              if (aliasProblem(withName(text), index, stored, reserved) === undefined) change(index, "name", text);
              else setTyping({ index, text });
            }}
            onBlur={() => { if (typed !== undefined) { setTyping(undefined); announce(name ? `${problem ?? ""} The alias stays ${name}.` : `${problem ?? ""}`); } }} />}
        <span className="sa-choice-route">
          <ModelChoicePicker catalog={catalog} label={`Model for ${display}`} disabled={locked} used={usedNative(index)}
            value={agy ? { source: "agy", id: model, ...(typeof row.cells.label === "string" ? { label: row.cells.label } : {}) } : { source: "native", ...(typeof row.cells.model === "string" ? { model: row.cells.model } : {}) }}
            {...(antigravityOffered || agy ? { agy: { ...agyPicker, taken: (entry: AntigravityListedModel) => takenBy(entry, index), ...(!agy && cliFull ? { full: cliFull } : {}) } } : {})}
            {...(users.length > 0 ? { sourceLocked: `Used by ${users.join(", ")}; it keeps its source while profiles use it.` } : {})}
            onNative={(next) => agy ? changeCells(index, nativeCells(next)) : change(index, "model", next)}
            onAgy={(next) => {
              // The same model again is no edit: a saved mapping is never widened or cleared by a listing or a typed ID.
              if (agy && next.model === model) return;
              changeCells(index, agyCells(next)); announce(`${display} now runs ${next.label ?? next.model} in Antigravity. Save through Review to approve it.`); }} />
          {!agy && <Select aria-label={`Context for ${display}`} disabled={locked} value={typeof row.cells.context1M === "boolean" ? String(row.cells.context1M) : ""}
            onChange={(event) => change(index, "context1M", event.currentTarget.value === "" ? null : event.currentTarget.value === "true")}>
            <option value="">Default context</option><option value="false">Standard</option><option value="true">1M</option></Select>}
        </span>
        <span id={`${id}-${index}-note`} className={`settings-row-note${problem ? " cap-error" : ""}`}>{problem ? `${problem} ${typed !== undefined && name ? `Your changes keep ${name} until it’s fixed.` : "Profiles can’t use it until then."}` : ""}{problem ? "" : users.length ? `Used by ${users.join(", ")}` : offered.length ? "" : "Not used by a profile"}{offered.length ? `${users.length ? " · " : ""}${fresh ? "Joins" : "Offered to"} ${offered.join(", ")} (all models)` : ""}{fresh ? " · not saved" : ""}</span>
        <span className="sa-choice-actions">
          {([-1, 1] as const).map((delta) => <button key={delta} id={`${id}-${index}-${delta < 0 ? "up" : "down"}`} type="button" className="settings-button is-ghost cap-drawn"
            aria-label={`Move ${display} ${delta < 0 ? "up" : "down"}`} disabled={locked || index + delta < 0 || index + delta >= rows.length} onClick={() => move(index, delta, display)}>
            <Icon name="chevron-down" size={14} strokeWidth={2} className={delta < 0 ? "sa-flip" : undefined} /></button>)}
          <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Remove ${display}`} disabled={locked || users.length > 0} title={users.length ? `Used by ${users.join(", ")}. Change those first.` : undefined}
            onClick={() => { persist(edits.filter((_, i) => i !== index)); announce(`${display} removed.${offered.length ? ` ${offered.join(", ")} ${offered.length === 1 ? "is" : "are"} no longer offered it.` : ""}`); }}><Icon name="close" size={14} /></button>
        </span>
      </li>;
    })}</ol>
    {rows.length === 0 && reason === undefined && <p className="settings-row-note">No approved models. Subagents use {label}’s model unless a profile names one.</p>}
    <button ref={addButton} type="button" className="settings-button is-ghost cap-drawn sa-add-choice" disabled={locked || rows.length >= SETTINGS_V2_MAX_ROWS}
      title={rows.length >= SETTINGS_V2_MAX_ROWS ? `At most ${SETTINGS_V2_MAX_ROWS} approved models.` : undefined} onClick={() => setAdding(true)}><Icon name="new" size={14} />Add approved model</button>
    <span className="sr-only" role="status">{announcement}</span>
    {adding && <AddModelChoice catalog={catalog} mobile={mobile} label={label} names={[...names, ...reserved]} usedNative={usedNative(-1)} joiners={joiners}
      agy={antigravityOffered ? { ...agyPicker, taken: (entry) => takenBy(entry, -1), ...(cliFull ? { full: cliFull } : {}) } : undefined}
      implicit={cliCount >= 1 ? implicit : undefined} firstAgy={cliCount === 0}
      onCancel={() => { setAdding(false); refocus(() => addButton.current); }}
      onAdd={(cells, keep) => {
        persist([...edits, { cells }]);
        if (keep && implicit) implicit.keep(implicit.sole);
        setAdding(false);
        announce(`${String(cells.name)} added to your changes${keep && implicit ? `; ${implicit.profiles.join(", ")} keep ${implicit.sole} as their default` : ""}. Save through Review to approve it.`);
        refocus(() => addButton.current);
      }} />}
  </div>;
}

/** Suggested alias for a model: its name without the provider, in the alias alphabet, free in this list. */
function suggestAlias(model: string, taken: readonly string[]): string {
  const base = antigravityChoiceName(model.includes(":") ? model.slice(model.lastIndexOf(":") + 1) : model);
  let name = base;
  for (let n = 2; taken.includes(name); n += 1) name = `${base.slice(0, 36)}-${n}`;
  return name;
}

/**
 * Adds one approved model: its model (Native or Antigravity, chosen inside
 * the picker), then a suggested, editable alias. Nothing joins the list until Add.
 */
function AddModelChoice({ catalog, mobile, label, names, usedNative, joiners, agy, implicit, firstAgy, onCancel, onAdd }: {
  readonly catalog: SettingsCatalog; readonly mobile: boolean; readonly label: string; readonly names: readonly string[]; readonly usedNative: ReadonlyMap<string, string>;
  readonly joiners: readonly string[];
  readonly agy: { readonly listing: AgyListing; readonly loading?: boolean; readonly list?: () => void; readonly ensure?: (owner: object) => void; readonly release?: (owner: object) => void;
    readonly taken: (model: AntigravityListedModel) => string | undefined; readonly full?: string } | undefined;
  readonly implicit: ImplicitDefaults | undefined; readonly firstAgy: boolean;
  readonly onCancel: () => void; readonly onAdd: (cells: Record<string, SettingsV2Scalar>, keepDefaults: boolean) => void;
}) {
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const [value, setValue] = useState<ChoiceValue>({ source: "native" });
  const [efforts, setEfforts] = useState<Readonly<Record<string, string>>>();
  const [alias, setAlias] = useState("");
  const [aliasEdited, setAliasEdited] = useState(false);
  const [keep, setKeep] = useState(true);
  const picked = value.source === "agy" ? value.id !== "" : value.model !== undefined;
  const pick = (next: ChoiceValue, model: string) => { setValue(next); if (!aliasEdited || alias === "") { setAlias(suggestAlias(model, names)); setAliasEdited(false); } };
  const problem = alias === "" ? "Enter an alias." : !CHOICE_NAME.test(alias) ? "Use lowercase letters, digits and hyphens, up to 40 characters."
    : names.includes(alias) ? "Another approved model, profile or route already uses this name." : undefined;
  const agyPick = value.source === "agy" && value.id !== "";
  const submit = () => {
    if (!picked || problem !== undefined) return;
    onAdd(value.source === "agy" ? { name: alias, model: ANTIGRAVITY_ROUTE, antigravityModel: value.id, ...(efforts === undefined ? {} : { antigravityEfforts: antigravityEffortCells(efforts) }),
      ...(value.label === undefined ? {} : { label: value.label }) } : { name: alias, model: value.model! }, agyPick && keep);
  };
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onCancel(); }}>
    <Dialog.Portal>
      <Dialog.Backdrop className="cap-review-backdrop" />
      <Dialog.Popup className={`settings-surface cap-editor sa-sheet sa-add-sheet${mobile ? " is-page" : ""}`} initialFocus={title} aria-describedby={`${id}-desc`}>
        <header className="sa-sheet-head">
          {mobile && <button type="button" className="project-back sa-sheet-back" aria-label="Cancel adding an approved model" onClick={onCancel}><Icon name="chevron-left" size={18} /></button>}
          <div><Dialog.Title ref={title} tabIndex={-1}>Add approved model</Dialog.Title>
            <Dialog.Description id={`${id}-desc`}>Joins your unsaved changes; save through Review</Dialog.Description></div>
          {!mobile && <button type="button" className="icon-button" aria-label="Cancel adding an approved model" onClick={onCancel}><Icon name="close" size={16} /></button>}
        </header>
        <form className="cap-v2 sa-sheet-body" onSubmit={(event) => { event.preventDefault(); submit(); }}>
          <div className="sa-sheet-group">
            <div className="sa-sheet-field"><label htmlFor={`${id}-model`}>Model</label><div>
              <ModelChoicePicker catalog={catalog} id={`${id}-model`} label="Model" disabled={false} used={usedNative} value={value} descriptionId={`${id}-model-note`}
                {...(agy === undefined ? {} : { agy })}
                onNative={(model) => { setEfforts(undefined); pick({ source: "native", model }, model); }}
                onAgy={(model) => { setEfforts(model.efforts); pick({ source: "agy", id: model.model, ...(model.label === undefined ? {} : { label: model.label }) }, model.model); }} />
              <p id={`${id}-model-note`} className="settings-row-note">{!picked ? `Choose Native or Antigravity inside the picker${agy === undefined ? "" : "; choosing Antigravity lists its models"}.`
                : value.source === "agy" ? `Runs in Antigravity${value.label !== undefined ? ` as ${value.id}` : ""}: profiles that use it share that work with Google.` : `A native model.`}
                {picked && joiners.length > 0 ? ` ${joiners.join(", ")} ${joiners.length === 1 ? "allows" : "allow"} all approved models, so ${joiners.length === 1 ? "it" : "they"} can use it once saved.` : ""}</p></div></div>
            <div className="sa-sheet-field"><label htmlFor={`${id}-alias`}>Alias</label><div>
              <Text id={`${id}-alias`} maxLength={40} value={alias} placeholder="alias" aria-invalid={picked && problem !== undefined} aria-describedby={`${id}-alias-note`}
                onChange={(event) => { setAlias(event.currentTarget.value.trim()); setAliasEdited(true); }} />
              <p id={`${id}-alias-note`} className={`settings-row-note${picked && problem !== undefined ? " cap-error" : ""}`}>{picked && problem !== undefined ? problem : `${label} and profiles name this model by it. It can’t be changed after the first save.`}</p></div></div>
            {agyPick && implicit !== undefined && <label className="sa-keep-default"><input type="checkbox" className="settings-checkbox" checked={keep} onChange={(event) => setKeep(event.currentTarget.checked)} />
              <span>Keep <code>{implicit.sole}</code> as the default model for {implicit.profiles.join(", ")}. {implicit.profiles.length === 1 ? "It uses" : "They use"} every approved Antigravity model, so with two {implicit.profiles.length === 1 ? "it needs" : "they need"} a default.{keep ? " Review shows the change." : " Choose one in each profile before saving."}</span></label>}
            {agyPick && firstAgy && <p className="settings-row-note">Earlier Antigravity profiles without a pinned model run this one once it’s saved.</p>}
          </div>
        </form>
        <footer className="sa-sheet-foot">
          <button type="button" className="settings-button is-ghost" onClick={onCancel}>Cancel</button>
          <button type="button" className="settings-button is-primary" disabled={!picked || problem !== undefined} onClick={submit}>Add</button>
        </footer>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

function Inherited({ label, r, background, denied, navigate, available }: { readonly label: string; readonly r: Reader; readonly background: SettingsV2BackgroundProjection | undefined;
  readonly denied: readonly string[] | undefined; readonly navigate: Navigate; readonly available: Availability }) {
  const protection = protectionSummary(r, background, label);
  const network = r.saved("sandbox.network.mode");
  const networkText: Record<string, string> = { none: "No network", localhost: "This machine only", allowlist: "Listed hosts", all: "Any host" };
  return <div className="sa-inherit">
    <dl>
      <div><dt>Protection</dt><dd><strong>{protection.title}.</strong> {protection.note}</dd></div>
      {typeof network === "string" && <div><dt>Network for commands</dt><dd>{networkText[network] ?? network}, as saved</dd></div>}
      <div><dt>Blocked for {label}</dt><dd>{denied === undefined ? "Couldn’t be read here, so nothing is assumed; profile tool counts don’t include these blocks. Check Capabilities → Built-in tools."
        : denied.length ? <>{denied.join(", ")}. Also blocked for every subagent.</> : "Nothing is blocked."}</dd></div>
      <div><dt>Never for subagents</dt><dd>{SUBAGENT_HARD_DENY.join(", ")}. Subagents never start or steer other subagents.</dd></div>
      <div><dt>AskParent</dt><dd>{available.persistent === "on" ? `Persistent subagents can ask ${label} a question with AskParent, unless a profile blocks it.`
        : available.persistent === "blocked" ? `Configured, but not offered now: persistent subagents can’t run. ${available.reasons.find((reason) => /Agent/u.test(reason)) ?? ""}`
        : available.persistent === "unknown" ? `Offered only if ${label} may use Agent and AgentManage, which couldn’t be read here.`
        : available.delegation ? "Not offered while persistent subagents are off." : "Not offered while delegation is off."}</dd></div>
      <div><dt>MCP servers</dt><dd>Only the servers a profile or the shared settings list.</dd></div>
      {background?.protection && background.protection.retainedRoots > 0 && <div><dt>Earlier job storage</dt><dd>{plural(background.protection.retainedRoots, "folder")} from earlier background work {background.protection.required ? "stay protected" : "remain"}.</dd></div>}
    </dl>
    <p className="settings-row-note">These are saved settings. The sandbox engine isn’t started or checked here.</p>
    <p className="settings-row-note"><strong>Still in the agent folder:</strong> the trusted-host setting <code>processJobs.unsafeAllowUnprotectedState</code>, the job runtime cap and queue, the persistent subagent storage folder, and prompt file contents.</p>
    <button type="button" className="settings-button" onClick={() => navigate("capabilities")}>Sandbox and tool policy in Capabilities</button>
  </div>;
}

/** Leaf badge from this page's own drafts and issues only. */
export function subagentsBadgeCount(editor: AgentSettingsEditor): { readonly drafts: number; readonly issues: number } {
  const fields = Object.keys(editor.expanded ?? {}).filter((field) => field !== "peers" && ownedBySubagents(field as SettingsV2Field));
  return { drafts: fields.length, issues: (editor.expandedIssues ?? []).filter((issue) => issue.field !== undefined && issue.field !== "peers" && ownedBySubagents(issue.field)).length };
}

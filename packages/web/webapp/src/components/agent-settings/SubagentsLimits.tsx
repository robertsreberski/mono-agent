import { useId, useState, type ReactNode } from "react";
import type { SettingsV2BackgroundProjection, SettingsV2Edit, SettingsV2Field, SettingsV2Scalar } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { Icon } from "../Icon";
import { Checkbox, Duration, More, Select, Text, Tokens, expandedIssueContent, expandedLabels } from "./ExpandedSettings";
import { SETUP_COUNT_ID } from "./SubagentsSummary";
import { humanDuration, neverForInline, planSetup, SETUP_RUN_CHOICES, strings, SUBAGENT_DEFAULTS, type Reader, type SetupPlan } from "./subagents-model";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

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

export function BackgroundSetup({ r, editor, label, helpersOffered, locked, blind, profiles }: { readonly r: Reader; readonly editor: AgentSettingsEditor; readonly label: string; readonly helpersOffered: boolean;
  readonly locked: boolean; readonly blind: string | undefined; readonly profiles: readonly { readonly name: string; readonly timeoutMs?: number }[] }) {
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

export function LimitFields({ r, editor, locked, helpersOffered, background }: { readonly r: Reader; readonly editor: AgentSettingsEditor; readonly locked: boolean; readonly helpersOffered: boolean; readonly background: SettingsV2BackgroundProjection | undefined }) {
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

import { SETTINGS_V2_FIELDS, isSettingsV2Listener, type SettingsV2Issue, type SettingsV2Value } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { ChannelTokenStartWarning, ExpandedDiff, SandboxSummary, SettingsEffects, expandedLabels, expandedTitles, expandedIssueContent } from "./ExpandedSettings";
import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { AgentSettingsChange, AgentSettingsEffect, AgentSettingsIssue, AgentSettingsRoute, FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
import { api } from "../../api";
import type { SettingsEligibility } from "../../../../src/managed-settings.js";
import { eligibilityCopy, type useManagedSettingsOwner } from "./ManagedSettingsStatus";
import type { AgentSummary } from "../../types";
import { Icon } from "../Icon";
import { ModelName, SettingValue, type SettingsCatalog } from "./AgentSettingsField";
import { attemptText, canonicalRef, editorEffort, editorGroups, issueText, settingLabels } from "./agent-settings-presentation";
import { rows, sameAuthored, value, type AgentSettingsEditor } from "./use-agent-settings-editor";

const effectText: Record<AgentSettingsEffect["code"], string> = {
  "provider-changed": "Requests using this route may go to a different provider.",
  "long-context": "Requests above the standard context window may be billed at the provider’s long-context rate.",
  "conversation-overrides-kept": "In-progress requests and conversations with their own model choice keep their current route. Console overrides are unchanged.",
  "custom-route-removed": "A retained custom reference is being dropped. Add it back in the owner terminal if needed.",
  "trace-label-kept": "The configured trace label still takes precedence over Name for the display name.",
  "upkeep-ledger-reading": "Upkeep also enables reading the retained continuity ledger.",
  "upkeep-provider-changed": "Upkeep will send retained conversation evidence to a different extraction provider.",
  "continuity-disabled": "New continuity evidence will no longer be recorded or replayed. Existing data is not deleted.",
};
function RouteDetails({ route, catalog }: { readonly route: AgentSettingsRoute; readonly catalog: SettingsCatalog }) {
  return <><ModelName model={route.model} canonical={route.canonical} catalog={catalog} /> · {route.effort === undefined
    ? <span className="cap-before">Provider default</span> : <>{editorEffort(route.effort)}{route.effort === "none" ? " (explicit)" : ""}</>}
    {route.context1M === undefined ? "" : route.context1M ? " · 1M" : " · Standard"} · <span className={route.attempts === undefined ? "cap-before" : undefined}>{attemptText(route.attempts ?? 1)}</span></>;
}
/** A row moved only if its order changed among the rows kept in both lists, not because a row above it was added or removed. */
export function movedFrom(before: readonly AgentSettingsRoute[], after: readonly AgentSettingsRoute[], index: number): number | undefined {
  const kept = (list: readonly AgentSettingsRoute[], other: readonly AgentSettingsRoute[]) => list.filter((row) => row.handle !== undefined && other.some(({ handle }) => handle === row.handle));
  const handle = after[index]?.handle;
  if (handle === undefined) return undefined;
  const previous = before.findIndex((row) => row.handle === handle);
  if (previous < 0) return undefined;
  const was = kept(before, after).findIndex((row) => row.handle === handle), now = kept(after, before).findIndex((row) => row.handle === handle);
  return was === now ? undefined : previous + 1;
}
function FallbackDiff({ change, catalog }: { readonly change: AgentSettingsChange; readonly catalog: SettingsCatalog }) {
  const before = rows(change.before), after = rows(change.after);
  const removed = before.filter((row) => !after.some(({ handle }) => handle !== undefined && handle === row.handle));
  return <>
    {after.length === 0 && <div className="cap-diff-line"><span>{change.after.state === "unset" ? "Default · No fallbacks" : "No fallbacks"}</span>
      {change.after.state === "unset" && <span className="settings-chip">Reset</span>}</div>}
    {after.length > 0 && <ol className="cap-review-routes" aria-label="New fallback order">
      {after.map((row, i) => {
        const old = before.find((entry) => row.handle !== undefined && entry.handle === row.handle);
        const moved = movedFrom(before, after, i);
        const changed = old && !sameAuthored({ state: "value", value: [old] }, { state: "value", value: [row] });
        return <li key={row.handle ?? `${row.model}-${i}`}>
          <div className="cap-diff-line"><b>Fallback {i + 1}</b>
            {!old ? <span className="settings-chip">Added</span> : moved !== undefined && <span className="settings-chip">Moved from {moved}</span>}
            {changed && <span className="settings-chip">Changed</span>}
          </div>
          <strong><RouteDetails route={row} catalog={catalog} /></strong>
          {changed && <div className="cap-before">Was: <RouteDetails route={old} catalog={catalog} /></div>}
        </li>;
      })}
    </ol>}
    {removed.length > 0 && <ul className="cap-review-routes" aria-label="Removed fallbacks">
      {removed.map((row, i) => <li key={row.handle ?? i}>
        <div className="cap-diff-line"><b>Was fallback {before.indexOf(row) + 1}</b><span className="settings-chip is-warning">Removed</span></div>
        <div className="cap-before"><RouteDetails route={row} catalog={catalog} /></div>
      </li>)}
    </ul>}
  </>;
}
export function labelReviewWarning(row: number | undefined, text: string): string {
  return row === undefined ? text : `Fallback ${row + 1}: ${text}`;
}
function warningText(warning: AgentSettingsEffect, change: AgentSettingsChange, catalog: SettingsCatalog) {
  if (warning.code === "provider-changed") {
    const after = warning.row === undefined ? undefined : rows(change.after)[warning.row];
    const before = after?.handle === undefined ? undefined : rows(change.before).find((row) => row.handle === after.handle);
    const provider = (ref: string) => catalog.providerLabels.get(canonicalRef(ref).split(":", 1)[0]!);
    const a = before?.model ?? (typeof value(change.before) === "string" ? String(value(change.before)) : undefined);
    const b = after?.model ?? (typeof value(change.after) === "string" ? String(value(change.after)) : undefined);
    const from = a === undefined ? undefined : provider(a), to = b === undefined ? undefined : provider(b);
    if (from && to) return `Requests go to ${to} instead of ${from}.`;
  }
  return effectText[warning.code];
}
function issueLabel(field: FieldIdV1, row?: number) {
  const group = editorGroups.find(({ fields, ...group }) => (fields as readonly FieldIdV1[]).includes(field)
    || ("advanced" in group && (group.advanced.fields as readonly FieldIdV1[]).includes(field)));
  return `${group ? `${group.title} · ` : ""}${row === undefined ? settingLabels[field] : `Fallback ${row + 1}`}`;
}

export function SettingsDiscardDialog({ count, label, leaving, cancel, discard }: { readonly count: number; readonly label: string; readonly leaving?: boolean; readonly cancel: () => void; readonly discard: () => void }) {
  const initial = useRef<HTMLButtonElement>(null);
  return <Dialog.Root open onOpenChange={(open) => { if (!open) cancel(); }}>
    <Dialog.Portal><Dialog.Backdrop className="cap-confirm-backdrop" />
      <Dialog.Popup className="settings-surface browser-cache-confirm" role="alertdialog" initialFocus={initial}>
        <Dialog.Title>Discard {count} unsaved {count === 1 ? "change" : "changes"}?</Dialog.Title>
        <Dialog.Description>{leaving ? "Leaving Capabilities discards" : "Discard"} your edits to {label}’s settings. Nothing has been saved.</Dialog.Description>
        <div className="browser-cache-actions"><button ref={initial} type="button" className="settings-button" onClick={cancel}>Keep editing</button>
          <button type="button" className="settings-button is-danger" onClick={discard}>Discard changes</button></div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function AgentSettingsReview({ editor, label, catalog, onIssue, onExpandedIssue, compound, runningCount }: {
  readonly editor: AgentSettingsEditor; readonly label: string; readonly catalog: SettingsCatalog;
  readonly onIssue: (issue: AgentSettingsIssue) => void;
  readonly onExpandedIssue?: (issue: SettingsV2Issue) => void;
  readonly compound?: ReturnType<typeof useManagedSettingsOwner>["save"] | undefined;
  readonly runningCount?: number | undefined;
}) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const review = editor.review;
  const [selected, setSelected] = useState<"save" | "restart">("save");
  const result = review && "result" in review ? review.result : undefined;
  const extended = review && "expanded" in review ? review.expanded : undefined;
  const receipt = result?.kind === "ready" && result.intent === "edit" && review?.reconciliation === undefined ? result.receipt : undefined;
  const [eligibility, setEligibility] = useState<{ receipt: string; value: SettingsEligibility }>();
  useEffect(() => {
    if (compound === undefined || editor.source === undefined || receipt === undefined) return;
    const controller = new AbortController();
    const settle = (value: SettingsEligibility) => { if (!controller.signal.aborted) setEligibility({ receipt, value }); };
    void api.managedSettingsEligibility(editor.source, controller.signal).then(settle).catch(() => settle({ available: false, reason: "controller_unavailable" }));
    return () => controller.abort();
  }, [compound, editor.source, receipt]);
  const decision = eligibility?.receipt === receipt ? eligibility?.value : undefined;
  const canRestart = decision?.available === true && compound !== undefined && extended?.restartUnavailable === undefined;
  useEffect(() => {
    if (review?.mode === "refused" || review?.mode === "stale" || review?.mode === "expired" || review?.mode === "automations") noticeRef.current?.focus();
  }, [review?.mode]);
  if (review === undefined) return null;
  const undo = (result?.intent ?? ("intent" in review ? review.intent : undefined)) === "undo";
  const saving = review.mode === "saving";
  const changeCount = extended?.kind === "ready" ? extended.changes.length + extended.basicChanges.length : editor.count;
  const issueCount = (result?.issues.length ?? 0) + editor.expandedIssues.length;
  const reconciliation = review.reconciliation;
  // An added endpoint without its own answer inherits the listener default, named only while this review leaves it unchanged.
  const endpointDefaultMode = extended?.kind === "ready" && extended.changes.some(({ field }) => field === "webhook.defaultMode") ? undefined
    : editor.groups.find(({ group }) => group === "webhook-endpoints")?.endpoints?.defaultMode;
  const reconcileSetup = reconciliation !== undefined;
  const confirmsStored = reconciliation?.choice === "confirm-stored-tokens";
  const clearsHoldOnly = reconciliation?.choice === "keep-disabled" && extended?.clearWithoutConfig === true;
  const channelSnapshot = reconciliation === undefined ? undefined : editor.groups.find(({ group }) => group === reconciliation.card);
  const setup = channelSnapshot?.channelSetup;
  const listenerReconcile = reconciliation !== undefined && isSettingsV2Listener(reconciliation.card);
  const storedToken = setup?.bot === "stored" || setup?.app === "stored";
  const activation = channelSnapshot?.fields.find(({ id }) => id === `${reconciliation?.card}.enabled`);
  const staysOnWithoutTokens = clearsHoldOnly && setup?.confirmStoredTokens === false && activation?.saved.state === "value" && activation.saved.value === true;
  const title = reconcileSetup ? listenerReconcile ? confirmsStored ? "Confirm stored bearer" : "Keep listener disabled" : confirmsStored ? "Confirm stored tokens" : clearsHoldOnly ? "Clear token setup hold" : "Finish token setup" : undo ? "Undo the last console save" : result?.kind === "no-op" ? "Nothing to save" : `Review ${changeCount} ${changeCount === 1 ? "change" : "changes"}`;
  const back = () => {
    editor.closeReview();
    const first = result?.issues.find((issue) => issue.field !== undefined);
    if (first) onIssue(first);
    else if (editor.expandedIssues.some((i) => i.field !== undefined)) onExpandedIssue?.(editor.expandedIssues.find((i) => i.field !== undefined)!);
    else requestAnimationFrame(() => document.getElementById(undo ? "capability-undo" : "capability-review-changes")?.focus());
  };
  const ref = (id: FieldIdV1) => editor.snapshot?.fields.find((field) => field.id === id)?.hint;
  return <Dialog.Root open onOpenChange={(open) => { if (!open && !saving) back(); }} disablePointerDismissal={saving}>
    <Dialog.Portal>
      <Dialog.Backdrop className="cap-review-backdrop" />
      <Dialog.Popup className="settings-surface sheet cap-review" initialFocus={titleRef}>
        <div aria-hidden="true" className="sheet-handle" />
        <header className="cap-review-head"><Dialog.Title ref={titleRef} tabIndex={-1}>{title}</Dialog.Title>
          <Dialog.Description>{result?.kind === "no-op" ? label : reconcileSetup ? `${label} · ${confirmsStored || clearsHoldOnly ? "leaves config and tokens unchanged" : "never rewrites tokens"} · no restart` : `${label} · ${undo ? "restores its config file" : "writes to its config file"}${undo ? " · applies after restart" : canRestart ? "" : " · applies on next start"}`}</Dialog.Description></header>
        <div className="cap-review-body">
          {review.mode === "checking" && <p role="status">Checking {undo ? "the backup" : reconcileSetup ? "token setup" : `${editor.count} changes`} against {label}’s config…</p>}
          {review.mode === "stale" && <div ref={noticeRef} tabIndex={-1} role="alert"><strong>This review is out of date.</strong> Nothing was saved. Refresh and compare your edits with the current file.</div>}
          {review.mode === "expired" && <div ref={noticeRef} tabIndex={-1} role="alert"><strong>This review expired.</strong> A review is valid for five minutes. Nothing was saved.</div>}
          {review.mode === "automations" && <div ref={noticeRef} tabIndex={-1} role="alert"><strong>Automations changed this job’s pause after Review.</strong> Review again to see the current state. Nothing was saved; your edits are kept.</div>}
          {review.mode === "refused" && <div ref={noticeRef} tabIndex={-1} role="alert"><strong>Nothing was saved.</strong> {label} refused the operation. Your edits are kept.</div>}
          {result?.kind === "no-op" && <p>Your edits match the saved configuration. The last save and its Undo are unchanged.</p>}
          {result?.kind === "blocked" && <div role="alert" className="cap-blocked"><strong className="cap-error">{issueCount} {issueCount === 1 ? "issue" : "issues"} to fix. Nothing was saved.</strong>
            <ul>{result.issues.map((issue, i) => <li key={i}>{issue.field && <button className="cap-revert" type="button" onClick={() => { editor.closeReview(); onIssue(issue); }}>
              {issueLabel(issue.field, issue.row)}</button>} <span>{issueText(issue, issue.field === undefined ? undefined : ref(issue.field))}</span></li>)}{editor.expandedIssues.map((issue, i) => <li key={`expanded-${i}`}>{issue.field && <button className="cap-revert" type="button" onClick={() => { editor.closeReview(); onExpandedIssue?.(issue); }}>{expandedLabels[issue.field]}</button>} {issue.code === "invalid-value" && issue.field !== undefined && isSettingsV2Listener(SETTINGS_V2_FIELDS[issue.field][0]) && issue.field.endsWith(".host")
                ? undo ? "Legacy hostnames can’t be restored from the console. Set the hostname in the agent folder." : "Enter a numeric IPv4 or IPv6 address."
                : issue.code === "invalid-value" && issue.field !== undefined && isSettingsV2Listener(SETTINGS_V2_FIELDS[issue.field][0]) && issue.field.endsWith(".allowNonLoopback")
                  ? "An enabled listener at another address needs permission to connect. Choose This machine only or turn the listener off to keep other machines out."
                  : expandedIssueContent(issue)}</li>)}</ul></div>}
          {result?.kind === "ready" && <p className="sr-only" role="status">Review ready{result.warnings.length ? `, ${result.warnings.length} warnings` : ""}. {undo ? "" : canRestart ? "Save only or Save and restart." : "Save only. Applies on next start."}</p>}
          {result?.kind === "ready" && extended && <>
            {Object.entries(expandedTitles).map(([capability, title]) => {
              const scoped = extended.changes.filter(({ field }) => SETTINGS_V2_FIELDS[field][1] === capability);
              const channel = capability === "telegram" || capability === "slack" ? capability : undefined;
              const listField = channel === "telegram" ? "telegram.allowedChatIds" : "slack.allowedChannelIds";
              const modeField = channel === "telegram" ? "telegram.allowAllChats" : "slack.allowAllChannels";
              const mode = channel && scoped.find(({ field }) => field === modeField);
              const list = channel && scoped.find(({ field }) => field === listField);
              const ids = (value?: SettingsV2Value) => value?.state === "value" && Array.isArray(value.value) ? value.value : [];
              const saved = ids(editor.groups.find(({ group }) => group === channel)?.fields.find(({ id }) => id === listField)?.saved);
              const before = list ? ids(list.before) : saved;
              const after = list ? ids(list.after) : saved;
              const modeText = (value: SettingsV2Value, count: number) => value.state === "value" && value.value === true ? `All ${channel === "telegram" ? "chats" : "channels"}` : `Listed ${channel === "telegram" ? "chats" : "channels"} (${count})`;
              const modeChanged = mode && modeText(mode.before, before.length) !== modeText(mode.after, after.length);
              const defaultChanged = channel === "slack" && list && before.length === after.length && before[0] !== after[0] && before.every((id) => after.includes(id));
              return scoped.length === 0 ? null : <section key={capability} className="cap-review-group"><h3>{title}</h3>{mode && modeChanged && <div className="cap-change"><div>{expandedLabels[listField]}</div><div className="cap-diff-line"><span className="cap-before">{modeText(mode.before, before.length)}</span><span aria-hidden="true">→</span><strong>{modeText(mode.after, after.length)}</strong></div></div>}
                {scoped.filter(({ field }) => channel === undefined || field !== modeField).map((change) => defaultChanged && change.field === listField
                  ? <div className="cap-change" key={change.field}><div>Default channel</div><div className="cap-diff-line"><span className="cap-before">{String(before[0])}</span><span aria-hidden="true">→</span><strong>{String(after[0])}</strong></div></div>
                  : <div className="cap-change" key={change.field}><div>{expandedLabels[change.field]}</div><ExpandedDiff catalog={catalog} change={change} label={label} endpointDefaultMode={endpointDefaultMode} /></div>)}</section>;
            })}
          </>}
          {result?.kind === "ready" && (undo ? <>
            <p>{label}’s config file will be restored exactly as it was before the last console save, including its formatting.</p>
            <dl className="cap-undo-facts"><dt>Restored</dt><dd>Every setting that save changed</dd><dt>Not changed</dt><dd>Credentials and environment files</dd><dt>Afterwards</dt><dd>Undo is used up until the next console save</dd></dl>
            <p className="sheet-footnote">Plugin settings are checked only when {label} next starts. {label} keeps running its current settings until it restarts. If the file has changed since that save, Undo is refused and nothing is written.</p>
          </> : reconcileSetup ? <>
            <p className="sheet-footnote">{listenerReconcile ? "This clears the bearer setup hold without writing a bearer. Check in the agent folder that the stored value is the one you intend to use."
              : clearsHoldOnly
              ? "This clears the setup hold only. Activation is set by the environment and will not change. No tokens are saved."
              : confirmsStored ? "Activation is set by the environment. Confirming clears the setup hold without changing config or tokens."
                : "Confirming saves the activation shown above and clears the setup hold. It never writes tokens."}
              {!listenerReconcile && (!clearsHoldOnly || storedToken) && " Check in the agent folder that the stored tokens are the ones you intend to use. Presence alone can’t confirm which values were saved."} Nothing is sent or started.</p>
            {staysOnWithoutTokens && activation?.environment && (reconciliation.card === "slack" || reconciliation.card === "telegram") && <p className="sheet-footnote"><ChannelTokenStartWarning channel={reconciliation.card} environment={activation.environment} canClear /></p>}
          </> : <>
            {editorGroups.map((group) => {
              const ids: readonly FieldIdV1[] = [...group.fields, ...("advanced" in group ? group.advanced.fields : [])];
              const scoped = ids.flatMap((id) => result.changes.filter(({ field }) => field === id));
              if (scoped.length === 0) return null;
              return <section className="cap-review-group" key={group.id}><h3>{group.title}</h3>{scoped.map((change) => <div key={change.field} className="cap-change">
                <div>{settingLabels[change.field]}</div>
                <div>{change.field === "runtime.fallbacks" ? <FallbackDiff change={change} catalog={catalog} /> : <div className="cap-diff-line"><span className="cap-before"><SettingValue id={change.field} state={change.before} hint={ref(change.field)} catalog={catalog} /></span><span aria-hidden="true">→</span>
                  <strong><SettingValue id={change.field} state={change.after} hint={ref(change.field)} catalog={catalog} /></strong>{change.after.state === "unset" && <span className="settings-chip">Reset</span>}</div>}
                  {!extended && result.warnings.filter(({ field }) => field === change.field).map((warning) => <p key={`${warning.code}-${warning.row ?? "field"}`} className="cap-effect">{labelReviewWarning(warning.row, warningText(warning, change, catalog))}</p>)}
                </div>
              </div>)}</section>;
            })}
          </>)}
          {result?.kind === "ready" && extended && <>
            {extended.sandbox && extended.changes.some((change) => change.field.startsWith("sandbox.")) && <SandboxSummary label={label} value={extended.sandbox} preview />}
            <SettingsEffects label={label} catalog={catalog} effects={extended.effects} changes={extended.changes} undo={undo} basic={{ model: result.warnings.map((warning) => {
              const change = result.changes.find(({ field }) => field === warning.field);
              return change === undefined ? null : labelReviewWarning(warning.row, warningText(warning, change, catalog));
            }).filter(Boolean) }} />
          </>}
          {result?.kind === "ready" && !undo && !reconcileSetup && <>
            {extended?.changes.some(({ field }) => field.startsWith("webhook.") || field.startsWith("openaiApi.") || field.startsWith("cron."))
              ? <p className="sheet-footnote">Nothing is sent, opened or run to check these settings: no test message, no listener, no job.</p>
              : extended?.changes.some(({ field }) => field.startsWith("telegram.") || field.startsWith("slack.")) && <p className="sheet-footnote">Nothing is sent, opened or run to check channel settings.</p>}
            <details className="cap-save-details">
              <summary>Config file, checks and Undo</summary>
              <p>Save keeps other settings. Formatting may change and required ignore entries may be added. Plugin settings are checked only when {label} next starts.</p>
              <p>Undo restores the file exactly as it was before this save, until the next console save. Neither action changes stored keys or sign-ins.</p>
              {canRestart && <p>If restart fails, you can review Undo &amp; restart when the console verifies the agent is down and recovery is available.</p>}
            </details>
          </>}
        </div>
        {receipt !== undefined && compound !== undefined && <p id="cap-restart-cost" className={`cap-restart-cost${canRestart ? " is-warning" : ""}`}>
          {canRestart ? <><strong>Restart stops running conversations, jobs and monitors.</strong>{" "}
            {runningCount === undefined ? "The conversation count is unknown." : runningCount === 0 ? "No running conversations reported." : `${runningCount} running ${runningCount === 1 ? "conversation" : "conversations"} reported.`}
            {" "}No automatic Undo.<span><strong>Save only</strong> applies on next start, without interrupting work.</span></>
            : <><strong>Applies on next start.</strong> {extended?.restartUnavailable === "credential-setup-unfinished" ? extended.restartChannel ? `Restart isn’t offered while ${expandedTitles[extended.restartChannel]} ${isSettingsV2Listener(extended.restartChannel) ? "bearer" : "token"} setup is unfinished.` : "Restart isn’t offered while token setup is unfinished. Check Capabilities or use the owner terminal." : extended?.restartUnavailable !== undefined ? `${extended.restartUnavailable === "mcp-binding-changed" ? "The MCP file" : extended.restartUnavailable === "prompt-binding-changed" ? "A prompt file" : "The browser executable"} binding changed. Use Save only; the console cannot verify a combined restart and recovery for this change.` : decision?.available === false ? eligibilityCopy(decision.reason, label) : "Checking restart availability…"}</>}
        </p>}
        <footer className={`cap-review-actions${canRestart ? " has-restart" : ""}`}><button className={`settings-button${result?.kind === "blocked" || result?.kind === "no-op" ? " is-primary" : ""}`} type="button" disabled={saving} onClick={back}>{undo ? "Back" : "Back to edits"}</button>
          {result?.kind === "blocked" ? null : review.mode === "stale" ? <button className="settings-button is-primary" type="button" onClick={editor.refresh}>Refresh settings</button>
            : review.mode === "expired" || review.mode === "refused" || review.mode === "automations" ? <button className="settings-button is-primary" type="button" onClick={() => void editor.reviewChanges(reconciliation ?? (undo ? "undo" : "edit"))}>Review again</button>
            : result?.kind === "no-op" ? <button className="settings-button" type="button" onClick={editor.discard}>Discard edits</button>
            : <><button className={`settings-button${canRestart ? "" : " is-primary"}`} type="button" disabled={saving || result?.kind !== "ready" || !editor.canSubmit}
                aria-describedby={receipt && compound ? "cap-restart-cost" : undefined} onClick={() => { setSelected("save"); void editor.save(); }}>{saving && selected === "save" ? "Saving…" : undo ? "Confirm Undo" : reconcileSetup ? confirmsStored ? "Confirm tokens" : clearsHoldOnly ? "Clear hold" : "Confirm setup" : "Save only"}</button>
              {canRestart && <button className="settings-button is-primary cap-save-restart" type="button" aria-describedby="cap-restart-cost"
                disabled={saving || review.mode !== "review" || result?.kind !== "ready" || !editor.canSubmit} onClick={() => { setSelected("restart"); void editor.save(compound); }}>
                {saving && selected === "restart" ? "Saving…" : "Save & restart"}</button>}</>}
        </footer>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

function ObservedValue({ id, state, hint, catalog }: Parameters<typeof SettingValue>[0]) {
  if (id !== "runtime.fallbacks" || state?.state !== "value") return <SettingValue id={id} state={state} hint={hint} catalog={catalog} />;
  if (rows(state).length === 0) return "No fallbacks";
  return rows(state).map((route, i) => <span key={route.handle ?? i}>{i > 0 && " → "}<RouteDetails route={route} catalog={catalog} /></span>);
}

export function AgentSettingsNotices({ editor, catalog }: { readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog }) {
  const uncertain = useRef<HTMLDivElement>(null);
  useEffect(() => { if (editor.flight && !editor.flight.refreshed) uncertain.current?.focus(); }, [editor.flight]);
  if (editor.flight) return <div ref={uncertain} tabIndex={-1} className="settings-notice cap-reconcile" role="alert"><strong>{editor.flight.intent === "undo" ? "Undo not confirmed." : "Save not confirmed."}</strong>
    <p>The agent did not confirm the write. Refresh to see what is saved now. The console will not retry it automatically.</p>
    <button className="settings-button" type="button" disabled={!editor.canSubmit || editor.loading} onClick={editor.refresh}>Refresh settings</button>
    {editor.flight.refreshed && <><p>{editor.flight.intent === "undo" ? "Current settings can’t prove that the entire file was restored. Inspect the file before trying Undo again." : "Not all the reviewed settings match the file. Compare the differences before reviewing again."}</p>
      {editor.flight.intent === "edit" && editor.flight.changes.filter((change) => !sameAuthored(editor.current?.fields.find(({ id }) => id === change.field)?.saved, change.after)).map((change) => {
        const field = editor.current?.fields.find(({ id }) => id === change.field);
        return <p key={change.field}>{settingLabels[change.field]}: File <ObservedValue id={change.field} state={field?.saved} hint={field?.hint} catalog={catalog} /> · Reviewed <ObservedValue id={change.field} state={change.after} hint={field?.hint} catalog={catalog} /></p>;
      })}
      <button className="settings-button" type="button" onClick={() => editor.acceptReconciliation()} disabled={!editor.reconcilePossible}>{editor.flight.intent === "edit" ? "Keep edits and review again" : "Acknowledge, without retrying"}</button>
      {!editor.reconcilePossible && <><p>The fallback list changed. To reconcile, use its current order and keep the other edits.</p>
        <button className="settings-button" type="button" onClick={() => editor.acceptReconciliation(true)}>Use current fallbacks, keep other edits</button></>}</>}
  </div>;
  if (!editor.canSubmit && editor.count > 0) return <p className="settings-row-note" role="status">Your {editor.count} unsaved {editor.count === 1 ? "change is" : "changes are"} kept. Reconnect to review or save.</p>;
  if (editor.drift) return <div className="settings-notice cap-reconcile" role="alert"><strong>The saved config or agent process changed.</strong>
    <p>Your edits are kept. Compare them with the current file before reviewing again.</p>
    {Object.entries(editor.changes).map(([field, draft]) => {
      const current = editor.current?.fields.find(({ id }) => id === field);
      const id = field as FieldIdV1;
      return <p key={id}>{settingLabels[id]}: File <ObservedValue id={id} state={current?.saved} hint={current?.hint} catalog={catalog} /> · Your edit <ObservedValue id={id} state={draft} hint={current?.hint} catalog={catalog} /></p>;
    })}
    <button className="settings-button" type="button" disabled={!editor.canSubmit || !editor.reconcilePossible} onClick={() => editor.acceptReconciliation()}>Keep edits on this revision</button>
    {!editor.reconcilePossible && <p>Revert or discard the edits from the previous revision first.</p>}
  </div>;
  if (editor.error) return <div className="settings-notice cap-reconcile">Saved settings are unavailable. <button className="settings-button" type="button" onClick={editor.refresh}>Refresh settings</button></div>;
  if (editor.complete?.kind === "match") return <p className="settings-notice" role="status">The file now matches every reviewed setting. That does not prove which write changed it.</p>;
  return null;
}

export function AgentSettingsBar({ editor, agent, restartLink, onDiscard }: { readonly editor: AgentSettingsEditor; readonly agent: AgentSummary; readonly restartLink?: (() => void) | undefined; readonly onDiscard: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const bar = useRef<HTMLDivElement>(null);
  const kind = editor.complete?.kind;
  useEffect(() => { if (kind === "saved") bar.current?.focus(); }, [kind]);
  const navigate = (event: MouseEvent<HTMLAnchorElement>) => {
    if (restartLink && event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) { event.preventDefault(); restartLink(); }
  };
  if (editor.flight !== undefined) return null;
  const expandedAffected = Object.keys(editor.expanded).map((field) => expandedTitles[SETTINGS_V2_FIELDS[field as keyof typeof SETTINGS_V2_FIELDS][1]]);
  const affected = [...new Set([...editorGroups.filter((group) => [...group.fields, ...("advanced" in group ? group.advanced.fields : [])].some((id) => editor.changes[id] !== undefined)).map(({ title }) => title), ...expandedAffected])].join(", ");
  if (editor.count > 0) return <>
    <div className="cap-savebar-dock">
      <div className="settings-savebar cap-savebar" role="region" aria-label="Unsaved changes">
        <span className="settings-savebar-text" aria-live="polite"><i className="settings-dot" aria-hidden="true" />{editor.count} unsaved {editor.count === 1 ? "change" : "changes"}{(editor.issues.length + editor.expandedIssues.length) > 0 && ` · ${editor.issues.length + editor.expandedIssues.length} to fix`}<b className="cap-save-branches">{affected}</b></span>
        <button type="button" className="settings-button is-ghost cap-drawn" disabled={editor.saving} onClick={() => setConfirm(true)}>Discard</button>
        <button type="button" className="settings-button is-primary cap-drawn" id="capability-review-changes" disabled={!editor.canSubmit || editor.saving || editor.drift || editor.expandedUnavailable || editor.loading || editor.current === undefined} onClick={() => void editor.reviewChanges()}>Review changes</button>
      </div>
    </div>
    {confirm && <SettingsDiscardDialog count={editor.count} label={agent.label} cancel={() => setConfirm(false)} discard={() => { setConfirm(false); editor.discard(); onDiscard(); }} />}
  </>;
  if (kind !== "saved" || editor.complete?.dismissed) return null;
  return <div className="cap-savebar-dock">
    <div className="settings-savebar cap-savebar is-saved" role="status" tabIndex={-1} ref={bar}>
      <span className="settings-savebar-text"><Icon name="check" size={12} /> Saved · <strong>Applies after restart</strong></span>
      <a className="cap-restart-link" href={`?agent=${encodeURIComponent(agent.sourceId)}&settings=agent`} onClick={navigate}>Restart &amp; status</a>
      <button type="button" className="settings-button is-ghost cap-drawn" onClick={editor.dismiss}>Dismiss</button>
    </div>
  </div>;
}

export function AgentSettingsRecovery({ editor }: { readonly editor: AgentSettingsEditor }) {
  const title = useRef<HTMLHeadingElement>(null);
  const undone = editor.complete?.kind === "undone";
  useEffect(() => { if (undone) title.current?.focus(); }, [undone]);
  const undo = editor.undo;
  const reason = editor.saving ? "Wait for the current write to finish." : editor.flight ? "Refresh and inspect the last write before using Undo."
    : editor.count ? "Review or discard your unsaved changes before using Undo."
    : !editor.canSubmit ? "Reconnect before using Undo." : undo === "stale" ? "The config file changed after the last console save." : undo === "missing" ? "There is no eligible backup to restore."
      : undo === "plugin-declarations-changed" ? "Plugin declarations changed. Restore this file in the owner terminal." : undo === "invalid" ? "The backup could not be verified." : (editor.error || undo === undefined) ? "Refresh saved settings to verify whether Undo is available." : undefined;
  return <article className="capability-recovery cap-recovery" aria-labelledby="capability-recovery"><h2 ref={title} tabIndex={-1} id="capability-recovery">Configuration recovery</h2>
    <p className="settings-row-note">{undone ? <><strong>Undone.</strong> Applies after restart. </> : null}Undo restores the config file exactly as it was before the last console save.{reason && ` ${reason}`}</p>
    <button className="settings-button cap-drawn" id="capability-undo" type="button" disabled={editor.loading || reason !== undefined || !(["eligible", "requires-v2-review"] as const).some((state) => state === undo)} onClick={() => void editor.reviewChanges("undo")}>Undo…</button>
  </article>;
}

import { Dialog } from "@base-ui/react/dialog";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import type { AgentSettingsChange, AgentSettingsEffect, AgentSettingsIssue, AgentSettingsRoute, FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
import type { AgentSummary } from "../../types";
import { Icon } from "../Icon";
import { editorEffort, editorGroups, issueText, settingDisplay, settingLabels } from "./agent-settings-presentation";
import { rows, sameAuthored, type AgentSettingsEditor } from "./use-agent-settings-editor";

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
function routeDetails(route: AgentSettingsRoute) {
  return `${route.model} · ${route.effort === undefined ? "Provider default" : `${editorEffort(route.effort)} (explicit)`}${route.context1M === undefined ? "" : route.context1M ? " · 1M" : " · Standard"} · ${route.attempts ?? 1} ${route.attempts === undefined ? "attempt (default)" : "attempt(s)"}`;
}
function FallbackDiff({ change }: { readonly change: AgentSettingsChange }) {
  const before = rows(change.before), after = rows(change.after);
  return <ol className="cap-review-routes">
    {change.after.state === "unset" && <li><span>Default · No fallbacks</span> <span className="settings-chip">Reset</span></li>}
    {after.map((row, i) => {
      const previous = before.findIndex((entry) => row.handle !== undefined && entry.handle === row.handle);
      const old = before[previous];
      return <li key={row.handle ?? `${row.model}-${i}`}>
        <span>{i + 1}. </span>{old !== undefined && routeDetails(old) !== routeDetails(row) && <span className="cap-before">{routeDetails(old)} → </span>}
        <strong>{routeDetails(row)}</strong>
        {previous < 0 ? <span className="settings-chip">Added</span> : previous !== i && <span className="settings-chip">Moved from {previous + 1}</span>}
      </li>;
    })}
    {before.filter((row) => !after.some(({ handle }) => handle !== undefined && handle === row.handle)).map((row, i) => <li key={row.handle ?? `${row.model}-${i}`}><s>{routeDetails(row)}</s> <span className="settings-chip is-warning">Removed</span></li>)}
  </ol>;
}

export function SettingsDiscardDialog({ count, label, leaving, cancel, discard }: { readonly count: number; readonly label: string; readonly leaving?: boolean; readonly cancel: () => void; readonly discard: () => void }) {
  const initial = useRef<HTMLButtonElement>(null);
  return <Dialog.Root open onOpenChange={(open) => { if (!open) cancel(); }}>
    <Dialog.Portal><Dialog.Backdrop className="cap-confirm-backdrop" />
      <Dialog.Popup className="browser-cache-confirm" role="alertdialog" initialFocus={initial}>
        <Dialog.Title>Discard {count} unsaved {count === 1 ? "change" : "changes"}?</Dialog.Title>
        <Dialog.Description>{leaving ? "Leaving this settings workspace discards" : "Discard"} your edits to {label}’s config. No unsent edits will be written.</Dialog.Description>
        <div className="browser-cache-actions"><button ref={initial} type="button" className="settings-button" onClick={cancel}>Keep editing</button>
          <button type="button" className="settings-button is-danger" onClick={discard}>Discard changes</button></div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function AgentSettingsReview({ editor, label, onIssue }: { readonly editor: AgentSettingsEditor; readonly label: string; readonly onIssue: (issue: AgentSettingsIssue) => void }) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const review = editor.review;
  useEffect(() => {
    if (review?.mode === "refused" || review?.mode === "stale" || review?.mode === "expired") noticeRef.current?.focus();
  }, [review?.mode]);
  if (review === undefined) return null;
  const result = "result" in review ? review.result : undefined;
  const undo = (result?.intent ?? ("intent" in review ? review.intent : undefined)) === "undo";
  const saving = review.mode === "saving";
  const title = undo ? "Undo the last console save" : result?.kind === "no-op" ? "Nothing to save" : `Review ${editor.count} ${editor.count === 1 ? "change" : "changes"}`;
  const back = () => {
    editor.closeReview();
    const first = result?.issues.find((issue) => issue.field !== undefined);
    if (first) onIssue(first);
    else requestAnimationFrame(() => document.getElementById(undo ? "capability-undo" : "capability-review-changes")?.focus());
  };
  const ref = (id: FieldIdV1) => editor.snapshot?.fields.find((field) => field.id === id)?.hint;
  return <Dialog.Root open onOpenChange={(open) => { if (!open && !saving) back(); }} disablePointerDismissal={saving}>
    <Dialog.Portal>
      <Dialog.Backdrop className="cap-review-backdrop" />
      <Dialog.Popup className="sheet cap-review" initialFocus={titleRef}>
        <div aria-hidden="true" className="sheet-handle" />
        <header className="cap-review-head"><Dialog.Title ref={titleRef} tabIndex={-1}>{title}</Dialog.Title>
          <Dialog.Description>{label} · {undo ? "restores its config file" : "writes to its config file"} · applies after restart</Dialog.Description></header>
        <div className="cap-review-body">
          {review.mode === "checking" && <p role="status">Checking {undo ? "the backup" : `${editor.count} changes`} against {label}’s config…</p>}
          {review.mode === "stale" && <div ref={noticeRef} tabIndex={-1} role="alert"><strong>This review is out of date.</strong> Nothing was saved. Refresh and compare your edits with the current file.</div>}
          {review.mode === "expired" && <div ref={noticeRef} tabIndex={-1} role="alert"><strong>This review expired.</strong> A review is valid for five minutes. Nothing was saved.</div>}
          {review.mode === "refused" && <div ref={noticeRef} tabIndex={-1} role="alert"><strong>Nothing was saved.</strong> {label} refused the operation. Your edits are kept.</div>}
          {result?.kind === "no-op" && <p>Your edits match the saved configuration. The last save and its Undo are unchanged.</p>}
          {result?.kind === "blocked" && <div role="alert" className="cap-error"><strong>{result.issues.length} {result.issues.length === 1 ? "issue" : "issues"} to fix. Nothing was saved.</strong>
            <ul>{result.issues.map((issue, i) => <li key={i}>{issue.field && <button className="settings-button" type="button" onClick={() => { editor.closeReview(); onIssue(issue); }}>
              {issue.row === undefined ? settingLabels[issue.field] : `Fallback ${issue.row + 1}`}</button>} {issueText(issue)}</li>)}</ul></div>}
          {result?.kind === "ready" && <p className="sr-only" role="status">Review ready{result.warnings.length ? `, ${result.warnings.length} warnings` : ""}.</p>}
          {result?.kind === "ready" && (undo ? <>
            <p>{label}’s config file will be restored exactly as it was before the last console save, including its formatting.</p>
            <dl className="cap-undo-facts"><dt>Restored</dt><dd>Every setting that save changed</dd><dt>Not changed</dt><dd>Credentials and environment files</dd><dt>Afterwards</dt><dd>Undo is used up until the next console save</dd></dl>
            <p className="sheet-footnote">The agent keeps running its current settings until restart. Plugin declarations must match and their factories are checked on the next start, not by Preview.</p>
          </> : <>
            {editorGroups.map((group) => {
              const ids: readonly FieldIdV1[] = [...group.fields, ...("advanced" in group ? group.advanced.fields : [])];
              const scoped = result.changes.filter(({ field }) => ids.includes(field));
              if (scoped.length === 0) return null;
              return <section className="cap-review-group" key={group.id}><h3>{group.title}</h3>{scoped.map((change) => <div key={change.field} className="cap-change">
                <div>{settingLabels[change.field]}</div>
                <div>{change.field === "runtime.fallbacks" ? <FallbackDiff change={change} /> : <div className="cap-diff-line"><span className="cap-before">{settingDisplay(change.field, change.before, ref(change.field))}</span><span aria-hidden="true">→</span>
                  <strong>{settingDisplay(change.field, change.after, ref(change.field))}</strong>{change.after.state === "unset" && <span className="settings-chip">Reset</span>}</div>}
                  {result.warnings.filter(({ field }) => field === change.field).map((warning) => <p key={`${warning.code}-${warning.row ?? "field"}`} className="cap-effect">{warning.row === undefined ? "" : `Fallback ${warning.row + 1}: `}{effectText[warning.code]}</p>)}
                </div>
              </div>)}</section>;
            })}
            <p className="sheet-footnote">Saving changes this agent’s config file. Formatting may change and required ignore entries may be added. Other settings are kept. Plugin declarations are checked at the next start, not by Preview. The agent keeps running its current settings until restart.</p>
          </>)}
        </div>
        <footer className="cap-review-actions"><button className="settings-button" type="button" disabled={saving} onClick={back}>{undo ? "Back" : "Back to edits"}</button>
          {review.mode === "stale" ? <button className="settings-button is-primary" type="button" onClick={editor.refresh}>Refresh settings</button>
            : review.mode === "expired" || review.mode === "refused" ? <button className="settings-button is-primary" type="button" onClick={() => void editor.reviewChanges(undo ? "undo" : "edit")}>Review again</button>
            : result?.kind === "no-op" ? <button className="settings-button" type="button" onClick={editor.discard}>Discard edits</button>
            : <button className="settings-button is-primary" type="button" disabled={saving || result?.kind !== "ready" || !editor.canSubmit} onClick={() => void editor.save()}>{saving ? "Saving…" : undo ? "Confirm Undo" : "Save only"}</button>}
        </footer>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function AgentSettingsNotices({ editor }: { readonly editor: AgentSettingsEditor }) {
  const uncertain = useRef<HTMLDivElement>(null);
  useEffect(() => { if (editor.flight && !editor.flight.refreshed) uncertain.current?.focus(); }, [editor.flight]);
  if (!editor.canSubmit && editor.count > 0) return <p className="settings-notice" role="status">Edits kept — reconnect to review or save</p>;
  if (editor.flight) return <div ref={uncertain} tabIndex={-1} className="settings-notice cap-reconcile" role="alert"><strong>{editor.flight.intent === "undo" ? "Undo not confirmed." : "Save not confirmed."}</strong>
    <p>The agent did not confirm the write. Refresh to see what is saved now. The console will not retry it automatically.</p>
    <button className="settings-button" type="button" disabled={!editor.canSubmit || editor.loading} onClick={editor.refresh}>Refresh settings</button>
    {editor.flight.refreshed && <><p>{editor.flight.intent === "undo" ? "Current settings can’t prove that the entire file was restored. Inspect the file before trying Undo again." : "Not all the reviewed settings match the file. Compare the differences before reviewing again."}</p>
      {editor.flight.intent === "edit" && editor.flight.changes.filter((change) => !sameAuthored(editor.current?.fields.find(({ id }) => id === change.field)?.saved, change.after)).map((change) => {
        const field = editor.current?.fields.find(({ id }) => id === change.field);
        return <p key={change.field}>{settingLabels[change.field]}: File {change.field === "runtime.fallbacks" && field?.saved.state === "value" ? rows(field.saved).map(routeDetails).join(" → ") : settingDisplay(change.field, field?.saved, field?.hint)} · Reviewed {change.field === "runtime.fallbacks" && change.after.state === "value" ? rows(change.after).map(routeDetails).join(" → ") : settingDisplay(change.field, change.after, field?.hint)}</p>;
      })}
      <button className="settings-button" type="button" onClick={() => editor.acceptReconciliation()} disabled={!editor.reconcilePossible}>{editor.flight.intent === "edit" ? "Keep edits and review again" : "Acknowledge, without retrying"}</button>
      {!editor.reconcilePossible && <><p>The fallback list changed. To reconcile, use its current order and keep the other edits.</p>
        <button className="settings-button" type="button" onClick={() => editor.acceptReconciliation(true)}>Use current fallbacks, keep other edits</button></>}</>}
  </div>;
  if (editor.drift) return <div className="settings-notice cap-reconcile" role="alert"><strong>The saved config or agent process changed.</strong>
    <p>Your edits are kept. Compare them with the current file before reviewing again.</p>
    {Object.entries(editor.changes).map(([field, draft]) => {
      const current = editor.current?.fields.find(({ id }) => id === field);
      const id = field as FieldIdV1;
      return <p key={id}>{settingLabels[id]}: File {settingDisplay(id, current?.saved, current?.hint)} · Your edit {settingDisplay(id, draft, current?.hint)}</p>;
    })}
    <button className="settings-button" type="button" disabled={!editor.canSubmit || !editor.reconcilePossible} onClick={() => editor.acceptReconciliation()}>Keep edits on this revision</button>
    {!editor.reconcilePossible && <p>Revert the fallback edits first. The list changed in the file.</p>}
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
  const affected = editorGroups.filter((group) => [...group.fields, ...("advanced" in group ? group.advanced.fields : [])].some((id) => editor.changes[id] !== undefined)).map(({ title }) => title).join(", ");
  if (editor.count > 0) return <>
    <div className="settings-savebar cap-savebar" role="region" aria-label="Unsaved changes">
      <span className="settings-savebar-text" aria-live="polite"><i className="settings-dot" aria-hidden="true" />{editor.count} unsaved {editor.count === 1 ? "change" : "changes"}{editor.issues.length > 0 && ` · ${editor.issues.length} to fix`}<b className="cap-save-branches">{affected}</b></span>
      <button type="button" className="settings-button is-ghost cap-drawn" disabled={editor.saving} onClick={() => setConfirm(true)}>Discard</button>
      <button type="button" className="settings-button is-primary cap-drawn" id="capability-review-changes" disabled={!editor.canSubmit || editor.saving || editor.drift || editor.loading || editor.current === undefined} onClick={() => void editor.reviewChanges()}>Review changes</button>
    </div>
    {confirm && <SettingsDiscardDialog count={editor.count} label={agent.label} cancel={() => setConfirm(false)} discard={() => { setConfirm(false); editor.discard(); onDiscard(); }} />}
  </>;
  if (kind !== "saved" || editor.complete?.dismissed) return null;
  return <div className="settings-savebar cap-savebar is-saved" role="status" tabIndex={-1} ref={bar}>
    <span className="settings-savebar-text"><Icon name="check" size={12} /> Saved · <strong>Applies after restart</strong></span>
    <a className="cap-restart-link" href={`?agent=${encodeURIComponent(agent.sourceId)}&settings=agent`} onClick={navigate}>Restart &amp; status</a>
    <button type="button" className="settings-button is-ghost cap-drawn" onClick={editor.dismiss}>Dismiss</button>
  </div>;
}

export function AgentSettingsRecovery({ editor }: { readonly editor: AgentSettingsEditor }) {
  const title = useRef<HTMLHeadingElement>(null);
  const undone = editor.complete?.kind === "undone";
  useEffect(() => { if (undone) title.current?.focus(); }, [undone]);
  const undo = editor.current?.undo;
  const reason = editor.count ? "Review or discard your unsaved changes before using Undo." : editor.saving ? "Wait for the current write to finish." : editor.flight ? "Refresh and inspect the last write before using Undo."
    : !editor.canSubmit ? "Reconnect before using Undo." : undo === "stale" ? "The config file changed after the last console save." : undo === "missing" ? "There is no eligible backup to restore."
      : undo === "plugin-declarations-changed" ? "Plugin declarations changed. Restore this file in the owner terminal." : undo === "invalid" ? "The backup could not be verified." : undefined;
  return <article className="capability-recovery cap-recovery" aria-labelledby="capability-recovery"><h2 ref={title} tabIndex={-1} id="capability-recovery">Configuration recovery</h2>
    <p className="settings-row-note">{undone ? <><strong>Undone.</strong> Applies after restart. </> : null}Undo restores the config file exactly as it was before the last console save.{reason && ` ${reason}`}</p>
    <button className="settings-button cap-drawn" id="capability-undo" type="button" disabled={reason !== undefined || undo !== "eligible"} onClick={() => void editor.reviewChanges("undo")}>Undo…</button>
  </article>;
}

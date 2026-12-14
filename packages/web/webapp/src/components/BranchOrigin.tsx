import { useEffect, useId, useState, type ReactNode } from "react";
import { api } from "../api";
import type { Branch } from "../branches";
import { useConsoleStore } from "../console-store";
import type { MessagePart } from "../types";
import { BranchProgress } from "./BranchCard";
import { useBranches } from "./Branches";
import { Icon } from "./Icon";
import { shortDateTime } from "./time";

type Origin = Extract<MessagePart, { type: "branch-origin" }>;

/** Drawn, not spoken: generated content would join the next control's name. */
const Dot = ({ breaks }: { breaks?: boolean }) => <span className={`branch-dot${breaks ? " is-break" : ""}`} aria-hidden="true">·</span>;

function CarriedContext({ id, mode }: { id: string; mode: Exclude<Branch["mode"], "empty"> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>();
  const panel = useId();
  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    void api.branchContext(id, request.signal).then(result => {
      if (!request.signal.aborted) setText(result.mode === mode && typeof result.text === "string" ? result.text : null);
    }).catch(() => { if (!request.signal.aborted) setText(null); });
    return () => request.abort();
  }, [open, id, mode]);
  return <>
    <button type="button" className="branch-context-toggle" aria-expanded={open} aria-controls={panel} onClick={() => {
      if (open) setText(undefined);
      setOpen(!open);
    }}>Carried a {mode === "summary" ? "summary" : "recent transcript"}<Icon name={open ? "chevron-down" : "chevron"} size={12} /></button>
    <div id={panel} className="branch-context" hidden={!open}>
      {open && (text ? <pre className="compaction-preview-text" tabIndex={0}>{text}</pre>
        : <p>{text === undefined ? "Loading context…" : "Context unavailable. Reopen to try again."}</p>)}
    </div>
  </>;
}

/**
 * What the agent in the parent conversation asked this branch to do, shown as
 * the branch's first message. It is the agent's text and carries no owner
 * authority, so it never borrows the owner's bubble.
 */
function BranchBrief({ parentId, message, started, children }: {
  parentId: string; message: string; started?: boolean; children?: ReactNode;
}) {
  const { resolveThreadReference } = useConsoleStore();
  const from = useId();
  const parent = resolveThreadReference(parentId)?.title ?? "the parent conversation";
  return <section className="branch-brief" aria-labelledby={from}>
    <p className="branch-brief-from" id={from}>From the agent in {parent}{started && " · started by you"}</p>
    <div className="markdown branch-brief-text">{message}</div>
    {children}
  </section>;
}

export function BranchStart({ data }: { data: unknown }) {
  const part = data as Partial<Extract<MessagePart, { type: "branch-start" }>> | undefined;
  if (!part || typeof part.parentThreadId !== "string" || typeof part.message !== "string") return null;
  return <BranchBrief parentId={part.parentThreadId} message={part.message} started={part.approved === true} />;
}

export function BranchOrigin({ origin, threadId }: { origin?: Origin; threadId?: string }) {
  const { selectedThread, detail, resolveThreadReference, branchAction, selectThread } = useConsoleStore();
  const scope = useBranches();
  const [busy, setBusy] = useState(false);
  if (!selectedThread?.branch || !selectedThread.parentThreadId || !scope) return null;
  const { id, branch, parentThreadId, archivedAt } = selectedThread;
  if (origin && (origin.parentThreadId !== parentThreadId || threadId !== id)) return null;
  const parent = resolveThreadReference(parentThreadId)?.title ?? "parent conversation";
  const failed = branch.state === "failed" || branch.state === "unknown";
  const task = branch.task.state;
  const held = task === "held" || task === "expired";
  // Once the server starts the branch, the same text arrives as the first
  // turn's branch-start part. Until then the origin row stands in for it.
  const started = detail?.thread.id === id
    && detail.messages.some(row => row.parts.some(part => part.type === "branch-start"));
  const brief = started ? undefined : origin?.initialMessage;
  const note = task === "cancelled" ? "Discarded"
    : task === "pending" ? "Queued · starts when ready"
    : task === "claimed" ? "Starting…"
    : task === "uncertain" ? "Start unconfirmed. It won’t be replayed automatically."
    : !held ? undefined
    : branch.task.heldReason === "failed_before_dispatch" ? "Couldn’t start on its own · waiting for you"
    : "Waiting for you to start";
  const act = (action: Parameters<typeof branchAction>[1]) => {
    if (busy) return;
    setBusy(true);
    void branchAction(id, action).catch(() => undefined).finally(() => setBusy(false));
  };
  return <>
    <section className="branch-origin" aria-label="Branch origin">
      <div className="branch-origin-head">
        <strong>Branched from {parent}</strong>
        <a href={`?thread=${encodeURIComponent(parentThreadId)}`} onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          if (branch.anchorMessageId) scope.jump(parentThreadId, branch.anchorMessageId);
          else selectThread(parentThreadId);
        }}>{branch.anchorMessageId ? "Jump to fork point" : "Open parent conversation"}</a>
      </div>
      <div className="branch-origin-meta">
        <time dateTime={branch.forkedAt}>{shortDateTime(branch.forkedAt)}</time>
        {branch.origin === "agent" && <><Dot /><span>by the agent</span></>}
        {branch.state === "ready" && (branch.mode === "empty" ? <><Dot /><span>Started empty</span></>
          // On a phone the disclosure takes its own line and needs no separator.
          : <><Dot breaks /><CarriedContext key={id} id={id} mode={branch.mode} /></>)}
      </div>
      {failed ? <div className="branch-origin-state">
        <strong className="branch-status is-error">Context preparation failed</strong>
        <p>{branch.state === "unknown" ? "The import may have succeeded. Retry the original request to confirm it."
          : branch.mode === "transcript" ? "Retry with the recent transcript or continue without context."
          : "Retry with the same context, use a recent transcript, or continue without context."}</p>
        {!archivedAt && <div className="branch-actions">
          <button type="button" className="branch-primary" disabled={busy} onClick={() => act({ kind: "retry", mode: branch.mode })}>Retry</button>
          {branch.state !== "unknown" && <>
            {branch.mode !== "transcript" && <button type="button" disabled={busy} onClick={() => act({ kind: "retry", mode: "transcript" })}>Use recent transcript</button>}
            <button type="button" disabled={busy} onClick={() => act({ kind: "retry", mode: "empty" })}>Start empty</button>
          </>}
        </div>}
      </div> : branch.state !== "ready" && <div className="branch-origin-state"><BranchProgress progress={branch.progress} /></div>}
      {!origin && (held || task === "pending") && <p className="branch-note">Load earlier messages to see the agent’s first message.</p>}
      {!brief && task === "uncertain" && <p className="branch-note">{note}</p>}
    </section>
    {brief && <BranchBrief parentId={parentThreadId} message={brief}>
      {note && <div className="branch-note">
        <span>{note}</span>
        {!archivedAt && (held || task === "pending") && <span className="branch-actions">
          {held && branch.state === "ready" && <button type="button" className="branch-primary" disabled={busy} onClick={() => act({ kind: "task", action: "start" })}>Start</button>}
          <button type="button" disabled={busy} onClick={() => act({ kind: "task", action: "cancel" })}>Discard</button>
        </span>}
      </div>}
    </BranchBrief>}
  </>;
}

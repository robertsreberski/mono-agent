import { useEffect, useState } from "react";
import { api } from "../api";
import { branchStatus, type Branch } from "../branches";
import { useConsoleStore } from "../console-store";
import type { MessagePart } from "../types";
import { BranchProgress } from "./BranchCard";
import { useBranches } from "./Branches";
import { Icon } from "./Icon";
import { shortDateTime } from "./time";

type Origin = Extract<MessagePart, { type: "branch-origin" }>;

function CarriedContext({ id, mode }: { id: string; mode: Branch["mode"] }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    void api.branchContext(id, request.signal).then(result => {
      if (!request.signal.aborted) setText(result.mode === mode && typeof result.text === "string" ? result.text : null);
    }).catch(() => { if (!request.signal.aborted) setText(null); });
    return () => request.abort();
  }, [open, id, mode]);
  if (mode === "empty") return <span>Started empty</span>;
  return <details onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) setText(undefined);
  }}>
    <summary>Carried context · {mode === "summary" ? "Summary" : "Recent transcript"}</summary>
    {open && (text ? <pre className="compaction-preview-text" tabIndex={0}>{text}</pre>
      : <p>{text === undefined ? "Loading context…" : "Context unavailable. Reopen to try again."}</p>)}
  </details>;
}

function AgentTask({ parentId, message, note, children }: {
  parentId: string; message: string; note: string; children?: React.ReactNode;
}) {
  const { resolveThreadReference } = useConsoleStore();
  const parent = resolveThreadReference(parentId)?.title ?? "the parent conversation";
  return <section className="branch-task" aria-label="Agent task">
    <strong><Icon name="agent" size={15} /> Task from the agent in “{parent}”.</strong>
    <p>{message}</p>
    <small>{note}</small>
    {children}
  </section>;
}

export function BranchStart({ data }: { data: unknown }) {
  const part = data as Partial<Extract<MessagePart, { type: "branch-start" }>> | undefined;
  if (!part || typeof part.parentThreadId !== "string" || typeof part.message !== "string") return null;
  return <AgentTask parentId={part.parentThreadId} message={part.message}
    note={part.approved ? "Start approved by you" : "Requested by the agent"} />;
}

export function BranchOrigin({ origin, threadId }: { origin?: Origin; threadId?: string }) {
  const { selectedThread, resolveThreadReference, branchAction, selectThread } = useConsoleStore();
  const scope = useBranches();
  const [busy, setBusy] = useState(false);
  if (!selectedThread?.branch || !selectedThread.parentThreadId || !scope) return null;
  const { id, branch, parentThreadId, archivedAt } = selectedThread;
  if (origin && (origin.parentThreadId !== parentThreadId || threadId !== id)) return null;
  const parent = resolveThreadReference(parentThreadId)?.title ?? "parent conversation";
  const failed = branch.state === "failed" || branch.state === "unknown";
  const task = branch.task.state;
  const held = task === "held" || task === "expired";
  const taskNote = task === "cancelled" ? "Discarded"
    : task === "pending" ? "Queued · starts when ready"
    : task === "expired" ? "Expired · waiting for you"
    : branch.task.heldReason === "failed_before_dispatch" ? "Needs input · the task could not start."
    : "On hold · waiting for you";
  const act = (action: Parameters<typeof branchAction>[1]) => {
    if (busy) return;
    setBusy(true);
    void branchAction(id, action).catch(() => undefined).finally(() => setBusy(false));
  };
  return <section className="branch-origin" aria-label="Branch origin">
    <div className="branch-origin-head">
      <Icon name="branch" size={16} />
      <div><strong>Branched from {parent}</strong>
        <small><time dateTime={branch.forkedAt}>{shortDateTime(branch.forkedAt)}</time> · by {branch.origin === "user" ? "you" : "agent"}</small>
      </div>
      <a href={`?thread=${encodeURIComponent(parentThreadId)}`} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        if (branch.anchorMessageId) scope.jump(parentThreadId, branch.anchorMessageId);
        else selectThread(parentThreadId);
      }}>{branch.anchorMessageId ? "Jump to fork point" : "Open parent conversation"}</a>
    </div>
    {branch.state === "ready" ? <CarriedContext key={id} id={id} mode={branch.mode} /> : failed ? <div>
      <strong className="branch-error">Context preparation failed</strong>
      <p>{branch.state === "unknown" ? "The import may have succeeded. Retry the original request to confirm it."
        : branch.mode === "transcript" ? "Retry with the recent transcript or continue without context."
        : "Retry with the same context, use a recent transcript, or continue without context."}</p>
      {!archivedAt && <div className="branch-actions">
        <button className="branch-primary" disabled={busy} onClick={() => act({ kind: "retry", mode: branch.mode })}>Retry</button>
        {branch.state !== "unknown" && <>
          {branch.mode !== "transcript" && <button disabled={busy} onClick={() => act({ kind: "retry", mode: "transcript" })}>Use recent transcript</button>}
          <button disabled={busy} onClick={() => act({ kind: "retry", mode: "empty" })}>Start empty</button>
        </>}
      </div>}
    </div> : <div>{branchStatus(selectedThread).label}<BranchProgress progress={branch.progress} /></div>}
    {task === "uncertain" && <p>Task start unconfirmed. It won’t be replayed automatically.</p>}
    {!origin && (held || task === "pending") && <p>Load earlier messages to review the agent task.</p>}
    {origin?.initialMessage && (held || task === "pending" || task === "cancelled") &&
      <AgentTask parentId={parentThreadId} message={origin.initialMessage}
        note={taskNote}>
        {!archivedAt && task !== "cancelled" && <div className="branch-actions">
          {held && branch.state === "ready" && <button className="branch-primary" disabled={busy} onClick={() => act({ kind: "task", action: "start" })}>Start task</button>}
          <button disabled={busy} onClick={() => act({ kind: "task", action: "cancel" })}>Discard</button>
        </div>}
      </AgentTask>}
  </section>;
}

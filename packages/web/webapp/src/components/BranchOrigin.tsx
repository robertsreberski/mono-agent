import { TextMessagePartProvider, useAuiState } from "@assistant-ui/react";
import { useEffect, useId, useState } from "react";
import type { WebBranchContext } from "../../../src/contracts.js";
import { api } from "../api";
import type { Branch } from "../branches";
import { useConsoleStore } from "../console-store";
import type { MessagePart } from "../types";
import { BranchProgress } from "./BranchCard";
import { useBranches } from "./Branches";
import { Icon } from "./Icon";
import { MessageMarkdown } from "./MessageMarkdown";
import { RenderErrorBoundary } from "./RenderErrorBoundary";
import { shortDateTime } from "./time";

type Origin = Extract<MessagePart, { type: "branch-origin" }>;

/** Drawn, not spoken: generated content would join the next control's name. */
const Dot = ({ breaks }: { breaks?: boolean }) => <span className={`branch-dot${breaks ? " is-break" : ""}`} aria-hidden="true">·</span>;

function CarriedContext({ id, mode }: { id: string; mode: Exclude<Branch["mode"], "empty"> }) {
  const [open, setOpen] = useState(false);
  const [context, setContext] = useState<WebBranchContext | null>();
  const panel = useId();
  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    void api.branchContext(id, request.signal).then(result => {
      if (!request.signal.aborted) setContext(result.mode === mode && typeof result.text === "string" ? result : null);
    }).catch(() => { if (!request.signal.aborted) setContext(null); });
    return () => request.abort();
  }, [open, id, mode]);
  return <>
    <button type="button" className="branch-context-toggle" aria-expanded={open} aria-controls={panel} onClick={() => {
      if (open) setContext(undefined);
      setOpen(!open);
    }}>{mode === "summary" ? "Summary in branch history" : "Carried a recent transcript"}<Icon name={open ? "chevron-down" : "chevron"} size={12} /></button>
    <div id={panel} className="branch-context" hidden={!open}>
      {open && (context ? <ContextPreview context={context} />
        : <p>{context === undefined ? "Loading context…" : "Context unavailable. Reopen to try again."}</p>)}
    </div>
  </>;
}

function ContextPreview({ context }: { context: WebBranchContext }) {
  if (context.mode === "transcript") return <pre className="compaction-preview-text" tabIndex={0}>{context.text}</pre>;
  const { receipt, summaryText } = context;
  const valid = receipt && Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0 && typeof receipt.sha256 === "string"
    && /^[a-f0-9]{64}$/u.test(receipt.sha256);
  return <>
    {typeof summaryText === "string" && summaryText.trim() ? <>
      <p className="branch-summary-label">Agent-written summary</p>
      <div className="branch-summary-body" role="region" aria-label="Agent-written summary" tabIndex={0}>
        <TextMessagePartProvider text={summaryText}>
          <MessageMarkdown smooth={false} skipHtml disallowedElements={["img"]} />
        </TextMessagePartProvider>
      </div>
    </> : <p>Summary text isn't available for this branch.</p>}
    {valid ? <p className="branch-receipt">Receipt · {receipt.bytes < 1024
      ? `${receipt.bytes} ${receipt.bytes === 1 ? "byte" : "bytes"}` : `${(receipt.bytes / 1024).toFixed(1)} KB`} ·{" "}
      <span title={receipt.sha256}>SHA-256 {receipt.sha256.slice(0, 8)}…</span>
    </p> : <p className="branch-receipt">Receipt details unavailable.</p>}
  </>;
}

/**
 * Where an agent's start stands, in the words its row uses (`branchStatus`).
 * Start and Discard sit beside the line and say what it waits for.
 * `turn`: its first turn exists.
 */
function startNote(branch: Branch, turn: boolean) {
  switch (branch.task.state) {
    case "cancelled": return "Discarded";
    case "pending": return "Queued";
    case "claimed": return turn ? undefined : "Starting…";
    case "uncertain": return "Start unconfirmed. It won’t be sent again.";
    case "held": case "expired":
      if (branch.task.heldReason === "cancelled_before_dispatch") return "Start cancelled";
      if (branch.task.heldReason === "failed_before_dispatch") return "Couldn’t start";
      return "Waiting for you";
  }
}

/**
 * The line under the opening message, and what the owner may do about it. It
 * reads the branch, not the message above it: a start that failed locally has
 * already written its first turn, and still waits for Start or Discard.
 * `turn` undefined: this copy of the message carries no state.
 */
function useStartNote(turn: boolean | undefined) {
  const { selectedThread, branchAction } = useConsoleStore();
  const [busy, setBusy] = useState(false);
  const branch = turn === undefined ? undefined : selectedThread?.branch;
  const note = branch && startNote(branch, turn === true);
  if (!selectedThread || !branch || !note) return undefined;
  const task = branch.task.state;
  const held = task === "held" || task === "expired";
  const undecided = !selectedThread.archivedAt && (held || task === "pending");
  const act = (action: "start" | "cancel") => {
    if (busy) return;
    setBusy(true);
    void branchAction(selectedThread.id, { kind: "task", action }).catch(() => undefined).finally(() => setBusy(false));
  };
  // Everything the line and its controls are drawn from, as one value.
  const phase = [task, branch.task.heldReason, branch.state, undecided].join(":");
  return { note, busy, undecided, phase, start: undecided && held && branch.state === "ready" ? () => act("start") : undefined, discard: () => act("cancel") };
}

/**
 * What the agent in the parent conversation asked this branch to do, shown as
 * the branch's first message. It is the agent's text and carries no owner
 * authority, so it never borrows the owner's bubble.
 *
 * The parent's title is chosen by that same agent. Everything the console
 * itself asserts — whose message this is, and whether the owner started it —
 * comes first, in its own elements and in the region's name; the title follows
 * in a marked element of its own and is never part of either.
 *
 * The owner may be about to start this text, so every word of it has to be
 * readable first. Formatted, it is Markdown shown as written (`asWritten`).
 * While Start or Discard is offered, "Show as written" beside them swaps the
 * formatting for the exact characters Start would send: that view depends on
 * no renderer and no list of what a renderer leaves out. Text the renderer
 * cannot draw at all, such as quotes nested deeper than its stack, is shown
 * plain, so the message and its Start are never lost to formatting.
 */
function BranchBrief({ parentId, message, started, turn }: {
  parentId: string; message: string; started?: boolean; turn?: boolean;
}) {
  const { resolveThreadReference } = useConsoleStore();
  const state = useStartNote(turn);
  const title = resolveThreadReference(parentId)?.title;
  // "Show as written" belongs to one text in one state of its start. A new
  // text, a claim or a start that comes back held begins formatted again,
  // rather than reopening a view chosen for something else.
  const shown = `${state?.phase ?? ""}\n${message}`;
  const [view, setView] = useState({ shown, written: false });
  if (view.shown !== shown) setView({ shown, written: false });
  const source = view.shown === shown && view.written && state?.undecided === true;
  return <section className="branch-brief"
    aria-label={`Message from the agent in the parent conversation${started ? ", started by you" : ""}`}>
    <p className="branch-brief-from">
      {started && <><span className="branch-brief-approval">Started by you</span><Dot /></>}
      <span>From the agent in{title ? "" : " the parent conversation"}</span>
      {title && <span className="branch-brief-title" title={title}>{title}</span>}
    </p>
    {source ? <pre className="branch-brief-source">{message}</pre>
      : <RenderErrorBoundary scope="branch-first-message" resetKey={message}
        fallback={() => <div className="markdown branch-brief-text is-plain">{message}</div>}>
        <TextMessagePartProvider text={message}>
          <MessageMarkdown className="markdown branch-brief-text" smooth={false} asWritten />
        </TextMessagePartProvider>
      </RenderErrorBoundary>}
    {state && <div className="branch-note">
      <span>{state.note}</span>
      {state.undecided && <>
        <span className="branch-actions">
          {state.start && <button type="button" className="branch-primary" disabled={state.busy} onClick={state.start}>Start</button>}
          <button type="button" disabled={state.busy} onClick={state.discard}>Discard</button>
        </span>
        <span className="branch-actions branch-view">
          <button type="button" onClick={() => setView({ shown, written: !source })}>{source ? "Show formatted" : "Show as written"}</button>
        </span>
      </>}
    </div>}
  </section>;
}

const hasStart = (row: { parts: readonly MessagePart[] }) => row.parts.some(part => part.type === "branch-start");

export function BranchStart({ data }: { data: unknown }) {
  const part = data as Partial<Extract<MessagePart, { type: "branch-start" }>> | undefined;
  const { selectedThread, detail } = useConsoleStore();
  const messageId = useAuiState(state => state.message.id);
  if (!part || typeof part.parentThreadId !== "string" || typeof part.message !== "string") return null;
  // A retried start leaves the earlier attempt in the transcript. The branch's
  // one start state belongs under the newest of them.
  const current = !!selectedThread && detail?.thread.id === selectedThread.id
    && selectedThread.parentThreadId === part.parentThreadId
    && detail.messages.filter(hasStart).at(-1)?.id === messageId;
  return <BranchBrief parentId={part.parentThreadId} message={part.message} started={part.approved === true}
    turn={current ? true : undefined} />;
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
  // Once the server claims the start, the same text is the first turn's
  // branch-start part, kept even if that turn fails. Until then the origin row
  // stands in for it. Only the text is deduplicated: the note and its actions
  // follow whichever of the two is on screen.
  const turn = detail?.thread.id === id && detail.messages.some(hasStart);
  const brief = turn ? undefined : origin?.initialMessage;
  const retry = (mode: Branch["mode"]) => {
    if (busy) return;
    setBusy(true);
    void branchAction(id, { kind: "retry", mode }).catch(() => undefined).finally(() => setBusy(false));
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
        <strong className="branch-status is-error">Context failed</strong>
        <p>{branch.state === "unknown" ? "The context may already be in place. Retry to confirm."
          : branch.mode === "transcript" ? "Retry with the recent transcript, or start empty."
          : "Retry with the same context, use a recent transcript, or start empty."}</p>
        {!archivedAt && <div className="branch-actions">
          <button type="button" className="branch-primary" disabled={busy} onClick={() => retry(branch.mode)}>Retry</button>
          {branch.state !== "unknown" && <>
            {branch.mode !== "transcript" && <button type="button" disabled={busy} onClick={() => retry("transcript")}>Use recent transcript</button>}
            <button type="button" disabled={busy} onClick={() => retry("empty")}>Start empty</button>
          </>}
        </div>}
      </div> : branch.state !== "ready" && <div className="branch-origin-state"><BranchProgress progress={branch.progress} /></div>}
      {/* Neither the origin row nor a first turn is on this page. */}
      {!origin && !turn && (task === "held" || task === "expired" || task === "pending")
        && <p className="branch-note">Load earlier messages to see the agent’s first message.</p>}
      {!brief && !turn && task === "uncertain" && <p className="branch-note">{startNote(branch, false)}</p>}
    </section>
    {brief && <BranchBrief parentId={parentThreadId} message={brief} turn={false} />}
  </>;
}

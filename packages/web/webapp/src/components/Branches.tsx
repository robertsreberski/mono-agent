import { useAuiEvent, useAuiState } from "@assistant-ui/react";
import { Dialog } from "@base-ui/react/dialog";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { api, ApiError } from "../api";
import { canBranch } from "../branches";
import { useConsoleStore } from "../console-store";
import { BranchCard } from "./BranchCard";
import { Icon } from "./Icon";
import type { ThreadSummary } from "../types";
import { MESSAGE_TARGET_MISSING, MESSAGE_TARGET_UNNAMED, OPEN_MESSAGE_EVENT, type MessageTargetRequest } from "../message-target";

interface Timeline {
  readonly threadId?: string;
  readonly branches: readonly ThreadSummary[];
  readonly disabled: ReadonlySet<string>;
  readonly creating: boolean;
  /**
   * `complete`: a loaded turn has completed. `none`: no turn has, as the whole
   * loaded history or the server's refusal shows. `unknown`: only unloaded
   * pages could tell, so the server decides when asked.
   */
  readonly history: "complete" | "none" | "unknown";
  /** One path for the menu, a message and /fork. Without an anchor: the latest completed turn. */
  readonly create?: (anchorMessageId?: string, title?: string) => void;
  readonly jump: (threadId: string, messageId: string) => void;
}
const Scope = createContext<Timeline | null>(null);
export const useBranches = () => useContext(Scope);

interface JumpTarget {
  readonly threadId: string;
  /** Absent once landed: the conversation is being read there, not followed. */
  readonly messageId?: string;
  readonly toolCallId?: string;
  /** Who asked: the copy of a failure, and whether the landing is marked. */
  readonly origin?: "fork" | "inbox";
}

/** Pages that may add nothing (an agent-owned cron page) before the walk gives up. */
const MAX_EMPTY_PAGES = 3;

const notice = (message: string) => window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: { message } }));

// A deep link can name an anchor outside the first page. Walk only the
// selected conversation's history, one page at a time; a new selection or a
// new target cancels it. The same walk serves a branch's fork point and an
// Inbox row's message (OPEN_MESSAGE_EVENT).
export function useForkJump(content: RefObject<HTMLDivElement | null>, runtimeThreadId: string | null) {
  const { selectThread, selectedThreadId, detail, loadOlderMessages, hasOlderMessages, selectionError, selectionLoading } = useConsoleStore();
  const [target, setTarget] = useState<JumpTarget | null>(null);
  // Re-run the walk when a page settled without changing what it reads.
  const [pageTick, setPageTick] = useState(0);
  // Bumped to return to the latest even when no target changes: an operator
  // scrolled up in the open conversation, with nothing targeted, still has to
  // be taken to the latest message a fallback promised.
  const [followKey, setFollowKey] = useState(0);
  const followLatest = useCallback(() => {
    setTarget(null);
    setFollowKey(key => key + 1);
  }, []);
  // The adapter publishes a prepended page after the store commit. A frame
  // alone is not evidence that the old index-bound rows have been replaced.
  const inRuntime = useAuiState(state => !!target?.messageId && state.thread.messages.some(message => message.id === target.messageId));
  const paging = useRef<{ readonly target: JumpTarget; readonly loaded: number; pending: boolean; readonly empty: number } | null>(null);
  // Ignore initialization and geometry changes while locating the anchor.
  // Once there, follow only a local send or a return to the tail. The runtime
  // also emits thread.runStart for remote turns mirrored through SSE.
  const resumeFollow = useCallback(() => {
    setTarget(current => current?.messageId ? current : null);
  }, []);
  useAuiEvent("composer.send", resumeFollow);
  useEffect(() => {
    const onOpen = (event: Event) => {
      const request = (event as CustomEvent<MessageTargetRequest | undefined>).detail;
      if (request === undefined) return;
      paging.current = null;
      if (request.messageId === undefined) {
        // Nothing to land on: the latest, followed as usual, and said so.
        followLatest();
        notice(MESSAGE_TARGET_UNNAMED);
        return;
      }
      setTarget({
        threadId: request.threadId,
        messageId: request.messageId,
        ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
        origin: "inbox",
      });
    };
    window.addEventListener(OPEN_MESSAGE_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_MESSAGE_EVENT, onOpen);
  }, [followLatest]);
  useEffect(() => {
    if (!target) return;
    // Functional: a newer target set in the same commit must survive this one's cancellation.
    const drop = () => setTarget(current => current === target ? null : current);
    if (target.threadId !== selectedThreadId || selectionError) {
      paging.current = null;
      drop();
      return;
    }
    const { messageId, threadId, toolCallId, origin } = target;
    if (!messageId || selectionLoading || runtimeThreadId !== threadId || detail?.thread.id !== threadId) return;
    const fail = () => {
      if (paging.current?.target === target) paging.current = null;
      drop();
      // The notice promises the latest: re-arm the follow even if nothing else
      // moves. A newer target keeps reading, since following re-arms only outside one.
      if (origin === "inbox") setFollowKey(key => key + 1);
      notice(origin === "inbox" ? MESSAGE_TARGET_MISSING : "Could not locate the fork point.");
    };
    if (!detail.messages.some(message => message.id === messageId)) {
      if (!hasOlderMessages) {
        // All history is loaded; a message only just written may still be on its way.
        paging.current = null;
        const timer = window.setTimeout(fail, 3000);
        return () => clearTimeout(timer);
      }
      const loaded = detail.messages.length;
      const previous = paging.current?.target === target ? paging.current : null;
      if (previous?.pending) return;
      const empty = previous !== null && previous.loaded === loaded ? previous.empty + 1 : 0;
      if (empty >= MAX_EMPTY_PAGES) return fail();
      const page = { target, loaded, pending: true, empty };
      paging.current = page;
      void loadOlderMessages().then(() => {
        if (paging.current !== page) return;
        page.pending = false;
        setPageTick(tick => tick + 1);
      }, () => { if (paging.current === page) fail(); });
      return;
    }
    paging.current = null;
    if (!inRuntime) {
      const timer = window.setTimeout(fail, 3000);
      return () => clearTimeout(timer);
    }
    // The runtime can hold the message a render before the transcript draws
    // it (a conversation just switched remounts the viewport): land as soon
    // as it is in the document, within the same grace as above.
    const land = (): boolean => {
      const scope = content.current?.closest(".thread-root") ?? content.current;
      const message = scope?.querySelector<HTMLElement>(`[data-fork-message="${CSS.escape(messageId)}"]`);
      if (!message) return false;
      // A question lands on the card that asked it; a message without that
      // card (not drawn yet, or a call this console renders differently) on
      // the message itself, which is still the right one.
      const anchor = (toolCallId === undefined ? null
        : message.querySelector<HTMLElement>(`[data-ask-tool-call="${CSS.escape(toolCallId)}"]`)) ?? message;
      // Only the jump destination needs to accept programmatic focus.
      anchor.tabIndex = -1;
      if (origin === "inbox") anchor.dataset.jumpTarget = "";
      anchor.addEventListener("blur", () => {
        anchor.removeAttribute("tabindex");
        delete anchor.dataset.jumpTarget;
      }, { once: true });
      anchor.focus({ preventScroll: true });
      // A destination taller than the view starts at its top rather than its middle.
      const viewport = anchor.closest<HTMLElement>(".thread-viewport");
      const tall = origin === "inbox" && viewport !== null && anchor.getBoundingClientRect().height > viewport.clientHeight * 0.7;
      anchor.scrollIntoView({ block: tall ? "start" : "center" });
      // Don't re-enable initialization on focus: it would undo the jump.
      setTarget(current => current === target ? { threadId } : current);
      return true;
    };
    let observer: MutationObserver | undefined;
    let timer: number | undefined;
    const frame = requestAnimationFrame(() => {
      if (land()) return;
      const scope = content.current?.closest(".thread-root") ?? content.current;
      if (!scope) return fail();
      observer = new MutationObserver(() => {
        if (!land()) return;
        observer?.disconnect();
        window.clearTimeout(timer);
      });
      observer.observe(scope, { childList: true, subtree: true });
      timer = window.setTimeout(() => {
        observer?.disconnect();
        fail();
      }, 3000);
    });
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.clearTimeout(timer);
    };
  }, [target, inRuntime, runtimeThreadId, selectedThreadId, detail, content, loadOlderMessages, hasOlderMessages, selectionError, selectionLoading, pageTick]);
  return {
    readingFork: target?.threadId === runtimeThreadId,
    followKey,
    resumeFollow,
    jump: (threadId: string, messageId: string) => {
      paging.current = null;
      setTarget({ threadId, messageId, origin: "fork" });
      selectThread(threadId);
    },
  };
}

interface Refusal { readonly turn: string; readonly loaded?: string }
const MAX_REFUSALS = 20;

export function BranchScope({ children, jump }: { children: ReactNode; jump: Timeline["jump"] }) {
  const { threads, detail, branchAction, selectedThread } = useConsoleStore();
  const id = selectedThread?.id;
  const branches = useMemo(() => id ? threads.filter(row => row.parentThreadId === id)
    .sort((a, b) => Number(!!a.archivedAt) - Number(!!b.archivedAt)
      || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) : [], [threads, id]);
  const disabled = useMemo(() => {
    const blocked = new Set<string>();
    let compacted = false;
    const messages = detail?.messages ?? [];
    const completed = new Set(messages.flatMap(row => row.role === "assistant" && row.status === "complete" ? [row.turnId] : []));
    for (let i = messages.length - 1; i >= 0; i--) {
      const row = messages[i];
      if (row.parts.some(part => part.type === "conversation-marker" && part.kind === "compaction" && part.status === "succeeded")) compacted = true;
      if (compacted || row.status !== "complete" || !completed.has(row.turnId)) blocked.add(row.id);
    }
    return blocked;
  }, [detail?.messages]);
  const [creating, setCreating] = useState(false);
  // Per thread: the thread's newest turn (from its summary) and the newest
  // loaded one when the server refused a branch for lack of a completed turn.
  // A completed reply, a completed or newer run, or any newer loaded turn
  // makes it stale. A missing turn id never matches. At most a few are kept.
  const [refusals, setRefusals] = useState<ReadonlyMap<string, Refusal>>(() => new Map());
  const selected = useRef(id);
  selected.current = id;
  const loaded = !!id && detail?.thread.id === id;
  const messages = loaded ? detail.messages : [];
  const completed = messages.some(row => row.role === "assistant" && row.status === "complete");
  const newest = [...messages].reverse().find(row => row.role === "user" || row.role === "assistant")?.turnId;
  const run = selectedThread?.runState;
  const refusal = id ? refusals.get(id) : undefined;
  const refused = !!refusal && run?.id !== undefined && refusal.turn === run.id && run.status !== "complete"
    && (newest === undefined || refusal.loaded === undefined || newest === refusal.loaded);
  const history = !loaded ? "unknown" : completed ? "complete"
    : !detail.messagesNextCursor || refused ? "none" : "unknown";
  useEffect(() => {
    if (!id || !completed || !refusals.has(id)) return;
    setRefusals(current => { const next = new Map(current); next.delete(id); return next; });
  }, [id, completed, refusals]);
  const create = canBranch(selectedThread) ? (anchorMessageId?: string, title?: string) => {
    if (creating) return;
    const noHistory = !anchorMessageId && history === "none";
    if (noHistory && !window.confirm("No turn has completed yet. Start an empty branch without carrying any context?")) return;
    setCreating(true);
    const named = title ? { title } : {};
    void branchAction(selectedThread.id, noHistory ? { kind: "create", mode: "empty", ...named } : { kind: "create", anchorMessageId, ...named })
      .catch(error => {
        if (!(error instanceof ApiError) || error.code !== "nothing_to_branch") return;
        const turn = selectedThread.runState.id;
        if (turn !== undefined) setRefusals(current => {
          const kept = [...current].filter(([key]) => key !== selectedThread.id).slice(1 - MAX_REFUSALS);
          return new Map(kept).set(selectedThread.id, { turn, loaded: newest });
        });
        if (selected.current !== selectedThread.id) return;
        window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: { message: "Nothing to branch until a reply completes." } }));
      }).finally(() => setCreating(false));
  } : undefined;
  return <Scope.Provider value={{ threadId: id, branches, disabled, create, creating, history, jump }}>{children}</Scope.Provider>;
}

export function BranchFromHere() {
  const scope = useBranches();
  const id = useAuiState(state => state.message.id);
  const threadId = useAuiState(state => state.message.metadata.custom?.threadId);
  if (!scope?.create || threadId !== scope.threadId) return null;
  const disabled = scope.disabled.has(id);
  return <button type="button" className="message-action" disabled={disabled || scope.creating}
    title={disabled ? "Choose a completed turn after the latest compaction" : "Branch from here"}
    onClick={() => scope.create?.(id)}><Icon name="branch" size={14} />Branch from here</button>;
}

function Cards({ rows, close }: { rows: readonly ThreadSummary[]; close?: () => void }) {
  const { unreadThreadIds, selectThread } = useConsoleStore();
  return <>{rows.map(row => <BranchCard key={row.id} thread={row}
    unread={unreadThreadIds.has(row.id)} onOpen={id => { close?.(); selectThread(id); }} />)}</>;
}

export function ForkBranches() {
  const scope = useBranches();
  const id = useAuiState(state => state.message.id);
  if (!scope?.branches.length) return null;
  return <BranchGroup rows={scope.branches.filter(thread => thread.branch?.anchorMessageId === id)} />;
}

export function InitialBranches() {
  const scope = useBranches();
  if (!scope?.branches.length) return null;
  return <BranchGroup initial rows={scope.branches.filter(thread => !thread.branch?.anchorMessageId)} />;
}

function BranchGroup({ rows, initial }: { rows: readonly ThreadSummary[]; initial?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (!rows.length) return null;
  const hidden = rows.slice(3);
  const archived = hidden.filter(row => row.archivedAt).length;
  const more = `+${hidden.length} more${archived ? ` (${archived} archived)` : ""}`;
  return <section className={initial ? "initial-branches branch-list" : "fork-branches"}
    aria-label={initial ? "Branches before the first completed turn" : "Branches from this message"}>
    <Cards rows={expanded ? rows : rows.slice(0, 3)} />
    {hidden.length > 0 && <button className="branch-more" type="button" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : more}</button>}
  </section>;
}

export function BranchList() {
  const scope = useBranches();
  const [open, setOpen] = useState(false);
  if (!scope?.branches.length) return null;
  const active = scope.branches.filter(row => !row.archivedAt);
  const archived = scope.branches.filter(row => row.archivedAt);
  const close = () => setOpen(false);
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger className="branch-count" aria-label={`Show branches (${active.length})`} title="Show branches">
      <Icon name="branch" size={16} />{active.length}
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="compaction-preview-backdrop" />
      <Dialog.Popup className="compaction-preview-dialog">
        <header className="compaction-preview-header">
          <Dialog.Title>Branches <span className="branch-dialog-count">{active.length}</span></Dialog.Title>
          <Dialog.Close className="compaction-preview-close" aria-label="Close branches"><Icon name="close" size={18} /></Dialog.Close>
        </header>
        <div className="compaction-preview-body branch-list">
          <Cards rows={active} close={close} />
          {archived.length > 0 && <section className="branch-list branch-archived" aria-label="Archived">
            <h3>Archived</h3>
            <Cards rows={archived} close={close} />
          </section>}
        </div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

// Confirm against all branches (including unloaded pages), not just the
// currently visible children. Don't authorize a cascade if this read fails.
export async function confirmCascade(thread: ThreadSummary, deleting: boolean, known: readonly ThreadSummary[]) {
  const prompt = deleting ? "Permanently delete this conversation and its attachments? This cannot be undone."
    : "Archive this conversation? Empty conversations will be permanently removed. Conversations with messages remain available in Archived.";
  if (!thread.branches?.total && !known.length) return window.confirm(prompt);
  try {
    const { threads } = await api.branches(thread.id);
    const active = threads.filter(row => !row.archivedAt);
    const extra = deleting ? `This also deletes ${threads.length} ${threads.length === 1 ? "branch" : "branches"}.`
      : active.length ? `These branches will also be archived:\n${active.map(row => `• ${row.title}`).join("\n")}` : "";
    return window.confirm(`${thread.title}\n\n${prompt}${extra ? `\n\n${extra}` : ""}`);
  } catch {
    window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: { message: "Could not check the branches. Try again." } }));
    return false;
  }
}

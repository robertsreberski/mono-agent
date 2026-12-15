import { useAuiEvent, useAuiState } from "@assistant-ui/react";
import { Dialog } from "@base-ui/react/dialog";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { api, ApiError } from "../api";
import { canBranch } from "../branches";
import { useConsoleStore } from "../console-store";
import { BranchCard } from "./BranchCard";
import { Icon } from "./Icon";
import type { ThreadSummary } from "../types";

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

// A deep link can name an anchor outside the first page. Walk only the
// selected parent's cursor, one page at a time; a new selection cancels it.
export function useForkJump(content: RefObject<HTMLDivElement | null>, runtimeThreadId: string | null) {
  const { selectThread, selectedThreadId, detail, loadOlderMessages, selectionError, selectionLoading } = useConsoleStore();
  const [target, setTarget] = useState<{ threadId: string; messageId?: string } | null>(null);
  // The adapter publishes a prepended page after the store commit. A frame
  // alone is not evidence that the old index-bound rows have been replaced.
  const inRuntime = useAuiState(state => !!target?.messageId && state.thread.messages.some(message => message.id === target.messageId));
  const loading = useRef<string | null>(null);
  // Ignore initialization and geometry changes while locating the anchor.
  // Once there, follow only a local send or a return to the tail. The runtime
  // also emits thread.runStart for remote turns mirrored through SSE.
  const resumeFollow = useCallback(() => {
    setTarget(current => current?.messageId ? current : null);
  }, []);
  useAuiEvent("composer.send", resumeFollow);
  useEffect(() => {
    if (!target) return;
    if (target.threadId !== selectedThreadId || selectionError) {
      loading.current = null;
      setTarget(null);
      return;
    }
    const { messageId, threadId } = target;
    if (!messageId || selectionLoading || runtimeThreadId !== threadId || detail?.thread.id !== threadId) return;
    const fail = () => {
      setTarget(null);
      window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: { message: "Could not locate the fork point." } }));
    };
    if (!detail.messages.some(message => message.id === messageId) && detail.messagesNextCursor) {
      const cursor = detail.messagesNextCursor;
      if (loading.current === cursor) return;
      loading.current = cursor;
      void loadOlderMessages().catch(() => { if (loading.current === cursor) fail(); });
      return;
    }
    if (!inRuntime) {
      const timer = window.setTimeout(fail, 3000);
      return () => clearTimeout(timer);
    }
    const frame = requestAnimationFrame(() => {
      const anchor = content.current?.querySelector<HTMLElement>(`[data-fork-message="${CSS.escape(messageId)}"]`);
      if (!anchor) return fail();
      // Only the jump destination needs to accept programmatic focus.
      anchor.tabIndex = -1;
      anchor.addEventListener("blur", () => anchor.removeAttribute("tabindex"), { once: true });
      anchor.focus({ preventScroll: true });
      anchor.scrollIntoView({ block: "center" });
      // Don't re-enable initialization on focus: it would undo the jump.
      setTarget({ threadId });
    });
    return () => cancelAnimationFrame(frame);
  }, [target, inRuntime, runtimeThreadId, selectedThreadId, detail, content, loadOlderMessages, selectionError, selectionLoading]);
  return {
    readingFork: target?.threadId === runtimeThreadId,
    resumeFollow,
    jump: (threadId: string, messageId: string) => {
      loading.current = null;
      setTarget({ threadId, messageId });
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

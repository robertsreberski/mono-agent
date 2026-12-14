import { useAuiState } from "@assistant-ui/react";
import { Dialog } from "@base-ui/react/dialog";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { api } from "../api";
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
  readonly create?: (anchorMessageId?: string) => void;
  readonly jump: (threadId: string, messageId: string) => void;
}
const Scope = createContext<Timeline | null>(null);
export const useBranches = () => useContext(Scope);

// A deep link can name an anchor outside the first page. Walk only the
// selected parent's cursor, one page at a time; a new selection cancels it.
function useForkJump(content: RefObject<HTMLDivElement | null>, runtimeThreadId: string | null, stopFollow: () => void) {
  const { selectThread, selectedThreadId, detail, loadOlderMessages, selectionError, selectionLoading } = useConsoleStore();
  const [target, setTarget] = useState<{ threadId: string; messageId: string } | null>(null);
  // The adapter publishes a prepended page after the store commit. A frame
  // alone is not evidence that the old index-bound rows have been replaced.
  const inRuntime = useAuiState(state => !!target && state.thread.messages.some(message => message.id === target.messageId));
  const loading = useRef<string | null>(null);
  useEffect(() => {
    if (!target) return;
    if (target.threadId !== selectedThreadId || selectionError) { setTarget(null); return; }
    if (selectionLoading || runtimeThreadId !== target.threadId || detail?.thread.id !== target.threadId) return;
    const fail = () => {
      setTarget(null);
      window.dispatchEvent(new CustomEvent("mono-agent:notice", { detail: { message: "Could not locate the fork point." } }));
    };
    if (!detail.messages.some(message => message.id === target.messageId) && detail.messagesNextCursor) {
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
    // Give the viewport's initial bottom scroll and its ResizeObserver a
    // layout pass before placing focus. Then this is a normal upward scroll.
    const reveal = () => {
      const anchor = content.current?.querySelector<HTMLElement>(`[data-fork-message="${CSS.escape(target.messageId)}"]`);
      if (!anchor) return fail();
      stopFollow();
      anchor.focus({ preventScroll: true });
      anchor.scrollIntoView({ block: "center" });
      setTarget(null);
    };
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(reveal); });
    return () => cancelAnimationFrame(frame);
  }, [target, inRuntime, runtimeThreadId, selectedThreadId, detail, content, loadOlderMessages, selectionError, selectionLoading, stopFollow]);
  return (threadId: string, messageId: string) => {
    loading.current = null;
    setTarget({ threadId, messageId });
    selectThread(threadId);
  };
}

export function BranchScope({ children, content, runtimeThreadId, stopFollow }: {
  children: ReactNode; content: RefObject<HTMLDivElement | null>; runtimeThreadId: string | null; stopFollow: () => void;
}) {
  const { threads, detail, branchAction, selectedThread } = useConsoleStore();
  const id = selectedThread?.id;
  const branches = useMemo(() => id ? threads.filter(row => row.parentThreadId === id)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) : [], [threads, id]);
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
  const jump = useForkJump(content, runtimeThreadId, stopFollow);
  const create = canBranch(selectedThread) ? (anchorMessageId?: string) => {
    if (creating) return;
    setCreating(true);
    void branchAction(selectedThread.id, { kind: "create", anchorMessageId }).catch(() => undefined).finally(() => setCreating(false));
  } : undefined;
  return <Scope.Provider value={{ threadId: id, branches, disabled, create, creating, jump }}>{children}</Scope.Provider>;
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
  const { selectedAgent, unreadThreadIds, selectThread } = useConsoleStore();
  return <>{rows.map(row => <BranchCard key={row.id} thread={row} agent={selectedAgent}
    unread={unreadThreadIds.has(row.id)} onOpen={id => { close?.(); selectThread(id); }} />)}</>;
}

export function ForkBranches() {
  const scope = useBranches();
  const id = useAuiState(state => state.message.id);
  const [expanded, setExpanded] = useState(false);
  const rows = scope?.branches.filter(thread => thread.branch?.anchorMessageId === id);
  if (!rows?.length) return null;
  return <section className="fork-branches" aria-label="Branches from this message">
    <Cards rows={expanded ? rows : rows.slice(0, 3)} />
    {rows.length > 3 && <button className="branch-more" type="button" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : `+${rows.length - 3} more`}</button>}
  </section>;
}

export function BranchList() {
  const scope = useBranches();
  const [open, setOpen] = useState(false);
  if (!scope?.branches.length) return null;
  const rows = scope.branches;
  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <Dialog.Trigger className="branch-count" aria-label={`Show branches (${rows.length})`} title="Show branches">
      <Icon name="branch" size={16} />{rows.length}
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="compaction-preview-backdrop" />
      <Dialog.Popup className="compaction-preview-dialog">
        <header className="compaction-preview-header">
          <Dialog.Title>Branches ({rows.length})</Dialog.Title>
          <Dialog.Close className="compaction-preview-close" aria-label="Close branches"><Icon name="close" size={18} /></Dialog.Close>
        </header>
        <div className="compaction-preview-body branch-list"><Cards rows={rows} close={() => setOpen(false)} /></div>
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

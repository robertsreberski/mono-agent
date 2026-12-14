import { branchStatus, type Branch } from "../branches";
import type { AgentSummary, ThreadSummary } from "../types";
import { AgentMark } from "./dashboard/AgentMark";
import { Icon } from "./Icon";
import { RouteBadge } from "./RouteBadge";
import { resolveThreadRoute } from "./route-label";
import { relativeTime, shortDateTime } from "./time";

export function BranchProgress({ progress }: Pick<Branch, "progress">) {
  const stage = progress?.stage;
  const hint = stage === "summarize" ? "Writing summary" : stage === "validate" ? "Checking summary"
    : stage === "save" ? "Saving context" : undefined;
  return <span className="branch-progress">
    {hint && <span>{hint}</span>}
    <span className="branch-track" aria-hidden="true" />
  </span>;
}

export function BranchCard({ thread, agent, unread, onOpen }: {
  readonly thread: ThreadSummary;
  readonly agent: AgentSummary | null;
  readonly unread: boolean;
  readonly onOpen: (id: string) => void;
}) {
  const { tone, label } = branchStatus(thread);
  const origin = thread.branch?.origin === "agent" ? "Agent" : "You";
  const preview = thread.lastMessagePreview?.replace(/\s+/gu, " ").trim();
  const count = `${thread.messageCount} message${thread.messageCount === 1 ? "" : "s"}`;
  const route = resolveThreadRoute(thread, agent, undefined);
  const activity = relativeTime(thread.updatedAt);
  return <a className={`branch-card${thread.archivedAt ? " is-archived" : ""}`} href={`?thread=${encodeURIComponent(thread.id)}`}
    aria-label={`Open branch ${thread.title}, by ${origin}, ${label}, ${count}, ${activity}${unread ? ", unread" : ""}`}
    onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      onOpen(thread.id);
    }}>
    <span className="branch-card-head">
      <Icon name="branch" size={17} />
      <strong>{thread.title}</strong>
      {unread && <i className="thread-unread" />}
      <span className={`branch-status is-${tone}`}>
        {tone === "running" && <i className="thread-running" />}{label}
      </span>
      <Icon name="chevron" size={14} />
    </span>
    {tone === "preparing" && <BranchProgress progress={thread.branch?.progress} />}
    {preview && <span className="branch-preview">{preview}</span>}
    <span className="branch-meta">
      <span className="branch-by">{origin === "Agent" && (agent
        ? <AgentMark className="branch-agent" label={agent.label} url={agent.logoUrl} />
        : <Icon name="agent" size={14} />)}{origin}</span>
      <span>{count}</span><span>·</span>
      <time dateTime={thread.updatedAt} title={shortDateTime(thread.updatedAt)}>{activity}</time>
      <RouteBadge {...route} compact />
    </span>
  </a>;
}

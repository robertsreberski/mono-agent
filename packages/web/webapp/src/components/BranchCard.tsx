import { BRANCH_IDLE, branchStatus, type Branch } from "../branches";
import type { ThreadSummary } from "../types";
import { relativeTime, shortDateTime } from "./time";

/** The stage, when the server names one, and a hairline of motion. */
export function BranchProgress({ progress }: Pick<Branch, "progress">) {
  const stage = progress?.stage;
  const hint = stage === "summarize" ? "Writing summary" : stage === "validate" ? "Checking summary"
    : stage === "save" ? "Saving context" : "Preparing context";
  return <span className="branch-progress">
    <span>{hint}</span>
    <span className="branch-track" aria-hidden="true" />
  </span>;
}

/**
 * One branch as a single link: title, then only what is worth a glance. An
 * idle branch shows no status and your own branches no author; the accessible
 * name keeps both.
 *
 * The title is the agent's wording. The name says everything the console
 * knows first and ends with the title, so nothing in a title can pass for the
 * author, the status or the unread mark.
 */
export function BranchCard({ thread, unread, onOpen }: {
  readonly thread: ThreadSummary;
  readonly unread: boolean;
  readonly onOpen: (id: string) => void;
}) {
  const { tone, label } = branchStatus(thread);
  const agent = thread.branch?.origin === "agent";
  const preview = thread.lastMessagePreview?.replace(/\s+/gu, " ").trim();
  const count = `${thread.messageCount} message${thread.messageCount === 1 ? "" : "s"}`;
  const activity = relativeTime(thread.updatedAt);
  return <a className={`branch-card${thread.archivedAt ? " is-archived" : ""}`} href={`?thread=${encodeURIComponent(thread.id)}`}
    aria-label={`Open branch, by ${agent ? "the agent" : "you"}, ${label}, ${count}, ${activity}${unread ? ", unread" : ""}: ${thread.title}`}
    onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      onOpen(thread.id);
    }}>
    <span className="branch-card-head">
      <strong>{thread.title}</strong>
      {unread && <i className="thread-unread" />}
      {tone !== "preparing" && label !== BRANCH_IDLE && <span className={`branch-status is-${tone}`}>{label}</span>}
    </span>
    {tone === "preparing" && <BranchProgress progress={thread.branch?.progress} />}
    {preview && <span className="branch-preview">{preview}</span>}
    <span className="branch-meta">
      {agent && "by the agent · "}<time dateTime={thread.updatedAt} title={shortDateTime(thread.updatedAt)}>{activity}</time> · {count}
    </span>
  </a>;
}

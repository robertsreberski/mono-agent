import { BRANCH_IDLE, branchStatus, branchesNeedingAttention } from "../../branches";
import type { Disclosure } from "./branch-tree";
import {
  ThreadListItemPrimitive,
  useAuiState,
} from "@assistant-ui/react";
import { INPUT_REQUIRED, threadAwaitingInput, threadPresentation, threadRowExcerpt } from "../../thread-presentation";
import type { AgentSummary, CatalogModel, ProjectColor, ThreadSummary } from "../../types";
import { Icon } from "../Icon";
import { TagChip } from "../tag/TagChip";
import type { TagSummary } from "../../types";
import { ProjectTag } from "../project/ProjectTag";
import { resolveThreadRoute } from "../route-label";
import { RouteBadge } from "../RouteBadge";
import { relativeTime } from "../time";
import { wakeStatusText } from "../wake/wake-schedule-model";
import {
  dashboardKindIcon,
  dashboardKindLabel,
  dashboardThreadKind,
} from "./dashboard-model";

function branchSummary(group: Disclosure) {
  const { expanded, rows, toggle, unread } = group;
  const running = rows.filter(row => row.runState.status === "running").length;
  const attention = branchesNeedingAttention(rows);
  const count = `${rows.length} ${rows.length === 1 ? "branch" : "branches"}`;
  // Counted like its neighbour, so the line reads "1 working · 2 need attention".
  const needs = attention > 0 ? `${attention} ${attention === 1 ? "needs" : "need"} attention` : undefined;
  const facts = [count, running > 0 && `${running} working`, needs, unread && "unread"].filter(Boolean).join(", ");
  return { expanded, toggle, count, running, needs, unread, facts };
}

/**
 * The family's own line under its parent row: the count is the toggle. It sits
 * below the row instead of beside it, so a parent keeps the icon column and
 * title edge of every other conversation. Open, the branches speak for
 * themselves and the line keeps only the count.
 *
 * The title is the agent's wording. In the name it comes last, after
 * everything the console counted, as it does on the first message.
 */
function BranchDisclosure({ title, summary }: { title: string; summary: ReturnType<typeof branchSummary> }) {
  const { expanded, toggle, count, running, needs, unread, facts } = summary;
  return <button type="button" className="branch-toggle" aria-expanded={expanded}
    aria-label={`${facts} in ${title}`} onClick={toggle}>
    <span className="branch-summary">
      {count}
      {!expanded && running > 0 && ` · ${running} working`}
      {!expanded && needs && <> · <span className="is-attention">{needs}</span></>}
    </span>
    {!expanded && unread && <i className="thread-unread" title="Unread" />}
    <Icon name={expanded ? "chevron-down" : "chevron"} size={12} />
  </button>;
}

/**
 * One conversation row, shared by Recent and the Project page.
 *
 * Extracted from `RecentSection` unchanged: the glyph says what the row IS,
 * the preview carries the running dot, and the selected row is marked only
 * where the conversation is on screen (see `highlightSelected`).
 */
export function ThreadListItem({
  group,
  nested,
  parentTitle: knownParentTitle,
  tags = [],
  thread,
  agent,
  catalogModels,
  project,
  unread,
  onNavigate,
  highlightSelected,
}: {
  readonly group?: Disclosure;
  readonly nested?: boolean;
  readonly parentTitle?: string;
  readonly tags?: readonly TagSummary[];
  readonly thread: ThreadSummary;
  /** The thread's OWN agent match; null when discovery no longer lists it. */
  readonly agent: AgentSummary | null;
  readonly catalogModels: Readonly<Record<string, readonly CatalogModel[]>> | undefined;
  /**
   * The project this row belongs to, where saying so means something: the
   * agent's list and its archive shelf. The project page passes none -- every
   * row on it is the same project.
   */
  readonly project?: { readonly name: string; readonly color: ProjectColor };
  /** This device has not seen the conversation as it now stands. */
  readonly unread: boolean;
  /** Closing the drawer belongs to the row that navigated, not to a click that
      happened to bubble through the list container. */
  readonly onNavigate?: () => void;
  /** The selected conversation is on screen, so saying which row it is means
      something. See {@link RecentSection}. */
  readonly highlightSelected: boolean;
}) {
  const selected = useAuiState(
    (state) => state.threads.mainThreadId === state.threadListItem.id,
  );
  const isActive = selected && highlightSelected;
  const parentTitle = !nested && thread.parentThreadId ? knownParentTitle ?? "parent conversation" : undefined;
  const summary = group && branchSummary(group);
  const presentation = threadPresentation(thread);
  const awaitingInput = threadAwaitingInput(thread);
  // A settled success leaves the status slot empty; the row spends it on the
  // newest reply instead. Anything the status line still says keeps its place,
  // so the excerpt below is either the status text or the excerpt, never both.
  const branch = thread.branch && !thread.archivedAt ? branchStatus(thread) : undefined;
  const previewText = branch && branch.label !== BRANCH_IDLE ? branch.label : presentation.text === ""
    ? threadRowExcerpt(thread) ?? ""
    : presentation.text;
  const kind = dashboardThreadKind(thread);
  // Current settings for THIS conversation: its overrides, else its own
  // agent's config defaults. A span, so the row keeps its one navigation
  // target; the store re-render moves the badge with thread or agent updates,
  // without opening the conversation.
  const route = resolveThreadRoute(thread, agent, catalogModels);
  // The glyph says what the row IS; when a failure has taken the glyph, the
  // accessible name still says where the conversation came from.
  const kindName = thread.trigger && kind === "alert"
    ? `${dashboardKindLabel(kind)}, ${thread.trigger.kind} conversation`
    : dashboardKindLabel(kind);
  return (
    <ThreadListItemPrimitive.Root
      className={`thread-item is-conversation${nested ? " is-branch" : ""}${summary ? " has-branches" : ""}${isActive ? " is-active" : ""}${awaitingInput ? " is-awaiting-input" : ""}`}
    >
      <ThreadListItemPrimitive.Trigger
        className="thread-trigger"
        aria-label={`Open ${thread.title}${parentTitle ? `, in ${parentTitle}` : ""}${project ? `, in project ${project.name}` : ""}${awaitingInput ? `, ${INPUT_REQUIRED}` : ""}`}
        onClick={onNavigate}
      >
        {/* Nested, the indent and its rail already say "branch". */}
        {!nested && <span className={`thread-kind is-${kind}`} role="img" aria-label={kindName} title={kindName}>
          <Icon name={thread.parentThreadId ? "branch" : dashboardKindIcon(kind)} size={16} />
        </span>}
        <span className="thread-copy">
          <span className="thread-title-line">
            <span className="thread-title">
              <ThreadListItemPrimitive.Title fallback="Untitled conversation" />
            </span>
            {unread && <i className="thread-unread" role="img" aria-label="Unread" />}
            {thread.wakeSchedule?.state === "active" && <span className="wake-indicator" role="img"
              aria-label="Active scheduled wake-up" title={`Scheduled wake-up: ${wakeStatusText(thread.wakeSchedule)}`}><Icon name="clock" size={14} /></span>}
            <time dateTime={thread.updatedAt}>{relativeTime(thread.updatedAt)}</time>
          </span>
          {parentTitle && <span className="branch-breadcrumb">in {parentTitle}</span>}
          <span className="thread-preview" data-branch-tone={branch?.tone}>
            {presentation.active && !awaitingInput && <i className="thread-running" role="img" aria-label={presentation.text} />}
            {project !== undefined && <ProjectTag name={project.name} color={project.color} />}
            <span className="thread-preview-text" title={previewText}>
              {awaitingInput && <Icon className="input-required-icon" name="alert" size={12} />}
              {previewText}
            </span>
            {tags.length > 0 && <span className="thread-tags" aria-label="Conversation tags">
              {/* The separator needs something to separate from: with no
                  project and no excerpt it would dangle at the line's start,
                  the way the chat header hides its own leading separator. */}
              {(previewText !== "" || project !== undefined) && (
                <span className="tag-separator" aria-hidden="true">·</span>
              )}
              {tags.slice(0, 3).map((tag) => <TagChip key={tag.id} tag={tag} />)}
              {tags.length > 3 && <span className="tag-overflow" aria-label={`${String(tags.length - 3)} more tags`}>+{tags.length - 3}</span>}
            </span>}
            {/* A branch runs on its parent's route unless changed inside it;
                the nested row leaves that to the parent's line. */}
            {!nested && <RouteBadge
              modelShort={route.modelShort}
              effortShort={route.effortShort}
              effortSignal={route.effortSignal}
              label={route.label}
              title={route.title}
            />}
          </span>
        </span>
      </ThreadListItemPrimitive.Trigger>
      {summary && <BranchDisclosure title={thread.title} summary={summary} />}
    </ThreadListItemPrimitive.Root>
  );
}

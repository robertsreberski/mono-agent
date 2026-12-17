import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useConsoleStore } from "../../console-store";
import { inboxBadgeText, useInbox } from "../../inbox";
import { NotificationsContext, type NotificationsValue } from "../../notifications-context";
import { requestMessageTarget } from "../../message-target";
import type { InboxItem } from "../../types";
import { Icon, type IconName } from "../Icon";
import { relativeTime, shortDateTime } from "../time";

/**
 * Whether push notifications are on for this device right now: opted in,
 * permission granted and no reconnect needed -- the state the Inbox footer
 * reports as "on". A saved opt-in the browser blocks, an unsupported browser,
 * a subscription that needs reconnecting and a tree without the notifications
 * owner all read as not on.
 */
export const pushOnForThisDevice = (notifications: NotificationsValue | null): boolean =>
  notifications !== null
  && notifications.enabled
  && notifications.permission === "granted"
  && notifications.preference === "enabled";

const PUSH_ON_DESCRIPTION = "Push notifications are on for this device";

/**
 * The header bell. It always opens the Inbox: turning push on or off is an
 * explicit control inside it and in Settings, never a side effect of opening.
 * While push is on for this device the bell wears the accent, and says so in
 * words as a description, not as a pressed state.
 */
export function InboxButton({ open, onOpen }: { readonly open: boolean; readonly onOpen: () => void }) {
  const { unreadCount, unreadMayBeMore } = useInbox();
  const pushOn = pushOnForThisDevice(useContext(NotificationsContext));
  const descriptionId = useId();
  const label = unreadCount === 0 ? "Inbox" : `Inbox, ${inboxBadgeText(unreadCount, unreadMayBeMore)} unread`;
  return (
    <button
      type="button"
      className={`icon-button inbox-button${unreadCount > 0 ? " has-unread" : ""}${pushOn ? " is-push-on" : ""}`}
      aria-label={label}
      aria-describedby={pushOn ? descriptionId : undefined}
      title={pushOn ? `${label}\n${PUSH_ON_DESCRIPTION}` : label}
      aria-expanded={open}
      onClick={onOpen}
    >
      <Icon name="bell" size={17} />
      {unreadCount > 0 && <span className="inbox-badge" aria-hidden="true">{inboxBadgeText(unreadCount, unreadMayBeMore)}</span>}
      {pushOn && <span id={descriptionId} hidden>{PUSH_ON_DESCRIPTION}</span>}
    </button>
  );
}

type Filter = "all" | "unread";

interface KindPresentation {
  readonly icon: IconName;
  readonly label: string;
  readonly tone: "reply" | "question" | "attention" | "failure";
}

/**
 * What a row is, said once in words and once in the glyph's tone. A question
 * claims a pending action only while the service says it is still waiting.
 */
export const inboxKindPresentation = (item: InboxItem): KindPresentation => {
  switch (item.kind) {
    case "question":
      return item.awaitingAnswer === true
        ? { icon: "bulb", label: "Needs your answer", tone: "attention" }
        : { icon: "bulb", label: "Question", tone: "question" };
    case "failure":
      return { icon: "alert", label: "Failed", tone: "failure" };
    case "interruption":
      return { icon: "pause", label: "Interrupted", tone: "failure" };
    case "reply":
    default:
      return item.automation === "cron"
        ? { icon: "clock", label: "Scheduled result", tone: "reply" }
        : item.automation === "webhook"
          ? { icon: "activity", label: "Webhook result", tone: "reply" }
          // A reply that asks something says so in its preview ("Asks: …").
          : { icon: "check", label: "Reply", tone: "reply" };
  }
};

function InboxPushControl() {
  const notifications = useContext(NotificationsContext);
  if (notifications === null) return null;
  const { enabled, permission, preference, busy, reconnect, setEnabled } = notifications;
  const degraded = enabled && permission === "granted" && preference === "degraded";
  const state = permission === "unsupported" ? "Push isn’t available in this browser"
    : permission === "denied" ? "Push is blocked for this site"
      : degraded ? "Push needs reconnecting"
        : enabled ? "Push is on for this device" : "Push is off for this device";
  const action = permission === "unsupported" || (permission === "denied" && !enabled) ? undefined
    : degraded ? { label: "Reconnect", run: () => void reconnect() }
      : enabled ? { label: "Turn off", run: () => void setEnabled(false) }
        : { label: "Turn on", run: () => void setEnabled(true) };
  return (
    <div className="inbox-push" data-state={degraded ? "degraded" : enabled ? "on" : "off"}>
      <Icon name={permission === "denied" ? "bell-off" : "bell"} size={13} />
      <span className="inbox-push-state">{state}</span>
      {action !== undefined && (
        <button type="button" className="inbox-push-action" disabled={busy} aria-busy={busy || undefined} onClick={action.run}>
          {action.label}
        </button>
      )}
      <button
        type="button"
        className="inbox-push-action is-quiet"
        onClick={() => window.dispatchEvent(new CustomEvent("mono-agent:agent-settings", { detail: { section: "browser-notifications" } }))}
      >
        Settings
      </button>
    </div>
  );
}

function InboxRow({
  item,
  unread,
  agentLabel,
  title,
  active,
  onOpen,
}: {
  readonly item: InboxItem;
  readonly unread: boolean;
  readonly agentLabel: string;
  readonly title: string;
  readonly active: boolean;
  readonly onOpen: (item: InboxItem) => void;
}) {
  const kind = inboxKindPresentation(item);
  const when = relativeTime(item.createdAt);
  const label = [
    unread ? "Unread" : undefined,
    kind.label,
    `${agentLabel}: ${title}`,
    item.archived === true ? "archived" : undefined,
    shortDateTime(item.createdAt),
  ].filter((part) => part !== undefined).join(", ");
  return (
    <li className={`inbox-item${unread ? " is-unread" : ""}${active ? " is-active" : ""}`} data-kind={item.kind} data-tone={kind.tone}>
      <button type="button" className="inbox-row" aria-label={label} aria-current={active || undefined} aria-describedby={`inbox-preview-${item.id}`} onClick={() => onOpen(item)}>
        <span className="inbox-glyph" aria-hidden="true"><Icon name={kind.icon} size={14} /></span>
        <span className="inbox-copy">
          <span className="inbox-line">
            <span className="inbox-agent">{agentLabel}</span>
            <span className="inbox-title">{title}</span>
            <time className="inbox-time" dateTime={item.createdAt} title={shortDateTime(item.createdAt)}>{when}</time>
          </span>
          <span className="inbox-status">
            <span className="inbox-kind">{kind.label}</span>
            {item.archived === true && <span className="inbox-flag">Archived</span>}
          </span>
          <span className="inbox-preview" id={`inbox-preview-${item.id}`}>{item.preview}</span>
        </span>
        <span className="inbox-unread" aria-hidden="true" />
      </button>
    </li>
  );
}

/**
 * The Inbox, in the Dashboard's own slot: the desktop left column beside the
 * open conversation, and the phone's entrance screen with a conversation
 * pushed over it. Opening it reads nothing; a row is read when it is opened,
 * when its conversation is on screen, or by "Mark all read".
 *
 * It opens on **Unread**, caught up or not; **All** is the full history. A
 * choice made while it is open stays through refreshes, arrivals and a phone's
 * round trip to a conversation.
 *
 * One row is current at a time: the one last opened, while its conversation
 * is still the one on screen. Rows of the same conversation are separate
 * notifications, so they are never current together.
 */
export function InboxPage({ onClose, onNavigate, highlightSelected = true }: {
  readonly onClose: () => void;
  readonly onNavigate?: () => void;
  readonly highlightSelected?: boolean;
}) {
  const inbox = useInbox();
  const { agents, selectedAgentId, selectAgent, selectThread, setShowArchived, selectedThreadId } = useConsoleStore();
  const [filter, setFilter] = useState<Filter>("unread");
  const [opened, setOpened] = useState<{ readonly id: string; readonly threadId: string } | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const agentLabels = useMemo(() => new Map(agents.map((agent) => [agent.sourceId, agent.label])), [agents]);
  const shown = useMemo(
    () => filter === "unread" ? inbox.items.filter((item) => inbox.isUnread(item)) : inbox.items,
    [filter, inbox],
  );

  // Navigating anywhere else retires the current row; coming back by another
  // route does not revive it.
  useEffect(() => {
    if (opened !== null && opened.threadId !== selectedThreadId) setOpened(null);
  }, [opened, selectedThreadId]);

  const openItem = useCallback((item: InboxItem) => {
    inbox.markRead(item);
    if (item.sourceId !== selectedAgentId) selectAgent(item.sourceId);
    setShowArchived(item.archived === true);
    selectThread(item.threadId);
    setOpened({ id: item.id, threadId: item.threadId });
    // The message this notification is about, not the conversation's latest.
    requestMessageTarget({
      threadId: item.threadId,
      ...(item.messageId === undefined ? {} : { messageId: item.messageId }),
      ...(item.messageId === undefined || item.toolCallId === undefined ? {} : { toolCallId: item.toolCallId }),
    });
    onNavigate?.();
  }, [inbox, onNavigate, selectAgent, selectThread, selectedAgentId, setShowArchived]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLButtonElement>(".inbox-row") ?? [])];
    if (rows.length === 0) return;
    const index = rows.findIndex((row) => row === document.activeElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : event.key === "ArrowDown" ? Math.min(rows.length - 1, index + 1) : Math.max(0, index < 0 ? 0 : index - 1);
    event.preventDefault();
    rows[next]?.focus();
  };

  const loading = inbox.status === "idle" || inbox.status === "loading";
  // The drawn rows are a window; the index counted every page.
  const drawnUnread = useMemo(() => inbox.items.filter((item) => inbox.isUnread(item)).length, [inbox]);
  const unreadBeyond = Math.max(0, inbox.unreadCount - drawnUnread);
  const unreadElsewhere = unreadBeyond > 0 || inbox.unreadMayBeMore;
  const failed = inbox.status === "error" && inbox.items.length === 0;

  return (
    <section ref={rootRef} className="inbox-page" aria-labelledby="inbox-heading" tabIndex={-1} onKeyDown={onKeyDown}>
      <header className="inbox-header">
        <button type="button" className="project-back inbox-back" aria-label="Close Inbox" title="Close Inbox" onClick={onClose}>
          <Icon name="chevron-left" size={20} />
          <span>Dashboard</span>
        </button>
        <div className="dashboard-header-actions">
          <button
            type="button"
            className="inbox-mark-all"
            disabled={inbox.unreadCount === 0 && !inbox.unreadMayBeMore}
            onClick={inbox.markAllRead}
          >
            <Icon name="check" size={13} />
            Mark all read
          </button>
        </div>
      </header>
      <div className="inbox-title-block">
        <h1 id="inbox-heading" className="inbox-heading">Inbox</h1>
        <p className="inbox-subtitle">Replies, questions and stopped runs from every agent</p>
        <div className="dashboard-chips inbox-filters" role="group" aria-label="Show">
          <button type="button" className={`dashboard-chip${filter === "unread" ? " is-active" : ""}`} aria-pressed={filter === "unread"} onClick={() => setFilter("unread")}>
            Unread
            {inbox.unreadCount > 0 && <>{" "}<span className="dashboard-chip-count">{inboxBadgeText(inbox.unreadCount, inbox.unreadMayBeMore)}</span></>}
          </button>
          <button type="button" className={`dashboard-chip${filter === "all" ? " is-active" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            All
          </button>
        </div>
      </div>
      <div className="inbox-scroll">
        {inbox.hasNewer && !failed && (
          <p className="inbox-window-note" role="status">
            Showing older notifications.{" "}
            <button type="button" onClick={inbox.backToNewest}>Back to newest</button>
          </p>
        )}
        {inbox.error !== null && inbox.items.length > 0 && (
          <p className="inbox-error is-inline" role="status">
            Couldn’t refresh the Inbox. <button type="button" onClick={inbox.refresh}>Try again</button>
          </p>
        )}
        {failed ? (
          <div className="inbox-empty" role="alert">
            <p className="inbox-empty-title">The Inbox couldn’t load</p>
            <p className="inbox-empty-copy">{inbox.error}</p>
            <button type="button" className="thread-load-more" onClick={inbox.refresh}>Try again</button>
          </div>
        ) : loading && inbox.items.length === 0 ? (
          <p className="inbox-empty-copy inbox-loading" role="status">Loading…</p>
        ) : shown.length === 0 && !(filter === "unread" && unreadElsewhere) ? (
          <div className="inbox-empty" role="status">
            <p className="inbox-empty-title">{filter === "unread" ? "You’re all caught up" : "Nothing here yet"}</p>
            <p className="inbox-empty-copy">
              {filter === "unread"
                ? "New replies, questions and stopped runs will show up here."
                : "When an agent finishes, asks you something or a run stops, it lands here — even with push notifications off."}
            </p>
          </div>
        ) : shown.length === 0 ? null : (
          <ul ref={listRef} className="inbox-list" aria-label={filter === "unread" ? "Unread notifications" : "Notifications"}>
            {shown.map((item) => (
              <InboxRow
                key={item.id}
                item={item}
                unread={inbox.isUnread(item)}
                agentLabel={agentLabels.get(item.sourceId) ?? "Agent"}
                title={item.title}
                active={highlightSelected && opened?.id === item.id && item.threadId === selectedThreadId}
                onOpen={openItem}
              />
            ))}
          </ul>
        )}
        {filter === "unread" && unreadElsewhere && !failed && (
          <p className="inbox-window-note" role="status">
            {unreadBeyond > 0
              ? `${inboxBadgeText(unreadBeyond, inbox.unreadMayBeMore)} more unread ${unreadBeyond === 1 && !inbox.unreadMayBeMore ? "notification" : "notifications"} outside this view.`
              : "Older notifications may be unread."}
            {inbox.hasNewer && <>{" "}<button type="button" onClick={inbox.backToNewest}>Back to newest</button></>}
          </p>
        )}
        {inbox.hasOlder && !failed && (
          <button type="button" className="thread-load-more inbox-older" disabled={inbox.loadingOlder} onClick={inbox.loadOlder}>
            {inbox.loadingOlder ? "Loading…" : "Show older"}
          </button>
        )}
      </div>
      <footer className="inbox-footer">
        <InboxPushControl />
      </footer>
    </section>
  );
}

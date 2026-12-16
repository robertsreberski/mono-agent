import { useAuiState, type DataMessagePartProps } from "@assistant-ui/react";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { api, ApiError } from "../api";
import {
  browserCardModel, browserLabel, browserHost, browserCallView, chromeLabel,
  type BrowserActivityData, type BrowserCallView,
} from "../browser-activity";
import { browserPrivateTokens } from "../browser-intent";
import { useConsoleStore } from "../console-store";
import type { AgentAccess, ThreadSummary, ThreadDetail as ChatDetail } from "../types";
import { isSidePanelEmbed } from "../extension-bridge";
import { useSharedChromeStatus } from "../shared-chrome";
import { useModalFocus } from "../use-modal-focus";
import { ActivityRow } from "./ActivityRow";
import { formatToolDuration } from "./duration";
import { Icon } from "./Icon";

type ThreadDetail = import("../../../src/contracts.js").WebBrowserThreadDetail;
type BrowserStatus = import("../../../src/contracts.js").WebBrowserStatus;

const NARROW_MEDIA = "(max-width: 640px)";
const TOUCH_MEDIA = "(hover: none) and (pointer: coarse)";

function useMedia(query: string): boolean {
  const read = (): boolean => typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [matches, setMatches] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return undefined;
    const media = window.matchMedia(query);
    const changed = (): void => setMatches(media.matches);
    media.addEventListener("change", changed);
    changed();
    return () => media.removeEventListener("change", changed);
  }, [query]);
  return matches;
}

/** Exact-tab focus helps only where Chrome is in reach: a desktop, or the side panel next to it — not a phone. */
function useCanFocus(): boolean {
  const touch = useMedia(TOUCH_MEDIA);
  const narrow = useMedia(NARROW_MEDIA);
  return isSidePanelEmbed() || (!touch && !narrow);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function asData(data: unknown): BrowserActivityData {
  return isRecord(data) && Array.isArray(data.calls) ? data as unknown as BrowserActivityData : { calls: [] };
}

/** Coalesce action completions and pushes. A later refresh, close or change
 * of owner invalidates the response, even if the request ignores abortion. */
function useBrowserThread(threadId: string, enabled: boolean, status: BrowserStatus | null, action: string) {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(value => value + 1), []);
  useEffect(() => {
    if (!enabled) { setDetail(null); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.browserThread(threadId, controller.signal).then(next => {
        if (!controller.signal.aborted) { setFailed(false); setDetail(next); }
      }, () => { if (!controller.signal.aborted) { setDetail(null); setFailed(true); } });
    }, 100);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [enabled, threadId, version, status, action]);
  return { detail: enabled ? detail : null, refresh, failed };
}

const VIEW_ERRORS: Readonly<Record<string, string>> = {
  browser_tab_gone: "That tab is no longer in this conversation's group.",
  browser_session_closed: "No agent has used this tab group since Chrome connected, so the console can't reach it.",
  browser_extension_outdated: "Update mono-agent for Chrome to show tabs from the console.",
  browser_capture_busy: "A screenshot was just taken. Try again in a moment.",
  browser_capture_timeout: "Chrome didn't render the tab in time. A background tab or a minimized window may not render.",
  browser_capture_failed: "Chrome couldn't capture that tab.",
  browser_focus_timeout: "Chrome hasn't answered yet. The tab may still come to the front.",
  browser_focus_failed: "Chrome couldn't show that tab.",
  shared_browser_unavailable: "Chrome isn't connected.",
};

const viewError = (error: unknown): string =>
  (error instanceof ApiError && typeof error.code === "string" ? VIEW_ERRORS[error.code] : undefined) ?? "That didn't work. Try again.";

/** What Chrome said after the user asked to see a tab; it may still be bringing it forward. */
const focusNote = (result: { readonly active: boolean; readonly windowFocused: boolean }): string =>
  result.active && result.windowFocused ? "Shown in Chrome."
    : result.active ? "Selected in Chrome; Chrome isn't the front window."
      : "Asked Chrome to show the tab; it hasn't confirmed yet.";

const timeOf = (at: Date): string => at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

interface TabScreenshot { readonly url: string; readonly title: string; readonly at: Date; readonly targetId: string }

/**
 * A screenshot the user asked for: one request at a time, held in memory as
 * an object URL and let go when it is closed, replaced, or the view goes
 * away. A request that is replaced, closed or outlived by its view is
 * aborted, and an answer that arrives anyway never becomes a picture.
 */
function useTabScreenshot(threadId: string | undefined): {
  readonly shot: TabScreenshot | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly take: (targetId: string, title: string) => void;
  readonly clear: () => void;
} {
  const [shot, setShot] = useState<TabScreenshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const current = useRef<string | null>(null);
  const clear = useCallback(() => {
    request.current?.abort();
    request.current = null;
    if (current.current !== null) URL.revokeObjectURL(current.current);
    current.current = null;
    setShot(null);
    setError(null);
    setBusy(false);
  }, []);
  // Unmounted, or another conversation: nothing in flight or held survives.
  useEffect(() => clear, [clear, threadId]);
  const take = useCallback((targetId: string, title: string) => {
    if (threadId === undefined) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    const live = (): boolean => request.current === controller && !controller.signal.aborted;
    void api.browserScreenshot(threadId, targetId, controller.signal).then((blob) => {
      if (!live()) return;
      if (current.current !== null) URL.revokeObjectURL(current.current);
      const url = URL.createObjectURL(blob);
      current.current = url;
      setShot({ url, title, at: new Date(), targetId });
    }, (failure: unknown) => {
      if (live()) setError(viewError(failure));
    }).finally(() => {
      if (request.current !== controller) return;
      request.current = null;
      setBusy(false);
    });
  }, [threadId]);
  return { shot, error, busy, take, clear };
}

function ScreenshotFigure({ shot, onClose }: { readonly shot: TabScreenshot; readonly onClose: () => void }) {
  const what = shot.title.length > 0 ? `“${shot.title}”` : "the tab";
  return (
    <figure className="browser-shot">
      <img src={shot.url} alt={`Screenshot of ${what}, taken at ${timeOf(shot.at)}`} />
      <figcaption>
        <span>{`Screenshot of ${what} · ${timeOf(shot.at)} · not saved`}</span>
        <button type="button" className="browser-link" onClick={onClose}>Close</button>
      </figcaption>
    </figure>
  );
}

/** Tabs, on-demand screenshots and focus for the latest card of a conversation whose group is reachable. */
function LivePanel({ threadId, read, status, canFocus }: {
  readonly threadId: string;
  readonly read: ReturnType<typeof useBrowserThread>;
  readonly status: BrowserStatus | null;
  readonly canFocus: boolean;
}) {
  const { detail, refresh, failed } = read;
  const screenshot = useTabScreenshot(threadId);
  const [note, setNote] = useState<string | null>(null);
  const focusable = canFocus && (status?.extension?.features ?? []).includes("focus");
  const tabs = detail?.connected && detail.sessionOpen ? detail.tabs : [];
  // A tab that left the group takes its picture with it.
  const shotTab = screenshot.shot?.targetId;
  const clearShot = screenshot.clear;
  useEffect(() => {
    if (detail !== null && shotTab !== undefined && !detail.tabs.some((tab) => tab.targetId === shotTab)) clearShot();
  }, [clearShot, detail, shotTab]);
  const focus = (targetId: string): void => {
    setNote(null);
    void api.focusBrowserTab(threadId, targetId).then((result) => setNote(focusNote(result)), (error: unknown) => { setNote(viewError(error)); refresh(); });
  };
  return (
    <div className="browser-live">
      {detail === null && (failed ? <button className="browser-link" onClick={refresh}>Retry loading tabs</button> : <p className="browser-note">Loading tabs…</p>)}
      {detail !== null && !detail.connected && <p className="browser-note">Chrome isn't connected right now.</p>}
      {detail?.connected === true && !detail.sessionOpen && <p className="browser-note">This tab group isn't reachable from the console until an agent uses it again.</p>}
      {tabs.length > 0 && (
        <ul className="browser-tabs" aria-label="Tabs in this conversation's group">
          {tabs.map((tab) => {
            const name = browserLabel(tab.title) || browserHost(tab.host) || "Untitled tab";
            return (
              <li key={tab.targetId} className={tab.active ? "is-active" : undefined} aria-current={tab.active ? "true" : undefined}>
                <span className="browser-tab-title">{name}</span>
                <span className="browser-tab-meta">
                  {tab.host.length > 0 && <span>{browserHost(tab.host)}</span>}
                  <span className="browser-tag">{tab.origin === "user" ? "Shared by you" : "Agent"}</span>
                  {tab.active && <span className="browser-tag is-current">Current</span>}
                  {detail?.handoff?.targetId === tab.targetId && <span className="browser-tag is-you">Needs you</span>}
                  {tab.userDriving && <span className="browser-tag is-you">You're driving</span>}
                </span>
                <span className="browser-tab-actions">
                  {focusable && <button type="button" className="browser-link" aria-label={`Show ${name} in Chrome`} onClick={() => focus(tab.targetId)}>Show</button>}
                  <button type="button" className="browser-link" aria-label={`Take a screenshot of ${name}`} disabled={screenshot.busy} onClick={() => screenshot.take(tab.targetId, name)}>Screenshot</button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {note !== null && <p className="browser-note" role="status">{note}</p>}
      {screenshot.error !== null && <p className="browser-note is-error" role="alert">{screenshot.error}</p>}
      {screenshot.shot !== null && <ScreenshotFigure shot={screenshot.shot} onClose={screenshot.clear} />}
      {tabs.length === 0 && detail !== null && <p className="browser-empty">No tabs to show.</p>}
    </div>
  );
}

/** Restrict observation to the selected response, not the last browser call in history. */
function sessionCalls(thread: ThreadSummary, detail: ChatDetail | null): BrowserCallView[] {
  if (!detail || detail.thread.id !== thread.id || detail.thread.sourceId !== thread.sourceId) return [];
  const messages = detail.messages;
  const turn = thread.runState.id ?? (thread.runState.status !== "running" ? messages.at(-1)?.turnId : undefined);
  if (!turn) return [];
  const own = messages.filter(message => message.role === "assistant" && message.turnId === turn && message.threadId === thread.id);
  // A purpose may repeat nothing typed, chosen or addressed in the response.
  const private_ = browserPrivateTokens(own.flatMap(message => message.parts.filter(part => part.type === "tool-call")));
  const calls: BrowserCallView[] = [];
  for (let i = own.length - 1; i >= 0 && calls.length < 24; i--) {
    const message = own[i]!;
    for (let j = message.parts.length - 1; j >= 0 && calls.length < 24; j--) {
      const part = message.parts[j]!;
      if (part.type !== "tool-call") continue;
      const call = browserCallView(part, private_);
      if (call) calls.push(call);
    }
  }
  return calls.reverse();
}

function sessionView(thread: ThreadSummary, access: AgentAccess | undefined, calls: BrowserCallView[], status: BrowserStatus | null) {
  const running = thread.runState.status === "running";
  const group = status?.connected ? status.groups.find(item => item.threadId === thread.id) : undefined;
  const handoff = status?.connected ? status.handoffs.find(item => item.threadId === thread.id) : undefined;
  const end = access?.browserEnd;
  const slot = access?.chrome ?? access?.browser;
  const last = calls.at(-1);
  const mode = handoff || access?.chrome ? "shared" : access?.browser ? "isolated" : end?.mode ?? last?.step?.browser ?? last?.browser ?? "shared";
  const shared = mode === "shared";
  const count = group?.tabCount ?? 0;
  // A connected extension is not a session. Only Chrome groups outlive a response.
  if (!handoff && !slot && !end && !count && !(last && (!shared || running))) return;
  const matching = calls.filter(call => (call.step?.browser ?? call.browser ?? "shared") === mode);
  const model = browserCardModel({ calls: matching }, running);
  const latest = model.history.at(-1);
  const active = !end && (slot !== undefined || (running && (matching.length > 0 || group?.driver === "agent")));
  const state = handoff ? "Needs you" : end?.reason === "stopped" ? "Stopped" : end?.reason === "unavailable" ? "Unavailable"
    : end || (shared && status?.connected === false) ? "Disconnected" : shared && !status ? "Status unknown"
    : shared && group?.driver === "user" ? "You're driving" : slot?.state === "starting" ? "Starting"
    : active ? "Working" : last ? "Finished" : "Idle";
  const step = [...matching].reverse().find(call => call.step?.ok && call.step.tab)?.step;
  const where = shared ? chromeLabel(status?.extension?.platform ?? model.platform) : "Isolated browser";
  return { threadId: thread.id, where, state, active, shared, handoff, latest, step, end, stop: !!slot,
    tabCount: shared ? group?.tabCount ?? model.tabCount : step?.tabCount };
}

type Session = NonNullable<ReturnType<typeof sessionView>>;
type Feed = ReturnType<typeof useSharedChromeStatus>;
type Settings = { readonly openSettings?: (() => void) | undefined };

/** A sibling of the jobs shelf, never a job or a transcript part. */
export function BrowserSessionCard({ runtimeThreadId, openSettings }: Settings & { runtimeThreadId: string | null }) {
  const store = useConsoleStore();
  const thread = store.selectedThread;
  const selected = !!thread && !thread.trigger && !thread.archivedAt && !store.selectionLoading && !store.selectionError
    && thread.id === runtimeThreadId && thread.id === store.selectedThreadId && thread.sourceId === store.selectedAgentId
    && store.conversationVisible !== false;
  const live = store.connection === "live";
  const feed = useSharedChromeStatus(selected && live);
  if (!selected) return null;
  const access = store.agentAccess?.(thread);
  const view = sessionView(thread, access, sessionCalls(thread, store.detail), live ? feed.status : null);
  if (!view) return null;
  const turn = thread.runState.id;
  const key = JSON.stringify([thread.id, turn, thread.runState.status, view.shared, view.end?.reason, live,
    feed.status?.extension?.connectedAt, view.handoff?.handoffId]);
  return <SessionCard key={key} view={view} feed={feed} live={live} openSettings={openSettings}
    stop={live && turn && view.stop ? () => store.stopAgentAccess(thread.id, turn, "browser") : undefined} />;
}

function SessionCard({ view, feed, live, stop, openSettings }: Settings & {
  view: Session; feed: Feed; live: boolean; stop: (() => Promise<boolean>) | undefined;
}) {
  const { threadId, where, shared, latest, handoff, end, active, step, tabCount } = view;
  const state = live ? view.state : "Status unknown";
  const { status, current, apply } = feed;
  const [open, setOpen] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState<string>();
  const narrow = useMedia(NARROW_MEDIA);
  const canFocus = useCanFocus();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const sheetTitleId = useId();
  const close = useCallback(() => setOpen(false), []);
  useModalFocus(open && narrow, sheetRef, close);
  const reachable = shared && live && !!status?.connected && !end;
  const read = useBrowserThread(threadId, reachable && (open || active || !!handoff), status, `${latest?.id}:${latest?.state}`);
  const tabs = read.detail?.tabs ?? [];
  const tab = handoff ? tabs.find(t => t.targetId === handoff.targetId) : tabs.find(t => t.active);
  const fallback = handoff || end || (shared && !active) ? undefined : step?.tab;
  const page = tab ?? fallback;
  const site = page && [browserLabel(page.title), browserHost(page.host)].filter(Boolean).join(" · ");
  const summary = !live ? "Reconnect to check access" : end || state === "Disconnected" ? "No further browser actions this response"
    : handoff ? site || "" : state === "You're driving" ? "Paused until you hand back control or stop for 30 seconds"
    : [latest?.text, site && `${!tab && shared ? "Last known: " : ""}${site}`, !shared && "No sign-ins"].filter(Boolean).join(" · ");
  const answer = (outcome: "done" | "cancelled") => {
    if (!handoff || current() !== status) return;
    setAnswering(true);
    setProblem(undefined);
    void api.answerBrowserHandoff(handoff.handoffId, outcome).then(next => {
      if (current() === status) apply(next);
      else if (current()?.handoffs.some(item => item.handoffId === handoff.handoffId)) feed.retry();
    }, () => setProblem("Not sent. Try again.")).finally(() => setAnswering(false));
  };
  const controls = <>
    {handoff && <div className="browser-needs-you" role="group" aria-label="The agent needs you in Chrome">
      <p className="browser-reason">{browserLabel(handoff.reason)}</p>
      <div className="browser-buttons">
        <button type="button" className="browser-button is-primary" disabled={answering} onClick={() => answer("done")}>Done</button>
        <button type="button" className="browser-button" disabled={answering} onClick={() => answer("cancelled")}>Cancel</button>
      </div>
    </div>}
    {problem && <p className="browser-note is-error" role="alert">{problem}</p>}
  </>;
  const stopButton = stop && <button type="button" className="agent-access-stop" aria-label="Stop browser for this response"
    disabled={stopping} onClick={() => {
      setStopping(true);
      setProblem(undefined);
      void stop().catch(() => setProblem("Couldn’t confirm the stop. Try again or stop the response.")).finally(() => setStopping(false));
    }}>{stopping ? "Stopping…" : "Stop"}</button>;
  // The summary appears once per surface: under the header while it matters,
  // otherwise in the details. The phone sheet covers the card, so it repeats it.
  const headed = !!summary && (!!handoff || active || !!end || state === "You're driving" || !live);
  const details = (sheet: boolean) => <>
    {summary && (sheet || !headed) && <p className="browser-note">{summary}</p>}
    {reachable && <LivePanel key={JSON.stringify(tabs.map(t => [t.targetId, t.active]))} threadId={threadId} read={read} status={status} canFocus={canFocus} />}
    {!shared && <p className="browser-note">Separate browser on the agent’s computer. Closes when this response ends.</p>}
    {live && feed.failed && shared && <button className="browser-link" onClick={feed.retry}>Retry Chrome status</button>}
    {openSettings && shared && <button type="button" className="browser-link" onClick={() => { close(); openSettings(); }}>Chrome settings</button>}
  </>;
  const tone = handoff ? "needs-you" : state === "You're driving" ? "you-driving" : end || state === "Disconnected" ? "disconnected" : active ? "working" : "quiet";
  return <section className={`browser-card is-${tone}${open && !narrow ? " is-open" : ""}`} aria-label="Browser session">
    <div className="browser-card-head">
      <button type="button" className="browser-toggle" aria-label={`${where}: details`} aria-expanded={open} aria-haspopup={narrow ? "dialog" : undefined} onClick={() => setOpen(!open)}>
        <Icon name="globe" size={16} className="browser-card-icon" />
        <strong>{where}</strong>
        {tabCount !== undefined && tabCount > 0 && <span className="browser-card-count">{tabCount} {tabCount === 1 ? "tab" : "tabs"}</span>}
        <span className={`browser-state is-${tone}`} role="status">{state}</span>
        <Icon name="chevron-down" size={14} />
      </button>
      {!(open && narrow) && stopButton}
    </div>
    {headed && <div className="browser-summary">{summary}</div>}
    {!(open && narrow) && controls}
    {open && !narrow && <div className="browser-details">{details(false)}</div>}
    {open && narrow && createPortal(<div className="browser-sheet-backdrop" onClick={close}>
      <div ref={sheetRef} className="browser-sheet" role="dialog" aria-modal="true" aria-labelledby={sheetTitleId} tabIndex={-1} onClick={event => event.stopPropagation()}>
        <header className="browser-sheet-head">
          <strong id={sheetTitleId}>{where}: details</strong>{stopButton}
          <button type="button" className="icon-button" aria-label="Close details" onClick={close}><Icon name="close" size={16} /></button>
        </header>
        {controls}{details(true)}
      </div>
    </div>, document.body)}
  </section>;
}

/** Steps that move somewhere: where they went is worth a quiet mention. */
const NAVIGATION = new Set(["open", "tab_new", "tab_select", "back", "forward", "reload"]);

/**
 * One Browser step in Activity, led by what it did ("Clicked “Continue”"),
 * never by a repeated tool or browser name. No controls or raw tool payloads
 * in the transcript, and nothing to expand: the whole outcome is on the line,
 * and a long one wraps rather than hiding behind a larger copy of itself.
 * The tool's name stays available to assistive technology.
 */
export function BrowserActivityPart({ data }: DataMessagePartProps) {
  const running = useAuiState(state => state.message.status?.type === "running");
  const call = asData(data).calls[0];
  if (!call) return null;
  const item = browserCardModel({ calls: [call] }, running).history[0]!;
  const interrupted = !running && call.status === "running";
  const failed = interrupted || item.state === "failed" || call.status === "failed";
  const status = failed ? "failed" : item.state === "done" ? "complete" : "running";
  // Where a navigation went, unless the action already says it.
  const host = NAVIGATION.has(call.step?.action ?? call.action ?? "")
    ? browserHost(call.step?.ok ? call.step.tab?.host ?? "" : item.state === "running" ? call.host ?? "" : "") : "";
  // The failed or interrupted tag already says how a step without an outcome ended.
  const text = failed && item.action !== undefined ? item.action : item.text;
  const place = host.length > 0 && !text.includes(host) ? host : undefined;
  const tags = [
    ...(item.mode === "isolated" ? [<span key="isolated" className="activity-row-tag" title="Isolated browser, without your sign-ins">Isolated</span>] : []),
    ...(item.agentScreenshot ? [<span key="image" className="activity-row-tag" title="The agent's screenshot is kept in this conversation">Image kept</span>] : []),
  ];
  return <ActivityRow variant="browser" status={status} identity={call.tool}
    label={<>{text}{place && <span className="activity-row-place">{place}</span>}</>}
    failed={interrupted ? "interrupted" : failed ? "failed" : undefined}
    badge={tags.length > 0 ? tags : undefined}
    duration={call.executionMs === undefined ? undefined : formatToolDuration(call.executionMs)} />;
}

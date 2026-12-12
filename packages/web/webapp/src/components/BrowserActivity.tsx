import { useAuiState, type DataMessagePartProps } from "@assistant-ui/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { api, ApiError } from "../api";
import {
  browserCardModel, outcomeChain, whereLabel,
  type BrowserActivityData, type BrowserCardModel, type BrowserHistoryItem,
} from "../browser-activity";
import { isSidePanelEmbed } from "../extension-bridge";
import { BROWSER_CHANGED_EVENT, useSharedChromeStatus } from "../shared-chrome";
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

/**
 * One conversation's group, read only while someone looks at it: when the
 * card is expanded or the turn is live. Follows `browser.changed` for this
 * console, re-reading the one thread; never opens a session.
 */
function useBrowserThread(threadId: string | undefined, enabled: boolean): { readonly detail: ThreadDetail | null; readonly refresh: () => void } {
  const [detail, setDetail] = useState<ThreadDetail | null>(null);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    if (!enabled || threadId === undefined) return undefined;
    const controller = new AbortController();
    void api.browserThread(threadId, controller.signal).then((next) => { if (!controller.signal.aborted) setDetail(next); }, () => undefined);
    return () => controller.abort();
  }, [enabled, threadId, version]);
  useEffect(() => {
    if (!enabled) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(refresh, 300);
    };
    window.addEventListener(BROWSER_CHANGED_EVENT, changed);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener(BROWSER_CHANGED_EVENT, changed);
    };
  }, [enabled, refresh]);
  return { detail: enabled ? detail : null, refresh };
}

const VIEW_ERRORS: Readonly<Record<string, string>> = {
  browser_tab_gone: "That tab is no longer in this conversation's group.",
  browser_session_closed: "No agent has used this tab group since Chrome connected, so the console can't reach it.",
  browser_extension_outdated: "Update mono-agent for Chrome to show tabs from the console.",
  browser_capture_busy: "A screenshot was just taken. Try again in a moment.",
  browser_capture_timeout: "Chrome didn't render the tab in time. A background tab or a minimized window may not render.",
  browser_capture_failed: "Chrome couldn't capture that tab.",
  browser_focus_timeout: "Chrome didn't answer in time.",
  browser_focus_failed: "Chrome couldn't show that tab.",
  shared_browser_unavailable: "Chrome isn't connected.",
};

const viewError = (error: unknown): string =>
  error instanceof ApiError && typeof error.code === "string" ? VIEW_ERRORS[error.code] ?? error.message : "That didn't work. Try again.";

/** A screenshot the user asked for: held in memory as an object URL, let go when the view closes. */
function useLiveScreenshot(threadId: string | undefined): {
  readonly shot: { readonly url: string; readonly title: string; readonly at: Date } | null;
  readonly error: string | null;
  readonly busy: boolean;
  readonly take: (targetId: string, title: string) => void;
  readonly clear: () => void;
} {
  const [shot, setShot] = useState<{ url: string; title: string; at: Date } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef<string | null>(null);
  const clear = useCallback(() => {
    if (current.current !== null) URL.revokeObjectURL(current.current);
    current.current = null;
    setShot(null);
  }, []);
  useEffect(() => clear, [clear, threadId]);
  const take = useCallback((targetId: string, title: string) => {
    if (threadId === undefined) return;
    setBusy(true);
    setError(null);
    void api.browserScreenshot(threadId, targetId).then((blob) => {
      if (current.current !== null) URL.revokeObjectURL(current.current);
      const url = URL.createObjectURL(blob);
      current.current = url;
      setShot({ url, title, at: new Date() });
    }, (failure: unknown) => setError(viewError(failure))).finally(() => setBusy(false));
  }, [threadId]);
  return { shot, error, busy, take, clear };
}

function HistoryList({ items }: { readonly items: readonly BrowserHistoryItem[] }) {
  if (items.length === 0) return <p className="browser-empty">No browser steps yet.</p>;
  return (
    <ol className="browser-history">
      {items.map((item) => (
        <li key={item.id} className={`is-${item.state} is-${item.kind}`}>
          <span className="browser-history-mark" aria-hidden="true" />
          <span className="browser-history-text">{item.text}</span>
          {item.mode === "isolated" && <span className="browser-tag">Isolated</span>}
          {item.agentScreenshot === true && <span className="browser-tag" title="The agent took this screenshot for itself; it is kept in this conversation like any tool image.">Agent's screenshot · kept</span>}
        </li>
      ))}
    </ol>
  );
}

/** Tabs, live view and focus for the latest card of a conversation whose group is reachable. */
function LivePanel({ threadId, model, status, canFocus }: {
  readonly threadId: string;
  readonly model: BrowserCardModel;
  readonly status: BrowserStatus | null;
  readonly canFocus: boolean;
}) {
  const { detail, refresh } = useBrowserThread(threadId, true);
  const screenshot = useLiveScreenshot(threadId);
  const [note, setNote] = useState<string | null>(null);
  const focusable = canFocus && (status?.extension?.features ?? []).includes("focus");
  const tabs = detail?.tabs ?? [];
  const focus = (targetId: string): void => {
    setNote(null);
    void api.focusBrowserTab(threadId, targetId).then((result) => {
      setNote(result.active && result.windowFocused ? "Shown in Chrome." : result.active ? "Selected in Chrome; Chrome isn't the front window." : "Chrome didn't bring the tab to the front.");
    }, (error: unknown) => { setNote(viewError(error)); refresh(); });
  };
  return (
    <div className="browser-live">
      {detail !== null && !detail.connected && <p className="browser-note">Chrome isn't connected right now.</p>}
      {detail?.connected === true && !detail.sessionOpen && <p className="browser-note">This tab group isn't reachable from the console until an agent uses it again.</p>}
      {tabs.length > 0 && (
        <ul className="browser-tabs" aria-label="Tabs in this conversation's group">
          {tabs.map((tab) => (
            <li key={tab.targetId} className={tab.active ? "is-active" : undefined}>
              <span className="browser-tab-title">{tab.title.length > 0 ? tab.title : tab.host.length > 0 ? tab.host : "Untitled tab"}</span>
              <span className="browser-tab-meta">
                {tab.host.length > 0 && <span>{tab.host}</span>}
                <span className="browser-tag">{tab.origin === "user" ? "Shared by you" : "Agent"}</span>
                {tab.active && <span className="browser-tag">Current</span>}
                {tab.userDriving && <span className="browser-tag is-you">You're driving</span>}
              </span>
              <span className="browser-tab-actions">
                {focusable && <button type="button" className="browser-link" onClick={() => focus(tab.targetId)}>Show</button>}
                <button type="button" className="browser-link" disabled={screenshot.busy} onClick={() => screenshot.take(tab.targetId, tab.title)}>View</button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {note !== null && <p className="browser-note" role="status">{note}</p>}
      {screenshot.error !== null && <p className="browser-note is-error" role="alert">{screenshot.error}</p>}
      {screenshot.shot !== null && (
        <figure className="browser-shot">
          <img src={screenshot.shot.url} alt={`Live view of ${screenshot.shot.title.length > 0 ? `“${screenshot.shot.title}”` : "the tab"}`} />
          <figcaption>
            <span>Live view{screenshot.shot.title.length > 0 ? ` of “${screenshot.shot.title}”` : ""} · {screenshot.shot.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · not saved</span>
            <button type="button" className="browser-link" onClick={screenshot.clear}>Close</button>
          </figcaption>
        </figure>
      )}
      {model.lastTab === undefined && tabs.length === 0 && detail !== null && <p className="browser-empty">No tabs to show.</p>}
    </div>
  );
}

/** The live card of a running turn: where, what, and whether the agent needs the user. */
function LiveBrowserCard({ model, threadId }: { readonly model: BrowserCardModel; readonly threadId: string | undefined }) {
  const { status, apply } = useSharedChromeStatus();
  const narrow = useMedia(NARROW_MEDIA);
  const canFocus = useCanFocus();
  const [open, setOpen] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const screenshot = useLiveScreenshot(threadId);
  const headingId = useId();
  const shared = model.modes.includes("shared") || model.modes.length === 0;
  // The request is this thread's only waiting one, and this turn is the one waiting.
  const handoff = model.waiting === undefined || threadId === undefined ? undefined
    : status?.handoffs.find((item) => item.threadId === threadId);
  const group = threadId === undefined ? undefined : status?.groups.find((item) => item.threadId === threadId);
  const connected = status?.connected === true;
  const disconnected = shared && status !== null && !connected;
  const driving = group?.driver === "user";
  const tabCount = group?.tabCount ?? model.tabCount;
  const where = whereLabel(model, status?.extension?.platform ?? null);
  const target = model.lastTab;
  const focusable = shared && connected && canFocus && target !== undefined && (status?.extension?.features ?? []).includes("focus");
  const viewable = shared && connected && target !== undefined;
  const state = model.waiting !== undefined ? "needs-you" : disconnected ? "disconnected" : driving ? "you-driving" : "working";
  const chain = outcomeChain(model);

  const answer = (outcome: "done" | "cancelled"): void => {
    if (handoff === undefined) return;
    setAnswering(true);
    setAnswerError(null);
    void api.answerBrowserHandoff(handoff.handoffId, outcome).then(apply, () => setAnswerError("Not sent. Try again.")).finally(() => setAnswering(false));
  };
  const focus = (): void => {
    if (threadId === undefined || target === undefined) return;
    setNote(null);
    void api.focusBrowserTab(threadId, target.targetId).then((result) => {
      setNote(result.active && result.windowFocused ? "Shown in Chrome." : result.active ? "Selected in Chrome; Chrome isn't the front window." : "Chrome didn't bring the tab to the front.");
    }, (error: unknown) => setNote(viewError(error)));
  };

  const details = threadId === undefined ? null : (
    <>
      <section className="browser-section" aria-label="Recent browser steps">
        <h4>Recent steps</h4>
        <HistoryList items={model.history.slice(-20)} />
        {model.history.length > 20 && <p className="browser-empty">{`${String(model.history.length - 20)} earlier steps are in the transcript's history.`}</p>}
      </section>
      {shared && connected && <section className="browser-section" aria-label="Tabs"><h4>Tabs</h4><LivePanel threadId={threadId} model={model} status={status} canFocus={canFocus} /></section>}
    </>
  );

  return (
    <section className={`browser-card is-${state}`} aria-labelledby={headingId}>
      <header className="browser-card-head">
        <Icon name="globe" size={16} className="browser-card-icon" />
        <strong id={headingId}>{where}</strong>
        {shared && tabCount !== undefined && tabCount > 0 && <span className="browser-card-count">{`${String(tabCount)} ${tabCount === 1 ? "tab" : "tabs"}`}</span>}
        <span className={`browser-state is-${state}`} role="status">
          {state === "needs-you" ? "Needs you" : state === "disconnected" ? "Chrome disconnected" : state === "you-driving" ? "You're driving" : "Working"}
        </span>
      </header>
      {chain.length > 0 && (
        <ol className="browser-chain" aria-label="Latest steps">
          {chain.map((item) => <li key={item.id} className={`is-${item.state}`}>{item.text}</li>)}
        </ol>
      )}
      {model.modes.includes("isolated") && <p className="browser-note">Isolated browser: no logins, on the agent's computer, closed when this turn ends. No live view.</p>}
      {state === "you-driving" && <p className="browser-note">The agent's input on that tab is paused until you hand it back or stop for 30 seconds.</p>}
      {disconnected && <p className="browser-note">The agent was told Chrome is away; nothing switches to another browser on its own.</p>}
      {model.waiting !== undefined && (
        <div className="browser-needs-you" role="group" aria-label="The agent needs you in Chrome">
          <p className="browser-reason">{model.waiting.reason}</p>
          <div className="browser-buttons">
            <button type="button" className="browser-button is-primary" disabled={answering || handoff === undefined} onClick={() => answer("done")}>Done</button>
            <button type="button" className="browser-button" disabled={answering || handoff === undefined} onClick={() => answer("cancelled")}>Cancel</button>
          </div>
          {answerError !== null && <p className="browser-note is-error" role="alert">{answerError}</p>}
        </div>
      )}
      <div className="browser-buttons browser-card-actions">
        {focusable && <button type="button" className="browser-button" onClick={focus}>Show tab</button>}
        {viewable && <button type="button" className="browser-button" disabled={screenshot.busy} onClick={() => screenshot.take(target.targetId, target.title)}>{screenshot.busy ? "Capturing…" : "View latest screenshot"}</button>}
        {threadId !== undefined && <button type="button" className="browser-button is-quiet" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide details" : "Details"}</button>}
      </div>
      {note !== null && <p className="browser-note" role="status">{note}</p>}
      {screenshot.error !== null && <p className="browser-note is-error" role="alert">{screenshot.error}</p>}
      {screenshot.shot !== null && (
        <figure className="browser-shot">
          <img src={screenshot.shot.url} alt={`Live view of ${screenshot.shot.title.length > 0 ? `“${screenshot.shot.title}”` : "the tab"}`} />
          <figcaption>
            <span>Live view · {screenshot.shot.at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · not saved</span>
            <button type="button" className="browser-link" onClick={screenshot.clear}>Close</button>
          </figcaption>
        </figure>
      )}
      {open && !narrow && <div className="browser-details">{details}</div>}
      {open && narrow && (
        <div className="browser-sheet-backdrop" onClick={() => setOpen(false)}>
          <div className="browser-sheet" role="dialog" aria-modal="true" aria-label={`${where}: details`} onClick={(event) => event.stopPropagation()}>
            <header className="browser-sheet-head">
              <strong>{where}</strong>
              <button type="button" className="icon-button" aria-label="Close" onClick={() => setOpen(false)}><Icon name="close" size={16} /></button>
            </header>
            {model.waiting !== undefined && (
              <div className="browser-needs-you">
                <p className="browser-reason is-full">{model.waiting.reason}</p>
                <div className="browser-buttons">
                  <button type="button" className="browser-button is-primary" disabled={answering || handoff === undefined} onClick={() => answer("done")}>Done</button>
                  <button type="button" className="browser-button" disabled={answering || handoff === undefined} onClick={() => answer("cancelled")}>Cancel</button>
                </div>
              </div>
            )}
            {details}
          </div>
        </div>
      )}
    </section>
  );
}

/** A finished turn's browser work: one quiet Activity row with the whole history. */
function SettledBrowserRow({ model, threadId, latest, stepCount, totalMs }: {
  readonly model: BrowserCardModel; readonly threadId: string | undefined; readonly latest: boolean; readonly stepCount: number; readonly totalMs: number;
}) {
  const [open, setOpen] = useState(false);
  const canFocus = useCanFocus();
  const chain = outcomeChain(model, 2).map((item) => item.text).join(" → ");
  const where = whereLabel(model);
  const live = latest && open && threadId !== undefined && model.modes.includes("shared");
  return (
    <ActivityRow
      status={model.failedCount > 0 && model.history.every((item) => item.state === "failed") ? "failed" : "complete"}
      label="Browser"
      summary={`${where} · ${String(stepCount)} ${stepCount === 1 ? "step" : "steps"}${chain.length > 0 ? ` · ${chain}` : ""}`}
      failed={model.failedCount === 0 ? undefined : `${String(model.failedCount)} failed`}
      duration={totalMs > 0 ? formatToolDuration(totalMs) : undefined}
      open={open}
      onToggle={setOpen}
      ariaLabel={`Browser: ${where}`}
    >
      <div className="activity-payload is-indented browser-settled">
        <HistoryList items={model.history} />
        {model.modes.includes("isolated") && <p className="browser-note">The isolated browser closed when the turn ended.</p>}
        {live && <LiveSettledPanel threadId={threadId} model={model} canFocus={canFocus} />}
      </div>
    </ActivityRow>
  );
}

function LiveSettledPanel({ threadId, model, canFocus }: { readonly threadId: string; readonly model: BrowserCardModel; readonly canFocus: boolean }) {
  const { status } = useSharedChromeStatus();
  if (status === null || !status.connected) return <p className="browser-note">Chrome isn't connected right now.</p>;
  return <LivePanel threadId={threadId} model={model} status={status} canFocus={canFocus} />;
}

/**
 * The data part a turn's shared-browser calls fold into (see
 * `foldBrowserActivity`): the live card while the turn runs, then one quiet
 * Activity row.
 */
export function BrowserActivityPart({ data }: DataMessagePartProps) {
  const running = useAuiState((state) => state.message.status?.type === "running");
  const threadId = useAuiState((state) => state.message.metadata.custom?.threadId);
  const latest = useAuiState((state) => {
    const assistants = state.thread.messages.filter((message) => message.role === "assistant");
    return assistants.at(-1)?.id === state.message.id;
  });
  const payload = useMemo(() => asData(data), [data]);
  const model = useMemo(() => browserCardModel(payload, running), [payload, running]);
  const thread = typeof threadId === "string" ? threadId : undefined;
  if (running) return <LiveBrowserCard model={model} threadId={thread} />;
  const totalMs = payload.calls.reduce((sum, call) => sum + (call.executionMs ?? 0), 0);
  return <SettledBrowserRow model={model} threadId={thread} latest={latest} stepCount={payload.calls.length} totalMs={totalMs} />;
}

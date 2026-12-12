import { useAuiState, type DataMessagePartProps } from "@assistant-ui/react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { api, ApiError } from "../api";
import {
  browserCardModel, outcomeChain, whereLabel,
  type BrowserActivityData, type BrowserCardModel, type BrowserHistoryItem,
} from "../browser-activity";
import { isSidePanelEmbed } from "../extension-bridge";
import { BROWSER_CHANGED_EVENT, useSharedChromeStatus } from "../shared-chrome";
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
  browser_focus_timeout: "Chrome hasn't answered yet. The tab may still come to the front.",
  browser_focus_failed: "Chrome couldn't show that tab.",
  shared_browser_unavailable: "Chrome isn't connected.",
};

const viewError = (error: unknown): string =>
  error instanceof ApiError && typeof error.code === "string" ? VIEW_ERRORS[error.code] ?? error.message : "That didn't work. Try again.";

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

/** Which browser a step ran in, said on every step when a turn used both. */
function ModeTag({ mode }: { readonly mode: BrowserHistoryItem["mode"] }) {
  if (mode === undefined) return null;
  return <span className={`browser-tag is-${mode}`}>{mode === "isolated" ? "Isolated" : "Chrome"}</span>;
}

function HistoryList({ items, mixed }: { readonly items: readonly BrowserHistoryItem[]; readonly mixed: boolean }) {
  if (items.length === 0) return <p className="browser-empty">No browser steps yet.</p>;
  return (
    <ol className="browser-history">
      {items.map((item) => (
        <li key={item.id} className={`is-${item.state} is-${item.kind}`}>
          <span className="browser-history-mark" aria-hidden="true" />
          <span className="browser-history-text">{item.text}</span>
          {mixed && <ModeTag mode={item.mode} />}
          {item.agentScreenshot === true && <span className="browser-tag" title="The agent took this screenshot for itself. It stays in this conversation's record and the agent's context, like any tool image.">Agent's screenshot · kept</span>}
        </li>
      ))}
    </ol>
  );
}

/** Tabs, on-demand screenshots and focus for the latest card of a conversation whose group is reachable. */
function LivePanel({ threadId, model, status, canFocus }: {
  readonly threadId: string;
  readonly model: BrowserCardModel;
  readonly status: BrowserStatus | null;
  readonly canFocus: boolean;
}) {
  const { detail, refresh } = useBrowserThread(threadId, true);
  const screenshot = useTabScreenshot(threadId);
  const [note, setNote] = useState<string | null>(null);
  const focusable = canFocus && (status?.extension?.features ?? []).includes("focus");
  const tabs = detail?.tabs ?? [];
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
      {detail !== null && !detail.connected && <p className="browser-note">Chrome isn't connected right now.</p>}
      {detail?.connected === true && !detail.sessionOpen && <p className="browser-note">This tab group isn't reachable from the console until an agent uses it again.</p>}
      {tabs.length > 0 && (
        <ul className="browser-tabs" aria-label="Tabs in this conversation's group">
          {tabs.map((tab) => {
            const name = tab.title.length > 0 ? tab.title : tab.host.length > 0 ? tab.host : "Untitled tab";
            return (
              <li key={tab.targetId} className={tab.active ? "is-active" : undefined}>
                <span className="browser-tab-title">{name}</span>
                <span className="browser-tab-meta">
                  {tab.host.length > 0 && <span>{tab.host}</span>}
                  <span className="browser-tag">{tab.origin === "user" ? "Shared by you" : "Agent"}</span>
                  {tab.active && <span className="browser-tag">Current</span>}
                  {detail?.handoff?.targetId === tab.targetId && <span className="browser-tag is-you">Needs you</span>}
                  {tab.userDriving && <span className="browser-tag is-you">You're driving</span>}
                </span>
                <span className="browser-tab-actions">
                  {focusable && <button type="button" className="browser-link" aria-label={`Show ${name} in Chrome`} onClick={() => focus(tab.targetId)}>Show</button>}
                  <button type="button" className="browser-link" aria-label={`Take a screenshot of ${name}`} disabled={screenshot.busy} onClick={() => screenshot.take(tab.targetId, tab.title)}>Screenshot</button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {note !== null && <p className="browser-note" role="status">{note}</p>}
      {screenshot.error !== null && <p className="browser-note is-error" role="alert">{screenshot.error}</p>}
      {screenshot.shot !== null && <ScreenshotFigure shot={screenshot.shot} onClose={screenshot.clear} />}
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
  const screenshot = useTabScreenshot(threadId);
  const headingId = useId();
  const sheetTitleId = useId();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const closeSheet = useCallback(() => setOpen(false), []);
  useModalFocus(open && narrow, sheetRef, closeSheet);
  const shared = model.modes.includes("shared") || model.modes.length === 0;
  const mixed = model.modes.includes("shared") && model.modes.includes("isolated");
  // The request is this thread's only waiting one, and this turn is the one waiting.
  const handoff = model.waiting === undefined || threadId === undefined ? undefined
    : status?.handoffs.find((item) => item.threadId === threadId);
  const group = threadId === undefined ? undefined : status?.groups.find((item) => item.threadId === threadId);
  const connected = status?.connected === true;
  const disconnected = shared && status !== null && !connected;
  const driving = group?.driver === "user";
  const tabCount = group?.tabCount ?? model.tabCount;
  const where = whereLabel(model, status?.extension?.platform ?? null);
  // While the agent waits, the tab it asked about, exactly; never the tab
  // it acted on last instead. A request about the whole group names none.
  const waitingTarget = model.waiting === undefined ? undefined : handoff?.targetId ?? model.waiting.targetId;
  const target = model.waiting !== undefined
    ? waitingTarget === undefined ? undefined : { targetId: waitingTarget, title: model.lastTab?.targetId === waitingTarget ? model.lastTab.title : "" }
    : model.lastTab;
  const focusable = shared && connected && canFocus && target !== undefined && (status?.extension?.features ?? []).includes("focus");
  const viewable = shared && connected && target !== undefined;
  const state = model.waiting !== undefined ? "needs-you" : disconnected ? "disconnected" : driving ? "you-driving" : "working";
  const chain = outcomeChain(model);

  // A different tab, or a different request: what was said or shown about the old one goes.
  const targetId = target?.targetId;
  const clearShot = screenshot.clear;
  useEffect(() => {
    clearShot();
    setNote(null);
  }, [clearShot, targetId]);
  const waitingId = model.waiting?.toolCallId;
  useEffect(() => { setAnswerError(null); }, [waitingId]);

  const answer = (outcome: "done" | "cancelled"): void => {
    if (handoff === undefined) return;
    setAnswering(true);
    setAnswerError(null);
    void api.answerBrowserHandoff(handoff.handoffId, outcome).then(apply, () => setAnswerError("Not sent. Try again.")).finally(() => setAnswering(false));
  };
  const focus = (): void => {
    if (threadId === undefined || target === undefined) return;
    setNote(null);
    void api.focusBrowserTab(threadId, target.targetId).then((result) => setNote(focusNote(result)), (error: unknown) => setNote(viewError(error)));
  };

  const answerControls = model.waiting === undefined ? null : (
    <>
      <div className="browser-buttons">
        <button type="button" className="browser-button is-primary" disabled={answering || handoff === undefined} onClick={() => answer("done")}>Done</button>
        <button type="button" className="browser-button" disabled={answering || handoff === undefined} onClick={() => answer("cancelled")}>Cancel</button>
      </div>
      {answerError !== null && <p className="browser-note is-error" role="alert">{answerError}</p>}
    </>
  );
  const details = threadId === undefined ? null : (
    <>
      <section className="browser-section" aria-label="Recent browser steps">
        <h4>Recent steps</h4>
        <HistoryList items={model.history.slice(-20)} mixed={mixed} />
        {model.history.length > 20 && <p className="browser-empty">{`${String(model.history.length - 20)} earlier steps are in the transcript's history.`}</p>}
      </section>
      {shared && connected && <section className="browser-section" aria-label="Chrome tabs"><h4>{mixed ? "Chrome tabs" : "Tabs"}</h4><LivePanel threadId={threadId} model={model} status={status} canFocus={canFocus} /></section>}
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
          {chain.map((item) => <li key={item.id} className={`is-${item.state}`}>{mixed && <ModeTag mode={item.mode} />}{item.text}</li>)}
        </ol>
      )}
      {model.modes.includes("isolated") && <p className="browser-note">{mixed ? "Steps marked Isolated ran in a separate browser: no logins, on the agent's computer, closed when this turn ends, no screenshots from here." : "Isolated browser: no logins, on the agent's computer, closed when this turn ends. No screenshots from here."}</p>}
      {state === "you-driving" && <p className="browser-note">The agent's input on that tab is paused until you hand it back or stop for 30 seconds.</p>}
      {disconnected && <p className="browser-note">The agent was told Chrome is away; nothing switches to another browser on its own.</p>}
      {model.waiting !== undefined && !(open && narrow) && (
        <div className="browser-needs-you" role="group" aria-label="The agent needs you in Chrome">
          <p className="browser-reason">{model.waiting.reason}</p>
          {answerControls}
        </div>
      )}
      <div className="browser-buttons browser-card-actions">
        {focusable && <button type="button" className="browser-button" onClick={focus}>{mixed ? "Show Chrome tab" : "Show tab"}</button>}
        {viewable && <button type="button" className="browser-button" disabled={screenshot.busy} onClick={() => screenshot.take(target.targetId, target.title)}>{screenshot.busy ? "Capturing…" : mixed ? "Screenshot Chrome tab" : "Screenshot tab"}</button>}
        {threadId !== undefined && <button type="button" className="browser-button is-quiet" aria-expanded={open} aria-haspopup={narrow ? "dialog" : undefined} onClick={() => setOpen(!open)}>{open ? "Hide details" : "Details"}</button>}
      </div>
      {note !== null && <p className="browser-note" role="status">{note}</p>}
      {screenshot.error !== null && <p className="browser-note is-error" role="alert">{screenshot.error}</p>}
      {screenshot.shot !== null && <ScreenshotFigure shot={screenshot.shot} onClose={screenshot.clear} />}
      {open && !narrow && <div className="browser-details">{details}</div>}
      {open && narrow && (
        <div className="browser-sheet-backdrop" onClick={closeSheet}>
          <div ref={sheetRef} className="browser-sheet" role="dialog" aria-modal="true" aria-labelledby={sheetTitleId} tabIndex={-1} onClick={(event) => event.stopPropagation()}>
            <header className="browser-sheet-head">
              <strong id={sheetTitleId}>{`${where}: details`}</strong>
              <button type="button" className="icon-button" aria-label="Close details" onClick={closeSheet}><Icon name="close" size={16} /></button>
            </header>
            {model.waiting !== undefined && (
              <div className="browser-needs-you" role="group" aria-label="The agent needs you in Chrome">
                <p className="browser-reason is-full">{model.waiting.reason}</p>
                {answerControls}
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
        <HistoryList items={model.history} mixed={model.modes.includes("shared") && model.modes.includes("isolated")} />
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

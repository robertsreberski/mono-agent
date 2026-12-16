import { sharedBrowserToolKind, type SharedBrowserToolKind } from "../../src/browser-tools.js";
import { browserIntent, browserPrivateTokens } from "./browser-intent";

/**
 * Safe browser data for individual Activity rows and the chat session card.
 *
 * Everything here is read from the app-owned shared-browser tools' own calls:
 * the Browser tool's bounded structured result (schema 1), BrowserHandoff's
 * reason and outcome, BrowserStatus. Bash `agent-browser` calls are never
 * parsed into steps; they stay ordinary rows. Typed text never enters these
 * values: arguments are reduced to the action and its target kind before the
 * card sees them. A Browser call's optional `description` is never shown as
 * written: while the step runs, {@link browserIntent} may rebuild a purpose
 * from a fixed vocabulary.
 */

export type BrowserCallStatus = "running" | "complete" | "failed";
export type BrowserMode = "shared" | "isolated";

/** One shared-browser tool call, reduced to what the card may show. */
export interface BrowserCallView {
  readonly toolCallId: string;
  readonly tool: SharedBrowserToolKind;
  readonly status: BrowserCallStatus;
  /** Browser: the action. */
  readonly action?: string;
  /** Browser: the browser the agent asked for (shared unless it said isolated). */
  readonly browser?: BrowserMode;
  /** Browser open/tab_new: the host it is going to, while running. */
  readonly host?: string;
  /** Browser, while running: the agent's stated purpose, when it passed {@link browserIntent}. */
  readonly intent?: string;
  /** BrowserHandoff: the agent's request to the user, whole. */
  readonly reason?: string;
  /** BrowserHandoff: the tab the request is about, when the agent named one. */
  readonly targetId?: string;
  /** BrowserStatus: whether it found Chrome connected (absent when it failed or is still running). */
  readonly chromeConnected?: boolean;
  /** BrowserHandoff: how it ended. */
  readonly outcome?: "done" | "cancelled" | "timeout" | "ended";
  /** Browser: the validated structured result. */
  readonly step?: BrowserStepView;
  readonly executionMs?: number;
}

export interface BrowserStepView {
  readonly browser: BrowserMode;
  readonly action: string;
  readonly kind: "act" | "nav" | "read";
  readonly ok: boolean;
  readonly summary: string;
  readonly tab?: { readonly targetId?: string; readonly title: string; readonly host: string };
  readonly tabCount?: number;
  readonly platform?: string;
  readonly errorCode?: string;
}

export interface BrowserActivityData {
  readonly calls: readonly BrowserCallView[];
}

const string = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function hostOf(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.hostname : undefined;
  } catch {
    return undefined;
  }
}

/** Even a page title, summary or handoff reason can itself contain a URL. */
export const browserLabel = (value: string): string => value.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s<>“”]+/giu, url => hostOf(url) ?? "site");
export const browserHost = (value: string): string => hostOf(`https://${value}`) ?? "";

/** The Browser tool's schema-1 structured result, or nothing when it is not one. */
export function browserStep(value: unknown): BrowserStepView | undefined {
  const result = record(value);
  if (result?.schema !== 1 || (result.browser !== "shared" && result.browser !== "isolated") || typeof result.action !== "string"
    || typeof result.ok !== "boolean" || typeof result.summary !== "string") return undefined;
  const tab = record(result.tab);
  const kind = result.kind === "act" || result.kind === "nav" ? result.kind : "read";
  const error = record(result.error);
  return {
    browser: result.browser, action: result.action.slice(0, 32), kind, ok: result.ok, summary: browserLabel(result.summary.slice(0, 160)),
    ...(tab === undefined ? {} : { tab: {
      ...(typeof tab.targetId === "string" ? { targetId: tab.targetId.slice(0, 128) } : {}),
      title: browserLabel(string(tab.title, 160) ?? ""), host: browserHost(string(tab.host, 253) ?? ""),
    } }),
    ...(typeof result.tabCount === "number" && Number.isSafeInteger(result.tabCount) && result.tabCount >= 0 ? { tabCount: result.tabCount } : {}),
    ...(typeof result.platform === "string" ? { platform: result.platform.slice(0, 16) } : {}),
    ...(typeof error?.code === "string" ? { errorCode: error.code.slice(0, 64) } : {}),
  };
}

/** The first JSON object a small app-owned tool answered with (BrowserHandoff, BrowserStatus). */
function answerJson(result: unknown): Record<string, unknown> | undefined {
  const texts: string[] = [];
  if (typeof result === "string") texts.push(result);
  else if (Array.isArray(result)) for (const part of result) { const text = record(part)?.text; if (typeof text === "string") texts.push(text); }
  for (const text of texts) {
    if (text.length > 64_000) continue;
    try {
      const value = record(JSON.parse(text));
      if (value !== undefined) return value;
    } catch { /* not a JSON answer */ }
  }
  return undefined;
}

function handoffOutcome(result: unknown): BrowserCallView["outcome"] {
  const outcome = answerJson(result)?.outcome;
  return outcome === "done" || outcome === "cancelled" || outcome === "timeout" || outcome === "ended" ? outcome : undefined;
}

/**
 * A store tool call reduced to the card's view; `undefined` for anything that
 * is not a shared-browser tool. `private_` is what {@link browserPrivateTokens}
 * found in the same response; without it no purpose is shown.
 */
export function browserCallView(part: {
  readonly toolCallId?: unknown; readonly toolName?: unknown; readonly args?: unknown; readonly result?: unknown;
  readonly structuredResult?: unknown; readonly status?: unknown; readonly executionMs?: unknown;
}, private_?: ReadonlySet<string>): BrowserCallView | undefined {
  const tool = typeof part.toolName === "string" ? sharedBrowserToolKind(part.toolName) : undefined;
  if (tool === undefined || typeof part.toolCallId !== "string") return undefined;
  const status: BrowserCallStatus = part.status === "running" ? "running" : part.status === "failed" ? "failed" : "complete";
  const args = record(part.args) ?? {};
  const executionMs = typeof part.executionMs === "number" && Number.isFinite(part.executionMs) && part.executionMs >= 0 ? part.executionMs : undefined;
  const base = { toolCallId: part.toolCallId, tool, status, ...(executionMs === undefined ? {} : { executionMs }) };
  if (tool === "BrowserHandoff") {
    const outcome = handoffOutcome(part.result);
    return {
      ...base, ...(typeof args.reason === "string" ? { reason: browserLabel(args.reason.slice(0, 500)) } : {}), ...(outcome === undefined ? {} : { outcome }),
      ...(typeof args.targetId === "string" && args.targetId.length > 0 && args.targetId.length <= 128 ? { targetId: args.targetId } : {}),
    };
  }
  if (tool === "BrowserStatus") {
    const connected = status === "complete" ? answerJson(part.result)?.connected : undefined;
    return { ...base, ...(typeof connected === "boolean" ? { chromeConnected: connected } : {}) };
  }
  const step = browserStep(part.structuredResult);
  const host = hostOf(args.url);
  // A purpose explains work in progress; a settled step says what happened instead.
  const intent = status === "running" ? browserIntent(args.description, private_) : undefined;
  return {
    ...base,
    ...(typeof args.action === "string" ? { action: args.action.slice(0, 32) } : {}),
    browser: args.browser === "isolated" ? "isolated" : "shared",
    ...(host === undefined ? {} : { host }),
    ...(intent === undefined ? {} : { intent }),
    ...(step === undefined ? {} : { step }),
  };
}

interface FoldablePart { readonly type: string; readonly toolCallId?: unknown; readonly toolName?: unknown }

/** Reduce each browser call in place. Never move a step across prose or a steer. */
export function foldBrowserActivity<T extends FoldablePart>(
  parts: readonly T[],
  source: ReadonlyMap<string, Parameters<typeof browserCallView>[0] & { readonly argsTruncated?: unknown }>,
): Array<T | { readonly type: "data-browser-activity"; readonly data: BrowserActivityData }> {
  // Every value in this response, the running step's own included.
  const private_ = browserPrivateTokens([...source.values(), ...parts.filter(part => typeof part.toolCallId !== "string" || !source.has(part.toolCallId))]);
  return parts.map(part => {
    if (part.type !== "tool-call" || typeof part.toolCallId !== "string") return part;
    const view = browserCallView(source.get(part.toolCallId) ?? part, private_);
    return view ? { type: "data-browser-activity", data: { calls: [view] } } : part;
  });
}

/** Labels for the OS the extension reports. */
const PLATFORM: Readonly<Record<string, string>> = { mac: "Mac", win: "Windows", linux: "Linux", cros: "ChromeOS" };

export function chromeLabel(platform: string | null | undefined): string {
  const name = platform === null || platform === undefined ? undefined : PLATFORM[platform];
  return name === undefined ? "Chrome" : `Chrome on ${name}`;
}

/** Plain text for the Browser tool's error codes, as the user reads them. */
export const BROWSER_FAILURE_TEXT: Readonly<Record<string, string>> = {
  shared_chrome_unavailable: "Chrome isn't connected",
  shared_chrome_disconnected: "Chrome disconnected",
  shared_browser_revoked: "The turn's access ended",
  user_driving: "paused while you drive",
  stale_ref: "refused: out-of-date page reference",
  target_changed: "refused: a different tab was active",
  password_field_requires_user: "Left a password or code field for you",
  isolated_blocked_by_policy: "not allowed by this agent's sandbox",
  sandbox_blocks_url: "address not allowed by this agent's sandbox",
  sandbox_unavailable: "the sandbox could not run the browser",
  browser_command_missing: "agent-browser is not installed",
  browser_timeout: "timed out",
  browser_cancelled: "cancelled",
  invalid_browser_action: "invalid step",
  invalid_browser_url: "invalid address",
};

export function failureText(code: string | undefined): string {
  return (code === undefined ? undefined : BROWSER_FAILURE_TEXT[code]) ?? "failed";
}

/** Failures that say everything by themselves, without the step they stopped. */
const STANDALONE_FAILURES = new Set(["shared_chrome_unavailable", "shared_chrome_disconnected", "shared_browser_revoked", "password_field_requires_user"]);

const RUNNING_VERB: Readonly<Record<string, string>> = {
  open: "Opening", tab_new: "Opening a tab", back: "Going back", forward: "Going forward", reload: "Reloading", tabs: "Listing tabs",
  tab_select: "Switching tabs", snapshot: "Reading the page", read: "Reading the page", get_text: "Reading", wait: "Waiting",
  screenshot: "Taking a screenshot", click: "Clicking", fill: "Filling a field", type: "Typing", select: "Selecting", check: "Checking",
  uncheck: "Unchecking", press: "Pressing a key", scroll: "Scrolling",
};

/** A step named by its action alone, for a call whose outcome the console never received. */
const ACTION_LABEL: Readonly<Record<string, string>> = {
  open: "Open a page", tab_new: "Open a tab", back: "Go back", forward: "Go forward", reload: "Reload", tabs: "List tabs",
  tab_select: "Switch tabs", snapshot: "Read the page", read: "Read the page text", get_text: "Read an element", wait: "Wait",
  screenshot: "Take a screenshot", click: "Click", fill: "Fill a field", type: "Type into a field", select: "Select an option",
  check: "Check a box", uncheck: "Uncheck a box", press: "Press a key", scroll: "Scroll",
};

/** One line of the card's history. */
export interface BrowserHistoryItem {
  readonly id: string;
  readonly text: string;
  readonly state: "running" | "done" | "failed" | "waiting";
  readonly kind: "act" | "nav" | "read" | "handoff";
  readonly mode?: BrowserMode;
  /** The agent kept an image of the page in the conversation (its own screenshot). */
  readonly agentScreenshot?: boolean;
  /** A step with no outcome, named by its action alone, for a row whose tag already says how it ended. */
  readonly action?: string;
}

/** What the card says, derived from the calls alone (live details add to it). */
export interface BrowserCardModel {
  readonly modes: readonly BrowserMode[];
  readonly platform?: string;
  readonly tabCount?: number;
  readonly history: readonly BrowserHistoryItem[];
  /** The waiting BrowserHandoff, while the turn runs, with the tab it names (if any). */
  readonly waiting?: { readonly toolCallId: string; readonly reason: string; readonly targetId?: string };
  /** The tab the agent acted on last, when shared Chrome named it. */
  readonly lastTab?: { readonly targetId: string; readonly title: string; readonly host: string };
  readonly running: boolean;
  readonly failedCount: number;
  readonly readCount: number;
}

export function browserCardModel(data: BrowserActivityData, messageRunning: boolean): BrowserCardModel {
  const modes = new Set<BrowserMode>();
  const history: BrowserHistoryItem[] = [];
  let platform: string | undefined;
  let tabCount: number | undefined;
  let lastTab: BrowserCardModel["lastTab"];
  let waiting: BrowserCardModel["waiting"];
  let failedCount = 0;
  let readCount = 0;
  for (const call of data.calls) {
    // A call left running by a turn that ended never finished: not "working".
    const status: BrowserCallStatus = call.status === "running" && !messageRunning ? "failed" : call.status;
    if (call.tool === "BrowserStatus") {
      // A status check is a step like any other: running, failed, or what it found.
      if (status === "running") {
        history.push({ id: call.toolCallId, text: "Checking Chrome…", state: "running", kind: "read" });
      } else if (status === "failed" || call.chromeConnected === undefined) {
        failedCount += 1;
        history.push({ id: call.toolCallId, text: "Couldn't check Chrome", state: "failed", kind: "read" });
      } else if (!call.chromeConnected) {
        failedCount += 1;
        history.push({ id: call.toolCallId, text: "Checked Chrome: not connected", state: "failed", kind: "read" });
      } else {
        readCount += 1;
        history.push({ id: call.toolCallId, text: "Checked Chrome", state: "done", kind: "read" });
      }
      continue;
    }
    if (call.tool === "BrowserHandoff") {
      modes.add("shared");
      const reason = call.reason ?? "";
      if (status === "running") {
        waiting = { toolCallId: call.toolCallId, reason, ...(call.targetId === undefined ? {} : { targetId: call.targetId }) };
        history.push({ id: call.toolCallId, text: "Waiting for you", state: "waiting", kind: "handoff" });
        continue;
      }
      const text = call.outcome === "done" ? "You finished" : call.outcome === "cancelled" ? "You cancelled"
        : call.outcome === "timeout" ? "No answer in 10 minutes" : call.outcome === "ended" ? "Stopped waiting" : "Asked for you";
      history.push({ id: call.toolCallId, text, state: call.outcome === "done" ? "done" : "failed", kind: "handoff" });
      if (call.outcome !== "done") failedCount += 1;
      continue;
    }
    const step = call.step;
    const mode = step?.browser ?? call.browser ?? "shared";
    if (step?.ok === true || status === "running") modes.add(mode);
    if (step?.platform !== undefined && mode === "shared") platform = step.platform;
    if (step?.tabCount !== undefined && mode === "shared") tabCount = step.tabCount;
    if (step?.ok === true && mode === "shared" && step.tab?.targetId !== undefined) {
      lastTab = { targetId: step.tab.targetId, title: step.tab.title, host: step.tab.host };
    }
    if (status === "running") {
      const verb = RUNNING_VERB[call.action ?? ""] ?? "Working";
      const text = call.intent !== undefined ? `${call.intent}…` : call.host === undefined ? `${verb}…` : `${verb} ${call.host}…`;
      history.push({ id: call.toolCallId, text, state: "running", kind: "act", mode });
      continue;
    }
    if (step === undefined) {
      // No outcome reached the console: say only what the call itself shows.
      const label = ACTION_LABEL[call.action ?? ""] ?? "A browser step";
      failedCount += status === "failed" ? 1 : 0;
      const text = call.status === "running" ? `${label}: didn't finish` : status === "failed" ? `${label}: failed` : `${label}: finished`;
      history.push({ id: call.toolCallId, text, state: status === "failed" ? "failed" : "done", kind: "act", mode, ...(status === "failed" ? { action: label } : {}) });
      continue;
    }
    if (!step.ok) {
      failedCount += 1;
      const text = step.errorCode !== undefined && STANDALONE_FAILURES.has(step.errorCode) ? failureText(step.errorCode) : `${step.summary}: ${failureText(step.errorCode)}`;
      history.push({ id: call.toolCallId, text, state: "failed", kind: step.kind, mode });
      continue;
    }
    if (step.kind === "read") readCount += 1;
    history.push({
      id: call.toolCallId, text: step.summary, state: "done", kind: step.kind, mode,
      ...(step.action === "screenshot" ? { agentScreenshot: true } : {}),
    });
  }
  const running = messageRunning && data.calls.some((call) => call.status === "running");
  return {
    modes: [...modes], history, running, failedCount, readCount,
    ...(platform === undefined ? {} : { platform }),
    ...(tabCount === undefined ? {} : { tabCount }),
    ...(waiting === undefined ? {} : { waiting }),
    ...(lastTab === undefined ? {} : { lastTab }),
  };
}

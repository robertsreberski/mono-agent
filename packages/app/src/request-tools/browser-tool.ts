import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { networkPolicyAllowsUrl } from "@mono-agent/turn/host/sandbox";

import { splitRequestScopedModelText } from "../mcp/request-scoped-mcp.js";
import {
  ACTING, BROWSER_ERROR_TEXT, BrowserActionError, browserCommands, browserSummary, cleanLabel, hostOf, NAVIGATING, REF_ACTIONS, stepKind,
  validateBrowserInput,
  type BrowserInput, type BrowserKind, type BrowserStepResult, type RefInfo,
} from "./browser-actions.js";
import { BrowserCliSession, type BrowserBatchStep, type BrowserCliOptions } from "./browser-cli.js";

/** The shared-Chrome capability this turn holds (from `createWebSharedBrowserClient`). */
export interface SharedChromeAccess {
  readonly endpoint: string;
  describe(): Promise<Record<string, unknown>>;
}

export interface BrowserToolOptions {
  readonly shared: SharedChromeAccess | undefined;
  /** Why shared Chrome is unavailable this turn, when it is. */
  readonly unavailableReason?: string;
  readonly cli: BrowserCliOptions;
  readonly turnSignal: AbortSignal;
  /** Test seam: one step's time limit. */
  readonly stepTimeoutMs?: number;
}

interface CallToolResult {
  readonly content: Array<{ readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly data: string; readonly mimeType: string }>;
  readonly structuredContent: BrowserStepResult & { readonly platform?: string };
  readonly isError?: true;
}

/** The refs of the latest snapshot, bound to the page and tab it was taken on. */
interface RefBook {
  readonly refs: ReadonlyMap<string, RefInfo>;
  readonly url: string;
  readonly targetId?: string;
}

interface TabView { readonly targetId: string; readonly title: string; readonly url: string; readonly userDriving: boolean; readonly active: boolean }

const STEP_TIMEOUT_MS = 30_000;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_TEXT = 500;

/**
 * The `Browser` tool for one turn: typed actions run through agent-browser in
 * the turn's sandbox, on shared Chrome (this conversation's tab group in the
 * user's Chrome) or, only when asked, an isolated browser. Steps run one at a
 * time. Each answer carries a bounded structured result for the console's
 * activity card: a readable outcome that never includes typed text.
 */
export function createBrowserTool(options: BrowserToolOptions): { readonly call: (input: BrowserInput, signal?: AbortSignal) => Promise<CallToolResult>; readonly close: () => Promise<void> } {
  const sessions = new Map<BrowserKind, Promise<BrowserCliSession>>();
  const books = new Map<BrowserKind, RefBook>();
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  /** Everything typed this turn, so no later error can echo it back either. */
  const typed = new Set<string>();
  const timeoutMs = options.stepTimeoutMs ?? STEP_TIMEOUT_MS;

  const sessionFor = (kind: BrowserKind): Promise<BrowserCliSession> => {
    let session = sessions.get(kind);
    if (session === undefined) {
      session = BrowserCliSession.create(kind, options.cli, kind === "shared" ? options.shared?.endpoint : undefined);
      sessions.set(kind, session);
      session.catch(() => { if (sessions.get(kind) === session) sessions.delete(kind); });
    }
    return session;
  };

  const describe = async (): Promise<{ readonly connected: boolean; readonly platform?: string; readonly tabs: TabView[] }> => {
    let raw: Record<string, unknown>;
    try {
      raw = await options.shared!.describe();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      throw new BrowserActionError(code === "shared_browser_revoked" ? "shared_browser_revoked" : "shared_chrome_disconnected", "Shared Chrome did not answer.");
    }
    const tabs = Array.isArray(raw.tabs) ? raw.tabs.flatMap((tab): TabView[] => {
      const record = typeof tab === "object" && tab !== null ? tab as Record<string, unknown> : {};
      return typeof record.targetId === "string" ? [{
        targetId: record.targetId, title: typeof record.title === "string" ? record.title : "", url: typeof record.url === "string" ? record.url : "",
        userDriving: record.userDriving === true, active: record.active === true,
      }] : [];
    }) : [];
    return { connected: raw.connected === true, ...(typeof raw.platform === "string" ? { platform: raw.platform } : {}), tabs };
  };

  const run = async (input: BrowserInput, signal: AbortSignal | undefined): Promise<CallToolResult> => {
    const kind: BrowserKind = input.browser ?? "shared";
    const fail = (code: string, detail?: string, extra: { readonly platform?: string } = {}): CallToolResult => {
      const text = [BROWSER_ERROR_TEXT[code] ?? "The browser step failed.", ...(detail === undefined ? [] : [redact(detail, typed).slice(0, MAX_ERROR_TEXT)])].join(" ");
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: code, message: text }) }],
        structuredContent: {
          schema: 1, browser: kind, action: input.action, kind: stepKind(input.action), ok: false, summary: failedSummary(input), error: { code },
          ...(extra.platform === undefined ? {} : { platform: extra.platform }),
        },
      };
    };
    let platform: string | undefined;
    try {
      validateBrowserInput(input);
      for (const value of [...(input.action === "fill" || input.action === "type" ? [input.text] : []), ...(input.values ?? [])]) {
        if (value !== undefined && value.length >= 2 && typed.size < 256) typed.add(value);
      }
      const action = REF_ACTIONS.has(input.action) && input.ref !== undefined && !input.ref.startsWith("@") ? { ...input, ref: `@${input.ref}` } : input;
      if (closed || options.turnSignal.aborted) throw new BrowserActionError("shared_browser_revoked", "This turn has ended.");
      if (kind === "shared" && options.shared === undefined) {
        throw new BrowserActionError("shared_chrome_unavailable", `Reason: ${options.unavailableReason ?? "shared_browser_unavailable"}.`);
      }
      if (kind === "isolated") checkIsolatedNetwork(options.cli, action);
      const session = await sessionFor(kind);
      const book = books.get(kind);

      // Before acting: the user is not driving the tab, the snapshot still
      // describes the page and tab the agent is on, and a field that takes a
      // secret is left to the user. Script-implemented actions (fill, select)
      // are covered here, not only the relay's input pause.
      let element: RefInfo | undefined;
      if (kind === "shared" && (ACTING.has(action.action) || REF_ACTIONS.has(action.action) || NAVIGATING.has(action.action))) {
        const view = await describe();
        platform = view.platform;
        if (!view.connected) throw new BrowserActionError("shared_chrome_disconnected", "");
        const here = view.tabs.find((tab) => tab.targetId === book?.targetId) ?? view.tabs.find((tab) => tab.active);
        if (REF_ACTIONS.has(action.action) && book?.targetId !== undefined && !view.tabs.some((tab) => tab.targetId === book.targetId && tab.active)) {
          books.delete(kind);
          throw new BrowserActionError("target_changed", "");
        }
        if ((ACTING.has(action.action) || (NAVIGATING.has(action.action) && action.action !== "tab_new" && action.action !== "tab_select")) && here?.userDriving === true) {
          throw new BrowserActionError("user_driving", "");
        }
      }
      if (REF_ACTIONS.has(action.action)) {
        element = book?.refs.get(action.ref!.slice(1));
        if (book === undefined || element === undefined) throw new BrowserActionError("stale_ref", "");
        const secret = action.action === "fill" || action.action === "type";
        const checks = await session.run([["get", "url"], ...(secret ? [["get", "attr", action.ref!, "type"], ["get", "attr", action.ref!, "autocomplete"]] : [])], { ...(signal === undefined ? {} : { signal }), timeoutMs });
        if (checks[0]?.ok !== true || checks[0].result?.url !== book.url) {
          books.delete(kind);
          throw new BrowserActionError("stale_ref", "");
        }
        if (secret) {
          const type = String(checks[1]?.result?.value ?? "").toLowerCase();
          const autocomplete = String(checks[2]?.result?.value ?? "").toLowerCase();
          if (type === "password" || /(?:^|\s)(?:one-time-code|current-password|new-password)(?:\s|$)/u.test(autocomplete)) {
            throw new BrowserActionError("password_field_requires_user", "");
          }
        }
      }

      const screenshotPath = action.action === "screenshot" ? join(session.dir, `shot-${String(Date.now())}.png`) : undefined;
      const tail = action.action === "tabs" || action.action === "screenshot" ? [] : [["get", "url"], ["get", "title"]];
      const steps = await session.run([...browserCommands(action, screenshotPath), ...tail], { ...(signal === undefined ? {} : { signal }), timeoutMs });
      const main = steps[0];
      if (main?.ok !== true) {
        if (NAVIGATING.has(action.action)) books.delete(kind);
        const code = kind === "shared" ? await classifySharedFailure(describe) : "browser_action_failed";
        throw new BrowserActionError(code, main?.error ?? "");
      }
      const url = stringOf(steps.at(-2)?.result?.url) ?? stringOf(main.result?.url) ?? "";
      const title = stringOf(steps.at(-1)?.result?.title) ?? stringOf(main.result?.title) ?? "";

      // Refs: a snapshot binds them to this page and tab; moving anywhere drops them.
      if (action.action === "snapshot") {
        const refs = new Map<string, RefInfo>();
        const raw = main.result?.refs;
        if (typeof raw === "object" && raw !== null) {
          for (const [ref, info] of Object.entries(raw as Record<string, unknown>)) {
            const record = typeof info === "object" && info !== null ? info as Record<string, unknown> : {};
            refs.set(ref, { role: typeof record.role === "string" ? record.role : "", name: typeof record.name === "string" ? record.name : "" });
          }
        }
        let targetId: string | undefined;
        if (kind === "shared") {
          const view = await describe().catch(() => undefined);
          platform = view?.platform ?? platform;
          targetId = view?.tabs.find((tab) => tab.active)?.targetId;
        }
        books.set(kind, { refs, url, ...(targetId === undefined ? {} : { targetId }) });
      } else if (NAVIGATING.has(action.action) || (ACTING.has(action.action) && url !== book?.url)) {
        books.delete(kind);
      }

      let tab: BrowserStepResult["tab"];
      let tabCount: number | undefined;
      if (kind === "shared" && action.action !== "screenshot") {
        const view = await describe().catch(() => undefined);
        platform = view?.platform ?? platform;
        const active = view?.tabs.find((candidate) => candidate.active);
        if (active !== undefined) tab = { targetId: active.targetId, title: cleanLabel(active.title, 120), host: hostOf(active.url) };
        tabCount = view?.tabs.length;
      } else if (url.length > 0 || title.length > 0) {
        tab = { title: cleanLabel(title, 120), host: hostOf(url) };
      }
      if (action.action === "tabs") {
        const listed = Array.isArray(main.result?.tabs) ? main.result.tabs : [];
        tabCount = kind === "shared" ? tabCount ?? listed.length : listed.length;
      }
      const structured: BrowserStepResult & { readonly platform?: string } = {
        schema: 1, browser: kind, action: action.action, kind: stepKind(action.action), ok: true,
        summary: browserSummary(action, {
          ...(element === undefined ? {} : { element }),
          title: tab?.title ?? cleanLabel(title, 120), host: tab?.host ?? hostOf(url),
          ...(tabCount === undefined ? {} : { tabCount }),
        }),
        ...(tab === undefined ? {} : { tab }),
        ...(tabCount === undefined ? {} : { tabCount }),
        ...(platform === undefined ? {} : { platform }),
      };
      return { content: await modelContent(action, main, url, title, screenshotPath, structured.summary), structuredContent: structured };
    } catch (error) {
      if (error instanceof BrowserActionError) return fail(error.code, error.message.length > 0 ? error.message : undefined, platform === undefined ? {} : { platform });
      return fail("browser_action_failed");
    }
  };

  return {
    call: (input, signal) => {
      const next = queue.then(() => run(input, signal === undefined ? options.turnSignal : AbortSignal.any([signal, options.turnSignal])));
      queue = next.catch(() => undefined);
      return next;
    },
    close: async () => {
      closed = true;
      await queue.catch(() => undefined);
      const all = [...sessions.values()];
      sessions.clear();
      await Promise.all(all.map(async (session) => { await (await session.catch(() => undefined))?.close(); }));
    },
  };
}

function checkIsolatedNetwork(cli: BrowserCliOptions, input: BrowserInput): void {
  const policy = cli.sandboxPolicy;
  if (policy === undefined || policy.mode === "off") return;
  if (policy.network.mode === "none" || policy.network.mode === "localhost") {
    throw new BrowserActionError("isolated_blocked_by_policy", "");
  }
  if (input.url !== undefined && !networkPolicyAllowsUrl(policy, input.url)) throw new BrowserActionError("sandbox_blocks_url", "");
}

async function classifySharedFailure(describe: () => Promise<{ readonly connected: boolean; readonly tabs: readonly TabView[] }>): Promise<string> {
  try {
    const view = await describe();
    if (!view.connected) return "shared_chrome_disconnected";
    if (view.tabs.find((tab) => tab.active)?.userDriving === true) return "user_driving";
    return "browser_action_failed";
  } catch (error) {
    return error instanceof BrowserActionError ? error.code : "browser_action_failed";
  }
}

/** What a failed step reads as: the action, never its values. */
function failedSummary(input: BrowserInput): string {
  const verbs: Record<BrowserInput["action"], string> = {
    open: "Open a page", tab_new: "Open a tab", back: "Go back", forward: "Go forward", reload: "Reload", tabs: "List tabs",
    tab_select: "Switch tabs", snapshot: "Read the page", read: "Read the page text", get_text: "Read an element", wait: "Wait",
    screenshot: "Take a screenshot", click: "Click", fill: "Fill a field", type: "Type into a field", select: "Select an option",
    check: "Check a box", uncheck: "Uncheck a box", press: "Press a key", scroll: "Scroll",
  };
  return verbs[input.action];
}

/** Text the agent typed this turn never comes back in an error. */
function redact(text: string, typed: ReadonlySet<string>): string {
  let result = text;
  for (const value of [...typed].sort((left, right) => right.length - left.length)) result = result.split(value).join("[typed text]");
  return result;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

async function modelContent(
  input: BrowserInput, step: BrowserBatchStep, url: string, title: string, screenshotPath: string | undefined, summary: string,
): Promise<CallToolResult["content"]> {
  const result = step.result ?? {};
  const header = JSON.stringify({ ok: true, summary, ...(url.length > 0 ? { url } : {}), ...(title.length > 0 ? { title } : {}) });
  switch (input.action) {
    case "snapshot":
      return splitRequestScopedModelText(`${header}\n${typeof result.snapshot === "string" ? result.snapshot : ""}`);
    case "read":
      return splitRequestScopedModelText(`${header}\n${typeof result.content === "string" ? result.content : ""}`);
    case "get_text":
      return splitRequestScopedModelText(`${header}\n${typeof result.text === "string" ? result.text : ""}`);
    case "tabs": {
      const tabs = Array.isArray(result.tabs) ? result.tabs.map((tab) => {
        const record = typeof tab === "object" && tab !== null ? tab as Record<string, unknown> : {};
        return { tab: record.tabId, title: record.title, url: record.url, active: record.active };
      }) : [];
      return splitRequestScopedModelText(JSON.stringify({ ok: true, summary, tabs }));
    }
    case "screenshot": {
      try {
        const image = await readFile(screenshotPath!);
        if (image.length > MAX_SCREENSHOT_BYTES) return [{ type: "text", text: JSON.stringify({ ok: false, error: "screenshot_too_large" }) }];
        return [{ type: "text", text: header }, { type: "image", data: image.toString("base64"), mimeType: "image/png" }];
      } finally {
        await rm(screenshotPath!, { force: true }).catch(() => undefined);
      }
    }
    default:
      return [{ type: "text", text: header }];
  }
}

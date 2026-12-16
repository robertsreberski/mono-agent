import * as z from "zod/v4";

/**
 * The `Browser` tool's typed actions: validation, the agent-browser commands
 * each one becomes, and the readable outcome the console shows.
 *
 * Every model-supplied value travels as one element of a JSON command array
 * on agent-browser's stdin (`batch`), never as a command-line argument, so a
 * value that looks like a flag (`--cdp …`, `-h`) is only ever text. There are
 * no CSS selectors, no `eval`, no cookies or state, no uploads or downloads:
 * the agent acts on refs from its latest snapshot.
 */

export const BROWSER_ACTIONS = [
  "open", "tab_new", "back", "forward", "reload", "tabs", "tab_select",
  "snapshot", "read", "get_text", "wait", "screenshot",
  "click", "fill", "type", "select", "check", "uncheck", "press", "scroll",
] as const;
export type BrowserAction = typeof BROWSER_ACTIONS[number];
export type BrowserKind = "shared" | "isolated";

/** How a step reads in the activity card: it changed something, moved somewhere, or only looked. */
export type BrowserStepKind = "act" | "nav" | "read";

const REF = /^@?e\d{1,5}$/u;
const TAB = /^t\d{1,3}$/u;
const NAMED_KEYS = new Set([
  "Enter", "Tab", "Escape", "Backspace", "Delete", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", ...Array.from({ length: 12 }, (_, index) => `F${String(index + 1)}`),
]);
const KEY = /^(?:(?:Control|Shift|Alt|Meta)\+){0,3}(?:[A-Za-z0-9]|Enter|Tab|Escape|Backspace|Delete|Space|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|F(?:[1-9]|1[0-2]))$/u;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

/**
 * The longest `description` the tool accepts. It is display text for the
 * console's Activity row and nothing else: it never reaches agent-browser, a
 * summary or the model's answer, and the console shows it only after its own
 * checks (see the web console's `browserIntent`).
 */
const BROWSER_DESCRIPTION_MAX = 100;

export const BROWSER_INPUT_SCHEMA = z.object({
  action: z.enum(BROWSER_ACTIONS).describe(
    "open: go to url in the current tab. tab_new: open a tab (optionally at url). back/forward/reload. tabs: list tabs. tab_select: switch to tab (t1, t2…). "
    + "snapshot: the page's accessibility tree with refs (@e1…); take one before acting and again after the page changes. read: the page as text. get_text: one element's text. "
    + "wait: for ref, text, load state or ms. screenshot: an image of the page for you (kept in this conversation like any tool image). "
    + "click/check/uncheck: a ref. fill (replace) / type (append): text into a ref. select: option values of a ref. press: a key such as Enter or Control+a. scroll: up/down/left/right.",
  ),
  browser: z.enum(["shared", "isolated"]).optional().describe(
    "Must match the authorized turn. Specify the offered mode. Never change modes on failure.",
  ),
  url: z.string().max(2048).optional().describe("http(s) URL for open, tab_new."),
  ref: z.string().max(8).optional().describe("Element ref from your latest snapshot, such as @e3."),
  text: z.string().max(4000).optional().describe("Text for fill/type, or the text to wait for."),
  values: z.array(z.string().min(1).max(200)).min(1).max(10).optional().describe("Option values for select."),
  key: z.string().max(40).optional().describe("Key for press."),
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  pixels: z.number().int().min(1).max(10_000).optional(),
  tab: z.string().max(4).optional().describe("Tab id from tabs, such as t2."),
  ms: z.number().int().min(1).max(30_000).optional().describe("Milliseconds to wait (last resort)."),
  load: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
  interactive: z.boolean().optional().describe("snapshot: only interactive elements (default true)."),
  description: z.string().max(BROWSER_DESCRIPTION_MAX).optional().describe(
    "Optional, any action: why you are taking this step, as a short present-participle phrase in plain everyday words "
    + "(at most eight), such as \"Checking delivery options\" or \"Opening the order history\". Describe the purpose, never the arguments: "
    + "no typed text, chosen values, URLs, names, numbers, codes or other personal details. Shown to the user only while the step runs, "
    + "and only when it passes the console's checks; never sent to the browser.",
  ),
}).strict();

export type BrowserInput = z.infer<typeof BROWSER_INPUT_SCHEMA>;

/** Which fields each action takes (`action`, `browser` and `description` always allowed). */
const FIELDS: Readonly<Record<BrowserAction, { readonly required: readonly (keyof BrowserInput)[]; readonly optional?: readonly (keyof BrowserInput)[] }>> = {
  open: { required: ["url"] },
  tab_new: { required: [], optional: ["url"] },
  back: { required: [] },
  forward: { required: [] },
  reload: { required: [] },
  tabs: { required: [] },
  tab_select: { required: ["tab"] },
  snapshot: { required: [], optional: ["interactive"] },
  read: { required: [] },
  get_text: { required: ["ref"] },
  wait: { required: [], optional: ["ref", "text", "ms", "load"] },
  screenshot: { required: [] },
  click: { required: ["ref"] },
  fill: { required: ["ref", "text"] },
  type: { required: ["ref", "text"] },
  select: { required: ["ref", "values"] },
  check: { required: ["ref"] },
  uncheck: { required: ["ref"] },
  press: { required: ["key"] },
  scroll: { required: ["direction"], optional: ["pixels"] },
};

/** Actions that change the page or the tab (paused while the user drives, D4). */
export const ACTING: ReadonlySet<BrowserAction> = new Set(["click", "fill", "type", "select", "check", "uncheck", "press", "scroll"]);
/** Actions that move the agent somewhere else: every ref from before is stale afterwards. */
export const NAVIGATING: ReadonlySet<BrowserAction> = new Set(["open", "tab_new", "back", "forward", "reload", "tab_select"]);
/** Actions that act on a ref and so need a fresh snapshot of the same page. */
export const REF_ACTIONS: ReadonlySet<BrowserAction> = new Set(["click", "fill", "type", "select", "check", "uncheck", "get_text"]);

export class BrowserActionError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "BrowserActionError";
  }
}

/** Validate the combination of fields for the action; values are already schema-bounded. */
export function validateBrowserInput(input: BrowserInput): BrowserInput {
  const spec = FIELDS[input.action];
  const allowed = new Set<string>(["action", "browser", "description", ...spec.required, ...(spec.optional ?? [])]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new BrowserActionError("invalid_browser_action", `${input.action} does not take ${key}.`);
  }
  for (const key of spec.required) {
    if (input[key] === undefined) throw new BrowserActionError("invalid_browser_action", `${input.action} needs ${key}.`);
  }
  if (input.url !== undefined) checkUrl(input.url);
  if (input.ref !== undefined && !REF.test(input.ref)) throw new BrowserActionError("invalid_browser_action", "ref must look like @e3, from your latest snapshot.");
  if (input.tab !== undefined && !TAB.test(input.tab)) throw new BrowserActionError("invalid_browser_action", "tab must look like t2, from tabs.");
  if (input.key !== undefined && !KEY.test(input.key)) throw new BrowserActionError("invalid_browser_action", "key must be a named key (Enter, Tab, ArrowDown…), a letter or digit, optionally with Control+, Shift+, Alt+ or Meta+.");
  for (const value of [input.text, ...(input.values ?? [])]) {
    if (value !== undefined && CONTROL.test(value)) throw new BrowserActionError("invalid_browser_action", "Text must not contain control characters.");
  }
  if (input.action === "wait") {
    const modes = [input.ref, input.text, input.ms, input.load].filter((value) => value !== undefined).length;
    if (modes !== 1) throw new BrowserActionError("invalid_browser_action", "wait takes exactly one of ref, text, ms or load.");
  }
  return input.ref === undefined ? input : { ...input, ref: input.ref.startsWith("@") ? input.ref : `@${input.ref}` };
}

/** A Browser call without its display-only `description`. */
export type BrowserStepInput = Omit<BrowserInput, "description">;

/**
 * The step a call asks for: the same fields, without the display-only
 * `description`, so nothing that runs the step can read it.
 */
export function browserStepInput(input: BrowserInput): BrowserStepInput {
  const { description: _description, ...step } = input;
  return step;
}

function checkUrl(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch { throw new BrowserActionError("invalid_browser_url", "url must be an absolute http(s) URL."); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
    throw new BrowserActionError("invalid_browser_url", "url must be an http(s) URL without credentials.");
  }
}

/** The agent-browser commands (one JSON array each) that perform the action. */
export function browserCommands(input: BrowserStepInput, screenshotPath?: string): string[][] {
  switch (input.action) {
    case "open": return [["open", input.url!]];
    case "tab_new": return [input.url === undefined ? ["tab", "new"] : ["tab", "new", input.url]];
    case "back": return [["back"]];
    case "forward": return [["forward"]];
    case "reload": return [["reload"]];
    case "tabs": return [["tab", "list"]];
    case "tab_select": return [["tab", input.tab!]];
    case "snapshot": return [input.interactive === false ? ["snapshot"] : ["snapshot", "-i"]];
    case "read": return [["read"]];
    case "get_text": return [["get", "text", input.ref!]];
    case "wait":
      return [input.ref !== undefined ? ["wait", input.ref]
        : input.text !== undefined ? ["wait", "--text", input.text]
          : input.load !== undefined ? ["wait", "--load", input.load]
            : ["wait", String(input.ms)]];
    case "screenshot":
      if (screenshotPath === undefined) throw new BrowserActionError("browser_unavailable", "No place to write the screenshot.");
      return [["screenshot", screenshotPath]];
    case "click": return [["click", input.ref!]];
    case "fill": return [["fill", input.ref!, input.text!]];
    case "type": return [["type", input.ref!, input.text!]];
    case "select": return [["select", input.ref!, ...input.values!]];
    case "check": return [["check", input.ref!]];
    case "uncheck": return [["uncheck", input.ref!]];
    case "press": return [["press", input.key!]];
    case "scroll": return [["scroll", input.direction!, String(input.pixels ?? 600)]];
  }
}

export function stepKind(action: BrowserAction): BrowserStepKind {
  return ACTING.has(action) ? "act" : NAVIGATING.has(action) ? "nav" : "read";
}

/** Element role and accessible name from a snapshot's refs, as agent-browser reports them. */
export interface RefInfo { readonly role: string; readonly name: string }

/** Page-supplied text made safe to show: no control or bidi characters, collapsed, bounded. */
export function cleanLabel(value: unknown, max = 60): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/** The host of a URL, or "" when it has none worth showing. Never a path or query. */
export function hostOf(url: unknown): string {
  if (typeof url !== "string") return "";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.hostname : "";
  } catch {
    return "";
  }
}

const quoted = (value: string): string => `“${value}”`;

/**
 * The readable outcome of a successful step, built from the action, the
 * element's role and name from the snapshot, and the page title. Never the
 * text the agent typed or the values it chose.
 */
export function browserSummary(input: BrowserStepInput, context: { readonly element?: RefInfo; readonly title?: string; readonly host?: string; readonly tabCount?: number }): string {
  const name = cleanLabel(context.element?.name);
  const role = cleanLabel(context.element?.role, 30) || "element";
  const target = name.length > 0 ? quoted(name) : `a ${role}`;
  const page = cleanLabel(context.title, 80);
  const where = page.length > 0 ? quoted(page) : context.host !== undefined && context.host.length > 0 ? context.host : "a page";
  switch (input.action) {
    case "open": return `Opened ${where}`;
    case "tab_new": return input.url === undefined ? "Opened a new tab" : `Opened ${where} in a new tab`;
    case "back": return "Went back";
    case "forward": return "Went forward";
    case "reload": return "Reloaded the page";
    case "tabs": return context.tabCount === undefined ? "Listed the tabs" : `Listed ${String(context.tabCount)} ${context.tabCount === 1 ? "tab" : "tabs"}`;
    case "tab_select": return `Switched to ${where}`;
    case "snapshot": return "Read the page";
    case "read": return "Read the page text";
    case "get_text": return `Read ${target}`;
    case "wait": return input.ms !== undefined ? "Waited" : input.load !== undefined ? "Waited for the page to load" : input.ref !== undefined ? `Waited for ${target}` : "Waited for text to appear";
    case "screenshot": return "Took a screenshot";
    case "click": return `Clicked ${target}`;
    case "fill": return `Filled ${target}`;
    case "type": return `Typed into ${target}`;
    case "select": return `Selected an option in ${target}`;
    case "check": return `Checked ${target}`;
    case "uncheck": return `Unchecked ${target}`;
    case "press": return NAMED_KEYS.has(input.key ?? "") ? `Pressed ${input.key!}` : "Pressed a key";
    case "scroll": return `Scrolled ${input.direction!}`;
  }
}

/** The structured result the console's activity card reads (bounded; schema 1). */
export interface BrowserStepResult {
  readonly schema: 1;
  readonly browser: BrowserKind;
  readonly action: BrowserAction;
  readonly kind: BrowserStepKind;
  readonly ok: boolean;
  readonly summary: string;
  readonly tab?: { readonly targetId?: string; readonly title: string; readonly host: string };
  readonly tabCount?: number;
  readonly error?: { readonly code: string };
}

/** Plain-text explanations for the error codes the tool returns (model-facing). */
export const BROWSER_ERROR_TEXT: Readonly<Record<string, string>> = {
  browser_mode_mismatch: "That browser is not authorized for this turn. Do not switch browsers.",
  shared_chrome_unavailable: "Shared Chrome is not available for this turn. Stop browsing and tell the user.",
  shared_chrome_disconnected: "The user's Chrome disconnected from the console. Stop browsing and tell the user.",
  shared_browser_revoked: "This turn's access to shared Chrome has ended.",
  user_driving: "The user is driving this tab. Wait, or call BrowserHandoff when you need them; never work around it.",
  stale_ref: "That ref is not from a snapshot of the page as it is now. Take a new snapshot and use its refs.",
  target_changed: "The active tab changed since your snapshot. Take a new snapshot.",
  password_field_requires_user: "This field takes a password or a one-time code. Do not type it: use BrowserHandoff if offered or stop for the user to take over.",
  field_check_failed: "Could not confirm that this field is not a password or one-time-code field, so nothing was typed. Take a new snapshot and try again.",
  isolated_blocked_by_policy: "This agent's sandbox network policy does not allow an isolated browser to reach the web.",
  sandbox_blocks_url: "This agent's sandbox network policy does not allow that address.",
  sandbox_unavailable: "The agent's sandbox could not run the browser, and the policy does not allow running it unsandboxed.",
  browser_command_missing: "agent-browser is not installed where this agent runs.",
  browser_timeout: "The browser did not finish in time.",
  screenshot_failed: "The browser did not produce a screenshot.",
  screenshot_too_large: "The screenshot was larger than the 5 MB limit, so it was not kept.",
  screenshot_invalid: "The screenshot was not a valid PNG image, so it was not kept.",
  screenshot_unsafe: "The screenshot file was not one the browser had just written, so it was not read.",
  browser_cancelled: "The browser step was cancelled.",
  browser_action_failed: "The browser step failed.",
  browser_unavailable: "The browser is not available.",
  invalid_browser_action: "Invalid Browser input.",
  invalid_browser_url: "Invalid url.",
};

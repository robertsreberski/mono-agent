/** Native web dispatch only. The opaque dispatch ID stays out of request metadata.
 * The owning console must independently confirm this scope before execution.
 *
 * Version 1 is a Chrome-only dispatch and is unchanged. Version 2 carries
 * Use Computer, alone (no `mode`) or together with one browser mode. */
export interface BrowserTurnScope {
  readonly version: 1 | 2;
  /** Present on every v1 scope; absent on a v2 Computer-only scope. */
  readonly mode?: "shared" | "isolated";
  /** v2 only: the built-in desktop tools were selected for this exact message. */
  readonly computer?: true;
  readonly sourceId: string;
  readonly instance: string;
  readonly dispatchId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
}

/**
 * Agent-started access for one native web owner message: what the agent may
 * start on first use, if the owning console confirms it. Version 1 remains
 * isolated-only. Version 2 permits a single choice of browser. Never put
 * the opaque entry ID in metadata.
 */
export type AgentEntryScope = (
  | { readonly version: 1; readonly browser?: "isolated" }
  | { readonly version: 2; readonly browser: "choice" }
) & {
  readonly computer?: true;
  readonly sourceId: string;
  readonly instance: string;
  readonly entryId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
}

export interface BrowserTurnOperator {
  readonly sourceId: string;
  /** Advertised only by agents that accept v2 dispatches. Not a grant. */
  readonly computerUse?: { readonly configured: boolean };
  /** Advertised only by agents that accept agent-started access. Not a grant. */
  readonly agentEntry?: { readonly version: 1 };
  /** Also accepts v2 entry. Independent so v1 advertisements stay exact. */
  readonly chromeEntry?: { readonly version: 1 };
  /** A separate one-use attachment handoff; grants no browser access. */
  runUpload?<T>(scope: Pick<BrowserTurnScope, "sourceId" | "instance" | "threadId" | "turnId" | "userMessageId"> & { readonly grant: string },
    metadata: object, respond: () => Promise<T>): Promise<T>;
  run<T>(scope: BrowserTurnScope, metadata: object, respond: () => Promise<T>): Promise<T>;
  /**
   * Registers agent-started access for this exact request. Never wraps the
   * request in a guard of its own; `onEntered` runs once access started.
   */
  arm?<T>(scope: AgentEntryScope, metadata: object, respond: () => Promise<T>, onEntered: () => void): Promise<T>;
  /** Marks an ordinary web-client turn at ingress, independently of metadata
   * that later wrappers may drop or rebuild. Grants nothing. */
  runWeb?<T>(metadata: object, respond: () => Promise<T>): Promise<T>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,256}$/u.test(value);
}
const WEB_KEYS = ["threadId", "turnId", "ownerText", "userMessageId", "sharedBrowser", "computerUse", "agentEntry", "model", "effort", "context1M", "consoleProjects", "agentLogo", "conversationTitle"];
const exactHint = (value: unknown, expected: Record<string, unknown>) => record(value)
  && Object.keys(value).length === Object.keys(expected).length && Object.entries(expected).every(([key, item]) => value[key] === item);

export function browserTurnScope(body: unknown, sourceId: string, instance: string, computer = false): BrowserTurnScope | undefined {
  if (!record(body) || body.client !== "web" || !record(body.browserIntent) || !record(body.metadata)
    || Object.keys(body).some(key => !["browserIntent", "agentEntry", "client", "metadata", "conversationId", "text", "attachments"].includes(key))
    || Object.keys(body.metadata).some(key => !["web", "tui"].includes(key))) return;
  const { browserIntent: intent, metadata: { web, tui } } = body;
  const mode = intent.mode;
  const v2 = intent.version === 2;
  if ((intent.version !== 1 && !(v2 && computer)) || intent.sourceId !== sourceId || intent.instance !== instance
    || Object.keys(intent).length !== (v2 ? (mode === undefined ? 5 : 6) : 5)
    || typeof intent.dispatchId !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(intent.dispatchId)
    || (v2 ? intent.computer !== true || (mode !== undefined && mode !== "shared" && mode !== "isolated")
      : Object.hasOwn(intent, "computer") || (mode !== "shared" && mode !== "isolated"))
    || !record(web) || Object.hasOwn(web, "agentEntry") !== Object.hasOwn(body, "agentEntry")
    || (mode === undefined ? Object.hasOwn(web, "sharedBrowser") : !exactHint(web.sharedBrowser, { schema: 2, mode }))
    || (v2 ? !exactHint(web.computerUse, { schema: 1 }) : Object.hasOwn(web, "computerUse"))
    || !identifier(web.turnId) || !identifier(web.threadId) || !identifier(web.userMessageId)
    || body.conversationId !== `web:${web.threadId}` || typeof web.ownerText !== "string"
    || typeof body.text !== "string" || web.ownerText.length > body.text.length
    || Object.keys(web).some(key => !WEB_KEYS.includes(key))
    || (tui !== undefined && (!record(tui) || Object.keys(tui).some(key => !["model", "effort", "context1M"].includes(key) || tui[key] !== web[key])))) return;
  return Object.freeze({ version: v2 ? 2 as const : 1 as const, ...(mode === undefined ? {} : { mode: mode as "shared" | "isolated" }),
    ...(v2 ? { computer: true as const } : {}), sourceId, instance, dispatchId: intent.dispatchId as string,
    threadId: web.threadId, turnId: web.turnId, userMessageId: web.userMessageId });
}

/**
 * The agent-started half of a positive web dispatch, or undefined when absent
 * or malformed. Exact: every bit in the envelope must match the public hint,
 * and a capability selected manually in the same body cannot also be armed.
 */
export function agentEntryScope(body: unknown, sourceId: string, instance: string, chromeEntry = false): AgentEntryScope | undefined {
  if (!record(body) || body.client !== "web" || !record(body.agentEntry) || !record(body.metadata)
    || Object.keys(body).some(key => !["browserIntent", "agentEntry", "client", "metadata", "conversationId", "text", "attachments"].includes(key))
    || Object.keys(body.metadata).some(key => !["web", "tui"].includes(key))) return;
  const { agentEntry: entry, metadata: { web, tui } } = body;
  const browser = entry.browser, computer = entry.computer;
  const manual = record(body.browserIntent) ? body.browserIntent : undefined;
  const choice = chromeEntry && entry.version === 2 && browser === "choice";
  if ((!choice && (entry.version !== 1 || (browser !== undefined && browser !== "isolated")))
    || entry.sourceId !== sourceId || entry.instance !== instance || (computer !== undefined && computer !== true)
    || (browser === undefined && computer === undefined)
    || Object.keys(entry).length !== 4 + (browser === undefined ? 0 : 1) + (computer === undefined ? 0 : 1)
    || typeof entry.entryId !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(entry.entryId)
    || entry.entryId === manual?.dispatchId
    || (manual !== undefined && ((browser !== undefined && manual.mode !== undefined) || (computer !== undefined && manual.computer === true)
      || manual.instance !== instance))
    || !record(web) || !exactHint(web.agentEntry, { schema: entry.version, ...(browser === undefined ? {} : { browser }), ...(computer === undefined ? {} : { computer }) })
    || (manual === undefined && (Object.hasOwn(web, "sharedBrowser") || Object.hasOwn(web, "computerUse")))
    || !identifier(web.turnId) || !identifier(web.threadId) || !identifier(web.userMessageId)
    || body.conversationId !== `web:${web.threadId}` || typeof web.ownerText !== "string"
    || typeof body.text !== "string" || web.ownerText.length > body.text.length
    || Object.keys(web).some(key => !WEB_KEYS.includes(key))
    || (tui !== undefined && (!record(tui) || Object.keys(tui).some(key => !["model", "effort", "context1M"].includes(key) || tui[key] !== web[key])))) return;
  return Object.freeze({ ...(choice ? { version: 2, browser: "choice" } as const
    : { version: 1 as const, ...(browser === undefined ? {} : { browser: "isolated" as const }) }),
    ...(computer === undefined ? {} : { computer: true as const }), sourceId, instance, entryId: entry.entryId as string,
    threadId: web.threadId, turnId: web.turnId, userMessageId: web.userMessageId });
}

/** The streamed variant cannot carry legacy bytes or non-owner turns. */
export function uploadTurnScope(body: unknown, sourceId: string, instance: string) {
  if (!record(body) || body.client !== "web" || typeof body.uploadGrant !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(body.uploadGrant)
    || Object.keys(body).some(key => !["uploadGrant", "browserIntent", "agentEntry", "client", "metadata", "conversationId", "text"].includes(key))
    || !record(body.metadata) || Object.keys(body.metadata).some(key => !["web", "tui"].includes(key))) return;
  const { web, tui } = body.metadata;
  if (!record(web) || !identifier(web.turnId) || !identifier(web.threadId) || !identifier(web.userMessageId)
    || body.conversationId !== `web:${web.threadId}` || typeof web.ownerText !== "string"
    || typeof body.text !== "string" || web.ownerText.length > body.text.length
    || Object.keys(web).some(key => !WEB_KEYS.includes(key))
    || (tui !== undefined && (!record(tui) || Object.keys(tui).some(key => !["model", "effort", "context1M"].includes(key) || tui[key] !== web[key])))) return;
  return { sourceId, instance, grant: body.uploadGrant, threadId: web.threadId, turnId: web.turnId, userMessageId: web.userMessageId };
}

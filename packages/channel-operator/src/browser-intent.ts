/** Native web dispatch only. The opaque dispatch ID stays out of request metadata.
 * The owning console must independently confirm this scope before execution. */
export interface BrowserTurnScope {
  readonly version: 1;
  readonly mode: "shared" | "isolated";
  readonly sourceId: string;
  readonly instance: string;
  readonly dispatchId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly userMessageId: string;
}

export interface BrowserTurnOperator {
  readonly sourceId: string;
  run<T>(scope: BrowserTurnScope, metadata: object, respond: () => Promise<T>): Promise<T>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,256}$/u.test(value);
}

export function browserTurnScope(body: unknown, sourceId: string, instance: string): BrowserTurnScope | undefined {
  if (!record(body) || body.client !== "web" || !record(body.browserIntent) || !record(body.metadata)
    || Object.keys(body).some(key => !["browserIntent", "client", "metadata", "conversationId", "text", "attachments"].includes(key))
    || Object.keys(body.metadata).some(key => !["web", "tui"].includes(key))) return;
  const { browserIntent: intent, metadata: { web, tui } } = body;
  if (intent.version !== 1 || intent.sourceId !== sourceId || intent.instance !== instance || Object.keys(intent).length !== 5
    || typeof intent.dispatchId !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(intent.dispatchId)
    || (intent.mode !== "shared" && intent.mode !== "isolated") || !record(web)
    || !record(web.sharedBrowser) || Object.keys(web.sharedBrowser).length !== 2
    || web.sharedBrowser.schema !== 2 || web.sharedBrowser.mode !== intent.mode
    || !identifier(web.turnId) || !identifier(web.threadId) || !identifier(web.userMessageId)
    || body.conversationId !== `web:${web.threadId}` || typeof web.ownerText !== "string"
    || typeof body.text !== "string" || web.ownerText.length > body.text.length
    || Object.keys(web).some(key => !["threadId", "turnId", "ownerText", "userMessageId", "sharedBrowser", "model", "effort", "context1M", "consoleProjects", "agentLogo", "conversationTitle"].includes(key))
    || (tui !== undefined && (!record(tui) || Object.keys(tui).some(key => !["model", "effort", "context1M"].includes(key) || tui[key] !== web[key])))) return;
  return Object.freeze({ version: 1, mode: intent.mode, sourceId, instance, dispatchId: intent.dispatchId,
    threadId: web.threadId, turnId: web.turnId, userMessageId: web.userMessageId });
}

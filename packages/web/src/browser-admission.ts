import { randomBytes } from "node:crypto";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import type { BrowserTurnScope } from "@mono-agent/channel-operator/client";
import type { BrowserRelay } from "./browser-relay/relay.js";
import { WebConsoleError } from "./errors.js";

/** Express verify hook: do not inherit JSON.parse's last-key-wins behaviour
 * for permissions. Parse first because the duplicate scanner expects valid JSON. */
export function verifyBrowserJson(_req: unknown, _res: unknown, bytes: Buffer, encoding: string): void {
  if (encoding !== "utf-8") throw new Error("Expected UTF-8");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  JSON.parse(text);
  if (findDuplicateJsonKeyPaths(text).length) throw new Error("Duplicate browser field");
}

/** Ephemeral acceptance fence, never a capability or a durable preference. */
export interface BrowserFence {
  readonly threadId: string;
  readonly sourceId: string;
  readonly mode: BrowserTurnScope["mode"];
  readonly instance: string;
  readonly generation: string;
  readonly chrome?: number;
}
export type BrowserIntent = Pick<BrowserTurnScope, "version" | "sourceId" | "mode" | "instance" | "dispatchId">;

export const browserUnavailable = () => new WebConsoleError("browser_binding_failed",
  "Browser access could not be verified. Check the agent and connection, then send again.", 409);
export const browserRevoked = () => new WebConsoleError("browser_turn_refused", "Browser dispatch unavailable.", 403);

// Includes attachment preparation, operator transport, CLI probe and owner
// callbacks. A stuck probe keeps its app lease, not the console's send slot.
const BIND_MS = 15_000;

/** Single-use state machine owned by one active turn. No grant is usable
 * until the independent final confirmation, even with an open HTTP stream. */
export class BrowserDispatch {
  private state: "preparing" | "sent" | "claimed" | "commands" | "tool" | "bound" | "closed" = "preparing";
  private readonly deadline = performance.now() + BIND_MS;
  private readonly timer = setTimeout(() => this.invalidate(), BIND_MS).unref();
  private readonly grants: string[] = [];
  private readonly intent: BrowserIntent;

  constructor(readonly fence: BrowserFence, readonly turnId: string, readonly userMessageId: string,
    private readonly controller: AbortController, private readonly relay: BrowserRelay) {
    const { sourceId, instance, mode } = fence;
    this.intent = { version: 1, sourceId, instance, mode, dispatchId: randomBytes(32).toString("base64url") };
    controller.signal.addEventListener("abort", () => this.close(), { once: true });
  }

  get bound(): boolean { return this.state === "bound"; }
  get live(): boolean {
    return this.state !== "closed" && !this.controller.signal.aborted && (this.bound || performance.now() < this.deadline);
  }

  /** Do not treat stream headers or a premature finish frame as admission. */
  async wait<T>(operation: Promise<T>): Promise<T> {
    const signal = this.controller.signal;
    if (signal.aborted) {
      void operation.catch(() => undefined);
      throw browserUnavailable();
    }
    let reject!: () => void;
    const stopped = new Promise<never>((_, fail) => { reject = () => fail(browserUnavailable()); });
    signal.addEventListener("abort", reject, { once: true });
    try { return await Promise.race([operation, stopped]); }
    finally { signal.removeEventListener("abort", reject); }
  }

  send(): BrowserIntent {
    if (!this.live || this.state !== "preparing") throw browserUnavailable();
    this.state = "sent";
    return { ...this.intent };
  }

  /** The ingress supplies exactly one extra field (phase or client). Verify
   * every value against the original dispatch, not caller-provided metadata. */
  private check(body: Record<string, unknown>, expected: typeof this.state, field: "phase" | "client"): void {
    const scope: BrowserTurnScope = { ...this.intent, threadId: this.fence.threadId, turnId: this.turnId, userMessageId: this.userMessageId };
    if (!this.live || this.state !== expected || !Object.hasOwn(body, field)
      || Object.keys(body).length !== Object.keys(scope).length + 1
      || Object.entries(scope).some(([key, value]) => body[key] !== value)) throw browserRevoked();
  }

  confirm(body: Record<string, unknown>) {
    const phase = body.phase;
    if (phase === "claim") {
      this.check(body, "sent", "phase");
      this.state = "claimed";
    } else if (phase === "bind") {
      this.check(body, this.fence.mode === "shared" ? "tool" : "claimed", "phase");
      if (!this.grants.every(token => this.relay.hasGrant(token))) throw browserRevoked();
      this.state = "bound";
      clearTimeout(this.timer);
    } else throw browserRevoked();
    return { version: 1, mode: this.intent.mode, dispatchId: this.intent.dispatchId, status: "confirmed", phase };
  }

  mint(body: Record<string, unknown>) {
    const client = body.client;
    if (this.fence.mode !== "shared" || (client !== "commands" && client !== "tool")) throw browserRevoked();
    this.check(body, client === "commands" ? "claimed" : "commands", "client");
    const result = this.relay.mint({ threadId: this.fence.threadId, sourceId: this.fence.sourceId, turnId: this.turnId }, client);
    if (result.status !== "connected" || this.grants.includes(result.capability)) throw browserRevoked();
    this.grants.push(result.capability);
    this.state = client;
    return result;
  }

  invalidate(): void {
    const reason = this.bound ? new WebConsoleError("browser_session_ended",
      "Browser access ended. Some actions may already have run. Check the page before trying again.", 409) : browserUnavailable();
    this.close();
    this.controller.abort(reason);
  }

  close(): void {
    this.state = "closed";
    clearTimeout(this.timer);
    for (const token of this.grants.splice(0)) this.relay.revoke(token);
  }
}

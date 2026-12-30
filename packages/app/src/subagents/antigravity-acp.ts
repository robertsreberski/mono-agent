import {
  ANTIGRAVITY_MODEL_ID, antigravityModelVariant, groupAntigravityModels,
} from "@mono-agent/contracts";
import { attachOperatorToolPreview } from "@mono-agent/turn/host";
import type { ProcessJobProcessHandle } from "@mono-agent/turn/host/types";

import { bridgeQuestion, bridgeServer, isBridgeCall } from "./antigravity-ask-parent.js";
import { AcpOutput, AcpOverflow, checkAcpLimit } from "./antigravity-acp-output.js";
import { type AntigravityPreviews, ToolPreview, visible } from "./antigravity-preview.js";
import { AntigravityRefusal } from "./antigravity-policy.js";
import { compareSemver, isExactSemver } from "../service/update/semver.js";

// One official ACP v1 process per task or model listing. Exactly one host RPC
// outstanding; client-bound requests have their own ID direction.
type ObjectValue = Record<string, unknown>;
type Model = { id: string; label?: string };
type Selector = { current: string; values: Set<string> };
// Cancelled closes local progress; only the server can report a terminal tool update.
type Tool = { id: string; ask?: ReturnType<typeof bridgeQuestion>; hidden?: true; preview?: ToolPreview; state: "open" | "cancelled" | "done" };
type Pending = { id: number; method: string; selector?: [string, string]; resolve: (value: ObjectValue) => void; reject: () => void };
const MIN_AGY_VERSION = "1.5.32";
const malformed = "its ACP output stream was malformed";
const changed = "the selected model, effort or mode was not confirmed by Antigravity CLI";
const foreign = "it reported work in a different conversation than the one it started";
const fail = (reason: string): never => { throw new AntigravityRefusal(reason); };
const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : fail(malformed);
const field = (value: unknown, key: string) => value === undefined ? undefined : object(value)[key];
const equal = (value: unknown, expected: unknown) => { if (value !== expected) fail(changed); };
const validId = (id: unknown): id is string => typeof id === "string" && ANTIGRAVITY_MODEL_ID.test(id);
export const ACP_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/u;

// Keep only the counters consumed by turnUsage. Malformed supplied fields
// stay invalid, not missing/defaulted. Never retain arbitrary usage metadata.
function usageSnapshot(value: unknown): unknown {
  if (value == null) return value;
  const fields = typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
  const counter = (n: unknown) => n === undefined || typeof n === "number" ? n : null;
  return { inputTokens: counter(fields.inputTokens), outputTokens: counter(fields.outputTokens),
    cachedReadTokens: counter(fields.cachedReadTokens), cachedWriteTokens: counter(fields.cachedWriteTokens),
    thoughtTokens: counter(fields.thoughtTokens), totalTokens: counter(fields.totalTokens) };
}

// Normalize only as much as can survive the display cap. A malicious label
// must not generate millions of replacement matches or pin a large slice.
function modelLabel(name: string): string {
  let label = "";
  let space = false;
  let examined = 0;
  for (const c of name) {
    if (++examined > 1024) break; // Whitespace and discarded controls count too.
    if (/[\p{Cc}\p{Cf}]/u.test(c)) continue;
    if (/\s/u.test(c)) { space = !!label; continue; }
    label += (space ? " " : "") + c;
    if (label.length >= 80) break;
    space = false;
  }
  return label.slice(0, 80);
}

function availableModels(value: unknown): Model[] {
  if (!Array.isArray(value) || !value.length) return fail(malformed);
  checkAcpLimit("model list", value.length, 64, "models", "Check the CLI model listing");
  const seen = new Set<string>();
  return value.map((row: unknown) => {
    const { modelId: id, name } = object(row);
    if (!validId(id) || seen.has(id) || (name !== undefined && typeof name !== "string")) return fail(malformed);
    seen.add(id);
    const label = name && modelLabel(name);
    return { id, ...(label ? { label } : {}) };
  });
}

/** Complete, machine-readable selectors only. Labels cannot select a route. */
function selectors(value: unknown): Map<string, Selector> {
  if (!Array.isArray(value)) return fail(changed);
  checkAcpLimit("selector count", value.length, 32, "selectors", "Check CLI compatibility");
  const found = new Map<string, Selector>();
  for (const raw of value) {
    const { id, type, currentValue: current, options } = object(raw);
    if (type !== "select" || !validId(id) || found.has(id) || !validId(current) || !Array.isArray(options)) return fail(changed);
    checkAcpLimit("selector size", options.length, 128, "options", "Check CLI compatibility");
    const values = new Set<string>();
    for (const option of options) {
      const { value: key } = object(option);
      if (!validId(key) || values.has(key)) return fail(changed);
      values.add(key);
    }
    if (!values.has(current)) return fail(changed);
    found.set(id, { current, values });
  }
  return found;
}

export interface AntigravityTask {
  /** Optional generation fence. Revalidate after the durable write too. */
  readonly arm?: (sessionId: string) => Promise<void>;
  readonly sessionId?: string;
  readonly model?: string;
  readonly family?: string;
  readonly effort?: string;
  readonly mode: string;
  readonly askParent?: true;
  readonly text: string;
  readonly previews?: AntigravityPreviews;
  readonly onEvent: (event: unknown) => void;
}

export class AntigravityAcp {
  readonly #task: AntigravityTask | undefined;
  #handle?: ProcessJobProcessHandle;
  #pending: Pending | undefined;
  #next = 0;
  readonly #output: AcpOutput;
  #opening = false;
  #earlySession: string | undefined;
  #expected = new Map<string, string>();
  #tools = new Map<string, Tool>();
  #previews: AntigravityPreviews | undefined;
  #denied = new Set<string>();
  #serverIds = new Set<unknown>();
  #promptEnded = false;
  #cancelled = false;
  #finished = false;
  #question: NonNullable<ReturnType<typeof bridgeQuestion>> | undefined;
  #thinking = false;
  #answer = "";
  #answerBytes = 0;
  #trailingHighSurrogate = false;
  #setupTimer: ReturnType<typeof setTimeout> | undefined;
  sessionId?: string;
  models: readonly Model[] = [];
  selectedModel: string | undefined;
  invalidRoute = false;
  sent = false;
  closed = false;
  lost = false;
  error?: string;
  authenticationRequired = false;
  stopReason?: string;
  resultUsage?: unknown;
  lastTurnUsage?: unknown;
  rejected = 0;

  constructor(task?: AntigravityTask) {
    this.#task = task;
    this.#output = new AcpOutput(task === undefined);
    this.#previews = task?.previews;
  }

  get question() { return this.#question; }
  get answer() { return this.#answer.trim(); }
  get diagnostics() { return this.#output.diagnostics; }

  /** Called after durable ownership AND gate release, never while detached admission is pending. */
  async run(handle: ProcessJobProcessHandle, cwd: string, verify: () => Promise<void>, setupMs: number): Promise<void> {
    if (this.#finished || this.error || this.#cancelled) { handle.cancel(); return; }
    this.#handle = handle;
    this.#setupTimer = setTimeout(() => this.#stop("ACP setup did not complete within the time limit"), setupMs);
    this.#setupTimer.unref?.();
    try {
      const init = await this.#request("initialize", { protocolVersion: 1, clientCapabilities: { session: { tokenUsage: {} } },
        clientInfo: { name: "mono-agent", version: "0.0.0" } });
      const capabilities = object(init.agentCapabilities);
      const sessions = object(capabilities.sessionCapabilities);
      const version = field(init.agentInfo, "version");
      if (!isExactSemver(version) || version.includes("-") || compareSemver(version, MIN_AGY_VERSION) < 0
        || init.protocolVersion !== 1 || field(field(capabilities._meta, "antigravity"), "turnUsage") !== true
        || !sessions.close || typeof sessions.close !== "object" || Array.isArray(sessions.close)
        || !sessions.resume || typeof sessions.resume !== "object" || Array.isArray(sessions.resume)) {
        return fail(`use stable Antigravity CLI ${MIN_AGY_VERSION} or newer with ACP v1, turnUsage, session/resume and session/close`);
      }
      await verify();
      const prior = this.#task?.sessionId;
      this.#opening = true;
      const mcpServers = this.#task?.askParent ? [bridgeServer()] : [];
      const session = await this.#request(prior ? "session/resume" : "session/new", { cwd, mcpServers, ...(prior ? { sessionId: prior } : {}) });
      const id = session.sessionId;
      if (prior && prior !== id) { this.lost = true; return fail("it resumed a different conversation"); }
      if (typeof id !== "string" || !ACP_SESSION_ID.test(id)) return fail(malformed);
      if (this.#earlySession && id !== this.#earlySession) return fail(foreign);
      this.#opening = false;
      this.sessionId = id;
      const models = object(session.models);
      this.models = availableModels(models.availableModels);
      if (this.#task) {
        await this.#select(this.#task, models.currentModelId, session.configOptions);
        await verify();
        if (this.#cancelled || this.error || this.#finished) return;
        if (this.#task.arm) {
          await this.#task.arm(id);
          await verify();
          if (this.#cancelled || this.error || this.#finished) return;
        }
        clearTimeout(this.#setupTimer);
        // Synchronous delivery edge: no work or authority change between
        // checking the live exchange and enqueuing the sole prompt frame.
        this.sent = true;
        const result = await this.#request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: this.#task.text }] });
        if (typeof result.stopReason !== "string") return fail(malformed);
        this.stopReason = result.stopReason;
        // Only a matching cancellation response can stand in for terminal tool
        // updates. Even a racing end_turn still needs every tool accounted for.
        const confirmedCancel = this.#cancelled && this.stopReason === "cancelled";
        if (!confirmedCancel && [...this.#tools.values()].some((tool) => tool.state !== "done")) return fail("it left tool work unresolved");
      }
      // Do not let an unresponsive close hold the full (potentially hours-long)
      // task budget after the server has already produced a final result.
      clearTimeout(this.#setupTimer);
      this.#setupTimer = setTimeout(() => this.#stop("ACP session close timed out"), Math.min(5_000, setupMs));
      this.#setupTimer.unref?.();
      await this.#request("session/close", { sessionId: id });
      if (!handle.finishInput?.()) return fail("ACP input closed unexpectedly");
      this.closed = true;
    } catch (error) {
      this.#stop(error instanceof AntigravityRefusal ? error.message : malformed);
    } finally {
      // Keep bounding process and descendant drain after the close RPC, too.
      if (!this.closed) clearTimeout(this.#setupTimer);
    }
  }

  async #select(task: AntigravityTask, currentId: unknown, initial: unknown): Promise<void> {
    let exact = task.model ?? currentId;
    if (!task.model && task.effort && validId(currentId)) {
      const current = groupAntigravityModels(this.models).find((row) => row.efforts && Object.values(row.efforts).includes(currentId));
      if (current?.efforts) exact = current.efforts[task.effort];
    }
    if (!validId(exact) || !this.models.some((row) => row.id === exact)) return fail(changed);
    const grouped = groupAntigravityModels(this.models).find((row) => row.efforts && Object.values(row.efforts).includes(exact));
    const variant = antigravityModelVariant(exact);
    // A display name is not authority. Require a saved mapping or a
    // verified family when an ID differs from the selector value.
    const family = variant?.family ?? task.family ?? exact;
    if (task.family && family !== task.family) return fail(changed);
    if (grouped && grouped.model !== family) return fail(changed);
    const embedded = variant?.effort ?? Object.entries(grouped?.efforts ?? {}).find(([, id]) => id === exact)?.[0];
    if (embedded && task.effort && task.effort !== embedded) return fail(changed);
    if (family !== exact && (!embedded || this.models.some((row) => row.id === family))) return fail(changed);
    let choices = selectors(initial);
    const set = async (configId: string, value: string) => {
      if (!choices.get(configId)?.values.has(value)) return fail(changed);
      const response = await this.#request("session/set_config_option", { sessionId: this.sessionId, configId, value }, [configId, value]);
      choices = selectors(response.configOptions);
      this.#check(choices);
    };
    await set("model", family);
    const effort = embedded ?? task.effort ?? choices.get("thought_level")?.current;
    if (effort !== undefined) await set("thought_level", effort);
    await set("mode", task.mode === "auto" || task.mode === "accept-edits" ? task.mode : "default");
    this.selectedModel = exact;
  }

  #check(options: Map<string, Selector>) {
    for (const [key, expected] of this.#expected) equal(options.get(key)?.current, expected);
  }

  #send(frame: ObjectValue): void {
    if (this.#finished || this.error || this.closed || !this.#handle?.writeInput) return fail(malformed);
    void this.#handle.writeInput(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`).catch(() => this.#stop("ACP input failed"));
  }

  #request(method: string, params: ObjectValue, selector?: [string, string]): Promise<ObjectValue> {
    if (this.#pending || (this.#cancelled && method !== "session/close")) return fail(malformed);
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#send({ method, params, id });
      this.#pending = { method, id, resolve, reject, ...(selector ? { selector } : {}) };
    });
  }

  #stop(reason: string): void {
    this.error ??= reason;
    this.#output.discard();
    this.#pending?.reject();
    this.#pending = undefined;
    this.#handle?.cancel();
  }

  /** Best effort while still owned. Owner revocation and the hard timer always win. */
  cancel(): boolean {
    if (this.#promptEnded || this.error || this.#finished) return false;
    if (this.#cancelled) return this.sent;
    this.#cancelled = true;
    if (!this.sent) return false;
    try {
      this.#send({ method: "session/cancel", params: { sessionId: this.sessionId } });
      for (const tool of this.#tools.values()) this.#settleTool(tool, "cancelled");
      return true;
    } catch {
      // A synchronous progress callback must not escape the abort listener.
      this.#stop("ACP cancellation failed");
      return false;
    }
  }

  end(): void {
    this.#finished = true;
    clearTimeout(this.#setupTimer);
    if (this.#output.incomplete) this.#stop(malformed);
    if (!this.closed) this.#stop("it ended without a result or confirmed session close");
  }

  #outputFailure(error: unknown): void {
    const reason = error instanceof AntigravityRefusal ? error.message : malformed;
    this.#stop(error instanceof AcpOverflow && this.sent ? `${reason}. Work may be partial; inspect before retrying` : reason);
  }

  stderr = (chunk: Buffer): void => {
    if (this.error) return;
    try { this.#output.stderr(chunk.length); } catch (error) { this.#outputFailure(error); }
  };

  push = (chunk: Buffer): void => {
    if (this.error) return;
    try {
      this.#output.push(chunk, (value) => {
        const frame = object(value);
        if (frame.jsonrpc !== "2.0") return fail(malformed);
        this.#receive(frame);
      });
    } catch (error) { this.#outputFailure(error); }
  };

  #receive(frame: ObjectValue): void {
    const { id, method } = frame;
    if (method === undefined) {
      const pending = this.#pending;
      if (!pending || pending.id !== id || (("result" in frame) === ("error" in frame))) return fail(malformed);
      if ("error" in frame) {
        const code = object(frame.error).code;
        this.authenticationRequired = code === -32000;
        // An authentication or remote failure is NOT evidence that a session
        // was deleted. Only a positive identity mismatch proves loss here.
        return fail(code === -32000 ? "authentication required; sign in separately" : `the ACP ${pending.method} request failed`);
      }
      const result = object(frame.result);
      if (this.sessionId && result.sessionId !== undefined && result.sessionId !== this.sessionId) return fail(foreign);
      // Commit the expected selector *inside* the parser: a conflicting update
      // can share the same chunk as the response, before the await resumes.
      if (pending.selector) this.#expected.set(...pending.selector);
      if (pending.method === "session/prompt") {
        this.#promptEnded = true;
        this.resultUsage = usageSnapshot(result.usage);
      }
      this.#pending = undefined;
      pending.resolve(result);
      return;
    }
    if (typeof method !== "string" || "result" in frame || "error" in frame) return fail(malformed);
    if (id !== undefined) {
      if (!(Number.isSafeInteger(id) || (typeof id === "string" && id.length <= 128)) || this.#serverIds.has(id)) return fail(malformed);
      checkAcpLimit("client requests", this.#serverIds.size + 1, 256, "requests", "Check CLI permissions");
      this.#serverIds.add(id);
      if (method !== "session/request_permission") {
        this.#send({ id, error: { code: -32601, message: "Method not supported" } });
        return fail("it requested an unsupported client capability");
      }
      const params = object(frame.params);
      if (params.sessionId !== this.sessionId || !this.sent || this.#promptEnded || !Array.isArray(params.options)) return fail(malformed);
      const options = params.options.map(object);
      if (this.#task?.askParent && !this.#cancelled && isBridgeCall((params.toolCall as ObjectValue | undefined)?.rawInput)) {
        const allow = options.find((option) => option.kind === "allow_once");
        if (typeof allow?.optionId === "string") {
          this.#send({ id, result: { outcome: { outcome: "selected", optionId: allow.optionId } } });
          return;
        }
      }
      const choices = options.filter((option) => option.kind === "reject_once");
      const optionId = choices.length === 1 ? choices[0]?.optionId : undefined;
      const selected = !this.#cancelled && typeof optionId === "string" && /^[^\s\p{C}]{1,128}$/u.test(optionId)
        && params.options.filter((option: ObjectValue) => option.optionId === optionId).length === 1;
      this.#send({ id, result: { outcome: selected ? { outcome: "selected", optionId } : { outcome: "cancelled" } } });
      // Never use a permission request as presentation data. An uncorrelated
      // refusal also rules out previews for the rest of this exchange.
      const denied = params.toolCall;
      const toolId = denied && typeof denied === "object" && (denied as ObjectValue).toolCallId;
      if (typeof toolId === "string" && toolId && toolId.length <= 256) this.#denied.add(toolId);
      else this.#previews = undefined;
      this.rejected++;
      return;
    }
    if (method !== "session/update") return fail(malformed);
    const { sessionId, update } = object(frame.params);
    if (typeof sessionId !== "string" || !ACP_SESSION_ID.test(sessionId)) return fail(malformed);
    if (!this.sessionId) {
      if (!this.#opening) return fail(malformed);
      this.#earlySession ??= sessionId;
    }
    if ((this.sessionId ?? this.#earlySession) !== sessionId) return fail(foreign);
    this.#update(object(update));
  }

  #update(update: ObjectValue): void {
    switch (update.sessionUpdate) {
      case "config_option_update":
      case "current_mode_update":
        // Interleaved updates to dependent selectors are normal during setup.
        // No update may contradict a selector already confirmed by its setter.
        try {
          if (update.sessionUpdate === "config_option_update") this.#check(selectors(update.configOptions));
          else if (this.#expected.has("mode")) equal(update.currentModeId, this.#expected.get("mode"));
        } catch (error) {
          this.invalidRoute = true;
          if (error instanceof AcpOverflow) throw error;
          fail(changed);
        }
        return;
      case "available_commands_update": case "session_info_update": return;
      case "usage_update": {
        const usage = field(field(update._meta, "antigravity"), "turnUsage");
        if (this.sent && usage !== undefined) this.lastTurnUsage = usageSnapshot(usage);
        return; // used/size are context occupancy, never billed tokens.
      }
    }
    if (!this.sent || this.#promptEnded) return fail("unsolicited work or replay outside the prompt turn");
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = object(update.content);
        if (content.type !== "text" || typeof content.text !== "string") return fail(malformed);
        if (!content.text.length) return;
        // byteLength charges each unpaired surrogate three bytes. Across two
        // JSON strings a high + low pair instead encodes to four, not six.
        const first = content.text.charCodeAt(0);
        const pair = this.#trailingHighSurrogate && first >= 0xdc00 && first <= 0xdfff;
        this.#answerBytes += Buffer.byteLength(content.text) - (pair ? 2 : 0);
        checkAcpLimit("final answer", this.#answerBytes, 4 * 1024 * 1024, "UTF-8 bytes", "Request a shorter answer");
        const last = content.text.charCodeAt(content.text.length - 1);
        this.#trailingHighSurrogate = last >= 0xd800 && last <= 0xdbff;
        if (this.#thinking) {
          this.#thinking = false;
          this.#task?.onEvent({ type: "assistant_message_boundary" });
        }
        this.#answer += content.text;
        return;
      }
      case "agent_thought_chunk": {
        const text = field(update.content, "text");
        if (!this.#cancelled && visible(update) && visible(update.content) && field(update.content, "type") === "text" && typeof text === "string" && text) {
          this.#thinking = true;
          this.#task?.onEvent({ type: "assistant", message: { content: [{ type: "thinking", text }] } });
        }
        return;
      }
      case "plan": case "token_usage": return;
      case "tool_call": case "tool_call_update": return this.#tool(update);
      default: return fail(malformed);
    }
  }

  #tool(update: ObjectValue): void {
    const { toolCallId, status } = update;
    if (typeof toolCallId !== "string" || !toolCallId || toolCallId.length > 256) return fail(malformed);
    const existing = this.#tools.get(toolCallId);
    let tool = existing;
    if (!tool) {
      checkAcpLimit("distinct tools", this.#tools.size + 1, 1024, "calls", "Split the task");
      tool = { id: `agy-${this.#tools.size + 1}`, state: "open" };
      this.#tools.set(toolCallId, tool);
      const name = typeof update.kind === "string" && ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode"].includes(update.kind) ? update.kind : "tool";
      if (name === "think" || name === "switch_mode") tool.hidden = true;
      else {
        tool.preview = new ToolPreview(name);
        const block = { type: "tool_use", id: tool.id, name: tool.preview.stepName() };
        if (!this.#denied.has(toolCallId)) this.#previews?.update(tool.preview, update);
        attachOperatorToolPreview(block, { toolName: tool.preview.displayName() });
        this.#task?.onEvent({ type: "assistant", message: { content: [block] } });
      }
    }
    // Updates may still arrive until the prompt reply, including new calls.
    if (this.#cancelled) this.#settleTool(tool, "cancelled");
    if (this.#task?.askParent && tool.ask === undefined) tool.ask = bridgeQuestion(update.rawInput);
    if (this.#denied.has(toolCallId)) delete tool.preview;
    if (existing && tool.preview) this.#previews?.update(tool.preview, update);
    if (status === "completed" || status === "failed") this.#settleTool(tool, status);
  }

  #settleTool(tool: Tool, status: "cancelled" | "completed" | "failed"): void {
    if (tool.state === "done") return;
    const notify = tool.state === "open";
    tool.state = status === "cancelled" ? "cancelled" : "done";
    // Some modes complete tools without a permission RPC. Last completed ask wins.
    if (status === "completed" && tool.ask !== undefined) this.#question = tool.ask ?? undefined;
    if (!notify || tool.hidden) return; // A late terminal update is evidence, not a second result.
    const block = { type: "tool_result", tool_use_id: tool.id, is_error: status !== "completed",
      ...(status === "cancelled" ? { content: "Tool progress cancelled; effects unknown." } : {}) };
    // ACP may supply a hidden replacement, secondary target or permission
    // refusal *after* start. Only settlement can safely release the input.
    if (status !== "cancelled" && tool.preview && this.#previews) {
      const { diffExcerpt, ...detail } = this.#previews.finish(tool.preview) ?? {};
      attachOperatorToolPreview(block, { ...detail, toolName: tool.preview.displayName(),
        ...(status === "completed" && diffExcerpt ? { diffExcerpt } : {}) });
    }
    delete tool.preview;
    this.#task?.onEvent({ type: "user", message: { content: [block] } });
  }
}

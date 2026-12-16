import { constants as fsConstants } from "node:fs";
import { access, realpath, rm, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";

import { ANTIGRAVITY_CLI_ROUTE, type MonoAgentConfig, type MonoAgentSubagentConfig } from "@mono-agent/config";
import { aggregateBilling, exactCatalogRatesReference } from "@mono-agent/turn/host";
import { prepareSandboxedCommand } from "@mono-agent/turn/host/sandbox";
import type { OwnedForegroundProcesses, ProcessJobProcessResult, SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { startPreparedProcess } from "@mono-agent/turn/tools";

import { redactSecrets } from "../diagnostics/redact-secrets.js";
import { ensureOwnerOnlyDirectory, pathExists, readBoundedOwnerOnlyFile, writeJsonAtomic } from "../durable-state/private-files.js";

/**
 * One child turn through the official, unmodified Antigravity CLI in headless
 * mode. The operator chose this route for a saved profile; this module only
 * launches `agy` with a fixed argument list, a minimal environment, the
 * child's inherited sandbox and the prompt on stdin, then reads its bounded
 * NDJSON stream. It never reads Antigravity credentials, never retries, and
 * never falls back to the built-in runtime or to `--continue`.
 *
 * Persistent instances bind their Antigravity conversation in an owner-only
 * file beside the instance's own durable session, so the instance registry,
 * process jobs and recovery stay exactly the ones every subagent uses.
 */

export const ANTIGRAVITY_LABEL = "Antigravity CLI";


const ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"] as const;
const LINE_MAX_BYTES = 256 * 1024;
const STDOUT_MAX_BYTES = 8 * 1024 * 1024;
const PROMPT_MAX_BYTES = 1024 * 1024;
const ERROR_MAX_CHARS = 300;
const BINDING_MAX_BYTES = 16 * 1024;
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/u;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/u;
const STATUSES = ["SUCCESS", "ERROR", "CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"] as const;
type Status = typeof STATUSES[number];

type AntigravityDefinition = NonNullable<MonoAgentSubagentConfig["antigravity"]>;

export interface AntigravityRunRequest {
  readonly definition: { readonly name: string; readonly effort?: string; readonly antigravity: AntigravityDefinition };
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly instance?: { readonly id: string; readonly sessionId: string; readonly sessionsRoot: string; readonly incarnation?: string; readonly turns?: number };
  readonly turnToken?: string;
  readonly workdir?: string;
  readonly cwd?: string;
  readonly deadlineAt?: number;
  readonly sandboxPolicy?: unknown;
  readonly sandboxEngine?: unknown;
  readonly ownedForegroundProcesses?: OwnedForegroundProcesses;
  readonly liveInput?: { markUnsupported(): void };
  readonly callId?: string;
  readonly abortSignal: AbortSignal;
  readonly onEvent: (event: unknown) => void;
}

export interface AntigravityRunDeps {
  readonly config: MonoAgentConfig;
  /** Host roots no child may work in (registry, job state, agent artifacts). */
  readonly privateRoots: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

/** The shape the Agent tool's collector and classifier already read. */
export interface AntigravityRunResult {
  readonly text: string;
  readonly error?: string;
  readonly failureKind?: "session_continuity_lost";
  readonly cancelled?: true;
  readonly usage?: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly reasoning?: number };
  readonly cost?: { readonly total: number | null; readonly knownCostUsd?: number };
  readonly pricedAs?: string;
  readonly subagentContinuity?: { readonly turnToken: string; readonly state: "retained" | "unknown" | "lost" };
}

interface Binding {
  readonly schema: "mono-agent.antigravity-binding.v1";
  readonly instanceId: string;
  readonly incarnation: string;
  readonly conversationId: string;
  readonly cwd: string;
  readonly profile: AntigravityDefinition & { readonly effort?: string };
  readonly lastUsage?: RawUsage;
  readonly lastNumTurns?: number;
}

export interface RawUsage { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly thinking?: number; readonly total?: number }

class Refusal extends Error {}

export function antigravityBindingPath(sessionId: string, sessionsRoot: string): string {
  return resolve(sessionsRoot, `${sessionId}.antigravity.json`);
}

/** Retire the instance's Antigravity binding; Antigravity keeps its own history. Idempotent. */
export async function retireAntigravityBinding(sessionId: string, sessionsRoot: string): Promise<void> {
  await rm(antigravityBindingPath(sessionId, sessionsRoot), { force: true });
}

/** Fixed session settings: only top-level keys, never the operator's own permission rules. */
export function antigravitySessionSettings(mode: AntigravityDefinition["mode"]): string {
  return JSON.stringify({ agentMode: mode === "default" ? "" : mode, toolPermission: "request-review", allowNonWorkspaceAccess: false, enableTerminalSandbox: true });
}

/** The complete argv after the executable. No operator or model text reaches it except validated IDs. */
export function antigravityArgs(profile: AntigravityDefinition, effort: string | undefined, conversationId: string | undefined): string[] {
  return [
    "--input-format", "stream-json", "--output-format", "stream-json",
    "--disable-slash-commands", "--print-timeout", "0", "--sandbox",
    "--settings", antigravitySessionSettings(profile.mode),
    ...(profile.model === undefined ? [] : ["--model", profile.model]),
    ...(effort === undefined ? [] : ["--effort", effort]),
    ...(conversationId === undefined ? [] : ["--conversation", conversationId]),
  ];
}

export async function runAntigravityCli(request: AntigravityRunRequest, deps: AntigravityRunDeps): Promise<AntigravityRunResult> {
  // Parent steering cannot reach a headless CLI turn: say so through the mailbox.
  request.liveInput?.markUnsupported();
  const token = request.turnToken;
  const instance = request.instance;
  const first = instance === undefined || (instance.turns ?? 0) === 0;
  const continuity = (state: "retained" | "unknown" | "lost") => token === undefined ? {} : { subagentContinuity: { turnToken: token, state } };
  // Nothing ran. A continuation's conversation is exactly as it was; a first
  // turn has no conversation to retain, so it is never called retained.
  const refuse = (message: string): AntigravityRunResult => ({ text: "", error: message, ...continuity(first ? "unknown" : "retained") });

  let binding: Binding | undefined;
  let cwd: string;
  let executable: string;
  try {
    if ((deps.platform ?? process.platform) === "win32") throw new Refusal(`${ANTIGRAVITY_LABEL} subagents are supported on macOS and Linux only.`);
    assertCurrentProfile(request.definition, deps.config);
    if (instance !== undefined) {
      if (instance.incarnation === undefined) throw new Refusal(`${ANTIGRAVITY_LABEL} instance identity is unavailable; close it and start another.`);
      binding = await readBinding(instance);
      if (first && binding !== undefined) return lost("an Antigravity conversation is already bound to a first turn; close this instance and start another.");
      if (!first) {
        if (binding === undefined || binding.incarnation !== instance.incarnation || binding.instanceId !== instance.id) {
          return lost("this instance has no Antigravity conversation bound to it (its first turn never completed one); close it and start another with the context it needs.");
        }
        if (!sameProfile(binding.profile, request.definition)) throw new Refusal(`The "${request.definition.name}" profile changed since this instance started; close it and start another.`);
      }
    }
    cwd = await resolveWorkdir(binding?.cwd ?? request.workdir ?? request.cwd ?? deps.config.runtime.workspace, request, deps);
    if (binding !== undefined && cwd !== binding.cwd) throw new Refusal("This instance's working folder is no longer the one it started in; close it and start another.");
    executable = await resolveExecutable(deps.config.subagents?.antigravity?.command, deps.env ?? process.env);
  } catch (error) {
    if (error instanceof Refusal) return refuse(error.message);
    throw error;
  }

  const input = `${JSON.stringify({ event: "user", message: { content: first ? firstMessage(request) : request.prompt } })}\n`;
  if (Buffer.byteLength(input, "utf8") > PROMPT_MAX_BYTES) return refuse(`The task is too large to send to ${ANTIGRAVITY_LABEL} (over 1 MiB).`);
  const env = minimalEnvironment(deps.env ?? process.env);
  const policy = request.sandboxPolicy as SandboxPolicy | undefined;
  let prepared;
  try {
    prepared = await prepareSandboxedCommand({
      ...(policy === undefined ? {} : { policy }),
      ...(request.sandboxEngine === undefined ? {} : { engine: request.sandboxEngine as SandboxEngine }),
      command: { command: executable, args: antigravityArgs(request.definition.antigravity, request.definition.effort, binding?.conversationId), cwd, env },
    });
  } catch {
    return refuse(`This agent's sandbox could not prepare ${ANTIGRAVITY_LABEL}; nothing ran.`);
  }
  if (policy?.mode === "native" && !prepared.sandboxed) {
    await prepared.cleanup?.();
    return refuse(`This agent's sandbox could not confine ${ANTIGRAVITY_LABEL}; nothing ran.`);
  }

  // Stop at `init` when the CLI is not in the pinned default permission mode or
  // resumed another conversation: nothing it does then is what was authorized.
  const halt = new AbortController();
  const signal = AbortSignal.any([request.abortSignal, halt.signal]);
  const stream = createStreamReader(request.onEvent, (init) => {
    if (binding !== undefined && init.conversationId !== undefined && init.conversationId !== binding.conversationId) return "it resumed a different conversation than this instance's, so it was stopped.";
    // No fallback: a pinned model ID must be the one the CLI reports starting on.
    const pinned = request.definition.antigravity.model;
    if (pinned !== undefined && init.model !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(init.model) && init.model !== pinned) return "it did not start on the pinned model, so it was stopped.";
    if (request.definition.antigravity.mode === "default" && init.permissionMode !== undefined && init.permissionMode !== "request-review") return "it did not start in the pinned request-review permission mode, so it was stopped.";
    return undefined;
  }, () => halt.abort());
  const remaining = Number.isFinite(request.deadlineAt) ? Math.max(1, Math.floor(request.deadlineAt! - Date.now())) : 14_400_000;
  const childEnv = Object.fromEntries(Object.entries(prepared.env ?? env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const launch = (options: { timeoutMs?: number; signal?: AbortSignal; maxBufferBytes?: number } = {}, owned = false) => startPreparedProcess(
    { command: prepared.command, args: [...prepared.args], cwd: prepared.cwd, env: childEnv,
      ...(prepared.bindSandboxSocketLifetime === undefined ? {} : { bindSandboxSocketLifetime: prepared.bindSandboxSocketLifetime }) },
    { ...options, input, outputMode: "stream", onStdout: stream.push, onStderr: stream.stderr, waitForProcessGroup: owned, exactEnvironment: true });
  let outcome: ProcessJobProcessResult;
  try {
    if (request.ownedForegroundProcesses !== undefined) {
      // A detached child's CLI is owned by its job, so stop and restart reap its group.
      outcome = await request.ownedForegroundProcesses.forAttempt().run({
        tool: "Exec", callId: request.callId ?? "antigravity-cli", prepared, timeoutMs: remaining, signal,
        launch: (options) => launch(options, true),
      });
    } else {
      try {
        const handle = launch({ timeoutMs: remaining, signal });
        await handle.release();
        outcome = await handle.completion;
      } finally { await prepared.cleanup?.(); }
    }
  } catch {
    // Ownership or cleanup could not be proven; whatever ran stays fenced.
    return { text: "", error: `${ANTIGRAVITY_LABEL} process ownership could not be confirmed.`, ...continuity("unknown") };
  }
  stream.end();
  return await settle(outcome, stream.state(), { request, binding, cwd, first, continuity });

  function lost(reason: string): AntigravityRunResult {
    return { text: "", failureKind: "session_continuity_lost", error: `${ANTIGRAVITY_LABEL}: ${reason}`, ...continuity("lost") };
  }
}

function assertCurrentProfile(definition: AntigravityRunRequest["definition"], config: MonoAgentConfig): void {
  const current = config.subagents?.enabled === true ? config.subagents.definitions?.find((profile) => profile.name === definition.name) : undefined;
  if (current?.antigravity === undefined) {
    throw new Refusal(`The "${definition.name}" profile no longer runs in ${ANTIGRAVITY_LABEL}; close this instance (closing needs no run).`);
  }
  if (!sameProfile({ ...current.antigravity, ...(current.effort === undefined ? {} : { effort: current.effort }) }, definition)) {
    throw new Refusal(`The "${definition.name}" profile changed since this subagent started; close it and start another.`);
  }
}

function sameProfile(saved: AntigravityDefinition & { readonly effort?: string }, definition: AntigravityRunRequest["definition"]): boolean {
  const a = definition.antigravity;
  return saved.mode === a.mode && saved.model === a.model && saved.effort === definition.effort
    && (saved.rates?.reference ?? null) === (a.rates?.reference ?? null);
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

async function canonical(path: string): Promise<string | undefined> {
  try { return await realpath(path); } catch { return undefined; }
}

/** The working folder must sit inside an operator root, outside host-private roots and inside the sandbox's writable area. */
async function resolveWorkdir(candidate: string, request: AntigravityRunRequest, deps: AntigravityRunDeps): Promise<string> {
  if (!isAbsolute(candidate)) throw new Refusal("workdir must be an absolute folder.");
  const path = await canonical(candidate);
  const info = path === undefined ? undefined : await stat(path).catch(() => undefined);
  if (path === undefined || !info?.isDirectory()) throw new Refusal("workdir is not an existing folder.");
  const roots = (await Promise.all((deps.config.subagents?.antigravity?.roots ?? [deps.config.runtime.workspace]).map(canonical))).filter((root): root is string => root !== undefined);
  if (!roots.some((root) => within(root, path))) throw new Refusal(`workdir is outside the folders this agent allows for ${ANTIGRAVITY_LABEL} (subagents.antigravity.roots).`);
  const policy = request.sandboxPolicy as SandboxPolicy | undefined;
  const privateRoots = [...deps.privateRoots, ...(policy?.protectedRoots ?? [])];
  for (const root of privateRoots) {
    const resolved = await canonical(root) ?? root;
    if (within(resolved, path) || within(path, resolved)) throw new Refusal("workdir overlaps this agent's private state.");
  }
  if (policy !== undefined && policy.mode === "native") {
    const writable = (await Promise.all([policy.root, ...policy.writableRoots].map((root) => canonical(resolve(policy.root, root))))).filter((root): root is string => root !== undefined);
    if (!writable.some((root) => within(root, path))) throw new Refusal("workdir is outside this agent sandbox's writable folders.");
  }
  return path;
}

async function executableFile(path: string): Promise<string | undefined> {
  const real = await canonical(path);
  if (real === undefined) return undefined;
  const info = await stat(real).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  try { await access(real, fsConstants.X_OK); return real; } catch { return undefined; }
}

/** The configured absolute path, else the first `agy` on the service PATH. Never executed here. */
export async function resolveExecutable(configured: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  if (configured !== undefined) {
    const found = await executableFile(configured);
    if (found === undefined) throw new Refusal(`${ANTIGRAVITY_LABEL} was not found at subagents.antigravity.command. Install it separately, sign in once with \`agy\`, or correct the path.`);
    return found;
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const found = await executableFile(join(dir, "agy"));
    if (found !== undefined) return found;
  }
  throw new Refusal(`${ANTIGRAVITY_LABEL} (agy) was not found on this agent's PATH. Install it separately and sign in once with \`agy\`, or set subagents.antigravity.command.`);
}

function minimalEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_KEYS) if (typeof source[key] === "string") env[key] = source[key]!;
  return { ...env, NO_COLOR: "1", TERM: "dumb" };
}

function firstMessage(request: AntigravityRunRequest): string {
  const deadline = Number.isFinite(request.deadlineAt) ? `\nYour time limit ends at ${new Date(request.deadlineAt!).toISOString()}.` : "";
  return [
    "<operator-instructions>", request.systemPrompt, "</operator-instructions>", "",
    `You are a subagent started by another agent. You cannot see its conversation and cannot ask it questions; reply with your final answer in the shape the task asks for.${deadline}`,
    "", "Task:", request.prompt,
  ].join("\n");
}

async function readBinding(instance: NonNullable<AntigravityRunRequest["instance"]>): Promise<Binding | undefined> {
  const path = antigravityBindingPath(instance.sessionId, instance.sessionsRoot);
  if (!await pathExists(path)) return undefined;
  let value: unknown;
  try { value = JSON.parse(await readBoundedOwnerOnlyFile(path, BINDING_MAX_BYTES, "Antigravity binding")); } catch { throw new Refusal(`${ANTIGRAVITY_LABEL} binding is unreadable; close this instance.`); }
  const record = value as Partial<Binding> | null;
  if (!record || typeof record !== "object" || record.schema !== "mono-agent.antigravity-binding.v1" || typeof record.instanceId !== "string"
    || typeof record.incarnation !== "string" || typeof record.conversationId !== "string" || !CONVERSATION_ID.test(record.conversationId)
    || typeof record.cwd !== "string" || !isAbsolute(record.cwd) || !record.profile || typeof record.profile !== "object") {
    throw new Refusal(`${ANTIGRAVITY_LABEL} binding is invalid; close this instance.`);
  }
  return record as Binding;
}

interface StreamState {
  readonly init?: { readonly conversationId?: string; readonly permissionMode?: string; readonly model?: string };
  readonly envelope?: Record<string, unknown>;
  readonly results: number;
  readonly invalid?: string;
  readonly stopped?: string;
  readonly unrecognizedSteps: number;
  readonly errorSteps: number;
  /** Each DONE agent_response step's own usage, exactly once per step index. */
  readonly requests: readonly RawUsage[];
  readonly requestsConsistent: boolean;
  readonly stderrLines: number;
}

const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/**
 * Bounded NDJSON reader for the agy stream: `init`, `step_update` and one
 * `result`, each with its fields under a key named after the event. Tool steps
 * become the collector's existing events by name only; agent_response steps
 * give per-request usage once per step index; `check` may stop the run early.
 */
function createStreamReader(onEvent: (event: unknown) => void, check: (init: NonNullable<StreamState["init"]>) => string | undefined, stop: () => void) {
  let buffer = "";
  let bytes = 0;
  let init: StreamState["init"];
  let envelope: Record<string, unknown> | undefined;
  let results = 0;
  let invalid: string | undefined;
  let stopped: string | undefined;
  let unrecognizedSteps = 0;
  let errorSteps = 0;
  let stderrLines = 0;
  let requestsConsistent = true;
  const requests = new Map<string, RawUsage>();
  const tools = new Map<string, boolean>();
  const fail = (reason: string) => { if (invalid === undefined) { invalid = reason; stop(); } };
  const line = (text: string) => {
    if (!text.trim() || invalid !== undefined) return;
    if (Buffer.byteLength(text, "utf8") > LINE_MAX_BYTES) { fail("output_too_large"); return; }
    let event: Record<string, unknown> | undefined;
    try { event = object(JSON.parse(text)); } catch { fail("stream_invalid"); return; }
    if (event === undefined) { fail("stream_invalid"); return; }
    const kind = event.event;
    if (kind === "init") {
      const body = object(event.init) ?? {};
      init = { ...(typeof event.conversation_id === "string" ? { conversationId: event.conversation_id } : {}),
        ...(typeof body.permission_mode === "string" ? { permissionMode: body.permission_mode } : {}),
        ...(typeof body.model === "string" ? { model: body.model.slice(0, 128) } : {}) };
      const refused = check(init);
      if (refused !== undefined && stopped === undefined) { stopped = refused; stop(); }
    } else if (kind === "result") {
      results += 1;
      if (results > 1) { fail("stream_invalid"); return; }
      envelope = object(event.result) ?? event;
    } else if (kind === "step_update") step(object(event.step_update) ?? {});
  };
  const step = (body: Record<string, unknown>) => {
    const index = typeof body.step_index === "number" || typeof body.step_index === "string" ? String(body.step_index).slice(0, 64) : undefined;
    const done = body.state === "DONE";
    if (body.step_type === "error_message" || (typeof body.error_message === "string" && body.step_type !== "tool")) { if (done) errorSteps += 1; return; }
    if (body.step_type === "agent_response") {
      const usage = rawUsage(body.usage);
      if (!done || usage === undefined || index === undefined) return;
      const seen = requests.get(index);
      if (seen !== undefined && !sameUsage(seen, usage)) requestsConsistent = false;
      requests.set(index, seen ?? usage);
      return;
    }
    const info = object(body.tool_info);
    const rawName = typeof body.tool_name === "string" ? body.tool_name : info?.name;
    const name = typeof rawName === "string" && TOOL_NAME.test(rawName) ? rawName : undefined;
    if (name === undefined) { if (body.step_type !== "user_input" && body.step_type !== "checkpoint" && done) unrecognizedSteps += 1; return; }
    if (index === undefined) { if (done) unrecognizedSteps += 1; return; }
    // Tool names only: parameters, outputs and errors never leave the child.
    if (!tools.has(index)) {
      tools.set(index, true);
      onEvent({ type: "assistant", message: { content: [{ type: "tool_use", id: `agy-${index}`, name, input: {} }] } });
    }
    if (done && tools.get(index) === true) {
      tools.set(index, false);
      onEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `agy-${index}`, is_error: typeof body.error_message === "string" || info?.error !== undefined }] } });
    }
  };
  return {
    push: (chunk: Buffer) => {
      if (invalid !== undefined) return;
      bytes += chunk.length;
      if (bytes > STDOUT_MAX_BYTES) { fail("output_too_large"); return; }
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) { line(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
      if (Buffer.byteLength(buffer, "utf8") > LINE_MAX_BYTES) fail("output_too_large");
    },
    stderr: (chunk: Buffer) => { for (const byte of chunk) if (byte === 10) stderrLines += 1; },
    end: () => { if (buffer.trim()) line(buffer); buffer = ""; },
    state: (): StreamState => ({ ...(init === undefined ? {} : { init }), ...(envelope === undefined ? {} : { envelope }), results,
      ...(invalid === undefined ? {} : { invalid }), ...(stopped === undefined ? {} : { stopped }),
      unrecognizedSteps, errorSteps, requests: [...requests.values()], requestsConsistent, stderrLines }),
  };
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function rawUsage(value: unknown): RawUsage | undefined {
  const usage = object(value);
  if (usage === undefined) return undefined;
  const input = integer(usage.input_tokens), output = integer(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = integer(usage.cache_read_tokens), thinking = integer(usage.thinking_tokens), total = integer(usage.total_tokens);
  return { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(thinking === undefined ? {} : { thinking }), ...(total === undefined ? {} : { total }) };
}

const USAGE_KEYS = ["input", "output", "cacheRead", "thinking", "total"] as const;
function sameUsage(a: RawUsage, b: RawUsage): boolean { return USAGE_KEYS.every((key) => a[key] === b[key]); }
function addUsage(list: readonly RawUsage[]): RawUsage | undefined {
  if (list.length === 0) return undefined;
  const out: Record<string, number> = {};
  for (const key of USAGE_KEYS) if (list.every((usage) => usage[key] !== undefined)) out[key] = list.reduce((sum, usage) => sum + usage[key]!, 0);
  return out as unknown as RawUsage;
}

/**
 * Map reported counters onto the disjoint categories every rollup adds up.
 * agy reports cached input apart from `input_tokens` (it can exceed it) and
 * counts thinking inside `output_tokens`: `total_tokens` = input + output.
 * Cached input is never subtracted and thinking never added twice; a total
 * the counters do not explain keeps the tokens but makes the price unknown.
 */
export function decomposeAntigravityUsage(usage: RawUsage): { input: number; output: number; cacheRead: number; reasoning?: number; certain: boolean } {
  const cacheRead = usage.cacheRead ?? 0;
  const within = (output: number) => usage.thinking !== undefined && usage.thinking > 0 && usage.thinking <= output ? { reasoning: usage.thinking } : {};
  if (usage.cacheRead !== undefined && usage.total !== undefined) {
    if (usage.total === usage.input + usage.output || usage.total === usage.input + usage.output + cacheRead) {
      return { input: usage.input, output: usage.output, cacheRead, ...within(usage.output), certain: true };
    }
    if (usage.thinking !== undefined && usage.total === usage.input + usage.output + usage.thinking) {
      const output = usage.output + usage.thinking;
      return { input: usage.input, output, cacheRead, ...within(output), certain: true };
    }
  }
  return { input: usage.input, output: usage.output, cacheRead, certain: false };
}

/** One turn's share of a conversation-cumulative counter set, or undefined when it is not a clean difference. */
function delta(current: RawUsage, previous: RawUsage): RawUsage | undefined {
  const out: Record<string, number> = {};
  for (const key of USAGE_KEYS) {
    const a = current[key], b = previous[key];
    if (a === undefined) continue;
    if (b === undefined || a < b) return undefined;
    out[key] = a - b;
  }
  return out as unknown as RawUsage;
}

async function settle(process: ProcessJobProcessResult, stream: StreamState, context: {
  readonly request: AntigravityRunRequest; readonly binding: Binding | undefined; readonly cwd: string; readonly first: boolean;
  readonly continuity: (state: "retained" | "unknown" | "lost") => Partial<AntigravityRunResult>;
}): Promise<AntigravityRunResult> {
  const { request, binding, cwd, first, continuity } = context;
  // Our own halt (a refused init or a bad stream) is a failure, never a parent cancellation.
  const halted = stream.invalid !== undefined || stream.stopped !== undefined;
  const aborted = request.abortSignal.aborted || process.timedOut || (process.aborted && !halted) || process.groupExitConfirmed === false;
  const notes = [
    ...(stream.unrecognizedSteps > 0 ? [`${ANTIGRAVITY_LABEL} reported ${stream.unrecognizedSteps} step${stream.unrecognizedSteps === 1 ? "" : "s"} that could not be shown.`] : []),
    ...(stream.errorSteps > 0 ? [`${ANTIGRAVITY_LABEL} reported ${stream.errorSteps} intermediate error step${stream.errorSteps === 1 ? "" : "s"} (not shown).`] : []),
    ...(stream.stderrLines > 0 ? [`${ANTIGRAVITY_LABEL} wrote ${stream.stderrLines} diagnostic line${stream.stderrLines === 1 ? "" : "s"} (not shown); actions needing approval are declined in headless runs.`] : []),
  ];
  // Requests that settled before anything went wrong are still spent: count them as a floor.
  const floor = (): Partial<AntigravityRunResult> => stream.requests.length === 0 ? {} : turnUsage(undefined, stream, request.definition.antigravity, true);
  if (process.spawnError) return { text: "", error: `${ANTIGRAVITY_LABEL} could not start.`, ...continuity(first ? "unknown" : "retained") };
  if (stream.stopped !== undefined) {
    const lost = stream.stopped.includes("conversation");
    return { text: "", error: `${ANTIGRAVITY_LABEL}: ${stream.stopped}`, ...floor(), ...(lost ? { failureKind: "session_continuity_lost" as const } : {}), ...continuity(lost ? "lost" : "unknown") };
  }
  if (stream.invalid !== undefined || stream.envelope === undefined) {
    const reason = stream.invalid === "output_too_large" ? "its output exceeded the limit" : stream.invalid ? "its output stream was malformed" : "it ended without a result";
    return { text: "", ...(aborted ? { cancelled: true as const } : {}), error: `${ANTIGRAVITY_LABEL}: ${reason}.`, ...floor(), ...continuity("unknown") };
  }
  const envelope = stream.envelope;
  const status = typeof envelope.status === "string" && (STATUSES as readonly string[]).includes(envelope.status) ? envelope.status as Status : undefined;
  const conversationId = typeof envelope.conversation_id === "string" && CONVERSATION_ID.test(envelope.conversation_id) ? envelope.conversation_id : undefined;
  const response = typeof envelope.response === "string" ? envelope.response : "";
  const errorText = typeof envelope.error === "string" ? redactSecrets(envelope.error, { fallback: "[redacted]", maxChars: ERROR_MAX_CHARS }) : undefined;
  const numTurns = integer(envelope.num_turns);
  const cumulative = rawUsage(envelope.usage);

  // Continuity: only an exact, settled result for the bound conversation keeps it.
  let state: "retained" | "unknown" | "lost";
  let bindingError = false;
  if (status === undefined || request.instance === undefined) state = "unknown";
  else if (binding !== undefined) state = conversationId === binding.conversationId && status !== "RUNNING" && !aborted ? "retained" : conversationId !== undefined && conversationId !== binding.conversationId ? "lost" : "unknown";
  else if (conversationId !== undefined && (status === "SUCCESS" || status === "WAITING") && !aborted) {
    try {
      await writeBinding(request, { conversationId, cwd, numTurns, usage: cumulative });
      state = "retained";
    } catch { state = "lost"; bindingError = true; }
  } else state = "unknown";

  // This turn's usage: result usage is cumulative for the conversation, so a
  // follow-up's share is its difference from the last recorded result.
  const fresh = first || binding === undefined;
  const sequenced = fresh || (binding.lastUsage !== undefined && (numTurns === undefined || binding.lastNumTurns === undefined || numTurns === binding.lastNumTurns + 1));
  const share = cumulative === undefined || !sequenced ? undefined : fresh ? cumulative : delta(cumulative, binding.lastUsage!);
  if (binding !== undefined && state === "retained" && cumulative !== undefined) {
    await writeBinding(request, { conversationId: binding.conversationId, cwd, numTurns, usage: cumulative }, binding).catch(() => undefined);
  }
  const usage = turnUsage(share, stream, request.definition.antigravity, cumulative === undefined && stream.requests.length > 0);
  const usageNote = cumulative !== undefined && share === undefined && stream.requests.length === 0
    ? [`${ANTIGRAVITY_LABEL} usage for this follow-up could not be separated from the conversation total, so it is not counted and its cost is unknown.`] : [];

  const base = { ...usage, ...continuity(state) };
  const text = [response.trim(), ...[...notes, ...usageNote].map((note) => `\n[note] ${note}`)].filter(Boolean).join("\n").trim();
  if (bindingError) return { ...base, text, failureKind: "session_continuity_lost", error: `${ANTIGRAVITY_LABEL} answered, but its conversation could not be recorded; close this instance.` };
  if (state === "lost" && conversationId !== undefined && binding !== undefined) {
    return { ...base, text, failureKind: "session_continuity_lost", error: `${ANTIGRAVITY_LABEL} answered in a different conversation than this instance's; nothing was retained. Close it and start another.` };
  }
  if (aborted) return { ...base, text, cancelled: true };
  if (status === "SUCCESS") return { ...base, text: response.trim().length === 0 ? "" : text };
  const reason = status === "WAITING" ? "stopped waiting for approval or input that a headless run cannot give"
    : status === "RUNNING" ? "ended before finishing" : `${status?.toLowerCase() ?? "unknown status"}${errorText ? `: ${errorText}` : ""}`;
  return { ...base, text, error: `${ANTIGRAVITY_LABEL} ${reason}.` };
}

/**
 * Tokens and an estimated price for one turn. Per-request step usage is the
 * preferred evidence: when it adds up exactly to the turn's share of the
 * cumulative result, each request is priced on its own (request-size tiers
 * apply as for a Pi request). Otherwise the share is priced as a whole run,
 * which only a linear tariff allows. `floorOnly` marks tokens that may be
 * incomplete (no final result): their price is a known floor, not a total.
 */
function turnUsage(share: RawUsage | undefined, stream: StreamState, profile: AntigravityDefinition, floorOnly: boolean): Partial<AntigravityRunResult> {
  const steps = stream.requestsConsistent ? addUsage(stream.requests) : undefined;
  const perRequest = steps !== undefined && (floorOnly || (share !== undefined && sameUsage(steps, share)));
  const turn = floorOnly ? steps : share;
  if (turn === undefined) return share === undefined && !floorOnly ? {} : { cost: { total: null } };
  const split = decomposeAntigravityUsage(turn);
  const reference = profile.rates?.reference ?? (profile.model === undefined ? undefined : exactCatalogRatesReference(profile.model));
  let cost: number | null = null;
  let known = 0;
  let pricedAs: string | undefined;
  const parts: { readonly usage: RawUsage; readonly granularity: "request" | "run" }[] = perRequest
    ? stream.requests.map((usage) => ({ usage, granularity: "request" })) : [{ usage: turn, granularity: "run" }];
  let certain = split.certain;
  for (const [index, part] of parts.entries()) {
    const each = decomposeAntigravityUsage(part.usage);
    certain &&= each.certain;
    const priced = each.certain ? aggregateBilling({ input: each.input, output: each.output, cacheRead: each.cacheRead, cacheWriteReported: false, granularity: part.granularity }, { reference }) : { cost: null };
    known += priced.cost ?? ("knownCostUsd" in priced && typeof priced.knownCostUsd === "number" ? priced.knownCostUsd : 0);
    if ("pricedAs" in priced && priced.pricedAs !== undefined) pricedAs = priced.pricedAs;
    cost = index === 0 ? priced.cost ?? null : cost === null || priced.cost === null || priced.cost === undefined ? null : cost + priced.cost;
  }
  if (!certain || floorOnly) cost = null;
  return {
    usage: { input: split.input, output: split.output, cacheRead: split.cacheRead, cacheWrite: 0, ...(split.reasoning === undefined ? {} : { reasoning: split.reasoning }) },
    cost: { total: cost, ...(cost === null && known > 0 ? { knownCostUsd: known } : {}) },
    ...(pricedAs === undefined ? {} : { pricedAs }),
  };
}

async function writeBinding(request: AntigravityRunRequest, next: { conversationId: string; cwd: string; numTurns: number | undefined; usage: RawUsage | undefined }, previous?: Binding): Promise<void> {
  const instance = request.instance!;
  const value: Binding = {
    schema: "mono-agent.antigravity-binding.v1", instanceId: instance.id, incarnation: instance.incarnation!, conversationId: next.conversationId, cwd: next.cwd,
    profile: previous?.profile ?? { ...request.definition.antigravity, ...(request.definition.effort === undefined ? {} : { effort: request.definition.effort }) },
    ...(next.usage === undefined ? {} : { lastUsage: next.usage }), ...(next.numTurns === undefined ? {} : { lastNumTurns: next.numTurns }),
  };
  const path = antigravityBindingPath(instance.sessionId, instance.sessionsRoot);
  // Create-only on a first turn: an existing binding is never silently replaced.
  if (previous === undefined && await pathExists(path)) throw new Error("Antigravity binding already exists.");
  await ensureOwnerOnlyDirectory(instance.sessionsRoot);
  await writeJsonAtomic(path, value, true, BINDING_MAX_BYTES);
}

export { ANTIGRAVITY_CLI_ROUTE };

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

/**
 * How `usage` behaves on a resumed conversation. Unverified until the opt-in
 * real smoke settles it: follow-up turns then report their usage as unknown
 * rather than risk counting a conversation total again.
 */
export type AntigravityUsageScope = "unverified" | "run" | "conversation";
export const ANTIGRAVITY_USAGE_SCOPE: AntigravityUsageScope = "unverified";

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
  readonly usageScope?: AntigravityUsageScope;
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

interface RawUsage { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly thinking?: number; readonly total?: number }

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

  const stream = createStreamReader(request.definition.name, request.onEvent);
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
        tool: "Exec", callId: request.callId ?? "antigravity-cli", prepared, timeoutMs: remaining, signal: request.abortSignal,
        launch: (options) => launch(options, true),
      });
    } else {
      try {
        const handle = launch({ timeoutMs: remaining, signal: request.abortSignal });
        await handle.release();
        outcome = await handle.completion;
      } finally { await prepared.cleanup?.(); }
    }
  } catch {
    // Ownership or cleanup could not be proven; whatever ran stays fenced.
    return { text: "", error: `${ANTIGRAVITY_LABEL} process ownership could not be confirmed.`, ...continuity("unknown") };
  }
  stream.end();
  return await settle(outcome, stream.state(), { request, binding, cwd, first, continuity, deps });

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
  readonly envelope?: Record<string, unknown>;
  readonly results: number;
  readonly invalid?: string;
  readonly unrecognizedSteps: number;
  readonly stderrLines: number;
}

/** Bounded NDJSON reader that turns recognized tool steps into the collector's existing events. */
function createStreamReader(profileName: string, onEvent: (event: unknown) => void) {
  let buffer = "";
  let bytes = 0;
  let envelope: Record<string, unknown> | undefined;
  let results = 0;
  let invalid: string | undefined;
  let unrecognizedSteps = 0;
  let stderrLines = 0;
  const open = new Map<string, boolean>();
  const fail = (reason: string) => { invalid ??= reason; };
  const line = (text: string) => {
    if (!text.trim() || invalid) return;
    if (Buffer.byteLength(text, "utf8") > LINE_MAX_BYTES) { fail("output_too_large"); return; }
    let event: unknown;
    try { event = JSON.parse(text); } catch { fail("stream_invalid"); return; }
    if (!event || typeof event !== "object" || Array.isArray(event)) { fail("stream_invalid"); return; }
    const record = event as Record<string, unknown>;
    const kind = record.event ?? record.type;
    if (kind === "result") {
      results += 1;
      if (results > 1) { fail("stream_invalid"); return; }
      envelope = record.result !== null && typeof record.result === "object" && !Array.isArray(record.result) ? record.result as Record<string, unknown> : record;
    } else if (kind === "step_update") step(record);
  };
  const step = (record: Record<string, unknown>) => {
    const body = record.step !== null && typeof record.step === "object" ? record.step as Record<string, unknown> : record;
    if (body.step_type !== "tool") return;
    const info = body.tool_info !== null && typeof body.tool_info === "object" ? body.tool_info as Record<string, unknown> : undefined;
    const rawId = body.step_id ?? body.step_index ?? body.id;
    const id = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).slice(0, 64) : undefined;
    const name = typeof info?.name === "string" && TOOL_NAME.test(info.name) ? info.name : undefined;
    if (id === undefined || name === undefined) { unrecognizedSteps += 1; return; }
    // Tool names only: parameters, outputs and errors never leave the child.
    if (!open.has(id)) {
      open.set(id, true);
      onEvent({ type: "assistant", message: { content: [{ type: "tool_use", id: `agy-${id}`, name, input: {} }] } });
    }
    const done = info?.output !== undefined || info?.error !== undefined;
    if (done && open.get(id) === true) {
      open.set(id, false);
      onEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `agy-${id}`, is_error: info?.error !== undefined }] } });
    }
  };
  return {
    push: (chunk: Buffer) => {
      if (invalid) return;
      bytes += chunk.length;
      if (bytes > STDOUT_MAX_BYTES) { fail("output_too_large"); return; }
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) { line(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
      if (Buffer.byteLength(buffer, "utf8") > LINE_MAX_BYTES) fail("output_too_large");
    },
    stderr: (chunk: Buffer) => { for (const byte of chunk) if (byte === 10) stderrLines += 1; },
    end: () => { if (buffer.trim()) line(buffer); buffer = ""; },
    state: (): StreamState => ({ ...(envelope === undefined ? {} : { envelope }), results, ...(invalid === undefined ? {} : { invalid }), unrecognizedSteps, stderrLines }),
  };
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function rawUsage(value: unknown): RawUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const usage = value as Record<string, unknown>;
  const input = integer(usage.input_tokens), output = integer(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = integer(usage.cache_read_tokens), thinking = integer(usage.thinking_tokens), total = integer(usage.total_tokens);
  return { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(thinking === undefined ? {} : { thinking }), ...(total === undefined ? {} : { total }) };
}

/**
 * Split reported counters into the disjoint categories every rollup adds up,
 * using `total_tokens` to tell whether cached input sits inside `input` and
 * thinking inside `output`. Anything the counters cannot prove is "certain:
 * false": the tokens stay, the price becomes unknown.
 */
export function decomposeAntigravityUsage(usage: RawUsage): { input: number; output: number; cacheRead: number; reasoning?: number; certain: boolean } {
  const cache = usage.cacheRead;
  const inclusiveInput = cache !== undefined && cache <= usage.input ? usage.input - cache : undefined;
  const reasoningWithin = (output: number) => usage.thinking !== undefined && usage.thinking > 0 && usage.thinking <= output ? { reasoning: usage.thinking } : {};
  if (cache !== undefined && usage.total !== undefined) {
    if (inclusiveInput !== undefined && usage.total === usage.input + usage.output) return { input: inclusiveInput, output: usage.output, cacheRead: cache, ...reasoningWithin(usage.output), certain: true };
    if (inclusiveInput !== undefined && usage.thinking !== undefined && usage.total === usage.input + usage.output + usage.thinking) {
      const output = usage.output + usage.thinking;
      return { input: inclusiveInput, output, cacheRead: cache, ...reasoningWithin(output), certain: true };
    }
    if (usage.total === usage.input + usage.output + cache) return { input: usage.input, output: usage.output, cacheRead: cache, ...reasoningWithin(usage.output), certain: true };
  }
  return { input: inclusiveInput ?? usage.input, output: usage.output, cacheRead: cache ?? 0, certain: false };
}

function delta(current: RawUsage, previous: RawUsage | undefined): RawUsage | undefined {
  if (previous === undefined) return current;
  const keys = ["input", "output", "cacheRead", "thinking", "total"] as const;
  const out: Record<string, number> = {};
  for (const key of keys) {
    const a = current[key], b = previous[key];
    if (a === undefined) continue;
    if (b === undefined || a < b) return undefined;
    out[key] = a - b;
  }
  return out as unknown as RawUsage;
}

async function settle(process: ProcessJobProcessResult, stream: StreamState, context: {
  readonly request: AntigravityRunRequest; readonly binding: Binding | undefined; readonly cwd: string; readonly first: boolean;
  readonly continuity: (state: "retained" | "unknown" | "lost") => Partial<AntigravityRunResult>; readonly deps: AntigravityRunDeps;
}): Promise<AntigravityRunResult> {
  const { request, binding, cwd, first, continuity, deps } = context;
  const aborted = request.abortSignal.aborted || process.aborted || process.timedOut || process.groupExitConfirmed === false;
  const notes = [
    ...(stream.unrecognizedSteps > 0 ? [`${ANTIGRAVITY_LABEL} reported ${stream.unrecognizedSteps} step${stream.unrecognizedSteps === 1 ? "" : "s"} that could not be shown.`] : []),
    ...(stream.stderrLines > 0 ? [`${ANTIGRAVITY_LABEL} wrote ${stream.stderrLines} diagnostic line${stream.stderrLines === 1 ? "" : "s"} (not shown); actions needing approval are declined in headless runs.`] : []),
  ];
  if (process.spawnError) return { text: "", error: `${ANTIGRAVITY_LABEL} could not start.`, ...continuity(first ? "unknown" : "retained") };
  if (stream.invalid !== undefined || stream.envelope === undefined) {
    const reason = stream.invalid === "output_too_large" ? "its output exceeded the limit" : stream.invalid ? "its output stream was malformed" : "it ended without a result";
    return { text: "", ...(aborted ? { cancelled: true as const } : {}), error: `${ANTIGRAVITY_LABEL}: ${reason}.`, ...continuity("unknown") };
  }
  const envelope = stream.envelope;
  const status = typeof envelope.status === "string" && (STATUSES as readonly string[]).includes(envelope.status) ? envelope.status as Status : undefined;
  const conversationId = typeof envelope.conversation_id === "string" && CONVERSATION_ID.test(envelope.conversation_id) ? envelope.conversation_id : undefined;
  const response = typeof envelope.response === "string" ? envelope.response : "";
  const errorText = typeof envelope.error === "string" ? redactSecrets(envelope.error, { fallback: "[redacted]", maxChars: ERROR_MAX_CHARS }) : undefined;
  const numTurns = integer(envelope.num_turns);
  const reported = rawUsage(envelope.usage);

  // Continuity: only an exact, settled result for the bound conversation keeps it.
  let state: "retained" | "unknown" | "lost";
  let bindingError = false;
  if (status === undefined) state = "unknown";
  else if (request.instance === undefined) state = "unknown";
  else if (binding !== undefined) state = conversationId === binding.conversationId && status !== "RUNNING" && !aborted ? "retained" : conversationId !== undefined && conversationId !== binding.conversationId ? "lost" : "unknown";
  else if (conversationId !== undefined && (status === "SUCCESS" || status === "WAITING") && !aborted) {
    try {
      await writeBinding(request, { conversationId, cwd, numTurns, usage: reported });
      state = "retained";
    } catch { state = "lost"; bindingError = true; }
  } else state = "unknown";

  // Usage of this turn only: never a conversation total twice.
  const scope = deps.usageScope ?? ANTIGRAVITY_USAGE_SCOPE;
  const turnUsage = reported === undefined ? undefined : first || binding === undefined ? reported
    : scope === "run" ? reported : scope === "conversation" ? delta(reported, binding.lastUsage) : undefined;
  if (binding !== undefined && state === "retained" && reported !== undefined) {
    await writeBinding(request, { conversationId: binding.conversationId, cwd, numTurns, usage: reported }, binding).catch(() => undefined);
  }
  const usageNote = reported !== undefined && turnUsage === undefined ? [`${ANTIGRAVITY_LABEL} follow-up usage is not counted: its per-turn scope is unverified, so cost is unknown.`] : [];
  const usage = usageFields(turnUsage, request.definition.antigravity, reported !== undefined);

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

function usageFields(turn: RawUsage | undefined, profile: AntigravityDefinition, observed: boolean): Partial<AntigravityRunResult> {
  if (turn === undefined) return observed ? { cost: { total: null } } : {};
  const split = decomposeAntigravityUsage(turn);
  const reference = profile.rates?.reference ?? (profile.model === undefined ? undefined : exactCatalogRatesReference(profile.model));
  const priced = split.certain ? aggregateBilling({ input: split.input, output: split.output, cacheRead: split.cacheRead, cacheWriteReported: false }, { reference }) : { cost: null };
  return {
    usage: { input: split.input, output: split.output, cacheRead: split.cacheRead, cacheWrite: 0, ...(split.reasoning === undefined ? {} : { reasoning: split.reasoning }) },
    cost: { total: priced.cost ?? null, ...(priced.knownCostUsd === undefined ? {} : { knownCostUsd: priced.knownCostUsd }) },
    ...("pricedAs" in priced && priced.pricedAs !== undefined ? { pricedAs: priced.pricedAs } : {}),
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

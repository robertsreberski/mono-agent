import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, realpath, rm, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { MonoAgentConfig, MonoAgentSubagentConfig } from "@mono-agent/config";
import { aggregateBilling, exactCatalogRatesReference } from "@mono-agent/turn/host";
import { prepareSandboxedCommand } from "@mono-agent/turn/host/sandbox";
import type { OwnedForegroundProcesses, ProcessJobProcessHandle, ProcessJobProcessResult, SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { startPreparedProcess } from "@mono-agent/turn/tools";

import { redactSecrets } from "../diagnostics/redact-secrets.js";
import { ANTIGRAVITY_MODEL_ID as ANTIGRAVITY_MODEL_ID_RE, antigravityModelVariant } from "@mono-agent/contracts";

import { ensureOwnerOnlyDirectory, pathExists, readBoundedOwnerOnlyFile, writeJsonAtomic } from "../durable-state/private-files.js";

/**
 * One child turn through the official, unmodified Antigravity CLI in headless
 * mode. The operator chose this route for a saved profile; this module only
 * launches `agy` with a fixed argument list, a minimal environment and the
 * child's inherited sandbox, waits for its `init` event to prove the pinned
 * model, the request-review permission mode and the conversation, and only
 * then sends the task on stdin. It reads the bounded NDJSON stream fenced to
 * that conversation. It never reads Antigravity credentials, never retries,
 * and never falls back to the built-in runtime or to `--continue`.
 *
 * Persistent instances bind their Antigravity conversation in an owner-only
 * file beside the instance's own durable session, so the instance registry,
 * process jobs and recovery stay exactly the ones every subagent uses.
 */

const ANTIGRAVITY_LABEL = "Antigravity CLI";
const ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"] as const;
const LINE_MAX_BYTES = 256 * 1024;
const STDOUT_MAX_BYTES = 8 * 1024 * 1024;
const PROMPT_MAX_BYTES = 1024 * 1024;
const ERROR_MAX_CHARS = 300;
const BINDING_MAX_BYTES = 16 * 1024;
/** agy 1.5.x reports `init` within a few seconds of starting, before it reads any input. */
const INIT_TIMEOUT_MS = 30_000;
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/u;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/u;
const PERMISSION_MODE = "request-review";
/** What `init` reports under `--dangerously-skip-permissions` (agy 1.5.32); expected for that mode only. */
const SKIP_PERMISSION_MODE = "always-proceed";
/** Read only: every write, command, MCP tool and web action is denied, so only reads remain (verified against agy 1.5.32). */
const READ_ONLY_DENY = ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "download_url(*)", "read_url(*)"] as const;
const ANTIGRAVITY_EFFORTS: readonly string[] = ["none", "low", "medium", "high", "xhigh", "max"];
const STATUSES = ["SUCCESS", "ERROR", "CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"] as const;
type Status = typeof STATUSES[number];

/**
 * agy model IDs that carry their effort in the name, each verified against
 * agy 1.5.32 `agy models`, priced at the one catalog model they run. Exact
 * IDs only: no prefix or suffix matching.
 */
const VERIFIED_RATES: ReadonlyMap<string, string> = new Map(
  ["low", "medium", "high", "xhigh"].map((effort) => [`gemini-4-hydrogen-${effort}`, "google:gemini-4-hydrogen"]),
);

type AntigravityDefinition = NonNullable<MonoAgentSubagentConfig["antigravity"]>;

export interface AntigravityRunRequest {
  readonly definition: { readonly name: string; readonly effort?: string; readonly timeoutMs?: number; readonly antigravity: AntigravityDefinition };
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
  /** The profile as the configuration running now defines it; undefined when it is gone or no longer enabled. */
  readonly current: { readonly systemPrompt: string; readonly effort?: string; readonly timeoutMs?: number; readonly antigravity?: AntigravityDefinition } | undefined;
  /** Host state no child may work in or contain (registry, job and session stores, artifacts, credentials). */
  readonly privateRoots: () => Promise<readonly string[]>;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Tests only: how long `init` may take. */
  readonly initTimeoutMs?: number;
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

/**
 * What a conversation was authorized with: the mode, the pinned model when
 * the profile has no choices, the time per run and the instructions. The
 * selected model and effort are the route, checked against the current
 * approved choices on every turn instead.
 */
type BoundProfile = { readonly mode: AntigravityDefinition["mode"]; readonly pin?: string | null; readonly timeoutMs?: number; readonly instructions: string };

interface Binding {
  readonly schema: "mono-agent.antigravity-binding.v1";
  readonly instanceId: string;
  readonly incarnation: string;
  readonly conversationId: string;
  readonly cwd: string;
  readonly profile: BoundProfile;
  /** The exact `agy` file this conversation started with. */
  readonly executable: { readonly path: string; readonly identity: string };
  /**
   * The conversation's cumulative usage as of the last settled result. Removed
   * before every further turn and written back only from that turn's own
   * result, so a missing or interrupted result never leaves a stale baseline.
   */
  readonly lastUsage?: RawUsage;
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

/**
 * The rates that price one model's usage: its approved choice's rates, a
 * single pin's `antigravityRates`, a verified agy model ID, else an exact
 * unambiguous catalog match. Never another model's rates.
 */
export function antigravityRatesReference(profile: AntigravityDefinition, model: string | undefined = profile.model): string | undefined {
  if (profile.choices !== undefined) {
    const choice = profile.choices.find((entry) => entry.model === model);
    if (choice?.rates !== undefined) return choice.rates.reference;
  } else if (profile.rates !== undefined && model === profile.model) return profile.rates.reference;
  if (model === undefined) return undefined;
  return VERIFIED_RATES.get(model) ?? exactCatalogRatesReference(model);
}

/**
 * Fixed session settings. Request-review permissions with Antigravity's own
 * mode; read-only adds deny rules for writes, commands, MCP and web actions.
 * Deny rules are sent only when read-only or the operator set
 * `subagents.antigravity.deny`, so in every other case your own Antigravity
 * permission lists stay exactly as you wrote them.
 */
export function antigravitySessionSettings(mode: AntigravityDefinition["mode"], operatorDeny: readonly string[] = []): string {
  const deny = [...(mode === "read-only" ? READ_ONLY_DENY : []), ...operatorDeny];
  return JSON.stringify({ agentMode: mode === "auto" || mode === "accept-edits" ? mode : "", toolPermission: PERMISSION_MODE,
    allowNonWorkspaceAccess: false, enableTerminalSandbox: true, ...(deny.length === 0 ? {} : { permissions: { deny: [...new Set(deny)] } }) });
}

/** The complete argv after the executable. No operator or model text reaches it except validated IDs. */
export function antigravityArgs(profile: AntigravityDefinition, effort: string | undefined, conversationId: string | undefined, timeLimitMs: number, operatorDeny: readonly string[] = []): string[] {
  return [
    "--input-format", "stream-json", "--output-format", "stream-json",
    "--disable-slash-commands", "--print-timeout", `${Math.max(1, Math.ceil(timeLimitMs / 1000))}s`, "--sandbox",
    "--settings", antigravitySessionSettings(profile.mode, operatorDeny),
    ...(profile.mode === "auto" || profile.mode === "accept-edits" ? ["--mode", profile.mode] : []),
    // Only ever the operator's explicit, reviewed choice; never a fallback.
    ...(profile.mode === "skip-permissions" ? ["--dangerously-skip-permissions"] : []),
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
  let executable: { readonly path: string; readonly identity: string };
  try {
    if ((deps.platform ?? process.platform) === "win32") throw new Refusal(`${ANTIGRAVITY_LABEL} subagents are supported on macOS and Linux only.`);
    assertCurrentProfile(request, deps.current);
    if (instance !== undefined) {
      if (instance.incarnation === undefined) throw new Refusal(`${ANTIGRAVITY_LABEL} instance identity is unavailable; close it and start another.`);
      binding = await readBinding(instance);
      if (first && binding !== undefined) return lost("an Antigravity conversation is already bound to a first turn; close this instance and start another.");
      if (!first) {
        if (binding === undefined || binding.incarnation !== instance.incarnation || binding.instanceId !== instance.id) {
          return lost("this instance has no Antigravity conversation bound to it (its first turn never completed one); close it and start another with the context it needs.");
        }
        if (!sameProfile(binding.profile, boundProfile(request))) throw new Refusal(`The "${request.definition.name}" profile changed since this instance started; close it and start another.`);
      }
    }
    cwd = await resolveWorkdir(binding?.cwd ?? request.workdir ?? request.cwd ?? deps.config.runtime.workspace, request, deps);
    if (binding !== undefined && cwd !== binding.cwd) throw new Refusal("This instance's working folder is no longer the one it started in; close it and start another.");
    executable = await resolveExecutable(deps.config.subagents?.antigravity?.command, deps.env ?? process.env);
    if (binding !== undefined && (binding.executable.path !== executable.path || binding.executable.identity !== executable.identity)) {
      throw new Refusal(`${ANTIGRAVITY_LABEL} was updated or replaced since this instance started; close it and start another.`);
    }
  } catch (error) {
    if (error instanceof Refusal) return refuse(error.message);
    throw error;
  }

  const input = `${JSON.stringify({ event: "user", message: { content: first ? firstMessage(request) : request.prompt } })}\n`;
  if (Buffer.byteLength(input, "utf8") > PROMPT_MAX_BYTES) return refuse(`The task is too large to send to ${ANTIGRAVITY_LABEL} (over 1 MiB).`);
  const remaining = Number.isFinite(request.deadlineAt) ? Math.max(1, Math.floor(request.deadlineAt! - Date.now())) : 14_400_000;
  const env = minimalEnvironment(deps.env ?? process.env);
  const policy = request.sandboxPolicy as SandboxPolicy | undefined;
  let prepared;
  try {
    prepared = await prepareSandboxedCommand({
      ...(policy === undefined ? {} : { policy }),
      ...(request.sandboxEngine === undefined ? {} : { engine: request.sandboxEngine as SandboxEngine }),
      command: { command: executable.path, args: antigravityArgs(request.definition.antigravity, request.definition.effort, binding?.conversationId, remaining, deps.config.subagents?.antigravity?.deny ?? []), cwd, env },
    });
  } catch {
    return refuse(`This agent's sandbox could not prepare ${ANTIGRAVITY_LABEL}; nothing ran.`);
  }
  if (policy?.mode === "native" && !prepared.sandboxed) {
    await prepared.cleanup?.();
    return refuse(`This agent's sandbox could not confine ${ANTIGRAVITY_LABEL}; nothing ran.`);
  }
  if (prepared.separateProcessGroup === true) {
    // The all-network sandbox runner starts the command in a group of its own,
    // which this agent cannot stop or wait for: refuse rather than lose it.
    await prepared.cleanup?.();
    return refuse(`This agent's all-network sandbox runs commands where ${ANTIGRAVITY_LABEL} could not be reliably stopped; nothing ran. Use a sandbox network allowlist or turn the sandbox off for this agent.`);
  }
  if (binding?.lastUsage !== undefined) {
    // Consume the baseline: only this turn's own settled result may restore it.
    try { await writeBinding(request, { ...binding, lastUsage: undefined }, binding); } catch {
      await prepared.cleanup?.();
      return refuse(`${ANTIGRAVITY_LABEL} conversation record could not be updated; nothing ran.`);
    }
  }

  const halt = new AbortController();
  const signal = AbortSignal.any([request.abortSignal, halt.signal]);
  let handle: ProcessJobProcessHandle | undefined;
  let inputSent = false;
  let initTimer: ReturnType<typeof setTimeout> | undefined;
  const initTimeoutMs = deps.initTimeoutMs ?? INIT_TIMEOUT_MS;
  const stream = createStreamReader({
    onEvent: request.onEvent,
    check: (init) => checkInit(init, request.definition.antigravity, binding),
    // Only after the CLI proved its model, mode and conversation does the task leave this host.
    deliver: () => {
      if (initTimer !== undefined) clearTimeout(initTimer);
      if (signal.aborted || handle?.finishInput === undefined) return false;
      inputSent = handle.finishInput(input);
      return inputSent;
    },
    stop: () => halt.abort(),
  });
  const childEnv = Object.fromEntries(Object.entries(prepared.env ?? env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const launch = (options: { timeoutMs?: number; signal?: AbortSignal; maxBufferBytes?: number } = {}) => {
    // Always the gated launcher with its process-group wait: the CLI's own descendants are part of the run.
    const started = startPreparedProcess(
      { command: prepared.command, args: [...prepared.args], cwd: prepared.cwd, env: childEnv,
        ...(prepared.bindSandboxSocketLifetime === undefined ? {} : { bindSandboxSocketLifetime: prepared.bindSandboxSocketLifetime }) },
      { ...options, deferredInput: true, outputMode: "stream", onStdout: stream.push, onStderr: stream.stderr, waitForProcessGroup: true, exactEnvironment: true });
    handle = started;
    initTimer = setTimeout(() => stream.expire(`it did not report its model, permission mode and conversation within ${Math.round(initTimeoutMs / 1000)} seconds, so it was stopped before it received the task.`), initTimeoutMs);
    initTimer.unref?.();
    return started;
  };
  let outcome: ProcessJobProcessResult;
  try {
    if (request.ownedForegroundProcesses !== undefined) {
      // A detached child's CLI is owned by its job, so stop and restart reap its group.
      outcome = await request.ownedForegroundProcesses.forAttempt().run({
        tool: "Exec", callId: request.callId ?? "antigravity-cli", prepared, timeoutMs: remaining, signal, launch,
      });
    } else {
      const started = launch({ timeoutMs: remaining, signal });
      // Nothing is released after a stop: the gate then exits without starting the CLI.
      if (signal.aborted) started.cancel();
      else await started.release().catch(() => started.cancel());
      outcome = await started.completion;
      if (outcome.groupExitConfirmed === false) throw new Error("Antigravity CLI process-group exit is unconfirmed.");
      await prepared.cleanup?.();
    }
  } catch {
    // Ownership or cleanup could not be proven; whatever ran stays fenced and its sandbox files stay in place.
    return { text: "", error: `${ANTIGRAVITY_LABEL} process ownership could not be confirmed.`, ...continuity("unknown") };
  } finally {
    if (initTimer !== undefined) clearTimeout(initTimer);
  }
  stream.end();
  return await settle(outcome, stream.state(), { request, binding, cwd, executable, first, inputSent, continuity, ...(deps.current?.antigravity === undefined ? {} : { pricing: deps.current.antigravity }) });

  function lost(reason: string): AntigravityRunResult {
    return { text: "", failureKind: "session_continuity_lost", error: `${ANTIGRAVITY_LABEL}: ${reason}`, ...continuity("lost") };
  }
}

/** Everything the CLI must prove before it gets the task. */
function checkInit(init: InitFacts, profile: AntigravityDefinition, binding: Binding | undefined): string | undefined {
  if (init.conversationId === undefined || !CONVERSATION_ID.test(init.conversationId)) return "it did not report a valid conversation, so it was stopped before it received the task.";
  if (binding !== undefined && init.conversationId !== binding.conversationId) return "it resumed a different conversation than this instance's, so it was stopped before it received the task.";
  // No fallback: the CLI must report starting on exactly the pinned model.
  if (init.model === undefined || (profile.model !== undefined && init.model !== profile.model)) return "it did not report starting on the selected model, so it was stopped before it received the task.";
  // Skipped permissions must show as such; every other mode must keep request-review.
  if (profile.mode === "skip-permissions" ? init.permissionMode !== SKIP_PERMISSION_MODE : init.permissionMode !== PERMISSION_MODE) {
    return `it did not report the ${profile.mode === "skip-permissions" ? "always-proceed (skipped permissions)" : "request-review"} permission mode, so it was stopped before it received the task.`;
  }
  return undefined;
}

function authority(antigravity: AntigravityDefinition, timeoutMs: number | undefined, systemPrompt: string): BoundProfile {
  return { mode: antigravity.mode, pin: antigravity.choices === undefined ? antigravity.model ?? null : null,
    ...(timeoutMs === undefined ? {} : { timeoutMs }), instructions: sha256(systemPrompt) };
}

function boundProfile(request: AntigravityRunRequest): BoundProfile {
  return authority(request.definition.antigravity, request.definition.timeoutMs, request.systemPrompt);
}

/**
 * The profile this subagent runs must still be the one the operator's current
 * configuration defines, and this turn's model and effort must still be one
 * of its currently approved routes: a revoked choice fails before anything runs.
 */
function assertCurrentProfile(request: AntigravityRunRequest, current: AntigravityRunDeps["current"]): void {
  if (current?.antigravity === undefined) {
    throw new Refusal(`The "${request.definition.name}" profile no longer runs in ${ANTIGRAVITY_LABEL}; close this instance (closing needs no run).`);
  }
  if (!sameProfile(authority(current.antigravity, current.timeoutMs, current.systemPrompt), boundProfile(request))) {
    throw new Refusal(`The "${request.definition.name}" profile changed since this subagent started; close it and start another.`);
  }
  const selected = request.definition.antigravity.model;
  // Approved under the same name it had when this subagent started: a swapped mapping never runs another model than advertised.
  const startedAs = request.definition.antigravity.choices?.find((choice) => choice.model === selected)?.name;
  const allowed = current.antigravity.choices === undefined ? selected === current.antigravity.model && request.definition.antigravity.choices === undefined
    : startedAs !== undefined && current.antigravity.choices.some((choice) => choice.model === selected && choice.name === startedAs);
  if (!allowed) throw new Refusal(`${selected ?? "Antigravity's default model"} is no longer an approved ${ANTIGRAVITY_LABEL} model for "${request.definition.name}"; nothing ran. Pick an approved model or close this instance.`);
  const effort = request.definition.effort;
  const variant = selected === undefined ? undefined : antigravityModelVariant(selected);
  if (effort !== undefined && (!ANTIGRAVITY_EFFORTS.includes(effort) || (variant !== undefined && effort !== variant.effort))) {
    throw new Refusal(`Effort "${effort}" does not fit ${selected}; nothing ran.`);
  }
}

function sameProfile(a: BoundProfile, b: BoundProfile): boolean {
  return a.mode === b.mode && (a.pin ?? null) === (b.pin ?? null) && a.timeoutMs === b.timeoutMs && a.instructions === b.instructions;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

async function canonical(path: string): Promise<string | undefined> {
  try { return await realpath(path); } catch { return undefined; }
}

/**
 * The working folder must sit inside an operator root and inside the sandbox's
 * writable area, and never overlap host-private state, whether or not a
 * sandbox is on: Antigravity reads its whole working folder.
 */
async function resolveWorkdir(candidate: string, request: AntigravityRunRequest, deps: AntigravityRunDeps): Promise<string> {
  if (!isAbsolute(candidate)) throw new Refusal("workdir must be an absolute folder.");
  const path = await canonical(candidate);
  const info = path === undefined ? undefined : await stat(path).catch(() => undefined);
  if (path === undefined || !info?.isDirectory()) throw new Refusal("workdir is not an existing folder.");
  const roots = (await Promise.all((deps.config.subagents?.antigravity?.roots ?? [deps.config.runtime.workspace]).map(canonical))).filter((root): root is string => root !== undefined);
  if (!roots.some((root) => within(root, path))) throw new Refusal(`workdir is outside the folders this agent allows for ${ANTIGRAVITY_LABEL} (subagents.antigravity.roots).`);
  const policy = request.sandboxPolicy as SandboxPolicy | undefined;
  let privateRoots: readonly string[];
  try { privateRoots = await deps.privateRoots(); } catch { throw new Refusal(`This agent's private state could not be located, so ${ANTIGRAVITY_LABEL} was not started.`); }
  for (const root of [...privateRoots, ...(policy?.protectedRoots ?? [])]) {
    const lexical = resolve(root);
    const resolved = await canonical(lexical) ?? lexical;
    if ([lexical, resolved].some((entry) => within(entry, path) || within(path, entry))) throw new Refusal("workdir overlaps this agent's private state.");
  }
  if (policy !== undefined && policy.mode === "native") {
    const writable = (await Promise.all([policy.root, ...policy.writableRoots].map((root) => canonical(resolve(policy.root, root))))).filter((root): root is string => root !== undefined);
    if (!writable.some((root) => within(root, path))) throw new Refusal("workdir is outside this agent sandbox's writable folders.");
  }
  return path;
}

async function executableFile(path: string): Promise<{ readonly path: string; readonly identity: string } | undefined> {
  const real = await canonical(path);
  if (real === undefined) return undefined;
  const info = await stat(real, { bigint: true }).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  try { await access(real, fsConstants.X_OK); } catch { return undefined; }
  return { path: real, identity: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}` };
}

/** The configured absolute path, else the first `agy` on the service PATH. Never executed here. */
export async function resolveExecutable(configured: string | undefined, env: NodeJS.ProcessEnv): Promise<{ readonly path: string; readonly identity: string }> {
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
  const record = object(value);
  const profile = object(record?.profile);
  const executable = object(record?.executable);
  if (record?.schema !== "mono-agent.antigravity-binding.v1" || typeof record.instanceId !== "string" || typeof record.incarnation !== "string"
    || typeof record.conversationId !== "string" || !CONVERSATION_ID.test(record.conversationId)
    || typeof record.cwd !== "string" || !isAbsolute(record.cwd) || profile === undefined || typeof profile.instructions !== "string"
    || executable === undefined || typeof executable.path !== "string" || typeof executable.identity !== "string"
    || (record.lastUsage !== undefined && rawUsage(usageWire(record.lastUsage)) === undefined)) {
    throw new Refusal(`${ANTIGRAVITY_LABEL} binding is invalid; close this instance.`);
  }
  return record as unknown as Binding;
}

/** Stored usage uses this module's names; read it back through the same validator as the stream. */
const usageWire = (value: unknown) => {
  const usage = object(value);
  return usage === undefined ? undefined : { input_tokens: usage.input, output_tokens: usage.output, cache_read_tokens: usage.cacheRead, thinking_tokens: usage.thinking, total_tokens: usage.total };
};

interface InitFacts { readonly conversationId?: string; readonly permissionMode?: string; readonly model?: string }

interface StreamState {
  /** Set once `init` passed its checks and the task was handed to the CLI. */
  readonly conversationId?: string;
  readonly envelope?: Record<string, unknown>;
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
 * `result`, each with its fields under a key named after the event. `init`
 * must pass `check` before `deliver` sends the task; every later event must
 * name the same conversation, or the run stops. Tool steps become the
 * collector's existing events by name only; agent_response steps give
 * per-request usage once per step index.
 */
function createStreamReader(hooks: {
  readonly onEvent: (event: unknown) => void;
  readonly check: (init: InitFacts) => string | undefined;
  readonly deliver: () => boolean;
  readonly stop: () => void;
}) {
  let buffer = "";
  let bytes = 0;
  let conversationId: string | undefined;
  let inits = 0;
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
  const halted = () => invalid !== undefined || stopped !== undefined;
  const fail = (reason: string) => { if (!halted()) { invalid = reason; hooks.stop(); } };
  const refuse = (reason: string) => { if (!halted()) { stopped = reason; hooks.stop(); } };
  const line = (text: string) => {
    if (!text.trim() || halted()) return;
    if (Buffer.byteLength(text, "utf8") > LINE_MAX_BYTES) { fail("output_too_large"); return; }
    let event: Record<string, unknown> | undefined;
    try { event = object(JSON.parse(text)); } catch { fail("stream_invalid"); return; }
    if (event === undefined) { fail("stream_invalid"); return; }
    const kind = event.event;
    if (kind === "init") {
      if (++inits > 1) { fail("stream_invalid"); return; }
      const body = object(event.init) ?? {};
      const init: InitFacts = { ...(typeof event.conversation_id === "string" ? { conversationId: event.conversation_id } : {}),
        ...(typeof body.permission_mode === "string" ? { permissionMode: body.permission_mode } : {}),
        ...(typeof body.model === "string" && MODEL_ID.test(body.model) ? { model: body.model } : {}) };
      const refused = hooks.check(init);
      if (refused !== undefined) { refuse(refused); return; }
      if (!hooks.deliver()) { refuse("the task could not be handed to it, so it was stopped."); return; }
      conversationId = init.conversationId;
      return;
    }
    if (kind !== "step_update" && kind !== "result") return;
    // Nothing counts before the task was sent, and nothing from another conversation counts at all.
    const body = object(kind === "result" ? event.result : event.step_update);
    if (conversationId === undefined || body === undefined) { fail("stream_invalid"); return; }
    if (body.conversation_id !== conversationId) { fail("foreign_conversation"); return; }
    if (kind === "result") {
      if (++results > 1) { fail("stream_invalid"); return; }
      envelope = body;
    } else step(body);
  };
  const step = (body: Record<string, unknown>) => {
    const index = typeof body.step_index === "number" || typeof body.step_index === "string" ? String(body.step_index).slice(0, 64) : undefined;
    // A step that ended in ERROR has settled too: it is shown as failed and its spend counts.
    const failed = body.state === "ERROR";
    const done = body.state === "DONE" || failed;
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
      hooks.onEvent({ type: "assistant", message: { content: [{ type: "tool_use", id: `agy-${index}`, name, input: {} }] } });
    }
    if (done && tools.get(index) === true) {
      tools.set(index, false);
      hooks.onEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `agy-${index}`, is_error: failed || typeof body.error_message === "string" || info?.error !== undefined }] } });
    }
  };
  return {
    push: (chunk: Buffer) => {
      if (halted()) return;
      bytes += chunk.length;
      if (bytes > STDOUT_MAX_BYTES) { fail("output_too_large"); return; }
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) { line(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
      if (Buffer.byteLength(buffer, "utf8") > LINE_MAX_BYTES) fail("output_too_large");
    },
    stderr: (chunk: Buffer) => { for (const byte of chunk) if (byte === 10) stderrLines += 1; },
    /** No valid `init` in time: stop before anything was sent. */
    expire: (reason: string) => { if (conversationId === undefined) refuse(reason); },
    end: () => { if (buffer.trim()) line(buffer); buffer = ""; },
    state: (): StreamState => ({ ...(conversationId === undefined ? {} : { conversationId }), ...(envelope === undefined ? {} : { envelope }),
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
  readonly request: AntigravityRunRequest; readonly binding: Binding | undefined; readonly cwd: string;
  readonly executable: Binding["executable"]; readonly first: boolean; readonly inputSent: boolean;
  /** The current configuration's profile, whose approved rates price this turn. */
  readonly pricing?: AntigravityDefinition;
  readonly continuity: (state: "retained" | "unknown" | "lost") => Partial<AntigravityRunResult>;
}): Promise<AntigravityRunResult> {
  const { request, binding, cwd, executable, first, inputSent, continuity } = context;
  // Our own halt (a refused init or a bad stream) is a failure, never a parent cancellation.
  const halted = stream.invalid !== undefined || stream.stopped !== undefined;
  const aborted = request.abortSignal.aborted || process.timedOut || (process.aborted && !halted) || process.groupExitConfirmed === false;
  // Priced at the current approved rates of the model that actually ran.
  const rates = antigravityRatesReference(context.pricing ?? request.definition.antigravity, request.definition.antigravity.model);
  const notes = [
    ...(stream.unrecognizedSteps > 0 ? [`${ANTIGRAVITY_LABEL} reported ${stream.unrecognizedSteps} step${stream.unrecognizedSteps === 1 ? "" : "s"} that could not be shown.`] : []),
    ...(stream.errorSteps > 0 ? [`${ANTIGRAVITY_LABEL} reported ${stream.errorSteps} intermediate error step${stream.errorSteps === 1 ? "" : "s"} (not shown).`] : []),
    ...(stream.stderrLines > 0 ? [`${ANTIGRAVITY_LABEL} wrote ${stream.stderrLines} diagnostic line${stream.stderrLines === 1 ? "" : "s"} (not shown); actions needing approval are declined in headless runs.`] : []),
  ];
  // Requests that settled before anything went wrong are still spent: count them as a known floor.
  const floor = () => stream.requests.length === 0 ? {} : turnUsage({ requests: stream.requests, consistent: stream.requestsConsistent, share: undefined }, rates).result;
  if (process.spawnError && !inputSent) return { text: "", error: `${ANTIGRAVITY_LABEL} could not start.`, ...continuity(first ? "unknown" : "retained") };
  if (!inputSent) {
    // The task never left this host. A different conversation is lost; anything else is unproven.
    const reason = stream.stopped ?? (aborted ? "it was stopped before it received the task." : "it ended before reporting its model, permission mode and conversation; nothing was sent.");
    const lost = binding !== undefined && reason.includes("different conversation");
    return { text: "", ...(aborted && stream.stopped === undefined ? { cancelled: true as const } : {}), error: `${ANTIGRAVITY_LABEL}: ${reason}`,
      ...(lost ? { failureKind: "session_continuity_lost" as const } : {}), ...continuity(lost ? "lost" : "unknown") };
  }
  if (stream.invalid !== undefined || stream.envelope === undefined) {
    const reason = stream.invalid === "output_too_large" ? "its output exceeded the limit"
      : stream.invalid === "foreign_conversation" ? "it reported work in a different conversation than the one it started, so nothing from it was used"
      : stream.invalid ? "its output stream was malformed" : stream.stopped ?? "it ended without a result";
    return { text: "", ...(aborted ? { cancelled: true as const } : {}), error: `${ANTIGRAVITY_LABEL}: ${reason}.`, ...floor(), ...continuity("unknown") };
  }
  const envelope = stream.envelope;
  const conversationId = stream.conversationId!;
  const status = typeof envelope.status === "string" && (STATUSES as readonly string[]).includes(envelope.status) ? envelope.status as Status : undefined;
  const response = typeof envelope.response === "string" ? envelope.response : "";
  const errorText = typeof envelope.error === "string" ? redactSecrets(envelope.error, { fallback: "[redacted]", maxChars: ERROR_MAX_CHARS }) : undefined;
  const cumulative = rawUsage(envelope.usage);
  const exitedCleanly = process.code === 0 && (process.signal ?? null) === null && !process.spawnError;
  // Only a successful result with a clean exit certifies the turn and its conversation.
  const certified = status === "SUCCESS" && exitedCleanly && !aborted;

  // Usage: result usage is cumulative for the conversation, so a follow-up's
  // share is its difference from this conversation's last settled result.
  const share = cumulative === undefined ? undefined : first ? cumulative : binding?.lastUsage === undefined ? undefined : delta(cumulative, binding.lastUsage);
  const usage = turnUsage({ requests: stream.requests, consistent: stream.requestsConsistent, share }, rates);
  const usageNote = usage.floor ? [`${ANTIGRAVITY_LABEL} usage for this turn could not be matched to its conversation total, so the counted tokens and cost are a known minimum.`]
    : usage.result.usage === undefined ? [`${ANTIGRAVITY_LABEL} reported no usage this turn could be counted by, so its cost is unknown.`] : [];

  // Continuity: only a certified result in the bound conversation keeps it.
  let state: "retained" | "unknown" | "lost" = request.instance === undefined ? "unknown" : binding !== undefined ? (certified ? "retained" : "unknown") : "unknown";
  let bindingError = false;
  if (request.instance !== undefined) {
    try {
      if (binding !== undefined) {
        // The same conversation settled a result: its total is the next turn's baseline,
        // unless it contradicts the previous one (a total that went backwards).
        if (cumulative !== undefined && (binding.lastUsage === undefined || share !== undefined)) await writeBinding(request, { ...binding, lastUsage: cumulative }, binding);
      } else if (certified) {
        await writeBinding(request, { schema: "mono-agent.antigravity-binding.v1", instanceId: request.instance.id, incarnation: request.instance.incarnation!,
          conversationId, cwd, profile: boundProfile(request), executable, ...(cumulative === undefined ? {} : { lastUsage: cumulative }) });
        state = "retained";
      }
    } catch {
      if (binding === undefined) { state = "lost"; bindingError = true; }
    }
  }

  const base = { ...usage.result, ...continuity(state) };
  const text = [response.trim(), ...[...notes, ...usageNote].map((note) => `\n[note] ${note}`)].filter(Boolean).join("\n").trim();
  if (bindingError) return { ...base, text, failureKind: "session_continuity_lost", error: `${ANTIGRAVITY_LABEL} answered, but its conversation could not be recorded; close this instance.` };
  if (aborted) return { ...base, text, cancelled: true };
  if (certified) return { ...base, text: response.trim().length === 0 ? "" : text };
  const exit = process.signal ? `stopped by ${process.signal}` : `exited with code ${process.code ?? "unknown"}`;
  const reason = status === "SUCCESS" ? `reported success but ${exit}, so the result is not certified`
    : status === "WAITING" ? "stopped waiting for approval or input that a headless run cannot give"
    : status === "RUNNING" ? "ended before finishing" : `${status?.toLowerCase() ?? "unknown status"}${errorText ? `: ${errorText}` : ""}`;
  return { ...base, text, error: `${ANTIGRAVITY_LABEL} ${reason}.` };
}

/**
 * Tokens and an estimated price for one turn, from two kinds of evidence:
 * each settled request's own usage (DONE agent_response steps, once each)
 * and the turn's share of the cumulative result. When both agree, each
 * request is priced on its own (request-size tiers apply as for a Pi
 * request). When only the share exists, it is priced as a whole run, which
 * only a linear tariff allows. When the steps exist but the share is missing
 * or disagrees (a contradictory total, a missing result or baseline), the
 * steps are counted as a known floor: their price is a minimum, not a total.
 */
function turnUsage(evidence: { readonly requests: readonly RawUsage[]; readonly consistent: boolean; readonly share: RawUsage | undefined }, reference: string | undefined):
  { readonly result: Partial<AntigravityRunResult>; readonly floor: boolean } {
  const steps = evidence.consistent ? addUsage(evidence.requests) : undefined;
  const share = evidence.share;
  const agreed = steps !== undefined && share !== undefined && sameUsage(steps, share);
  const floor = steps !== undefined && !agreed;
  const turn = steps ?? share;
  if (turn === undefined) return { result: { cost: { total: null } }, floor: false };
  const split = decomposeAntigravityUsage(turn);
  const parts: { readonly usage: RawUsage; readonly granularity: "request" | "run" }[] = steps !== undefined
    ? evidence.requests.map((usage) => ({ usage, granularity: "request" })) : [{ usage: turn, granularity: "run" }];
  let cost: number | null = 0;
  let known = 0;
  let pricedAs: string | undefined;
  let certain = split.certain;
  for (const part of parts) {
    const each = decomposeAntigravityUsage(part.usage);
    certain &&= each.certain;
    const priced = each.certain ? aggregateBilling({ input: each.input, output: each.output, cacheRead: each.cacheRead, cacheWriteReported: false, granularity: part.granularity }, { reference }) : { cost: null };
    known += priced.cost ?? ("knownCostUsd" in priced && typeof priced.knownCostUsd === "number" ? priced.knownCostUsd : 0);
    if ("pricedAs" in priced && priced.pricedAs !== undefined) pricedAs = priced.pricedAs;
    cost = cost === null || priced.cost === null || priced.cost === undefined ? null : cost + priced.cost;
  }
  if (!certain || floor) cost = null;
  return {
    result: {
      usage: { input: split.input, output: split.output, cacheRead: split.cacheRead, cacheWrite: 0, ...(split.reasoning === undefined ? {} : { reasoning: split.reasoning }) },
      cost: { total: cost, ...(cost === null && known > 0 ? { knownCostUsd: known } : {}) },
      ...(pricedAs === undefined ? {} : { pricedAs }),
    },
    floor,
  };
}

async function writeBinding(request: AntigravityRunRequest, next: Omit<Binding, "lastUsage"> & { readonly lastUsage?: RawUsage | undefined }, previous?: Binding): Promise<void> {
  const instance = request.instance!;
  const { lastUsage, ...rest } = next;
  const value: Binding = { ...rest, ...(lastUsage === undefined ? {} : { lastUsage }) };
  const path = antigravityBindingPath(instance.sessionId, instance.sessionsRoot);
  // Create-only on a first turn: an existing binding is never silently replaced.
  if (previous === undefined && await pathExists(path)) throw new Error("Antigravity binding already exists.");
  // An update must still find this instance's own conversation in place.
  if (previous !== undefined) {
    const current = await readBinding(instance).catch(() => undefined);
    if (current?.conversationId !== previous.conversationId || current.incarnation !== previous.incarnation) throw new Error("Antigravity binding changed.");
  }
  await ensureOwnerOnlyDirectory(instance.sessionsRoot);
  await writeJsonAtomic(path, value, true, BINDING_MAX_BYTES);
}

const DISCOVERY_TIMEOUT_MS = 15_000;
const DISCOVERY_STDOUT_BYTES = 64 * 1024;
const DISCOVERY_MAX_MODELS = 64;

export type AntigravityModelDiscovery =
  | { readonly status: "ok"; readonly models: readonly { readonly id: string; readonly label?: string }[]; readonly checkedAt: string }
  | { readonly status: "unavailable"; readonly reason: "not-found" | "failed" | "timeout" | "invalid-output" | "sandbox"; readonly models: readonly []; readonly checkedAt: string };

/**
 * The boundary the running agent's own commands get: its effective sandbox
 * policy (including protection for retained process-job state) and engine.
 * `blocked` when that boundary is unavailable or could not be determined.
 */
export interface AntigravityDiscoverySandbox {
  readonly blocked: boolean;
  readonly policy?: SandboxPolicy;
  readonly engine?: SandboxEngine;
}

/**
 * List the models the agent's own trusted `agy` offers: only on the
 * operator's explicit request, never on reads or config parsing. Runs the
 * configured (or PATH) executable with the single fixed argument `models`,
 * a minimal environment, an empty private working folder and the running
 * agent's effective sandbox; bounded in time and output, stderr discarded.
 * Without a known, available boundary it runs nothing. Every row is
 * untrusted display data: discovery approves nothing.
 */
export async function discoverAntigravityModels(config: MonoAgentConfig, sandbox: AntigravityDiscoverySandbox | undefined, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): Promise<AntigravityModelDiscovery> {
  const checkedAt = () => now().toISOString();
  const unavailable = (reason: Extract<AntigravityModelDiscovery, { status: "unavailable" }>["reason"]): AntigravityModelDiscovery => ({ status: "unavailable", reason, models: [], checkedAt: checkedAt() });
  if (sandbox === undefined || sandbox.blocked) return unavailable("sandbox");
  let executable;
  try { executable = await resolveExecutable(config.subagents?.antigravity?.command, env); } catch { return unavailable("not-found"); }
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "mono-agent-agy-models-"));
  try {
    const policy = sandbox.policy?.mode === "native" ? sandbox.policy : undefined;
    let prepared;
    try {
      prepared = await prepareSandboxedCommand({ ...(policy === undefined ? {} : { policy }), ...(policy === undefined || sandbox.engine === undefined ? {} : { engine: sandbox.engine }), command: { command: executable.path, args: ["models"], cwd: scratch, env: minimalEnvironment(env) } });
    } catch { return unavailable("sandbox"); }
    if ((policy !== undefined && !prepared.sandboxed) || prepared.separateProcessGroup === true) { await prepared.cleanup?.(); return unavailable("sandbox"); }
    let stdout = "";
    let bytes = 0;
    let oversized = false;
    const handle = startPreparedProcess({ command: prepared.command, args: [...prepared.args], cwd: prepared.cwd,
      env: Object.fromEntries(Object.entries(prepared.env ?? minimalEnvironment(env)).filter((entry): entry is [string, string] => typeof entry[1] === "string")) },
    { timeoutMs: DISCOVERY_TIMEOUT_MS, outputMode: "stream", waitForProcessGroup: true, exactEnvironment: true,
      onStdout: (chunk) => { bytes += chunk.length; if (bytes > DISCOVERY_STDOUT_BYTES) { oversized = true; handle.cancel(); } else stdout += chunk.toString("utf8"); },
      onStderr: () => undefined });
    await handle.release().catch(() => handle.cancel());
    const outcome = await handle.completion;
    if (outcome.groupExitConfirmed !== false) await prepared.cleanup?.();
    if (outcome.timedOut) return unavailable("timeout");
    if (oversized) return unavailable("invalid-output");
    if (outcome.spawnError || outcome.code !== 0) return unavailable("failed");
    const models = parseAntigravityModelList(stdout);
    return models === undefined ? unavailable("invalid-output") : { status: "ok", models, checkedAt: checkedAt() };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `agy models` rows: an exact model ID, a tab, a display label. Anything else makes the whole list untrusted. */
export function parseAntigravityModelList(stdout: string): { readonly id: string; readonly label?: string }[] | undefined {
  const rows = stdout.split("\n").map((line) => line.replace(/\r$/u, "")).filter((line) => line.trim().length > 0);
  if (rows.length > DISCOVERY_MAX_MODELS) return undefined;
  const seen = new Set<string>();
  const models: { id: string; label?: string }[] = [];
  for (const row of rows) {
    const [id, ...rest] = row.split("\t");
    if (id === undefined || !ANTIGRAVITY_MODEL_ID_RE.test(id) || seen.has(id)) return undefined;
    seen.add(id);
    const label = rest.join(" ").replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/gu, " ").trim().slice(0, 80);
    models.push({ id, ...(label.length === 0 ? {} : { label }) });
  }
  return models;
}

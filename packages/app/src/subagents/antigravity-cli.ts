import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { MonoAgentConfig, MonoAgentSubagentConfig } from "@mono-agent/config";
import { antigravityChoiceAllows, antigravityEffortOf, findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import { aggregateBilling, exactCatalogRatesReference } from "@mono-agent/turn/host";
import { prepareSandboxedCommand } from "@mono-agent/turn/host/sandbox";
import type { OwnedForegroundProcesses, ProcessJobProcessHandle, ProcessJobProcessResult, SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { startPreparedProcess } from "@mono-agent/turn/tools";

import { processOutputSecrets } from "../process-jobs/process-output-redaction.js";
import { AntigravityPreviews } from "./antigravity-preview.js";
import { ACP_SESSION_ID, AntigravityAcp } from "./antigravity-acp.js";
import { AntigravityRefusal as Refusal, antigravityPolicyStamp } from "./antigravity-policy.js";

import { ensureOwnerOnlyDirectory, pathExists, readBoundedOwnerOnlyFile, writeJsonAtomic } from "../durable-state/private-files.js";

// Only the unmodified official ACP server. No independent help, account,
// discovery or worker processes. Every invocation starts with this exact prefix.
const ACP_ARGS = ["acp", "--disable-telemetry", "--sandbox", "--include-default-customizations=false"];
const ANTIGRAVITY_LABEL = "Antigravity CLI";
const ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"] as const;
const PROMPT_MAX_BYTES = 1024 * 1024;
const BINDING_MAX_BYTES = 16 * 1024;
const INIT_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_EFFORTS: readonly string[] = ["none", "low", "medium", "high", "xhigh", "max"];
/**
 * agy model IDs that carry their effort in the name, each verified against
 * agy 1.5.32 ACP, priced at the one catalog model they run. Exact
 * IDs only: no prefix or suffix matching.
 */
const VERIFIED_RATES: ReadonlyMap<string, string> = new Map(
  ["low", "medium", "high", "xhigh"].map((effort) => [`gemini-4-hydrogen-${effort}`, "google:gemini-4-hydrogen"]),
);

type AntigravityDefinition = NonNullable<MonoAgentSubagentConfig["antigravity"]>;

export interface AntigravityRunRequest {
  readonly choiceFresh?: boolean;
  readonly armChoice?: (sessionId: string) => Promise<void>;
  readonly verifyChoice?: () => Promise<void>;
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
  /** Tests only: how long ACP setup may take. */
  readonly initTimeoutMs?: number;
}

/** The shape the Agent tool's collector and classifier already read. */
export interface AntigravityRunResult {
  readonly text: string;
  readonly error?: string;
  /** A host-only observation. Does not undo a durable dispatch fence. */
  readonly subagentNoDelivery?: true;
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
  readonly schema: "mono-agent.antigravity-binding.acp.v2";
  readonly instanceId: string;
  readonly incarnation: string;
  readonly conversationId: string;
  readonly cwd: string;
  readonly profile: BoundProfile;
  /** The exact `agy` file this conversation started with. */
  readonly executable: { readonly path: string; readonly identity: string };
  readonly folderIdentity: string;
  readonly policyStamp: string;
}

const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function antigravityBindingPath(sessionId: string, sessionsRoot: string): string {
  return resolve(sessionsRoot, `${sessionId}.antigravity.json`);
}

/** Retire the instance's Antigravity binding; Antigravity keeps its own history. Idempotent. */
export async function retireAntigravityBinding(sessionId: string, sessionsRoot: string): Promise<void> {
  await rm(antigravityBindingPath(sessionId, sessionsRoot), { force: true });
}

/**
 * The rates that price one exact model ID's usage, resolved automatically:
 * a verified agy model ID's catalog model, else an exact unambiguous catalog
 * match, else none (unknown cost). Never another model's rates.
 */
export function antigravityRatesReference(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  return VERIFIED_RATES.get(model) ?? exactCatalogRatesReference(model);
}

async function folderIdentity(cwd: string): Promise<string> {
  const info = await stat(cwd, { bigint: true });
  if (!info.isDirectory()) throw new Refusal("Antigravity CLI working folder is not a directory.");
  return `${info.dev}:${info.ino}`;
}

// A saved denial is ineffective if the CLI cannot read the same settings. Never
// add a read grant to make it work, including on an operator discovery request.
async function checkHome(home: string | undefined, cwd: string, policy?: SandboxPolicy): Promise<void> {
  if (!home || !isAbsolute(home)) throw new Refusal("Antigravity CLI needs a service HOME.");
  const base = join(home, ".gemini");
  if (within(cwd, base) || within(base, cwd)) throw new Refusal("workdir overlaps Antigravity CLI private state.");
  if (policy?.mode !== "native") return;
  const file = join(base, "antigravity-cli", "settings.json");
  const roots = await Promise.all(policy.readableRoots.map((root) => canonical(resolve(policy.root, root))));
  const protectedRoots = await Promise.all((policy.protectedRoots ?? []).map(async (root) => await canonical(root) ?? resolve(root)));
  if (!roots.some((root) => root && within(root, file)) || protectedRoots.some((root) => within(root, file))) {
    throw new Refusal("This agent's sandbox cannot verify access to Antigravity CLI settings; nothing ran.");
  }
}

export async function runAntigravityCli(request: AntigravityRunRequest, deps: AntigravityRunDeps): Promise<AntigravityRunResult> {
  // Parent steering cannot reach an ACP turn: say so through the mailbox.
  request.liveInput?.markUnsupported();
  const token = request.turnToken;
  const instance = request.instance;
  const first = instance === undefined || (request.choiceFresh ?? (instance.turns ?? 0) === 0);
  let armed = false;
  const continuity = (state: "retained" | "unknown" | "lost") => token === undefined ? {} : { subagentContinuity: { turnToken: token, state } };
  // Nothing ran. A continuation's conversation is exactly as it was; a first
  // turn has no conversation to retain, so it is never called retained.
  const refuse = (message: string): AntigravityRunResult => ({ text: "", error: message, ...(armed ? {} : { subagentNoDelivery: true }), ...(request.abortSignal.aborted ? { cancelled: true } : {}), ...continuity(first || armed ? "unknown" : "retained") });

  let binding: Binding | undefined;
  let cwd: string;
  let executable: { readonly path: string; readonly identity: string };
  const env = minimalEnvironment(deps.env ?? process.env);
  const policy = request.sandboxPolicy as SandboxPolicy | undefined;
  const profile = request.definition.antigravity;
  let stamp: string;
  let folder: string;
  const readStamp = async () => {
    await checkHome(env.HOME, cwd, policy);
    const deny = deps.config.subagents?.antigravity?.deny ?? [];
    return sha256(JSON.stringify([env.HOME, deny, await antigravityPolicyStamp(env.HOME, profile.mode, deny)]));
  };
  try {
    if (!["darwin", "linux"].includes(deps.platform ?? process.platform)) throw new Refusal(`${ANTIGRAVITY_LABEL} subagents are supported on macOS and Linux only.`);
    assertCurrentProfile(request, deps.current);
    if (instance !== undefined) {
      if (instance.incarnation === undefined) throw new Refusal(`${ANTIGRAVITY_LABEL} instance identity is unavailable; close it and start another.`);
      try { binding = await readBinding(instance); } catch {
        return lost("this instance has an unreadable or incompatible Antigravity CLI binding; close it and start another.");
      }
      if (first && binding !== undefined) return lost("an Antigravity conversation is already bound to a first turn; close this instance and start another.");
      if (!first) {
        if (binding === undefined || binding.incarnation !== instance.incarnation || binding.instanceId !== instance.id) {
          return lost("this instance has no Antigravity conversation bound to it (its first turn never completed one); close it and start another with the context it needs.");
        }
        if (!sameProfile(binding.profile, boundProfile(request))) throw new Refusal(`The "${request.definition.name}" profile changed since this instance started; close it and start another.`);
      }
    }
    cwd = await resolveAntigravityWorkdir(binding?.cwd ?? request.workdir ?? request.cwd ?? deps.config.runtime.workspace, request, deps);
    if (binding !== undefined && cwd !== binding.cwd) throw new Refusal("This instance's working folder is no longer the one it started in; close it and start another.");
    executable = await resolveExecutable(deps.config.subagents?.antigravity?.command, env);
    folder = await folderIdentity(cwd);
    stamp = await readStamp();
    if (binding && (folder !== binding.folderIdentity || stamp !== binding.policyStamp)) {
      throw new Refusal("Antigravity CLI folder or settings changed; close the instance and start another.");
    }
    if (binding !== undefined && (binding.executable.path !== executable.path || binding.executable.identity !== executable.identity)) {
      throw new Refusal(`${ANTIGRAVITY_LABEL} was updated or replaced since this instance started; close it and start another.`);
    }
  } catch (error) {
    return refuse(error instanceof Refusal ? error.message : "Antigravity CLI preflight failed; nothing ran.");
  }

  // ACP interprets slash commands as prompt text. Never send a raw user block,
  // even on follow-ups. No line in the framed message can begin a command.
  if (/^\s*\//u.test(request.prompt)) return refuse("Antigravity CLI tasks cannot start with a slash command.");
  const envelope = JSON.stringify({ task: first ? firstMessage(request) : request.prompt }).replace(/[\u0085\u2028\u2029]/gu, " ");
  const text = `Follow this delegated task (JSON): ${envelope}`;
  if (Buffer.byteLength(JSON.stringify(text)) > PROMPT_MAX_BYTES) return refuse("The task is too large to send to Antigravity CLI (over 1 MiB).");
  const verify = async () => {
    await request.verifyChoice?.();
    assertCurrentProfile(request, deps.current);
    if (request.abortSignal.aborted || (request.deadlineAt !== undefined && Date.now() >= request.deadlineAt)
      || await resolveAntigravityWorkdir(cwd, request, deps) !== cwd || await folderIdentity(cwd) !== folder
      || (instance && JSON.stringify(await readBinding(instance)) !== JSON.stringify(binding)) || await readStamp() !== stamp) {
      throw new Refusal("Antigravity CLI approval, settings, folder or session changed");
    }
  };
  const mapped = profile.choices?.find((choice) => choice.efforts && antigravityChoiceAllows(choice, profile.model));
  const client = new AntigravityAcp({ mode: profile.mode, text, onEvent: request.onEvent,
    previews: new AntigravityPreviews(processOutputSecrets(deps.env === process.env ? undefined : deps.env), [request.prompt, request.systemPrompt]),
    ...(request.armChoice ? { arm: async (id: string) => {
      try { await request.armChoice!(id); armed = true; }
      catch { throw new Refusal("the destination session or turn authority could not be confirmed"); }
    } } : {}),
    ...(mapped ? { family: mapped.model } : {}),
    ...(profile.model ? { model: profile.model } : {}), ...(request.definition.effort ? { effort: request.definition.effort } : {}),
    ...(binding ? { sessionId: binding.conversationId } : {}) });
  let quiesced = false;
  let outcome: ProcessJobProcessResult;
  try {
    outcome = await runAcp({ client, request, onQuiesced: () => { quiesced = true; }, cwd, env, executable, config: deps.config, verify, policy,
      engine: request.sandboxEngine as SandboxEngine | undefined, setupMs: deps.initTimeoutMs ?? INIT_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof Refusal && !client.sent) return refuse(error.message);
    if (quiesced && !client.sent) return refuse("Antigravity CLI stopped before receiving the task.");
    return { text: "", ...(request.abortSignal.aborted ? { cancelled: true } : {}), error: "Antigravity CLI process ownership could not be confirmed.", ...turnUsage(client), ...continuity("unknown") };
  }
  const cancelled = request.abortSignal.aborted || outcome.timedOut || (client.stopReason === "cancelled" && !client.rejected) || (outcome.aborted && !client.error);
  const clean = outcome.code === 0 && !outcome.signal && !outcome.spawnError && outcome.groupExitConfirmed === true && !cancelled;
  const usage = turnUsage(client);
  if (client.lost) return lost(`${client.error}; stopped before it received the task.`);
  if (client.error || !client.closed || client.stopReason !== "end_turn" || !client.answer || !clean) {
    const reason = client.error ?? (
      client.stopReason === "cancelled" ? (cancelled ? "the ACP prompt was cancelled" : "the CLI stopped after a denied permission request")
      : cancelled ? "the ACP prompt did not confirm cancellation"
      : client.stopReason !== "end_turn" ? "the ACP prompt did not finish normally"
      : !client.answer ? "no answer was returned"
      : `reported success but exited with code ${outcome.code ?? "unknown"}`);
    return { text: "", error: `Antigravity CLI: ${reason}${client.sent ? "" : "; stopped before it received the task"}.`,
      ...(!armed && !client.sent && outcome.groupExitConfirmed === true ? { subagentNoDelivery: true } : {}),
      ...(cancelled ? { cancelled: true } : {}), ...usage, ...continuity("unknown") };
  }
  try {
    await verify();
    if (instance && !binding) {
      await ensureOwnerOnlyDirectory(instance.sessionsRoot);
      const path = antigravityBindingPath(instance.sessionId, instance.sessionsRoot);
      if (await pathExists(path)) throw new Error("Binding already exists.");
      const next: Binding = { schema: "mono-agent.antigravity-binding.acp.v2", instanceId: instance.id, incarnation: instance.incarnation!,
        conversationId: client.sessionId!, cwd, profile: boundProfile(request), executable, folderIdentity: folder, policyStamp: stamp };
      await writeJsonAtomic(path, next, true, BINDING_MAX_BYTES);
    }
  } catch {
    if (instance) return { ...lost("the conversation could not be certified; close this instance."), ...usage };
    return { text: "", error: "Antigravity CLI authority changed before settlement.", ...usage };
  }
  const notes = [
    ...(client.diagnostics ? ["Antigravity CLI wrote diagnostics (not shown)."] : []),
    ...(client.rejected ? [`Antigravity CLI permission requests declined: ${client.rejected}.`] : []),
    ...(usage.cost?.total === null ? ["Antigravity CLI turn cost is unknown; only confirmed usage is counted."] : []),
  ];
  return { text: [client.answer, ...notes.map((note) => `\n[note] ${note}`)].join("\n"), ...usage, ...continuity(instance ? "retained" : "unknown") };

  function lost(reason: string): AntigravityRunResult {
    return { text: "", ...(!armed && request.armChoice ? { subagentNoDelivery: true } : {}), failureKind: "session_continuity_lost", error: `${ANTIGRAVITY_LABEL}: ${reason}`, ...continuity("lost") };
  }
}

/** Shared by operator-only discovery and both task lifecycles. No raw spawn. */
async function runAcp(input: {
  client: AntigravityAcp; onQuiesced?: () => void; request?: AntigravityRunRequest; cwd: string; env: Record<string, string>; executable: Binding["executable"];
  config: MonoAgentConfig; verify: () => Promise<void>; policy: SandboxPolicy | undefined; engine: SandboxEngine | undefined; setupMs: number;
}): Promise<ProcessJobProcessResult> {
  const { client, request, cwd, env, executable, policy, engine } = input;
  const args = [...ACP_ARGS, ...(request?.definition.antigravity.mode === "skip-permissions" ? ["--dangerously-skip-permissions"] : [])];
  const verify = async () => {
    const now = await resolveExecutable(input.config.subagents?.antigravity?.command, env);
    if (now.path !== executable.path || now.identity !== executable.identity) throw new Refusal("Antigravity CLI executable changed");
    await input.verify();
    if (request?.abortSignal.aborted || (request?.deadlineAt !== undefined && Date.now() >= request.deadlineAt)) {
      throw new Refusal("Antigravity CLI turn expired or was stopped");
    }
  };
  const prepared = await prepareSandboxedCommand({ ...(policy ? { policy } : {}), ...(engine ? { engine } : {}),
    command: { command: executable.path, args, cwd, env } }).catch(() => { throw new Refusal("This agent's sandbox could not prepare Antigravity CLI; nothing ran."); });
  const childEnv = Object.fromEntries(Object.entries(prepared.env ?? env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  if (prepared.cwd !== cwd || (policy?.mode === "native" && !prepared.sandboxed) || prepared.separateProcessGroup || childEnv.HOME !== env.HOME
    || Object.entries(childEnv).some(([key, value]) => key !== "TMPDIR" && value !== env[key])) {
    await prepared.cleanup?.();
    throw new Refusal("This agent's sandbox could not confine Antigravity CLI in the approved folder, same HOME and process group; nothing ran.");
  }
  const timeoutMs = request ? (Number.isFinite(request.deadlineAt) ? Math.max(1, Math.floor(request.deadlineAt! - Date.now())) : 14_400_000) : DISCOVERY_TIMEOUT_MS;
  const halt = new AbortController();
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (!client.cancel()) halt.abort();
    else { grace = setTimeout(() => halt.abort(), 250); grace.unref?.(); }
  };
  if (request?.abortSignal.aborted) stop();
  else request?.abortSignal.addEventListener("abort", stop, { once: true });
  let exchange: Promise<void> | undefined;
  const launch = (options: { timeoutMs?: number; signal?: AbortSignal; maxBufferBytes?: number } = {}): ProcessJobProcessHandle => {
    const handle = startPreparedProcess({ command: prepared.command, args: [...prepared.args], cwd: prepared.cwd, env: childEnv,
      ...(prepared.bindSandboxSocketLifetime ? { bindSandboxSocketLifetime: prepared.bindSandboxSocketLifetime } : {}) },
    { ...options, deferredInput: true, outputMode: "stream", onStdout: client.push, onStderr: client.stderr, waitForProcessGroup: true, exactEnvironment: true });
    // Settle framing on actual process completion, not after a potentially
    // slow managed-job receipt write or sandbox cleanup.
    void handle.completion.then(() => client.end());
    return { ...handle, release: async () => {
      await verify();
      if (options.signal?.aborted) throw new Error("Revoked before release.");
      await handle.release();
      exchange ??= client.run(handle, cwd, verify, input.setupMs);
    } };
  };
  try {
    if (request?.ownedForegroundProcesses) {
      let owner;
      try { owner = request.ownedForegroundProcesses.forAttempt(); }
      catch (error) { await prepared.cleanup?.(); input.onQuiesced?.(); throw error; }
      return await owner.run({ tool: "Exec", callId: request.callId ?? "antigravity-cli", prepared,
        ...(input.onQuiesced ? { onQuiesced: input.onQuiesced } : {}), timeoutMs, signal: halt.signal, launch });
    }
    let handle;
    try { handle = launch({ timeoutMs, signal: halt.signal }); }
    catch (error) { await prepared.cleanup?.(); input.onQuiesced?.(); throw error; }
    if (halt.signal.aborted) handle.cancel();
    else await handle.release().catch(() => handle.cancel());
    const outcome = await handle.completion;
    if (outcome.groupExitConfirmed !== true) throw new Error("Antigravity CLI process group exit is unconfirmed.");
    await prepared.cleanup?.();
    return outcome;
  } finally {
    request?.abortSignal.removeEventListener("abort", stop);
    clearTimeout(grace);
    await exchange;
  }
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
  const startedAs = request.definition.antigravity.choices?.find((choice) => antigravityChoiceAllows(choice, selected))?.name;
  const allowed = current.antigravity.choices === undefined ? selected === current.antigravity.model && request.definition.antigravity.choices === undefined
    : startedAs !== undefined && current.antigravity.choices.some((choice) => choice.name === startedAs && antigravityChoiceAllows(choice, selected));
  if (!allowed) throw new Refusal(`${selected ?? "Antigravity's default model"} is no longer an approved ${ANTIGRAVITY_LABEL} model for "${request.definition.name}"; nothing ran. Pick an approved model or close this instance.`);
  const effort = request.definition.effort;
  const runsAt = selected === undefined ? undefined : antigravityEffortOf(current.antigravity.choices ?? request.definition.antigravity.choices, selected);
  if (effort !== undefined && (!ANTIGRAVITY_EFFORTS.includes(effort) || (runsAt !== undefined && effort !== runsAt))) {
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
export async function resolveAntigravityWorkdir(candidate: string, request: Pick<AntigravityRunRequest, "sandboxPolicy">, deps: Pick<AntigravityRunDeps, "config" | "privateRoots">): Promise<string> {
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
  try {
    const source = await readBoundedOwnerOnlyFile(path, BINDING_MAX_BYTES, "Antigravity binding");
    value = JSON.parse(source);
    if (findDuplicateJsonKeyPaths(source).length) throw new Error("Ambiguous binding.");
  } catch { throw new Refusal(`${ANTIGRAVITY_LABEL} binding is unreadable; close this instance.`); }
  const record = object(value);
  const profile = object(record?.profile);
  const executable = object(record?.executable);
  if (record?.schema !== "mono-agent.antigravity-binding.acp.v2" || typeof record.instanceId !== "string" || typeof record.incarnation !== "string"
    || typeof record.conversationId !== "string" || !ACP_SESSION_ID.test(record.conversationId)
    || typeof record.cwd !== "string" || !isAbsolute(record.cwd) || profile === undefined || typeof profile.instructions !== "string"
    || executable === undefined || typeof executable.path !== "string" || typeof executable.identity !== "string"
    || typeof record.folderIdentity !== "string" || typeof record.policyStamp !== "string") {
    throw new Refusal(`${ANTIGRAVITY_LABEL} binding is invalid; close this instance.`);
  }
  return record as unknown as Binding;
}

/** ACP result usage is per prompt, including on non-success stops. Thought
 * tokens are part of output. Context occupancy and late usage notifications
 * never add to a final result. A last turnUsage alone is only a lower bound. */
function turnUsage(client: AntigravityAcp): Partial<AntigravityRunResult> {
  if (!client.sent) return {};
  const raw = object(client.resultUsage ?? client.lastTurnUsage);
  const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const unknown = { cost: { total: null } };
  if (!raw || !count(raw.inputTokens) || !count(raw.outputTokens)) return unknown;
  const { inputTokens: input, outputTokens: output, thoughtTokens: thought, totalTokens: total } = raw;
  const cacheRead = raw.cachedReadTokens === undefined ? 0 : raw.cachedReadTokens;
  const cacheWrite = raw.cachedWriteTokens === undefined ? 0 : raw.cachedWriteTokens;
  if (!count(cacheRead) || !count(cacheWrite) || (thought !== undefined && (!count(thought) || thought > output))) return unknown;
  const cached = cacheRead + cacheWrite;
  if (!Number.isSafeInteger(input + output + cached) || !(input + output + cached)) return unknown;
  // Cache semantics have not been established for nonzero cache counts.
  // Only count uncached input we can prove, never charge cached tokens twice.
  const separate = total === input + output + cached || (total === input + output && cacheRead > input && cacheWrite === 0);
  const usage = { input: separate ? input : Math.max(0, input - cached), output, cacheRead, cacheWrite,
    ...(thought === undefined ? {} : { reasoning: thought }) };
  if (client.invalidRoute || !count(total) || (total !== input + output && total !== input + output + cached)) return { ...unknown, usage };
  const price = aggregateBilling({ ...usage, cacheWriteReported: count(raw.cachedWriteTokens), granularity: "run" }, { reference: antigravityRatesReference(client.selectedModel) });
  const cost = separate && client.resultUsage !== undefined ? price.cost ?? null : null;
  const known = price.cost ?? price.knownCostUsd;
  return { usage, cost: { total: cost, ...(cost === null && known !== undefined && known !== null ? { knownCostUsd: known } : {}) },
    ...(price.pricedAs ? { pricedAs: price.pricedAs } : {}) };
}

const DISCOVERY_TIMEOUT_MS = 15_000;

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

/** Operator-only, single-flight at Settings. No prompt, setters or history requests. */
export async function discoverAntigravityModels(config: MonoAgentConfig, sandbox: AntigravityDiscoverySandbox | undefined, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): Promise<AntigravityModelDiscovery> {
  const checkedAt = () => now().toISOString();
  const unavailable = (reason: Extract<AntigravityModelDiscovery, { status: "unavailable" }>["reason"]): AntigravityModelDiscovery => ({ status: "unavailable", reason, models: [], checkedAt: checkedAt() });
  if (sandbox === undefined || sandbox.blocked) return unavailable("sandbox");
  let executable;
  try { executable = await resolveExecutable(config.subagents?.antigravity?.command, env); } catch { return unavailable("not-found"); }
  if (!["darwin", "linux"].includes(process.platform)) return unavailable("failed");
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "mono-agent-agy-models-"));
  try {
    const policy = sandbox.policy?.mode === "native" ? sandbox.policy : undefined;
    const minimal = minimalEnvironment(env);
    await checkHome(minimal.HOME, scratch, policy);
    for (const root of policy?.protectedRoots ?? []) {
      const target = await canonical(root) ?? resolve(root);
      if (within(target, scratch) || within(scratch, target)) return unavailable("sandbox");
    }
    const stamp = await antigravityPolicyStamp(minimal.HOME);
    const folder = await folderIdentity(scratch);
    const client = new AntigravityAcp();
    const outcome = await runAcp({ client, cwd: scratch, env: minimal, executable, config, policy, engine: policy ? sandbox.engine : undefined,
      setupMs: DISCOVERY_TIMEOUT_MS, verify: async () => {
        if (await folderIdentity(scratch) !== folder || await antigravityPolicyStamp(minimal.HOME) !== stamp) throw new Refusal("Discovery state changed.");
      } });
    if (outcome.timedOut) return unavailable("timeout");
    if (outcome.spawnError || outcome.signal || outcome.code !== 0 || !client.closed || client.error || !client.models.length) {
      return unavailable(client.error ? "invalid-output" : "failed");
    }
    if (await folderIdentity(scratch) !== folder || await antigravityPolicyStamp(minimal.HOME) !== stamp) return unavailable("failed");
    return { status: "ok", models: client.models, checkedAt: checkedAt() };
  } catch (error) {
    return unavailable(error instanceof Refusal && error.message.includes("sandbox") ? "sandbox" : "failed");
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

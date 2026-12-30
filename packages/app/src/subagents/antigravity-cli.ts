import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { MonoAgentConfig } from "@mono-agent/config";
import { findDuplicateJsonKeyPaths, type SubagentRoute } from "@mono-agent/contracts";
import { aggregateBilling, exactCatalogRatesReference } from "@mono-agent/turn/host";
import { prepareSandboxedCommand } from "@mono-agent/turn/host/sandbox";
import type { RuntimeSubagentRunRequest, RuntimeSubagentRunResult, ProcessJobProcessHandle, ProcessJobProcessResult, SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";
import { startPreparedProcess } from "@mono-agent/turn/tools";

import { canonical, resolveAntigravityWorkdir, within, type PrivateRoots } from "./antigravity-workdir.js";
import { processOutputSecrets } from "../process-jobs/process-output-redaction.js";
import { AntigravityPreviews } from "./antigravity-preview.js";
import { ACP_SESSION_ID, AntigravityAcp } from "./antigravity-acp.js";
import { parentQuestionInstruction } from "./antigravity-ask-parent.js";
import { AntigravityRefusal as Refusal, antigravityPolicy, antigravityPolicyStamp } from "./antigravity-policy.js";

import { ensureOwnerOnlyDirectory, pathExists, readBoundedOwnerOnlyFile, writeJsonAtomic } from "../durable-state/private-files.js";

// Tasks and model discovery use only the unmodified official ACP server, and
// every such invocation starts with this exact prefix. No help, login or worker processes.
const ACP_ARGS = ["acp", "--disable-telemetry", "--sandbox", "--include-default-customizations=false"];
// The one non-ACP read: the CLI's own account quota report. It accepts no
// telemetry flag, so the user's own settings apply unchanged.
const USAGE_ARGS = ["usage", "--json"];
const USAGE_MAX_BYTES = 64 * 1024;
/**
 * The CLI's own budget. With preflight, group termination (about 2 s) and
 * cleanup, the whole read stays well inside the console's 15 s usage deadline.
 */
export const ANTIGRAVITY_USAGE_TIMEOUT_MS = 8_000;
const ANTIGRAVITY_LABEL = "Antigravity CLI";
const ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR"] as const;
const PROMPT_MAX_BYTES = 1024 * 1024;
const BINDING_MAX_BYTES = 16 * 1024;
const INIT_TIMEOUT_MS = 30_000;
/**
 * agy model IDs that carry their effort in the name, each verified against
 * agy 1.5.32 ACP, priced at the one catalog model they run. Exact
 * IDs only: no prefix or suffix matching.
 */
const VERIFIED_RATES: ReadonlyMap<string, string> = new Map(
  ["low", "medium", "high", "xhigh"].map((effort) => [`gemini-4-hydrogen-${effort}`, "google:gemini-4-hydrogen"]),
);

const modes = { "read-only": "read-only", edit: "accept-edits", auto: "auto", unrestricted: "skip-permissions" } as const;
type AntigravityRunRequest = RuntimeSubagentRunRequest & {
  readonly route: Extract<SubagentRoute, { harness: "antigravity-cli" }>;
  readonly verifyChoice: () => Promise<void>;
};

export interface AntigravityRunDeps {
  readonly config: MonoAgentConfig;
  readonly privateRoots: PrivateRoots;
  readonly instructionFile?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Tests only: how long ACP setup may take. */
  readonly initTimeoutMs?: number;
}

type BoundProfile = { readonly mode: typeof modes[keyof typeof modes]; readonly timeoutMs?: number; readonly instructions: string };

interface Binding {
  readonly schema: "mono-agent.antigravity-binding.acp.v3";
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

export async function runAntigravityCli(request: AntigravityRunRequest, deps: AntigravityRunDeps): Promise<RuntimeSubagentRunResult> {
  // Parent steering cannot reach an ACP turn: say so through the mailbox.
  request.liveInput?.markUnsupported();
  const token = request.instance?.turnToken;
  const instance = request.instance;
  const first = instance === undefined || instance.fresh;
  let armed = false;
  const continuity = (state: "retained" | "unknown" | "lost") => token === undefined ? {} : { continuity: { turnToken: token, state } };
  // Nothing ran. A continuation's conversation is exactly as it was; a first
  // turn has no conversation to retain, so it is never called retained.
  const refuse = (message: string): RuntimeSubagentRunResult => ({
    text: "", delivery: armed ? "unknown" : "not_delivered", failure: { kind: "refused", message },
    ...(request.abortSignal.aborted ? { cancelled: true } : {}), ...continuity(first || armed ? "unknown" : "retained"),
  });

  let binding: Binding | undefined;
  let cwd: string;
  let executable: { readonly path: string; readonly identity: string };
  const env = minimalEnvironment(deps.env ?? process.env);
  const policy = structuredClone(request.sandboxPolicy);
  const checkFolder = async () => {
    const access = request.choiceAccess;
    const target = binding?.cwd ?? request.cwd ?? access?.workspace ?? deps.config.runtime.workspace;
    if (!isDeepStrictEqual(access?.sandboxPolicy, policy) || request.sandboxEngine !== access?.sandboxEngine) {
      throw new Refusal("The working folder sandbox authority changed.");
    }
    const result = await resolveAntigravityWorkdir(target, access, { ...deps, home: env.HOME });
    return result;
  };
  const mode = modes[request.definition.grant.access];
  let stamp: string;
  let mcpDenied: boolean;
  let folder: string;
  const readPolicy = async () => {
    await checkHome(env.HOME, cwd, policy);
    const deny = deps.config.subagents?.antigravity?.deny ?? [];
    const settings = await antigravityPolicy(env.HOME, mode, deny);
    return { stamp: sha256(JSON.stringify([env.HOME, deny, settings.stamp])), mcpDenied: settings.mcpDenied };
  };
  try {
    if (!["darwin", "linux"].includes(deps.platform ?? process.platform)) throw new Refusal(`${ANTIGRAVITY_LABEL} subagents are supported on macOS and Linux only.`);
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
    cwd = await checkFolder();
    if (request.cwd !== cwd) throw new Refusal("The working folder no longer matches the pinned role.");
    if (binding !== undefined && cwd !== binding.cwd) throw new Refusal("This instance's working folder is no longer the one it started in; close it and start another.");
    executable = await resolveExecutable(deps.config.subagents?.antigravity?.command, env);
    folder = await folderIdentity(cwd);
    ({ stamp, mcpDenied } = await readPolicy());
    if (policy?.mode === "native" && !request.sandboxEngine) throw new Refusal("The native sandbox engine is unavailable; nothing ran.");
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
  const askParent = !!instance && !!request.markAwaiting && mode !== "read-only" && !mcpDenied
    && !deps.config.tools.disallowedTools.includes("AskParent") && !deps.config.subagents?.denyTools.includes("AskParent")
    && !request.definition.grant.native?.disallowedTools.includes("AskParent");
  const envelope = JSON.stringify({ task: first ? firstMessage(request) : request.prompt }).replace(/[\u0085\u2028\u2029]/gu, " ");
  const text = `Follow this delegated task (JSON): ${envelope}\n${parentQuestionInstruction(askParent)}`;
  if (Buffer.byteLength(JSON.stringify(text)) > PROMPT_MAX_BYTES) return refuse("The task is too large to send to Antigravity CLI (over 1 MiB).");
  const verify = async () => {
    await request.verifyChoice();
    if (request.abortSignal.aborted || (request.deadlineAt !== undefined && Date.now() >= request.deadlineAt)
      || await checkFolder() !== cwd || await folderIdentity(cwd) !== folder
      || (instance && JSON.stringify(await readBinding(instance)) !== JSON.stringify(binding)) || (await readPolicy()).stamp !== stamp) {
      throw new Refusal("Antigravity CLI approval, settings, folder or session changed");
    }
  };
  const mapped = request.definition.grant.models.find((m) => m.name === request.route.alias && m.harness === "antigravity-cli" && m.efforts);
  const client = new AntigravityAcp({ mode, text, onEvent: request.onEvent,
    ...(askParent ? { askParent: true } : {}),
    previews: new AntigravityPreviews(processOutputSecrets(deps.env === process.env ? undefined : deps.env), [request.prompt, request.definition.systemPrompt], request.detached === true),
    ...(request.armChoice ? { arm: async (id: string) => {
      try { await request.armChoice!(id); armed = true; }
      catch { throw new Refusal("the destination session or turn authority could not be confirmed"); }
    } } : {}),
    ...(mapped ? { family: request.route.model } : {}),
    model: request.route.exactId, ...(request.route.effort ? { effort: request.route.effort } : {}),
    ...(binding ? { sessionId: binding.conversationId } : {}) });
  let quiesced = false;
  let outcome: ProcessJobProcessResult;
  try {
    outcome = await runAcp({ client, request, onQuiesced: () => { quiesced = true; }, cwd, env, executable, config: deps.config, verify, policy,
      engine: request.sandboxEngine, setupMs: deps.initTimeoutMs ?? INIT_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof Refusal && !client.sent) return refuse(error.message);
    if (quiesced && !client.sent) return refuse("Antigravity CLI stopped before receiving the task.");
    return { text: "", delivery: "unknown", ...(request.abortSignal.aborted ? { cancelled: true } : {}),
      failure: { kind: "ownership", message: "Antigravity CLI process ownership could not be confirmed." }, ...turnUsage(client), ...continuity("unknown") };
  }
  const cancelled = request.abortSignal.aborted || outcome.timedOut || (client.stopReason === "cancelled" && !client.rejected) || (outcome.aborted && !client.error);
  const clean = outcome.code === 0 && !outcome.signal && !outcome.spawnError && outcome.groupExitConfirmed === true && !cancelled;
  const usage = turnUsage(client);
  if (client.lost) return lost(`${client.error}; stopped before it received the task.`);
  const empty = !client.answer && !client.question;
  if (client.error || !client.closed || client.stopReason !== "end_turn" || empty || !clean) {
    const reason = client.error ?? (
      client.stopReason === "cancelled" ? (cancelled ? "the ACP prompt was cancelled" : "the CLI stopped after a denied permission request")
      : cancelled ? "the ACP prompt did not confirm cancellation"
      : client.stopReason !== "end_turn" ? "the ACP prompt did not finish normally"
      : empty ? "no answer was returned"
      : `reported success but exited with code ${outcome.code ?? "unknown"}`);
    return { text: "", delivery: !armed && !client.sent && outcome.groupExitConfirmed === true ? "not_delivered" : "unknown",
      failure: { kind: "failed", message: `Antigravity CLI: ${reason}${client.sent ? "" : "; stopped before it received the task"}.` },
      ...(cancelled ? { cancelled: true } : {}), ...usage, ...continuity("unknown") };
  }
  try {
    await verify();
    if (instance && !binding) {
      await ensureOwnerOnlyDirectory(instance.sessionsRoot);
      const path = antigravityBindingPath(instance.sessionId, instance.sessionsRoot);
      if (await pathExists(path)) throw new Error("Binding already exists.");
      const next: Binding = { schema: "mono-agent.antigravity-binding.acp.v3", instanceId: instance.id, incarnation: instance.incarnation!,
        conversationId: client.sessionId!, cwd, profile: boundProfile(request), executable, folderIdentity: folder, policyStamp: stamp };
      await writeJsonAtomic(path, next, true, BINDING_MAX_BYTES);
    }
  } catch {
    if (instance) return { ...lost("the conversation could not be certified; close this instance."), ...usage };
    return { text: "", delivery: "unknown", failure: { kind: "failed", message: "Antigravity CLI authority changed before settlement." }, ...usage };
  }
  const notes = [
    ...(client.diagnostics ? ["Antigravity CLI wrote diagnostics (not shown)."] : []),
    ...(client.rejected ? [`Antigravity CLI permission requests declined: ${client.rejected}.`] : []),
    ...(usage.metering?.cost.kind !== "exact" ? ["Antigravity CLI turn cost is unknown; only confirmed usage is counted."] : []),
  ];
  return { delivery: "delivered", text: [client.answer, ...notes.map((note) => `\n[note] ${note}`)].join("\n"),
    ...(client.question ? { question: client.question } : {}), ...usage, ...continuity(instance ? "retained" : "unknown") };

  function lost(reason: string): RuntimeSubagentRunResult {
    return { text: "", delivery: !armed && request.armChoice ? "not_delivered" : "unknown",
      failure: { kind: "session_continuity_lost", message: `${ANTIGRAVITY_LABEL}: ${reason}` }, ...continuity("lost") };
  }
}

/** Shared by operator-only discovery and both task lifecycles. No raw spawn. */
async function runAcp(input: {
  client: AntigravityAcp; onQuiesced?: () => void; request?: AntigravityRunRequest; cwd: string; env: Record<string, string>; executable: Binding["executable"];
  config: MonoAgentConfig; verify: () => Promise<void>; policy: SandboxPolicy | undefined; engine: SandboxEngine | undefined; setupMs: number;
}): Promise<ProcessJobProcessResult> {
  const { client, request, cwd, env, executable, policy, engine } = input;
  const args = [...ACP_ARGS, ...(request?.definition.grant.access === "unrestricted" ? ["--dangerously-skip-permissions"] : [])];
  const verify = async () => {
    const now = await resolveExecutable(input.config.subagents?.antigravity?.command, env);
    if (now.path !== executable.path || now.identity !== executable.identity) throw new Refusal("Antigravity CLI executable changed");
    await input.verify();
    if (request?.abortSignal.aborted || (request?.deadlineAt !== undefined && Date.now() >= request.deadlineAt)) {
      throw new Refusal("Antigravity CLI turn expired or was stopped");
    }
  };
  const { prepared, childEnv } = await prepareAgy({ executable, args, cwd, env, policy, engine });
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

/** Wrap one agy invocation in the agent's sandbox, refusing any change of folder, HOME, environment or process group. */
async function prepareAgy({ executable, args, cwd, env, policy, engine }: { executable: Binding["executable"]; args: readonly string[]; cwd: string;
  env: Record<string, string>; policy: SandboxPolicy | undefined; engine: SandboxEngine | undefined }) {
  const prepared = await prepareSandboxedCommand({ ...(policy ? { policy } : {}), ...(engine ? { engine } : {}),
    command: { command: executable.path, args: [...args], cwd, env } }).catch(() => { throw new Refusal("This agent's sandbox could not prepare Antigravity CLI; nothing ran."); });
  const childEnv = Object.fromEntries(Object.entries(prepared.env ?? env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  if (prepared.separateProcessGroup) {
    await prepared.cleanup?.();
    throw new Refusal("This sandbox uses a separate process group (including native network-all). Antigravity CLI requires the same HOME and process group; nothing ran.");
  }
  if (prepared.cwd !== cwd || (policy?.mode === "native" && prepared.sandboxed !== true) || childEnv.HOME !== env.HOME
    || Object.entries(childEnv).some(([key, value]) => key !== "TMPDIR" && value !== env[key])) {
    await prepared.cleanup?.();
    throw new Refusal("This agent's sandbox could not confine Antigravity CLI in the approved folder, same HOME and process group; nothing ran.");
  }
  return { prepared, childEnv };
}

function boundProfile({ definition }: AntigravityRunRequest): BoundProfile {
  return { mode: modes[definition.grant.access], ...(definition.timeoutMs === undefined ? {} : { timeoutMs: definition.timeoutMs }),
    instructions: sha256(definition.systemPrompt) };
}

function sameProfile(a: BoundProfile, b: BoundProfile): boolean {
  return a.mode === b.mode && a.timeoutMs === b.timeoutMs && a.instructions === b.instructions;
}

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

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
    "<operator-instructions>", request.definition.systemPrompt, "</operator-instructions>", "",
    `You are a subagent started by another agent. You cannot see its conversation; reply with your final answer in the shape the task asks for.${deadline}`,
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
  if (record?.schema !== "mono-agent.antigravity-binding.acp.v3" || typeof record.instanceId !== "string" || typeof record.incarnation !== "string"
    || typeof record.conversationId !== "string" || !ACP_SESSION_ID.test(record.conversationId)
    || typeof record.cwd !== "string" || !isAbsolute(record.cwd) || profile === undefined || typeof profile.instructions !== "string"
    || executable === undefined || typeof executable.path !== "string" || typeof executable.identity !== "string"
    || typeof record.folderIdentity !== "string" || typeof record.policyStamp !== "string") {
    throw new Refusal(`${ANTIGRAVITY_LABEL} binding is invalid; close this instance.`);
  }
  const mode = Object.values(modes).find((value) => value === profile.mode);
  if (!mode || profile.timeoutMs !== undefined && typeof profile.timeoutMs !== "number") throw new Refusal("Invalid Antigravity CLI binding policy.");
  return {
    schema: record.schema, instanceId: record.instanceId, incarnation: record.incarnation, conversationId: record.conversationId,
    cwd: record.cwd, executable: { path: executable.path, identity: executable.identity }, folderIdentity: record.folderIdentity, policyStamp: record.policyStamp,
    profile: { mode, instructions: profile.instructions, ...(profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs }) },
  };
}

/** ACP result usage is per prompt, including on non-success stops. Thought
 * tokens are part of output. Context occupancy and late usage notifications
 * never add to a final result. A last turnUsage alone is only a lower bound. */
type Metering = NonNullable<RuntimeSubagentRunResult["metering"]>;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function sample(client: AntigravityAcp, value: unknown, final: boolean): Metering | undefined {
  const raw = object(value);
  if (!raw || !count(raw.inputTokens) || !count(raw.outputTokens)) return;
  const { inputTokens: input, outputTokens: output, thoughtTokens: thought, totalTokens: total } = raw;
  const cacheRead = raw.cachedReadTokens === undefined ? 0 : raw.cachedReadTokens;
  const cacheWrite = raw.cachedWriteTokens === undefined ? 0 : raw.cachedWriteTokens;
  if (!count(cacheRead) || !count(cacheWrite) || thought !== undefined && (!count(thought) || thought > output)) return;
  const cached = cacheRead + cacheWrite;
  if (!count(input + output + cached)) return;
  const consistent = total === input + output || total === input + output + cached;
  const separate = total === input + output + cached || (total === input + output && cacheRead > input && cacheWrite === 0);
  const tokens = { input: separate ? input : Math.max(0, input - cached), output, cacheRead, cacheWrite,
    ...(thought === undefined ? {} : { reasoning: thought }) };
  if (!consistent || client.invalidRoute) return { tokens, cost: { kind: "unknown" } };
  const reference = antigravityRatesReference(client.selectedModel);
  const price = aggregateBilling({ ...tokens, cacheWriteReported: count(raw.cachedWriteTokens), granularity: "run" }, { reference });
  const known = price.cost ?? price.knownCostUsd;
  const zero = total === 0 && input + output + cached === 0 && !!reference;
  const cost: Metering["cost"] = separate && final && (zero || price.cost != null) ? { kind: "exact", usd: zero ? 0 : price.cost! }
    : known != null ? { kind: "lower_bound", knownUsd: known } : { kind: "unknown" };
  return { tokens, cost, ...(price.pricedAs ? { pricedAs: price.pricedAs } : {}) };
}

function turnUsage(client: AntigravityAcp): Pick<RuntimeSubagentRunResult, "metering"> {
  if (!client.sent) return {};
  // Only a valid final can replace the provisional. Null, malformed or absent is not confirmation.
  return { metering: sample(client, client.resultUsage, true) ?? sample(client, client.lastTurnUsage, false) ?? { cost: { kind: "unknown" } } };
}

const DISCOVERY_TIMEOUT_MS = 15_000;

export type AntigravityModelDiscovery =
  | { readonly status: "ok"; readonly models: readonly { readonly id: string; readonly label?: string }[]; readonly checkedAt: string }
  | { readonly status: "unavailable"; readonly reason: "not-found" | "not-signed-in" | "failed" | "timeout" | "invalid-output" | "sandbox";
      readonly models: readonly []; readonly checkedAt: string };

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
 * Prompt-free reads share one preflight: the running agent's own boundary, a
 * service HOME whose private state stays outside an empty scratch folder, and
 * readable settings. Undefined when a protected root overlaps the scratch.
 */
async function scratchPreflight(scratch: string, sandbox: AntigravityDiscoverySandbox, env: NodeJS.ProcessEnv) {
  const policy = sandbox.policy?.mode === "native" ? sandbox.policy : undefined;
  const minimal = minimalEnvironment(env);
  await checkHome(minimal.HOME, scratch, policy);
  for (const root of policy?.protectedRoots ?? []) {
    const target = await canonical(root) ?? resolve(root);
    if (within(target, scratch) || within(scratch, target)) return undefined;
  }
  return { policy, minimal };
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
    const preflight = await scratchPreflight(scratch, sandbox, env);
    if (preflight === undefined) return unavailable("sandbox");
    const { policy, minimal } = preflight;
    const stamp = await antigravityPolicyStamp(minimal.HOME);
    const folder = await folderIdentity(scratch);
    const client = new AntigravityAcp();
    const outcome = await runAcp({ client, cwd: scratch, env: minimal, executable, config, policy, engine: policy ? sandbox.engine : undefined,
      setupMs: DISCOVERY_TIMEOUT_MS, verify: async () => {
        if (await folderIdentity(scratch) !== folder || await antigravityPolicyStamp(minimal.HOME) !== stamp) throw new Refusal("Discovery state changed.");
      } });
    if (outcome.timedOut) return unavailable("timeout");
    if (client.authenticationRequired) return unavailable("not-signed-in");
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

export type AntigravityUsageRead =
  | { readonly status: "ok"; readonly stdout: string }
  | { readonly status: "unavailable"; readonly reason: "not-found" | "sandbox" | "failed" | "timeout" | "oversized" };

/**
 * The signed-in account's quota, from `agy usage --json` only: no prompt, ACP
 * session, credential file or telemetry flag. Same executable identity,
 * minimal environment, sandbox and owned process group as model discovery,
 * in an empty scratch folder, with bounded output and stderr discarded.
 */
export async function readAntigravityUsage(config: MonoAgentConfig, sandbox: AntigravityDiscoverySandbox | undefined, env: NodeJS.ProcessEnv = process.env,
  { timeoutMs = ANTIGRAVITY_USAGE_TIMEOUT_MS, signal }: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<AntigravityUsageRead> {
  const unavailable = (reason: Extract<AntigravityUsageRead, { status: "unavailable" }>["reason"]): AntigravityUsageRead => ({ status: "unavailable", reason });
  if (signal?.aborted) return unavailable("failed");
  if (sandbox === undefined || sandbox.blocked) return unavailable("sandbox");
  let executable: Binding["executable"];
  try { executable = await resolveExecutable(config.subagents?.antigravity?.command, env); } catch { return unavailable("not-found"); }
  if (!["darwin", "linux"].includes(process.platform)) return unavailable("failed");
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "mono-agent-agy-usage-"));
  try {
    const preflight = await scratchPreflight(scratch, sandbox, env);
    if (preflight === undefined) return unavailable("sandbox");
    const { policy, minimal } = preflight;
    // Only the documented settings sanity check discovery also requires; no per-mode deny rules.
    const stamp = await antigravityPolicyStamp(minimal.HOME);
    const folder = await folderIdentity(scratch);
    if (signal?.aborted) return unavailable("failed");
    const { prepared, childEnv } = await prepareAgy({ executable, args: USAGE_ARGS, cwd: scratch, env: minimal, policy, engine: policy ? sandbox.engine : undefined });
    // Preparation can be slow; a stop during it must not create any process.
    if (signal?.aborted) { await prepared.cleanup?.(); return unavailable("failed"); }
    let handle: ProcessJobProcessHandle;
    try {
      // A stop (abort) terminates the owned group, released or not.
      handle = startPreparedProcess({ command: prepared.command, args: [...prepared.args], cwd: prepared.cwd, env: childEnv,
        ...(prepared.bindSandboxSocketLifetime ? { bindSandboxSocketLifetime: prepared.bindSandboxSocketLifetime } : {}) },
      { timeoutMs, ...(signal ? { signal } : {}), maxBufferBytes: USAGE_MAX_BYTES, waitForProcessGroup: true, exactEnvironment: true });
    } catch (error) { await prepared.cleanup?.(); throw error; }
    let released = false;
    try {
      const current = await resolveExecutable(config.subagents?.antigravity?.command, env);
      if (signal?.aborted) throw new Refusal("Antigravity usage read stopped");
      if (current.path !== executable.path || current.identity !== executable.identity
        || await folderIdentity(scratch) !== folder || await antigravityPolicyStamp(minimal.HOME) !== stamp) throw new Refusal("Antigravity CLI executable or settings changed");
      await handle.release();
      released = true;
    } catch { handle.cancel(); }
    const outcome = await handle.completion;
    // Never clean the sandbox up under a process group that may still be running.
    if (outcome.groupExitConfirmed !== true) return unavailable("failed");
    await prepared.cleanup?.();
    if (!released) return unavailable("failed");
    if (outcome.aborted) return unavailable("failed");
    if (outcome.timedOut) return unavailable("timeout");
    if (outcome.bufferExceeded) return unavailable("oversized");
    if (outcome.spawnError || outcome.signal || outcome.aborted || outcome.code !== 0) return unavailable("failed");
    return { status: "ok", stdout: outcome.stdout };
  } catch (error) {
    return unavailable(error instanceof Refusal && error.message.includes("sandbox") ? "sandbox" : "failed");
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

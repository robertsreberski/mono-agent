import { isDeepStrictEqual } from "node:util";
import { resolveSubagentChoice, subagentChoiceInputForRoute, type SubagentChoicePin, type SubagentChoicePolicy, type SubagentChoiceRoute } from "@mono-agent/contracts";
import { pinSubagentChoice, readChoiceInstructions, type ChoicePinRequest } from "../subagents/subagent-choice-authority.js";
import { INLINE_SUBAGENT_UNGRANTABLE, SUBAGENT_HARD_DENY } from "@mono-agent/contracts";
import { configProviderOptions } from "./configured-runtime-options.js";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MonoAgentConfig } from "@mono-agent/config";
import { composeHostTurnEnvelope, formatHostCapabilities, HOST_TURN_CONTEXT_GUIDANCE, renderSkillIndexSection } from "@mono-agent/conversation";
import type { ConversationHarnessOptions, LiveInputMailbox, SkillIndexSummary } from "@mono-agent/conversation";
import { describeMonoRuntimeSupport, monoRuntimeSupportsLiveInput } from "@mono-agent/turn/host";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
import { mergeSandboxPolicies } from "@mono-agent/turn/host/sandbox";
import type { MonoRuntimeLike, OwnedForegroundProcesses, RuntimeModelReference, RuntimeResult, RuntimeRunOptions, SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";

import type { ComputerExposure } from "../channels/browser-intent.js";
import { COMPUTER_USE_SERVER_NAME, computerUseToolExposure, configuredToolPolicyInput as toolPolicyInput } from "../host/computer-use.js";
import { BUILTIN_TOOL_NAMES, canonicalToolName, isAllowAllTools } from "../tools/known-tools.js";
import { attestProcessJobsRootRegistrySnapshot, loadProcessJobsRootRegistryProtection, processJobsProtectionPolicyRoots, type ProcessJobsRootRegistrySnapshot } from "../process-jobs/process-jobs-root-registry.js";
import { clearSessionsSandboxPolicy, type ClearSessionsRuntimeBoundaryOptions } from "./runtime-option-extensions.js";
import { agentArtifactDerivedRoots } from "../artifacts/agent-artifact-paths.js";
import { isReadSkillDenied } from "../skills/skill-registry.js";
import { createSubagentInstanceRegistry, persistentSubagentsEnabled, subagentInstancesRoot } from "../subagents/subagent-instances.js";
import { createSubagentRecoveryAccess } from "../subagents/subagent-recovery-access.js";
import { retireAntigravityBinding, runAntigravityCli } from "../subagents/antigravity-cli.js";
import { resolveAntigravityWorkdir, within, type ChildFolderAccess, type PrivateRoots } from "../subagents/antigravity-workdir.js";
import { AntigravityRefusal } from "../subagents/antigravity-policy.js";
import type { ProcessJobsProtectionPosture } from "../process-jobs/process-jobs-protection.js";
import type { InstanceRegistryHandle } from "../subagents/types.js";
import { createHostWebRequestCoordinator } from "../host/web-request-coordinator.js";
import { webFetchBrowserCommandResolver } from "../request-tools/browser-command.js";
import type { ConfiguredAgentInternalHooks, ConfiguredConversationHarnessOptions, StaticRuntimeOptions } from "./configured-agent-options.js";

/**
 * Narrow the loaded MCP servers to the ones a profile names.
 *
 * An unknown name is a configuration error the loader cannot catch (it does not
 * read mcp.json), and silently dropping it would leave the subagent quietly
 * less capable than its config claims.
 */
function selectMcpServers(
  available: Record<string, unknown>,
  names: readonly string[] | undefined,
  profile: string,
): Record<string, unknown> {
  if (names === undefined || names.length === 0) {
    return {};
  }
  const selected: Record<string, unknown> = {};
  for (const name of names) {
    if (!Object.hasOwn(available, name)) {
      throw new Error(
        `Subagent "${profile}" references MCP server "${name}", which is not defined in tools.mcpConfigPath or tools.computerUse.`,
      );
    }
    selected[name] = available[name];
  }
  return selected;
}

/** Read-only default when a profile does not enumerate its tools. */
const DEFAULT_SUBAGENT_TOOLS = ["Read", "Glob", "Grep", "WebFetch", "WebSearch"] as const;

/**
 * Cap on the tools the agent may grant a subagent it authors at call time.
 *
 * A subagent's `allowedTools` become its real tool set, so an unbounded list
 * would let the model hand a helper a tool its own policy denies it. An
 * operator-authored profile may legitimately exceed the parent (they wrote it);
 * one the model invents may not. Absent an explicit ceiling, the parent's own
 * effective built-ins are the bound — an authored helper never reaches further
 * than its author.
 */
export function inlineSubagentCeiling(config: MonoAgentConfig): readonly string[] {
  const configured = config.subagents?.inline?.allowedTools;
  const parentTools = isAllowAllTools(config.tools.allowedTools)
    ? [...BUILTIN_TOOL_NAMES]
    : config.tools.allowedTools.map(canonicalToolName);
  const denied = new Set([
    ...INLINE_SUBAGENT_UNGRANTABLE,
    ...config.tools.disallowedTools.map(canonicalToolName),
  ]);
  const ceiling = configured === undefined ? parentTools.filter((name) => (BUILTIN_TOOL_NAMES as readonly string[]).includes(name))
    : configured.length === 0 ? DEFAULT_SUBAGENT_TOOLS : configured;
  return ceiling.filter((name) => !denied.has(canonicalToolName(name)));
}

type ProfileToolPolicy = Pick<NonNullable<NonNullable<MonoAgentConfig["subagents"]>["definitions"]>[number], "allowedTools" | "disallowedTools" | "choicePolicy"> & { readonly antigravity?: unknown };

function subagentToolPolicy(config: MonoAgentConfig, profile: ProfileToolPolicy) {
  return {
    allowedTools: profile.allowedTools ?? DEFAULT_SUBAGENT_TOOLS,
    disallowedTools: [...new Set([...(profile.disallowedTools ?? []), ...config.tools.disallowedTools, ...SUBAGENT_HARD_DENY])],
  };
}

/** Operator profiles have their own grants; only the parent's denies carry down. */
export function effectiveProfileTools(config: MonoAgentConfig, profile: ProfileToolPolicy): readonly string[] {
  // Antigravity runs its own tools; it is reviewed as its own effect, not as built-in grants.
  if (profile.antigravity !== undefined || (profile.choicePolicy && !profile.choicePolicy.choices.some((entry) => entry.source === "native"))) return [];
  const policy = subagentToolPolicy(config, profile.allowedTools?.length === 0 ? { ...profile, allowedTools: DEFAULT_SUBAGENT_TOOLS } : profile);
  const denied = new Set(policy.disallowedTools.map(canonicalToolName));
  return [...policy.allowedTools.map(canonicalToolName), ...(persistentSubagentsEnabled(config) ? ["AskParent"] : [])].filter((name) => !denied.has(name));
}

interface SubagentRunRequest {
  readonly previousChoice?: SubagentChoiceRoute;
  readonly matchesChoicePrompt?: (text: string) => boolean;
  readonly choicePin?: SubagentChoicePin;
  readonly choiceFresh?: boolean;
  readonly choiceAccess?: ChildFolderAccess;
  readonly requestedFolder?: string;
  readonly armChoice?: (sessionId?: string) => Promise<void>;
  readonly ownedForegroundProcesses?: OwnedForegroundProcesses;
  /** Host mailbox for parent steering of this detached turn; used only if this route supports live input. */
  readonly liveInput?: LiveInputMailbox;
  readonly detached?: true;
  readonly turnToken?: string;
  readonly deadlineAt?: number;
  /** The child's own limits for the model; `deadlineAt` stays the command-ceiling source. */
  readonly turnBudget?: NonNullable<RuntimeRunOptions["turnBudget"]>;
  readonly instance?: { readonly id: string; readonly sessionId: string; readonly sessionsRoot: string; readonly incarnation?: string; readonly turns?: number };
  readonly workdir?: string;
  readonly callId?: string;
  readonly model?: RuntimeModelReference;
  readonly effort?: string;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly definition: {
    readonly choicePolicy?: SubagentChoicePolicy;
    readonly selectedRoute?: SubagentChoiceRoute;
    readonly name: string;
    readonly model?: RuntimeModelReference;
    readonly effort?: string;
    readonly allowedTools?: readonly string[];
    readonly disallowedTools?: readonly string[];
    readonly mcpServers?: Record<string, unknown>;
    readonly mcpServerNames?: readonly string[];
    readonly antigravity?: NonNullable<NonNullable<MonoAgentConfig["subagents"]>["definitions"]>[number]["antigravity"];
    readonly timeoutMs?: number;
  };
  readonly maxTurns: number;
  readonly depth: number;
  readonly cwd?: string;
  readonly sandboxPolicy?: unknown;
  readonly sandboxEngine?: unknown;
  /** The parent turn's disclosed skills, offered by the `Agent` tool. */
  readonly skills?: readonly SkillIndexSummary[];
  readonly skillsRoot?: string;
  readonly toolEnvironment?: RuntimeRunOptions["toolEnvironment"];
  readonly abortSignal: AbortSignal;
  readonly onEvent: (event: unknown) => void;
}

/**
 * Whether a child on this route can be handed `skills` at all.
 *
 * This is a correctness guard, not an optimization. A non-empty `options.skills`
 * makes `supports_skills` a ROUTING REQUIREMENT (see the router's capability
 * matching), and a chain entry that does not advertise it is skipped — so
 * threading skills onto a child pinned to a runtime without skill support turns
 * a working subagent into `skipped_capability_mismatch`. Direct OpenCode is the
 * live example. The parent's own chain is already validated for this by doctor;
 * a profile that pins its own model is not, which is why the check lives here.
 *
 * Fails closed: an unparseable or incompatible route means no skills, never a
 * throw from what is otherwise a plain forwarding decision.
 */
function childRuntimeSupportsSkills(
  model: RuntimeModelReference,
): boolean {
  try {
    const support = describeMonoRuntimeSupport(model);
    return support.backend?.capabilities.supports_skills !== false;
  } catch {
    return false;
  }
}

/** These are direct delegation exclusions, not OS-level subtree protection. */
function antigravityPrivateRoots(config: MonoAgentConfig): string[] {
  // Configured stores count whether or not they exist yet; the conventional state folder only once it does.
  // Tool history lives beside the artifact folder, not inside it (agentArtifactDerivedRoots).
  return [subagentInstancesRoot(config), config.artifacts.dir, agentArtifactDerivedRoots(config.artifacts.dir).history, config.traceability.registryDir,
    // A workspace apart from the agent folder may hold its own state folder and credentials file.
    ...existing([resolve(config.runtime.workspace, ".mono-agent"), resolve(config.runtime.workspace, ".env")]),
    ...(config.runtime.session.root === undefined ? [] : [config.runtime.session.root]),
    ...(config.memory?.path === undefined ? [] : [config.memory.path]),
    ...(config.providers?.piAuthPath === undefined ? [] : [config.providers.piAuthPath])];
}

const existing = (paths: readonly string[]) => paths.filter((path) => existsSync(path));

/** The agent folder's own state and registered process-job stores, attested at each call. */
export function antigravityHostPrivateRoots(config: MonoAgentConfig, registry: ProcessJobsRootRegistrySnapshot,
  posture: ProcessJobsProtectionPosture): PrivateRoots {
  return async (policy) => {
    const current = await attestProcessJobsRootRegistrySnapshot(registry, config.runtime.workspace);
    const jobs = processJobsProtectionPolicyRoots(current);
    const unsafe = posture.kind === "unsafe-unprotected" && posture.unsafeAllowUnprotectedState
      && posture.suppressSyntheticSandbox && config.sandbox?.mode === "off";
    if (jobs.length && !unsafe && (policy?.mode !== "native" || jobs.some((path) => !policy.protectedRoots?.some((root) => within(root, path))))) {
      throw new Error("Process-job state is not protected.");
    }
    return [...jobs, ...existing([resolve(current.agentRoot, ".mono-agent"), resolve(current.agentRoot, ".env")])];
  };
}

/** Inline prompt, or the contents of promptPath; the loader guarantees exactly one. */
function resolveSubagentPrompt(definition: { readonly prompt?: string; readonly promptPath?: string }): string {
  if (definition.prompt !== undefined) {
    return definition.prompt;
  }
  return readFileSync(definition.promptPath as string, "utf8");
}

/**
 * Build the `subagents` runtime option: the profiles the `Agent` tool offers,
 * its caps, and the callback that runs one child turn.
 *
 * app owns this rather than the harness or the adapter because it alone
 * holds the config, the router runtime, and `runtimeForModel`. Routing a child
 * through the shared router is what gives subagents the configured fallback
 * chain and same-model retries for free.
 */
export function buildSubagentsOptions(
  config: MonoAgentConfig,
  deps: {
    readonly runtime: MonoRuntimeLike;
    readonly env?: NodeJS.ProcessEnv;
    readonly baseModel: RuntimeModelReference;
    readonly runtimeForModel?: ConversationHarnessOptions["runtimeForModel"];
    /** Further host-private roots resolved at each Antigravity CLI launch (registered process-job state). */
    readonly privateRoots?: PrivateRoots;
  },
  scope?: { conversationId: string; runId: string; instances: InstanceRegistryHandle },
  /**
   * The parent request's built-in desktop exposure, read when each child
   * starts. Omitted keeps the configured behavior (non-web responders).
   */
  parentComputerExposure?: () => ComputerExposure,
): StaticRuntimeOptions | undefined {
  const subagents = config.subagents;
  if (subagents?.enabled !== true) {
    return undefined;
  }
  // Config, schema, doctor, and docs all advertise per-profile MCP servers, so
  // resolve the named subset here rather than silently handing every child an
  // empty map. Only the servers a profile names are exposed.
  const availableMcpServers = (toolPolicyInput(config, undefined, deps.env).mcpServers ?? {}) as Record<string, unknown>;
  // Per-request (web) exposure: a configured built-in whose driver is missing
  // right now is not an unknown name. It must not fail every request of the
  // parent; only a child that would actually receive it refuses, at its start.
  const deferredBuiltin = (available: Record<string, unknown>) => parentComputerExposure !== undefined
    && config.tools.computerUse !== undefined && !Object.hasOwn(available, COMPUTER_USE_SERVER_NAME);
  const withoutName = (names: readonly string[] | undefined) => names?.filter((name) => name !== COMPUTER_USE_SERVER_NAME);
  const privateRoots: PrivateRoots = async (policy) => [...antigravityPrivateRoots(config), ...(await deps.privateRoots?.(policy) ?? [])];
  // Keep the configured name reserved even if its instructions cannot be
  // captured. An unavailable role has no admissible snapshot: pinChoice will
  // refuse it, without breaking composition of the parent or other helpers.
  const snapshots = new Map<string, ReturnType<typeof readChoiceInstructions>>();
  for (const role of subagents.definitions ?? []) {
    if (!role.choicePolicy && !(role.antigravity && role.promptPath)) continue;
    try { snapshots.set(role.name, readChoiceInstructions(role)); }
    catch { /* No path or prompt bytes in diagnostics. */ }
  }
  const definitions = (subagents.definitions ?? []).map((definition) => definition.antigravity !== undefined ? {
    // The operator routed this profile through Antigravity CLI: no built-in tools, servers or turns.
    name: definition.name,
    description: definition.description,
    systemPrompt: definition.promptPath ? snapshots.get(definition.name)?.text ?? "" : resolveSubagentPrompt(definition),
    antigravity: definition.antigravity,
    ...(definition.effort === undefined ? {} : { effort: definition.effort }),
    ...(definition.timeoutMs === undefined ? {} : { timeoutMs: definition.timeoutMs }),
  } : ({
    name: definition.name,
    description: definition.description,
    systemPrompt: definition.choicePolicy ? snapshots.get(definition.name)?.text ?? "" : resolveSubagentPrompt(definition),
    ...(definition.choicePolicy ? { choicePolicy: definition.choicePolicy } : {}),
    ...(definition.model === undefined ? {} : { model: definition.model }),
    ...(definition.effort === undefined ? {} : { effort: definition.effort }),
    allowedTools: definition.allowedTools?.length ? definition.allowedTools : [...DEFAULT_SUBAGENT_TOOLS],
    disallowedTools: [...new Set([...(definition.disallowedTools ?? []), ...SUBAGENT_HARD_DENY])],
    ...(deferredBuiltin(availableMcpServers) && definition.mcpServers?.includes(COMPUTER_USE_SERVER_NAME) === true ? {
      mcpServers: selectMcpServers(availableMcpServers, withoutName(definition.mcpServers), definition.name),
      // Retained as named, so the child (and a persistent instance) can refuse visibly.
      mcpServerNames: [...definition.mcpServers],
    } : { mcpServers: selectMcpServers(availableMcpServers, definition.mcpServers, definition.name) }),
    ...(definition.maxTurns === undefined ? {} : { maxTurns: definition.maxTurns }),
    ...(definition.timeoutMs === undefined ? {} : { timeoutMs: definition.timeoutMs }),
  }));

  // An operator who denied ReadSkill agent-wide must not get it back through a
  // child. Both spellings, because pi-bridge's deny gate honors the legacy alias
  // and a policy that only blocks one of them is not a policy.
  const skillsDeniedGlobally = isReadSkillDenied(config.tools.disallowedTools);

  const pinChoice = async (input: ChoicePinRequest) => {
    const instructions = snapshots.get(input.name);
    if (!instructions) throw new Error(`Subagent "${input.name}" instructions are unavailable. Check the prompt, file access, size and links before trying again.`);
    return await pinSubagentChoice(input, {
      config, privateRoots, home: (deps.env ?? process.env).HOME, instructions,
      serverGrant: (role) => {
        if (!role.mcpServers?.length) return undefined;
        const available = (toolPolicyInput(config, undefined, deps.env).mcpServers ?? {}) as Record<string, unknown>;
        return selectMcpServers(available, deferredBuiltin(available) ? withoutName(role.mcpServers) : role.mcpServers, role.name);
      },
    });
  };
  const cliInstructions = (name: string) => {
    const role = subagents.definitions?.find((profile) => profile.name === name);
    if (!role?.antigravity || !role.promptPath) return undefined;
    return {
      instructionFile: role.promptPath,
      verifyInstructions: () => {
        try {
          if (isDeepStrictEqual(snapshots.get(name), readChoiceInstructions(role))) return;
        } catch { /* Do not disclose filenames, bytes or host errors. */ }
        throw new AntigravityRefusal("The Antigravity CLI instruction file is unavailable or changed. Check its size and links.");
      },
    };
  };
  const checkAntigravityStart = async (input: { name: string; folder?: string; access?: ChildFolderAccess }) => {
    const instructions = cliInstructions(input.name);
    if (!instructions) return;
    try {
      await resolveAntigravityWorkdir(input.folder ?? input.access?.workspace ?? config.runtime.workspace, input.access, { config, privateRoots,
        home: (deps.env ?? process.env).HOME, instructionFile: instructions.instructionFile });
      instructions.verifyInstructions();
    } catch (error) {
      if (error instanceof AntigravityRefusal) throw error;
      throw new AntigravityRefusal("The working folder or instruction file could not be verified.");
    }
  };
  const run = async (request: SubagentRunRequest): Promise<RuntimeResult & { subagentContinuity?: { turnToken: string; state: "retained" | "unknown" | "lost" } }> => {
    // Fix the task and instruction strings before the first asynchronous
    // check. The same snapshot feeds the native envelope or ACP prompt.
    if (request.definition.selectedRoute) request = { ...request };
    const selected = request.definition.selectedRoute;
    const current = definitions.find((definition) => definition.name === request.definition.name);
    const policy = current && "choicePolicy" in current ? current.choicePolicy : undefined;
    const original = request.definition.choicePolicy;
    let committed = false;
    const verifyChoice = async () => {
      if (!selected || !policy || !original || !current || request.systemPrompt !== current.systemPrompt || !request.choicePin
        || request.choicePin.folder !== request.cwd || typeof request.choiceFresh !== "boolean"
        || request.systemPrompt !== snapshots.get(current.name)?.text
        || request.matchesChoicePrompt?.(request.prompt) !== true
        || request.choiceFresh && (request.instance?.turns ?? 0) > 0 && (!request.previousChoice || request.previousChoice.source === selected.source)
        || request.instance && (!request.armChoice || !request.turnToken) || request.abortSignal.aborted
        || request.deadlineAt !== undefined && Date.now() >= request.deadlineAt
        || !isDeepStrictEqual(selected, resolveSubagentChoice(original, { current: policy, active: request.previousChoice, ...subagentChoiceInputForRoute(selected) }))
        || request.definition.effort !== selected.effort || request.definition.timeoutMs !== current.timeoutMs
        || (selected.source === "native" ? request.definition.model?.reference !== selected.target || !!request.definition.antigravity
          : request.definition.antigravity?.model !== selected.target || request.definition.antigravity.mode !== policy.antigravityMode || !!request.definition.model)) {
        throw new Error("Subagent role no longer authorizes this turn.");
      }
      if (policy.shareWithAntigravity && (!isDeepStrictEqual(request.sandboxPolicy, request.choiceAccess?.sandboxPolicy)
        || request.sandboxEngine !== request.choiceAccess?.sandboxEngine)) throw new AntigravityRefusal("The working folder sandbox authority changed.");
      await pinChoice({ name: current.name, selected, prior: request.choicePin,
        ...(request.choiceAccess ? { access: request.choiceAccess } : {}),
        ...(request.requestedFolder ? { requestedFolder: request.requestedFolder } : {}) });
    };
    const refusal = (message: string) => ({ text: "", error: message, subagentNoDelivery: true,
      ...(request.abortSignal.aborted ? { cancelled: true } : {}) }) as unknown as RuntimeResult;
    const execute = async () => {
      if (selected || original || policy) {
        await verifyChoice();
        if (selected!.source === "native") {
          // Reconstruct from the approved current role, never caller tool lists or
          // retained server material. The pinned digest guards the original grant.
          const source = subagents.definitions!.find((d) => d.name === current!.name)!;
          const entry = policy!.choices.find((candidate) => candidate.name === selected!.alias);
          if (entry?.source !== "native") throw new Error("Unavailable native route.");
          request = { ...request, definition: { ...request.definition, model: entry.model,
            allowedTools: source.allowedTools?.length ? source.allowedTools : DEFAULT_SUBAGENT_TOOLS,
            disallowedTools: [...new Set([...(source.disallowedTools ?? []), ...SUBAGENT_HARD_DENY])],
            mcpServerNames: source.mcpServers ?? [],
            mcpServers: current && "mcpServers" in current ? current.mcpServers : {} } };
        }
      }
      // The one branch point: an Antigravity CLI profile runs the official CLI
      // through the same instance, job and accounting lifecycle.
      if (request.definition.antigravity !== undefined) {
        const cli = policy ? { mode: policy.antigravityMode!, choices: policy.choices.flatMap((entry) => entry.source === "antigravity-cli"
          ? [{ name: entry.name, model: entry.model, ...(entry.efforts ? { efforts: entry.efforts } : {}) }] : []) } : current && "antigravity" in current ? current.antigravity : undefined;
        const instructions = selected ? undefined : cliInstructions(request.definition.name);
        committed = true; // Only the ACP transport can certify a refused, unsent exchange.
        return await runAntigravityCli({ ...request, ...(selected ? { verifyChoice } : {}), definition: { name: request.definition.name, ...(request.definition.effort === undefined ? {} : { effort: request.definition.effort }),
          ...(request.definition.timeoutMs === undefined ? {} : { timeoutMs: request.definition.timeoutMs }), antigravity: request.definition.antigravity } },
        { config, current: current === undefined ? undefined : { systemPrompt: current.systemPrompt, ...(current.effort === undefined ? {} : { effort: current.effort }),
          ...(current.timeoutMs === undefined ? {} : { timeoutMs: current.timeoutMs }), ...(cli ? { antigravity: cli } : {}) },
        privateRoots, ...instructions, ...(deps.env === undefined ? {} : { env: deps.env }) }) as unknown as RuntimeResult;
      }
      // A profile model must go through `runtimeForModel`: the router overrides
      // `options.model` per chain entry, so handing a different model to the
      // shared router is silently ignored and the child would run on the chain
      // primary instead of the model its profile asked for.
      const childModel = request.definition.model ?? request.model ?? deps.baseModel;
      const overrides = modelReferenceKey(childModel) !== modelReferenceKey(deps.baseModel);
      if (request.instance && overrides && deps.runtimeForModel === undefined) {
        throw new Error(`Persistent subagent route ${childModel.reference} is unavailable; the retained model was not changed.`);
      }
      if (selected && !deps.runtimeForModel) return refusal("The selected native model requires primary-only dispatch, which is unavailable.");
      const runtime = (selected || overrides) && deps.runtimeForModel !== undefined
        ? deps.runtimeForModel(childModel)
        : deps.runtime;

      // The same WebFetch selection as the parent: only for an omitted command.
      const childBrowserCommandResolver = webFetchBrowserCommandResolver(config.tools.web?.fetch);

      // Whether this child may inherit the parent's skill index. Decided here
      // because this is the only layer holding all four inputs: the offered
      // entries, the config's deny list, the profile's, and the child's RESOLVED
      // route. Undefined means the child runs exactly as it did before — the
      // prompt is untouched and neither run option is set.
      const profileDeniesSkills = isReadSkillDenied(request.definition.disallowedTools ?? []);
      const childSkills = request.skillsRoot !== undefined
        && (request.skills?.length ?? 0) > 0
        && !skillsDeniedGlobally
        && !profileDeniesSkills
        && childRuntimeSupportsSkills(childModel)
        ? request.skills
        : undefined;

      // Appended, not prepended: the parent's own context orders these as
      // Core -> Identity -> ... -> Skill Index -> user message, and a profile's
      // systemPrompt IS the child's identity. Putting skills ahead of it is an
      // order no other surface uses.
      const childSystemPrompt = childSkills === undefined
        ? request.systemPrompt
        : `${request.systemPrompt}\n\n${renderSkillIndexSection(childSkills)}`;

      let subagentQuestion: RuntimeResult["subagentQuestion"];
      let submitted = false;
      const currentProfileDenies = subagents.definitions?.find((profile) => profile.name === request.definition.name)?.disallowedTools ?? [];
      const askParentExposed = Boolean(request.instance) && ![...config.tools.disallowedTools, ...currentProfileDenies, ...(request.definition.disallowedTools ?? [])].includes("AskParent");
      const askParentController = askParentExposed && scope
        ? { submit: async (question: NonNullable<RuntimeResult["subagentQuestion"]>): Promise<void> => {
          if (submitted) throw new Error("AskParent already submitted a question this turn.");
          submitted = true;
          try {
            if (selected) await scope.instances.markAwaiting(request.instance!.id, question, request.turnToken);
            else await scope.instances.markAwaiting(request.instance!.id, question);
          } catch (error) {
            submitted = false; // Preserve exclusion while publishing, but permit a retry after rejection.
            throw error;
          }
          subagentQuestion = structuredClone(question);
        } } : undefined;
      // Snapshot the command ceiling after child setup/queueing. Detached jobs
      // retain their job deadline; foreground children reserve settlement time
      // inside their own timer. Either abort signal can stop a command sooner.
      const remainingMs = Number.isFinite(request.deadlineAt) ? Math.floor(request.deadlineAt! - Date.now()) : undefined;
      const settlementMarginMs = remainingMs === undefined || request.detached === true
        ? 0 : Math.min(15_000, Math.max(1, Math.floor(remainingMs / 10)));
      const commandTimeoutMs = remainingMs === undefined ? undefined
        : Math.max(1, Math.min(remainingMs - settlementMarginMs, subagents.commandTimeoutMs ?? 1_800_000));
      const childCapabilityOptions = {
        // A child that selects computer-use sees it the way its parent does.
        toolExposure: { askParent: askParentExposed, persistentSubagents: false, ...computerUseToolExposure(config) },
        ...(commandTimeoutMs === undefined ? {} : { toolLimits: { bashTimeoutMs: commandTimeoutMs } }),
        ...(askParentController === undefined ? {} : { askParentController }),
      };
      // Informational only: the instance cap is app config the tool cannot see.
      const budgetOptions = request.turnBudget === undefined ? {} : { turnBudget: {
        ...request.turnBudget,
        ...(request.turnBudget.instanceTurn === undefined ? {} : {
          instanceTurn: { ...request.turnBudget.instanceTurn, max: subagents.instances?.maxTurns ?? 60 } }),
      } };
      // A child never reaches further than its parent request: only a foreground
      // child of an admitted (or non-web configured) parent keeps the built-in
      // desktop server its profile names. Detached children never inherit it.
      const exposure = parentComputerExposure?.();
      const childComputer = exposure === undefined || exposure === "configured" || (exposure === "admitted" && request.detached !== true);
      const withoutBuiltin = (servers: Record<string, unknown>) => childComputer || config.tools.computerUse === undefined
        ? servers : Object.fromEntries(Object.entries(servers).filter(([name]) => name !== COMPUTER_USE_SERVER_NAME));
      let childServers = request.definition.mcpServers ?? {};
      if (request.instance) {
        const current = (toolPolicyInput(config, undefined, deps.env).mcpServers ?? {}) as Record<string, unknown>;
        const names = request.definition.mcpServerNames ?? [];
        const skipBuiltin = config.tools.computerUse !== undefined && (!childComputer || deferredBuiltin(current));
        childServers = selectMcpServers(current, skipBuiltin ? withoutName(names) : names, request.definition.name);
      }
      // A child that would receive the built-in desktop server, but whose driver
      // is missing now, refuses visibly instead of running without it.
      if (childComputer && config.tools.computerUse !== undefined && request.definition.mcpServerNames?.includes(COMPUTER_USE_SERVER_NAME) === true
        && !Object.hasOwn(childServers, COMPUTER_USE_SERVER_NAME)) {
        throw new Error(`Subagent "${request.definition.name}" needs computer use, but the cua-driver executable was not found. Install it separately or set tools.computerUse.command.`);
      }
      // Each native journal begin needs a distinct id. The optional checkpoint
      // is a second journal operation in the SAME fenced instance turn. Only
      // the native descriptor/receipt use this phase-specific id; ownership,
      // aggregate billing and the returned continuity proof keep the token.
      const nativeRunId = selected && request.turnToken && request.turnBudget?.phase === "wrap_up"
        ? `${request.turnToken}:wrap_up` : request.turnToken;
      const recovery = request.instance && nativeRunId && runtime.recoverSession
        ? { runId: nativeRunId, revision: 0 } : undefined;
      // Mirrors the harness's main-conversation gate: an unsupported route must
      // say so through the mailbox, so a parent steer reports unsupported instead
      // of waiting on a loop that can never read it.
      let steeringSupported = false;
      if (request.liveInput !== undefined) {
        try { steeringSupported = monoRuntimeSupportsLiveInput(); } catch { steeringSupported = false; }
        if (!steeringSupported) request.liveInput.markUnsupported();
      }
      const system = `${childSystemPrompt}\n\n${HOST_TURN_CONTEXT_GUIDANCE}`;
      const options = {
        ...(request.liveInput !== undefined && steeringSupported ? { liveInput: request.liveInput } : {}),
        ...childCapabilityOptions,
        ...(recovery ? { sessionRecovery: recovery } : {}),
        ...(request.instance && nativeRunId ? { sessionTurn: {
          kind: "instance" as const, ownerKey: request.instance.id, historyBucket: null,
          turnId: nativeRunId, handleId: request.instance.sessionId, baseRevision: null,
        } } : {}),
        ...(config.providers?.piNative?.cacheRetention === undefined ? {} : { cacheRetention: config.providers.piNative.cacheRetention }),
        ...(config.providers?.piNative?.promptCacheDiagnostics === undefined ? {} : { promptCacheDiagnostics: config.providers.piNative.promptCacheDiagnostics }),
        ...(commandTimeoutMs === undefined ? {} : { toolLimits: { bashTimeoutMs: commandTimeoutMs } }),
        ...(askParentController === undefined ? {} : { askParentController }),
        ...(request.instance === undefined ? {} : {
          sessionId: request.instance.sessionId,
          sessionsRoot: request.instance.sessionsRoot,
          sessionKeepAlive: true,
          sessionIdleTimeoutMs: subagents.instances?.idleTtlMs ?? 86_400_000,
          ...(config.runtime.compaction === undefined ? {} : { compaction: config.runtime.compaction }),
        }),
        ...configProviderOptions(config, { subagent: true }),
        model: childModel,
        ...(config.runtime.context1MModels === undefined ? {} : { context1MModels: config.runtime.context1MModels }),
        messages: [{ role: "user", content: composeHostTurnEnvelope(formatHostCapabilities({ ...childCapabilityOptions, ...budgetOptions, maxTurns: request.maxTurns }), request.prompt) }],
        maxTurns: request.maxTurns,
        ...budgetOptions,
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        // Monotonic: the child is confined by the same policy as the parent turn.
        // This runs outside the harness, which is where the policy is normally
        // attached, so dropping it would leave the child entirely unsandboxed.
        ...(request.sandboxPolicy === undefined ? {} : { sandboxPolicy: request.sandboxPolicy }),
        ...(request.sandboxEngine === undefined ? {} : { sandboxEngine: request.sandboxEngine }),
        ...(request.toolEnvironment === undefined ? {} : { toolEnvironment: request.toolEnvironment }),
        // Inherited for the same reason as the sandbox policy above: a child runs
        // outside the harness and builds its OWN web controller, so without these
        // it gets `searchConfig: undefined` and silently falls back to keyless
        // search — which rate-limits into a cooldown where every query fails in
        // milliseconds. The parent keeps working, so the degradation is invisible
        // until you read the child's activity log.
        ...(config.tools.web?.search === undefined ? {} : { webSearchConfig: config.tools.web.search }),
        ...(config.tools.web?.coordination === "host" ? { webRequestCoordinator: createHostWebRequestCoordinator() } : {}),
        ...(config.tools.web?.fetch === undefined ? {} : { webFetchConfig: config.tools.web.fetch }),
        ...(childBrowserCommandResolver === undefined ? {} : { webBrowserCommandResolver: childBrowserCommandResolver }),
        // Both keys or neither: pi-bridge builds ReadSkill only when it has the
        // names AND the root, and a half-set pair fails by silently omitting the
        // tool rather than erroring.
        ...(childSkills === undefined
          ? {}
          : { skills: childSkills, skillsRoot: request.skillsRoot }),
        ...((request.definition.effort ?? request.effort) === undefined
          ? {} : { effort: request.definition.effort ?? request.effort }),
        allowedTools: [...new Set([...subagentToolPolicy(config, request.definition).allowedTools, ...(askParentExposed ? ["AskParent"] : [])])],
        disallowedTools: subagentToolPolicy(config, request.definition).disallowedTools,
        // Only the servers this profile named. A profile that names none gets an
        // empty map, keeping the app-owned AskUser and channel-send tools
        // structurally out of reach rather than merely denied by name.
        mcpServers: withoutBuiltin(childServers),
        abortSignal: request.abortSignal,
        ...(request.ownedForegroundProcesses ? { ownedForegroundProcesses: request.ownedForegroundProcesses } : {}),
        onEvent: request.onEvent,
        // Depth propagation is the recursion lock the kernel also enforces.
        subagents: { depth: request.depth },
      } as unknown as RuntimeRunOptions;
      const runPrimary = async () => {
        if (!runtime.prepareNativeDispatch || !selected || request.instance && !recovery) return refusal("The selected native model cannot provide exact dispatch and continuity.");
        const { sessionId, sessionKeepAlive, sessionIdleTimeoutMs, sessionTurn, sessionRecovery, ...prepareOptions } = options;
        const lease = await runtime.prepareNativeDispatch(system, prepareOptions);
        try {
          const { model, effort, supportedEfforts } = lease.snapshot;
          if (model.provider !== childModel.provider || model.id !== childModel.model || selected.effort !== undefined
            && (effort !== selected.effort || !supportedEfforts?.includes(selected.effort))) {
            return refusal("The prepared native model or effort does not match the authorized choice; nothing ran.");
          }
          await verifyChoice();
          lease.assertReady?.();
          if (request.instance) await request.armChoice!();
          committed = true;
          await verifyChoice();
          lease.assertReady?.();
          return await lease.run(request.instance ? { sessionId: sessionId!, sessionKeepAlive: sessionKeepAlive!, sessionIdleTimeoutMs: sessionIdleTimeoutMs!,
            sessionTurn: sessionTurn!, sessionRecovery: sessionRecovery!, instanceSessionMode: request.choiceFresh ? "create" : "resume" } : {});
        } finally { await lease.close(); }
      };
      const result = selected ? await runPrimary() : await runtime.run(system, options);
      if (selected && "subagentNoDelivery" in result) return result;
      // Only the selected runtime can certify its durable tail. A matching id alone
      // is not recovery evidence; router fallback intentionally drops the receipt.
      let retained = false;
      const receipt = result.providerSessionRecovery;
      if (recovery && receipt && receipt.runId === recovery.runId && receipt.revision === 0
        && receipt.providerSessionId === request.instance!.sessionId
        && result.providerSessionId === request.instance!.sessionId
        && receipt.modelKey === modelReferenceKey(childModel) && typeof receipt.tipId === "string" && receipt.tipId.length > 0) {
        try { retained = await runtime.recoverSession!(receipt, { appliedInputIds: [] }); } catch { /* Fail closed. */ }
      }
      const continuity = request.turnToken ? { subagentContinuity: { turnToken: request.turnToken,
        state: result.failureKind === "session_continuity_lost" ? "lost" as const : retained ? "retained" as const : "unknown" as const } } : {};
      // Router retries/backups deliberately withhold session ids. Do not promise
      // retained child context for an answer that was produced outside this epoch.
      if (request.instance && !result.error && !result.failureKind && !result.cancelled
        && (result.providerSessionId !== request.instance.sessionId || selected && !retained)) {
        return { ...result, ...continuity, ...(request.turnToken ? { subagentContinuity: { turnToken: request.turnToken, state: "lost" as const } } : {}), failureKind: "session_continuity_lost",
          error: "The child answered outside its persistent session (for example after retry or fallback). This turn was not retained; close the instance and create another with the context it needs." };
      }
      return subagentQuestion && !result.error && !result.failureKind && !result.cancelled
        ? { ...result, ...continuity, subagentQuestion } : { ...result, ...continuity };
    };
    try {
      return await execute();
    } catch (error) {
      if (!selected && !original && !policy) throw error;
      if (!committed) return refusal(error instanceof AntigravityRefusal ? error.message : "This model, effort, working folder or grant could not be verified; nothing ran.");
      return { text: "", error: "The selected turn could not be certified after dispatch. Inspect before continuing." } as unknown as RuntimeResult;
    }
  };

  const inlineTools = inlineSubagentCeiling(config);
  return {
    toolExposure: { persistentSubagents: persistentSubagentsEnabled(config) },
    subagents: {
      ...(scope === undefined || !persistentSubagentsEnabled(config) ? {} : { instances: scope.instances }),
      definitions,
      ...(subagents.definitions?.some((role) => role.antigravity && role.promptPath) ? { checkAntigravityStart } : {}),
      ...(definitions.some((role) => "choicePolicy" in role && role.choicePolicy) ? { pinChoice } : {}),
      ...(subagents.models === undefined ? {} : { models: subagents.models.map((choice) => ({
        name: choice.name ?? modelReferenceKey(choice.model),
        model: choice.model,
        key: modelReferenceKey(choice.model),
      })) }),
      // Authoring is on unless an operator turns it off; the ceiling is what
      // keeps that safe, so it is always resolved here rather than left to the
      // kernel's conservative read-only fallback.
      ...(config.subagents?.inline?.enabled === false || inlineTools.length === 0
        ? {}
        : { inline: { allowedTools: inlineTools } }),
      ...(subagents.maxConcurrent === undefined ? {} : { maxConcurrent: subagents.maxConcurrent }),
      ...(subagents.maxPerTurn === undefined ? {} : { maxPerTurn: subagents.maxPerTurn }),
      ...(subagents.maxTurns === undefined ? {} : { maxTurns: subagents.maxTurns }),
      ...(subagents.timeoutMs === undefined ? {} : { timeoutMs: subagents.timeoutMs }),
      run,
    },
  } as unknown as StaticRuntimeOptions;
}


/** Complete options object, constructed once per logical request and reused by router attempts. */
export function createSubagentsRuntimeExtension(
  config: MonoAgentConfig,
  deps: Parameters<typeof buildSubagentsOptions>[1],
  registry: ReturnType<typeof createSubagentInstanceRegistry> | undefined,
  computerExposure?: (metadata: Record<string, unknown> | undefined) => ComputerExposure,
): NonNullable<ConfiguredConversationHarnessOptions["runtimeOptionsForRequest"]> {
  return async ({ request, runId }) => {
    const exposure = computerExposure === undefined ? undefined : () => computerExposure(request.metadata);
    return registry === undefined || !persistentSubagentsEnabled(config)
      ? { runtimeOptions: buildSubagentsOptions(config, deps, undefined, exposure)! }
      : ({
        runtimeOptions: buildSubagentsOptions(config, deps, {
          conversationId: request.conversationId, runId,
          instances: await registry.open(request.conversationId),
        }, exposure)!,
      });
  };
}

export function createConfiguredSubagentRegistry(input: {
  readonly config: MonoAgentConfig;
  readonly runtime: MonoRuntimeLike;
  readonly agentRoot: string;
  readonly processJobsRegistry: ProcessJobsRootRegistrySnapshot;
  readonly processJobs: ConfiguredAgentInternalHooks["processJobs"];
  readonly harnessSandboxPolicy: SandboxPolicy | undefined;
  readonly clearSessionsBoundaryOptions: ClearSessionsRuntimeBoundaryOptions;
  readonly sandboxEngine: SandboxEngine | undefined;
}): ReturnType<typeof createSubagentInstanceRegistry> | undefined {
  const { config, runtime, agentRoot, processJobsRegistry, processJobs, harnessSandboxPolicy,
    clearSessionsBoundaryOptions, sandboxEngine } = input;
  const subagentRecoveryAccess = createSubagentRecoveryAccess({
    ...(processJobs?.service ? { service: processJobs.service } : {}),
    privateRoots: async () => {
      const loaded = await loadProcessJobsRootRegistryProtection(agentRoot, config.runtime.workspace);
      if (loaded.kind === "failed") throw new Error("Subagent observation policy is unavailable.");
      const current = await attestProcessJobsRootRegistrySnapshot(loaded, config.runtime.workspace);
      return [...processJobsProtectionPolicyRoots(current), subagentInstancesRoot(config)];
    },
    hostAccess: () => ({ workspace: config.runtime.workspace, readableRoots: [...(config.tools.filesystem?.readableRoots ?? [])],
      sandboxPolicy: mergeSandboxPolicies(harnessSandboxPolicy, clearSessionsSandboxPolicy(clearSessionsBoundaryOptions)), sandboxEngine }),
  });
  const instanceRegistry = persistentSubagentsEnabled(config)
    ? createSubagentInstanceRegistry({
        root: subagentInstancesRoot(config),
        ...config.subagents?.instances,
        ...subagentRecoveryAccess,
        ...(processJobs?.service?.bindManagedSubagents ? {
          ownerForReservation: (jobId: string) => ({ jobId, storeRoot: processJobs!.service!.settings.stateDir }),
          resolveOwner: (identity: import("../subagents/subagent-registry-ownership.js").SubagentOwnerIdentity) => processJobs!.service!.resolveSubagentOwner!(identity),
        } : {}),
        checkOwnerIndex: async (conversationId, known) => {
          // Only existing registered history is authoritative. Never scan/open an old root here.
          if (processJobsRegistry.kind === "empty") return "clear";
          const service = processJobs?.service;
          if (processJobsRegistry.kind !== "ready" || !service?.checkSubagentOwnerIndex
            || processJobsRegistry.roots.some((root) => root.canonicalPath !== service.settings.stateDir)) return "unavailable";
          return await service.checkSubagentOwnerIndex(conversationId, known);
        },
        salvageSession: async (id, root) => {
          if (!runtime.salvageDurableSession) throw new Error("Runtime cannot salvage durable sessions.");
          return runtime.salvageDurableSession(id, root);
        },
        retireSession: async (id, root) => {
          if (!runtime.retireDurableSession) throw new Error("Runtime cannot retire durable subagent sessions.");
          await runtime.retireDurableSession(id, root);
          // An instance may own an Antigravity conversation binding instead of a Pi session.
          await retireAntigravityBinding(id, root);
        },
      })
    : undefined;
  return instanceRegistry;
}

export function bindConfiguredManagedSubagents(
  config: MonoAgentConfig,
  instanceRegistry: ReturnType<typeof createSubagentInstanceRegistry> | undefined,
  processJobs: ConfiguredAgentInternalHooks["processJobs"],
): void {
  if (instanceRegistry && processJobs?.service?.bindManagedSubagents) {
    processJobs.service.bindManagedSubagents({ root: subagentInstancesRoot(config), roleTurns: instanceRegistry.roleTurns,
      salvage: async (identity) => await (await instanceRegistry.open(identity.conversationId, { existingOnly: true })).salvageReleased(identity),
      verify: async (identity) => await (await instanceRegistry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
      publish: async (phase, publication) => await (await instanceRegistry.open(publication.identity.conversationId, { existingOnly: true })).publishOwned(phase, publication),
    });
  }
}

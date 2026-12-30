import { ChildPreviews } from "../subagents/antigravity-preview.js";
import { processOutputSecrets } from "../process-jobs/process-output-redaction.js";
import { isDeepStrictEqual } from "node:util";
import { externalAccess, resolveSubagentRoute, selectionForRoute, SUBAGENT_CAPABILITIES, type SubagentRoute } from "@mono-agent/contracts";
import { sharedNativeSubagentModels, type MonoAgentSubagentConfig } from "@mono-agent/config";
import type { RuntimeSubagentDefinition, RuntimeSubagentRunRequest, RuntimeSubagentRunResult, RuntimeSubagentRun, RuntimeSubagentsOptions } from "@mono-agent/turn/host/types";
import { pinSubagentChoice, readChoiceInstructions } from "../subagents/subagent-choice-authority.js";
import { INLINE_SUBAGENT_UNGRANTABLE, SUBAGENT_HARD_DENY } from "@mono-agent/contracts";
import { configProviderOptions } from "./configured-runtime-options.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { MonoAgentConfig } from "@mono-agent/config";
import { composeHostTurnEnvelope, formatHostCapabilities, HOST_TURN_CONTEXT_GUIDANCE, renderSkillIndexSection } from "@mono-agent/conversation";
import type { ConversationHarnessOptions } from "@mono-agent/conversation";
import { describeMonoRuntimeSupport, monoRuntimeSupportsLiveInput, nativeSubagentResult } from "@mono-agent/turn/host";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
import { mergeSandboxPolicies } from "@mono-agent/turn/host/sandbox";
import type { MonoRuntimeLike, RuntimeModelReference, RuntimeResult, RuntimeRunOptions, SandboxEngine, SandboxPolicy } from "@mono-agent/turn/host/types";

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
import { within, type PrivateRoots } from "../subagents/antigravity-workdir.js";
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

/** Operator profiles have their own grants; only the parent's denies carry down. */
export function effectiveProfileTools(config: MonoAgentConfig, profile: Pick<MonoAgentSubagentConfig, "grant">): readonly string[] {
  const native = profile.grant.native;
  if (!native) return [];
  const denied = new Set(native.disallowedTools.map(canonicalToolName));
  return [...native.allowedTools.map(canonicalToolName), ...(persistentSubagentsEnabled(config) ? ["AskParent"] : [])].filter((name) => !denied.has(name));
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
): (StaticRuntimeOptions & { subagents: RuntimeSubagentsOptions }) | undefined {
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
  const definitions = subagents.profiles.map((role): RuntimeSubagentDefinition => {
    try { snapshots.set(role.name, readChoiceInstructions(role)); }
    catch { /* No path or prompt bytes in diagnostics. */ }
    const servers = role.grant.native?.mcpServers;
    selectMcpServers(availableMcpServers, deferredBuiltin(availableMcpServers) ? withoutName(servers) : servers, role.name);
    return { name: role.name, description: role.description, grant: role.grant, systemPrompt: snapshots.get(role.name)?.text ?? "",
      ...(role.timeoutMs === undefined ? {} : { timeoutMs: role.timeoutMs }) };
  });
  const inlineTools = inlineSubagentCeiling(config);
  const inline = subagents.inline?.enabled !== false && inlineTools.length > 0;
  const models = sharedNativeSubagentModels(subagents);
  const skillsDeniedGlobally = isReadSkillDenied(config.tools.disallowedTools);

  function currentRole(definition: RuntimeSubagentDefinition): MonoAgentSubagentConfig {
    const configured = config.subagents?.profiles.find((role) => role.name === definition.name);
    if (!definition.helper) {
      if (!snapshots.has(definition.name)) {
        throw new Error(`Subagent "${definition.name}" instructions are unavailable. Check the prompt, file access, size and links before trying again.`);
      }
      if (!configured || configured.timeoutMs !== definition.timeoutMs || definition.systemPrompt !== snapshots.get(definition.name)?.text) {
        throw new Error("This role or its instructions are no longer available.");
      }
      return configured;
    }
    const general = definition.helper === "general-purpose";
    const tools = definition.grant.native?.allowedTools;
    const ceiling = general ? DEFAULT_SUBAGENT_TOOLS.filter((name) => !inline || inlineTools.includes(name)) : inlineTools;
    if (configured || general !== (definition.name === "general-purpose") || !general && !inline || !tools?.length
      || tools.some((tool) => !ceiling.includes(tool))) throw new Error("Invalid helper permissions.");
    return { name: definition.name, description: definition.description, prompt: definition.systemPrompt, selection: "list",
      grant: { models: models.map(({ name, model, context1M }) => ({ harness: "native", name, model, context1M })),
        default: { origin: "parent" }, access: general ? "read-only" : "unrestricted",
        native: { allowedTools: tools, disallowedTools: SUBAGENT_HARD_DENY, mcpServers: [] } } };
  }

  const pinChoice: NonNullable<RuntimeSubagentsOptions["pinChoice"]> = async ({ definition, ...input }) => {
    const role = currentRole(definition);
    const instructions = definition.helper ? { text: definition.systemPrompt } : snapshots.get(role.name);
    return pinSubagentChoice({ ...input, role }, {
      config, privateRoots, home: (deps.env ?? process.env).HOME, instructions,
      serverGrant: (role) => {
        const names = role.grant.native?.mcpServers;
        if (!names?.length) return undefined;
        const available = toolPolicyInput(config, undefined, deps.env).mcpServers ?? {};
        return selectMcpServers(available, deferredBuiltin(available) ? withoutName(names) : names, role.name);
      },
    });
  };
  const run: RuntimeSubagentRun = async (input) => {
    const request = { ...input, route: structuredClone(input.route), definition: structuredClone(input.definition) };
    const { route, definition, instance, choicePin, choiceAccess } = request;
    const capabilities = SUBAGENT_CAPABILITIES[route.harness];
    const verifyChoice = async () => {
      const current = currentRole(definition).grant;
      if (!choicePin || choicePin.folder !== request.cwd || !request.matchesChoicePrompt(request.prompt)
        || instance?.fresh && instance.turns > 0 && (!instance.previousRoute || instance.previousRoute.harness === route.harness)
        || instance && (!request.armChoice || !instance.turnToken) || request.abortSignal.aborted || !Number.isFinite(request.deadlineAt) || Date.now() >= request.deadlineAt
        || request.turnBudget.phase === "wrap_up" && !capabilities.wrapUp
        || !isDeepStrictEqual(route, resolveSubagentRoute(definition.grant, { current, active: instance?.previousRoute, ...selectionForRoute(route) }))) {
        throw new Error("Subagent role no longer authorizes this turn.");
      }
      if (externalAccess(current) && (!isDeepStrictEqual(request.sandboxPolicy, choiceAccess?.sandboxPolicy)
        || request.sandboxEngine !== choiceAccess?.sandboxEngine)) throw new AntigravityRefusal("The working folder sandbox authority changed.");
      await pinChoice({ definition, selected: route, prior: choicePin, ...(choiceAccess ? { access: choiceAccess } : {}),
        ...(request.requestedFolder ? { requestedFolder: request.requestedFolder } : {}) });
    };
    let committed = false;
    const refusal = (message: string): RuntimeSubagentRunResult => ({ text: "", delivery: "not_delivered", failure: { kind: "refused", message },
      ...(request.abortSignal.aborted ? { cancelled: true } : {}) });
    try {
      await verifyChoice();
      if (!capabilities.steering) request.liveInput?.markUnsupported();
      switch (route.harness) {
        case "native": return await runNativeSubagent(request, route, verifyChoice, () => { committed = true; });
        case "antigravity-cli":
          committed = true; // Only the transport may certify no delivery once control transfers.
          return await runAntigravityCli({ ...request, route, verifyChoice }, { config, privateRoots, ...(deps.env ? { env: deps.env } : {}) });
        default: return route satisfies never;
      }
    } catch (error) {
      if (!committed) return refusal(error instanceof AntigravityRefusal ? error.message : "This model, effort, working folder or grant could not be verified; nothing ran.");
      const cancelled = request.abortSignal.aborted;
      const reason = cancelled ? "cancelled" : error instanceof TypeError ? "runtime type error"
        : error instanceof RangeError ? "runtime range error" : "runtime failure";
      return { text: "", delivery: "unknown", ...(cancelled ? { cancelled: true } : {}),
        failure: { kind: "failed", message: `Subagent ${reason} after dispatch. Inspect before continuing.` } };
    }
  };

  async function runNativeSubagent(request: RuntimeSubagentRunRequest, selected: Extract<SubagentRoute, { harness: "native" }>,
    verifyChoice: () => Promise<void>, commit: () => void): Promise<RuntimeSubagentRunResult> {
    const native = currentRole(request.definition).grant.native;
    if (!native) throw new Error("No current native grant.");
    const childModel = selected.model;
    const turnToken = request.instance?.turnToken;
    const exact = !!request.instance || !!selected.alias;
    const overrides = modelReferenceKey(childModel) !== modelReferenceKey(deps.baseModel);
    if (exact && !deps.runtimeForModel) throw new Error("Primary-only dispatch is unavailable.");
    const runtime = (exact || overrides) && deps.runtimeForModel ? deps.runtimeForModel(childModel) : deps.runtime;
    // The same WebFetch selection as the parent: only for an omitted command.
    const childBrowserCommandResolver = webFetchBrowserCommandResolver(config.tools.web?.fetch);

    // Whether this child may inherit the parent's skill index. Decided here
    // because this is the only layer holding all four inputs: the offered
    // entries, the config's deny list, the profile's, and the child's RESOLVED
    // route. Undefined means the child runs exactly as it did before — the
    // prompt is untouched and neither run option is set.
    const profileDeniesSkills = isReadSkillDenied(native.disallowedTools ?? []);
    const childSkills = request.skillsRoot !== undefined
      && (request.skills?.length ?? 0) > 0
      && !skillsDeniedGlobally
      && !profileDeniesSkills
      && childRuntimeSupportsSkills(childModel)
      ? request.skills?.map((skill) => ({ ...skill, description: skill.description ?? "" }))
      : undefined;

    // Appended, not prepended: the parent's own context orders these as
    // Core -> Identity -> ... -> Skill Index -> user message, and a profile's
    // systemPrompt IS the child's identity. Putting skills ahead of it is an
    // order no other surface uses.
    const childSystemPrompt = childSkills === undefined
      ? request.definition.systemPrompt
      : `${request.definition.systemPrompt}\n\n${renderSkillIndexSection(childSkills)}`;

    let subagentQuestion: RuntimeResult["subagentQuestion"];
    let submitted = false;
    const askParentExposed = SUBAGENT_CAPABILITIES[selected.harness].askParent && !!request.instance && !!request.markAwaiting
      && ![...config.tools.disallowedTools, ...native.disallowedTools].includes("AskParent");
    const askParentController = askParentExposed && scope
      ? { submit: async (question: NonNullable<RuntimeResult["subagentQuestion"]>): Promise<void> => {
        if (submitted) throw new Error("AskParent already submitted a question this turn.");
        submitted = true;
        try {
          await request.markAwaiting!(question);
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
      : Math.max(1, Math.min(remainingMs - settlementMarginMs, subagents!.commandTimeoutMs ?? 1_800_000));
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
        instanceTurn: { ...request.turnBudget.instanceTurn, max: subagents!.instances?.maxTurns ?? 60 } }),
    } };
    // A child never reaches further than its parent request: only a foreground
    // child of an admitted (or non-web configured) parent keeps the built-in
    // desktop server its profile names. Detached children never inherit it.
    const exposure = parentComputerExposure?.();
    const childComputer = exposure === undefined || exposure === "configured" || (exposure === "admitted" && request.detached !== true);
    const withoutBuiltin = (servers: Record<string, unknown>) => childComputer || config.tools.computerUse === undefined
      ? servers : Object.fromEntries(Object.entries(servers).filter(([name]) => name !== COMPUTER_USE_SERVER_NAME));
    const available = toolPolicyInput(config, undefined, deps.env).mcpServers ?? {};
    const names = native.mcpServers;
    const skipBuiltin = config.tools.computerUse !== undefined && (!childComputer || deferredBuiltin(available));
    const childServers = selectMcpServers(available, skipBuiltin ? withoutName(names) : names, request.definition.name);
    // A child that would receive the built-in desktop server, but whose driver
    // is missing now, refuses visibly instead of running without it.
    if (childComputer && config.tools.computerUse !== undefined && native.mcpServers?.includes(COMPUTER_USE_SERVER_NAME) === true
      && !Object.hasOwn(childServers, COMPUTER_USE_SERVER_NAME)) {
      return { text: "", delivery: "not_delivered", failure: { kind: "refused",
        message: `Subagent "${request.definition.name}" needs computer use, but the cua-driver executable was not found. Install it separately or set tools.computerUse.command.` } };
    }
    // Each native journal begin needs a distinct id. The optional checkpoint
    // is a second journal operation in the SAME fenced instance turn. Only
    // the native descriptor/receipt use this phase-specific id; ownership,
    // aggregate billing and the returned continuity proof keep the token.
    const nativeRunId = selected && turnToken && request.turnBudget?.phase === "wrap_up"
      ? `${turnToken}:wrap_up` : turnToken;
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
    const options: RuntimeRunOptions = {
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
        sessionIdleTimeoutMs: subagents!.instances?.idleTtlMs ?? 86_400_000,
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
      ...(selected.effort ? { effort: selected.effort } : {}),
      allowedTools: [...new Set([...native.allowedTools, ...(askParentExposed ? ["AskParent"] : [])])],
      disallowedTools: [...new Set([...native.disallowedTools, ...config.tools.disallowedTools, ...SUBAGENT_HARD_DENY])],
      mcpServers: withoutBuiltin(childServers),
      abortSignal: request.abortSignal,
      ...(request.ownedForegroundProcesses ? { ownedForegroundProcesses: request.ownedForegroundProcesses } : {}),
      onEvent: request.onEvent,
      // Depth propagation is the recursion lock the kernel also enforces.
      subagents: { depth: request.depth },
    };
    const runPrimary = async () => {
      if (!runtime.prepareNativeDispatch || request.instance && !recovery) throw new Error("Primary-only dispatch with continuity is unavailable.");
      const { sessionId, sessionKeepAlive, sessionIdleTimeoutMs, sessionTurn, sessionRecovery, ...prepareOptions } = options;
      const lease = await runtime.prepareNativeDispatch(system, prepareOptions);
      try {
        const { model, effort, supportedEfforts } = lease.snapshot;
        if (model.provider !== childModel.provider || model.id !== childModel.model || selected.effort !== undefined
          && (effort !== selected.effort || !supportedEfforts?.includes(selected.effort))) {
          throw new AntigravityRefusal("The prepared native model or effort does not match the authorized choice; nothing ran.");
        }
        await verifyChoice();
        lease.assertReady?.();
        if (request.instance) await request.armChoice!();
        commit();
        await verifyChoice();
        lease.assertReady?.();
        return await lease.run(request.instance ? { sessionId: sessionId!, sessionKeepAlive: sessionKeepAlive!, sessionIdleTimeoutMs: sessionIdleTimeoutMs!,
          sessionTurn: sessionTurn!, sessionRecovery: sessionRecovery!, instanceSessionMode: request.instance.fresh ? "create" : "resume" } : {});
      } finally { await lease.close(); }
    };
    if (!exact) commit();
    const result = exact ? await runPrimary() : await runtime.run(system, options);
    // Only the selected runtime can certify its durable tail. A matching id alone
    // is not recovery evidence; router fallback intentionally drops the receipt.
    let retained = false;
    const receipt = result.providerSessionRecovery;
    if (recovery && receipt && receipt.runId === recovery.runId && receipt.revision === 0
      && receipt.providerSessionId === request.instance!.sessionId
      && result.providerSessionId === request.instance!.sessionId
      && receipt.modelKey === modelReferenceKey(childModel) && typeof receipt.tipId === "string" && receipt.tipId.length > 0) {
      try {
        // Match the native journal to the host mailbox's actual acknowledgements, never to offers or provider text.
        const appliedInputIds = request.liveInput?.applied?.().map(({ id }) => id) ?? [];
        retained = await runtime.recoverSession!(receipt, { appliedInputIds });
      } catch { /* Fail closed. */ }
    }
    const projected = nativeSubagentResult(result);
    const lost = result.failureKind === "session_continuity_lost" || !!request.instance && !projected.failure && !projected.cancelled && !retained;
    if (lost) return { ...projected, text: "", failure: { kind: "session_continuity_lost", message: "The persistent session could not be certified; close it and start another." },
      ...(turnToken ? { continuity: { turnToken, state: "lost" } } : {}) };
    return { ...projected, ...(turnToken ? { continuity: { turnToken, state: retained ? "retained" : "unknown" } } : {}),
      ...(subagentQuestion && !projected.failure && !projected.cancelled ? { question: subagentQuestion } : {}) };
  }

  return {
    toolExposure: { persistentSubagents: persistentSubagentsEnabled(config) },
    subagents: {
      createOperatorPreviews: () => new ChildPreviews(processOutputSecrets(deps.env === process.env ? undefined : deps.env)),
      ...(scope === undefined || !persistentSubagentsEnabled(config) ? {} : { instances: scope.instances }),
      definitions,
      pinChoice,
      models: models.map(({ name, model, context1M }) => ({ name, model, context1M, key: modelReferenceKey(model) })),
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
  };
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
  const instanceRegistry = createSubagentInstanceRegistry({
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
        retireSession: async (id, root, harness) => {
          if (SUBAGENT_CAPABILITIES[harness].remoteBinding) return await retireAntigravityBinding(id, root);
          if (!runtime.retireDurableSession) throw new Error("Runtime cannot retire durable subagent sessions.");
          await runtime.retireDurableSession(id, root);
        },
      });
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

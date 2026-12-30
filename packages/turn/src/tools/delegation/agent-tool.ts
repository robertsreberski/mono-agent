import { SUBAGENT_EFFORT_LEVELS, externalAccess } from "@mono-agent/contracts";
import type { RuntimeSubagentExecution, RuntimeSubagentProgressEvent, RuntimeSubagentInstance, RuntimeSubagentRunResult, RuntimeSubagentOutcome } from "../../contracts/runtime.js";
import { admit, aliases, GENERAL_PURPOSE_SUBAGENT, inlineCeiling, INLINE_NAME_RE, roleNote, type AgentContext, type AgentParameters, type Continuation } from "./admission.js";
import { reportDetachedProgress, createActivityCollector, childReceipt, costNumber } from "./activity.js";
import {
  formatSubagentResult, persistSubagentResult, classifyOutcome, attachWrapUpSignals, toWrapUpRecord, buildWrapUpPrompt,
  RESULT_MAX_BYTES, WRAP_UP_MAX_TURNS, isMaxTurnsExhaustion,
} from "./result.js";
export { DEFAULT_SUBAGENT_TOOLS } from "./admission.js";
// The `Agent` built-in: delegate a self-contained task to a subagent that runs
// independently and reports back.
//
// Deliberately NOT built with `createBuiltinTool`. That wrapper normalizes
// filesystem params (meaningless here), tracks file writes (N/A), and — the
// real hazard — rethrows any result text matching /^Error:/ as a tool failure,
// which would reclassify a subagent whose *final answer* happens to start with
// "Error:" and throw away its activity log. This mirrors
// `createStructuredOutputTool` instead, building the pi tool object directly;
// the shared approval gate and bloat guard still wrap it, because those are
// applied to the whole tool array in `getPiBuiltinTools`.

// @ts-check

import { randomUUID } from "node:crypto";

import { resolve } from "node:path";

import { budgetForRun, slotsForOptions } from "./budget.js";
export { subagentInvocationCount, subagentUsageForRun } from "./budget.js";
import { publicBackgroundStartFailure } from "../commands/process-jobs.js";

/** Label for the operator-selected Antigravity CLI execution route. */
const ANTIGRAVITY_LABEL = "Antigravity CLI";
export { SUBAGENT_HARD_DENY } from "@mono-agent/contracts";

const DEFAULT_MAX_CONCURRENT = 5;
const DEFAULT_MAX_PER_TURN = 20;
const DEFAULT_MAX_TURNS = 100;
const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1_000;

export const EFFORT_LEVELS: readonly string[] = SUBAGENT_EFFORT_LEVELS;
const DEADLINE_GRACE_MS = 5_000;
/** Sentinel distinguishing "deadline won the race" from a real child result. */
const DEADLINE = Symbol("subagent-deadline");
// Reserve time inside the owning job for cooperative abort, command cleanup and registry publication.
const JOB_SETTLEMENT_MARGIN_MS = 15_000;

/** Aggregate ceiling for every Agent result in one logical turn. */
const TURN_RESULT_MAX_BYTES = 120_000;
const RESULT_RESERVATION = 512;

const DESCRIPTION_BASE = `Delegate a self-contained task to a subagent that works independently and reports back.

Use this when a task is (a) well-scoped, (b) likely to need many tool calls or a lot of reading you do not want in your own context, and (c) answerable with a written summary. Good: "find every call site of X and summarize the patterns", "read these 12 files and report which handle Y". Bad: anything needing back-and-forth, anything where you need raw output rather than a summary, or a task you could finish in one or two tool calls yourself.

Hard constraints, plan around them:
- The subagent starts with an EMPTY context. It cannot see this conversation, the user's message, or your earlier tool results. Put everything it needs in \`prompt\`.
- It cannot ask you or the user anything. One shot.
- It cannot spawn subagents of its own.
- You get its final written answer plus a compact log of what it did. You do NOT get its raw tool output.
- It is read-only by default and cannot send messages to any channel.

State exactly what you want back ("return a bullet list of file:line and a one-line description each"), or you will get an unusable ramble.`;

/**
 * @param ceiling Tools available to the runtime-owned general-purpose or authored profiles, or null when authoring is off.
 */
function toolDescription(subagents: RuntimeSubagentsOptions, definitions: readonly RuntimeSubagentDefinition[], ceiling: readonly string[] | null, instancesEnabled: boolean) {
  const maxConcurrent = positiveInt(subagents!.maxConcurrent, DEFAULT_MAX_CONCURRENT);
  const parallel = `\n\nSeveral Agent calls in ONE message can overlap (up to ${maxConcurrent} at a time). An invoked stateful, mutating, MCP, or unknown tool in that message is an exclusive barrier: later calls wait until its result settles. For long commands, use background process jobs when available rather than holding the batch behind a foreground command.`;
  const named = definitions.length === 0
    ? ""
    : `\n\nAvailable subagents:\n${definitions.map((d) => `- ${d.name}: ${d.description}${roleNote(d.grant)}`).join("\n")}\n`
      + `- ${GENERAL_PURPOSE_SUBAGENT}: read-only researcher inheriting the main model. Used when \`name\` is omitted.`;
  // With authoring on, `name` is a free string rather than an enum, so it is
  // the model's only signal for which of the two shapes it is writing. Left
  // implicit, a caller that wants a configured profile AND a descriptive label
  // splits those across two fields — label into `name`, profile into an
  // invented one — and the closed schema rejects the whole call before any of
  // the handler's precise errors can run.
  const routeOptions = aliases(subagents).length > 0 ? "`model` or `effort`" : "`effort`";
  const shapes = ceiling === null
    ? ""
    : `\n\nExactly two ways to call this, and \`name\` carries the agent's identity in both:\n- Use a configured one: set \`name\` to a name from the list above. Optionally set ${routeOptions}.\n- Build one for this task: set \`name\` to a NEW kebab-case name AND \`systemPrompt\` to its full instructions (optionally \`tools\` and ${routeOptions}). Do that when no configured one fits — a dedicated prompt beats stuffing constraints into \`prompt\`.\n\n\`description\` is the short label shown in the activity log, never the agent's name. There is no separate field for choosing a configured agent.`;
  // The ceiling is listed because the model has no other way to discover it: a
  // tool it cannot see is indistinguishable from one it forgot to ask for.
  const inline = ceiling === null
    ? ""
    : `\n\nTools you may grant a subagent you build: ${ceiling.join(", ")}. Anything else is dropped. Omit \`tools\` for a read-only helper.`;
  const base = instancesEnabled
    ? DESCRIPTION_BASE.replace("Bad: anything needing back-and-forth, anything where", "Bad: anything where")
      .replace("- It cannot ask you or the user anything. One shot.",
        "- A persistent child (native or eligible Antigravity) can ask you through AskParent and return awaiting_reply. Reply with AgentManage({id, message}). It cannot contact the user.")
    : DESCRIPTION_BASE;
  return `${base}${parallel}${named}${shapes}${inline}`;
}

/** A detached child cannot keep a stale service's registry writer across shutdown. */
function registryIo<T>(execution: RuntimeSubagentExecution | undefined, operation: () => Promise<T>) {
  return execution?.managed ? execution.managed.withRegistry(operation) : operation();
}

function positiveInt(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Build the `Agent` tool, or null when subagents are unavailable for this run.
 * @param [continuation] Internal AgentManage dispatch; never model supplied.
 */
/** A child has no owner browser dispatch, even if its parent has one. */
export function subagentToolEnvironment(
  environment: { readonly schema: 1; readonly values: Readonly<Record<string, string>>; readonly pathPrepend?: readonly string[] },
  _callIndex: number,
): { readonly schema: 1; readonly values: Readonly<Record<string, string>>; readonly pathPrepend?: readonly string[] } {
  const { AGENT_BROWSER_SESSION, AGENT_BROWSER_CDP, ...values } = environment.values;
  return AGENT_BROWSER_SESSION === undefined && AGENT_BROWSER_CDP === undefined ? environment : { ...environment, values };
}

export function createAgentTool(subagents: RuntimeSubagentsOptions | null | undefined, context: AgentContext = {}, continuation?: Continuation) {
  if (!subagents || typeof subagents!.run !== "function") return null;
  // Structural recursion lock #1: a subagent's own tool set never contains
  // `Agent`, regardless of what any host-supplied `run` forwards.
  if (positiveInt(subagents!.depth, 0) > 0 || Number(subagents!.depth || 0) > 0) return null;

  const instances = context.instancesEnabled === false ? undefined : subagents!.instances;
  const persistentExposure = context.instancesEnabled !== false && (context.persistentExposure ?? Boolean(instances));
  const background = instances?.reserve && instances?.releaseReservation ? subagents!.backgroundSubagentController : undefined;
  const definitions = [...(subagents.definitions ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const maxConcurrent = positiveInt(subagents!.maxConcurrent, DEFAULT_MAX_CONCURRENT);
  const maxPerTurn = positiveInt(subagents!.maxPerTurn, DEFAULT_MAX_PER_TURN);
  const names = definitions.map((definition) => definition.name);
  const modelNames = aliases(subagents);

  const slots = slotsForOptions(subagents, maxConcurrent, context.parentRunId);
  // Budget state hangs off the shared `subagents` options object, NOT this
  // closure: getPiBuiltinTools runs once per ROUTER ATTEMPT, so a closure-local
  // counter would reset on every same-model retry and failover, multiplying the
  // effective ceiling by the number of attempts. Keyed by parent run so a later
  // logical turn starts fresh, and bounded so a long-lived host cannot grow it.
  const budget = budgetForRun(subagents, context.parentRunId);

  // The ceiling doubles as the authoring switch: null means the closed schema
  // this tool has always had, with `name` restricted to configured profiles.
  const ceiling = inlineCeiling(subagents!.inline)?.slice().sort() ?? null;

  const parameters = {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        minLength: 1,
        description: "The complete, self-contained task. The subagent sees NONE of this conversation — restate all needed context, file paths, and the exact shape of the answer you want back.",
      },
      // A free-string `name` and a closed enum are mutually exclusive, and no
      // JSON Schema conditional expresses "enum unless systemPrompt is present"
      // portably across providers. Keeping the enum whenever authoring is off
      // means turning the feature off is a true return to the old contract.
      ...(ceiling !== null
        ? {
            name: {
              type: "string",
              pattern: INLINE_NAME_RE.source,
              description: `A configured profile's name, or the name to give a subagent you author here with \`systemPrompt\`. Omit for ${GENERAL_PURPOSE_SUBAGENT}.`,
            },
            systemPrompt: {
              type: "string",
              minLength: 1,
              maxLength: 8_000,
              description: "Build a specialist for this one task: its complete instructions. Requires `name`. Omit to use a configured profile instead.",
            },
            tools: {
              type: "array",
              items: { type: "string", minLength: 1 },
              maxItems: 20,
              description: `Tools the subagent you author needs, e.g. ["Read","Edit","Bash"]. Only usable with \`systemPrompt\`. Available: ${ceiling.join(", ")}. Omit for a read-only helper.`,
            },
          }
        : {}),
      ...(ceiling === null && names.length > 0
        ? {
            name: {
              type: "string",
              enum: [...names, GENERAL_PURPOSE_SUBAGENT],
              description: `Which subagent profile to use. Omit for ${GENERAL_PURPOSE_SUBAGENT}.`,
            },
          }
        : {}),
      effort: {
        type: "string",
        enum: [...EFFORT_LEVELS],
        description: "Reasoning effort for the subagent. Omit to use the profile or selected model default; ordinary unpinned native helpers inherit yours.",
      },
      ...(modelNames.length === 0 ? {} : { model: {
        type: "string",
        enum: modelNames,
        description: "Choose an approved alias instead of the default. Each profile accepts only its own list; helpers use only shared native models. "
          + (subagents.models ?? []).map(({ name, model }) => `${name} → ${model.reference}`).join(", "),
      } }),
      ...(persistentExposure ? {
        verification: { type: "object", additionalProperties: false, required: ["workdir"], properties: {
          workdir: { type: "string", maxLength: 2048 }, reportPath: { type: "string", maxLength: 512 },
        }, description: "Optional observation-only worktree and relative report presence target. Does not change command cwd, widen permissions, authorize work, or establish verification success." },
        persist: { type: "boolean", description: "Keep this subagent alive so you can continue it with AgentManage. Off by default; set it only when a follow-up turn is actually expected, and close the instance when that follow-up is done." },
        id: { type: "string", pattern: INLINE_NAME_RE.source, description: "Instance id; only with persist." },
      } : {}),
      ...(definitions.some((definition) => externalAccess(definition.grant)) ? { workdir: { type: "string", minLength: 1, maxLength: 1024,
        description: "For any profile authorizing Antigravity CLI, including mixed profiles: absolute folder the child works in, inside the folders the operator allowed. Omit for your own working folder. A persistent child keeps the folder it started in." } } : {}),
      ...(persistentExposure ? { background: { type: "boolean", description: "Run the child detached (requires persist: true); this conversation wakes on completion or AskParent. Only for sustained work that outlives a reply — a short answer you need now stays foreground. Do not poll or replay." } } : {}),
      description: {
        type: "string",
        maxLength: 80,
        description: "3-6 word label for this task, shown in the activity log.",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  };

  const tool = {
    name: "Agent",
    label: "Agent",
    description: toolDescription(subagents, definitions, ceiling, persistentExposure) + (persistentExposure ? "\n\nA child is stateless by default: it answers once and holds nothing afterwards, which is right for most delegations. Set persist: true only when you will actually continue this child with AgentManage — corrections, follow-up questions, a multi-step assignment — because a persistent instance keeps its transcript and one of this conversation’s live instance slots until you close it; close it as soon as the follow-up is done." : "") + (persistentExposure ? " background: true detaches the child (it currently requires persist: true) and returns a durable started receipt; this exact conversation wakes when the child settles or asks you a question. Reserve it for sustained work that outlives a reply, not for a short question whose answer you need now. Do not poll or replay." : ""),
    parameters,
    // Agent is shareable in safe-parallel mode even when exclusive tools are
    // offered; the harness gate serializes those tools only when invoked.
    executionMode: undefined,
    async execute(toolCallId: string, params: AgentParameters, signal?: AbortSignal) {
      if (signal?.aborted) throw new Error("tool execution aborted");

      if (Object.hasOwn(params, "handoff")) throw new Error("Error: handoff is available only on an explicit AgentManage source change.");
      if (params.background !== undefined && typeof params.background !== "boolean") throw new Error("Error: background must be a boolean.");
      if (params.background === true && !background) throw new Error("Error: background subagents are unavailable in this conversation.");
      if (params.background === true && !continuation && params.persist !== true) throw new Error("Error: background requires persist: true.");
      const detached = params.background === true;
      const reservation = detached ? randomUUID() : undefined;
      if (!instances && (params.persist !== undefined || params.id !== undefined)) {
        throw new Error("Error: persistent subagent instances are unavailable in this conversation.");
      }
      if (params.verification !== undefined && params.persist !== true) throw new Error("Error: verification metadata requires persist: true and does not change cwd.");
      if (params.persist !== undefined && typeof params.persist !== "boolean") throw new Error("Error: persist must be a boolean.");
      if (params.id !== undefined && params.persist !== true) throw new Error("Error: id requires persist: true.");
      if (params.model !== undefined && !modelNames.includes(params.model)) {
        throw new Error(`Error: unknown model "${params.model}". Choices: ${modelNames.join(", ") || "none configured"}.`);
      }
      const { profile, choice, selected, capabilities, droppedTools, requested, launch, routeLabel, boundary, selectedFolder, promptSnapshot } =
        await admit(subagents!, context, params, continuation);
      const persistedRoute = choice && { choice };
      const configuredTimeoutMs = positiveInt(profile.timeoutMs, positiveInt(subagents!.timeoutMs, DEFAULT_TIMEOUT_MS));
      let instance: RuntimeSubagentInstance | undefined;

      // The concurrency cap bounds resources, not cost: a delegation loop can
      // fire calls serially across turns without ever contending the semaphore.
      // This counter is the actual runaway guard.
      if (budget.total >= maxPerTurn) {
        throw new Error(
          `Error: subagent budget for this turn is exhausted (${maxPerTurn} of ${maxPerTurn} used). Do the remaining work yourself.`,
        );
      }
      // Reserve before queuing so parallel completions cannot consume another call's receipt.
      if (!detached && TURN_RESULT_MAX_BYTES - budget.bytes < RESULT_RESERVATION) {
        throw new Error("Error: subagent result byte budget exhausted for this turn. No child was started.");
      }
      budget.total += 1;
      const callIndex = budget.total;

      const finishInstance = (id: string, outcome: RuntimeSubagentOutcome) =>
        instances!.finish(id, outcome, instance!.activeTurn!.token);
      const createInstance = async () => {
        if (!choice) throw new Error("Missing persistent admission.");
        return instances!.create({ ...(params.id === undefined ? {} : { id: params.id }),
          name: profile.name, systemPrompt: profile.systemPrompt, definition: profile,
          claim: { choice, ...(reservation ? { reservation } : {}) }, ...(params.verification ? { verification: params.verification } : {}),
        }, context.recoveryAccess);
      };
      if (detached) {
        let retained;
        try { retained = continuation?.record ?? await createInstance(); }
        catch (cause) {
          const error = cause as { code?: string; occupancy?: number; limit?: number } | undefined;
          if (error?.code === "subagent_instance_capacity" && Number.isSafeInteger(error.occupancy) && Number.isSafeInteger(error.limit)) {
            throw new Error(`Subagent live instances full: ${error.occupancy}/${error.limit} (subagents.instances.maxPerConversation); close idle instances or raise the configured limit.`);
          }
          if (["subagent_ownership_held", "subagent_owner_unavailable", "subagent_recovery_required", "subagent_stale_turn"].includes(error?.code ?? "") && error) {
            throw Object.assign(new Error(error.code), { code: error.code });
          }
          throw new Error("Subagent instance could not be created; check the instance id, recovery state, and configured limits.");
        }
        instance = !continuation ? retained : continuation?.acknowledgement
          ? await instances!.reserve!(retained.id, reservation!, continuation.acknowledgement, context.recoveryAccess, persistedRoute)
          : await instances!.reserve!(retained.id, reservation!, undefined, context.recoveryAccess, persistedRoute, !continuation);
        try {
          const started = await background!.startInternal({ kind: "internal", tool: continuation ? "AgentManage" : "Agent",
            jobId: reservation!, instanceId: retained.id,
            ...(background!.managed ? { managed: { instanceIncarnation: instance.incarnation ?? "", turnToken: instance.activeTurn?.token ?? "" } } : {}),
            // `description` is the model-authored activity label (never the prompt); it names the job card.
            ...(typeof params.description === "string" && params.description.trim() ? { description: params.description } : {}),
            // Request headroom for the child timer and settlement. The host still
            // enforces its hard runtime cap at admission.
            timeoutMs: configuredTimeoutMs + JOB_SETTLEMENT_MARGIN_MS,
            // The identity is host-validated; raw prompts and tool parameters never enter job metadata.
            cleanup: () => instances!.releaseReservation!(retained.id, reservation!),
            run: async (childSignal, _writeOutput, reportProgress, execution) => {
              try {
                let result;
                try { result = await runTurn(childSignal, reportProgress, execution); }
                catch (error) { throw markChildRunFailure(error); }
                const { question, status, childStillBusy } = result.details.subagent;
                return {
                  ...(result.answer === undefined ? {} : { answer: result.answer }),
                  status, childStillBusy: childStillBusy === true,
                  ...(question ? { question: { question: question.question, ...(question.options ? { options: [...question.options] } : {}) } } : {}),
                  output: JSON.stringify({ resultReference: result.resultReference, instanceId: retained.id, ...result.details.subagent,
                    answer: result.content[0]!.text, artifacts: result.details.tool_payload_saved_paths ?? [] }) };
              } finally { await registryIo(execution, () => instances!.releaseReservation!(retained.id, reservation!)); }
            },
          });
          const state = started.state === "queued" ? "queued; no child or provider has started" : "running";
          const receipt = { jobId: started.jobId, instanceId: retained.id, state: started.state,
            ...(choice ? { selected: choice.selected } : {}),
            ...(started.queuePosition === undefined ? {} : { queuePosition: started.queuePosition }),
            ...(started.queueDeadlineAt === undefined ? {} : { queueDeadlineAt: started.queueDeadlineAt }) };
          const text = `Background subagent ${state}. This conversation will wake on completion or AskParent.`
            + ` Do not poll, replay, or report completion yet.\n${JSON.stringify(receipt)}`;
          return { content: [{ type: "text", text }] as const,
            details: { tool: continuation ? "AgentManage" : "Agent", jobId: started.jobId, instanceId: retained.id, state: started.state, ...(choice ? { selected: choice.selected } : {}),
              outcome: { status: "ok", code: "background_started", retryable: false, attempts: 1, durationMs: 0,
                bytes: 0, truncated: false, exitCode: null, signal: null, timedOut: false, background: true,
                job_id: started.jobId, state: started.state, started_at: started.startedAt } } };
        } catch (error) {
          try { await instances!.releaseReservation!(retained.id, reservation!); }
          catch { throw Object.assign(new Error("Subagent ownership is unavailable; the turn remains fenced."), { code: "subagent_owner_unavailable" }); }
          // The child's own run failures (e.g. provider admission refused) are
          // framework-authored and keep their text; only controller/service
          // refusals are replaced by their allowlisted public message.
          if (isChildRunFailure(error)) throw error;
          const failure = publicBackgroundStartFailure(error);
          throw Object.assign(new Error(failure.message), { code: failure.code });
        }
      }
      let reservedBytes = RESULT_RESERVATION;
      budget.bytes += reservedBytes;
      try { return await runTurn(signal); }
      finally { budget.bytes -= reservedBytes; }

      async function runTurn(signal?: AbortSignal, reportProgress?: (event: RuntimeSubagentProgressEvent) => void, execution?: RuntimeSubagentExecution) {
        if (!detached && slots.inFlight() >= maxConcurrent && !budget.warnedQueued) {
          budget.warnedQueued = true;
          context.onEvent?.({
            type: "runtime_warning",
            warning_kind: "subagent_queued",
            message: `Subagent concurrency limit (${maxConcurrent}) reached; further Agent calls queue.`,
          });
        }

        const releaseSlot = await slots.acquire(signal);
        // The parent can abort while this call was queued; without rechecking, an
        // already-cancelled turn would still spawn a child.
        if (signal?.aborted) {
          releaseSlot();
          throw new Error("tool execution aborted");
        }
        const note = (observation: { noDelivery?: true; lost?: true; usage?: ReturnType<typeof childReceipt> }) =>
          registryIo(execution, () => instances!.noteChoice!(instance!.id, instance!.activeTurn!.token, observation));
        let begun = false;
        let timeoutMs;
        try {
          if (detached) {
            instance = await registryIo(execution, () => instances!.begin(instance!.id, reservation, continuation?.acknowledgement, context.recoveryAccess, persistedRoute));
            begun = true;
          }
          else if (continuation) {
            instance = continuation.acknowledgement
              ? await instances!.begin(continuation.record.id, undefined, continuation.acknowledgement, context.recoveryAccess, persistedRoute)
              : await instances!.begin(continuation.record.id, undefined, undefined, context.recoveryAccess, persistedRoute);
            begun = true;
          } else if (params.persist) {
            const created = await createInstance();
            instance = created;
            begun = true;
          }
          // Registry admission may wait for locks, owner proof or expiry I/O. Take
          // the remaining job budget only AFTER it returns, directly before the
          // timer; an estimate taken before begin can outlive the job deadline.
          const jobRemainingMs = execution?.deadlineAt === undefined ? undefined
            : Number.isFinite(execution.deadlineAt) ? Math.floor(execution.deadlineAt - Date.now()) : 0;
          // Short jobs reserve 10%; long jobs reserve up to 15s. Never move the hard deadline.
          const settlementMarginMs = jobRemainingMs === undefined ? 0 : Math.min(JOB_SETTLEMENT_MARGIN_MS, Math.max(1, Math.floor(jobRemainingMs / 10)));
          const remainingChildBudget = jobRemainingMs === undefined ? configuredTimeoutMs : jobRemainingMs - settlementMarginMs;
          if (execution && remainingChildBudget < 1) {
            // No provider was admitted. Release the begun intent without a charged
            // turn or invented failure certificate; linked turns publish through
            // their owner, never through an untracked registry finish.
            if (begun && instance) {
              if (choice) await note({ noDelivery: true });
              if (execution.managed) await execution.managed.report({ status: "busy" });
              else instance = await finishInstance(instance.id, { status: "busy" });
            }
            throw new Error("Subagent provider admission refused: insufficient job runtime remains for child settlement.");
          }
          timeoutMs = Math.min(configuredTimeoutMs, remainingChildBudget);
        } catch (error) { releaseSlot(); throw error; }
        // The timer starts only AFTER a slot and registry intent are held.
        const maxTurns = positiveInt(capabilities.wrapUp ? profile.grant.native?.maxTurns : undefined, positiveInt(subagents!.maxTurns, DEFAULT_MAX_TURNS));

        const controller = new AbortController();
        let timedOut = false;
        let childTimeoutFired = false;
        let graceTimer;
        const requestDeadline = () => { graceTimer ??= setTimeout(() => fireDeadline?.(), DEADLINE_GRACE_MS); };
        const onParentAbort = () => { timedOut ||= detached && signal?.reason?.name === "TimeoutError"; controller.abort(signal?.reason); if (detached) { clearTimeout(timer); requestDeadline(); } };
        if (signal?.aborted) { timedOut ||= detached && signal.reason?.name === "TimeoutError"; controller.abort(signal.reason); if (detached) requestDeadline(); }
        else signal?.addEventListener("abort", onParentAbort, { once: true });
        const childDeadlineAt = Date.now() + timeoutMs;
        // What the child is told about its own clock. Command enforcement keeps
        // reading `deadlineAt` (the job deadline when detached) unchanged.
        const childBudget = {
          deadlineAt: childDeadlineAt,
          limitedBy: timeoutMs < configuredTimeoutMs ? "job_runtime" as const : "turn_timeout" as const,
          ...(detached && execution && Number.isFinite(execution.deadlineAt) ? { jobDeadlineAt: execution.deadlineAt } : {}),
          ...(instance && Number.isSafeInteger(instance.turns) ? { instanceTurn: { number: instance.turns + 1 } } : {}),
        };
        const timer = setTimeout(() => {
          childTimeoutFired = !signal?.aborted;
          timedOut = true;
          // Ask first — a cooperative runner settles and we keep its partial text.
          if (!controller.signal.aborted) controller.abort();
          // Then stop waiting regardless, after a short grace period.
          requestDeadline();
        }, timeoutMs);

        let fireDeadline: () => void;
        // A signal only ASKS a runner to stop. A runner that ignores both its
        // abort signal and its deadline would otherwise keep `execute()` pending
        // forever, holding its permit and wedging every queued sibling. Racing an
        // enforceable deadline lets the slot go; the abandoned work is left to
        // settle on its own and its late result is ignored.
        const deadline = new Promise<typeof DEADLINE>((resolve) => { fireDeadline = () => resolve(DEADLINE); });

        const collector = createActivityCollector({
          previews: subagents!.createOperatorPreviews?.(),
          harness: selected.harness,
          requested,
          launch,
          callId: toolCallId,
          profileName: profile.name,
          callIndex,
          ...(choice ? { roleTurn: { alias: choice.selected.alias ?? "parent", source: choice.selected.harness, fresh: !continuation || !!choice.handoff } } : {}),
          ...(choice?.selected.alias || params.description === undefined ? {} : { label: params.description }),
          ...(detached
            ? { emit: (event) => reportDetachedProgress(event, reportProgress, launch) }
            : context.onEvent === undefined ? {} : { emit: context.onEvent }),
          // Synchronous spend is summed across router attempts. Detached spend
          // belongs only to its instance and job, even if it completes immediately.
          recordUsage: (spent, observedCost) => {
            if (detached) return;
            const before = costNumber(budget.usage.costUsd);
            const known = (before ?? costNumber(budget.usage.knownCostUsd) ?? 0) + (spent.costUsd ?? spent.knownCostUsd ?? 0);
            budget.usage.costUsd = before === null || spent.costUsd === null ? null : before + spent.costUsd;
            budget.hasKnownCost = budget.hasKnownCost || observedCost === true && (spent.costUsd !== null || spent.knownCostUsd !== undefined);
            if (budget.usage.costUsd === null && budget.hasKnownCost) budget.usage.knownCostUsd = known;
            budget.usage.input += spent.input;
            budget.usage.output += spent.output;
            budget.usage.cacheRead += spent.cacheRead;
            budget.usage.cacheWrite += spent.cacheWrite;
          },
        });
        collector.started();
        const startedAt = Date.now();
        let result: (RuntimeSubagentRunResult & { wrapUp?: ReturnType<typeof attachWrapUpSignals> }) | undefined;
        let thrown: unknown;
        let abandoned = false;
        let recoveryUnavailable = false;
        // One max-turns wrap-up continuation per Agent call, never recursive:
        // set before the wrap-up run starts so even a re-entrant path cannot
        // issue a second one.
        let wrapUpAttempted = false;
        let choiceArmed = false;
        /**
         * Issue one child turn against the same instance (or lack of one) with
         * the same route, tools and activity sink. The wrap-up reuses this so
         * its spend, tool calls and detached-job accounting behave exactly
         * like the main turn's.
         */
        const invokeChildRun = (childPrompt: string, childMaxTurns: number, phase: "main" | "wrap_up" = "main") => subagents!.run!({
          deadlineAt: execution?.deadlineAt ?? childDeadlineAt, ...(detached ? { detached: true } : {}),
          turnBudget: { ...childBudget, phase },
          ...(execution?.managed ? { ownedForegroundProcesses: execution.managed.ownedForegroundProcesses,
            ...(phase === "main" && execution.managed.liveInput ? { liveInput: execution.managed.liveInput } : {}) } : {}),
          ...(instance ? { instance: {
            id: instance.id, sessionId: instance.sessionId, sessionsRoot: instance.sessionsRoot, incarnation: instance.incarnation!,
            turns: instance.turns, turnToken: instance.activeTurn!.token, fresh: phase === "main" && instance.choiceFresh === true,
            ...(continuation?.record.choiceRoute ? { previousRoute: continuation.record.choiceRoute } : {}),
          }, armChoice: async (cliSessionId?: string) => {
            await registryIo(execution, () => instances!.armChoice!(instance!.id, instance!.activeTurn!.token, instance!.sessionId, phase, cliSessionId));
            choiceArmed = true;
          }, markAwaiting: async (question) => {
            await registryIo(execution, () => instances!.markAwaiting(instance!.id, question, instance!.activeTurn!.token));
          } } : {}),
          matchesChoicePrompt: (text: string) => text === childPrompt,
          ...(choice ? { choicePin: choice.pin } : {}), ...(context.recoveryAccess ? { choiceAccess: context.recoveryAccess } : {}),
          ...(!continuation && selectedFolder ? { requestedFolder: selectedFolder } : {}),
          prompt: childPrompt, route: selected, definition: profile,
          ...(choice ? { cwd: choice.pin.folder } : context.cwd === undefined ? {} : { cwd: context.cwd }),
          ...(context.parentRunId === undefined ? {} : { parentRunId: context.parentRunId }),
          ...(boundary.sandboxPolicy === undefined ? {} : { sandboxPolicy: boundary.sandboxPolicy }),
          ...(boundary.sandboxEngine === undefined ? {} : { sandboxEngine: boundary.sandboxEngine }),
          // The parent's disclosed skills. Offered, not imposed — the host's
          // `run` decides whether this child may have them, since only it knows
          // the child's resolved route and deny lists.
          ...(context.webSearchConfig ? { webSearchConfig: context.webSearchConfig } : {}),
          ...(context.webFetchConfig ? { webFetchConfig: context.webFetchConfig } : {}),
          ...(context.webRequestCoordinator ? { webRequestCoordinator: context.webRequestCoordinator } : {}),
          ...(context.webBrowserCommandResolver ? { webBrowserCommandResolver: context.webBrowserCommandResolver } : {}),
          ...(context.skills === undefined ? {} : { skills: context.skills }),
          ...(context.skillsRoot === undefined ? {} : { skillsRoot: context.skillsRoot }),
          ...(context.toolEnvironment === undefined ? {} : { toolEnvironment: subagentToolEnvironment(context.toolEnvironment, callIndex) }),
          abortSignal: controller.signal,
          maxTurns: childMaxTurns,
          callId: toolCallId,
          callIndex,
          depth: positiveInt(subagents!.depth, 0) + 1,
          onEvent: collector.observer(childPrompt, profile.systemPrompt),
        });
        /**
         * The issue-#994 wrap-up: when the main turn exhausted its per-run
         * maxTurns budget, give it one bounded continuation asking for a
         * short checkpoint under the original authority instead of cutting it
         * off with nothing.
         * Runs inside the same wall-clock timeout (the guard timer keeps
         * running; the wrap-up never extends it), on the same instance turn,
         * and never recurses. Returns null when no wrap-up applies.
         * @param first The main turn's result.
         * @returns The wrap-up record, merged onto the result.
         */
        const maybeRunWrapUp = async (first: RuntimeSubagentRunResult) => {
          if (!capabilities.wrapUp || wrapUpAttempted || first.delivery === "not_delivered" || !isMaxTurnsExhaustion(first)) return null;
          // Wall-clock exhaustion and cancellation own this result, not the
          // turn budget: a wrap-up would either have no time left or defy an
          // explicit stop.
          if (timedOut || controller.signal.aborted || first?.cancelled === true) return null;
          wrapUpAttempted = true;
          const turnsUsed = first.numTurns ?? maxTurns;
          try {
            const prompt = buildWrapUpPrompt({
              // A source transfer is a single delivery, not a second handoff
              // when the native budget is exhausted. Never inject parent cwd.
              prompt: choice?.handoff ? "Report only the current session’s progress. Do not retry the handoff or any prior task." : promptSnapshot,
              turnsUsed,
              turnsAllowed: maxTurns,
              activity: collector.entries(),
              ...(choice ? { cwd: choice.pin.folder } : context.cwd === undefined ? {} : { cwd: context.cwd }),
              persistent: instance !== undefined,
            });
            collector.nextRun();
            const wrapResult = await invokeChildRun(prompt, WRAP_UP_MAX_TURNS, "wrap_up");
            collector.endPhase(wrapResult);
            return attachWrapUpSignals(toWrapUpRecord(wrapResult, { turnsUsed, turnsAllowed: maxTurns }), first, wrapResult);
          } catch (error) {
            return attachWrapUpSignals({
              budget: "maxTurns",
              turnsUsed,
              turnsAllowed: maxTurns,
              status: "unavailable",
              reason: `the wrap-up continuation could not start: ${error instanceof Error ? error.message : String(error)}`,
              answer: "",
              wrapUpTurnsUsed: null,
              wrapUpTurnsAllowed: WRAP_UP_MAX_TURNS,
            }, first, undefined);
          }
        };
        // A timeout certificate belongs to this provider promise, not to the id of the child.
        const evidence = (value: RuntimeSubagentRunResult | undefined) => {
          const continuity = value?.continuity;
          const lost = value?.failure?.kind === "session_continuity_lost";
          const certified = childTimeoutFired && (!signal?.aborted || signal.reason?.name === "TimeoutError")
            && !lost && continuity?.state === "retained" && continuity.turnToken === instance?.activeTurn?.token;
          return {
            ...(certified ? { certifiedTimeout: true as const } : {}),
            ...(continuity ? { continuity } : {}),
            ...(lost ? { failureKind: "session_continuity_lost" as const } : {}),
            usage: childReceipt(collector.usage()),
          };
        };
        const settlement = (value: RuntimeSubagentRunResult | undefined, state: ReturnType<typeof classifyOutcome>): RuntimeSubagentOutcome => ({
          ...evidence(value), status: timedOut ? "timeout" : signal?.aborted ? "cancelled" : state.status,
          ...(state.question ? { question: { question: state.question.question,
            ...(state.question.options ? { options: [...state.question.options] } : {}) } } : {}),
        });
        try {
          await execution?.managed?.started();
          const underlying = Promise.resolve().then(async () => {
            const first = await invokeChildRun(promptSnapshot, maxTurns);
            collector.endPhase(first);
            if (choice && instance) {
              if (first.delivery === "not_delivered") {
                await note({ noDelivery: true,
                  ...(first.failure?.kind === "session_continuity_lost" ? { lost: true as const } : {}) });
              } else if (choiceArmed) {
                await note({ usage: childReceipt(collector.usage()) });
              }
            }
            // The steering mailbox belongs to the main run only. The max-turns
            // wrap-up is a checkpoint-only continuation, so a late steer must
            // read as not applied instead of being injected into it.
            execution?.managed?.liveInput?.close();
            const wrapUp = await maybeRunWrapUp(first);
            if (choice && instance && wrapUp) await note({ usage: childReceipt(collector.usage()) });
            if (!wrapUp) return first;
            // The host sets session-continuity signals per run
            // (configured-agent.ts): without propagating the wrap-up's, a
            // wrap-up that answered outside the instance session would leave
            // the instance recorded retained on the first run's fields and the
            // next AgentManage would resume a lost session. An ordinary failed
            // or unavailable wrap-up carries no such signal, so the merged
            // result still reads as a max-turns exhaustion.
            return {
              ...first,
              ...(wrapUp.continuity !== undefined ? { continuity: wrapUp.continuity } : {}),
              ...(wrapUp.continuityLost ? { failure: { kind: "session_continuity_lost", message: "The session was lost." } } : {}),
              wrapUp,
            };
          });
          // Observe the actual provider promise before racing reporting/deadline.
          const managed = execution?.managed;
          const running = managed ? Promise.resolve(underlying).then(async (value) => {
            const actual = classifyOutcome({ result: value, thrown: undefined, timedOut });
            await managed.settled(settlement(value, actual));
            return value;
          }, async (error: unknown) => {
            await managed.settled({ status: "failed", usage: childReceipt(collector.usage()) });
            throw error;
          }) : underlying;
          // Never let an abandoned runner surface as an unhandled rejection.
          void Promise.resolve(running).catch(() => undefined);
          const settled = await Promise.race([running, deadline]);
          if (settled === DEADLINE && instance && !execution?.managed) {
            const pendingId = instance.id;
            // Keep the instance busy until the actual runner settles, even after the tool deadline.
            // Its lifetime receives everything the child actually settled; the
            // parent keeps the snapshot it recorded at the deadline.
            void Promise.resolve(running).then(
              (late) => finishInstance(pendingId, { ...evidence(late), status: timedOut ? "timeout" : "cancelled", answerHead: late?.text ?? "" }),
              () => finishInstance(pendingId, { status: timedOut ? "timeout" : "cancelled", usage: childReceipt(collector.usage()) }),
            ).catch(() => undefined);
          }
          if (settled === DEADLINE) {
            timedOut ||= !detached || !signal?.aborted;
            abandoned = true;
          } else {
            result = settled;
          }
        } catch (error) {
          thrown = error;
        } finally {
          clearTimeout(timer);
          if (graceTimer) clearTimeout(graceTimer);
          signal?.removeEventListener("abort", onParentAbort);
          releaseSlot();
        }

        if (instance && abandoned && !execution?.managed && instances!.fence) {
          try { await instances!.fence(instance.id, { status: timedOut ? "timeout" : "cancelled" }, instance.activeTurn?.token ?? reservation!); }
          catch { recoveryUnavailable = true; } // The pre-existing active intent/lock stays held.
        }
        if (instance && abandoned && execution?.managed) {
          await execution.managed.report({ status: timedOut ? "timeout" : "cancelled" });
        }
        if (instance && !abandoned) {
          const state = classifyOutcome({ result, thrown, timedOut });
          // The instance's per-turn contribution is the same combined main +
          // wrap-up receipt the parent budget, bookend and job settlement use.
          const closeAfterSuccess = continuation?.close && state.status === "ok" && !signal?.aborted;
          const instanceOutcome = { ...settlement(result, state), answerHead: state.answer,
            ...(execution?.managed && closeAfterSuccess ? { closeAfterSuccess: true } : {}) };
          if (execution?.managed) {
            await execution.managed.report(instanceOutcome);
            instance = await registryIo(execution, () => instances!.get(instance!.id));
          } else instance = await finishInstance(instance.id, instanceOutcome);
          if (!execution?.managed && closeAfterSuccess) {
            instance = context.recoveryAccess === undefined ? await instances!.close(instance!.id) : await instances!.close(instance!.id, context.recoveryAccess);
          }
        }
        // The parent turn being cancelled is not a subagent outcome — surface it
        // as an aborted tool call the way every other built-in does. Close any
        // still-open child activity first so the operator surfaces do not keep a
        // spinner running for a tool that will never report.
        if (signal?.aborted && !timedOut && !detached) {
          collector.drain("parent turn cancelled");
          collector.finished({ status: "cancelled", durationMs: Date.now() - startedAt });
          throw new Error("tool execution aborted");
        }
        collector.drain("subagent ended before this tool reported");

        const durationMs = Date.now() - startedAt;
        const outcome = detached && signal?.aborted && !timedOut
          ? { status: "cancelled", answer: "", reason: "subagent cancelled" }
          : classifyOutcome({ result, thrown, timedOut, abandoned });
        collector.finished({ status: outcome.status, durationMs, ...(result ? { result } : {}) });
        const wrapUp = result !== null && typeof result === "object" && result.wrapUp !== null && typeof result.wrapUp === "object"
          ? result.wrapUp
          : null;
        // The wrap-up's salvaged text is what the parent can act on; the
        // `failed` status and the `usage_limit` reason still say the budget —
        // not the work — is what ended the run.
        const outcomeWithWrapUp = wrapUp !== null && typeof wrapUp.answer === "string" && wrapUp.answer.length > 0
          ? { ...outcome, answer: wrapUp.answer }
          : outcome;
        const wrapUpNote = wrapUp === null
          ? undefined
          : `max-turns budget exhausted (${wrapUp.turnsUsed ?? "?"} of ${wrapUp.turnsAllowed ?? "?"} turns); wrap-up ${wrapUp.status}: ${wrapUp.reason}`;
        // Each result is individually capped, but the parent's context sees the
        // SUM. The description encourages parallel calls, so twenty valid results
        // would otherwise land ~480KB in one batch. Later calls get whatever
        // budget remains.
        const remaining = detached ? RESULT_MAX_BYTES : TURN_RESULT_MAX_BYTES - budget.bytes + RESULT_RESERVATION;
        const stamp = !detached && instance?.switchStamp && outcome.status === "ok" ? `switchStamp: ${instance.switchStamp}\n` : "";
        const prefix = Buffer.byteLength(stamp) <= remaining ? stamp : "";
        const { text, savedPath, truncated, reference } = formatSubagentResult({
          alwaysPersist: detached,
          profileName: profile.name,
          ...(instance ? { instance: { id: instance.id, turns: instance.turns, status: instance.status } } : {}),
          label: params.description,
          ...(routeLabel ? { routeLabel } : {}),
          outcome: outcomeWithWrapUp,
          ...(wrapUpNote === undefined ? {} : { wrapUpNote }),
          durationMs,
          activity: collector.entries(),
          maxBytes: Math.min(RESULT_MAX_BYTES, remaining) - Buffer.byteLength(prefix),
          ...(context.cwd === undefined ? {} : { cwd: context.cwd }),
          ...(droppedTools.length === 0 ? collector.pricedAs() === undefined ? {} : {
            notice: `cost estimated from ${ANTIGRAVITY_LABEL} token counts at ${collector.pricedAs()} rates (not a bill)`,
          } : {
            notice: `${droppedTools.join(", ")} ${droppedTools.length === 1 ? "is" : "are"} not available to a subagent you build; it ran with ${profile.grant.native!.allowedTools.join(", ")}.`,
          }),
          persist: (full) => {
            const path = persistSubagentResult(context.persistArtifact, toolCallId, full, continuation ? "AgentManage" : "Agent");
            return detached && path !== null ? resolve(path) : path;
          },
        });
        if (!detached) {
          budget.bytes += Buffer.byteLength(prefix + text, "utf8") - reservedBytes;
          reservedBytes = 0;
        }
        // `details.subagent.status` is the load-bearing signal: pi hardcodes
        // isError:false for every resolved execute(), so the pi-native
        // `tool_result` hook reads this to restore the error flag. A top-level
        // `error` field here would be silently ignored.
        //
        // `tool_payload_saved_paths` is the key the tool-lifecycle reader collects
        // artifact references from (the bloat guard sets the same one), so a
        // spilled subagent result is recorded in tool history like any other.
        return {
          ...(detached ? { answer: outcomeWithWrapUp.answer, resultReference: reference } : {}),
          content: [{ type: "text", text: prefix + text }] as const,
          details: {
            tool: continuation ? "AgentManage" : "Agent",
            subagent: { ...(choice ? { selected: choice.selected, fresh: !continuation || !!choice.handoff,
                ...(!detached && instance?.switchStamp ? { switchStamp: instance.switchStamp } : {}) } : {}),
              ...(capabilities.remoteBinding ? { runner: selected.harness } : {}),
              ...(collector.pricedAs() === undefined ? {} : { pricedAs: collector.pricedAs() }),
              ...(recoveryUnavailable ? { recoveryUnavailable: true } : {}),
              ...(detached ? { childStillBusy: abandoned, usage: childReceipt(collector.usage()) } : {}),
              ...(instance ? { instance: { id: instance.id, turns: instance.turns, status: instance.status } } : {}),
              name: profile.name, callIndex, status: outcome.status, ...(outcome.question ? { question: outcome.question } : {}), toolCalls: collector.entries().length,
              ...(wrapUp === null ? {} : { wrapUp: {
                budget: "maxTurns",
                turnsUsed: wrapUp.turnsUsed ?? null,
                turnsAllowed: wrapUp.turnsAllowed ?? null,
                status: wrapUp.status,
                reason: wrapUp.reason,
                wrapUpTurnsUsed: wrapUp.wrapUpTurnsUsed ?? null,
                wrapUpTurnsAllowed: WRAP_UP_MAX_TURNS,
              } }),
              ...(routeLabel ? { requested, ...(collector.attribution()?.executed === undefined ? {} : { executed: collector.attribution()!.executed }) } : {}),
            },
            ...(truncated ? { tool_payload_truncated: true } : {}),
            ...(savedPath === null ? {} : { tool_payload_saved_paths: [savedPath] }),
          },
        };
      }
    },
  };
  type Completion = Awaited<ReturnType<typeof tool.execute>>;
  type Started = Extract<Completion, { details: { jobId: string } }>;
  function execute(id: string, params: AgentParameters & { background: true }, signal?: AbortSignal): Promise<Started>;
  function execute(id: string, params: AgentParameters & { background?: false }, signal?: AbortSignal): Promise<Exclude<Completion, Started>>;
  function execute(id: string, params: AgentParameters, signal?: AbortSignal): Promise<Completion>;
  function execute(id: string, params: AgentParameters, signal?: AbortSignal) { return tool.execute(id, params, signal); }
  return { ...tool, execute };
}

const CHILD_RUN_FAILURE = Symbol("mono-agent.childRunFailure");

/** Tag an error raised by this tool's own child run so start-failure sanitizing leaves it intact. */
function markChildRunFailure(error: unknown) {
  try {
    if (typeof error === "object" && error !== null && Object.isExtensible(error)) {
      Object.defineProperty(error, CHILD_RUN_FAILURE, { value: true });
    }
  } catch { /* Untagged errors are sanitized, which is the safe default. */ }
  return error;
}

function isChildRunFailure(error: unknown) {
  try { return typeof error === "object" && error !== null && Object.getOwnPropertyDescriptor(error, CHILD_RUN_FAILURE)?.value === true; }
  catch { return false; }
}

export type RuntimeSubagentDefinition = import("../../contracts/runtime.js").RuntimeSubagentDefinition;

export type RuntimeSubagentsOptions = import("../../contracts/runtime.js").RuntimeSubagentsOptions;

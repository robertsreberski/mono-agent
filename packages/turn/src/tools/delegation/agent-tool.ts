import { attachAntigravityToolPreview, antigravityToolPreview } from "./operator-preview.js";
import { concreteRole, externalChoices, roleNote } from "./choice-route.js";
import { SUBAGENT_AGENT_DEFAULT, subagentChoiceLabel, resolveSubagentChoice, type SubagentChoiceAdmission } from "@mono-agent/contracts";
import { SUBAGENT_HARD_DENY, antigravityChoiceAllows, antigravityChoiceEfforts, antigravityChoiceModel, antigravityDisplayModel, antigravityEffortOf, antigravityModelVariant, antigravityVariantId } from "@mono-agent/contracts";
import type { RuntimeAntigravityChoice, RuntimeAntigravityProfile, RuntimeSubagentInstance, RuntimeSubagentRoute } from "../../contracts/runtime.js";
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

import { createHash, randomUUID } from "node:crypto";

import { homedir } from "node:os";
import { resolve } from "node:path";

import { createCountingSemaphore } from "../shared/semaphore.js";
import { publicBackgroundStartFailure } from "../commands/process-jobs.js";

const GENERAL_PURPOSE_SUBAGENT = "general-purpose";
/** Label for the operator-selected Antigravity CLI execution route. */
const ANTIGRAVITY_LABEL = "Antigravity CLI";
const ANTIGRAVITY_MODE_TEXT: Readonly<Record<string, string>> = { "read-only": "read only", "accept-edits": "accepts edits", auto: "auto", "skip-permissions": "skips permission checks" };
/** Recognized Antigravity effort levels. Mirrors ANTIGRAVITY_EFFORT_LEVELS in @mono-agent/config. */
const ANTIGRAVITY_EFFORTS: readonly string[] = ["none", "low", "medium", "high", "xhigh", "max"];
function antigravityNote(antigravity: RuntimeAntigravityProfile): string {
  const choices = antigravity.choices?.map((choice) => {
    const isDefault = antigravityChoiceAllows(choice, antigravity.model);
    // A model listed at several efforts names them once; the effort is a separate call field.
    return `${choice.name}${choice.efforts !== undefined ? ` (efforts ${antigravityChoiceEfforts(choice)!.join("/")}${isDefault ? `; default, at ${antigravityEffortOf(antigravity.choices, antigravity.model!)}` : ""})` : isDefault ? " (default)" : ""}`;
  }).join(", ");
  return ` (runs in Antigravity CLI, ${ANTIGRAVITY_MODE_TEXT[antigravity.mode] ?? antigravity.mode}, with its own tools and permission rules; no AskParent or steering; optional workdir; `
    + (choices ? `model: one of ${choices}; effort within that model` : antigravity.model ? `model ${antigravity.model} only` : "Antigravity's default model") + ")";
}

/** A definition running this turn's Antigravity route: the selected model ID and its effort. */
function withAntigravityRoute<T extends { effort?: string; antigravity?: RuntimeAntigravityProfile }>(definition: T, route: { model?: string; effort?: string }): T {
  const { effort: _effort, ...rest } = definition;
  const { model: _model, ...antigravity } = definition.antigravity!;
  return { ...rest, ...(route.effort === undefined ? {} : { effort: route.effort }),
    antigravity: { ...antigravity, ...(route.model === undefined ? {} : { model: route.model }) } } as T;
}

/**
 * A follow-up's approved models: those the instance started with that the
 * current configuration still approves under the same name for the same ID.
 * A removed profile, a pin, or a changed mapping leaves nothing to choose.
 */
function currentAntigravityChoices(started: RuntimeAntigravityProfile, current: RuntimeAntigravityProfile | undefined): RuntimeAntigravityProfile {
  const still = (started.choices ?? []).flatMap((choice) => {
    const now = current?.choices?.find((entry) => entry.name === choice.name && entry.model === choice.model && (entry.efforts === undefined) === (choice.efforts === undefined));
    if (now === undefined) return [];
    if (choice.efforts === undefined) return [choice];
    // Only efforts that map to the same exact ID both then and now.
    const efforts = Object.fromEntries(Object.entries(choice.efforts).filter(([effort, exact]) => now.efforts![effort] === exact));
    return Object.keys(efforts).length === 0 ? [] : [{ ...choice, efforts }];
  });
  return { ...started, choices: still };
}

/**
 * The Antigravity model and effort for one turn. `base` is the profile default
 * on a new subagent, or the instance's last route on a follow-up. A call may
 * change either within the approved choices (`antigravity.choices`, on a
 * follow-up already narrowed to what is still approved). The current model is
 * identified by the choice it was approved under (`origin`, the instance's own
 * choices on a follow-up), so narrowing never hides which model is running.
 * Staying on a model keeps its effort, which must still be approved; another
 * model starts at the profile's default effort when it supports it, else its
 * lowest, never the previous model's effort. A model whose ID names its effort
 * runs at exactly that effort. Nothing unapproved, conflicting or ambiguous is
 * ever chosen in its place: a revoked effort fails rather than falls back.
 */
export function resolveAntigravityRoute(name: string, antigravity: RuntimeAntigravityProfile, base: { model?: string | undefined; effort?: string | undefined },
  call: { model?: string | undefined; effort?: string | undefined }, profileEffort?: string, origin?: RuntimeAntigravityProfile["choices"]): { model?: string; effort?: string } {
  const choices = antigravity.choices;
  let model = base.model;
  let effort = base.effort;
  if (call.effort !== undefined && !ANTIGRAVITY_EFFORTS.includes(call.effort)) {
    throw new Error(`Error: ${ANTIGRAVITY_LABEL} effort must be one of ${ANTIGRAVITY_EFFORTS.join(", ")}.`);
  }
  // The approved name the current model runs under, from the choices it was approved by.
  const ownName = model === undefined ? undefined : (origin ?? choices)?.find((entry) => antigravityChoiceAllows(entry, model))?.name;
  const unsupported = (choice: NonNullable<typeof choices>[number], wanted: string) => new Error(choice.efforts === undefined
    ? `Error: ${choice.model} runs at effort "${antigravityChoiceEfforts(choice)![0]}"; effort "${wanted}" conflicts with it. Pick the matching model or omit effort.`
    : `Error: ${ANTIGRAVITY_LABEL} model "${choice.name}" supports effort ${antigravityChoiceEfforts(choice)!.join(", ")}, not "${wanted}"; nothing ran.`);
  if (call.model !== undefined) {
    const choice = choices?.find((entry) => entry.name === call.model);
    if (choice === undefined) {
      throw new Error(choices === undefined
        ? `Error: "${name}" runs in ${ANTIGRAVITY_LABEL} on ${antigravity.model ?? "Antigravity's default model"} only; it offers no model choices.`
        : `Error: "${call.model}" is not an approved ${ANTIGRAVITY_LABEL} model for "${name}". Choices: ${choices.map((entry) => entry.name).join(", ")}.`);
    }
    const supported = antigravityChoiceEfforts(choice);
    if (call.effort !== undefined && supported !== undefined && !supported.includes(call.effort)) throw unsupported(choice, call.effort);
    const same = ownName === choice.name;
    if (choice.efforts === undefined) {
      model = choice.model;
      effort = call.effort ?? (same ? effort : profileEffort);
    } else {
      // The same model keeps its effort, which must still be approved; another starts at the profile's default when supported, else its lowest.
      const wanted = call.effort ?? (same ? effort : profileEffort !== undefined && supported!.includes(profileEffort) ? profileEffort : undefined);
      const target = antigravityChoiceModel(choice, wanted);
      if (target === undefined) throw unsupported(choice, wanted!);
      model = target;
      effort = wanted;
    }
  } else if (call.effort !== undefined) {
    const own = ownName === undefined ? undefined : choices?.find((entry) => entry.name === ownName);
    if (own?.efforts !== undefined) {
      // Changing only the effort of a model listed at several efforts runs that effort's still-approved exact ID.
      const target = antigravityChoiceModel(own, call.effort);
      if (target === undefined) throw unsupported(own, call.effort);
      model = target;
    } else if (ownName !== undefined && own === undefined && (origin ?? choices)?.find((entry) => entry.name === ownName)?.efforts !== undefined) {
      throw new Error(`Error: ${ANTIGRAVITY_LABEL} model "${ownName}" is no longer approved for "${name}" under the same name; nothing ran. Pick an approved model or close this instance.`);
    } else {
      const variant = model === undefined ? undefined : antigravityModelVariant(model);
      if (variant !== undefined && call.effort !== variant.effort) {
        // An exact verified effort ID: its sibling must itself be approved.
        const sibling = antigravityVariantId(variant.family, call.effort);
        const approved = sibling === undefined ? undefined : choices?.find((entry) => antigravityChoiceAllows(entry, sibling));
        if (approved === undefined) {
          throw new Error(`Error: effort "${call.effort}" needs ${sibling ?? `a ${variant.family} model at that effort`}, which is not an approved ${ANTIGRAVITY_LABEL} model for "${name}".`);
        }
        model = sibling;
      }
    }
    effort = call.effort;
  }
  // An exact ID that runs at a known effort runs at exactly that effort.
  const settled = model === undefined ? undefined : antigravityEffortOf(choices, model) ?? antigravityEffortOf(origin, model);
  if (settled !== undefined) effort = settled;
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

/**
 * Read-only by default. A profile that needs a shell or writes must say so in
 * config: widening a subagent's reach is an operator decision, not one the
 * model makes at call time.
 */
export const DEFAULT_SUBAGENT_TOOLS = Object.freeze(["Read", "Glob", "Grep", "WebFetch", "WebSearch"]);

export { SUBAGENT_HARD_DENY } from "@mono-agent/contracts";

const DEFAULT_MAX_CONCURRENT = 5;
const DEFAULT_MAX_PER_TURN = 20;
const DEFAULT_MAX_TURNS = 100;
const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1_000;
/**
 * Fixed turn budget for the single post-max-turns wrap-up continuation (issue
 * #994). Deliberately not configurable in this change: the behaviour ships
 * first, a `subagents.wrapUp` knob can follow once it has proven itself. Three
 * turns cover a state check, an explicitly authorized handoff step and the
 * checkpoint reply without giving the child room to resume real work.
 */
const WRAP_UP_MAX_TURNS = 3;
/** Shape an authored subagent's name must take, mirroring a configured one. */
const INLINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/u;
/** Effort levels a caller may pin on an authored subagent. Mirrors EFFORT_LEVELS in @mono-agent/config. */
export const EFFORT_LEVELS = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
/** Grace after the abort signal before the deadline stops waiting on a runner. */
const DEADLINE_GRACE_MS = 5_000;
/** Sentinel distinguishing "deadline won the race" from a real child result. */
const DEADLINE = Symbol("subagent-deadline");
// Reserve time inside the owning job for cooperative abort, command cleanup and registry publication.
const JOB_SETTLEMENT_MARGIN_MS = 15_000;

// Kept an order of magnitude under the bloat guard's 256 KiB default: when that
// guard fires it replaces the whole payload with an artifact pointer, which
// would discard the subagent's answer entirely.
const ANSWER_MAX_CHARS = 12_000;
const LOG_MAX_LINES = 60;
const LOG_HEAD_LINES = 25;
const LOG_TAIL_LINES = 30;
const LOG_LINE_MAX_CHARS = 160;
const RESULT_MAX_BYTES = 24_000;
/** Aggregate ceiling for every Agent result in one logical turn. */
const TURN_RESULT_MAX_BYTES = 120_000;
/** Bound on retained per-run budget entries for a long-lived host. */
const MAX_TRACKED_RUNS = 32;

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
    : `\n\nAvailable subagents:\n${definitions.map((d) => `- ${d.name}: ${d.description}${d.choicePolicy ? roleNote(d.choicePolicy) : d.antigravity ? antigravityNote(d.antigravity) : ""}`).join("\n")}\n- ${GENERAL_PURPOSE_SUBAGENT}: read-only researcher inheriting the main model. Used when \`name\` is omitted.`;
  // With authoring on, `name` is a free string rather than an enum, so it is
  // the model's only signal for which of the two shapes it is writing. Left
  // implicit, a caller that wants a configured profile AND a descriptive label
  // splits those across two fields — label into `name`, profile into an
  // invented one — and the closed schema rejects the whole call before any of
  // the handler's precise errors can run.
  const routeOptions = (subagents!.models?.length ?? 0) > 0 ? "`model` or `effort`" : "`effort`";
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
      .replace("- It cannot ask you or the user anything. One shot.", "- A persistent child can ask you through AskParent and return awaiting_reply. Reply with AgentManage({id, message}). It cannot contact the user.")
    : DESCRIPTION_BASE;
  return `${base}${parallel}${named}${shapes}${inline}`;
}

function slotsForOptions(subagents: any, maximum: number, parentRunId: string | undefined) {
  const budget = ((budgetForRun(subagents, parentRunId)) as any);
  if (!budget.slots) budget.slots = createCountingSemaphore(maximum);
  return budget.slots;
}

function numberOrZero(value: any) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function emptyUsage(): RuntimeSubagentInstance["usage"] {
  return { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function reportedTokens(usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) {
  const { input, output, cacheRead, cacheWrite } = usage;
  const values = [input, output, cacheRead, cacheWrite];
  return values.every((value) => Number.isSafeInteger(value) && value >= 0)
    && values.some((value) => value > 0) ? { input, output, cacheRead, cacheWrite } : undefined;
}

/**
 * Per-logical-run call, byte and subagent-usage budget, shared across router
 * attempts. `usage` rides the same entry so delegated spend inherits the
 * existing per-run keying and eviction instead of needing a second store.
 * @param subagents The run-scoped options object, stable across attempts.
 */
function budgetForRun(subagents: any, parentRunId: string | undefined) {
  const store = subagents!.__budgets instanceof Map ? subagents!.__budgets : new Map();
  if (!(subagents!.__budgets instanceof Map)) {
    Object.defineProperty(subagents, "__budgets", { value: store, enumerable: false, configurable: true });
  }
  const key = parentRunId ?? "unkeyed";
  const existing = store.get(key);
  if (existing !== undefined) return existing;
  // Oldest-first eviction: Map preserves insertion order.
  while (store.size >= MAX_TRACKED_RUNS) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
  const fresh = { total: 0, bytes: 0, warnedQueued: false, hasKnownCost: false, usage: emptyUsage() };
  store.set(key, fresh);
  return fresh;
}

/**
 * How many subagents this logical run actually spawned.
 *
 * A read-only accessor so a provider can report `subagent_invoked` truthfully
 * without reaching into `__budgets`, which is a deliberately private,
 * non-enumerable implementation detail. Returns 0 when nothing was ever
 * registered — a run with no `Agent` tool never creates a budget entry, and that
 * is indistinguishable from one that had the tool and never used it, which is
 * exactly what "no subagent was invoked" means for this signal.
 * @param subagents The run-scoped options object, or undefined.
 */
export function subagentInvocationCount(subagents: any, parentRunId: string | undefined): number {
  const store = subagents?.__budgets;
  if (!(store instanceof Map)) return 0;
  const entry = store.get(parentRunId ?? "unkeyed");
  return Number.isInteger(entry?.total) ? entry.total : 0;
}

/**
 * What this logical run's synchronous subagents spent, summed across delegations.
 *
 * Providers fold synchronous child usage into parent totals. Detached jobs own
 * independent durable accounting and never mutate this budget after handoff.
 * Like `subagentInvocationCount`, this accessor keeps `__budgets` private and
 * returns zeroes when the run has no synchronous child spend.
 * @param subagents The run-scoped options object, or undefined.
 */
export function subagentUsageForRun(subagents: any, parentRunId?: string): RuntimeSubagentInstance["usage"] {
  const store = subagents?.__budgets;
  const budget = store instanceof Map ? store.get(parentRunId ?? "unkeyed") : undefined;
  const usage = budget?.usage;
  return {
    costUsd: usage === undefined ? 0 : costNumber(usage.costUsd),
    ...(usage?.knownCostUsd !== undefined ? { knownCostUsd: usage.knownCostUsd }
      : budget?.hasKnownCost && usage?.costUsd === 0 ? { knownCostUsd: 0 } : {}),
    input: numberOrZero(usage?.input),
    output: numberOrZero(usage?.output),
    cacheRead: numberOrZero(usage?.cacheRead),
    cacheWrite: numberOrZero(usage?.cacheWrite),
  };
}

function positiveInt(value: any, fallback: number) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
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

export function createAgentTool(subagents: RuntimeSubagentsOptions | null | undefined, context: { recoveryAccess?: unknown; instancesEnabled?: boolean; persistentExposure?: boolean; model?: any; effort?: string; cwd?: string; parentRunId?: string; sandboxPolicy?: any; sandboxEngine?: any; skills?: { name: string; description?: string }[]; skillsRoot?: string; toolEnvironment?: any; webSearchConfig?: any; webRequestCoordinator?: any; webFetchConfig?: any; webBrowserCommandResolver?: any; onEvent?: (event: any) => void; persistArtifact?: (artifact: { filename: string; buffer: Buffer; toolName: string; toolUseId: string | null }) => string | null } = {}, continuation?: { choiceRequest?: Pick<SubagentChoiceAdmission, "requestedModel" | "requestedEffort" | "handoff">; record: import("../../contracts/runtime.js").RuntimeSubagentInstance; close?: boolean; acknowledgement?: import("../../contracts/runtime.js").RuntimeSubagentRecoveryRequest; route?: import("../../contracts/runtime.js").RuntimeSubagentRoute }): any | null {
  if (!subagents || typeof subagents!.run !== "function") return null;
  // Structural recursion lock #1: a subagent's own tool set never contains
  // `Agent`, regardless of what any host-supplied `run` forwards.
  if (positiveInt(subagents!.depth, 0) > 0 || Number(subagents!.depth || 0) > 0) return null;

  const instances = context.instancesEnabled === false ? undefined : subagents!.instances;
  const persistentExposure = context.instancesEnabled !== false && (context.persistentExposure ?? Boolean(instances));
  const background = instances?.reserve && instances?.releaseReservation ? subagents!.backgroundSubagentController : undefined;
  const definitions = Array.isArray(subagents!.definitions) ? subagents!.definitions.filter(Boolean).slice().sort((a: any, b: any) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : [];
  const maxConcurrent = positiveInt(subagents!.maxConcurrent, DEFAULT_MAX_CONCURRENT);
  const maxPerTurn = positiveInt(subagents!.maxPerTurn, DEFAULT_MAX_PER_TURN);
  const names = definitions.map((definition: any) => definition.name);
  const models = [...(subagents!.models ?? [])].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  // Antigravity CLI choices share the `model` input; each profile accepts only its own.
  const cliChoices = [...new Map(definitions.flatMap(externalChoices)
    .map((choice) => [choice.name, choice] as const)).values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const modelNames = [...models.map((choice) => choice.name), ...cliChoices.map((choice) => choice.name)];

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
        description: `Choose an approved model alias instead of the default. A role with explicit choices accepts only its own aliases.${models.length === 0 ? "" : ` Choices: ${models.map((choice) => `${choice.name} → ${choice.key}`).join(", ")}.`}`
          + (cliChoices.length === 0 ? "" : ` ${ANTIGRAVITY_LABEL} profiles only, each from its own list: ${cliChoices.map((choice) => `${choice.name} → ${choice.model}${choice.label ? ` (${choice.label})` : ""}`).join(", ")}.`),
      } }),
      ...(persistentExposure ? {
        verification: { type: "object", additionalProperties: false, required: ["workdir"], properties: {
          workdir: { type: "string", maxLength: 2048 }, reportPath: { type: "string", maxLength: 512 },
        }, description: "Optional observation-only worktree and relative report presence target. Does not change command cwd, widen permissions, authorize work, or establish verification success." },
        persist: { type: "boolean", description: "Keep this subagent alive so you can continue it with AgentManage. Off by default; set it only when a follow-up turn is actually expected, and close the instance when that follow-up is done." },
        id: { type: "string", pattern: INLINE_NAME_RE.source, description: "Instance id; only with persist." },
      } : {}),
      ...(definitions.some((definition: any) => definition.antigravity || definition.choicePolicy?.shareWithAntigravity) ? { workdir: { type: "string", minLength: 1, maxLength: 1024,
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

  return {
    name: "Agent",
    label: "Agent",
    description: toolDescription(subagents, definitions, ceiling, persistentExposure) + (persistentExposure ? "\n\nA child is stateless by default: it answers once and holds nothing afterwards, which is right for most delegations. Set persist: true only when you will actually continue this child with AgentManage — corrections, follow-up questions, a multi-step assignment — because a persistent instance keeps its transcript and one of this conversation’s live instance slots until you close it; close it as soon as the follow-up is done." : "") + (persistentExposure ? " background: true detaches the child (it currently requires persist: true) and returns a durable started receipt; this exact conversation wakes when the child settles or asks you a question. Reserve it for sustained work that outlives a reply, not for a short question whose answer you need now. Do not poll or replay." : ""),
    parameters,
    // Agent is shareable in safe-parallel mode even when exclusive tools are
    // offered; the harness gate serializes those tools only when invoked.
    executionMode: undefined,
    async execute(toolCallId: string, params: { prompt: string; name?: string; description?: string; systemPrompt?: string; tools?: ReadonlyArray<string>; effort?: string; model?: string; persist?: boolean; id?: string; background?: boolean; workdir?: string; verification?: { workdir: string; reportPath?: string; }; }, signal?: AbortSignal) {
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
      if (params.id !== undefined && params.persist !== true) throw new Error("Error: id requires persist: true.");
      if (params.persist !== undefined && typeof params.persist !== "boolean") throw new Error("Error: persist must be a boolean.");
      const authored = ceiling !== null && typeof params?.systemPrompt === "string" && params.systemPrompt.trim().length > 0;
      if (!authored && params?.tools !== undefined) {
        throw new Error("Error: `tools` only applies when you supply `systemPrompt` to build a subagent. A configured profile brings its own.");
      }
      const override = params.model === undefined ? undefined : models.find((choice) => choice.name === params.model);
      const cliOverride = params.model === undefined ? undefined : cliChoices.find((choice) => choice.name === params.model);
      if (params.model !== undefined && override === undefined && cliOverride === undefined) {
        throw new Error(`Error: unknown model "${params.model}". Choices: ${modelNames.join(", ") || "none configured"}.`);
      }
      if (params.effort !== undefined && !EFFORT_LEVELS.includes(params.effort)) {
        throw new Error(`Error: unknown effort "${params.effort}". Choices: ${EFFORT_LEVELS.join(", ")}.`);
      }
      const { profile: selectedProfile, droppedTools } = continuation
        ? { profile: continuation.record.definition, droppedTools: [] }
        : authored
        ? buildInlineProfile(params, ceiling!, names)
        : { profile: resolveProfile(definitions, params?.name, ceiling), droppedTools: [] };
      if (selectedProfile === null) {
        const available = [...names, GENERAL_PURPOSE_SUBAGENT].join(", ");
        throw new Error(`Error: unknown subagent "${params?.name}". Available: ${available}.`);
      }
      // Resolve an explicit role against the original and request-current grant,
      // separately from the legacy disjoint routes. Mode never comes from a call.
      const role = selectedProfile as RuntimeSubagentDefinition;
      const policy = role.choicePolicy;
      const currentPolicy = definitions.find((definition) => definition.name === role.name)?.choicePolicy;
      const promptSnapshot = params.prompt;
      const choiceRequest = continuation ? continuation.choiceRequest : {
        ...(params.model === undefined ? {} : { requestedModel: params.model }),
        ...(params.effort === undefined ? {} : { requestedEffort: params.effort }),
      };
      let choice: SubagentChoiceAdmission | undefined;
      if (policy) {
        const previous = continuation?.record;
        if (!choiceRequest || !currentPolicy || !subagents!.pinChoice || previous && (!previous.choicePin || !previous.choiceRoute || !previous.incarnation)
          || (previous || params.persist) && (!instances?.armChoice || !instances.noteChoice)) throw new Error("Error: this model grant requires a choice-capable host and current role.");
        const selected = resolveSubagentChoice(policy, { current: currentPolicy, active: previous?.choiceRoute, model: choiceRequest.requestedModel, effort: choiceRequest.requestedEffort });
        const crossing = previous && previous.choiceRoute!.source !== selected.source;
        if (!!crossing !== !!choiceRequest.handoff || crossing && (continuation?.acknowledgement || choiceRequest.requestedModel !== selected.alias)) throw new Error("Error: invalid source change.");
        if (choiceRequest.handoff && createHash("sha256").update(promptSnapshot).digest("hex") !== choiceRequest.handoff.digest) {
          throw new Error("Error: the handoff does not match the admitted task.");
        }
        const pin = await subagents!.pinChoice({ name: role.name, selected, access: context.recoveryAccess,
          ...(previous?.choicePin ? { prior: previous.choicePin } : {}), ...(context.cwd === undefined ? {} : { cwd: context.cwd }),
          ...(params.workdir === undefined ? {} : { workdir: params.workdir }) });
        choice = { pin, selected, ...choiceRequest, ...(previous ? { expected: { sessionId: previous.sessionId, turns: previous.turns, incarnation: previous.incarnation! } } : {}) };
      }
      const explicit = choice && concreteRole(role, choice.selected);
      const antigravity = explicit?.antigravity ?? role.antigravity;
      // ACP does not rebuild a Pi ToolContext. Use the same effective boundary
      // that authorized this folder, including on a native-first shared turn.
      const folderAccess = (antigravity || policy?.shareWithAntigravity) ? context.recoveryAccess as
        { sandboxPolicy?: unknown; sandboxEngine?: unknown; currentSandbox?: unknown; workspace?: string } | undefined : undefined;
      const boundary = folderAccess?.currentSandbox ? folderAccess : context;
      const selectedFolder = params.workdir ?? context.cwd ?? folderAccess?.workspace;
      const route = choice ? undefined : continuation?.route;
      if (!choice && antigravity && (override !== undefined || route?.model !== undefined)) {
        throw new Error(`Error: "${selectedProfile.name}" runs in ${ANTIGRAVITY_LABEL}; built-in model "${params.model ?? route?.model?.provider}" doesn't apply. Pick one of its ${ANTIGRAVITY_LABEL} models.`);
      }
      if (!choice && !antigravity && (cliOverride !== undefined || route?.antigravityChoice !== undefined || route?.antigravityModel !== undefined)) {
        throw new Error(`Error: "${params.model ?? route?.antigravityChoice}" is an ${ANTIGRAVITY_LABEL} model; "${selectedProfile.name}" runs on the built-in runtime.`);
      }
      // This turn's Antigravity model and effort: the instance's last route on a follow-up, else the profile default.
      // A follow-up chooses only among the models it started with that the current configuration still approves
      // under the same name for the same ID, so a name never sends another model than the one advertised.
      const authority = explicit ? undefined : antigravity === undefined || !continuation || antigravity.choices === undefined ? antigravity
        : currentAntigravityChoices(antigravity, definitions.find((definition: any) => definition.name === selectedProfile.name)?.antigravity);
      if (authority !== undefined && continuation && route?.antigravityChoice !== undefined && antigravity!.choices?.some((choice) => choice.name === route.antigravityChoice)
        && !authority.choices?.some((choice) => choice.name === route.antigravityChoice)) {
        throw new Error(`Error: "${route.antigravityChoice}" no longer names the same approved ${ANTIGRAVITY_LABEL} model it did when "${continuation.record.id}" started; nothing ran. Pick another approved model or close this instance and start another.`);
      }
      // A model change takes the profile's default effort: the configured profile's on a follow-up, since the
      // instance's own effort is its last route, never carried to another model.
      const profileEffort = continuation ? (definitions.find((definition: any) => definition.name === selectedProfile.name) as RuntimeSubagentDefinition | undefined)?.effort
        : (selectedProfile as RuntimeSubagentDefinition).effort;
      const agyRoute = explicit?.antigravity ? { model: explicit.antigravity.model!, ...(explicit.effort === undefined ? {} : { effort: explicit.effort }) } : authority === undefined ? undefined : resolveAntigravityRoute(selectedProfile.name, authority,
        { model: authority.model, effort: (selectedProfile as RuntimeSubagentDefinition).effort },
        { model: continuation ? route?.antigravityChoice : params.model, effort: continuation ? route?.effort : params.effort },
        profileEffort, continuation ? antigravity!.choices : undefined);
      if (authority?.choices !== undefined && continuation && !authority.choices.some((choice) => antigravityChoiceAllows(choice, agyRoute?.model))) {
        throw new Error(`Error: ${agyRoute?.model ?? "Antigravity's default model"} is no longer an approved ${ANTIGRAVITY_LABEL} model for "${selectedProfile.name}" under the same name; nothing ran. Pick an approved model or close this instance.`);
      }
      if (params.workdir !== undefined && (typeof params.workdir !== "string" || (!antigravity && !policy?.shareWithAntigravity) || continuation)) {
        throw new Error(continuation ? "Error: workdir cannot change for a persistent instance; it keeps the folder it started in."
          : "Error: workdir only applies to an Antigravity CLI profile.");
      }

      // A retarget applies to this turn and is persisted on the instance inside
      // the same admission transaction, so the route has to be merged here:
      // `requested`, `launch` and `routeLabel` below are computed before
      // `reserve`/`begin` ever runs and would otherwise report the old route.
      // An Antigravity route persists as its exact model ID and effort.
      const persistedRoute: RuntimeSubagentRoute | undefined = choice ? { choice } : agyRoute === undefined ? route : !continuation || route === undefined ? undefined
        : { ...(agyRoute.model === undefined ? {} : { antigravityModel: agyRoute.model }), ...(agyRoute.effort === undefined ? {} : { effort: agyRoute.effort }) };
      const profile = explicit ?? (agyRoute !== undefined ? withAntigravityRoute((continuation ? continuation.record.definition : selectedProfile) as RuntimeSubagentDefinition, agyRoute)
        : continuation ? (route === undefined ? continuation.record.definition : {
        ...continuation.record.definition,
        ...(route.model === undefined ? {} : { model: route.model }),
        ...(route.effort === undefined ? {} : { effort: route.effort }),
      }) : {
        ...selectedProfile,
        ...(override === undefined ? {} : { model: override.model }),
        ...(params.effort === undefined ? {} : { effort: params.effort }),
      });
      const configuredTimeoutMs = positiveInt(profile.timeoutMs, positiveInt(subagents!.timeoutMs, DEFAULT_TIMEOUT_MS));
      let instance: RuntimeSubagentInstance | undefined;
      // An Antigravity route reads as its model and effort; a verified family's exact ID is that pair, so the effort isn't repeated.
      const requested = agyRoute !== undefined ? { ...(agyRoute.model === undefined ? {} : { model: antigravityDisplayModel(agyRoute.model, authority?.choices) }), ...(agyRoute.effort === undefined ? {} : { effort: agyRoute.effort }) } : {
        ...(profile.model === undefined ? {} : { model: `${profile.model.provider}:${profile.model.model}` }),
        ...(profile.effort === undefined ? {} : { effort: profile.effort }),
      };
      // The route the child will really run on: explicit pins win, the parent's
      // own route fills the gaps. Published on the started bookend so the row
      // badges while running. Never recorded as an explicit request: the
      // collector keeps it beside `requested` so completion cannot misread an
      // inherited route as a fallback.
      // An Antigravity child never runs on the parent's route, so it inherits none.
      const inheritedModel = requested.model === undefined && !antigravity ? modelRouteString(context.model) : undefined;
      const inheritedEffort = requested.effort === undefined && !antigravity && !choice ? boundedRouteString(context.effort, 64) : undefined;
      const launch = {
        ...requested,
        ...(inheritedModel === undefined ? {} : { model: inheritedModel }),
        ...(inheritedEffort === undefined ? {} : { effort: inheritedEffort }),
      };
      const routeLabel = [antigravity ? ANTIGRAVITY_LABEL : choice ? "Native" : undefined, choice && subagentChoiceLabel(choice.selected.alias), requested.model, requested.effort, ...(choice && continuation ? [choice.handoff ? "fresh session" : "same source"] : [])].filter(Boolean).join("/");

      // The concurrency cap bounds resources, not cost: a delegation loop can
      // fire calls serially across turns without ever contending the semaphore.
      // This counter is the actual runaway guard.
      if (budget.total >= maxPerTurn) {
        throw new Error(
          `Error: subagent budget for this turn is exhausted (${maxPerTurn} of ${maxPerTurn} used). Do the remaining work yourself.`,
        );
      }
      budget.total += 1;
      const callIndex = budget.total;

      const finishInstance = (id: any, outcome: any) => choice ? instances!.finish(id, outcome, instance!.activeTurn!.token) : reservation === undefined
        ? instances!.finish(id, outcome) : instances!.finish(id, outcome, reservation!);
      const createInstance = async () => {
        if (antigravity && !choice) {
          await subagents!.checkAntigravityStart?.({ name: profile.name, access: folderAccess,
            ...(selectedFolder === undefined ? {} : { folder: selectedFolder }) });
        }
        const { mcpServers, ...retainedProfile } = choice ? role : profile;
        const spec = { ...(params.id === undefined ? {} : { id: params.id }),
          name: profile.name, systemPrompt: profile.systemPrompt,
          ...(choice ? { claim: { choice, ...(reservation ? { reservation } : {}) } } : {}),
          definition: choice ? { ...retainedProfile, mcpServerNames: role.mcpServerNames ?? Object.keys(mcpServers ?? {}) } : antigravity ? retainedProfile
            : { ...retainedProfile, mcpServerNames: profile.mcpServerNames ?? Object.keys(mcpServers ?? {}), model: profile.model ?? context.model, effort: profile.effort ?? context.effort } };
        return params.verification ? await instances!.create({ ...spec, verification: params.verification } as Parameters<NonNullable<typeof instances>["create"]>[0], context.recoveryAccess) : await instances!.create(spec as Parameters<NonNullable<typeof instances>["create"]>[0]);
      };
      if (detached) {
        let retained;
        try { retained = continuation?.record ?? await createInstance(); }
        catch (error: any) {
          if (error?.code === "subagent_instance_capacity" && Number.isSafeInteger(error.occupancy) && Number.isSafeInteger(error.limit)) {
            throw new Error(`Subagent live instances full: ${error.occupancy}/${error.limit} (subagents.instances.maxPerConversation); close idle instances or raise the configured limit.`);
          }
          if (["subagent_ownership_held", "subagent_owner_unavailable", "subagent_recovery_required", "subagent_stale_turn"].includes(error?.code)) {
            throw Object.assign(new Error(error.code), { code: error.code });
          }
          throw new Error("Subagent instance could not be created; check the instance id, recovery state, and configured limits.");
        }
        instance = choice && !continuation ? retained : continuation?.acknowledgement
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
                catch (error: any) { throw markChildRunFailure(error); }
                return { answer: result.answer, status: result.details.subagent.status, ...(result.details.subagent.question ? { question: result.details.subagent.question } : {}), childStillBusy: result.details.subagent.childStillBusy === true,
                  output: JSON.stringify({ resultReference: result.resultReference, instanceId: retained.id, ...result.details.subagent,
                    answer: result.content[0]!.text, artifacts: result.details.tool_payload_saved_paths ?? [] }) };
              } finally { await instances!.releaseReservation!(retained.id, reservation!); }
            },
          });
          return { content: [{ type: "text", text: `Background subagent ${started.state === "queued" ? "queued; no child or provider has started" : "running"}. This conversation will wake on completion or AskParent. Do not poll, replay, or report completion yet.\n${JSON.stringify({ jobId: started.jobId, instanceId: retained.id, state: started.state, ...(choice ? { selected: choice.selected } : {}), ...(started.queuePosition === undefined ? {} : { queuePosition: started.queuePosition }), ...(started.queueDeadlineAt === undefined ? {} : { queueDeadlineAt: started.queueDeadlineAt }) })}` }],
            details: { tool: continuation ? "AgentManage" : "Agent", jobId: started.jobId, instanceId: retained.id, state: started.state, ...(choice ? { selected: choice.selected } : {}),
              outcome: { status: "ok", code: "background_started", retryable: false, attempts: 1, durationMs: 0,
                bytes: 0, truncated: false, exitCode: null, signal: null, timedOut: false, background: true,
                job_id: started.jobId, state: started.state, started_at: started.startedAt } } };
        } catch (error: any) {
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
      return await runTurn(signal);

      async function runTurn(signal?: AbortSignal, reportProgress?: (event: any) => void, execution?: { deadlineAt: number; managed?: any; }) {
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
        let begun = false;
        let timeoutMs;
        try {
          if (detached) { instance = await instances!.begin(instance!.id, reservation, continuation?.acknowledgement, context.recoveryAccess, persistedRoute); begun = true; }
          else if (continuation) {
            instance = continuation.acknowledgement
              ? await instances!.begin(continuation.record.id, undefined, continuation.acknowledgement, context.recoveryAccess, persistedRoute)
              : await instances!.begin(continuation.record.id, undefined, undefined, context.recoveryAccess, persistedRoute);
            begun = true;
          } else if (params.persist) {
            const created = await createInstance();
            instance = choice ? created : await instances!.begin(created.id);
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
              if (choice) await instances!.noteChoice!(instance.id, instance.activeTurn!.token, { noDelivery: true });
              if (execution.managed) await execution.managed.report({ status: "busy" });
              else instance = await finishInstance(instance.id, { status: "busy" });
            }
            throw new Error("Subagent provider admission refused: insufficient job runtime remains for child settlement.");
          }
          timeoutMs = Math.min(configuredTimeoutMs, remainingChildBudget);
        } catch (error: any) { releaseSlot(); throw error; }
        // The timer starts only AFTER a slot and registry intent are held.
        const maxTurns = positiveInt(profile.maxTurns, positiveInt(subagents!.maxTurns, DEFAULT_MAX_TURNS));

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
        const deadline = new Promise((resolve) => { fireDeadline = () => resolve(DEADLINE); });

        const collector = createActivityCollector({
          ...(antigravity ? { runner: "antigravity-cli" as const } : {}),
          requested,
          launch,
          callId: toolCallId,
          profileName: profile.name,
          callIndex,
          ...(choice && choice.selected.alias !== SUBAGENT_AGENT_DEFAULT ? { roleTurn: { alias: choice.selected.alias, source: choice.selected.source, fresh: !continuation || !!choice.handoff } }
            : params.description === undefined ? {} : { label: params.description }),
          ...(detached
            ? { emit: (event: any) => reportDetachedProgress(event, reportProgress, launch) }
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
        let result: any;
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
        const invokeChildRun = (childPrompt: any, childMaxTurns: any, phase: "main" | "wrap_up" = "main") => subagents!.run!({
          ...(detached ? (execution ? { detached: true, deadlineAt: execution.deadlineAt } : {}) : { deadlineAt: childDeadlineAt }),
          // The wrap-up reuses the original deadline: it never extends the clock.
          turnBudget: { ...childBudget, phase },
          ...(instance?.activeTurn?.token ? { turnToken: instance.activeTurn.token } : {}),
          ...(execution?.managed ? { ownedForegroundProcesses: execution.managed.ownedForegroundProcesses,
            // Opaque host mailbox for parent steering; the host decides whether
            // this route can consume it at all. The wrap-up continuation is not
            // steerable, so it is never handed the mailbox at all.
            ...(phase === "main" && execution.managed.liveInput ? { liveInput: execution.managed.liveInput } : {}) } : {}),
          ...(instance ? { instance: { id: instance.id, sessionId: instance.sessionId, sessionsRoot: instance.sessionsRoot,
            ...(instance.incarnation === undefined ? {} : { incarnation: instance.incarnation }), turns: instance.turns } } : {}),
          ...(choice ? {
            ...(choice.handoff ? { previousChoice: continuation!.record.choiceRoute } : {}),
            // Compare against the exact admitted string in this closure, not
            // a second digest supplied alongside possibly changed task data.
            // A wrap-up has its own payload and never replays the transfer.
            matchesChoicePrompt: (text: string) => text === childPrompt,
            choicePin: choice.pin, choiceFresh: phase === "main" && (instance?.choiceFresh ?? true), choiceAccess: context.recoveryAccess,
            ...(instance ? { armChoice: async (cliSessionId?: string) => {
              await instances!.armChoice!(instance!.id, instance!.activeTurn!.token, instance!.sessionId, phase, cliSessionId);
              choiceArmed = true;
            } } : {}),
            ...(policy?.shareWithAntigravity ? { workdir: choice.pin.folder, ...(!continuation && selectedFolder ? { requestedFolder: selectedFolder } : {}) } : {}),
          } : antigravity ? { choiceAccess: folderAccess, ...(params.workdir === undefined ? {} : { workdir: params.workdir }) } : {}),
          systemPrompt: instance?.systemPrompt ?? profile.systemPrompt,
          prompt: childPrompt,
          definition: choice ? profile : instance?.definition ?? profile,
          ...(context.model === undefined ? {} : { model: context.model }),
          ...(choice || context.effort === undefined ? {} : { effort: context.effort }),
          ...(choice ? { cwd: choice.pin.folder } : context.cwd === undefined ? {} : { cwd: context.cwd }),
          ...(context.parentRunId === undefined ? {} : { parentRunId: context.parentRunId }),
          // Inherited, never widened: a profile cannot loosen confinement.
          ...(boundary.sandboxPolicy === undefined ? {} : { sandboxPolicy: boundary.sandboxPolicy }),
          ...(boundary.sandboxEngine === undefined ? {} : { sandboxEngine: boundary.sandboxEngine }),
          // The parent's disclosed skills. Offered, not imposed — the host's
          // `run` decides whether this child may have them, since only it knows
          // the child's resolved route and deny lists.
          ...(context.skills === undefined ? {} : { skills: context.skills }),
          ...(context.skillsRoot === undefined ? {} : { skillsRoot: context.skillsRoot }),
          ...(context.toolEnvironment === undefined ? {} : { toolEnvironment: subagentToolEnvironment(context.toolEnvironment, callIndex) }),
          ...(context.webSearchConfig === undefined ? {} : { webSearchConfig: context.webSearchConfig }),
          ...(context.webRequestCoordinator === undefined ? {} : { webRequestCoordinator: context.webRequestCoordinator }),
          ...(context.webFetchConfig === undefined ? {} : { webFetchConfig: context.webFetchConfig }),
          ...(context.webBrowserCommandResolver === undefined ? {} : { webBrowserCommandResolver: context.webBrowserCommandResolver }),
          abortSignal: controller.signal,
          maxTurns: childMaxTurns,
          callId: toolCallId,
          callIndex,
          depth: positiveInt(subagents!.depth, 0) + 1,
          onEvent: collector.observe,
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
        const maybeRunWrapUp = async (first: any) => {
          if (wrapUpAttempted || !isMaxTurnsExhaustion(first)) return null;
          // Wall-clock exhaustion and cancellation own this result, not the
          // turn budget: a wrap-up would either have no time left or defy an
          // explicit stop.
          if (timedOut || controller.signal.aborted || first?.cancelled === true) return null;
          wrapUpAttempted = true;
          const turnsUsed = turnCountOf(first);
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
          } catch (error: any) {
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
        try {
          await execution?.managed?.started();
          const underlying = Promise.resolve().then(async () => {
            const first = await invokeChildRun(promptSnapshot, maxTurns);
            collector.endPhase(first);
            if (choice && instance) {
              if (first && "subagentNoDelivery" in first && first.subagentNoDelivery === true) {
                await instances!.noteChoice!(instance.id, instance.activeTurn!.token, { noDelivery: true,
                  ...(first.failureKind === "session_continuity_lost" ? { lost: true as const } : {}) });
              } else if (choiceArmed) {
                await instances!.noteChoice!(instance.id, instance.activeTurn!.token, { usage: childReceipt(collector.usage()) });
              }
            }
            // The steering mailbox belongs to the main run only. The max-turns
            // wrap-up is a checkpoint-only continuation, so a late steer must
            // read as not applied instead of being injected into it.
            execution?.managed?.liveInput?.close();
            const wrapUp = await maybeRunWrapUp(first);
            if (choice && instance && wrapUp) await instances!.noteChoice!(instance.id, instance.activeTurn!.token, { usage: childReceipt(collector.usage()) });
            if (!wrapUp || first === null || typeof first !== "object") return first;
            // The host sets session-continuity signals per run
            // (configured-agent.ts): without propagating the wrap-up's, a
            // wrap-up that answered outside the instance session would leave
            // the instance recorded retained on the first run's fields and the
            // next AgentManage would resume a lost session. An ordinary failed
            // or unavailable wrap-up carries no such signal, so the merged
            // result still reads as a max-turns exhaustion.
            return {
              ...first,
              ...(wrapUp.continuity !== undefined ? { subagentContinuity: wrapUp.continuity } : {}),
              ...(wrapUp.continuityLost ? { failureKind: "session_continuity_lost" } : {}),
              wrapUp,
            };
          });
          // Observe the actual provider promise before racing reporting/deadline.
          const running = execution?.managed ? Promise.resolve(underlying).then(async (value) => {
            const actual = classifyOutcome({ result: value, thrown: undefined, timedOut });
            await execution.managed.settled({ status: timedOut ? "timeout" : signal?.aborted ? "cancelled" : actual.status,
              ...(childTimeoutFired && (!signal?.aborted || signal?.reason?.name === "TimeoutError") && value?.failureKind !== "session_continuity_lost" && value?.subagentContinuity?.state === "retained" && value.subagentContinuity.turnToken === instance?.activeTurn?.token ? { certifiedTimeout: true } : {}),
              ...(value?.subagentContinuity ? { continuity: value.subagentContinuity } : {}),
              ...(value?.failureKind === "session_continuity_lost" ? { failureKind: value.failureKind } : {}),
              ...(actual.question ? { question: actual.question } : {}), usage: childReceipt(collector.usage()) });
            return value;
          }, async (error: any) => {
            await execution.managed.settled({ status: "failed", usage: childReceipt(collector.usage()) });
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
              (late) => finishInstance(pendingId, { status: timedOut ? "timeout" : "cancelled", ...(childTimeoutFired && (!signal?.aborted || signal?.reason?.name === "TimeoutError") && late?.failureKind !== "session_continuity_lost" && late?.subagentContinuity?.state === "retained" && late.subagentContinuity.turnToken === instance?.activeTurn?.token ? { certifiedTimeout: true, continuity: late.subagentContinuity } : {}), ...(late?.failureKind === "session_continuity_lost" ? { failureKind: "session_continuity_lost" } : {}), answerHead: late?.text ?? "", usage: childReceipt(collector.usage()) }),
              () => finishInstance(pendingId, { status: timedOut ? "timeout" : "cancelled", usage: childReceipt(collector.usage()) }),
            ).catch(() => undefined);
          }
          if (settled === DEADLINE) {
            timedOut ||= !detached || !signal?.aborted;
            abandoned = true;
          } else {
            result = settled;
          }
        } catch (error: any) {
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
          const instanceOutcome = { ...(result?.subagentContinuity ? { continuity: result.subagentContinuity } : {}),
            ...(childTimeoutFired && (!signal?.aborted || signal?.reason?.name === "TimeoutError") && result?.failureKind !== "session_continuity_lost" && result?.subagentContinuity?.state === "retained" && result.subagentContinuity.turnToken === instance.activeTurn?.token ? { certifiedTimeout: true } : {}), ...(execution?.managed && continuation?.close && state.status === "ok" && !signal?.aborted ? { closeAfterSuccess: true } : {}), status: timedOut ? "timeout" : signal?.aborted ? "cancelled" : state.status,
            ...(result?.failureKind === "session_continuity_lost" ? { failureKind: "session_continuity_lost" } : {}),
            answerHead: state.answer, ...(state.question ? { question: state.question } : {}), usage: childReceipt(collector.usage()) };
          if (execution?.managed) {
            await execution.managed.report(instanceOutcome);
            instance = await instances!.get(instance.id);
          } else instance = await finishInstance(instance.id, instanceOutcome);
          if (!execution?.managed && continuation?.close && state.status === "ok" && !signal?.aborted) instance = context.recoveryAccess === undefined ? await instances!.close(instance!.id) : await instances!.close(instance!.id, context.recoveryAccess);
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
        collector.finished({ status: outcome.status, durationMs, result });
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
        const remaining = detached ? RESULT_MAX_BYTES : Math.max(0, TURN_RESULT_MAX_BYTES - budget.bytes);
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
          maxBytes: Math.min(RESULT_MAX_BYTES, remaining),
          ...(context.cwd === undefined ? {} : { cwd: context.cwd }),
          ...(droppedTools.length === 0 ? collector.pricedAs() === undefined ? {} : {
            notice: `cost estimated from ${ANTIGRAVITY_LABEL} token counts at ${collector.pricedAs()} rates (not a bill)`,
          } : {
            notice: `${droppedTools.join(", ")} ${droppedTools.length === 1 ? "is" : "are"} not available to a subagent you build; it ran with ${profile.allowedTools!.join(", ")}.`,
          }),
          persist: (full) => {
            const path = persistSubagentResult(context.persistArtifact, toolCallId, full, continuation ? "AgentManage" : "Agent");
            return detached && path !== null ? resolve(path) : path;
          },
        });
        if (!detached) budget.bytes += Buffer.byteLength(text, "utf8");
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
          content: [{ type: "text", text: choice && !detached && instance?.switchStamp && outcome.status === "ok" ? `switchStamp: ${instance.switchStamp}\n${text}` : text }],
          details: {
            tool: continuation ? "AgentManage" : "Agent",
            subagent: { ...(choice ? { selected: choice.selected, fresh: !continuation || !!choice.handoff,
              ...(!detached && instance?.switchStamp ? { switchStamp: instance.switchStamp } : {}) } : {}), ...(antigravity ? { runner: "antigravity-cli" } : {}), ...(collector.pricedAs() === undefined ? {} : { pricedAs: collector.pricedAs() }),
              ...(recoveryUnavailable ? { recoveryUnavailable: true } : {}), ...(detached ? { childStillBusy: abandoned, usage: childReceipt(collector.usage()) } : {}), ...(instance ? { instance: { id: instance.id, turns: instance.turns, status: instance.status } } : {}), name: profile.name, callIndex, status: outcome.status, ...(outcome.question ? { question: outcome.question } : {}), toolCalls: collector.entries().length,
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
}

/**
 * The ceiling for the runtime-owned general-purpose helper and authored
 * subagents, or null when authoring is off.
 *
 * A host that enables authoring without stating a ceiling gets the read-only
 * default rather than every built-in: the same reasoning as `normalizeProfile`,
 * one layer up. Only `enabled: false` turns authoring off, so a bare-kernel
 * caller keeps the capability at its safest setting instead of losing it.
 */
function inlineCeiling(inline: { enabled?: boolean; allowedTools?: ReadonlyArray<string>; } | undefined) {
  if (inline?.enabled === false) return null;
  if (inline === undefined || inline === null) return null;
  const configured = Array.isArray(inline.allowedTools) && inline.allowedTools.length > 0
    ? inline.allowedTools
    : DEFAULT_SUBAGENT_TOOLS;
  return configured.filter((tool: any) => !SUBAGENT_HARD_DENY.includes(tool));
}

/**
 * Build a one-off profile from what the model authored at call time.
 *
 * The ceiling is the escalation guard: a child's `allowedTools` become its
 * actual tool set, so without an intersection the model could grant a helper a
 * tool its own policy denies it.
 */
function buildInlineProfile(params: { name?: string; systemPrompt?: string; description?: string; tools?: ReadonlyArray<string>; effort?: string; model?: string; }, ceiling: readonly string[], configuredNames: readonly string[]) {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  if (!INLINE_NAME_RE.test(name)) {
    throw new Error("Error: a subagent you build needs a `name` — lowercase kebab-case, e.g. \"css-refactorer\". It labels the run in the activity log.");
  }
  if (configuredNames.includes(name) || name === GENERAL_PURPOSE_SUBAGENT) {
    throw new Error(`Error: "${name}" is already a configured subagent. Drop \`systemPrompt\` to use it, or pick a different name.`);
  }
  const requested = Array.isArray(params.tools) ? params.tools.map((tool: any) => String(tool).trim()) : undefined;
  const readOnly = DEFAULT_SUBAGENT_TOOLS.filter((tool) => ceiling.includes(tool));
  const droppedTools = requested === undefined ? [] : requested.filter((tool) => !ceiling.includes(tool));
  // An empty list would reach `normalizeProfile`, whose "no tools named" branch
  // substitutes the full read-only default — WIDER than a narrow ceiling. A
  // request that survives nothing therefore has to land on the read-only set
  // already clamped to the ceiling, or fail outright.
  const granted = requested === undefined ? readOnly : requested.filter((tool) => ceiling.includes(tool));
  const effective = granted.length > 0 ? granted : readOnly;
  if (effective.length === 0) {
    throw new Error(`Error: no tools available to a subagent you build (this agent allows ${ceiling.join(", ") || "none"}). Use a configured profile, or do this yourself.`);
  }
  return {
    profile: normalizeProfile({
      name,
      description: params.description ?? name,
      systemPrompt: String(params.systemPrompt),
      allowedTools: effective,
      ...(params.effort === undefined ? {} : { effort: String(params.effort) }),
    }),
    droppedTools,
  };
}

/**
 * @param ceiling Tool ceiling for the runtime-owned general-purpose profile.
 */
function resolveProfile(definitions: readonly RuntimeSubagentDefinition[], name: string | undefined, ceiling: readonly string[] | null) {
  if (name === undefined || name === null || name === GENERAL_PURPOSE_SUBAGENT) {
    const allowedTools = ceiling === null
      ? DEFAULT_SUBAGENT_TOOLS
      : DEFAULT_SUBAGENT_TOOLS.filter((tool) => ceiling.includes(tool));
    // `normalizeProfile` treats an empty allow-list as "use the read-only
    // default", which would silently widen this runtime-owned helper past a
    // parent-policy ceiling that contains only write-capable tools.
    if (allowedTools.length === 0) {
      throw new Error(`Error: no read-only tools available to ${GENERAL_PURPOSE_SUBAGENT} within this agent's subagent ceiling (${ceiling?.join(", ") || "none"}). Use a configured profile, or do this yourself.`);
    }
    return normalizeProfile({
      name: GENERAL_PURPOSE_SUBAGENT,
      description: "Read-only researcher inheriting the main model.",
      systemPrompt: "You are a focused research subagent. Work only from the task you were given — you cannot see the parent conversation. If AskParent is available, use it when you need direction from your parent. Investigate with the tools you have, then finish with a written answer in exactly the shape the task requested. Cite file:line where relevant. Never modify files.",
      allowedTools,
    });
  }
  const found = definitions.find((definition) => definition.name === name);
  return found === undefined ? null : normalizeProfile(found);
}

/**
 * Materialize a profile's effective tool boundary in the KERNEL, not just in
 * whichever host happened to build the definitions.
 *
 * An omitted `allowedTools` is documented as "the safe read-only default set",
 * but forwarding `undefined` to `getPiBuiltinTools` means the allow-all sentinel
 * — every built-in, including Bash, Write, and Exec. A bare-kernel caller
 * supplying a profile without tools would therefore silently get the widest
 * possible child. The hard-deny list is unioned here for the same reason: it
 * must hold on every path, not only the configured-app one.
 */
function normalizeProfile(definition: RuntimeSubagentDefinition) {
  // Antigravity runs its own tools; built-in grants would only misdescribe it.
  if (definition.antigravity) {
    const { allowedTools: _allowed, disallowedTools: _denied, mcpServers: _servers, mcpServerNames: _names, maxTurns: _turns, model: _model, ...rest } = definition;
    return rest;
  }
  const allowed = Array.isArray(definition.allowedTools) && definition.allowedTools.length > 0
    ? definition.allowedTools.filter((tool: any) => !SUBAGENT_HARD_DENY.includes(tool))
    : DEFAULT_SUBAGENT_TOOLS;
  const denied = [...new Set([...(definition.disallowedTools ?? []), ...SUBAGENT_HARD_DENY])];
  return { ...definition, allowedTools: allowed, disallowedTools: denied };
}

/** Hard cap on any single forwarded payload, so the operator wire's binary-search reducer never has to run. */
const WIRE_CONTENT_MAX_CHARS = 2_000;
const ROUTE_HISTORY_MAX_ENTRIES = 32;

function boundedRouteString(value: any, max: number = 256) {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

function boundedRouteIndex(value: any) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** Format a host-supplied model reference the way `requested` does, or undefined when it names nothing. */
function modelRouteString(ref: any) {
  if (typeof ref === "string") return boundedRouteString(ref);
  if (ref === null || typeof ref !== "object" || Array.isArray(ref)) return undefined;
  const provider = typeof ref.provider === "string" ? ref.provider.trim() : "";
  const model = typeof ref.model === "string" ? ref.model.trim() : "";
  if (provider.length > 0 && model.length > 0) return boundedRouteString(`${provider}:${model}`);
  return boundedRouteString(typeof ref.reference === "string" ? ref.reference : undefined);
}

function appendRouteEntry(entries: any, entry: any, routeState: any) {
  entries.push(entry);
  if (entries.length <= ROUTE_HISTORY_MAX_ENTRIES) return;
  entries.splice(1, entries.length - ROUTE_HISTORY_MAX_ENTRIES);
  routeState.truncated = true;
}

/**
 * Drop all provider payloads before the private job callback, especially prompts/results.
 * @param [launch] The route the child will
 *   really run on: explicit pins completed with the inherited parent route.
 *   Reported as the progress `requested` route so the job card badges while
 *   running; the completed bookend's own attribution still wins.
 */
function reportDetachedProgress(event: any, report?: (event: any) => void, launch: { model?: string; effort?: string; } = {}) {
  if (!report) return;
  if (event.phase === "agent_started") {
    report({ type: "started", profile: event.subagent.name,
      ...(event.subagent.label ? { label: event.subagent.label } : {}),
      ...(event.subagent.runner === "antigravity-cli" ? { runner: "antigravity-cli" } : {}) });
    if (launch.model !== undefined || launch.effort !== undefined) {
      report({ type: "route", requested: launch });
    }
  } else if (event.phase === "agent_completed") {
    if (typeof event.subagent?.pricedAs === "string" || Number.isSafeInteger(event.subagent?.reasoning)) {
      report({ type: "pricing", ...(typeof event.subagent?.pricedAs === "string" ? { pricedAs: event.subagent.pricedAs } : {}),
        ...(Number.isSafeInteger(event.subagent?.reasoning) ? { reasoning: event.subagent.reasoning } : {}) });
    }
    const attribution = event.subagent?.attribution;
    const routeKnown = attribution?.requested?.model !== undefined
      || attribution?.requested?.effort !== undefined
      || attribution?.executed?.model !== undefined
      || attribution?.executed?.effort !== undefined
      || attribution?.executed?.effectiveEffort !== undefined;
    if (attribution !== undefined && routeKnown) {
      const executedKnown = attribution.executed?.model !== undefined
        || attribution.executed?.effort !== undefined
        || attribution.executed?.effectiveEffort !== undefined;
      report({ type: "route", requested: attribution.requested,
        ...(executedKnown ? { executed: attribution.executed } : {}),
        disposition: attribution.disposition });
    }
  } else if (event.phase === "started") {
    const args = event.arguments;
    // No prompt/message or unknown-object fallback. Redaction precedes retention in the host.
    const toolName = event.name.slice(event.name.indexOf("▸") + 1);
    const summary = args && typeof args === "object" && !Array.isArray(args)
      ? toolName === "Exec" && typeof args.executable === "string"
        ? [args.executable, ...(Array.isArray(args.args) ? args.args.filter((value: any) => typeof value === "string") : [])]
          .map((value: any) => /[^\w@%+=:,./-]/u.test(value) ? `'${value.replaceAll("'", "'\\''")}'` : value).join(" ")
        : ["file_path", "path", "filePath", "pattern", "command", "query", "url", "description", "name", "executable"]
          .map((key) => args[key]).find((value: any) => typeof value === "string" && value.trim()) : undefined;
    report({ type: "tool_started", id: event.id, toolName,
      ...(summary === undefined ? {} : { argsSummary: summary }),
      ...((toolName === "Bash" || toolName === "Exec") && typeof args?.workdir === "string" && args.workdir.trim()
        ? { workdir: args.workdir } : {}) });
  } else if (event.phase === "completed" && !event.name.endsWith("▸?")) {
    const completed = { type: "tool_completed", id: event.id, failed: event.isError === true,
      ...(event.executionMs === undefined ? {} : { executionMs: event.executionMs }) };
    const preview = antigravityToolPreview(event);
    if (preview) attachAntigravityToolPreview(completed, preview);
    report(completed);
  }
}

/**
 * Translates the child's raw provider events into (a) a bounded per-tool-call
 * log for the parent's context and (b) `subagent_activity` events on the
 * parent's operator stream.
 *
 * Tool ids are namespaced `agent:<callId>:<toolUseId>` because both the TUI
 * (`toolPanels`) and the web store (`upsertToolCall`) key tool state FLATLY on
 * the id — two subagents running Read concurrently would otherwise collapse
 * into a single panel.
 *
 * The child's assistant text and thinking are deliberately dropped: the
 * responder pipes `assistantTextFromRuntimeEvent` straight into the parent's
 * answer body, so forwarding them would splice a subagent's prose into the
 * main agent's reply. Its text reaches the parent through the tool result.
 */
function createActivityCollector({ callId, profileName, callIndex, runner, requested = {}, launch = {}, roleTurn, label, emit, recordUsage }: { callId: string; profileName: string; callIndex: number; runner?: "antigravity-cli"; requested?: { model?: string; effort?: string; }; launch?: { model?: string; effort?: string; }; roleTurn?: import("@mono-agent/contracts").SubagentRoleTurn; label?: string | undefined; emit?: (event: any) => void; recordUsage?: (usage: RuntimeSubagentInstance["usage"], observedCost: boolean) => void; }) {
  const open: Map<string, { name: string; args: unknown; startedAt: number; ms?: number | undefined; }> = new Map();
  const done: { name: string; args: unknown; ms?: number | undefined; isError: boolean; }[] = [];
  /**
   * What the child reported spending, so the parent run can own it: one main
   * phase and, after a max-turns exhaustion, at most one wrap-up phase. Each
   * phase's events are cumulative within that provider run, so a later event
   * replaces an earlier one; each phase settles from its authoritative result
   * (including an explicit unknown) or else its last event, never both; the
   * settled phases are then added once.
   */
  const phases: ChildPhase[] = [newChildPhase()];
  const currentPhase = () => phases[phases.length - 1]!;
  const subagent = { id: callId, name: profileName, callIndex, ...(roleTurn ? { roleTurn } : {}), ...(label === undefined ? {} : { label }), ...(runner === undefined ? {} : { runner }) };
  /** Pricing provenance a host reported for this child's measured usage. */
  let pricedAs: string | undefined;
  let finalAttribution: { executed?: { model?: string | undefined; effort?: string | undefined; effectiveEffort?: string | undefined } } | undefined;
  // `requested` is the explicit route only: call-time overrides and profile
  // pins. `launch` completes it with the inherited parent route for display on
  // the started bookend. The two stay separate so the completion-time
  // disposition never verdicts an inherited route as a fallback.
  const routeState = { requested: { ...requested }, launch: { ...launch }, attempted: undefined as { model?: string; effort?: string; effectiveEffort?: string } | undefined, transitions: [], retries: [], truncated: false };

  const publish = (event: any, completedBlock?: object) => {
    if (emit === undefined) return;
    try {
      const activity = { type: "subagent_activity", subagent, ...event };
      const preview = runner === "antigravity-cli" && completedBlock && antigravityToolPreview(completedBlock);
      if (preview) attachAntigravityToolPreview(activity, preview);
      emit(activity);
    } catch {
      // Operator telemetry is additive; never fail a subagent over it.
    }
  };

  return {
    entries: () => done,
    attribution: () => finalAttribution,
    pricedAs: () => pricedAs,
    /** The combined receipt every settlement path uses (budget, bookend, job, instance). */
    usage: () => combineChildPhases(phases),
    /** Settle the running phase from its provider-run result, when it returned one. */
    endPhase(result?: unknown) {
      settleChildPhase(currentPhase(), result);
    },
    nextRun() {
      settleChildPhase(currentPhase(), undefined);
      phases.push(newChildPhase());
    },
    /** Lifecycle bookends so the subagent is visible before its first tool call. */
    started() {
      // Badge the row from the moment the delegation starts. `requested` here
      // is the launch route, so consumers render it requested-only — never as
      // a confirmed run — and the completed bookend replaces it. Unknown stays
      // unknown: no launch route means no attribution, not a guessed one.
      const launchAttribution = routeState.launch.model === undefined && routeState.launch.effort === undefined
        ? undefined
        : {
            requested: { ...routeState.launch },
            disposition: "unknown",
            transitions: [],
            retries: [],
          };
      publish({
        phase: "agent_started",
        id: `agent:${callId}`,
        name: `Agent(${profileName})`,
        arguments: { name: profileName, ...(label === undefined ? {} : { description: label }) },
        ...(launchAttribution === undefined ? {} : { subagent: { ...subagent, attribution: launchAttribution } }),
      });
    },
    finished({ status, durationMs, result }: { status: string; durationMs: number; result?: any; }) {
      // Before the bookend, so the run's own usage report can already include
      // it, and so an abandoned child still hands over whatever it spent.
      const usage = combineChildPhases(phases);
      const observedCost = usage.costUsd !== undefined;
      if (observedCost || reportedTokens(usage) !== undefined) {
        recordUsage?.({ input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, costUsd: usage.costUsd === undefined ? 0 : usage.costUsd,
          ...(usage.knownCostUsd === undefined ? {} : { knownCostUsd: usage.knownCostUsd }) }, observedCost);
      }
      if (result && typeof result === "object" && typeof result.pricedAs === "string") pricedAs = boundedRouteString(result.pricedAs);
      // Antigravity does not report the model it executed; never claim one.
      const reportedExecuted = runner === undefined && ["ok", "awaiting_reply"].includes(status) && result && typeof result === "object"
        ? {
            ...(boundedRouteString(result.model) === undefined ? {} : { model: boundedRouteString(result.model) }),
            ...(boundedRouteString(result.effort, 64) === undefined ? {} : { effort: boundedRouteString(result.effort, 64) }),
            ...(boundedRouteString(result.effectiveEffort, 64) === undefined ? {} : { effectiveEffort: boundedRouteString(result.effectiveEffort, 64) }),
          }
        : undefined;
      // A successful result object is not itself route evidence. Keeping `{}`
      // here makes consumers prefer an unknown executed route over a pinned
      // requested route, so omit it unless at least one identifier was reported.
      const executed = reportedExecuted !== undefined && Object.keys(reportedExecuted).length > 0
        ? reportedExecuted
        : undefined;
      const requestedModel = routeState.requested.model;
      const fallback = routeState.transitions.length > 0
        || (executed?.model !== undefined && requestedModel !== undefined && executed.model !== requestedModel);
      const attribution = requestedModel === undefined && routeState.requested.effort === undefined && routeState.attempted === undefined && executed === undefined
        ? undefined
        : {
            requested: routeState.requested,
            ...(routeState.attempted === undefined ? {} : { attempted: routeState.attempted }),
            ...(executed === undefined ? {} : { executed }),
            disposition: requestedModel === undefined || runner !== undefined ? "unknown" : fallback ? "fallback" : "requested",
            transitions: routeState.transitions,
            retries: routeState.retries,
            ...(routeState.truncated ? { truncated: true } : {}),
          };
      finalAttribution = attribution;
      const tokenUsage = reportedTokens(usage);
      publish({
        phase: "agent_completed",
        id: `agent:${callId}`,
        name: `Agent(${profileName})`,
        // The one place the child's price is knowable per delegation: operator
        // surfaces show it on the row so an expensive one is identifiable, not
        // just visible in the run total it disappears into.
        // An observed true zero is data too; compact cards decide whether to show it.
        ...((observedCost || tokenUsage !== undefined || attribution !== undefined)
          ? { subagent: {
              ...subagent,
              ...(observedCost ? { costUsd: usage.costUsd } : {}),
              ...(usage.knownCostUsd === undefined ? {} : { knownCostUsd: usage.knownCostUsd }),
              ...(tokenUsage === undefined ? {} : { usage: tokenUsage }),
              ...(pricedAs === undefined || !observedCost ? {} : { pricedAs }),
              // Reported reasoning is already inside output: informational, never another token category.
              ...(tokenUsage === undefined || usage.reasoning === undefined ? {} : { reasoning: usage.reasoning }),
              ...(attribution === undefined ? {} : { attribution }),
            } }
          : {}),
        isError: !["ok", "awaiting_reply"].includes(status),
        executionMs: durationMs,
        content: `${status} · ${done.length} tool call${done.length === 1 ? "" : "s"}`,
      });
    },
    /** Close any tool left open when a run ends abnormally, exactly once. */
    drain(reason: any) {
      for (const [id, entry] of open) {
        done.push({ name: entry.name, args: entry.args, ms: Date.now() - entry.startedAt, isError: true });
        publish({
          phase: "completed",
          id: `agent:${callId}:${id}`,
          name: `${profileName}▸${entry.name}`,
          isError: true,
          content: reason,
        });
      }
      open.clear();
    },
    observe(event: any) {
      const type = event?.type;
      if (type === "provider_execution_config") {
        const model = boundedRouteString(event.model);
        const effort = boundedRouteString(event.effort, 64);
        const effectiveEffort = boundedRouteString(event.effectiveEffort, 64);
        routeState.attempted = {
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          ...(effectiveEffort === undefined ? {} : { effectiveEffort }),
        };
        if (routeState.requested.model === undefined && routeState.transitions.length === 0) {
          routeState.requested = {
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { effort }),
            ...routeState.requested,
          };
        }
        return;
      }
      if (type === "provider_failover_started") {
        const from = boundedRouteString(event.from);
        const to = boundedRouteString(event.to);
        if (from !== undefined && to !== undefined) {
          if (routeState.requested.model === undefined) routeState.requested = { ...routeState.requested, model: from };
          const attemptIndex = boundedRouteIndex(event.attemptIndex);
          const reason = boundedRouteString(event.reason, 128);
          appendRouteEntry(routeState.transitions, {
            from,
            to,
            ...(attemptIndex === undefined ? {} : { attemptIndex }),
            ...(reason === undefined ? {} : { reason }),
          }, routeState);
          routeState.attempted = { model: to };
        }
        return;
      }
      if (type === "provider_retry_started") {
        const model = boundedRouteString(event.model);
        const retryIndex = boundedRouteIndex(event.retryIndex);
        const attempts = boundedRouteIndex(event.attempts);
        const reason = boundedRouteString(event.reason, 128);
        appendRouteEntry(routeState.retries, {
          ...(model === undefined ? {} : { model }),
          ...(retryIndex === undefined ? {} : { retryIndex }),
          ...(attempts === undefined ? {} : { attempts }),
          ...(reason === undefined ? {} : { reason }),
        }, routeState);
        return;
      }
      if (type === "provider_failover_completed") {
        const model = boundedRouteString(event.model);
        if (model !== undefined) routeState.attempted = { ...(routeState.attempted || {}), model };
        return;
      }
      // Providers legitimately forward multiple blocks in one message; the
      // Claude bridges do routinely. Inspecting only content[0] dropped every
      // tool call after the first.
      const blocks = Array.isArray(event?.message?.content) ? event.message.content : [];
      if (type === "assistant") {
        for (const block of blocks) {
          if (block?.type !== "tool_use" || typeof block.id !== "string") continue;
          const name = String(block.name ?? "?");
          // ACP previews belong to the operator alone. The collector's log
          // also feeds the parent reply and its full-result artifact.
          const external = runner === "antigravity-cli";
          open.set(block.id, { name, args: external ? undefined : block.input, startedAt: Date.now() });
          publish({
            phase: "started",
            id: `agent:${callId}:${block.id}`,
            name: `${profileName}▸${name}`,
            ...(external ? {} : { arguments: block.input }),
          });
        }
        return;
      }
      if (type === "tool_timing" && typeof event.tool_use_id === "string") {
        const entry = open.get(event.tool_use_id);
        if (entry && typeof event.execution_ms === "number") entry.ms = event.execution_ms;
        return;
      }
      if (type === "user") {
        for (const block of blocks) {
          if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
          const entry = open.get(block.tool_use_id);
          open.delete(block.tool_use_id);
          const ms = entry?.ms ?? (entry ? Date.now() - entry.startedAt : undefined);
          const isError = block.is_error === true;
          done.push({ name: entry?.name ?? "?", args: entry?.args, ms, isError });
          publish({
            phase: "completed",
            id: `agent:${callId}:${block.tool_use_id}`,
            name: `${profileName}▸${entry?.name ?? "?"}`,
            isError,
            ...(ms === undefined ? {} : { executionMs: ms }),
            ...(summarizeForWire(block.content) === undefined ? {} : { content: summarizeForWire(block.content) }),
          }, block);
        }
        return;
      }
      if (type === "cost_accumulated") {
        // Read as a running total, not a delta — the same rule
        // `telemetry/observer.js` applies to the parent's own events, because a bridge
        // emits one of these per completed provider run carrying that run's
        // totals. Keeping one rule means a child that failed over undercounts
        // exactly as its parent does today rather than inventing a second.
        // Not republished on the parent stream: consumers treat `usage_update`
        // as the run's cumulative figure, and a child's smaller total arriving
        // last would read as the run getting cheaper.
        const phase = currentPhase();
        if (phase.settled) return;
        if (event.cumulativeUsd === null || costNumber(event.cumulativeUsd) !== null) {
          phase.observed = true;
          // A "so far" receipt is never a certified total; see combineChildPhases.
          phase.provisional = event.provisional === true;
          phase.costUsd = costNumber(event.cumulativeUsd);
          const known = costNumber(event.knownCostUsd);
          if (phase.costUsd === null && known !== null) phase.knownCostUsd = known;
          else delete phase.knownCostUsd;
        }
        // A cost-only update must not erase the tokens an earlier one reported.
        const tokens = event.tokens && typeof event.tokens === "object" ? event.tokens : {};
        for (const [key, field] of [["input", "input"], ["output", "output"], ["cacheRead", "cacheReadTokens"], ["cacheWrite", "cacheCreationTokens"]] as const) {
          const value = tokenCount(tokens[field]);
          if (value !== undefined) phase.tokens[key] = value;
        }
        return;
      }
      // Child warnings are worth surfacing; everything else (context usage,
      // partial tool output) stays inside the subagent for now.
      if (type === "runtime_warning" && emit !== undefined) {
        try {
          emit({ ...event, subagentId: callId });
        } catch {
          // additive
        }
      }
    },
  };
}

type ChildTokenKey = "input" | "output" | "cacheRead" | "cacheWrite";
/** A combined child receipt; `costUsd` is absent without any reported cost. */
type ChildReceipt = Record<ChildTokenKey, number> & { costUsd?: number | null | undefined; knownCostUsd?: number | undefined; reasoning?: number };
type ChildPhase = {
  /** A cost was reported for this phase (a price, zero, or explicit unknown). */
  observed: boolean;
  costUsd: number | null;
  knownCostUsd?: number;
  /** The phase's cost is a child run's provisional ("so far") receipt, not a final one. */
  provisional?: boolean;
  tokens: Record<ChildTokenKey, number>;
  /** Reported reasoning tokens, a subset of `output`; informational only. */
  reasoning?: number;
  settled: boolean;
};

function newChildPhase(): ChildPhase {
  return { observed: false, costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, settled: false };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Settle a phase once. A returned result is the phase's authoritative receipt:
 * its price (including an explicit unknown) replaces the phase's last event
 * rather than adding to it, and each of its valid token counters wins over the
 * event's. Without a result (a throw or an abandoned run) the last event stands.
 */
function settleChildPhase(phase: ChildPhase, result: unknown): void {
  if (phase.settled) return;
  phase.settled = true;
  if (!usageRecord(result)) return;
  const reported = reportedCost(result.usage, result.cost);
  if (reported.costUsd !== undefined) {
    phase.observed = true;
    phase.provisional = false;
    phase.costUsd = reported.costUsd;
    if (reported.costUsd === null && reported.knownCostUsd !== undefined) phase.knownCostUsd = reported.knownCostUsd;
    else delete phase.knownCostUsd;
  }
  const usage = usageRecord(result.usage) ? result.usage : {};
  const counters: Record<ChildTokenKey, unknown> = {
    input: usage.input_tokens ?? usage.input ?? usage.inputTokens,
    output: usage.output_tokens ?? usage.output ?? usage.outputTokens,
    cacheRead: usage.cache_read_tokens ?? usage.cacheRead ?? usage.cacheReadTokens,
    cacheWrite: usage.cache_write_tokens ?? usage.cache_creation_tokens ?? usage.cacheWrite ?? usage.cacheWriteTokens,
  };
  for (const key of Object.keys(counters) as ChildTokenKey[]) {
    const value = tokenCount(counters[key]);
    if (value !== undefined) phase.tokens[key] = value;
  }
  const reasoning = tokenCount(usage.reasoning ?? usage.reasoning_tokens);
  if (reasoning !== undefined && reasoning > 0 && reasoning <= phase.tokens.output) phase.reasoning = reasoning;
}

/**
 * Add the phases once. A child that reported nothing carries no observation.
 * An explicit unknown — or a phase that measurably worked (tokens) without
 * reporting any price — makes the total unknown while everything priced stays
 * known. Every caller settles the delegation (budget, bookend, job, instance),
 * so a phase whose last cost is a provisional ("so far") receipt, with no final
 * receipt or result after it, counts as explicit unknown with its amount known.
 */
function combineChildPhases(phases: readonly ChildPhase[]): ChildReceipt {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const phase of phases) for (const key of Object.keys(tokens) as ChildTokenKey[]) tokens[key] += phase.tokens[key];
  const reasoned = phases.filter((phase) => phase.reasoning !== undefined);
  const reasoning = reasoned.length === 0 ? {} : { reasoning: reasoned.reduce((sum, phase) => sum + phase.reasoning!, 0) };
  const observed = phases.filter((phase) => phase.observed).map((phase) => phase.provisional === true && phase.costUsd !== null
    ? { ...phase, costUsd: null, knownCostUsd: phase.costUsd } : phase);
  const unpricedWork = phases.some((phase) => !phase.observed && Object.values(phase.tokens).some((value) => value > 0));
  if (observed.length === 0) return unpricedWork ? { costUsd: null, ...tokens, ...reasoning } : { ...tokens, ...reasoning };
  const unknown = unpricedWork || observed.some((phase) => phase.costUsd === null);
  const known = observed.reduce((sum, phase) => sum + (phase.costUsd ?? phase.knownCostUsd ?? 0), 0);
  if (!unknown) return { costUsd: known, ...tokens, ...reasoning };
  const hasKnown = observed.some((phase) => phase.costUsd !== null || phase.knownCostUsd !== undefined);
  return { costUsd: null, ...(hasKnown ? { knownCostUsd: known } : {}), ...tokens, ...reasoning };
}

function summarizeForWire(value: unknown) {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : safeJson(value);
  return text.length <= WIRE_CONTENT_MAX_CHARS ? text : `${text.slice(0, WIRE_CONTENT_MAX_CHARS)}…`;
}

function safeJson(value: unknown) {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Whether a child result is a per-run maxTurns exhaustion (issue #994) rather
 * than any other failure. The precise signal is the pi-native bridge's
 * `max_turns_hit` diagnostic; the `usage_limit` kind plus the max-turns error
 * text covers host-supplied `run` implementations that do not forward
 * diagnostics. `usage_limit` alone is not enough — it must name the turn
 * budget, not some other quota.
 */
function isMaxTurnsExhaustion(result: any) {
  if (result === null || typeof result !== "object" || result.cancelled === true) return false;
  if (result.diagnostics !== null && typeof result.diagnostics === "object" && result.diagnostics.max_turns_hit === true) return true;
  return result.failureKind === "usage_limit" && /max turns?/i.test(String(result.error ?? ""));
}

/**
 * Turns the child reports having used, for the truncation marker. The bridge
 * reports it as `numTurns`; fall back to the diagnostic the result builder
 * records alongside `max_turns_hit`.
 */
function turnCountOf(result: any) {
  if (result !== null && typeof result === "object") {
    if (Number.isInteger(result.numTurns)) return result.numTurns;
    if (result.diagnostics !== null && typeof result.diagnostics === "object" && Number.isInteger(result.diagnostics.turn_count)) {
      return result.diagnostics.turn_count;
    }
  }
  return null;
}

/**
 * Classify one wrap-up continuation into the record the parent reads. Never
 * throws for a settled result; a rejected `run` is handled by the caller as
 * `unavailable`. A wrap-up that exhausts its own budget is `failed`, never
 * re-wrapped: the caller issues exactly one continuation per Agent call.
 */
function toWrapUpRecord(wrapResult: any, { turnsUsed, turnsAllowed }: { turnsUsed: number | null; turnsAllowed: number; }) {
  const base = {
    budget: "maxTurns",
    turnsUsed,
    turnsAllowed,
    wrapUpTurnsUsed: turnCountOf(wrapResult),
    wrapUpTurnsAllowed: WRAP_UP_MAX_TURNS,
  };
  const wrapOutcome = classifyOutcome({ result: wrapResult, thrown: undefined, timedOut: false });
  const answer = typeof wrapOutcome.answer === "string" ? wrapOutcome.answer : "";
  if (isMaxTurnsExhaustion(wrapResult)) {
    return {
      ...base,
      status: "failed",
      reason: `the wrap-up exhausted its own ${WRAP_UP_MAX_TURNS}-turn budget${answer ? "; its partial text is reported below" : " without producing final text"}`,
      answer,
    };
  }
  if (wrapOutcome.status === "cancelled") {
    return {
      ...base,
      status: "failed",
      reason: "the wrap-up was cancelled (parent abort or wall-clock budget exhausted)",
      answer,
    };
  }
  if (answer.length > 0) {
    return {
      ...base,
      status: "ok",
      reason: wrapOutcome.status === "awaiting_reply"
        ? "the wrap-up ended awaiting a parent reply; its question is reported below"
        : "the wrap-up produced a final statement of position",
      answer,
    };
  }
  return {
    ...base,
    status: "failed",
    reason: `the wrap-up ended as ${wrapOutcome.status}${wrapOutcome.reason ? `: ${wrapOutcome.reason}` : " without producing final text"}`,
    answer: "",
  };
}

/**
 * The instruction carried by the single post-limit continuation: a short,
 * task-neutral checkpoint, not a workflow. It forbids new work and makes no
 * side effect the default — no commit, file or report is implied by the
 * tools, working directory or paths the child happens to have. The only
 * permitted action is a closing handoff the request (or, on a persistent
 * instance, the assignment it continues) explicitly asked for, inside its
 * original constraints. The request and the stopped turn's recent tool calls
 * ride along because a stateless continuation starts a fresh session without
 * the prior transcript, and a resumed persistent session was rolled back to
 * its pre-turn leaf, so neither can rely on seeing the stopped turn's work.
 */
function buildWrapUpPrompt({ prompt, turnsUsed, turnsAllowed, activity, cwd, persistent }: { prompt: string; turnsUsed: number | null; turnsAllowed: number; activity: ReadonlyArray<{ name: string; args: unknown; isError: boolean; }>; cwd?: string; persistent: boolean; }) {
  const used = turnsUsed ?? "all";
  const recent = Array.isArray(activity) ? activity.slice(-12) : [];
  const lines = recent.map((entry: any) => {
    const args = summarizeArgs(entry?.name, entry?.args, cwd);
    return `- ${entry?.name ?? "unknown"}${args ? ` ${args}` : ""} → ${entry?.isError ? "error" : "ok"}`;
  });
  return [
    `MAX-TURNS CHECKPOINT — the stopped turn used ${used} of ${turnsAllowed} allowed turns. Do not start, continue or finish the task.`,
    "",
    `This is one final continuation of at most ${WRAP_UP_MAX_TURNS} turns, ${persistent
      ? "on the same persistent instance. The stopped turn is likely missing from your transcript; earlier turns, and the assignment and constraints they carry, still apply"
      : "in a fresh session without the prior transcript, so the request and tool calls below are all you know of it"}.`,
    "",
    "Request for the stopped turn:",
    prompt,
    "",
    "Most recent tool calls of the stopped turn:",
    ...(lines.length > 0 ? lines : ["(none recorded)"]),
    ...(cwd === undefined ? [] : ["", `Working directory: ${cwd}`]),
    "",
    "Rules:",
    "- Make no changes by default: no edits, commits, file or report writes, messages or other side effects. Available tools, the working directory and any paths are not permission.",
    "- Only if the request or the assignment it continues explicitly requires a handoff step when work stops (for example, saving a named checkpoint or report), you may do just that step, within its original constraints, to record work already done.",
    "- You may read to confirm the current state. Do not fix, retry, test or verify anything further.",
    "- If you cannot see that an action is authorized, do not take it; say so instead.",
    "",
    "Reply with a short checkpoint: what was completed, the state it was left in (including unsaved or partial changes), what was and was not verified, any handoff step you took, and what remains. Mark anything uncertain as unverified; do not claim the task is complete.",
  ].join("\n");
}

/**
 * Carry the wrap-up run's session-continuity signal onto its record (its spend
 * is settled as the collector's wrap-up phase). `continuity` prefers the wrap-up's own `subagentContinuity` when it
 * reported one (otherwise the merged result keeps the first run's), and
 * `continuityLost` is true when EITHER run reported `session_continuity_lost`
 * — never for a merely failed or unavailable wrap-up.
 * @param record The record from `toWrapUpRecord` or the unavailable path.
 * @param first The main turn's result.
 * @param wrapResult The wrap-up run's raw result, or undefined when it never started.
 */
function attachWrapUpSignals(record: any, first: any, wrapResult: any) {
  const wrapObject = wrapResult !== null && typeof wrapResult === "object" ? wrapResult : null;
  const continuity = wrapObject?.subagentContinuity !== null && typeof wrapObject?.subagentContinuity === "object"
    ? wrapObject.subagentContinuity
    : undefined;
  return {
    ...record,
    ...(continuity === undefined ? {} : { continuity }),
    continuityLost: first?.failureKind === "session_continuity_lost" || wrapObject?.failureKind === "session_continuity_lost",
  };
}

function classifyOutcome({ result, thrown, timedOut, abandoned = false }: { result: any; thrown: unknown; timedOut: boolean; abandoned?: boolean; }) {
  if (abandoned) {
    return {
      status: "timeout",
      answer: "",
      reason: "the subagent ignored its deadline and was abandoned; its slot was released",
    };
  }
  if (timedOut) {
    return { status: "timeout", answer: typeof result?.text === "string" ? result.text : "", reason: "the subagent exceeded its time budget" };
  }
  if (thrown !== undefined) {
    return { status: "failed", answer: "", reason: thrown instanceof Error ? thrown.message : String(thrown) };
  }
  if (result?.cancelled === true) {
    return { status: "cancelled", answer: typeof result.text === "string" ? result.text : "", reason: "the subagent run was cancelled" };
  }
  if (result?.failureKind === "session_busy") return { status: "busy", answer: "", reason: "the persistent subagent session is busy" };
  if (result?.error || result?.failureKind) {
    const kind = result.failureKind ? `${result.failureKind}: ` : "";
    return { status: "failed", answer: typeof result.text === "string" ? result.text : "", reason: `${kind}${String(result.error ?? "")}`.trim() };
  }
  if (result?.subagentQuestion) return { status: "awaiting_reply", question: result.subagentQuestion,
    answer: `Awaiting parent reply: ${result.subagentQuestion.question}${result.subagentQuestion.options ? `\nOptions: ${result.subagentQuestion.options.map((option: any) => JSON.stringify(option)).join(", ")}` : ""}` };
  const answer = typeof result?.text === "string" ? result.text.trim() : "";
  if (answer.length === 0) {
    return { status: "empty", answer: "", reason: "the subagent produced no final answer" };
  }
  return { status: "ok", answer };
}

/**
 * A subagent that fails, times out, or says nothing still returns its activity
 * log: that log is the most useful artifact of a failed delegation, and a
 * thrown tool error would discard it.
 *
 * When the retained text cannot carry everything (answer over
 * `ANSWER_MAX_CHARS`, activity elided, or the byte cap reached), the complete
 * result is handed to `persist` and the retained text names the saved file, the
 * same way the bloat guard and the shell tools reference their spilled output.
 * The reference sits directly under the header so the final byte cap can never
 * cut it off. Detached completions always persist, even without elision.
 * Without a sink (or when the write fails) the text says so instead,
 * so the caller does not go looking for a file that was never written.
 */
function formatSubagentResult({ alwaysPersist = false, profileName, instance, label, routeLabel, outcome, wrapUpNote, durationMs, activity, maxBytes = RESULT_MAX_BYTES, cwd, notice, persist }: { alwaysPersist?: boolean; profileName: string; instance?: { id: string; turns: number; status: string; }; label?: string | undefined; routeLabel?: string; outcome: { status: string; answer: string; reason?: string; }; wrapUpNote?: string; durationMs: number; activity: ReadonlyArray<{ name: string; args: unknown; ms?: number | undefined; isError: boolean; }>; maxBytes?: number; cwd?: string; notice?: string; persist?: (fullText: string) => string | null; }) {
  const seconds = (durationMs / 1000).toFixed(1);
  const calls = `${activity.length} tool call${activity.length === 1 ? "" : "s"}`;
  const header = `<subagent: ${profileName}${instance ? ` · instance ${instance.id} · turn ${instance.turns}${instance.status === "closed" ? " · closed" : ""}` : ""}${label ? ` · ${label}` : ""}${routeLabel ? ` · ${routeLabel}` : ""} · ${outcome.status} · ${calls} · ${seconds}s>`;
  // Surfaced before the answer: a request the runtime silently declined would
  // otherwise have the caller re-request it on every future call.
  const preamble = [
    ...(notice === undefined ? [] : [`note: ${truncate(notice, 300)}`]),
    ...(outcome.reason === undefined ? [] : [`reason: ${truncate(outcome.reason, 500)}`]),
    // The max-turns truncation marker (issue #994): which budget was hit, how
    // much of it was used, and what the single wrap-up continuation achieved.
    ...(wrapUpNote === undefined ? [] : [`wrap-up: ${truncate(wrapUpNote, 500)}`]),
  ];
  const body = (answer: string, activityLines: string[]) => [
    ...(answer.length > 0 ? ["", answer] : []),
    ...(activityLines.length > 0 ? ["", "<activity>", ...activityLines, "</activity>"] : []),
  ];
  // A fully spent turn budget still returns the header + reason, so the model
  // learns the delegation happened and why it was truncated.
  const floor = 512;
  const cap = Math.max(floor, maxBytes);

  const retained = [header, ...preamble, ...body(truncate(outcome.answer, ANSWER_MAX_CHARS), renderActivity(activity, cwd))].join("\n");
  const lossy = outcome.answer.length > ANSWER_MAX_CHARS
    || activity.length > LOG_MAX_LINES
    || Buffer.byteLength(retained, "utf8") > cap;
  if (!lossy && !alwaysPersist) return { text: retained, savedPath: null, truncated: false, reference: null };

  const full = [header, ...preamble, ...body(outcome.answer, activity.map((entry, index) => activityLine(entry, index, cwd)))].join("\n");
  const savedPath = typeof persist === "function" ? persist(full) : null;
  const referenceLabel = savedPath === null
    ? "full result not saved: artifact persistence unavailable"
    : `full result saved to: ${savedPath}`;
  const truncated = lossy || Buffer.byteLength(`${retained}\n[${referenceLabel}]`, "utf8") > cap;
  const reference = `[${truncated ? "result truncated; " : ""}${referenceLabel}]`;
  const [retainedHeader, ...retainedRest] = retained.split("\n");
  return {
    text: capBytes([retainedHeader, reference, ...retainedRest].join("\n"), cap),
    savedPath,
    truncated,
    reference,
  };
}

/**
 * Head-and-tail elision: the informative parts of a delegation trace are what
 * it opened with and what it concluded with; the middle is usually a read loop.
 */
function renderActivity(activity: readonly { name: string; args: unknown; ms?: number | undefined; isError: boolean; }[], cwd?: string) {
  const line = (entry: { name: string; args: unknown; ms?: number | undefined; isError: boolean }, index: number) =>
    activityLine(entry, index, cwd);
  if (activity.length <= LOG_MAX_LINES) return activity.map(line);
  const head = activity.slice(0, LOG_HEAD_LINES).map(line);
  const tail = activity.slice(activity.length - LOG_TAIL_LINES).map((entry, offset) =>
    line(entry, activity.length - LOG_TAIL_LINES + offset));
  const elided = activity.length - LOG_HEAD_LINES - LOG_TAIL_LINES;
  return [...head, `… ${elided} call${elided === 1 ? "" : "s"} elided …`, ...tail];
}

/**
 * One activity line. Shared by the retained (elided) log and the persisted
 * full log so both render a call identically.
 */
function activityLine(entry: { name: string; args: unknown; ms?: number | undefined; isError: boolean; }, index: number, cwd?: string) {
  const args = summarizeArgs(entry.name, entry.args, cwd);
  const status = entry.isError ? "error" : "ok";
  const ms = entry.ms === undefined ? "" : ` ${formatMs(entry.ms)}`;
  return truncate(`${index + 1}. ${entry.name}${args ? ` ${args}` : ""} → ${status}${ms}`, LOG_LINE_MAX_CHARS);
}

/**
 * Hand the complete result to the host's artifact sink — the same
 * `persistArtifact({filename, buffer, toolName, toolUseId}) -> path | null`
 * contract the bloat guard uses, so the file lands beside every other spilled
 * tool output under the run's tool-output directory. Best-effort: a missing
 * sink, a rejected filename or a failed write all yield null.
 */
function persistSubagentResult(persistArtifact: unknown, toolCallId: string, fullText: string, toolName: string) {
  if (typeof persistArtifact !== "function") return null;
  const id = String(toolCallId || "").replace(/[^A-Za-z0-9_.-]+/gu, "_").slice(0, 80) || "call";
  try {
    const path = persistArtifact({
      filename: `${toolName}__${id}__full.txt`,
      buffer: Buffer.from(fullText, "utf8"),
      toolName,
      toolUseId: toolCallId,
    });
    return typeof path === "string" && path.length > 0 ? path : null;
  } catch {
    return null;
  }
}

function formatMs(ms: number) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/** Bound on the argv elements read for an `Exec` summary, before truncation. */
const ARGV_PREVIEW_MAX_CHARS = 200;

/**
 * Show local paths relative to the agent root (and collapse the operator's home
 * directory to `~`), mirroring what the chat ledger does for the same tool
 * arguments. Absolute machine layout has no meaning to the parent model and
 * leaks the operator's account name into its context and every operator surface.
 *
 * Duplicated rather than imported: `@mono-agent/turn` deliberately has
 * no internal dependencies, so it cannot reach `contracts`.
 */
function relativizePaths(value: string, cwd: string | undefined) {
  let result = value;
  for (const [root, replacement] of [[cwd, ""], [safeHomedir(), "~/"]]) {
    if (root === undefined || root === "" || root === "/") continue;
    const normalized = root.endsWith("/") ? root.slice(0, -1) : root;
    result = result.replaceAll(`${normalized}/`, replacement!);
  }
  return result;
}

function safeHomedir() {
  try {
    return homedir();
  } catch {
    return undefined;
  }
}

/**
 * Tool-aware one-liners keep the log readable where a generic JSON dump would
 * blow the per-line budget on a single Write payload.
 * @param [cwd] Agent root; paths are shown relative to it.
 */
function summarizeArgs(name: string, args: unknown, cwd?: string) {
  if (args === null || typeof args !== "object") return "";
  const record = ((args) as Record<string, unknown>);
  const pick = (key: any) => (typeof record[key] === "string" ? relativizePaths(String(record[key]), cwd) : undefined);
  switch (name) {
    case "Read":
    case "Write":
    case "Edit":
      return pick("file_path") ?? "";
    case "Bash":
      return quote(pick("command") ?? "");
    case "Exec":
      // Exec carries no `command`. Rendering only `executable` collapsed every
      // line to `Exec "rg"`, saying nothing about what the subagent actually ran.
      return quote(execArgv(record, cwd));
    case "Grep":
      return [pick("pattern") && `pattern=${quote(String(pick("pattern")))}`, pick("path") && `path=${pick("path")}`]
        .filter(Boolean).join(" ");
    case "Glob":
      return pick("pattern") ?? "";
    case "WebFetch":
      return pick("url") ?? "";
    case "WebSearch":
      return quote(pick("query") ?? "");
    default: {
      const scalars = Object.entries(record)
        .filter(([, value]) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")
        .slice(0, 2)
        .map(([key, value]) => `${key}=${typeof value === "string" ? quote(relativizePaths(value, cwd)) : String(value)}`);
      return scalars.join(" ");
    }
  }
}

/**
 * Space-joined executable and arguments, so the summary reads like the command
 * line it stands in for. A non-string element ends the run: a hole makes the
 * rest of an argv positionally meaningless, and a truthful prefix beats a
 * spliced line.
 */
function execArgv(record: Record<string, unknown>, cwd: string | undefined) {
  const executable = typeof record.executable === "string" ? record.executable : "";
  if (executable === "") return "";
  const parts = [executable];
  let budget = ARGV_PREVIEW_MAX_CHARS;
  for (const arg of Array.isArray(record.args) ? record.args : []) {
    if (typeof arg !== "string" || budget <= 0) break;
    parts.push(arg);
    budget -= arg.length + 1;
  }
  return relativizePaths(parts.join(" "), cwd);
}

function quote(value: string) {
  const trimmed = truncate(value.replace(/\s+/gu, " ").trim(), 60);
  return trimmed.length === 0 ? "" : `"${trimmed}"`;
}

function truncate(value: string, max: number) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [truncated ${text.length - max} chars]`;
}

/**
 * Final backstop so a pathological subagent cannot push the tool result into
 * bloat-guard territory, where the whole payload would be replaced.
 */
function capBytes(value: string, maxBytes: number) {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buffer = Buffer.from(value, "utf8").subarray(0, maxBytes - 32);
  // Decode lossily, then drop a trailing replacement char so a multi-byte code
  // point split at the boundary never lands in the output.
  const decoded = buffer.toString("utf8").replace(/�$/u, "");
  return `${decoded}\n… [result truncated]`;
}

/**
 * The settled child receipt every consumer of one delegation shares. Detached
 * accounting stays independent of the parent run, including late settlement;
 * no observation stays an omitted price, never a $0.
 */
function childReceipt(usage: ChildReceipt) {
  return { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
    ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
    ...(usage.costUsd === null && usage.knownCostUsd !== undefined ? { knownCostUsd: usage.knownCostUsd } : {}) };
}

const CHILD_RUN_FAILURE = Symbol("mono-agent.childRunFailure");

/** Tag an error raised by this tool's own child run so start-failure sanitizing leaves it intact. */
function markChildRunFailure(error: any) {
  try {
    if (typeof error === "object" && error !== null && Object.isExtensible(error)) {
      Object.defineProperty(error, CHILD_RUN_FAILURE, { value: true });
    }
  } catch { /* Untagged errors are sanitized, which is the safe default. */ }
  return error;
}

function isChildRunFailure(error: any) {
  try { return typeof error === "object" && error !== null && Object.getOwnPropertyDescriptor(error, CHILD_RUN_FAILURE)?.value === true; }
  catch { return false; }
}

export type RuntimeSubagentDefinition = import("../../contracts/runtime.js").RuntimeSubagentDefinition;

export type RuntimeSubagentsOptions = import("../../contracts/runtime.js").RuntimeSubagentsOptions;

function usageRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function costNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Explicit unknown wins over lower-priority legacy and observed prices. */
function reportedCost(value: unknown, legacy?: unknown, observed?: unknown): { costUsd?: number | null; knownCostUsd?: number } {
  const usage = usageRecord(value) ? value : {};
  const fallback = usageRecord(legacy) ? legacy : {};
  const sample = usageRecord(observed) ? observed : {};
  const nested = usageRecord(usage.cost) ? usage.cost : {};
  for (const [record, key, knownKey] of [[usage, "cost_usd", "known_cost_usd"], [fallback, "total", "knownCostUsd"],
    [fallback, "totalUsd", "knownCostUsd"], [nested, "total", "knownCostUsd"], [sample, "costUsd", "knownCostUsd"]]) {
    if (!usageRecord(record) || typeof key !== "string" || typeof knownKey !== "string" || !Object.hasOwn(record, key) || record[key] === undefined) continue;
    const costUsd = costNumber(record[key]);
    const known = costNumber(record[knownKey]);
    if (costUsd === null) return { costUsd: null, ...(known === null ? {} : { knownCostUsd: known }) };
    return { costUsd };
  }
  return {};
}

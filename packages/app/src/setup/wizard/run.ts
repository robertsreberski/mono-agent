import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { emitKeypressEvents } from "node:readline";

import * as p from "@clack/prompts";
import type { EffortLevel } from "@mono-agent/config";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";

import {
  BACKGROUND_WORK_UNSAFE_WARNING,
  NO_BACKGROUND_WORK,
  backgroundWorkSrtSource,
  backgroundWorkSummary,
  needsProcessJobs,
  processJobsSetupProblem,
  type BackgroundWorkChoices,
} from "../background-work.js";
import { findModule } from "../modules/catalog.js";
import { hasSensitivePersistedEnvironmentValue } from "../first-run-readiness.js";
import {
  DEFAULT_MEMORY_EMBEDDING_ENDPOINTS,
  discoverMemoryEmbeddingModels,
  memoryEmbeddingEndpointProblem,
  type ManagedMemoryEmbeddingProvider,
  probeMemoryEmbeddingSelection,
} from "../../memory/memory-embedding-service.js";
import { DEFAULT_MODEL } from "../modules/base.js";
import {
  ADAPTER_SEND_TOOL_NAMES,
  ALLOW_ALL_TOOLS,
  isAllowAllTools,
} from "../../tools/known-tools.js";
import {
  isProviderSetupPiApiKeyAction,
  planProviderSetup,
  providerSetupActionCommandLine,
} from "../../providers/setup-plan.js";
import type { ProviderCredentialState } from "../../providers/setup-types.js";
import { alwaysOnTools, composeWizardPlan, defaultAnswers, effectiveFallbacks, humanizeAgentName, recommendedToolSelection, referencedSetupModelRefs } from "./answers.js";
import { type WizardAnswers, type WizardPlan } from "../wizard-types.js";
import { findPreset, presetAnswers } from "./presets.js";
import {
  assertConcreteWizardModelRef,
  canonicalWizardModelRef,
  channelSelectOptions,
  creationReviewOptions,
  CUSTOM_PI_MODEL_OPTION,
  effortSelectOptions,
  fallbackModelSelectOptions,
  memorySelectOptions,
  MODEL_AUTOCOMPLETE_MAX_ITEMS,
  modelSelectOptions,
  piModelSelectOptions,
  presetSelectOptions,
  toolMultiselectOptions,
  validateWizardAgentName,
  validateWizardAgentPurpose,
  wizardCancelIntentForKey,
  WizardBack,
  WizardCancelled,
  WizardExitRequested,
} from "./prompts.js";
import {
  discoverWizardModelCandidates,
  formatModelDiscoveryStatus,
  guidedPiProviderProblem,
  hasDurablePiEnvironmentCredential,
  type ModelDiscoveryResult,
  type WizardModelCandidate,
} from "./model-discovery.js";

/** The outcome of a wizard run: collected answers, or a clean cancellation. */
type WizardOutcome =
  | {
      readonly status: "answers";
      readonly answers: WizardAnswers;
      readonly runProviderSetup: boolean;
      readonly providerSetupSecrets: Readonly<Record<string, string>>;
      readonly providerEnvironmentSecrets: Readonly<Record<string, string>>;
      readonly piApiKeyPersistenceByProvider: Readonly<Record<string, "secure-store" | "environment">>;
      readonly piAuthMethods: Readonly<Record<string, "oauth" | "api-key">>;
      readonly credentialStates: Readonly<Record<string, ProviderCredentialState>>;
      /** Required selected module secrets, kept in memory until secure init persists them. */
      readonly moduleSecrets: Readonly<Record<string, string>>;
    }
  | { readonly status: "cancelled" };

/** Context supplied by the CLI after it has resolved paths and parsed `.env`. */
interface WizardRunContext {
  readonly cwd: string;
  readonly piAuthPath?: string;
  /** Values parsed from the destination `.env`; shell-only values must not be supplied here. */
  readonly persistedEnv?: Readonly<Record<string, string | undefined>>;
}

/** Ephemeral setup state retained while the CLI repairs a pre-write plan. */
interface SetupRepairRunContext extends WizardRunContext {
  /** Optional focused edit step; omitted starts at Creation review. */
  readonly initialStep?: number;
  readonly answers: WizardAnswers;
  readonly runProviderSetup: boolean;
  readonly providerSetupSecrets: Readonly<Record<string, string>>;
  readonly providerEnvironmentSecrets: Readonly<Record<string, string>>;
  readonly piApiKeyPersistenceByProvider: Readonly<Record<string, "secure-store" | "environment">>;
  readonly piAuthMethods?: Readonly<Record<string, "oauth" | "api-key">>;
  readonly credentialStates: Readonly<Record<string, ProviderCredentialState>>;
  readonly moduleSecrets: Readonly<Record<string, string>>;
}

/**
 * A mutable working copy of {@link WizardAnswers} the flow builds up prompt by
 * prompt. `memory` stays `string | undefined` here (unlike the exact-optional
 * `WizardAnswers`); {@link toWizardAnswers} folds `undefined` into an absent key.
 */
interface DraftAnswers {
  name: string;
  purpose: string;
  model: string;
  fallbacks: Array<{ model: string; effort?: string }>;
  effort: string | undefined;
  credentialStates: Record<string, ProviderCredentialState>;
  channels: string[];
  memory: string | undefined;
  sandbox: boolean;
  backgroundWork: BackgroundWorkChoices;
  allowedTools: string[];
  moduleInputs: Record<string, Record<string, string>>;
  /**
   * Browser-first gate intent (not part of {@link WizardAnswers}). True while the
   * optional channels/memory steps belong to the current path: a
   * preset/seed that already selects them, an accepted gate, an accepted
   * advanced review edit, or a setup-repair session.
   */
  advancedRequested: boolean;
  /**
   * True once the operator explicitly accepted an advanced capability (gate Yes
   * or an advanced review edit) in this run. It prevents a later "No" at the
   * gate from wiping an already accepted edit (critique O2); a seed-only
   * selection can still be declined.
   */
  advancedEverAccepted: boolean;
}

/** Advanced review-edit targets: channels, memory, and capability details. */
const ADVANCED_EDIT_STEPS: ReadonlySet<number> = new Set([3, 4, 5]);

/** True when the draft currently carries any optional-capability selection. */
function hasAdvancedAnswers(draft: DraftAnswers): boolean {
  return draft.channels.length > 0 || draft.memory !== undefined;
}

/**
 * Decline the optional gate: drop seeded advanced selections and their module
 * inputs. Returns true when anything was cleared, so the caller only logs the
 * skip when it actually skipped something.
 */
function clearAdvancedAnswers(draft: DraftAnswers): boolean {
  const hadChannels = draft.channels.length > 0;
  const hadMemory = draft.memory !== undefined;
  for (const id of draft.channels) delete draft.moduleInputs[id];
  draft.channels = [];
  if (draft.memory !== undefined) {
    delete draft.moduleInputs[draft.memory];
    draft.memory = undefined;
  }
  return hadChannels || hadMemory;
}

const SANDBOXABLE_TOOLS = new Set(["Bash", "Exec", "Write", "Edit", "NodeRepl"]);
const MANAGED_MEMORY_MODULE_IDS = new Set(["memory:journal", "memory:bujo"]);
const MANUAL_EMBEDDING_MODEL = "__manual_embedding_model__";

type PromptResult<T> = Promise<T | symbol>;

/**
 * Clack intentionally coalesces Escape and Ctrl-C into one cancel sentinel. The
 * wizard owns a scoped keypress observer so the state machine can interpret
 * Escape as Back and Ctrl-C as Exit without changing Clack globally.
 */
async function runPrompt<T>(invoke: () => PromptResult<T>): Promise<T> {
  let intent: "back" | "exit" | undefined;
  const input = process.stdin;
  const listener = (_text: string, key: { name?: string; ctrl?: boolean }): void => {
    intent = wizardCancelIntentForKey(key) ?? intent;
  };
  if (input.isTTY) {
    emitKeypressEvents(input);
    input.on("keypress", listener);
  }
  try {
    const value = await invoke();
    if (!p.isCancel(value)) return value;
    if (intent === "back") throw new WizardBack();
    throw new WizardExitRequested();
  } finally {
    if (input.isTTY) input.off("keypress", listener);
  }
}

async function discoverModelsInterruptibly(
  options: Parameters<typeof discoverWizardModelCandidates>[0],
): Promise<ModelDiscoveryResult> {
  const controller = new AbortController();
  let intent: "back" | "exit" | undefined;
  const input = process.stdin as typeof process.stdin & {
    readonly isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
  };
  const wasRaw = input.isRaw === true;
  const wasFlowing = input.readableFlowing;
  const interrupt = (nextIntent: "back" | "exit"): void => {
    intent ??= nextIntent;
    controller.abort();
  };
  const onKeypress = (_text: string, key: { name?: string; ctrl?: boolean }): void => {
    const nextIntent = wizardCancelIntentForKey(key);
    if (nextIntent !== undefined) interrupt(nextIntent);
  };
  const onSigint = (): void => interrupt("exit");
  if (input.isTTY) {
    emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.resume();
    input.on("keypress", onKeypress);
  }
  process.on("SIGINT", onSigint);
  try {
    const result = await discoverWizardModelCandidates({
      ...options,
      abortSignal: controller.signal,
    });
    if (!controller.signal.aborted) return result;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.off("SIGINT", onSigint);
    if (input.isTTY) {
      input.off("keypress", onKeypress);
      input.setRawMode?.(wasRaw);
      if (wasFlowing !== true) input.pause();
    }
  }
  if (intent === "back") throw new WizardBack();
  throw new WizardExitRequested();
}

async function select<T>(options: Parameters<typeof p.select<T>>[0]): Promise<T> {
  return runPrompt(() => p.select(options));
}

async function autocomplete<T>(options: Parameters<typeof p.autocomplete<T>>[0]): Promise<T> {
  return runPrompt(() => p.autocomplete(options));
}

async function confirm(options: Parameters<typeof p.confirm>[0]): Promise<boolean> {
  return runPrompt(() => p.confirm(options));
}

async function multiselect<T>(options: Parameters<typeof p.multiselect<T>>[0]): Promise<T[]> {
  return runPrompt(() => p.multiselect(options));
}

async function textPrompt(options: Parameters<typeof p.text>[0]): Promise<string> {
  return runPrompt(() => p.text(options));
}

async function passwordPrompt(options: Parameters<typeof p.password>[0]): Promise<string> {
  return runPrompt(() => p.password(options));
}

interface ModelResolutionOptions {
  readonly candidates: readonly WizardModelCandidate[];
  readonly excludedModels?: readonly string[];
  readonly context: "primary" | "fallback";
}

interface CollectedAnswers {
  readonly answers: WizardAnswers;
  readonly runProviderSetup: boolean;
  readonly providerSetupSecrets: Readonly<Record<string, string>>;
  readonly providerEnvironmentSecrets: Readonly<Record<string, string>>;
  readonly piApiKeyPersistenceByProvider: Readonly<Record<string, "secure-store" | "environment">>;
  readonly piAuthMethods: Readonly<Record<string, "oauth" | "api-key">>;
  readonly credentialStates: Readonly<Record<string, ProviderCredentialState>>;
  readonly moduleSecrets: Readonly<Record<string, string>>;
}

interface InteractiveCollectionOptions {
  readonly initialStep?: number;
  readonly initialReturnToReviewStep?: number;
  readonly returnToCallerOnReviewBack?: boolean;
  readonly repairState?: SetupRepairRunContext;
}

/**
 * The interactive `init` wizard: a colourful, step-by-step flow that COLLECTS a
 * {@link WizardAnswers} and hands it back — it never writes anything. The caller
 * (`runInit`) does the scaffold/validate/print. Ctrl-C at any prompt unwinds
 * through {@link WizardCancelled} to a single clean `p.cancel`, so a cancelled
 * wizard leaves the folder untouched.
 */
export async function runInitWizard(ctx: WizardRunContext): Promise<WizardOutcome> {
  try {
    const result = await collectAnswers(ctx);
    return {
      status: "answers",
      answers: result.answers,
      runProviderSetup: result.runProviderSetup,
      providerSetupSecrets: result.providerSetupSecrets,
      providerEnvironmentSecrets: result.providerEnvironmentSecrets,
      piApiKeyPersistenceByProvider: result.piApiKeyPersistenceByProvider,
      piAuthMethods: result.piAuthMethods,
      credentialStates: result.credentialStates,
      moduleSecrets: result.moduleSecrets,
    };
  } catch (error) {
    if (error instanceof WizardCancelled) {
      p.cancel("Cancelled — nothing was written.");
      return { status: "cancelled" };
    }
    throw error;
  }
}

/**
 * Re-open an already reviewed setup at the Creation review. The caller keeps
 * ownership of the original state: Escape returns `cancelled`, and no mutable
 * credential or answer state is exposed unless the operator confirms a repair.
 */
export async function runSetupRepairWizard(ctx: SetupRepairRunContext): Promise<WizardOutcome> {
  try {
    p.log.step("Repair setup choices");
    const initialStep = ctx.initialStep ?? 9;
    const result = await collectInteractiveFromSeed(ctx, ctx.answers, {
      initialStep,
      ...(initialStep === 9 ? {} : { initialReturnToReviewStep: initialStep }),
      returnToCallerOnReviewBack: true,
      repairState: ctx,
    });
    return {
      status: "answers",
      answers: result.answers,
      runProviderSetup: result.runProviderSetup,
      providerSetupSecrets: result.providerSetupSecrets,
      providerEnvironmentSecrets: result.providerEnvironmentSecrets,
      piApiKeyPersistenceByProvider: result.piApiKeyPersistenceByProvider,
      piAuthMethods: result.piAuthMethods,
      credentialStates: result.credentialStates,
      moduleSecrets: result.moduleSecrets,
    };
  } catch (error) {
    if (error instanceof WizardBack || error instanceof WizardCancelled) {
      p.log.info("Returning to the preflight recovery menu; previous setup choices were kept.");
      return { status: "cancelled" };
    }
    throw error;
  }
}

/** Walk the flow (preset or custom), returning the fully collected answers. */
async function collectAnswers(ctx: WizardRunContext): Promise<CollectedAnswers> {
  p.intro("mono-agent init — let's build your agent");

  for (;;) {
    let choice: string;
    try {
      choice = await select({
        message: "Start from…",
        options: presetSelectOptions(),
        initialValue: "__custom__",
      });
    } catch (error) {
      if (error instanceof WizardBack || error instanceof WizardExitRequested) {
        if (await confirmExitSetup()) throw new WizardCancelled();
        continue;
      }
      throw error;
    }

    try {
      return choice === "__custom__"
        ? await collectCustom(ctx)
        : await collectFromPreset(ctx, choice);
    } catch (error) {
      // Escape from the first detail step returns to the preset chooser. Ctrl-C
      // is handled inside the detail state machine and should not normally leak.
      if (error instanceof WizardBack) continue;
      if (error instanceof WizardExitRequested) {
        if (await confirmExitSetup()) throw new WizardCancelled();
        continue;
      }
      throw error;
    }
  }
}

/**
 * The full custom flow: name/Role → model → optional-capabilities gate (when
 * declined: tools → sandbox → background work → review; when accepted additionally: channels →
 * memory → per-module inputs) → summary.
 */
async function collectCustom(ctx: WizardRunContext): Promise<CollectedAnswers> {
  return await collectInteractiveFromSeed(ctx, defaultAnswers({
    name: humanizeAgentName(basename(ctx.cwd)),
  }));
}

/**
 * Every accepted selection is stored CANONICALIZED. Validation accepts a legacy
 * `pi:<provider>:<model>` because the parser strips the prefix, but storing the
 * raw string made downstream literal-prefix checks (local-provider module
 * selection, the credential/billing review) misclassify the route — see
 * `canonicalWizardModelRef`.
 */
async function resolveModelSelection(model: string, opts: ModelResolutionOptions): Promise<string> {
  return canonicalWizardModelRef(await selectModelRef(model, opts));
}

async function selectModelRef(model: string, opts: ModelResolutionOptions): Promise<string> {
  if (model === "__pi_other__") {
    return await promptPiModelSelection(opts);
  }

  if (model === "__other__") {
    const resolved = (
      await textPrompt({
        message: opts.context === "primary" ? "Model reference" : "Fallback model reference",
        placeholder: "ollama:llama3.1:8b",
        validate: validateFullModelReference,
      })
    ).trim();
    assertConcreteWizardModelRef(resolved);
    assertGuidedModelRef(resolved);
    return resolved;
  }

  assertConcreteWizardModelRef(model);
  assertGuidedModelRef(model);
  return model;
}

async function promptPiModelSelection(opts: ModelResolutionOptions): Promise<string> {
  const options = piModelSelectOptions(opts.candidates, opts.excludedModels ?? []);
  const choice = await autocomplete({
      message: opts.context === "primary" ? "Other Pi model" : "Other Pi fallback model",
      options,
      initialValue: options[0]?.value ?? CUSTOM_PI_MODEL_OPTION,
      placeholder: "Type to search Pi providers and models…",
      maxItems: MODEL_AUTOCOMPLETE_MAX_ITEMS,
    });

  if (choice !== CUSTOM_PI_MODEL_OPTION) {
    assertConcreteWizardModelRef(choice);
    return choice;
  }

  return await promptManualPiModelRef();
}

async function promptManualPiModelRef(): Promise<string> {
  const provider = (
    await textPrompt({
      message: "Pi provider id",
      placeholder: "openai-codex",
      validate: (v) => {
        const value = (v ?? "").trim();
        if (value.length === 0) {
          return "Enter a supported Pi provider id (anthropic, github-copilot, google, openai, openai-codex, opencode-go, ollama, or lmstudio)";
        }
        if (value.includes(":")) return "Provider id cannot contain ':'.";
        return guidedPiProviderProblem(value);
      },
    })
  ).trim();
  const modelId = (
    await textPrompt({
      message: "Pi model id",
      placeholder: provider === "openai-codex" ? "gpt-5.6-terra" : "llama3.1:8b",
      validate: (v) =>
        (v ?? "").trim().length === 0
          ? "Enter the provider-specific model id (e.g. gpt-5.6-terra, gpt-5.6-sol, kimi-k3, llama3.1:8b)"
          : undefined,
    })
  ).trim();
  return `${provider}:${modelId}`;
}

function validateFullModelReference(value: string | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  if (trimmed.length === 0) {
    return "Enter a provider:model reference (e.g. ollama:llama3.1:8b)";
  }
  if (trimmed.includes(",")) {
    return "Enter one model reference. Add more fallbacks one at a time.";
  }
  try {
    assertConcreteWizardModelRef(trimmed);
  } catch (error) {
    return error instanceof Error ? error.message : "Enter a concrete model reference.";
  }
  return guidedModelRefProblem(trimmed);
}

function assertGuidedModelRef(model: string): void {
  const problem = guidedModelRefProblem(model);
  if (problem !== undefined) {
    throw new Error(problem);
  }
}

export function guidedModelRefProblem(model: string): string | undefined {
  let parsed;
  try {
    parsed = parseMonoRuntimeModelReference(model);
  } catch (error) {
    return error instanceof Error ? error.message : "Enter a concrete model reference.";
  }
  return guidedPiProviderProblem(parsed.provider);
}

/**
 * Build an ordered fallback chain one model at a time. Each step reuses the same
 * discovered model labels as the primary picker while hiding the selected primary
 * and any fallback already chosen. `Other…` is the explicit path for custom refs.
 */
async function promptFallbackModels(
  draft: DraftAnswers,
  candidates: readonly WizardModelCandidate[],
): Promise<void> {
  const byValue = new Map(candidates.map((candidate) => [candidate.value, candidate]));
  for (;;) {
    const selectedModels = draft.fallbacks.map((fallback) => fallback.model);
    let choice: string;
    try {
      choice = await autocomplete({
          message: `Fallback model #${draft.fallbacks.length + 1}`,
          options: fallbackModelSelectOptions(candidates, draft.model, selectedModels),
          initialValue: "__done__",
          placeholder: "Type to search all supported models…",
          maxItems: MODEL_AUTOCOMPLETE_MAX_ITEMS,
        });
    } catch (error) {
      if (!(error instanceof WizardBack) || draft.fallbacks.length === 0) throw error;
      draft.fallbacks.pop();
      continue;
    }
    if (choice === "__done__") {
      return;
    }
    const resolved = await resolveModelSelection(choice, {
      candidates,
      excludedModels: [draft.model, ...selectedModels],
      context: "fallback",
    });
    if (resolved !== draft.model && !selectedModels.includes(resolved)) {
      let effort: EffortLevel | undefined;
      try {
        effort = await promptEffortForModel(resolved, byValue.get(resolved));
      } catch (error) {
        if (error instanceof WizardBack) continue;
        throw error;
      }
      draft.fallbacks.push({ model: resolved, ...(effort === undefined ? {} : { effort }) });
    }
  }
}

/**
 * Presets seed every choice, but do not silently freeze them. A first run must
 * still choose its model, channels, tool policy, and sandbox safety posture.
 */
async function collectFromPreset(ctx: WizardRunContext, presetId: string): Promise<CollectedAnswers> {
  const preset = findPreset(presetId);
  // presetSelectOptions only offers known ids; guard defensively regardless.
  if (preset === undefined) {
    throw new WizardCancelled();
  }
  p.log.step(`Preset: ${preset.title}`);

  return await collectInteractiveFromSeed(ctx, defaultAnswers({
    ...presetAnswers(preset),
    name: humanizeAgentName(basename(ctx.cwd)),
  }));
}

/**
 * Whether a logical wizard step will actually ask the operator anything for
 * the current draft. Some runtime families make Tools and Safety informative
 * only; treating those as back-navigation destinations traps Escape in a
 * silent forward loop.
 */
function wizardStepHasInteractivePrompt(step: number, draft: DraftAnswers): boolean {
  switch (step) {
    case 0:
    case 1:
    case 2:
    case 6:
    case 9:
      return true;
    case 3:
    case 4:
      return draft.advancedRequested;
    case 5:
      return draft.advancedRequested
        && [...draft.channels, ...(draft.memory === undefined ? [] : [draft.memory])]
          .some((id) => !MANAGED_MEMORY_MODULE_IDS.has(id)
            && findModule(id)?.inputs.some((input) => input.secret !== true) === true);
    case 7:
      return safetyPolicyHasInteractivePrompt(draft);
    case 8:
      return true;
    default:
      return false;
  }
}

function safetyPolicyHasInteractivePrompt(draft: DraftAnswers): boolean {
  return isAllowAllTools(draft.allowedTools)
    || draft.allowedTools.some((tool) => SANDBOXABLE_TOOLS.has(tool));
}

function previousInteractiveWizardStep(step: number, draft: DraftAnswers): number | undefined {
  for (let candidate = step - 1; candidate >= 0; candidate -= 1) {
    if (wizardStepHasInteractivePrompt(candidate, draft)) return candidate;
  }
  return undefined;
}

/** Shared custom/preset first-run chooser; seed answers only set sensible defaults. */
async function collectInteractiveFromSeed(
  ctx: WizardRunContext,
  seed: WizardAnswers,
  options: InteractiveCollectionOptions = {},
): Promise<CollectedAnswers> {
  const draft = draftFrom(seed);
  if (options.repairState !== undefined) {
    draft.credentialStates = { ...options.repairState.credentialStates };
    // A repair session is an explicit edit of an accepted setup: keep the
    // optional steps reachable even when the original run declined the gate.
    draft.advancedRequested = true;
    draft.advancedEverAccepted = true;
  }
  const modelDiscoveryCache: { result?: ModelDiscoveryResult } = {};
  let step = options.initialStep ?? 0;
  let returnToReviewAfterStep = options.initialReturnToReviewStep;
  const finalStep = 9;
  const advanceAfter = (completedStep: number): void => {
    if (returnToReviewAfterStep === completedStep) {
      returnToReviewAfterStep = undefined;
      step = finalStep;
    } else {
      step = completedStep + 1;
    }
  };
  for (;;) {
    const snapshot = cloneDraft(draft);
    let finalizing = false;
    try {
      switch (step) {
        case 0:
          draft.name = (await textPrompt({
            message: "What should this agent be called?",
            // Keep the current answer visible and editable when Escape returns
            // here from model selection. `defaultValue` only substitutes an
            // empty submission, so Clack would otherwise render the folder-name
            // placeholder and make a preserved custom name look lost.
            initialValue: draft.name,
            placeholder: humanizeAgentName(basename(ctx.cwd)),
            validate: validateWizardAgentName,
          })).trim();
          draft.purpose = (await textPrompt({
            message: "What Role should be saved to IDENTITY.md → ## Role?",
            initialValue: draft.purpose,
            placeholder: "Help with work in this folder",
            validate: validateWizardAgentPurpose,
          })).trim();
          p.note(
            `Starting workspace: ${ctx.cwd}\n` +
            "This folder is where the agent starts working. How far it can reach beyond it depends on the tool " +
            "selection and sandbox choice you make next — this note does not restrict or grant access.",
            "Workspace and access",
          );
          advanceAfter(0);
          break;
        case 1: {
          const previousFamilies = selectedRuntimeModels(draft).map(runtimeFamily).join(",");
          await promptModelSettings(draft, ctx, modelDiscoveryCache);
          const nextFamilies = selectedRuntimeModels(draft).map(runtimeFamily).join(",");
          if (
            returnToReviewAfterStep === 1
            && (
              previousFamilies !== nextFamilies
              || !isAllowAllTools(draft.allowedTools)
            )
          ) {
            p.log.info("The runtime route changed, so tool and sandbox safety choices must be confirmed again.");
            await promptTools(draft);
            await promptSafetyPolicy(draft);
          }
          if (returnToReviewAfterStep === 1 && needsProcessJobs(draft.backgroundWork)
            && processJobsSetupProblem(selectedRuntimeModels(draft)) !== undefined) {
            await promptBackgroundWork(draft);
          }
          advanceAfter(1);
          break;
        }
        case 2: {
          // Browser-first gate: channels/memory are opt-in. The
          // gate defaults to Yes only when the seed (preset) or an already
          // accepted edit selected them.
          const addOptional = await confirm({
            message: "Add optional capabilities now? (channels, memory)",
            initialValue: draft.advancedRequested,
          });
          if (addOptional) {
            draft.advancedEverAccepted = true;
            draft.advancedRequested = true;
            step = 3;
          } else {
            // Declining keeps an already accepted selection, but it must never
            // skip mandatory consent: route through tools (6) and safety (7)
            // before review, so escaping back to this gate cannot bypass the
            // tool framing, the sandbox choice, or the
            // default-No high-risk confirmation (review finding F1).
            const retained = draft.advancedEverAccepted && hasAdvancedAnswers(draft);
            if (retained) {
              p.log.info("Keeping the optional capabilities you already selected.");
            } else if (clearAdvancedAnswers(draft)) {
              p.log.info(
                "Skipped optional capabilities for now — you can add channels or memory later " +
                "in mono-agent.config.json.",
              );
            }
            draft.advancedRequested = retained;
            step = 6;
          }
          break;
        }
        case 3: {
          const previousChannels = new Set(draft.channels);
          draft.channels = [...await multiselect({
            message: "How will you talk to this agent?",
            options: channelSelectOptions({ readyOnly: true }),
            initialValues: draft.channels,
            required: false,
          })];
          if (returnToReviewAfterStep === 3) {
            await promptModuleInputs(
              draft,
              draft.channels.filter((channel) => !previousChannels.has(channel)),
            );
            await promptTools(draft);
            await promptSafetyPolicy(draft);
          }
          advanceAfter(3);
          break;
        }
        case 4: {
          const previousMemory = draft.memory;
          const memory = await select({
            message: "Should the agent remember across conversations?",
            options: memorySelectOptions(),
            initialValue: draft.memory ?? "",
          });
          draft.memory = memory === "" ? undefined : memory;
          if (previousMemory !== draft.memory && previousMemory !== undefined) {
            delete draft.moduleInputs[previousMemory];
          }
          if (draft.memory !== undefined && MANAGED_MEMORY_MODULE_IDS.has(draft.memory)) {
            await promptManagedMemoryEmbeddingInputs(draft, ctx);
          } else if (
            returnToReviewAfterStep === 4
            && draft.memory !== undefined
            && draft.memory !== previousMemory
          ) {
            await promptModuleInputs(draft, [draft.memory]);
          }
          advanceAfter(4);
          break;
        }
        case 5:
          if (
            returnToReviewAfterStep === 5
            && draft.memory !== undefined
            && MANAGED_MEMORY_MODULE_IDS.has(draft.memory)
          ) {
            await promptManagedMemoryEmbeddingInputs(draft, ctx);
          }
          await promptModuleInputs(draft);
          advanceAfter(5);
          break;
        case 6:
          await promptTools(draft);
          if (returnToReviewAfterStep === 6) {
            await promptSafetyPolicy(draft);
          }
          advanceAfter(6);
          break;
        case 7:
          await promptSafetyPolicy(draft);
          if (returnToReviewAfterStep === 7 && needsProcessJobs(draft.backgroundWork)) {
            await promptBackgroundWork(draft);
          }
          advanceAfter(7);
          break;
        case 8:
          await promptBackgroundWork(draft);
          advanceAfter(8);
          break;
        case 9: {
          const reviewed = await confirmSummary(
            draft,
            ctx,
            options.repairState === undefined
              ? undefined
              : {
                  existing: options.repairState,
                },
          );
          if (reviewed.status === "edit") {
            // Accepting an advanced edit makes the optional path part of the
            // current run, so a later gate visit cannot drop it (O2).
            if (ADVANCED_EDIT_STEPS.has(reviewed.step)) {
              draft.advancedRequested = true;
              draft.advancedEverAccepted = true;
            }
            step = reviewed.step;
            returnToReviewAfterStep = reviewed.step === finalStep || reviewed.step === 2
              ? undefined
              : reviewed.step;
            break;
          }
          finalizing = true;
          const answers = toWizardAnswers(draft);
          const moduleSecrets = await promptRequiredModuleSecrets(
            answers,
            ctx.persistedEnv,
            options.repairState?.moduleSecrets,
          );
          return {
            answers,
            ...reviewed.providerSetup,
            moduleSecrets,
            credentialStates: { ...draft.credentialStates },
          };
        }
        default:
          throw new Error(`Unknown wizard step ${step}.`);
      }
    } catch (error) {
      restoreDraft(draft, snapshot);
      if (error instanceof WizardBack) {
        if (options.returnToCallerOnReviewBack === true) throw error;
        if (returnToReviewAfterStep === step) {
          returnToReviewAfterStep = undefined;
          step = finalStep;
          continue;
        }
        const previous = previousInteractiveWizardStep(step, draft);
        if (previous === undefined) throw error;
        // Secret/auth collection happens after the review choice. Escape there
        // returns to the review rather than discarding unrelated answers.
        step = step === finalStep && finalizing ? finalStep : previous;
        continue;
      }
      if (error instanceof WizardExitRequested) {
        if (await confirmExitSetup()) throw new WizardCancelled();
        continue;
      }
      throw error;
    }
  }
}

async function promptSafetyPolicy(draft: DraftAnswers): Promise<void> {
  const hasSandboxableTools = isAllowAllTools(draft.allowedTools)
    || draft.allowedTools.some((tool) => SANDBOXABLE_TOOLS.has(tool));
  if (hasSandboxableTools) {
    draft.sandbox = await confirm({
      message: "Install and use managed SRT for Pi shell/file/Node REPL tools? (localhost-only network; setup verifies fail-closed enforcement)",
      initialValue: true,
    });
  } else {
    draft.sandbox = false;
  }

  if (hasSandboxableTools && isAllowAllTools(draft.allowedTools) && !draft.sandbox) {
    const accepted = await confirmHighRiskUnsandboxedAccess();
    if (!accepted) {
      draft.sandbox = true;
      p.log.info("Managed SRT enabled because unsandboxed Pi allow-all access was not confirmed.");
    }
  }
}

async function promptBackgroundWork(draft: DraftAnswers): Promise<void> {
  type Choice = "shell" | "stateless" | "persistent";
  const problem = processJobsSetupProblem(selectedRuntimeModels(draft));
  if (problem !== undefined) p.note(problem, "Background jobs unavailable");
  let choices = draft.backgroundWork;
  for (;;) {
    const selected = await multiselect<Choice>({
      message: "Background work (optional; Space selects, Enter continues)",
      options: [
        ...(problem === undefined ? [{ value: "shell" as const, label: "Background process jobs", hint: "run Bash/Exec commands without waiting" }] : []),
        { value: "stateless", label: "Subagents", hint: "delegate one-off tasks with Agent" },
        ...(problem === undefined ? [{ value: "persistent" as const, label: "Background / persistent subagents", hint: "revisit Agent children with AgentManage; also enables jobs for any allowed Bash/Exec tools" }] : []),
      ],
      initialValues: [
        ...(problem === undefined && choices.shellJobs ? ["shell" as const] : []),
        ...(choices.subagents === "stateless" ? ["stateless" as const] : []),
        ...(problem === undefined && choices.subagents === "persistent" ? ["persistent" as const] : []),
      ],
      required: false,
    });
    const next: BackgroundWorkChoices = {
      shellJobs: selected.includes("shell"),
      subagents: selected.includes("persistent") ? "persistent" : selected.includes("stateless") ? "stateless" : "off",
    };
    if (!needsProcessJobs(next)) {
      draft.backgroundWork = next;
      return;
    }
    const protection = await select({
      message: "How should background work be protected? (overrides the general sandbox choice)",
      options: [
        { value: "native", label: "Use native SRT (recommended)", hint: backgroundWorkSrtSource() === "managed"
          ? "protect job state; install and verify managed SRT before writing config"
          : "protect job state; check SRT on PATH before writing config" },
        { value: "unsafe", label: "Run without SRT (unsafe; trusted host only)" },
        { value: "back", label: "Change background work selection" },
      ],
      initialValue: choices.unsafeWithoutSrt ? "unsafe" : "native",
    });
    if (protection === "native") {
      draft.backgroundWork = next;
      return;
    }
    if (protection === "unsafe") {
      p.note(BACKGROUND_WORK_UNSAFE_WARNING, "Unsafe background work");
      if (await confirm({ message: "Accept unprotected background work without SRT?", initialValue: false })) {
        draft.backgroundWork = { ...next, unsafeWithoutSrt: true };
        return;
      }
    }
    choices = next;
  }
}

async function confirmHighRiskUnsandboxedAccess(): Promise<boolean> {
  return confirm({
    message: "Proceed with high-risk unsandboxed access? The model may run shell commands or JavaScript, change files, access the web, and send through enabled channels.",
    initialValue: false,
  });
}

/** Select primary, fallbacks, and effort without touching any other answer. */
async function promptModelSettings(
  draft: DraftAnswers,
  ctx: {
    readonly piAuthPath?: string;
    readonly persistedEnv?: Readonly<Record<string, string | undefined>>;
  },
  cache: { result?: ModelDiscoveryResult } = {},
): Promise<void> {
  if (cache.result === undefined) p.log.step("Discovering supported model catalogs…");
  const discovery = cache.result ??= await discoverModelsInterruptibly({
      ...(ctx.piAuthPath === undefined ? {} : { piAuthPath: ctx.piAuthPath }),
      ...(ctx.persistedEnv === undefined ? {} : { persistedEnv: ctx.persistedEnv }),
    });
  const discoveredByValue = new Map(discovery.candidates.map((candidate) => [candidate.value, candidate]));
  p.note(formatModelDiscoveryStatus(discovery.statuses), "Model discovery");
  const previousModel = draft.model;
  const previousEffort = draft.effort;
  const providerDefault = discovery.candidates.find((candidate) => candidate.providerDefault === true);
  const initialModel = draft.model === DEFAULT_MODEL ? providerDefault?.value ?? draft.model : draft.model;
  let substep = 0;
  for (;;) {
    try {
      if (substep === 0) {
        const model = await autocomplete({
          message: "Which model?",
          options: modelSelectOptions(discovery.candidates, draft.model),
          initialValue: draft.model === DEFAULT_MODEL ? initialModel : draft.model,
          placeholder: "Type to search Pi, Codex, Claude, and local models…",
          maxItems: MODEL_AUTOCOMPLETE_MAX_ITEMS,
        });
        draft.model = await resolveModelSelection(model, { candidates: discovery.candidates, context: "primary" });
        substep = 1;
        continue;
      }
      if (substep === 1) {
        draft.effort = await promptEffortForModel(
          draft.model,
          discoveredByValue.get(draft.model),
          draft.model === previousModel ? previousEffort : undefined,
        );
        substep = 2;
        continue;
      }
      if (substep === 2) {
        draft.fallbacks = [];
        if (!await confirm({ message: "Add fallback models?", initialValue: false })) break;
        substep = 3;
        continue;
      }
      await promptFallbackModels(draft, discovery.candidates);
      break;
    } catch (error) {
      if (!(error instanceof WizardBack) || substep === 0) throw error;
      substep -= 1;
    }
  }
  draft.credentialStates = selectedCredentialStates(draft, discoveredByValue, ctx.persistedEnv);
}

function selectedCredentialStates(
  draft: Pick<DraftAnswers, "model" | "fallbacks">,
  candidates: ReadonlyMap<string, WizardModelCandidate>,
  persistedEnv: Readonly<Record<string, string | undefined>> = {},
): Record<string, ProviderCredentialState> {
  const states: Record<string, ProviderCredentialState> = {};
  for (const model of selectedRuntimeModels(draft)) {
    const key = providerCredentialKey(model);
    if (key === undefined) continue;
    const authState = candidates.get(model)?.authState;
    states[key] = authState === "verified"
      ? "verified"
      : hasDurablePiEnvironmentCredential(model, persistedEnv)
        ? "credential_detected"
        : authState === "credential_detected"
          ? "credential_detected"
          : "auth_required";
  }
  return states;
}

function providerCredentialKey(model: string): string | undefined {
  const provider = model.split(":", 1)[0];
  return provider === undefined || provider === "ollama" || provider === "lmstudio" ? undefined : provider;
}

async function promptEffortForModel(
  model: string,
  candidate?: WizardModelCandidate,
  initial?: string,
): Promise<EffortLevel | undefined> {
  const supported = candidate?.supportedEfforts ?? [];
  const options = effortSelectOptions(supported, candidate?.defaultEffort);
  const initialValue = initial !== undefined && supported.includes(initial as EffortLevel) ? initial : "";
  const effort = await select({
    message: `Reasoning effort for ${model}`,
    options,
    initialValue,
  });
  return effort === "" ? undefined : effort as EffortLevel;
}

/**
 * Prompt every non-secret input of the selected channel + memory modules and store
 * the answers into `draft.moduleInputs`. Required secrets are collected only after
 * the write confirmation so they can never appear in the plan summary.
 */
async function promptModuleInputs(
  draft: DraftAnswers,
  requestedModuleIds?: readonly string[],
): Promise<void> {
  const moduleIds = requestedModuleIds
    ?? [...draft.channels, ...(draft.memory === undefined ? [] : [draft.memory])];
  for (const id of moduleIds) {
    if (MANAGED_MEMORY_MODULE_IDS.has(id)) {
      continue;
    }
    const module = findModule(id);
    if (module === undefined) {
      continue;
    }
    for (const input of module.inputs) {
      if (input.secret === true) {
        continue;
      }
      const currentValue = draft.moduleInputs[module.id]?.[input.id];
      const answer = await textPrompt({
          message: `${module.title}: ${input.label}`,
          placeholder: input.description,
          ...(input.default === undefined ? {} : { defaultValue: input.default }),
          ...(currentValue === undefined ? {} : { initialValue: currentValue }),
          ...(input.validate === undefined ? {} : { validate: input.validate }),
        });
      const trimmed = answer.trim();
      if (trimmed.length > 0) {
        (draft.moduleInputs[module.id] ??= {})[input.id] = trimmed;
      } else {
        delete draft.moduleInputs[module.id]?.[input.id];
      }
    }
  }
}

/**
 * Collect one complete, provider-specific embedding selection for Journal or
 * BuJo. The finished bag replaces the prior provider bag as a unit so switching
 * providers cannot retain a stale endpoint, model, dimension, or auth-env name.
 */
async function promptManagedMemoryEmbeddingInputs(
  draft: DraftAnswers,
  ctx: WizardRunContext,
): Promise<void> {
  const moduleId = draft.memory;
  if (moduleId === undefined || !MANAGED_MEMORY_MODULE_IDS.has(moduleId)) return;
  const previous = draft.moduleInputs[moduleId] ?? {};
  const previousProvider = isManagedMemoryEmbeddingProvider(previous.embeddingProvider)
    ? previous.embeddingProvider
    : "ollama";
  const provider = await select<ManagedMemoryEmbeddingProvider>({
    message: `${findModule(moduleId)?.title ?? "Managed memory"}: embedding service`,
    options: [
      { value: "ollama", label: "Ollama", hint: "local /api embedding service" },
      { value: "lmstudio", label: "LM Studio", hint: "local typed model catalog + /v1/embeddings" },
    ],
    initialValue: previousProvider,
  });
  const sameProvider = provider === previousProvider;
  const endpoint = (await textPrompt({
    message: `${providerLabel(provider)} service root`,
    initialValue: sameProvider
      ? previous.embeddingEndpoint ?? DEFAULT_MEMORY_EMBEDDING_ENDPOINTS[provider]
      : DEFAULT_MEMORY_EMBEDDING_ENDPOINTS[provider],
    placeholder: DEFAULT_MEMORY_EMBEDDING_ENDPOINTS[provider],
    validate: memoryEmbeddingEndpointProblem,
  })).trim().replace(/\/+$/u, "");
  const apiKeyEnv = (await textPrompt({
    message: `${providerLabel(provider)} API-key environment variable (optional)`,
    ...(sameProvider && previous.embeddingApiKeyEnv !== undefined
      ? { initialValue: previous.embeddingApiKeyEnv }
      : {}),
    placeholder: "Leave blank for a keyless local service",
    validate: validateOptionalEmbeddingApiKeyEnv,
  })).trim();
  const apiKey = apiKeyEnv.length === 0 ? undefined : ctx.persistedEnv?.[apiKeyEnv];

  let discoveredModels: readonly string[] = [];
  try {
    discoveredModels = await discoverMemoryEmbeddingModels({
      provider,
      endpoint,
      ...(apiKey === undefined ? {} : { apiKey }),
    });
    if (discoveredModels.length === 0) {
      p.log.warn(`${providerLabel(provider)} did not report any models explicitly typed as embedding-capable.`);
    }
  } catch (error) {
    p.log.warn(`${providerLabel(provider)} embedding discovery was unavailable: ${safeErrorMessage(error)}`);
  }

  let model: string;
  if (discoveredModels.length > 0) {
    const initialModel = sameProvider && previous.embeddingModel !== undefined
      && discoveredModels.includes(previous.embeddingModel)
      ? previous.embeddingModel
      : discoveredModels[0]!;
    const selectedModel = await autocomplete<string>({
      message: `${providerLabel(provider)} embedding model`,
      options: [
        ...discoveredModels.map((value) => ({ value, label: value, hint: "typed embedding model" })),
        { value: MANUAL_EMBEDDING_MODEL, label: "Enter another model id…", hint: "manual readiness fallback" },
      ],
      initialValue: initialModel,
      placeholder: "Type to search embedding models…",
      maxItems: MODEL_AUTOCOMPLETE_MAX_ITEMS,
    });
    model = selectedModel === MANUAL_EMBEDDING_MODEL
      ? await promptManualEmbeddingModel(sameProvider ? previous.embeddingModel : undefined)
      : selectedModel;
  } else {
    model = await promptManualEmbeddingModel(sameProvider ? previous.embeddingModel : undefined);
  }

  let dimension: number | undefined;
  try {
    const result = await probeMemoryEmbeddingSelection({
      provider,
      endpoint,
      model,
      ...(apiKey === undefined ? {} : { apiKey }),
    });
    dimension = result.dimension;
    p.log.info(`${providerLabel(provider)} proved ${model} with embedding dimension ${dimension}.`);
  } catch (error) {
    p.log.warn(`${providerLabel(provider)} could not prove ${model} yet: ${safeErrorMessage(error)}`);
  }
  if (dimension === undefined) {
    const enteredDimension = await textPrompt({
      message: `${providerLabel(provider)} embedding dimension`,
      initialValue: sameProvider ? previous.embeddingDimension ?? "768" : "768",
      placeholder: "Positive integer; live readiness will verify it",
      validate: validateEmbeddingDimension,
    });
    dimension = Number(enteredDimension.trim());
  }

  draft.moduleInputs[moduleId] = {
    embeddingProvider: provider,
    embeddingEndpoint: endpoint,
    embeddingModel: model,
    embeddingDimension: String(dimension),
    ...(apiKeyEnv.length === 0 ? {} : { embeddingApiKeyEnv: apiKeyEnv }),
  };
}

async function promptManualEmbeddingModel(initialValue?: string): Promise<string> {
  return (await textPrompt({
    message: "Embedding model id",
    ...(initialValue === undefined ? {} : { initialValue }),
    placeholder: "Exact model id from the local service",
    validate: (value) => (value ?? "").trim().length > 0 ? undefined : "Enter an embedding model id.",
  })).trim();
}

function isManagedMemoryEmbeddingProvider(value: string | undefined): value is ManagedMemoryEmbeddingProvider {
  return value === "ollama" || value === "lmstudio";
}

function providerLabel(provider: ManagedMemoryEmbeddingProvider): string {
  return provider === "ollama" ? "Ollama" : "LM Studio";
}

function validateOptionalEmbeddingApiKeyEnv(value: string | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*$/u.test(trimmed)
    ? undefined
    : "Use an environment-variable name such as LM_STUDIO_API_KEY.";
}

function validateEmbeddingDimension(value: string | undefined): string | undefined {
  const parsed = Number((value ?? "").trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? undefined : "Enter a positive integer dimension.";
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown service error";
}

/** Collect only typed required secrets, masked and retained solely for this run. */
async function promptRequiredModuleSecrets(
  answers: WizardAnswers,
  persistedEnv: Readonly<Record<string, string | undefined>> = {},
  existing: Readonly<Record<string, string>> = {},
): Promise<Readonly<Record<string, string>>> {
  const plan = composeWizardPlan(answers, { dirBasename: "agent", skillsRootExists: false });
  const secrets: Record<string, string> = {};
  for (const secret of plan.secrets) {
    if (!secret.required || hasNonEmptyValue(persistedEnv[secret.envVar])) continue;
    if (hasNonEmptyValue(existing[secret.envVar])) {
      secrets[secret.envVar] = existing[secret.envVar]!;
      continue;
    }
    secrets[secret.envVar] = await passwordPrompt({
      message: `${secret.label} (${secret.envVar})`,
      validate: (value) => (value ?? "").trim().length === 0 ? "This secret is required for the selected capability." : undefined,
      clearOnError: true,
    });
  }
  return secrets;
}

function hasNonEmptyValue(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

/** Short reasons annotating each always-on tool in the framing note. */
const ALWAYS_ON_TOOL_REASONS: Readonly<Record<string, string>> = {
  MemoryRecall: "memory recall is on",
  ReadSkill: "configuration skills load on demand",
};

/** The always-on tool names annotated with their reason, e.g. `MemoryRecall (memory recall is on)`. */
function alwaysOnDisplay(alwaysOn: readonly string[]): string[] {
  return alwaysOn.map((tool) => {
    const reason = ALWAYS_ON_TOOL_REASONS[tool];
    return reason === undefined ? tool : `${tool} (${reason})`;
  });
}

/**
 * The channel-contributed send/ask tools for the enabled channels (PascalCase),
 * minus the channel-agnostic `AskUser` (surfaced on its own line). Reuses the
 * multiselect option builder so the framing note can never drift from the picker.
 */
function channelSendTools(channels: readonly string[]): string[] {
  const channelTools = new Set<string>(ADAPTER_SEND_TOOL_NAMES);
  return toolMultiselectOptions(channels)
    .map((option) => option.value)
    .filter((value) => value !== "AskUser" && channelTools.has(value));
}

/**
 * The three tool families, explained before the allow-all decision so the operator
 * knows what "Allow all" turns on and what is unaffected by the choice:
 *   1. Always on — auto-provisioned, NOT gated by this choice (e.g. MemoryRecall).
 *   2. Built-ins — file/shell/web tools.
 *   3. App tools — safe host capabilities such as bounded run inspection.
 *   4. Channel tools — the send/ask tools that came with the channels you enabled,
 *      plus AskUser (structured questions in web, Slack, or Telegram).
 */
function toolSituationFraming(draft: DraftAnswers, alwaysOn: readonly string[]): string {
  const sends = channelSendTools(draft.channels);
  const channelLine = sends.length > 0
    ? `Channel tools (from the channels you enabled): ${sends.join(", ")}, plus AskUser (structured questions in web, Slack, or Telegram).`
    : "Channel tools: AskUser (structured questions in web, Slack, or Telegram).";
  return [
    alwaysOn.length > 0
      ? `Always on (auto-provisioned, not affected by this choice): ${alwaysOnDisplay(alwaysOn).join(", ")}.`
      : "Always on (auto-provisioned): none for this setup.",
    "Built-ins: files (Read/Write/Edit/Glob/Grep), shell (Bash), JavaScript (NodeRepl), web (WebFetch/WebSearch).",
    "App tools: MemoryJournal (bounded curated chronology), Remember (durable requested facts), and History (retained text, prior tools and run outcomes via required scopes; said continuity is on by default).",
    channelLine,
    '"Allow all" lets the model run shell commands or JavaScript, read/change files, access the web, and send through enabled channels. These actions can modify data or contact people; you can turn specific tools off later via tools.disallowedTools.',
  ].join("\n");
}

/**
 * The tools step: frame the three tool families, then a single "Allow all tools?"
 * confirm (default yes → `["*"]`). Choosing "No" drops into the specific-tool
 * multiselect. Always-on tools (MemoryRecall/ReadSkill/MCP) are auto-provisioned and
 * are surfaced only for clarity — never gated by this choice.
 */
async function promptTools(draft: DraftAnswers): Promise<void> {
  const alwaysOn = alwaysOnTools(toWizardAnswers(draft));
  p.note(toolSituationFraming(draft, alwaysOn), "Tools");

  const allowAll = await confirm({
      message: "Allow all tools? (shell/JavaScript execution, file changes, web access, and enabled-channel sends)",
      initialValue: true,
    });
  if (allowAll) {
    draft.allowedTools = [ALLOW_ALL_TOOLS];
    return;
  }

  await pickSpecificTools(draft);
}

/**
 * The "choose specific tools" multiselect, pre-checking the recommended selection for
 * the current capabilities. An empty selection loops back unless the operator confirms
 * the chat-only warning. The final list is ordered by the option order so
 * `tools.allowedTools` is deterministic regardless of toggle order.
 */
async function pickSpecificTools(draft: DraftAnswers): Promise<void> {
  const options = toolMultiselectOptions(draft.channels);
  const optionOrder = new Map(options.map((option, index) => [option.value, index]));
  const recommended = recommendedToolSelection(toWizardAnswers(draft));

  for (;;) {
    const tools = await multiselect({
        message: "Which tools may the model call?",
        options,
        initialValues: [...recommended],
        required: false,
      });

    if (tools.length === 0) {
      const proceed = await confirm({
          message:
            "⚠ Zero tools selected — the agent will be chat-only (cannot read files, run commands, or send proactively). Continue?",
          initialValue: false,
        });
      if (!proceed) {
        continue;
      }
    }

    draft.allowedTools = [...tools].sort(
      (a, b) => (optionOrder.get(a) ?? 0) - (optionOrder.get(b) ?? 0),
    );
    return;
  }
}

/**
 * Render the compact plan summary and ask for the single write-time confirmation.
 * Provider modules are implementation detail (auto-added for local models), so
 * they are excluded from the user-facing capabilities line. A "no" cancels.
 */
type CreationReviewResult =
  | {
      readonly status: "create";
      readonly providerSetup: {
        readonly runProviderSetup: boolean;
        readonly providerSetupSecrets: Readonly<Record<string, string>>;
        readonly providerEnvironmentSecrets: Readonly<Record<string, string>>;
        readonly piApiKeyPersistenceByProvider: Readonly<Record<string, "secure-store" | "environment">>;
        readonly piAuthMethods: Readonly<Record<string, "oauth" | "api-key">>;
      };
    }
  | { readonly status: "edit"; readonly step: number };

interface CreationReviewOptions {
  readonly existing: SetupRepairRunContext;
}

async function confirmSummary(
  draft: DraftAnswers,
  ctx: WizardRunContext,
  options?: CreationReviewOptions,
): Promise<CreationReviewResult> {
  const answers = toWizardAnswers(draft);
  const plan = await composePlanForCwd(answers, ctx.cwd);
  const setupModelRefs = referencedSetupModelRefs(plan);
  const existingSetupModelRefs = options === undefined
    ? undefined
    : referencedSetupModelRefs(await composePlanForCwd(options.existing.answers, ctx.cwd));
  const preserveProviderSetup = options !== undefined
    && existingSetupModelRefs !== undefined
    && sameOrderedValues(setupModelRefs, existingSetupModelRefs);
  const usesOpenAI = setupModelRefs.some((model) => model.startsWith("openai:"));
  const needsOpenAIAuth = usesOpenAI && draft.credentialStates.openai !== "credential_detected";
  const piAuthMethods: Record<string, "oauth" | "api-key"> = needsOpenAIAuth
    ? { openai: preserveProviderSetup && options?.existing.piAuthMethods?.openai !== undefined
      ? options.existing.piAuthMethods.openai
      : await select({
        message: "How should OpenAI authenticate? One credential per provider; a successful login replaces the previous method.",
        options: [
          { value: "oauth", label: "Sign in with ChatGPT" },
          { value: "api-key", label: "OpenAI API key" },
        ],
      }) }
    : { ...options?.existing.piAuthMethods };
  const keepPreviousSetup = preserveProviderSetup
    && (!needsOpenAIAuth || options?.existing.piAuthMethods?.openai === piAuthMethods.openai);
  const preliminarySetupPlan = providerSetupPlan(plan, ctx, draft.credentialStates, {}, piAuthMethods);
  // Resolve destinations before the final review; collect masked values only
  // after the operator chooses Create.
  const piApiKeyPersistenceByProvider = keepPreviousSetup
    ? { ...options.existing.piApiKeyPersistenceByProvider }
    : await selectPiApiKeyPersistence(
        preliminarySetupPlan,
        options?.existing.piApiKeyPersistenceByProvider,
      );
  const setupPlan = providerSetupPlan(
    plan,
    ctx,
    draft.credentialStates,
    piApiKeyPersistenceByProvider,
    piAuthMethods,
  );
  if (usesOpenAI && !needsOpenAIAuth) {
    p.note("Existing OpenAI credential detected; it will be kept. To switch methods later, run mono-agent auth login openai --auth-method oauth|api-key.", "OpenAI authentication");
  }

  if (setupModelRefs.some((model) => /^(?:ollama|lmstudio):/u.test(model))) {
    p.note(
      "Local runtime or memory services are checked before readiness. The first load may take longer while models start.",
      "Local dependencies",
    );
  }

  const capabilities = plan.selectedModules
    .filter((module) => module.kind !== "provider")
    .map((module) => module.title);
  const identityAlreadyExists = await pathExists(join(ctx.cwd, "IDENTITY.md"));

  const creates = ["mono-agent.config.json", "IDENTITY.md", ".mono-agent/artifacts/", ".mono-agent/workspace/"];
  if (plan.envExample !== undefined) {
    creates.push(".env.example (placeholders only)");
  }
  for (const file of plan.files) {
    creates.push(file.path);
  }

  const providerEnvironmentNames = setupPlan.actions
    .filter(isProviderSetupPiApiKeyAction)
    .filter((action) => action.persistence === "environment")
    .map((action) => action.envVar);
  const moduleSecretsToCollect = plan.secrets
    .filter((secret) => secret.required && !hasNonEmptyValue(ctx.persistedEnv?.[secret.envVar]))
    .map((secret) => secret.envVar);
  const secrets = [...new Set([
    ...moduleSecretsToCollect,
    ...providerEnvironmentNames,
  ])];
  const hardenExistingDotenv = hasSensitivePersistedEnvironmentValue(ctx.persistedEnv ?? {});
  const mutableSecretFiles: string[] = [];
  if (secrets.length > 0 || hardenExistingDotenv) {
    mutableSecretFiles.push(
      secrets.length > 0 ? ".env (owner-only secret merge)" : ".env (owner-only permission hardening)",
      ".gitignore (ensure /.env is ignored)",
    );
  }
  const effectiveTools = plan.configJson.tools?.allowedTools ?? [];
  const toolsLine = isAllowAllTools(effectiveTools)
    ? "all tools"
    : effectiveTools.length > 0
      ? effectiveTools.join(", ")
      : "none (chat-only)";
  const alwaysOn = alwaysOnTools(answers);
  const runtimeRoutes = [
    { model: draft.model, effort: draft.effort },
    ...draft.fallbacks,
  ];
  const nativeSrt = plan.configJson.sandbox?.mode === "native";
  const externalSrt = nativeSrt && needsProcessJobs(draft.backgroundWork) && backgroundWorkSrtSource() === "external";
  const potentiallyBilledCalls = runtimeRoutes.filter((route) => modelRefMayBill(route.model)).length;
  const providerActions = [
    ...setupPlan.detectedModelRefs.map((modelRef) =>
      `${modelRef}: credential/sign-in detected; skip initial auth and verify with the live readiness call`,
    ),
    ...setupPlan.actions.map((action) => {
      if (isProviderSetupPiApiKeyAction(action)) {
        return action.persistence === "environment"
          ? `${action.label}: read ${action.envVar} from owner-only .env; do not write Pi auth.json`
          : `${action.label}: save credential to owner-only ${action.piAuthPath}; do not copy it to .env`;
      }
      return `${action.label}: check the current credential/service state first; if needed run ${providerSetupActionCommandLine(action)} (cwd: ${action.cwd})`;
    }),
    ...(nativeSrt
      ? [externalSrt
        ? "External SRT: check native SRT on PATH and run the functional fail-closed preflight"
        : "Managed SRT: install the pinned tool in the private user cache and run the functional fail-closed preflight"]
      : []),
  ];
  const lines = [
    `Agent:        ${draft.name}`,
    "Role target:  IDENTITY.md → ## Role",
    `Role text:    ${draft.purpose}`,
    `Role write:   ${identityAlreadyExists
      ? "Preserve the existing IDENTITY.md unchanged; the entered Role text will not be written."
      : "Create IDENTITY.md with the entered text as its ## Role body."}`,
    "Routes:",
    ...runtimeRoutes.map((route, index) =>
      `  ${index === 0 ? "Primary" : `Fallback ${index}`}: ${route.model} [${route.effort ?? "provider default"}]`,
    ),
    `${answers.backgroundWork === undefined ? "Capabilities" : "Other capabilities"}: ${capabilities.length > 0 ? capabilities.join(", ") : "none"}`,
    `Tools:        ${toolsLine}`,
    `${externalSrt ? "External" : "Managed"} SRT:  ${nativeSrt ? "enabled" : "disabled"}`,
    `Background work: ${backgroundWorkSummary(draft.backgroundWork, effectiveTools)}`,
    ...(draft.backgroundWork.unsafeWithoutSrt ? [BACKGROUND_WORK_UNSAFE_WARNING] : []),
    ...(alwaysOn.length > 0 ? [`Always on:    ${alwaysOnDisplay(alwaysOn).join(", ")}`] : []),
    `Readiness:    ${runtimeRoutes.length} real model call(s), one per selected route; ${potentiallyBilledCalls} potentially billed`,
    "Browser:      after setup, run mono-agent web run --loopback and open http://127.0.0.1:5050 in a second terminal",
    `Verify refs:  ${setupModelRefs.join(", ")}`,
    `Provider actions: ${providerActions.length > 0 ? providerActions.join("\n  ") : "none"}`,
    `Creates if missing (preserves existing scaffold paths): ${creates.join(", ")}`,
    ...(mutableSecretFiles.length > 0
      ? [`May create or update: ${mutableSecretFiles.join(", ")}`]
      : []),
    `Secret persistence: ${secrets.length > 0
      ? `${secrets.join(", ")} -> owner-only .env merge (values hidden)`
      : hardenExistingDotenv
        ? "existing sensitive .env -> owner-only permission/ignore hardening (values unchanged)"
        : "none"}`,
    ...(Object.values(piApiKeyPersistenceByProvider).some((value) => value === "secure-store")
      ? ["Pi credential persistence: selected keys -> owner-only Pi auth.json (values hidden; not copied to .env)"]
      : []),
    ...(secrets.length > 0 || hardenExistingDotenv
      ? [`Secret files: .env (${secrets.length > 0 ? "owner-only merge" : "owner-only hardening"}), .gitignore (ensure /.env is ignored)`]
      : []),
  ];
  p.note(lines.join("\n"), "Creation review");

  const choice = await select({
    message: `Create “${draft.name}”?`,
    options: creationReviewOptions({
      setupRequired:
        (keepPreviousSetup
          ? options.existing.runProviderSetup
          : setupPlan.actions.length > 0) || nativeSrt,
    }),
    initialValue: "create",
  });
  if (choice === "cancel") {
    throw new WizardCancelled();
  }
  if (choice === "edit") {
    try {
      const step = await select({
        message: "What would you like to edit?",
        options: [
          { value: "0", label: "Agent name and Role" },
          { value: "1", label: "Models and efforts" },
          ...(draft.advancedRequested
            ? [
                { value: "3", label: "Channels" },
                { value: "4", label: "Memory" },
                { value: "5", label: "Capability details" },
              ]
            : [{ value: "2", label: "Add optional capabilities (channels, memory)" }]),
          { value: "6", label: "Tools" },
          { value: "7", label: "Route safety and sandbox" },
          { value: "8", label: "Background work" },
          { value: "9", label: "Return to review" },
        ],
        initialValue: "1",
      });
      return { status: "edit", step: Number(step) };
    } catch (error) {
      if (error instanceof WizardBack) {
        if (options !== undefined) throw error;
        return { status: "edit", step: 9 };
      }
      throw error;
    }
  }
  if (keepPreviousSetup) {
    return {
      status: "create",
      providerSetup: {
        runProviderSetup: options.existing.runProviderSetup,
        providerSetupSecrets: { ...options.existing.providerSetupSecrets },
        providerEnvironmentSecrets: { ...options.existing.providerEnvironmentSecrets },
        piApiKeyPersistenceByProvider: { ...options.existing.piApiKeyPersistenceByProvider },
        piAuthMethods: { ...options.existing.piAuthMethods },
      },
    };
  }
  let providerSetup;
  try {
    providerSetup = {
      ...await collectProviderSetup(
        setupPlan,
        setupPlan.actions.length > 0,
        piApiKeyPersistenceByProvider,
        options?.existing.providerSetupSecrets,
        options?.existing.providerEnvironmentSecrets,
      ),
      piAuthMethods,
    };
  } catch (error) {
    if (error instanceof WizardBack) {
      if (options !== undefined) throw error;
      return { status: "edit", step: 9 };
    }
    throw error;
  }
  return {
    status: "create",
    providerSetup,
  };
}

function selectedRuntimeModels(draft: Pick<DraftAnswers, "model" | "fallbacks">): string[] {
  return [draft.model, ...draft.fallbacks.map((fallback) => fallback.model)];
}

function sameOrderedValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function runtimeFamily(model: string): string {
  return model.split(":", 1)[0] ?? model;
}

function modelRefMayBill(model: string): boolean {
  return !/^(?:ollama|lmstudio):/u.test(model);
}

/** Build a plan using the destination-derived context for honest review/setup. */
async function composePlanForCwd(answers: WizardAnswers, cwd: string): Promise<WizardPlan> {
  return composeWizardPlan(answers, {
    dirBasename: basename(cwd),
    skillsRootExists: await pathExists(join(cwd, "skills")),
  });
}

type PlannedProviderSetup = ReturnType<typeof planProviderSetup>;

function providerSetupPlan(
  plan: WizardPlan,
  ctx: { readonly cwd: string; readonly piAuthPath?: string },
  credentialStates: Readonly<Record<string, ProviderCredentialState>> = {},
  piApiKeyPersistenceByProvider: Readonly<Record<string, "secure-store" | "environment">> = {},
  piAuthMethods: Readonly<Record<string, "oauth" | "api-key">> = {},
): PlannedProviderSetup {
  const modelRefs = referencedSetupModelRefs(plan);
  const configuredPiAuthPath = typeof plan.configJson.providers?.piAuthPath === "string"
    ? plan.configJson.providers.piAuthPath
    : undefined;
  const piAuthPath = ctx.piAuthPath ?? configuredPiAuthPath;
  return planProviderSetup({
    modelRefs,
    cwd: ctx.cwd,
    credentialStates,
    piApiKeyPersistenceByProvider,
    piAuthMethods,
    ...(piAuthPath === undefined ? {} : { piAuthPath }),
  });
}

async function collectProviderSetup(
  setupPlan: PlannedProviderSetup,
  runProviderSetup: boolean,
  selectedPersistence?: Readonly<Record<string, "secure-store" | "environment">>,
  existingSetupSecrets: Readonly<Record<string, string>> = {},
  existingEnvironmentSecrets: Readonly<Record<string, string>> = {},
): Promise<{
  readonly runProviderSetup: boolean;
  readonly providerSetupSecrets: Readonly<Record<string, string>>;
  readonly providerEnvironmentSecrets: Readonly<Record<string, string>>;
  readonly piApiKeyPersistenceByProvider: Readonly<Record<string, "secure-store" | "environment">>;
}> {
  const providerSetupSecrets: Record<string, string> = {};
  const providerEnvironmentSecrets: Record<string, string> = {};
  if (!runProviderSetup) {
    return {
      runProviderSetup: false,
      providerSetupSecrets,
      providerEnvironmentSecrets,
      piApiKeyPersistenceByProvider: { ...(selectedPersistence ?? {}) },
    };
  }
  const piApiKeyPersistenceByProvider = { ...(selectedPersistence ?? {}) };
  for (const action of setupPlan.actions) {
    if (!isProviderSetupPiApiKeyAction(action)) continue;
    if (action.persistence === "environment") {
      if (hasNonEmptyValue(existingEnvironmentSecrets[action.envVar])) {
        providerEnvironmentSecrets[action.envVar] = existingEnvironmentSecrets[action.envVar]!;
        continue;
      }
      providerEnvironmentSecrets[action.envVar] = await passwordPrompt({
        message: `${action.label} (${action.envVar}, saved to owner-only .env)`,
        validate: (value) => (value ?? "").trim().length === 0 ? "API key is required." : undefined,
        clearOnError: true,
      });
      continue;
    }
    if (hasNonEmptyValue(existingSetupSecrets[action.id])) {
      providerSetupSecrets[action.id] = existingSetupSecrets[action.id]!;
      continue;
    }
    providerSetupSecrets[action.id] = await passwordPrompt({
      message: `${action.label} (${action.envVar})`,
      validate: (value) => (value ?? "").trim().length === 0 ? "API key is required." : undefined,
      clearOnError: true,
    });
  }
  return { runProviderSetup, providerSetupSecrets, providerEnvironmentSecrets, piApiKeyPersistenceByProvider };
}

async function selectPiApiKeyPersistence(
  setupPlan: PlannedProviderSetup,
  existing: Readonly<Record<string, "secure-store" | "environment">> = {},
): Promise<Record<string, "secure-store" | "environment">> {
  const selected: Record<string, "secure-store" | "environment"> = {};
  for (const action of setupPlan.actions) {
    if (!isProviderSetupPiApiKeyAction(action)) continue;
    const label = action.label.replace(/ \((?:secure store|environment)\)$/u, "");
    const existingSelection = existing[action.provider];
    selected[action.provider] = existingSelection ?? await select({
      message: `Where should ${label} store ${action.envVar}?`,
      options: [
        { value: "secure-store", label: "Store securely in Pi auth.json", hint: "owner-only Pi credential store" },
        { value: "environment", label: "Use environment variable", hint: `owner-only .env (${action.envVar})` },
      ],
      initialValue: "secure-store",
    });
  }
  return selected;
}


/** Seed a mutable draft from immutable answers (defaults or a preset). */
function draftFrom(answers: WizardAnswers): DraftAnswers {
  const moduleInputs: Record<string, Record<string, string>> = {};
  for (const [moduleId, values] of Object.entries(answers.moduleInputs)) {
    const bag: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) {
        bag[key] = value;
      }
    }
    moduleInputs[moduleId] = bag;
  }
  return {
    name: answers.name?.trim() || "Mono Agent",
    purpose: answers.purpose?.trim() || "Help the operator work effectively in this folder.",
    model: answers.model,
    fallbacks: effectiveFallbacks(answers).map((fallback) => ({ ...fallback })),
    effort: answers.effort,
    credentialStates: {},
    channels: [...answers.channels],
    memory: answers.memory,
    sandbox: answers.sandbox,
    backgroundWork: answers.backgroundWork ?? NO_BACKGROUND_WORK,
    allowedTools: [...answers.allowedTools],
    moduleInputs,
    // A preset/seed that already selects optional capabilities opens the gate
    // at Yes; the operator can still decline it while nothing was accepted.
    advancedRequested: answers.channels.length > 0
      || answers.memory !== undefined,
    advancedEverAccepted: false,
  };
}

/**
 * Freeze a draft back into {@link WizardAnswers}. `memory` is omitted entirely when
 * undefined (exactOptionalPropertyTypes: an optional key must be absent, not
 * `undefined`).
 */
function toWizardAnswers(draft: DraftAnswers): WizardAnswers {
  for (const modelRef of selectedRuntimeModels(draft)) {
    assertConcreteWizardModelRef(modelRef);
  }
  return {
    name: draft.name,
    purpose: draft.purpose,
    model: draft.model,
    fallbacks: draft.fallbacks.map((fallback) => ({ ...fallback })),
    ...(draft.effort === undefined ? {} : { effort: draft.effort }),
    channels: [...draft.channels],
    ...(draft.memory === undefined ? {} : { memory: draft.memory }),
    sandbox: draft.sandbox,
    ...(!needsProcessJobs(draft.backgroundWork) && draft.backgroundWork.subagents === "off"
      ? {} : { backgroundWork: draft.backgroundWork }),
    allowedTools: [...draft.allowedTools],
    moduleInputs: draft.moduleInputs,
  };
}

function cloneDraft(draft: DraftAnswers): DraftAnswers {
  return {
    ...draft,
    fallbacks: draft.fallbacks.map((fallback) => ({ ...fallback })),
    channels: [...draft.channels],
    allowedTools: [...draft.allowedTools],
    moduleInputs: Object.fromEntries(
      Object.entries(draft.moduleInputs).map(([id, values]) => [id, { ...values }]),
    ),
  };
}

function restoreDraft(target: DraftAnswers, source: DraftAnswers): void {
  Object.assign(target, cloneDraft(source));
}

/** A second Esc/Ctrl-C while this default-No prompt is open exits cleanly. */
async function confirmExitSetup(): Promise<boolean> {
  const answer = await p.confirm({ message: "Exit setup?", initialValue: false });
  return p.isCancel(answer) ? true : answer;
}

/** True when `path` exists (a local mirror of the CLI's private helper). */
async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

import { ANTIGRAVITY_EFFORT_ORDER, antigravityChoiceEfforts, antigravityChoiceModel, antigravityModelVariant, antigravityVariantId } from "./antigravity.js";

import { SUBAGENT_AGENT_DEFAULT } from "./subagent-presentation.js";

/** A role's closed, ordered approval set, with a bound native default if selected. No provider or MCP credentials. */
export interface SubagentChoicePolicy {
  readonly choices: readonly (
    | { readonly name: string; readonly source: "native"; readonly model: { readonly provider: string; readonly model: string; readonly reference: string }; readonly context1M?: boolean }
    | { readonly name: string; readonly source: "antigravity-cli"; readonly model: string; readonly efforts?: Readonly<Record<string, string>> }
  )[];
  readonly defaultModel: string;
  readonly effort?: string;
  readonly shareWithAntigravity?: true;
  readonly antigravityMode?: "auto" | "accept-edits" | "read-only" | "skip-permissions";
}

/** Canonical target is a native reference or one exact ACP model ID. */
export interface SubagentChoiceRoute {
  readonly alias: string;
  readonly source: "native" | "antigravity-cli";
  readonly target: string;
  readonly effort?: string;
}

/** Re-derive an admitted route; the configured default is selected by omission, not by accepting its marker as input. */
export function subagentChoiceInputForRoute(route: SubagentChoiceRoute): { model: string | undefined; effort: string | undefined } {
  return { model: route.alias === SUBAGENT_AGENT_DEFAULT ? undefined : route.alias, effort: route.effort };
}

/** Resolve against the original grant, then require exactly the same named
 * target under today's policy. A model change resets effort; omission on a
 * continuation is not permission to retarget an unavailable route. */
export function resolveSubagentChoice(policy: SubagentChoicePolicy, input: {
  readonly current?: SubagentChoicePolicy | undefined;
  readonly active?: SubagentChoiceRoute | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
} = {}): SubagentChoiceRoute {
  if (input.model === SUBAGENT_AGENT_DEFAULT) throw new Error("Omit model to use the role default on a new start; the agent default is not an alias.");
  const active = input.active;
  const alias = input.model ?? active?.alias ?? policy.defaultModel;
  let choice = policy.choices.find((entry) => entry.name === alias);
  if (!choice) throw new Error("This role does not approve that saved model alias.");
  const same = active?.alias === alias;
  const preferred = input.effort ?? (same ? active?.effort : policy.effort);
  const explicit = input.effort !== undefined;
  let effort = preferred;
  let target: string;
  if (choice.source === "native") {
    target = choice.model.reference;
  } else {
    if (!policy.shareWithAntigravity || !policy.antigravityMode) throw new Error("This role is missing operator consent for Antigravity CLI.");
    const supported = antigravityChoiceEfforts(choice) ?? ANTIGRAVITY_EFFORT_ORDER;
    if (preferred !== undefined && !supported.includes(preferred)) {
      const variant = !choice.efforts && antigravityModelVariant(choice.model);
      const sibling = variant && input.model === undefined && explicit ? antigravityVariantId(variant.family, preferred) : undefined;
      const next = sibling && policy.choices.find((entry) => entry.source === "antigravity-cli" && !entry.efforts && entry.model === sibling);
      if (next && next.source === "antigravity-cli") choice = next;
      else if (explicit || same) throw new Error("The requested effort is not approved for that model.");
      else effort = undefined;
    }
    effort ??= antigravityChoiceEfforts(choice)?.[0];
    const id = antigravityChoiceModel(choice, effort);
    if (!id) throw new Error("The selected effort has no approved Antigravity CLI ID.");
    target = id;
  }
  const selected: SubagentChoiceRoute = { alias: choice.name, source: choice.source, target, ...(effort === undefined ? {} : { effort }) };
  if (same && !explicit && (active?.target !== target || active?.source !== choice.source || active.effort !== effort)) {
    throw new Error("The active route changed; close the instance and start another.");
  }
  const current = input.current;
  if (current) {
    // Crossing authorizes disclosure from the prior route as well as dispatch
    // to the next one. A removed or remapped prior alias cannot export context.
    if (active && active.source !== selected.source) {
      const prior = resolveSubagentChoice(policy, { current, ...subagentChoiceInputForRoute(active) });
      if (prior.source !== active.source || prior.alias !== active.alias || prior.target !== active.target || prior.effort !== active.effort) {
        throw new Error("The active route changed; close the instance and start another.");
      }
    }
    const approved = current.choices.find((entry) => entry.name === choice.name);
    const unchanged = approved && (approved.source === "native" && choice.source === "native"
      ? approved.model.reference === target && approved.context1M === choice.context1M
      : approved.source === "antigravity-cli" && choice.source === "antigravity-cli" && approved.model === choice.model
        && !!approved.efforts === !!choice.efforts && antigravityChoiceModel(approved, effort) === target);
    if (!unchanged || current.defaultModel !== policy.defaultModel || current.effort !== policy.effort
      || current.shareWithAntigravity !== policy.shareWithAntigravity || current.antigravityMode !== policy.antigravityMode) {
      throw new Error("Model grant or role defaults changed; close the instance and start another.");
    }
  }
  return selected;
}

/** Host-only admission data. Never tool inputs, job metadata or assistant content. */
export interface SubagentChoicePin {
  readonly folder: string;
  readonly device: string;
  readonly inode: string;
  readonly grant: string;
}
export interface SubagentChoiceAdmission {
  readonly pin: SubagentChoicePin;
  readonly selected: SubagentChoiceRoute;
  readonly requestedModel?: string;
  readonly requestedEffort?: string;
  readonly expected?: { readonly incarnation: string; readonly sessionId: string; readonly turns: number };
  readonly handoff?: { readonly from: string; readonly digest: string };
}

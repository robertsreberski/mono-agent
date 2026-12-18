import { isDeepStrictEqual } from "node:util";
import { ANTIGRAVITY_EFFORT_ORDER, antigravityDisplayModel, antigravityChoiceEfforts, antigravityChoiceModel, antigravityModelVariant, antigravityVariantId } from "./antigravity.js";
import { SUBAGENT_EFFORT_LEVELS, type SubagentGrant, type SubagentModel, type SubagentRoute } from "./subagent-routes.js";

type Native = Extract<SubagentRoute, { harness: "native" }>;
export interface SubagentSelection {
  readonly current?: SubagentGrant | undefined;
  readonly active?: SubagentRoute | undefined;
  readonly parent?: Pick<Native, "model" | "context1M"> & { effort?: string | undefined };
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

function revoked(): never {
  throw new Error("This role or its model grant changed; close the instance and start another.");
}

/** Never re-expand a retained inventory. A removed or remapped prior route may not export context. */
function approved(grant: SubagentGrant, current: SubagentGrant, alias: string): SubagentModel {
  const entry = grant.models.find((m) => m.name === alias);
  if (!entry) throw new Error("This role does not approve that saved model alias.");
  const now = current.models.find((m) => m.name === alias);
  if (!now || !isDeepStrictEqual({ ...entry, label: undefined }, { ...now, label: undefined })) revoked();
  return entry;
}

export function selectionForRoute(route: SubagentRoute): SubagentSelection {
  return { model: route.alias, effort: route.effort, ...(route.harness === "native" && !route.alias ? { parent: route } : {}) };
}

/** Single resolver for new starts, continuations, host dispatch and durable session validation. */
export function resolveSubagentRoute(grant: SubagentGrant, input: SubagentSelection = {}): SubagentRoute {
  const { active, current = grant } = input;
  if (!isDeepStrictEqual(grant.default, current.default) || grant.effort !== current.effort
    || grant.access !== current.access || !isDeepStrictEqual(grant.native, current.native)) revoked();
  if (grant.default.alias) approved(grant, current, grant.default.alias);
  if (active && !isDeepStrictEqual(active, resolveSubagentRoute(grant, { ...selectionForRoute(active), current }))) revoked();
  const alias = input.model ?? (active ? active.alias : grant.default.alias);
  const same = active !== undefined && active.alias === alias;
  const preferred = input.effort ?? (same ? active.effort : grant.effort ?? (alias ? undefined : input.parent?.effort));
  const effort = SUBAGENT_EFFORT_LEVELS.find((level) => level === preferred);
  if (preferred !== undefined && !effort) throw new Error("Unknown subagent effort.");
  const entry = alias === undefined ? undefined : approved(grant, current, alias);
  if (!entry || entry.harness === "native") {
    const target = entry ?? (active?.harness === "native" && !active.alias ? active : input.parent);
    if (!grant.native || !target?.model?.reference) throw new Error("The authorized native parent model is unavailable.");
    return { harness: "native", model: target.model, context1M: target.context1M,
      ...(entry ? { origin: "alias", alias: entry.name } as const : { origin: "parent" } as const), ...(effort ? { effort } : {}) };
  }
  let selected = entry;
  const levels = antigravityChoiceEfforts(entry);
  let wanted = effort;
  if (wanted && !(levels ?? ANTIGRAVITY_EFFORT_ORDER).some((level) => level === wanted)) {
    // An effort-only retarget may use a separately approved exact sibling, never a derived approval.
    const variant = !entry.efforts && antigravityModelVariant(entry.model);
    const id = variant && input.model === undefined && input.effort ? antigravityVariantId(variant.family, wanted) : undefined;
    const sibling = id && grant.models.find((m) => m.harness === "antigravity-cli" && !m.efforts && m.model === id);
    if (sibling && sibling.harness === "antigravity-cli") {
      approved(grant, current, sibling.name);
      selected = sibling;
    } else if (input.effort || same) throw new Error("The requested effort is not approved for that model.");
    else wanted = undefined;
  }
  const level = ANTIGRAVITY_EFFORT_ORDER.find((item) => item === (wanted ?? levels?.[0]));
  const exactId = antigravityChoiceModel(selected, level);
  if (!exactId) throw new Error("The selected effort has no approved Antigravity CLI ID.");
  return { harness: "antigravity-cli", alias: selected.name, model: selected.efforts ? selected.model : antigravityDisplayModel(exactId), exactId, ...(level ? { effort: level } : {}) };
}

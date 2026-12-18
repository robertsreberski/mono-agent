/**
 * Antigravity CLI model IDs that carry their reasoning effort in the name.
 * Each family and its efforts were verified with agy 1.5.32 (ACP):
 * the ACP thought level must match the ID's own effort, so changing only the effort
 * means choosing the sibling ID. Exact IDs only, never prefix matching.
 */
const VARIANT_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
};

/** An exact Antigravity CLI model ID listed in ACP. */
export const ANTIGRAVITY_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** The verified family and effort a model ID names, or undefined for any other ID. */
export function antigravityModelVariant(id: string): { readonly family: string; readonly effort: string } | undefined {
  for (const [family, efforts] of Object.entries(VARIANT_FAMILIES)) {
    for (const effort of efforts) if (id === `${family}-${effort}`) return { family, effort };
  }
  return undefined;
}

/** The sibling ID of a verified family at another effort, or undefined when the family has none. */
export function antigravityVariantId(family: string, effort: string): string | undefined {
  return VARIANT_FAMILIES[family]?.includes(effort) === true ? `${family}-${effort}` : undefined;
}

/** Recognized Antigravity efforts, lowest first. */
export const ANTIGRAVITY_EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type AntigravityEffort = typeof ANTIGRAVITY_EFFORT_ORDER[number];

/**
 * One approved Antigravity CLI model as configured: an exact ID, or a model
 * (`model` names it) that agy lists at several efforts, with the exact ID
 * that runs each (`efforts`). The efforts are what the model supports; a
 * profile or call picks one.
 */
export interface AntigravityChoiceShape {
  readonly model: string;
  readonly efforts?: Readonly<Record<string, string>>;
}

const ordered = (efforts: Readonly<Record<string, string>>) => ANTIGRAVITY_EFFORT_ORDER.filter((effort) => Object.hasOwn(efforts, effort));

/** Whether a choice approves this exact model ID: its own ID, or the ID of one of its supported efforts. */
export function antigravityChoiceAllows(choice: AntigravityChoiceShape, id: string | undefined): boolean {
  if (id === undefined) return false;
  return choice.efforts === undefined ? id === choice.model : Object.values(choice.efforts).includes(id);
}

/** The efforts a choice supports: its listed ones, a verified effort ID's own, or undefined when unknown. */
export function antigravityChoiceEfforts(choice: AntigravityChoiceShape): readonly string[] | undefined {
  if (choice.efforts !== undefined) return ordered(choice.efforts);
  const variant = antigravityModelVariant(choice.model);
  return variant === undefined ? undefined : [variant.effort];
}

/** The exact ID a choice runs at an effort (default: its lowest supported one), or undefined when it doesn't support that effort. */
export function antigravityChoiceModel(choice: AntigravityChoiceShape, effort?: string): string | undefined {
  if (choice.efforts === undefined) return choice.model;
  const chosen = effort ?? ordered(choice.efforts)[0];
  return chosen !== undefined && Object.hasOwn(choice.efforts, chosen) ? choice.efforts[chosen] : undefined;
}

/** The effort an exact ID runs at: from the approved choice that maps it, else a verified effort ID's own. */
export function antigravityEffortOf(choices: readonly AntigravityChoiceShape[] | undefined, id: string): string | undefined {
  const mapped = choices?.find((choice) => choice.efforts !== undefined && antigravityChoiceAllows(choice, id));
  if (mapped !== undefined) return Object.entries(mapped.efforts!).find(([, exact]) => exact === id)?.[0];
  return antigravityModelVariant(id)?.effort;
}

/** The model a person reads for an exact ID: the approved model that maps it, a verified family, else the ID itself. */
export function antigravityDisplayModel(id: string, choices?: readonly AntigravityChoiceShape[]): string {
  return choices?.find((choice) => choice.efforts !== undefined && antigravityChoiceAllows(choice, id))?.model ?? antigravityModelVariant(id)?.family ?? id;
}

/** One model ACP lists: an exact ID, or one model listed at several efforts with each effort's exact ID. */
export interface AntigravityListedModel {
  readonly model: string;
  readonly label?: string;
  readonly efforts?: Readonly<Record<string, string>>;
}

const EFFORT_SUFFIX = new RegExp(`^(.+)-(${ANTIGRAVITY_EFFORT_ORDER.join("|")})$`, "u");
const EFFORT_LABEL = new RegExp(`^(.+?)\\s*\\((${ANTIGRAVITY_EFFORT_ORDER.join("|")})\\)$`, "iu");

/**
 * Lists each model once. Rows are grouped into one model with efforts only on
 * unambiguous evidence: a verified family's exact IDs, or IDs ending in an
 * effort whose labels name the same model and that same effort. A base ID
 * also listed on its own, a repeated effort, or a lone unverified row stays
 * as exact, ungrouped models.
 */
export function groupAntigravityModels(rows: readonly { readonly id: string; readonly label?: string }[]): AntigravityListedModel[] {
  const ids = new Set(rows.map((row) => row.id));
  const evidence = rows.map((row) => {
    const variant = antigravityModelVariant(row.id);
    if (variant !== undefined) return { base: variant.family, effort: variant.effort, label: row.label?.match(EFFORT_LABEL)?.[1]?.trim(), verified: true };
    const id = row.id.match(EFFORT_SUFFIX);
    const label = row.label?.match(EFFORT_LABEL);
    if (id === null || label === undefined || label === null || label[2]!.toLowerCase() !== id[2]) return undefined;
    return { base: id[1]!, effort: id[2]!, label: label[1]!.trim(), verified: false };
  });
  const groups = new Map<string, number[]>();
  evidence.forEach((entry, index) => { if (entry !== undefined) groups.set(entry.base, [...(groups.get(entry.base) ?? []), index]); });
  const grouped = new Map<string, AntigravityListedModel>();
  for (const [base, members] of groups) {
    const items = members.map((index) => evidence[index]!);
    const efforts = items.map((item) => item.effort);
    const labels = new Set(items.flatMap((item) => item.label === undefined ? [] : [item.label]));
    const verified = items.every((item) => item.verified);
    if (ids.has(base) || new Set(efforts).size !== efforts.length || labels.size > 1 || (!verified && (members.length < 2 || items.some((item) => item.verified)))) continue;
    const label = [...labels][0];
    grouped.set(base, { model: base, ...(label === undefined ? {} : { label }), efforts: Object.fromEntries(ANTIGRAVITY_EFFORT_ORDER.flatMap((effort) => {
      const index = members.find((member) => evidence[member]!.effort === effort);
      return index === undefined ? [] : [[effort, rows[index]!.id]];
    })) });
  }
  const out: AntigravityListedModel[] = [];
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const group = evidence[index] === undefined ? undefined : grouped.get(evidence[index]!.base);
    if (group !== undefined) { if (!seen.has(group.model)) { seen.add(group.model); out.push(group); } return; }
    out.push({ model: row.id, ...(row.label === undefined ? {} : { label: row.label }) });
  });
  return out;
}

/**
 * Antigravity CLI model IDs that carry their reasoning effort in the name.
 * Each family and its efforts were verified with agy 1.5.32 (`agy models`):
 * `--effort` must match the ID's own effort, so changing only the effort
 * means choosing the sibling ID. Exact IDs only, never prefix matching.
 */
const VARIANT_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
};

/** An exact Antigravity CLI model ID as `agy --model` takes it. */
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

/** Presentation only. Produced by host admission for a single delegation,
 * never reconstructed from a label or a model-authored tool parameter. */
export interface SubagentRoleTurn {
  readonly alias: string;
  readonly source: "native" | "antigravity-cli";
  /** Planned session boundary. Not evidence of delivery or execution. */
  readonly fresh: boolean;
}

export function isSubagentRoleTurn(value: unknown): value is SubagentRoleTurn {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3
    || !("alias" in value && "source" in value && "fresh" in value)) return false;
  return ["alias", "source", "fresh"].every((key) => Object.hasOwn(value, key))
    && typeof value.alias === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(value.alias)
    && (value.source === "native" || value.source === "antigravity-cli") && typeof value.fresh === "boolean";
}

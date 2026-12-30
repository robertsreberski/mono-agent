// Browser-safe entry point: use the same inventory and effort vocabulary as admission.
export * from "./subagent-routes.js";
export { SUBAGENT_NATIVE_TOOLS } from "./subagent-tools.js";
export {
  ANTIGRAVITY_EFFORT_ORDER, ANTIGRAVITY_MODEL_ID, antigravityChoiceEfforts, antigravityDisplayModel,
  antigravityModelVariant, antigravityVariantId, groupAntigravityModels, type AntigravityEffort,
} from "./antigravity.js";

/** Display names for common cards, never tool invocation or permission evidence.
 * Unknown native tools and historical labels remain readable as generic steps. */
export const SUBAGENT_STEP_NAMES = ["Read", "Grep", "Edit", "Bash", "WebFetch", "Activity"] as const;
export type SubagentStepName = typeof SUBAGENT_STEP_NAMES[number];

/** Cumulative display snapshot. The anchor counts starts, not completions. */
export interface SubagentThought {
  readonly id: string;
  readonly afterTools: number;
  readonly revision: number;
  readonly text: string;
  readonly status: "running" | "complete";
}

export function isSubagentThought(value: unknown): value is SubagentThought {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 5) return false;
  const { id, afterTools, revision, text, status } = value as Partial<SubagentThought>;
  const encoder = new TextEncoder();
  return ["id", "afterTools", "revision", "text", "status"].every((key) => Object.hasOwn(value, key))
    && typeof id === "string" && !!id.trim() && encoder.encode(id).length <= 256
    && Number.isSafeInteger(afterTools) && afterTools! >= 0 && Number.isSafeInteger(revision) && revision! > 0
    && (status === "running" || status === "complete")
    && typeof text === "string" && !!text.trim() && encoder.encode(text).length <= 8_000;
}

/** A bounded operator step; merge completion by id. */
export interface SubagentStep {
  readonly id: string;
  readonly toolName: string;
  /** Redacted, at most 1,024 UTF-8 bytes. */
  readonly argsSummary?: string;
  /** Web presentation only, at most 2,000 UTF-8 bytes. Never a durable job field. */
  readonly resultPreview?: string;
  /** Redacted before/after excerpt from an edit, at most 1,024 UTF-8 bytes. Never inferred from prose. */
  readonly diffExcerpt?: string;
  readonly workdir?: string;
  readonly status: "running" | "complete" | "failed";
  readonly executionMs?: number;
}

/** Presentation only. Produced by host admission for a single delegation,
 * never reconstructed from a label or a model-authored tool parameter. */
export interface SubagentRoleTurn {
  /** @pattern ^[a-z0-9][a-z0-9-]{0,39}$ */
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

/** Filter the operator copy only, never the tool call or receipt the parent
 * model needs. Old history can also contain JSON text, a JSON string inside
 * JSON, or just a truncated head. Keep unrelated `from` fields and prose. */
const receipt = /(^|\n|")switchStamp: (?:[a-f0-9]{64}|[a-f0-9]{1,63}(?=…|$|\.\.\.|\n\[truncated))(?:\r?\n|(?:\\{1,7}r)?\\{1,7}n)?/gu;
const member = /"(?:switchStamp|handoffDigest)(\\{0,7}"\s*:\s*\\{0,7}")(?:[a-f0-9]{64}|[a-f0-9]{1,63}(?=…|$|\.\.\.|\n\[truncated))/gu;
const transfer = /"(?:decisions|remaining|completed)\\{0,7}"\s*:\s*\[|"from\\{0,7}"\s*:\s*\\{0,7}"(?:[a-f0-9]{64}|[a-f0-9]{1,63}(?=…|$|\.\.\.|\n\[truncated))/u;

/** First matching close at this JSON escape level. Backslashes are consumed
 * once. An unmatched object owns the rest of the (possibly cut-off) text. */
function endOfObject(text: string, start: number, level: number): number {
  let depth = 1, quoted = false, slashes = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") { slashes++; continue; }
    if (c === '"' && slashes % (2 * level + 2) === level) quoted = !quoted;
    if (!quoted && !slashes && c === "{") depth++;
    if (!quoted && !slashes && c === "}" && --depth === 0) return i + 1;
    slashes = 0;
  }
  return text.length;
}

// A receipt may itself be serialized inside another result. Handle a whole
// encoded argument object, including its sibling task in either key order.
// This fixed-depth pass never recursively decodes arbitrary string leaves.
function withoutTransferMessage(text: string): string {
  if (!text.includes('"message')) return text;
  try {
    let decoded: unknown = text;
    for (let depth = 1; depth <= 4 && typeof decoded === "string"; depth++) {
      decoded = JSON.parse(decoded) as unknown;
      if (decoded && typeof decoded === "object" && "handoff" in decoded && "message" in decoded) {
        let safe = JSON.stringify({ ...decoded, message: "[task withheld]" });
        for (let i = 1; i < depth; i++) safe = JSON.stringify(safe);
        return safe;
      }
    }
  } catch { /* malformed or partial preview; the transfer span is already gone */ }
  return text;
}

export function operatorDelegationText(text: string): string {
  if (!text.includes("switchStamp") && !text.includes("handoff") && !text.includes("BEGIN HANDOFF")) return text;
  const clean = text.replace(receipt, "$1").replace(member, '"…$1…');
  // This is the framework's destination-only envelope, never a report.
  const envelope = clean.indexOf("BEGIN HANDOFF");
  if (envelope >= 0 && clean.includes("unverified parent summary", envelope)) return clean.slice(0, envelope) + "…";
  const opening = /"handoff(\\{0,7})"\s*:\s*\{/gu;
  const pieces: string[] = [];
  let start = 0;
  for (let match; (match = opening.exec(clean)) !== null;) {
    const body = opening.lastIndex;
    const end = endOfObject(clean, body, match[1]!.length);
    // Skip the entire span even when it isn't private. Nested prefixes do
    // not rescan suffixes or repeatedly copy the already-filtered string.
    opening.lastIndex = end;
    if (transfer.test(clean.slice(body, end))) {
      pieces.push(clean.slice(start, body), "}");
      start = end;
    }
  }
  return pieces.length ? withoutTransferMessage(pieces.join("") + clean.slice(start)) : clean;
}

/** JSON-shaped data only. Copy changed paths, never mutate shared provider
 * objects. Fail closed on cycles or an excessive tree instead of overflowing
 * the observer and falling back to an unsanitized serialization. */
export function operatorDelegationValue(value: unknown): unknown {
  let remaining = 131_072;
  function visit(entry: unknown, depth: number): unknown {
    if (depth > 48 || --remaining < 0) throw new RangeError();
    if (typeof entry === "string") return operatorDelegationText(entry);
    if (!entry || typeof entry !== "object") return entry;
    if (Array.isArray(entry)) {
      if (entry.length > remaining) throw new RangeError();
      const next = entry.map((item) => visit(item, depth + 1));
      return next.some((item, index) => item !== entry[index]) ? next : entry;
    }
    const record = entry as Record<string, unknown>;
    const handoff = record.handoff;
    const crossing = handoff !== null && typeof handoff === "object" && ("decisions" in handoff && Array.isArray(handoff.decisions)
      || "remaining" in handoff && Array.isArray(handoff.remaining) || "completed" in handoff && Array.isArray(handoff.completed) || "from" in handoff && typeof handoff.from === "string" && /^(?:[a-f0-9]{64}|[a-f0-9]{1,63}…)/u.test(handoff.from));
    let next: Record<string, unknown> | undefined;
    if (Object.keys(record).length > remaining) throw new RangeError();
    for (const [key, child] of Object.entries(record)) {
      if ((key === "switchStamp" || key === "handoffDigest") && typeof child === "string" && /^(?:[a-f0-9]{64}|[a-f0-9]{1,63}…)/u.test(child)
        || crossing && key === "handoff") {
        delete (next ??= { ...record })[key];
      } else {
        // Preserve the fact this was a message, so a transfer+close is not
        // misrepresented as a close-only action in the activity timeline.
        const safe = crossing && key === "message" ? "[task withheld]" : visit(child, depth + 1);
        if (safe !== child) (next ??= { ...record })[key] = safe;
      }
    }
    return next ?? entry;
  }
  try { return visit(value, 0); } catch { return "…"; }
}

export function isDelegationTool(name: unknown): boolean {
  return name === "Agent" || name === "AgentManage" || name === "AgentSend";
}

/** A pre-upgrade arguments preview can end in the task BEFORE the handoff
 * key. Never treat that opaque prefix as a presentable task. Preserve the
 * seal of any stored reference: full repairs still verify the original. */
export function operatorDelegationArguments(value: unknown): unknown {
  const safe = operatorDelegationValue(value);
  function ambiguous(arg: unknown) {
    return typeof arg === "string" && /^\s*\{/u.test(arg) && /"message"\s*:/u.test(arg);
  }
  if (ambiguous(safe)) return "…";
  if (safe && typeof safe === "object" && "$monoToolPayload" in safe && "preview" in safe && ambiguous(safe.preview)) {
    return { ...safe, preview: "…" };
  }
  return safe;
}

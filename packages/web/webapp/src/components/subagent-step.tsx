import type { SubagentStep } from "@mono-agent/contracts/subagent-presentation";
import { costText, type CostText } from "../usage";
import { formatToolPreview } from "./tool-preview";

/**
 * One subagent step, whichever harness ran it, in the shape every card renders. A transcript call carries its
 * `args`/`result`; a job step (and a step the host shared only as a preview) carries short `argsSummary`/`resultPreview`
 * text. Shared previews are untrusted excerpts: shown as plain text, never parsed for authority, never a complete record.
 * Absent means not shared; nothing is filled in for it.
 */
export interface StepView {
  readonly id: string;
  readonly toolName: string;
  readonly status: SubagentStep["status"];
  readonly input?: unknown;
  readonly output?: unknown;
  readonly workdir?: string;
  readonly executionMs?: number;
}

/** A job's step: its summary as input, and its result preview only once it completed. */
export const jobStep = (step: SubagentStep): StepView => ({ id: step.id, toolName: step.toolName, status: step.status,
  ...(previewText(step.argsSummary) === undefined ? {} : { input: step.argsSummary }),
  ...(step.status !== "complete" || previewText(step.resultPreview) === undefined ? {} : { output: step.resultPreview }),
  ...(step.workdir === undefined ? {} : { workdir: step.workdir }), ...(step.executionMs === undefined ? {} : { executionMs: step.executionMs }) });

/** Only non-empty text counts; anything else (an older record's shape, an empty string) is "not shared". */
export const previewText = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value : undefined;

/** What an edit changed, as the lines it removed and the lines it added. */
export interface StepDiff { readonly removed?: string; readonly added?: string }

/**
 * An Edit's change, for every harness: a native Edit's old and new text, or the plain `- before` / `+ after` excerpt a
 * shared preview carries (not a patch). A failed edit, or one that shared no change, has none.
 */
export function stepDiff(step: StepView): StepDiff | undefined {
  if (step.toolName !== "Edit" || step.status === "failed") return undefined;
  const input = step.input;
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const { old_string: removed, new_string: added } = input as Record<string, unknown>;
    if (typeof removed === "string" && typeof added === "string" && removed !== added) return { ...(removed ? { removed } : {}), ...(added ? { added } : {}) };
  }
  const text = previewText(step.output);
  if (text === undefined) return undefined;
  // The excerpt is "- removed" then "+ added", each optional; the added part starts at the first line marked "+ ".
  if (text.startsWith("+ ")) return { added: text.slice(2) };
  if (!text.startsWith("- ")) return undefined;
  const split = text.indexOf("\n+ ");
  return split < 0 ? { removed: text.slice(2) } : { removed: text.slice(2, split), added: text.slice(split + 3) };
}

/** The diff as lines, each marked, so it reads the same as text and to assistive technology. */
export function DiffExcerpt({ diff }: { readonly diff: StepDiff }) {
  const lines = [...(diff.removed?.split("\n").map((line) => ["removed", line] as const) ?? []), ...(diff.added?.split("\n").map((line) => ["added", line] as const) ?? [])];
  return <pre className="activity-diff">{lines.map(([kind, line], index) =>
    <span key={index} className={`activity-diff-line is-${kind}`}>{kind === "removed" ? "- " : "+ "}{line}{"\n"}</span>)}</pre>;
}

/** A one-line summary: the step's input when shared, else the first line of its output. */
export function stepSummary(step: StepView, max = 72): string | undefined {
  if (step.input !== undefined) return formatToolPreview(step.toolName, step.input, step.workdir, max)?.preview;
  const line = previewText(step.output)?.split("\n").map((entry) => entry.trim()).find(Boolean);
  return line === undefined ? undefined : formatToolPreview("", line, undefined, max)?.preview;
}

const absent = (status: StepView["status"]) => status === "running" ? "A preview is shared once the step completes."
  : status === "failed" ? "No preview is shared for a failed step." : "No input or output was shared for this step.";

/** A shared input as written; a command without the leading `cd` its directory already names. */
const inputText = (step: StepView): string | undefined => {
  const input = previewText(step.input);
  return input === undefined || (step.toolName !== "Bash" && step.toolName !== "Exec") ? input : formatToolPreview(step.toolName, input, step.workdir)?.full ?? input;
};

/** Shared text previews (or a diff) for one step; each part only when present. `inputShown`: a member head already shows the input. */
export function StepPreview({ step, inputShown = false }: { readonly step: StepView; readonly inputShown?: boolean }) {
  const diff = stepDiff(step);
  const input = inputText(step), output = previewText(step.output);
  const body = diff !== undefined || output !== undefined || (!inputShown && input !== undefined);
  if (!body && inputShown && input !== undefined) return null;
  return <div className="activity-payload">
    {diff === undefined && !inputShown && input !== undefined && <><span>Input</span><pre>{input}</pre></>}
    {diff !== undefined ? <><span>Diff</span><DiffExcerpt diff={diff} /></> : output !== undefined && <><span>Output</span><pre>{output}</pre></>}
    {!body && <p className="activity-payload-note">{absent(step.status)}</p>}
  </div>;
}

/** A run of the same tool: each member's input (in full) and status, then its own output or diff. */
export function StepMembers({ steps }: { readonly steps: readonly StepView[] }) {
  return <div className="activity-payload">
    <ol className="subagent-step-members">{steps.map((step) => {
      const preview = step.input === undefined ? undefined : formatToolPreview(step.toolName, step.input, step.workdir);
      return <li key={step.id} data-status={step.status} title={preview?.location}>
        <p className="subagent-step-member-head"><span className="subagent-step-member-input">{preview?.full ?? stepSummary(step, 96) ?? step.toolName}</span>
          <span className="subagent-step-member-status">{step.status}</span></p>
        <StepPreview step={step} inputShown={preview !== undefined} />
      </li>;
    })}</ol>
  </div>;
}

/**
 * A subagent's cost, the same for every harness and the same form as the parent's: a measured amount is data (zero
 * included), a known amount with an unknown total is a minimum ("$2.48+", spoken "at least $2.48"), and an unknown
 * total says so. No amount at all is unknown too, so nothing is shown, never "$0.00".
 */
export function subagentCostText(cost: number | null | undefined, knownCostUsd?: number, suffix?: string): CostText | undefined {
  return cost === undefined ? undefined : costText(cost, { ...(knownCostUsd === undefined ? {} : { knownCostUsd }), ...(suffix === undefined ? {} : { suffix }) });
}

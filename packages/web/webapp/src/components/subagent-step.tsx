import type { SubagentStep } from "@mono-agent/contracts/subagent-presentation";
import { costText, type CostText } from "../usage";
import { safeJson } from "./json";
import { formatToolPreview, PREVIEW_KEYS } from "./tool-preview";
import { hasReadableThoughtContent } from "./assistant-ui/Reasoning";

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
  /** A transcript Edit's canonical `- before` / `+ after` excerpt from the host; never inferred from an output. */
  readonly diffExcerpt?: SubagentStep["diffExcerpt"];
  readonly workdir?: string;
  readonly executionMs?: number;
}

/**
 * A job's step, the same for every harness: the input, output (a failed step's error) and Edit change excerpt the
 * host shared for it, each only when present. A running step has no output yet, whatever a record carries.
 */
export const jobStep = (step: SubagentStep): StepView => ({ id: step.id, toolName: step.toolName, status: step.status,
  ...(previewText(step.argsSummary) === undefined ? {} : { input: step.argsSummary }),
  ...(step.status === "running" || previewText(step.resultPreview) === undefined ? {} : { output: step.resultPreview }),
  ...(previewText(step.diffExcerpt) === undefined ? {} : { diffExcerpt: step.diffExcerpt }),
  ...(step.workdir === undefined ? {} : { workdir: step.workdir }), ...(step.executionMs === undefined ? {} : { executionMs: step.executionMs }) });

/** Only non-empty text counts; anything else (an older record's shape, an empty string) is "not shared". */
export const previewText = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value : undefined;

/** A child's thought as a card shows it: its latest text, and whether it is still arriving. */
export interface StepThought {
  readonly id: string;
  /** Absolute count of the child's tool starts before it: it sits before that tool. */
  readonly afterTools: number;
  /** The snapshot's own revision: a newer one can replace the text without changing its length. */
  readonly revision: number;
  readonly text: string;
  readonly running: boolean;
}

/**
 * The thoughts a card shows, read defensively off a part or job (a JSON round-trip, or a newer producer): each needs
 * an id, a whole non-negative anchor and readable text; anything else is skipped, not the card. A repeated id keeps
 * its first place and its newest revision. `settled`: the child is done, so nothing of it is still arriving.
 */
export function stepThoughts(value: unknown, settled = false): readonly StepThought[] {
  if (!Array.isArray(value)) return [];
  const byId = new Map<string, StepThought>();
  for (const entry of value) {
    const thought = asRecord(entry);
    if (thought === undefined || typeof thought.id !== "string" || thought.id === "" || typeof thought.text !== "string"
      || !Number.isSafeInteger(thought.afterTools) || (thought.afterTools as number) < 0 || !hasReadableThoughtContent(thought.text)) continue;
    const revision = Number.isSafeInteger(thought.revision) ? thought.revision as number : 0;
    const known = byId.get(thought.id);
    if (known !== undefined && known.revision >= revision) continue;
    byId.set(thought.id, { id: thought.id, afterTools: known?.afterTools ?? thought.afterTools as number, text: thought.text, revision,
      running: !settled && thought.status === "running" });
  }
  return [...byId.values()];
}

/** One entry of a card's ordered list: a run of the same tool (one step, or a cluster), or a thought between them. */
export type StepEntry<T> = { readonly kind: "run"; readonly steps: readonly T[] } | { readonly kind: "thought"; readonly thought: StepThought };

/**
 * A child's steps and thoughts in the order they happened, then folded: each thought goes before the step at
 * `afterTools - offset` (array order among equal anchors; past the end means after the last step), and a run of the
 * same tool clusters only while no thought sits inside it. `offset` is how many earlier steps the card no longer
 * holds (a job keeps only its latest); a thought anchored before the first one held is out of the window and dropped.
 * Thoughts are entries, never steps: they count toward no tool total. `alone`: a step that never clusters.
 */
export function orderedEntries<T>(steps: readonly T[], thoughts: readonly StepThought[], name: (step: T) => string,
  { offset = 0, alone = () => false }: { readonly offset?: number; readonly alone?: (step: T) => boolean } = {}): StepEntry<T>[] {
  const before = new Map<number, StepThought[]>();
  for (const thought of thoughts) {
    const index = thought.afterTools - offset;
    if (index < 0) continue;
    const at = Math.min(index, steps.length);
    before.set(at, [...before.get(at) ?? [], thought]);
  }
  const entries: StepEntry<T>[] = [];
  let run: T[] | undefined;
  for (let index = 0; index <= steps.length; index += 1) {
    const thoughtsHere = before.get(index);
    if (thoughtsHere !== undefined) {
      run = undefined;
      for (const thought of thoughtsHere) entries.push({ kind: "thought", thought });
    }
    if (index === steps.length) break;
    const step = steps[index]!;
    if (run !== undefined && !alone(step) && !alone(run[0]!) && name(run[0]!) === name(step)) run.push(step);
    else { run = [step]; entries.push({ kind: "run", steps: run }); }
  }
  return entries;
}

/** What an edit changed, as the lines it removed and the lines it added. */
export interface StepDiff { readonly removed?: string; readonly added?: string }

/**
 * An Edit's change, for every harness: a native Edit's old and new text, or the host's canonical `diffExcerpt` (plain
 * text, every line marked `- ` removed or `+ ` added, not a patch). An output is never read as a change, whatever its first character.
 * A failed edit, or one that shared no change, has none.
 */
export function stepDiff(step: StepView): StepDiff | undefined {
  if (step.toolName !== "Edit" || step.status === "failed") return undefined;
  const input = step.input;
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const { old_string: removed, new_string: added } = input as Record<string, unknown>;
    if (typeof removed === "string" && typeof added === "string" && removed !== added) return { ...(removed ? { removed } : {}), ...(added ? { added } : {}) };
  }
  const text = previewText(step.diffExcerpt);
  if (text === undefined) return undefined;
  // Every line carries its own mark: "- " removed, "+ " added. A line with neither is not an excerpt this reads.
  const removed: string[] = [], added: string[] = [];
  for (const line of text.split("\n")) {
    const mark = line.slice(0, 2);
    if (mark === "- " || line === "-") removed.push(line.slice(2));
    else if (mark === "+ " || line === "+") added.push(line.slice(2));
    else return undefined;
  }
  return { ...(removed.length ? { removed: removed.join("\n") } : {}), ...(added.length ? { added: added.join("\n") } : {}) };
}

/** The diff as lines, each marked, so it reads the same as text and to assistive technology. */
export function DiffExcerpt({ diff }: { readonly diff: StepDiff }) {
  const lines = [...(diff.removed?.split("\n").map((line) => ["removed", line] as const) ?? []), ...(diff.added?.split("\n").map((line) => ["added", line] as const) ?? [])];
  return <pre className="activity-diff">{lines.map(([kind, line], index) =>
    <span key={index} className={`activity-diff-line is-${kind}`}>{kind === "removed" ? "- " : "+ "}{line}{"\n"}</span>)}</pre>;
}

/**
 * A host's preview of an input is its primary value (a path, pattern, URL or command, which may itself span lines),
 * then one `key=value` line per further argument, from the host's own short list of argument names. Only those trailing
 * lines are set aside: a command that merely contains `=` is all primary value.
 */
const HOST_ARGUMENT_LINE = /^(?:path|SearchPath|offset|limit|glob|include|exclude|replace_all|timeout|head_limit|output_mode)=/u;

/** The primary value of a step's input, for one-line summaries and heads; the expanded input keeps the original. */
export function primaryInput(input: unknown): unknown {
  if (typeof input !== "string" || !input.includes("\n")) return input;
  const lines = input.split("\n");
  let end = lines.length;
  while (end > 1 && HOST_ARGUMENT_LINE.test(lines[end - 1]!)) end -= 1;
  return lines.slice(0, end).join("\n");
}

/** The compact preview every subagent row, cluster and member head uses: of the input's primary value only. */
export const stepPreview = (toolName: string, input: unknown, workdir?: string, max?: number) =>
  formatToolPreview(toolName, primaryInput(input), workdir, max);

/** A one-line summary: the step's input when shared, else the first line of its output. */
export function stepSummary(step: StepView, max = 72): string | undefined {
  if (step.input !== undefined) return stepPreview(step.toolName, step.input, step.workdir, max)?.preview;
  const line = previewText(step.output)?.split("\n").map((entry) => entry.trim()).find(Boolean);
  return line === undefined ? undefined : formatToolPreview("", line, undefined, max)?.preview;
}

/** What a step with nothing to show says: only what is known, never that its output was empty. */
const absent = (status: StepView["status"]) => status === "running" ? "Nothing shared yet."
  : status === "failed" ? "No input or error was shared." : "No input or output was shared.";

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** The keys that name a step's input, as its summary reads them: a command, else a path, pattern, URL and the like. */
function primaryKeys(toolName: string, input: Record<string, unknown>): readonly string[] {
  if (toolName === "Bash") return typeof input.command === "string" ? ["command"] : [];
  if (toolName === "Exec") return typeof input.executable === "string" ? ["executable", "args"] : [];
  const named = PREVIEW_KEYS.find((key) => previewText(input[key]) !== undefined) ?? Object.keys(input).find((key) => previewText(input[key]) !== undefined);
  return named === undefined ? [] : [named];
}

/**
 * A step's input as plain text, the same for every harness: its primary argument (a path, pattern, command or URL),
 * then any other argument as a `key: value` line. A command is shown exactly as given, whitespace, line breaks and
 * any leading `cd` included; only one-line summaries normalize it. A shared text preview is shown as the host wrote it.
 */
export function stepInputText(step: StepView): string | undefined {
  const { input, toolName } = step;
  if (typeof input === "string") return previewText(input);
  const record = asRecord(input);
  if (record === undefined) return input === undefined || input === null ? undefined : safeJson(input);
  const used = primaryKeys(toolName, record);
  const primary = used.length === 0 ? undefined : toolName === "Exec" ? formatToolPreview(toolName, record)?.full : record[used[0]!] as string;
  const rest = Object.entries(record).filter(([key, value]) => !used.includes(key) && value !== undefined && value !== null)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  return [primary, ...rest].filter((line): line is string => line !== undefined && line !== "").join("\n") || undefined;
}

/** A step's output (or a report) as plain text: a string as written, text blocks joined, anything else as JSON. */
export function stepOutputText(value: unknown): string | undefined {
  if (typeof value === "string") return previewText(value) === undefined ? undefined : value;
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value) && value.length > 0 && value.every((block) => asRecord(block)?.type === "text" && typeof asRecord(block)?.text === "string")) {
    return value.map((block) => (block as { text: string }).text).join("\n");
  }
  return safeJson(value);
}

/** An Edit's input without the old and new text its diff already shows: its file and any other argument. */
const editInputText = (step: StepView): string | undefined => {
  const record = asRecord(step.input);
  if (record === undefined) return stepInputText(step);
  const { old_string: _removed, new_string: _added, ...rest } = record;
  return stepInputText({ ...step, input: rest });
};

/** The input a step's expanded body shows: beside a diff, an Edit's file and other arguments, never its old or new text. */
export const stepShownInput = (step: StepView): string | undefined => stepDiff(step) === undefined ? stepInputText(step) : editInputText(step);

/**
 * Shared text previews for one step, each part only when present and in this order: its input, an Edit's change, then
 * its output (a failed step's error). Beside a diff the input is still shown (the file, whole, and any other argument),
 * so nothing a row clips is out of reach; the diff's old and new text are never repeated.
 * `inputShown`: a member head already shows the input.
 */
export function StepPreview({ step, inputShown = false }: { readonly step: StepView; readonly inputShown?: boolean }) {
  const diff = stepDiff(step);
  const input = stepShownInput(step);
  const output = step.status === "running" ? undefined : stepOutputText(step.output);
  const showInput = !inputShown && input !== undefined;
  const body = diff !== undefined || output !== undefined || showInput;
  if (!body && inputShown && input !== undefined) return null;
  return <div className="activity-payload">
    {showInput && <><span>Input</span><pre>{input}</pre></>}
    {diff !== undefined && <><span>Diff</span><DiffExcerpt diff={diff} /></>}
    {output !== undefined && <><span>{step.status === "failed" ? "Error" : "Output"}</span><pre>{output}</pre></>}
    {!body && <p className="activity-payload-note">{absent(step.status)}</p>}
  </div>;
}

/**
 * A run of the same tool: each member's compact input and status, then its own full input (unless the compact line
 * already is all of it), output or diff.
 */
export function StepMembers({ steps }: { readonly steps: readonly StepView[] }) {
  return <div className="activity-payload">
    <ol className="subagent-step-members">{steps.map((step) => {
      const preview = step.input === undefined ? undefined : stepPreview(step.toolName, step.input, step.workdir);
      return <li key={step.id} data-status={step.status} title={preview?.location}>
        <p className="subagent-step-member-head"><span className="subagent-step-member-input">{preview?.full ?? stepSummary(step, 96) ?? step.toolName}</span>
          <span className="subagent-step-member-status">{step.status}</span></p>
        <StepPreview step={step} inputShown={preview !== undefined && preview.full === stepShownInput(step)} />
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

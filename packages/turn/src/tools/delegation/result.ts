import { homedir } from "node:os";
import type { RuntimeSubagentRunResult } from "../../contracts/runtime.js";
export const RESULT_MAX_BYTES = 24_000;
export const WRAP_UP_MAX_TURNS = 3;
const ANSWER_MAX_CHARS = 12_000;
const LOG_MAX_LINES = 60;
const LOG_HEAD_LINES = 25;
const LOG_TAIL_LINES = 30;
const LOG_LINE_MAX_CHARS = 160;

export function isMaxTurnsExhaustion(result: RuntimeSubagentRunResult): boolean {
  return !result.cancelled && result.failure?.kind === "usage_limit" && /max turns?/iu.test(result.failure.message);
}

export function toWrapUpRecord(wrapResult: RuntimeSubagentRunResult, { turnsUsed, turnsAllowed }: { turnsUsed: number | null; turnsAllowed: number; }) {
  const base = {
    budget: "maxTurns",
    turnsUsed,
    turnsAllowed,
    wrapUpTurnsUsed: wrapResult.numTurns ?? (isMaxTurnsExhaustion(wrapResult) ? WRAP_UP_MAX_TURNS : null),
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
export function buildWrapUpPrompt({ prompt, turnsUsed, turnsAllowed, activity, cwd, persistent }: {
  prompt: string; turnsUsed: number | null; turnsAllowed: number;
  activity: ReadonlyArray<{ name: string; args: unknown; isError: boolean }>; cwd?: string; persistent: boolean;
}) {
  const used = turnsUsed ?? "all";
  const recent = activity.slice(-12);
  const lines = recent.map((entry) => {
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
    "- Only if the request or the assignment it continues explicitly requires a handoff step when work stops"
      + " (for example, saving a named checkpoint or report), you may do just that step, within its original constraints, to record work already done.",
    "- You may read to confirm the current state. Do not fix, retry, test or verify anything further.",
    "- If you cannot see that an action is authorized, do not take it; say so instead.",
    "",
    "Reply with a short checkpoint: what was completed, the state it was left in (including unsaved or partial changes),"
      + " what was and was not verified, any handoff step you took, and what remains. Mark anything uncertain as unverified; do not claim the task is complete.",
  ].join("\n");
}

/**
 * Carry the wrap-up run's session-continuity signal onto its record (its spend
 * is settled as the collector's wrap-up phase). `continuity` prefers the wrap-up's own `continuity` when it
 * reported one (otherwise the merged result keeps the first run's), and
 * `continuityLost` is true when EITHER run reported `session_continuity_lost`
 * — never for a merely failed or unavailable wrap-up.
 * @param record The record from `toWrapUpRecord` or the unavailable path.
 * @param first The main turn's result.
 * @param wrapResult The wrap-up run's raw result, or undefined when it never started.
 */
export function attachWrapUpSignals(record: ReturnType<typeof toWrapUpRecord>, first: RuntimeSubagentRunResult, wrapResult: RuntimeSubagentRunResult | undefined) {
  const wrapObject = wrapResult !== null && typeof wrapResult === "object" ? wrapResult : null;
  const continuity = wrapObject?.continuity !== null && typeof wrapObject?.continuity === "object"
    ? wrapObject.continuity
    : undefined;
  return {
    ...record,
    ...(continuity === undefined ? {} : { continuity }),
    continuityLost: first?.failure?.kind === "session_continuity_lost" || wrapObject?.failure?.kind === "session_continuity_lost",
  };
}

export function classifyOutcome({ result, thrown, timedOut, abandoned = false }: { result: RuntimeSubagentRunResult | undefined; thrown: unknown; timedOut: boolean; abandoned?: boolean; }) {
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
  if (result?.failure?.kind === "session_busy") return { status: "busy", answer: "", reason: "the persistent subagent session is busy" };
  if (result?.failure) {
    const kind = result.failure?.kind ? `${result.failure?.kind}: ` : "";
    return { status: "failed", answer: typeof result.text === "string" ? result.text : "", reason: `${kind}${String(result.failure.message)}`.trim() };
  }
  if (result?.question) return { status: "awaiting_reply", question: result.question,
    answer: `Awaiting parent reply: ${result.question.question}${result.question.options ? `\nOptions: ${result.question.options.map((option) => JSON.stringify(option)).join(", ")}` : ""}` };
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
export function formatSubagentResult({ alwaysPersist = false, profileName, instance, label, routeLabel, outcome,
  wrapUpNote, durationMs, activity, maxBytes = RESULT_MAX_BYTES, cwd, notice, persist }: {
  alwaysPersist?: boolean; profileName: string; instance?: { id: string; turns: number; status: string };
  label?: string | undefined; routeLabel?: string; outcome: { status: string; answer: string; reason?: string };
  wrapUpNote?: string; durationMs: number;
  activity: ReadonlyArray<{ name: string; args: unknown; ms?: number | undefined; isError: boolean }>;
  maxBytes?: number; cwd?: string; notice?: string; persist?: (fullText: string) => string | null;
}) {
  const seconds = (durationMs / 1000).toFixed(1);
  const calls = `${activity.length} tool call${activity.length === 1 ? "" : "s"}`;
  const header = `<subagent: ${profileName}${instance ? ` · instance ${instance.id} · turn ${instance.turns}${instance.status === "closed" ? " · closed" : ""}` : ""}`
    + `${label ? ` · ${label}` : ""}${routeLabel ? ` · ${routeLabel}` : ""} · ${outcome.status} · ${calls} · ${seconds}s>`;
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
  const cap = Math.max(0, maxBytes);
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
  // A long label or model name must not push the status and artifact out of a reserved receipt.
  const retainedHeader = Buffer.byteLength(`${header}\n${reference}`) + 32 <= cap
    ? header : `<subagent${instance ? ` · instance ${instance.id}` : ""} · ${outcome.status}>`;
  const retainedRest = retained.slice(header.length + 1);
  return {
    text: capBytes([retainedHeader, reference, retainedRest].filter(Boolean).join("\n"), cap),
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
export function persistSubagentResult(persistArtifact: unknown, toolCallId: string, fullText: string, toolName: string) {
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
  const pick = (key: string) => (typeof record[key] === "string" ? relativizePaths(String(record[key]), cwd) : undefined);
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
  if (maxBytes < 32) return "";
  const buffer = Buffer.from(value, "utf8").subarray(0, maxBytes - 32);
  // Decode lossily, then drop a trailing replacement char so a multi-byte code
  // point split at the boundary never lands in the output.
  const decoded = buffer.toString("utf8").replace(/�$/u, "");
  return `${decoded}\n… [result truncated]`;
}

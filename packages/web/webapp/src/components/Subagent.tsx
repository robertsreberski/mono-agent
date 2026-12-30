import { isDelegationTool, operatorDelegationArguments, operatorDelegationValue } from "@mono-agent/contracts/subagent-presentation";
import { costAmount, knownCostAmount } from "../../../src/cost-wire.js";
import type { DataMessagePartProps } from "@assistant-ui/react";
import { Fragment, type ReactNode } from "react";
import type { RunAttribution as RunAttributionValue, ToolCall } from "../types";

import type { CostText } from "../usage";
import { CostFigure } from "./CostFigure";
import {
  ActivityPayload,
  ActivityRow,
  ActivityStep,
  clusterSummary,
  failedLabel,
  TruncationNotice,
  truncationProps,
} from "./ActivityRow";
import { finiteDuration, formatToolDuration } from "./duration";
import { safeJson } from "./json";
import { DiffExcerpt, orderedEntries, StepMembers, StepPreview, stepDiff, stepOutputText, stepPreview, stepSummary, stepThoughts, subagentCostText, type StepThought, type StepView } from "./subagent-step";
import { ThoughtRow } from "./assistant-ui/Reasoning";
import { mayHaveToolImage } from "./tool-result-images";
import { roleTurn, withTurnTitle, withoutSwitchStamp } from "./subagent-turn";
import { resolveSubagentRoute } from "./route-label";
import { useRouteCapabilities } from "./route-capabilities";
import { RouteBadge } from "./RouteBadge";
import { toolHistoryFailure } from "./tool-history";
import { useToolCallRepair } from "./tool-call-repair";
import { RunAttribution, shouldShowMessageRunAttribution } from "./RunAttribution";

type ToolCallStatus = "running" | "complete" | "failed";

interface SubagentCallView {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args?: unknown;
  readonly result?: unknown;
  /** The host's canonical Edit change excerpt (`- before` / `+ after`), when it shares one; never inferred from prose. */
  readonly diffExcerpt?: ToolCall["diffExcerpt"];
  readonly executionMs?: number;
  readonly history?: Record<string, unknown>;
  readonly status: ToolCallStatus;
  /** The server sent only the head of this payload; the row offers to fetch the rest. */
  readonly resultTruncated?: boolean;
  readonly resultBytes?: number;
  readonly argsTruncated?: boolean;
  readonly argsBytes?: number;
}

interface SubagentCallCluster {
  readonly kind: "cluster";
  readonly toolName: string;
  readonly calls: readonly SubagentCallView[];
  readonly failedCount: number;
  readonly executionMs?: number;
}

interface SubagentThoughtEntry {
  readonly kind: "thought";
  readonly thought: StepThought;
}

interface SubagentView {
  /** The parent `Agent` call, which is how the full-body route addresses this. */
  readonly toolCallId?: string;
  readonly name: string;
  readonly label?: string;
  readonly roleTurn?: ReturnType<typeof roleTurn>;
  /** Host-attested external execution route. */
  readonly runner?: "antigravity-cli";
  /** Model reference whose rates priced this child's usage (an estimate). */
  readonly pricedAs?: string;
  readonly prompt?: string;
  readonly result?: unknown;
  readonly executionMs?: number;
  readonly costUsd?: number | null;
  readonly knownCostUsd?: number;
  readonly attribution?: RunAttributionValue;
  readonly history?: Record<string, unknown>;
  readonly status: ToolCallStatus;
  readonly calls: readonly SubagentCallView[];
  /** The child's thoughts, each anchored before the call it preceded; never counted as calls. */
  readonly thoughts: readonly StepThought[];
  /** The host kept only the latest thoughts; earlier ones are gone, not hidden. */
  readonly thoughtsTruncated: boolean;
  /** The delegation's OWN report/arguments were truncated; see {@link truncation}. */
  readonly resultTruncated?: boolean;
  readonly resultBytes?: number;
  readonly argsTruncated?: boolean;
  readonly argsBytes?: number;
}

/** Read the truncation flags off a JSON-normalized call record. */
const truncation = (record: Record<string, unknown>): {
  readonly resultTruncated?: boolean;
  readonly resultBytes?: number;
  readonly argsTruncated?: boolean;
  readonly argsBytes?: number;
} => ({
  ...(record.resultTruncated === true ? { resultTruncated: true } : {}),
  ...(typeof record.resultBytes === "number" ? { resultBytes: record.resultBytes } : {}),
  ...(record.argsTruncated === true ? { argsTruncated: true } : {}),
  ...(typeof record.argsBytes === "number" ? { argsBytes: record.argsBytes } : {}),
});

const toolCallStatus = (value: unknown): ToolCallStatus =>
  value === "complete" || value === "failed" ? value : "running";

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length === 0 ? undefined : text;
};

/**
 * The task the delegation was given, which the store keeps on the `Agent` call's
 * arguments.
 *
 * Arguments the server could not cut down leaf by leaf arrive as the head of
 * their JSON text instead of as an object. That head is what there is of the
 * task, so it is shown as such rather than leaving the note empty.
 */
const delegationPrompt = (args: unknown): string | undefined => {
  if (typeof args === "string") { const head = nonEmptyString(args); return head === undefined ? undefined : withoutSwitchStamp(head); }
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  const prompt = (args as Record<string, unknown>).prompt;
  return typeof prompt === "string" && prompt.trim().length > 0 ? prompt.trim() : undefined;
};

export { toolArgumentPreview } from "./tool-preview";
import { formatToolPreview, shortenPreview } from "./tool-preview";

/**
 * Read a delegation out of its data part. Deliberately defensive: the part
 * round-trips through JSON normalization, and a newer agent can send fields
 * this console does not know yet.
 */
const subagentView = (data: unknown): SubagentView | undefined => {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  if (typeof record.name !== "string") return undefined;
  const calls = Array.isArray(record.calls) ? record.calls : [];
  const prompt = delegationPrompt(operatorDelegationArguments(record.args));
  const price = costAmount(record);
  const knownCostUsd = knownCostAmount(record);
  return {
    ...(typeof record.toolCallId === "string" && record.toolCallId.length > 0
      ? { toolCallId: record.toolCallId }
      : {}),
    ...truncation(record),
    name: record.name,
    roleTurn: roleTurn(record.roleTurn, record.runner),
    ...(typeof record.label === "string" && record.label.length > 0 ? { label: withoutSwitchStamp(record.label) } : {}),
    ...(record.runner === "antigravity-cli" ? { runner: "antigravity-cli" as const } : {}),
    ...(typeof record.pricedAs === "string" && record.pricedAs.length > 0 ? { pricedAs: record.pricedAs } : {}),
    ...(prompt === undefined ? {} : { prompt }),
    ...(record.result === undefined || record.result === null ? {} : { result: operatorDelegationValue(record.result) }),
    ...(finiteDuration(record.executionMs) === undefined
      ? {}
      : { executionMs: record.executionMs as number }),
    // A measured zero is data; an absent amount is not a price.
    ...(price === undefined ? {} : { costUsd: price }),
    ...(price === null && knownCostUsd !== undefined ? { knownCostUsd } : {}),
    ...(record.attribution !== null && typeof record.attribution === "object" && !Array.isArray(record.attribution)
      ? { attribution: record.attribution as unknown as RunAttributionValue }
      : {}),
    ...(record.history !== null && typeof record.history === "object" && !Array.isArray(record.history)
      ? { history: record.history as Record<string, unknown> }
      : {}),
    status: toolCallStatus(record.status),
    // A settled delegation has nothing still arriving, whatever its last thought snapshot said.
    thoughts: stepThoughts(record.thoughts, toolCallStatus(record.status) !== "running"),
    thoughtsTruncated: record.thoughtsTruncated === true,
    calls: calls.flatMap((entry): SubagentCallView[] => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
      const call = entry as Record<string, unknown>;
      if (typeof call.toolCallId !== "string" || typeof call.toolName !== "string") return [];
      return [{
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        ...(call.args === undefined || call.args === null ? {} : { args: isDelegationTool(call.toolName) ? operatorDelegationArguments(call.args) : call.args }),
        ...(call.result === undefined || call.result === null ? {} : { result: isDelegationTool(call.toolName) ? operatorDelegationValue(call.result) : call.result }),
        ...(typeof call.diffExcerpt === "string" ? { diffExcerpt: call.diffExcerpt } : {}),
        ...(finiteDuration(call.executionMs) === undefined
          ? {}
          : { executionMs: call.executionMs as number }),
        ...(call.history !== null && typeof call.history === "object" && !Array.isArray(call.history)
          ? { history: call.history as Record<string, unknown> }
          : {}),
        ...truncation(call),
        status: toolCallStatus(call.status),
      }];
    }),
  };
};

/**
 * A delegation's own calls fold the same way the agent's do, but one level
 * flatter: a repeated tool becomes a single step whose payload holds every
 * member, so a subagent never grows a third tier of disclosure. A thought
 * between two calls of the same tool keeps them apart, so the order reads true.
 */
const subagentEntries = (view: SubagentView) => orderedEntries(view.calls, view.thoughts, (call) => call.toolName,
  { alone: (call) => call.toolName === "AskUser" }).map((entry): SubagentThoughtEntry | SubagentCallView | SubagentCallCluster => {
  if (entry.kind === "thought") return entry;
  const run = entry.steps;
  if (run.length === 1) return run[0]!;
  const durations = run.flatMap((member) => member.executionMs === undefined ? [] : [member.executionMs]);
  return {
    kind: "cluster",
    toolName: run[0]!.toolName,
    calls: run,
    failedCount: run.filter((member) => member.status === "failed").length,
    ...(durations.length === 0 ? {} : { executionMs: durations.reduce((sum, duration) => sum + duration, 0) }),
  };
});

const joinPayloads = (values: readonly unknown[]): unknown =>
  values.length === 1 ? values[0] : values.map((value) => safeJson(value)).join("\n\n");

function CommandSummary({ preview, summary }: {
  readonly preview: ReturnType<typeof formatToolPreview>;
  readonly summary?: string;
}) {
  if (summary === undefined) return null;
  if (preview?.location === undefined) return <>{summary}</>;
  return <span className="process-job-command-summary" title={preview.location}>
    <span className="process-job-command-preview" title={preview.location}>{summary}</span>
    <span className="process-job-command-preview-mobile" title={preview.location}>
      {shortenPreview(preview.full, "command", 36)}
    </span>
  </span>;
}

/** A call as the step every card renders, whichever harness ran it. */
const stepOf = (call: SubagentCallView): StepView => ({ id: call.toolCallId, toolName: call.toolName, status: call.status,
  ...(call.args === undefined ? {} : { input: call.args }), ...(call.result === undefined ? {} : { output: call.result }),
  ...(call.diffExcerpt === undefined ? {} : { diffExcerpt: call.diffExcerpt }),
  ...(call.executionMs === undefined ? {} : { executionMs: call.executionMs }) });
/**
 * Every step reads as plain text, on every harness. Only a payload the server cut short (which offers to load the rest)
 * or one that may hold an image keeps the full payload view.
 */
const plainStep = (call: SubagentCallView) => call.argsTruncated !== true && call.resultTruncated !== true && !mayHaveToolImage(call.result);
const stepDuration = (call: SubagentCallView) => call.executionMs === undefined ? call.status === "running" ? "running" : undefined : formatToolDuration(call.executionMs);

/**
 * One step, the same card for every harness: a payload the server cut short (or one that may hold an image) as the
 * full payload view with its notice and Load full output; otherwise an Edit's change as a diff, and anything else as
 * the step's input and output in plain text.
 */
function SubagentStep({ call }: { readonly call: SubagentCallView }) {
  const repairToolCall = useToolCallRepair();
  const historyFailure = toolHistoryFailure(call.history);
  const step = stepOf(call);
  const plain = plainStep(call);
  const preview = call.args === undefined ? undefined : stepPreview(call.toolName, call.args, undefined,
    call.toolName === "Bash" || call.toolName === "Exec" ? 48 : 72);
  const summary = preview?.preview ?? stepSummary(step);
  return (
    <ActivityStep
      toolName={call.toolName}
      summary={<CommandSummary preview={preview} summary={summary} />}
      failed={failedLabel(call.status === "failed" ? 1 : 0, false)}
      duration={stepDuration(call)}
    >
      {!plain ? <><ActivityPayload
          args={call.args}
          result={call.result}
          resultIsError={call.status === "failed"}
          error={historyFailure}
          {...truncationProps(call, call.toolCallId, repairToolCall)}
        /><ExplicitDiffs calls={[call]} /></>
        : <><StepPreview step={step} />
          {historyFailure !== undefined && <p className="activity-error">{historyFailure}</p>}</>}
    </ActivityStep>
  );
}

/**
 * An Edit's change beside the full payload view, which has no place for one: whatever that view shows of the output
 * (an image, or text that only looked like one), the change still shows. Only a change the host stated is shown here:
 * a native Edit whose arguments arrived cut short would draw a clipped diff, so its change waits for the full load.
 */
function ExplicitDiffs({ calls, labelled = false }: { readonly calls: readonly SubagentCallView[]; readonly labelled?: boolean }) {
  const diffs = calls.flatMap((call) => {
    const step = stepOf(call);
    const diff = stepDiff(call.argsTruncated === true ? { ...step, input: undefined } : step);
    return diff === undefined ? [] : [{ id: call.toolCallId, diff, label: stepSummary(step) }];
  });
  if (diffs.length === 0) return null;
  return <div className="activity-payload">{diffs.map(({ id, diff, label }) => <Fragment key={id}>
    <span>{labelled && label !== undefined ? `Diff · ${label}` : "Diff"}</span><DiffExcerpt diff={diff} />
  </Fragment>)}</div>;
}

/** Every member of a joined panel that is showing a preview, and what it cost. */
const clusterTruncation = (
  calls: readonly SubagentCallView[],
  repair: ((toolCallId: string) => Promise<boolean>) | undefined,
): {
  readonly argsTruncated?: boolean;
  readonly argsBytes?: number;
  readonly resultTruncated?: boolean;
  readonly resultBytes?: number;
  readonly onLoadFull?: () => Promise<boolean>;
} => {
  const truncated = calls.filter((call) => call.resultTruncated === true || call.argsTruncated === true);
  if (truncated.length === 0) return {};
  /**
   * The members' sizes added up, or nothing at all.
   *
   * A missing count is not a zero, and a partial sum is not a total: either one
   * puts a number on the panel that no member measured. Only a count every
   * affected member reported can be stated, and otherwise the notice says that
   * this is a preview and stops there.
   */
  const total = (
    members: readonly SubagentCallView[],
    of: (call: SubagentCallView) => number | undefined,
  ): number | undefined => {
    const counts = members.map(of);
    return counts.some((count) => count === undefined)
      ? undefined
      : counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
  };
  const args = truncated.filter((call) => call.argsTruncated === true);
  const results = truncated.filter((call) => call.resultTruncated === true);
  const argsBytes = total(args, (call) => call.argsBytes);
  const resultBytes = total(results, (call) => call.resultBytes);
  return {
    ...(args.length === 0
      ? {}
      : { argsTruncated: true, ...(argsBytes === undefined ? {} : { argsBytes }) }),
    ...(results.length === 0
      ? {}
      : { resultTruncated: true, ...(resultBytes === undefined ? {} : { resultBytes }) }),
    // One panel holds every member, so one control repairs every member that
    // needs it. Sequential: each repair rewrites the same conversation state.
    ...(repair === undefined ? {} : {
      onLoadFull: async () => {
        let repaired = true;
        for (const call of truncated) repaired = await repair(call.toolCallId) && repaired;
        return repaired;
      },
    }),
  };
};

function SubagentClusterStep({ cluster }: { readonly cluster: SubagentCallCluster }) {
  const repairToolCall = useToolCallRepair();
  // Shared previews and edits keep each member's own input, output or diff beside it, on every harness.
  const members = cluster.calls.every(plainStep);
  const results = cluster.calls.flatMap((call) => call.result === undefined ? [] : [call.result]);
  const failures = cluster.calls.flatMap((call) => {
    const failure = toolHistoryFailure(call.history);
    return failure === undefined ? [] : [failure];
  });
  const previews = cluster.calls.map((call) => stepPreview(call.toolName, call.args, undefined,
    call.toolName === "Bash" || call.toolName === "Exec" ? 48 : 72));
  const first = previews[0];
  const location = first?.location !== undefined && previews.every((preview) => preview?.location === first.location)
    ? first : undefined;
  const summary = first?.command ? first.preview
    : clusterSummary(previews.flatMap((preview) => preview === undefined ? [] : [preview.preview]));
  return (
    <ActivityStep
      toolName={`${cluster.toolName} ×${String(cluster.calls.length)}`}
      summary={<CommandSummary preview={location} summary={summary} />}
      failed={failedLabel(cluster.failedCount, true)}
      duration={cluster.executionMs === undefined ? undefined : formatToolDuration(cluster.executionMs)}
    >
      {members ? <><StepMembers steps={cluster.calls.map(stepOf)} />
        {failures.length > 0 && <p className="activity-error">{[...new Set(failures)].join("\n")}</p>}</> : <ActivityPayload
        args={joinPayloads(cluster.calls.map((call) => call.args))}
        result={results.length === 0 ? undefined : joinPayloads(results)}
        imageResults={results}
        resultIsError={cluster.failedCount > 0}
        error={failures.length === 0 ? undefined : [...new Set(failures)].join("\n")}
        {...clusterTruncation(cluster.calls, repairToolCall)}
      />}
      {!members && <ExplicitDiffs calls={cluster.calls} labelled={cluster.calls.length > 1} />}
    </ActivityStep>
  );
}

/**
 * The delegation's own prose — its task and its report — folded like every other
 * step, and honest about being a preview when the server sent only its head.
 */
function SubagentNote({
  title,
  truncated = false,
  characters,
  onLoadFull,
  children,
}: {
  readonly title: string;
  /** This note is showing the head of a truncated payload. */
  readonly truncated?: boolean;
  /** Its untruncated size, when the server reported one. Independent of the flag. */
  readonly characters?: number;
  readonly onLoadFull?: () => Promise<boolean>;
  /** Absent when truncation left nothing readable; the notice still stands alone. */
  readonly children?: ReactNode;
}) {
  return (
    <ActivityStep toolName={title}>
      <div className="activity-payload">
        {children !== undefined && <pre>{children}</pre>}
        {truncated && (
          <TruncationNotice
            {...(characters === undefined ? {} : { characters })}
            {...(onLoadFull === undefined ? {} : { onLoadFull })}
          />
        )}
      </div>
    </ActivityStep>
  );
}

/**
 * One `Agent` delegation, rendered as an ordinary Activity row that **owns**
 * the calls its subagent made rather than listing them as siblings. Nesting is
 * what keeps concurrent delegations readable: subagents run in parallel and
 * their events interleave, so a flat transcript would shuffle several agents'
 * work together.
 */
export function SubagentPart({ data }: DataMessagePartProps) {
  const repairToolCall = useToolCallRepair();
  const capabilities = useRouteCapabilities();
  const view = subagentView(data);
  if (view === undefined) return null;
  const historyFailure = toolHistoryFailure(view.history);
  // The delegation's own arguments and report belong to the parent `Agent` call,
  // so one id repairs both notes.
  const repairDelegation = repairToolCall === undefined || view.toolCallId === undefined
    ? undefined
    : async () => repairToolCall(view.toolCallId as string);
  const entries = subagentEntries(view);
  // The summary names *which* delegation this is; the meta slot carries what it
  // cost. A delegation is the one part of a turn that can quietly cost more than
  // the turn itself, and the run total it folds into cannot say which one did.
  const turn = view.roleTurn;
  const task = (turn === undefined ? view.label : undefined) ?? view.prompt?.replace(/\s+/gu, " ").trim();
  const cost = subagentCostText(view.costUsd, view.knownCostUsd);
  const metaParts: ReadonlyArray<string | CostText> = [
    // Every harness names each step it reports (a neutral Activity at least), so the count reads the same on all.
    `${String(view.calls.length)} tool${view.calls.length === 1 ? "" : "s"}`,
    ...(view.executionMs === undefined ? [] : [formatToolDuration(view.executionMs)]),
    // An unknown total with a priced part reads as that part's floor ("$2.48+").
    ...(cost === undefined ? [] : [cost]),
    // The folded row only flags that something is wrong; the note inside carries
    // the wording and the error code, so the two must not disagree.
    ...(historyFailure === undefined ? [] : ["history not saved"]),
  ];
  const meta = metaParts.map((part, index) => <Fragment key={index}>
    {index > 0 ? " · " : ""}{typeof part === "string" ? part : <CostFigure cost={part} className="subagent-cost"
      {...(view.pricedAs === undefined ? {} : { title: `Estimated from reported tokens at ${view.pricedAs} rates; not a bill.` })} />}
  </Fragment>);
  // The delegation's OWN reported route, collapsed-visible: executed, then
  // attempted, then requested. Old attribution-free records get no badge --
  // inventing one would rewrite history. The badge already names the route
  // (and marks a requested-only one), so the expanded RunAttribution note
  // appears only when the run deviated from its request -- the same rule as an
  // assistant message: fallback, transition or retry, an effort the provider
  // did not honour, or an unsettled attempt on another model.
  const route = resolveSubagentRoute(view.attribution, view.status, capabilities.agent, capabilities.catalogModels, view.runner);
  const badge = (
    <>
      {task !== undefined && <span className="subagent-profile" title={route === undefined ? withTurnTitle(view.name, turn) : view.name}>{view.name}</span>}
      {route !== undefined && <RouteBadge
        modelShort={route.modelShort}
        effortShort={route.effortShort}
        effortSignal={route.effortSignal}
        label={route.label}
        title={withTurnTitle(route.title, turn)}
        compact
        fallback={route.isFallback}
        requestedOnly={route.isRequestedOnly}
      />}
    </>
  );

  return (
    <ActivityRow
      variant="subagent"
      status={view.status}
      summary={task ?? view.name}
      ariaLabel={`Subagent ${view.name}${task === undefined ? "" : `: ${task}`}`}
      failed={failedLabel(view.status === "failed" ? 1 : 0, false)}
      duration={meta.length ? meta : undefined}
      badge={badge}
    >
      <div className="activity-steps">
        {shouldShowMessageRunAttribution(view.attribution, view.status) && (
          <RunAttribution attribution={view.attribution} status={view.status} />
        )}
        {/* One repair fetches the whole delegation, so one control asks for it:
            when both the task and the report are previews the Task note -- the
            first one an operator meets -- owns the button, exactly as
            `ActivityPayload` gives it to the Input panel. */}
        {(view.prompt !== undefined || view.argsTruncated === true) && (
          <SubagentNote
            title="Task"
            truncated={view.argsTruncated === true}
            {...(view.argsBytes === undefined ? {} : { characters: view.argsBytes })}
            {...(view.argsTruncated === true && repairDelegation !== undefined
              ? { onLoadFull: repairDelegation }
              : {})}
            {...(view.prompt === undefined ? {} : { children: view.prompt })}
          />
        )}
        {view.thoughtsTruncated && <p className="subagent-thoughts-note">Earlier thoughts were not kept.</p>}
        {/* A child that only thought has still shown its work: only a card with nothing at all says so. */}
        {entries.length === 0
          ? <p className="subagent-empty">No tool calls recorded.</p>
          : entries.map((entry) => !("kind" in entry)
            ? <SubagentStep key={`step:${entry.toolCallId}`} call={entry} />
            : entry.kind === "cluster"
              ? <SubagentClusterStep key={`step:${entry.calls[0]!.toolCallId}`} cluster={entry} />
              : <ThoughtRow key={`thought:${entry.thought.id}`} text={entry.thought.text} running={entry.thought.running} tail />)}
        {view.result !== undefined && (
          <SubagentNote
            title="Report"
            truncated={view.resultTruncated === true}
            {...(view.resultBytes === undefined ? {} : { characters: view.resultBytes })}
            {...(view.resultTruncated === true
              && view.argsTruncated !== true
              && repairDelegation !== undefined
              ? { onLoadFull: repairDelegation }
              : {})}
          >
            {stepOutputText(view.result) ?? safeJson(view.result)}
          </SubagentNote>
        )}
        {historyFailure !== undefined && <SubagentNote title="History">{historyFailure}</SubagentNote>}
      </div>
    </ActivityRow>
  );
}

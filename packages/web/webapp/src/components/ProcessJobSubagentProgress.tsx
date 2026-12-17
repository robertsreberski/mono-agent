import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { ProcessJobSubagentProgress as Progress, ToolCallStatus } from "../types";
import { ActivityStep, clusterSummary, failedLabel } from "./ActivityRow";
import { formatToolDuration } from "./duration";
import { resolveSubagentRoute } from "./route-label";
import { useRouteCapabilities } from "./route-capabilities";
import { RouteBadge } from "./RouteBadge";
import { formatToolPreview } from "./tool-preview";
import { ExternalToolGroup, ExternalToolPayload, externalStepSummary, previewText } from "./ExternalToolPreview";
import { ANTIGRAVITY_RUNNER_TITLE, roleTurn, withTurnTitle } from "./subagent-turn";

type Call = Progress["recent"][number];

function clusters(calls: readonly Call[]): Call[][] {
  const groups: Call[][] = [];
  for (const call of calls) {
    const last = groups.at(-1);
    if (last?.[0]?.toolName === call.toolName) last.push(call);
    else groups.push([call]);
  }
  return groups;
}

/** Latest running command's directory wins; otherwise use the latest known command directory. */
function jobDirectory(progress: Progress | undefined): ReturnType<typeof formatToolPreview> {
  const withDirectory = progress?.recent.flatMap((call) => {
    if (call.toolName !== "Bash" && call.toolName !== "Exec") return [];
    const preview = formatToolPreview(call.toolName, call.argsSummary, call.workdir);
    return preview?.location === undefined ? [] : [{ call, preview }];
  }) ?? [];
  return (withDirectory.filter(({ call }) => call.status === "running").at(-1) ?? withDirectory.at(-1))?.preview;
}

/**
 * One quiet, unlabelled line for child route/calls plus exceptional host facts: the same route badge as a native
 * child, one model and effort, with only the trusted Antigravity badge added on external turns. A role turn's alias
 * and session boundary live in the route's tooltip, never as another visible chip.
 */
export function ProcessJobMetaLine({ progress, status, supplements = [] }: {
  readonly progress?: Progress;
  readonly status: ToolCallStatus;
  readonly supplements?: readonly ReactNode[];
}) {
  const capabilities = useRouteCapabilities();
  const directory = jobDirectory(progress);
  const turn = roleTurn(progress?.roleTurn, progress?.runner);
  const route = progress?.route === undefined ? undefined : resolveSubagentRoute({
    requested: progress.route.requested,
    ...(progress.route.executed === undefined ? {} : { executed: progress.route.executed }),
    disposition: progress.route.disposition ?? "unknown",
    transitions: [],
    retries: [],
  }, status, capabilities.agent, capabilities.catalogModels, progress.runner);
  const external = progress?.runner === "antigravity-cli";
  // The role turn's note goes on the route when there is one, else on the source or profile it belongs to.
  const items: ReactNode[] = [
    ...(progress === undefined ? [] : [<span key="profile" className="process-job-child-profile"
      {...(route === undefined && !external && turn !== undefined ? { title: withTurnTitle(progress.profile, turn) } : {})}>{progress.profile}</span>]),
    // Host-attested selection, even if a queued job was cancelled before it ran.
    ...(external ? [<span key="runner" className="process-job-runner" title={route === undefined ? withTurnTitle(ANTIGRAVITY_RUNNER_TITLE, turn) : ANTIGRAVITY_RUNNER_TITLE}>Antigravity</span>] : []),
    ...(route === undefined ? [] : [<RouteBadge
      key="route"
      modelShort={route.modelShort}
      effortShort={route.effortShort}
      effortSignal={route.effortSignal}
      label={route.label}
      title={withTurnTitle(route.title, turn)}
      compact
      fallback={route.isFallback}
      requestedOnly={route.isRequestedOnly}
    />]),
    // An external CLI may report steps it does not name; never claim "0 tools" for it.
    ...(progress === undefined || (progress.runner !== undefined && progress.toolCalls === 0) ? [] : [<span key="tools">{progress.toolCalls} {progress.toolCalls === 1 ? "tool" : "tools"}{progress.failedCalls > 0
      ? `, ${progress.failedCalls} failed` : ""}</span>]),
    ...(directory?.location === undefined ? [] : [<span key="directory" className="process-job-child-directory"
      title={directory.location} aria-label={`Directory: ${directory.location}`}>{directory.locationLabel}</span>]),
    ...supplements,
  ];
  if (items.length === 0) return null;
  return <div className="process-job-live-meta">{items.flatMap((item, index) => index === 0
    ? [item]
    : [<span key={`separator-${String(index)}`} className="process-job-meta-separator" aria-hidden="true">·</span>, item])}</div>;
}

/**
 * UI-only evidence of a detached child's work, built from the same step and
 * payload primitives as a foreground subagent block so the card reads like the
 * transcript. The parent wake continues to read the job's separate output tail.
 */
export function ProcessJobSubagentProgress({ progress, open }: {
  readonly progress?: Progress;
  /** Open AND on screen: a rail behind a closed shelf follows again on reveal. */
  readonly open: boolean;
}) {
  const region = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    if (open && follow.current && region.current) region.current.scrollTop = region.current.scrollHeight;
  }, [open, progress?.revision]);
  return (
    <div ref={region} className="process-job-subagent-progress" role="region" aria-label="Subagent progress" tabIndex={0}
      onScroll={(event) => {
        const target = event.currentTarget;
        // A hidden rail reports zero sizes; that is not the reader leaving.
        if (target.clientHeight === 0) return;
        follow.current = target.scrollHeight - target.scrollTop - target.clientHeight <= 24;
      }}>
      {progress === undefined
        ? <p className="process-job-subagent-note">Progress is unavailable for this retained job.</p>
        : <div className="activity-steps">
          {progress.recent.length === 0 && <p className="subagent-empty">No tool calls yet.</p>}
          {progress.toolCalls > progress.recent.length && (
            <p className="process-job-subagent-note">Showing the latest {progress.recent.length} of {progress.toolCalls} calls.</p>
          )}
          {clusters(progress.recent).map((calls) => {
            const first = calls[0]!;
            const failed = calls.filter((call) => call.status === "failed").length;
            const running = calls.some((call) => call.status === "running");
            const durations = calls.flatMap((call) => call.executionMs === undefined ? [] : [call.executionMs]);
            const duration = durations.length ? formatToolDuration(durations.reduce((a, b) => a + b, 0)) : undefined;
            const formatted = calls.map((call) => formatToolPreview(call.toolName, call.argsSummary, call.workdir, 48));
            const previews = formatted.flatMap((preview) => preview === undefined ? [] : [preview.preview]);
            // A cluster is progress: describe its most recent running call, or its
            // last completed call, not the oldest operation in the run.
            const runningIndex = calls.reduce((selected, call, index) => call.status === "running" ? index : selected, -1);
            const currentIndex = runningIndex < 0 ? calls.length - 1 : runningIndex;
            const current = calls[currentIndex]!;
            const currentPreview = formatted[currentIndex];
            // An Antigravity step's input and result previews: untrusted text, each only when shared.
            const external = progress.runner === "antigravity-cli" ? calls.map((call) => ({ id: call.id, toolName: call.toolName, status: call.status,
              input: previewText(call.argsSummary), output: call.status === "complete" ? previewText(call.resultPreview) : undefined })) : undefined;
            const currentExternal = external?.[currentIndex];
            const summary = currentExternal !== undefined ? externalStepSummary(currentExternal.toolName, currentExternal.input, currentExternal.output, 48)
              : currentPreview?.command ? currentPreview.preview : clusterSummary(previews);
            const mobileSummary = currentExternal === undefined && currentPreview?.command
              ? formatToolPreview(current.toolName, current.argsSummary, current.workdir, 34)?.preview : summary;
            return <ActivityStep key={first.id} running={running} toolName={calls.length > 1 ? `${first.toolName} ×${calls.length}` : first.toolName}
              summary={summary === undefined ? undefined : <span className="process-job-command-summary" title={currentPreview?.location}>
                <span className="process-job-command-preview" title={currentPreview?.location ?? currentPreview?.full}>{summary}</span>
                {currentPreview?.command && <span className="process-job-command-preview-mobile"
                  title={currentPreview.location ?? currentPreview.full}>{mobileSummary}</span>}
              </span>} failed={failedLabel(failed, calls.length > 1)}
              duration={running ? "running" : duration ?? (failed ? "failed" : "complete")}>
              {external !== undefined ? external.length === 1 ? <ExternalToolPayload input={external[0]!.input} output={external[0]!.output} status={external[0]!.status} />
                : <ExternalToolGroup steps={external} /> : <div className="activity-payload">
                <ul className="process-job-subagent-calls">
                  {calls.map((call) => {
                    const preview = formatToolPreview(call.toolName, call.argsSummary, call.workdir);
                    return <li key={call.id} data-status={call.status} title={preview?.location}>
                      <span className="process-job-subagent-call">{preview?.full ?? call.toolName}</span>
                      <span className="process-job-subagent-status">{call.status}</span>
                    </li>;
                  })}
                </ul>
              </div>}
            </ActivityStep>;
          })}
          {progress.answerHead !== undefined && (
            <section className="process-job-subagent-report" aria-label="Subagent report">
              <ActivityStep toolName={`Report${progress.answerTruncated ? " (truncated)" : ""}`} defaultOpen>
                <div className="activity-payload"><pre>{progress.answerHead}</pre></div>
              </ActivityStep>
            </section>
          )}
        </div>}
    </div>
  );
}

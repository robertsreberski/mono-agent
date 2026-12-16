import { useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { safeJson } from "./json";
import { ToolImageOutput } from "./ToolImageOutput";

export { formatToolDuration } from "./duration";

export type ActivityStatus = "complete" | "running" | "failed";

/**
 * Tool display names come from a table, not from a heuristic on the wire name:
 * substring-matching turned `memory_search` into "Search", which is a different
 * tool. Anything absent from the table is de-underscored rather than guessed at,
 * so an unknown tool reads as itself instead of as the wrong verb.
 */
const TOOL_VERBS: Readonly<Record<string, string>> = {
  read_file: "Read",
  edit_file: "Edit",
  write_file: "Write",
  memory_search: "Memory search",
};

export function branchTool(name: unknown) {
  if (name === "CreateChildConversation" || name === "mcp__mono-agent-console-projects__CreateChildConversation") return "create";
  if (name === "ListChildConversations" || name === "mcp__mono-agent-console-projects__ListChildConversations") return "list";
}

export function toolVerb(toolName: string, status?: ActivityStatus): string {
  const branch = branchTool(toolName);
  if (branch === "create") return status === "complete" ? "Created branch" : "Create branch";
  if (branch === "list") return status === "complete" ? "Listed branches" : "List branches";
  return TOOL_VERBS[toolName]
    ?? toolName.replaceAll(/[_-]+/gu, " ").replace(/^./u, (character) => character.toLocaleUpperCase());
}

/**
 * Slash-separated segments of ordinary filename characters, and nothing else.
 * A preview is whatever argument the tool was given, so the shortening below has
 * to recognise a path rather than assume one: a shell command, a URL and a regex
 * all contain slashes, and treating them as paths would render
 * `git clone https://host/org/repo` as `repo`, `.*∕src∕.*` as `.*`, and the
 * date `2026/08/30` as `30`.
 */
const PATH_LIKE = /^(?:\.{0,2}\/|~\/|\/)?[\p{L}\p{N}._@+-]+(?:\/[\p{L}\p{N}._@+-]+)+$/u;
/** `2026/08/30` and `1/2` are slash-separated too, and neither has a leaf. */
const ALL_NUMERIC_SEGMENTS = /^[\d/]+$/u;

/** `blog/outline.md` reads as `outline.md`: a row shows the leaf, not the path. */
const summaryLeaf = (summary: string): string => {
  if (!PATH_LIKE.test(summary) || ALL_NUMERIC_SEGMENTS.test(summary)) return summary;
  const leaf = summary.split("/").filter(Boolean).pop();
  return leaf === undefined || leaf.length === 0 ? summary : leaf;
};

/** Deduped leaves, two shown and the rest counted: `outline.md, voice.md +2`. */
export const clusterSummary = (summaries: readonly string[]): string | undefined => {
  const unique = [...new Set(summaries.filter((value) => value.length > 0).map(summaryLeaf))];
  if (unique.length === 0) return undefined;
  const overflow = unique.length - 2;
  return `${unique.slice(0, 2).join(", ")}${overflow > 0 ? ` +${String(overflow)}` : ""}`;
};

/** One failure says "failed"; a cluster counts them. Zero says nothing at all. */
export const failedLabel = (failedCount: number, clustered: boolean): string | undefined =>
  failedCount === 0 ? undefined : clustered ? `${String(failedCount)} failed` : "failed";

/**
 * One row for every activity entry. A single call, a `Read ×4` cluster, a
 * thought, a subagent delegation, a background job and a browser step are
 * the same shape — only the leading glyph and what expanding reveals differ.
 * Keeping them identical is what makes a long Activity log scannable.
 *
 * A row with nothing more to reveal is not a disclosure: it renders as a
 * plain line, with no chevron and nothing to focus, and keeps the chevron's
 * room so its duration lines up with the rows around it.
 */
export function ActivityRow({
  variant = "tool",
  jobIcon = "terminal",
  status = "complete",
  identity,
  label,
  summary,
  failed,
  duration,
  badge,
  open,
  onToggle,
  ariaLabel,
  children,
}: {
  /** `job` is a tool run detached into the background: terminal glyph and accented chrome distinguish it from tool rows. */
  readonly jobIcon?: "terminal" | "agent";
  /** `browser` is a Browser step: a quiet globe glyph, and its readable action as the label. */
  readonly variant?: "tool" | "thinking" | "subagent" | "job" | "browser";
  readonly status?: ActivityStatus;
  /** What the row is, for assistive technology, when the visible label is the action rather than the tool. */
  readonly identity?: string;
  readonly label?: ReactNode;
  readonly summary?: string;
  readonly failed?: string;
  /** A string for a settled figure, or a node such as `ActivityElapsed` that keeps ticking. */
  readonly duration?: ReactNode;
  /**
   * Optional collapsed-line metadata, e.g. a subagent's route badge. A plain
   * node inside the summary line: it never navigates, never toggles, and rows
   * that omit it render exactly as before.
   */
  readonly badge?: ReactNode;
  readonly open?: boolean;
  /** Controlled disclosure callback; omitted rows retain native details behavior. */
  readonly onToggle?: (open: boolean) => void;
  /** Accessible name for the disclosure; rows without one are named by their contents. */
  readonly ariaLabel?: string;
  /** What expanding reveals. Omit it (or pass nothing) for a row with nothing more to show. */
  readonly children?: ReactNode;
}) {
  const expandable = children !== undefined && children !== null && children !== false;
  const tags = <>
    {badge !== undefined && <span className="activity-row-badge">{badge}</span>}
    {failed !== undefined && <span className="failed-tag">{failed}</span>}
  </>;
  const meta = <>
    {/* A browser step keeps its tags together, so a phone can move them under the outcome. */}
    {variant === "browser" ? (badge !== undefined || failed !== undefined) && <span className="activity-row-tags">{tags}</span> : tags}
    {duration !== undefined && <span className="activity-row-time">{duration}</span>}
  </>;
  const line = <>
    <span className="activity-row-glyph">
      {variant === "tool" && <i className="activity-dot" />}
      {variant === "job" && <Icon className="activity-job-icon" name={jobIcon} size={14} />}
      {variant === "thinking" && <Icon name="bulb" size={14} />}
      {variant === "subagent" && <Icon name="agent" size={14} />}
      {variant === "browser" && <Icon name="globe" size={13} />}
    </span>
    {label !== undefined && <strong className="activity-row-label">
      {identity !== undefined && <span className="sr-only">{`${identity}: `}</span>}
      {label}
    </strong>}
    {/* The summary claims the flexible column even when there's no preview. */}
    <span className="activity-row-summary">{summary}</span>
    {variant === "subagent" ? <span className="activity-row-meta">{meta}</span> : meta}
    {expandable
      ? <Icon className="activity-row-chevron" name="chevron-down" size={13} />
      : <span className="activity-row-chevron" aria-hidden="true" />}
  </>;
  if (!expandable) {
    return (
      <div className={`activity-row is-${variant} is-${status} is-static`}>
        <div className="activity-row-line">{line}</div>
      </div>
    );
  }
  return (
    <details
      className={`activity-row is-${variant} is-${status}`}
      open={open}
      aria-label={ariaLabel}
    >
      <summary
        onClick={onToggle === undefined ? undefined : (event) => {
          event.preventDefault();
          onToggle(!open);
        }}
      >
        {line}
      </summary>
      {children}
    </details>
  );
}

/**
 * The size of a truncated payload, in the unit it is actually counted in.
 *
 * `resultBytes`/`argsBytes` are CHARACTER counts of the serialized text, so the
 * label says characters. Calling 20,480 characters "20 KB" would be a guess
 * about the encoding, and a wrong one for anything non-ASCII.
 */
export const truncatedLabel = (characters: number): string =>
  `${characters.toLocaleString("en-US")} chars`;

/**
 * The head of a payload the server did not send whole, plus the one control
 * that fetches the rest.
 *
 * A collapsed row shows a screenful either way, so the console asks for a
 * preview and repairs it on demand rather than moving hundreds of kilobytes of
 * tool output nobody opens.
 */
export function TruncationNotice({
  characters,
  onLoadFull,
  loadLabel = "Load full output",
}: {
  readonly characters?: number;
  readonly onLoadFull?: () => Promise<boolean>;
  /** What the control fetches, in words: output for a tool body, a message for a parent's call. */
  readonly loadLabel?: string;
}) {
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const size = characters === undefined ? "" : `, ${truncatedLabel(characters)}`;
  return (
    <p className="activity-truncated">
      <span>{`Preview only${size}.`}</span>
      {onLoadFull !== undefined && state !== "loading" && (
        <button
          type="button"
          onClick={() => {
            setState("loading");
            // A repair that resolves FALSE found nothing to replace -- the
            // conversation moved on, or the call is no longer in it. Returning
            // to idle there would present the same preview as a completed load.
            void onLoadFull().then(
              (repaired) => setState(repaired ? "idle" : "failed"),
              () => setState("failed"),
            );
          }}
        >
          {loadLabel}
        </button>
      )}
      {state === "loading" && <span>Loading…</span>}
      {state === "failed" && <span role="alert">Could not load the full output.</span>}
    </p>
  );
}

export interface TruncationProps {
  readonly argsTruncated?: boolean;
  readonly argsBytes?: number;
  readonly resultTruncated?: boolean;
  readonly resultBytes?: number;
  readonly onLoadFull?: () => Promise<boolean>;
}

/**
 * A tool call's truncation metadata as the payload panel's props, including the
 * control that fetches the whole body and puts it back in the transcript.
 *
 * Empty for the overwhelming majority of calls, whose payloads arrived whole.
 */
export function truncationProps(
  envelope: { readonly argsTruncated?: boolean; readonly argsBytes?: number;
    readonly resultTruncated?: boolean; readonly resultBytes?: number } | undefined,
  toolCallId: string,
  repair: ((toolCallId: string) => Promise<boolean>) | undefined,
): TruncationProps {
  if (envelope?.argsTruncated !== true && envelope?.resultTruncated !== true) return {};
  return {
    ...(envelope.argsTruncated === true ? { argsTruncated: true } : {}),
    ...(envelope.argsBytes === undefined ? {} : { argsBytes: envelope.argsBytes }),
    ...(envelope.resultTruncated === true ? { resultTruncated: true } : {}),
    ...(envelope.resultBytes === undefined ? {} : { resultBytes: envelope.resultBytes }),
    // No repair path (a transcript rendered outside the console) means the row
    // states the preview and offers nothing, rather than offering a load it
    // cannot perform.
    ...(repair === undefined ? {} : { onLoadFull: async () => repair(toolCallId) }),
  };
}

/** Input / Output / Error panels, shared by every expandable activity row. */
export function ActivityPayload({
  args,
  result,
  imageResults,
  resultIsError = false,
  error,
  indented = false,
  argsTruncated = false,
  argsBytes,
  resultTruncated = false,
  resultBytes,
  onLoadFull,
}: {
  readonly args?: unknown;
  readonly result?: unknown;
  /** Original cluster members for image parsing; `result` remains the text fallback. */
  readonly imageResults?: readonly unknown[];
  /** A failed call returns its error as the result; it is still worth reading as JSON. */
  readonly resultIsError?: boolean;
  /** Prose failures — a history-writer error, an aborted fetch — read better tinted. */
  readonly error?: string;
  readonly indented?: boolean;
  /** The server sent only the head of `args`/`result`; see {@link TruncationNotice}. */
  readonly argsTruncated?: boolean;
  readonly argsBytes?: number;
  readonly resultTruncated?: boolean;
  readonly resultBytes?: number;
  /** Fetches this call's whole body and replaces it in the transcript. */
  readonly onLoadFull?: () => Promise<boolean>;
}) {
  return (
    <div className={`activity-payload${indented ? " is-indented" : ""}`}>
      <span>Input</span>
      <pre>{safeJson(args)}</pre>
      {argsTruncated && (
        <TruncationNotice
          {...(argsBytes === undefined ? {} : { characters: argsBytes })}
          {...(onLoadFull === undefined ? {} : { onLoadFull })}
        />
      )}
      {/* One repair fetches the WHOLE part, so one control asks for it. When
          both sides are previews the first marker an operator meets owns the
          button, and the second says only that it is a preview -- two buttons
          read as two different fetches. */}
      {result !== undefined && (
        <>
          <span>{resultIsError ? "Error" : "Output"}</span>
          <ToolImageOutput result={result} args={args} truncated={resultTruncated}
            {...(imageResults === undefined ? {} : { imageResults })}
            {...(resultBytes === undefined ? {} : { characters: resultBytes })}
            {...(onLoadFull === undefined ? {} : { onLoadFull })} />
        </>
      )}
      {resultTruncated && (
        <TruncationNotice
          {...(resultBytes === undefined ? {} : { characters: resultBytes })}
          {...(onLoadFull === undefined || argsTruncated ? {} : { onLoadFull })}
        />
      )}
      {error !== undefined && <p className="activity-error">{error}</p>}
    </div>
  );
}

/**
 * A member of an expanded cluster. Deliberately flatter than the row that owns
 * it: no status dot, no chevron, and no state word, because at this depth a
 * failure is the only thing worth calling out.
 */
export function ActivityStep({
  toolName,
  summary,
  failed,
  duration,
  defaultOpen = false,
  running = false,
  children,
}: {
  readonly toolName: string;
  readonly summary?: ReactNode;
  readonly failed?: string;
  readonly duration?: string;
  readonly defaultOpen?: boolean;
  /** A member still in flight; styling only (a job's rail emphasises its current step). */
  readonly running?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <details className={`activity-step${running ? " is-running" : ""}`} open={defaultOpen || undefined}>
      <summary>
        <span className="activity-step-tool">{toolName}</span>
        <span className="activity-step-summary">{summary}</span>
        {failed === undefined ? <span /> : <span className="failed-tag">{failed}</span>}
        <span className="activity-step-time">{duration}</span>
      </summary>
      {children}
    </details>
  );
}

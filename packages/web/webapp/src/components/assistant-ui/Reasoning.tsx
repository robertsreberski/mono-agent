"use client";

import { Collapsible } from "@base-ui/react/collapsible";
import {
  type GroupByContext,
  groupPartByType,
  type PartState,
  type ReasoningMessagePartComponent,
  useScrollLock,
} from "@assistant-ui/react";
import {
  createContext,
  Fragment,
  memo,
  type ComponentProps,
  type PropsWithChildren,
  type ReactNode,
  type UIEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ActivityRow } from "../ActivityRow";
import { ActivityElapsed, type ActivityTiming } from "./ActivityElapsed";
import { Icon } from "../Icon";
import { isReplyImage } from "../reply-image";

export type { ActivityTiming } from "./ActivityElapsed";

const ANIMATION_DURATION_MS = 200;

const joinClassNames = (...values: Array<string | undefined>): string =>
  values.filter((value): value is string => Boolean(value)).join(" ");

const ReasoningPreviewContext = createContext(false);

const ACTIVITY_GROUP_BY_TYPE = groupPartByType({
  reasoning: ["group-activity"] as const,
  "tool-call": ["group-activity"] as const,
  "standalone-tool-call": [] as const,
});

/**
 * Named data parts that are user-visible activity rather than diagnostics.
 * `note` carries explicit runtime warnings, not ordinary response prose.
 */
export const ACTIVITY_DATA_PARTS: ReadonlySet<string> = new Set(
  ["subagent", "note", "tool-cluster", "process-job-event", "browser-activity"],
);

/**
 * Adjacent images the agent published belong in one row rather than stacked down
 * the message, so a set of generated pictures reads as a set.
 *
 * Keyed on the declared media type alone (SVG included). Whether an image's
 * bytes actually resolve is asynchronous client state that grouping cannot see,
 * so a part whose source never arrives is grouped and then renders its file
 * card; the row gives such a child its own line instead of letting it distort
 * the strip. The band renders as `ReplyImageRow`, the same row pictures placed
 * in the answer use.
 */
const isGroupableReplyImage = (part: { readonly name: string; readonly data: unknown }): boolean =>
  part.name === "reply-attachment"
  && isReplyImage((part.data as { readonly mediaType?: unknown } | undefined)?.mediaType);

/** Both bands a turn can coalesce into, and the key union `GroupedParts` infers from. */
export type ActivityGroupKey = "group-activity" | "group-reply-images";

export const ACTIVITY_GROUP_BY = (
  part: PartState,
  context?: GroupByContext,
): readonly ActivityGroupKey[] | null => {
  if (part.type !== "data") return ACTIVITY_GROUP_BY_TYPE(part, context);
  if (isGroupableReplyImage(part)) return ["group-reply-images"] as const;
  return ACTIVITY_DATA_PARTS.has(part.name)
    ? ["group-activity"] as const
    : ACTIVITY_GROUP_BY_TYPE(part, context);
};

export interface ReasoningRootProps extends Omit<
  Collapsible.Root.Props,
  "className" | "defaultOpen" | "onOpenChange" | "open"
> {
  readonly className?: string;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly defaultOpen?: boolean;
  /**
   * While supplied, streaming controls the disclosure until the user toggles
   * it. Streaming opens the live preview and settling collapses it.
   */
  readonly streaming?: boolean;
  /** Force a running disclosure closed when the message reaches a terminal state. */
  readonly collapseOnSettle?: boolean;
}

export function ReasoningRoot({
  className,
  open: controlledOpen,
  onOpenChange,
  defaultOpen = false,
  streaming,
  collapseOnSettle = false,
  children,
  ...props
}: ReasoningRootProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const initialOpenRef = useRef(defaultOpen);
  const previousStreamingRef = useRef(streaming);
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const lockScroll = useScrollLock(rootRef, ANIMATION_DURATION_MS);

  const controlled = controlledOpen !== undefined;
  const open = controlled
    ? controlledOpen
    : (userOpen ?? streaming ?? initialOpenRef.current);
  const automatic = controlled || userOpen === null;
  const preview = streaming === true && open && automatic;

  useLayoutEffect(() => {
    if (previousStreamingRef.current === streaming) return;
    const wasStreaming = previousStreamingRef.current;
    previousStreamingRef.current = streaming;
    if (collapseOnSettle && wasStreaming === true && streaming === false && !controlled) {
      setUserOpen(false);
    }
    if (!controlled && userOpen === null) lockScroll();
  }, [collapseOnSettle, controlled, lockScroll, streaming, userOpen]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    lockScroll();
    if (!controlled) setUserOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }, [controlled, lockScroll, onOpenChange]);

  return (
    <Collapsible.Root
      {...props}
      ref={rootRef}
      data-slot="reasoning-root"
      data-streaming={streaming ? "true" : undefined}
      open={open}
      onOpenChange={handleOpenChange}
      className={joinClassNames("reasoning-root", className)}
    >
      <ReasoningPreviewContext.Provider value={preview}>
        {children}
      </ReasoningPreviewContext.Provider>
    </Collapsible.Root>
  );
}

export interface ReasoningTriggerProps extends Omit<
  Collapsible.Trigger.Props,
  "children" | "className"
> {
  readonly active?: boolean;
  readonly className?: string;
  readonly duration?: number;
  readonly children?: ReactNode;
}

export function ReasoningTrigger({
  active = false,
  className,
  duration,
  children,
  ...props
}: ReasoningTriggerProps) {
  const durationText = typeof duration === "number" && duration > 0
    ? ` (${duration}s)`
    : "";

  return (
    <Collapsible.Trigger
      {...props}
      data-slot="reasoning-trigger"
      data-active={active ? "true" : undefined}
      className={joinClassNames("reasoning-trigger", className)}
    >
      {children ?? (
        <>
          <span
            data-slot="reasoning-trigger-icon"
            className="reasoning-trigger-icon"
            aria-hidden="true"
          >
            <Icon name="spark" size={14} />
          </span>
          <span
            data-slot="reasoning-trigger-label"
            className="reasoning-trigger-label"
          >
            Reasoning{durationText}
            {active && <span className="sr-only"> in progress</span>}
          </span>
          <Icon
            data-slot="reasoning-trigger-chevron"
            className="reasoning-trigger-chevron"
            name="chevron"
            size={14}
          />
        </>
      )}
    </Collapsible.Trigger>
  );
}

export interface ReasoningContentProps extends Omit<
  Collapsible.Panel.Props,
  "className"
> {
  readonly className?: string;
}

export function ReasoningContent({
  className,
  children,
  ...props
}: ReasoningContentProps) {
  return (
    <Collapsible.Panel
      {...props}
      data-slot="reasoning-content"
      className={joinClassNames("reasoning-content", className)}
    >
      {children}
    </Collapsible.Panel>
  );
}

export interface ReasoningTextProps extends ComponentProps<"div"> {
  readonly className?: string;
}

export function ReasoningText({
  className,
  children,
  ...props
}: ReasoningTextProps) {
  const preview = useContext(ReasoningPreviewContext);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!preview) return;
    const scrollElement = scrollRef.current;
    const contentElement = contentRef.current;
    if (!scrollElement || !contentElement) return;

    const pinToBottom = () => {
      scrollElement.scrollTop = scrollElement.scrollHeight;
    };
    pinToBottom();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(pinToBottom);
    observer.observe(contentElement);
    return () => observer.disconnect();
  }, [preview]);

  return (
    <div
      {...props}
      ref={scrollRef}
      data-slot="reasoning-text"
      className={joinClassNames("reasoning-text", className)}
    >
      <div
        ref={contentRef}
        data-slot="reasoning-text-content"
        className="reasoning-text-content"
      >
        {children}
      </div>
    </div>
  );
}

const renderParagraph = (paragraph: string, paragraphIndex: number) => (
  <p key={paragraphIndex} data-slot="reasoning-paragraph">
    {paragraph.split("\n").map((line, lineIndex, lines) => (
      <Fragment key={lineIndex}>
        {line}
        {lineIndex < lines.length - 1 && <br />}
      </Fragment>
    ))}
  </p>
);

const THINKING_PREVIEW_CHARACTERS = 52;

/**
 * Whether a thought carries anything worth a row. A thought that holds only
 * punctuation or markdown decoration — the "." the runtime occasionally emits
 * between deltas — is not a step: it stays out of the activity count and out
 * of the band, and simply appears once real content arrives. Letters, numbers
 * and other symbols (emoji included) count as readable, so only decoration is
 * ever hidden.
 */
export const hasReadableThoughtContent = (text: string): boolean =>
  /[\p{L}\p{N}\p{So}]/u.test(text);

/**
 * A thought's preview is the row's only content, so it has to read as prose. The
 * expanded body still renders the raw text; this only strips the emphasis and
 * heading markers that would otherwise be the first thing the eye lands on.
 */
const thinkingPreview = (text: string): string => {
  const prose = text
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/[*_`>#]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (prose !== "") return prose;
  // A thought that is only code: its first readable line as written (code keeps its punctuation), so the row is never
  // blank and always has a name.
  const line = text.split("\n").filter((entry) => !/^\s*```/u.test(entry))
    .map((entry) => entry.trim()).find(hasReadableThoughtContent);
  return line ?? "Thought";
};

/**
 * Thinking is working-out, not an answer: it collapses to one row so a long
 * chain of thought cannot bury the tool calls it sits between, and expands in
 * place for anyone who wants to read it. The same row serves the agent's own
 * thoughts and a subagent's, in the transcript and on a background job card.
 *
 * A thought still arriving stays open — watching the model work is the whole
 * reason Activity auto-opens — and folds itself away once it has settled. Only
 * the automatic state follows `running`: once the reader toggles the row by
 * hand, that choice stands for as long as the row is shown, so settling never
 * shuts a row they opened. It is the row's own state: when a collapsed outer
 * Activity unmounts it, the row starts again from the automatic state.
 *
 * `tail`: the body is a bounded box (a subagent card's) that keeps the newest
 * text in view while the thought streams, until the reader scrolls up in it,
 * including when the box first becomes visible (a folded card opened).
 * Nothing here is a live region: a streaming thought is never announced per
 * update; a reader reaches it the same way as every other row. Memoized on its
 * primitive props, so a long retained window re-renders only what changed.
 */
export const ThoughtRow = memo(function ThoughtRow({ text, running, tail = false }: {
  readonly text: string;
  readonly running: boolean;
  readonly tail?: boolean;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const open = userOpen ?? running;
  useLayoutEffect(() => {
    const element = body.current;
    if (!tail || !running || !open || element === null || !following.current) return;
    element.scrollTop = element.scrollHeight;
  }, [open, running, tail, text]);
  // Text that arrived while the box could not be measured (a folded card, a hidden pane) is caught up the moment it
  // gets a size, without waiting for the next update.
  useEffect(() => {
    const element = body.current;
    if (!tail || !running || !open || element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (following.current && element.clientHeight > 0) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, running, tail]);
  if (!hasReadableThoughtContent(text)) return null;
  const preview = thinkingPreview(text);
  return (
    <ActivityRow
      variant="thinking"
      status={running ? "running" : "complete"}
      summary={preview.length > THINKING_PREVIEW_CHARACTERS
        ? `${preview.slice(0, THINKING_PREVIEW_CHARACTERS - 1)}\u2026`
        : preview}
      open={open}
      onToggle={setUserOpen}
    >
      <div
        ref={body}
        data-slot="reasoning-part"
        className={`reasoning-part activity-thought${tail ? " is-bounded" : ""}`}
        {...(tail ? {
          onScroll: (event: UIEvent<HTMLDivElement>) => {
            const target = event.currentTarget;
            if (target.clientHeight === 0) return;
            following.current = target.scrollHeight - target.scrollTop - target.clientHeight <= 24;
          },
        } : {})}
      >
        {text.split(/\n{2,}/u).map(renderParagraph)}
      </div>
    </ActivityRow>
  );
});

const ReasoningImpl: ReasoningMessagePartComponent = ({ text, status }) =>
  <ThoughtRow text={text} running={status?.type === "running"} />;

export interface ActivityGroupProps extends PropsWithChildren {
  readonly className?: string;
  /** The turn's window; omitted for bands that are not the one still open. */
  readonly timing?: ActivityTiming;
  readonly status?: { readonly type: string };
  readonly stepCount?: number;
  readonly streaming?: boolean;
}

export const Reasoning = Object.assign(memo(ReasoningImpl), {
  Root: ReasoningRoot,
  Trigger: ReasoningTrigger,
  Content: ReasoningContent,
  Text: ReasoningText,
}) as ReasoningMessagePartComponent & {
  readonly Root: typeof ReasoningRoot;
  readonly Trigger: typeof ReasoningTrigger;
  readonly Content: typeof ReasoningContent;
  readonly Text: typeof ReasoningText;
};

Reasoning.displayName = "Reasoning";

const ActivityGroupImpl = ({
  children,
  className,
  status,
  stepCount,
  streaming,
  timing,
}: ActivityGroupProps) => {
  const isStreaming = streaming ?? status?.type === "running";
  const steps = stepCount === undefined
    ? undefined
    : `${String(stepCount)} ${stepCount === 1 ? "step" : "steps"}`;
  return (
    <ReasoningRoot
      className={joinClassNames("activity-root", className)}
      collapseOnSettle
      streaming={isStreaming}
    >
      <ReasoningTrigger active={isStreaming} className="activity-trigger">
        <Icon className={`activity-glyph${isStreaming ? " is-running" : ""}`} name="activity" size={13} />
        <span className="reasoning-trigger-label">
          Activity{isStreaming && <span className="sr-only"> in progress</span>}
        </span>
        {/* Scanning aids only. They change on every streaming snapshot, so keeping
            them out of the accessible name stops the trigger being re-announced
            each tick; the rows themselves carry the same detail. */}
        {(steps !== undefined || timing !== undefined) && (
          <span className="activity-meta" aria-hidden="true">
            {steps}
            {timing !== undefined && (
              <ActivityElapsed timing={timing} live={isStreaming} leading={steps !== undefined} />
            )}
          </span>
        )}
        <Icon className="activity-chevron" name="chevron-down" size={14} />
      </ReasoningTrigger>
      <ReasoningContent className="activity-content" aria-busy={isStreaming}>
        <ReasoningText>{children}</ReasoningText>
      </ReasoningContent>
    </ReasoningRoot>
  );
};

export const ActivityGroup = memo(ActivityGroupImpl);
ActivityGroup.displayName = "ActivityGroup";

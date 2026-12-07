import { compactionFailureDetail, compactionSuccessDetail } from "../manual-compaction";
import { shortModelName } from "./route-label";
import { ModelMarkers } from "./ModelMarkers";
import { isConversationMarker } from "../conversation-markers";
import { ProjectMarkers } from "./project/ProjectIdentity";
import { isSilentCronData } from "../cron-visibility";
import {
  ActionBarPrimitive,
  MessagePrimitive,
  type DataMessagePartProps,
  type EmptyMessagePartProps,
  type ToolCallMessagePartProps,
  useAuiState,
  useAui,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import {
  type ComponentProps,
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import remarkGfm from "remark-gfm";
import { api } from "../api";
import { useConsoleStore } from "../console-store";
import { currentDataMode, useDataMode } from "../data-mode";
import { useDocumentVisible } from "../document-visibility";
import { formatUsageCost, formatTokenCount } from "../usage";
import type {
  AskAnswer,
  AskSnapshot,
  CronReplyContextPart as CronReplyContextValue,
  ToolCallArtifact,
  RunAttribution as RunAttributionValue,
  RestartProposalPart as RestartProposalValue,
} from "../types";
import { UserMessageAttachments, VoiceMessagePresentation, usePresentedUserText } from "./Attachments";
import {
  ACTIVITY_DATA_PARTS,
  ACTIVITY_GROUP_BY,
  ActivityGroup,
  type ActivityTiming,
  Reasoning,
} from "./assistant-ui/Reasoning";
import {
  ActivityPayload,
  ActivityRow,
  ActivityStep,
  type ActivityStatus,
  clusterSummary,
  failedLabel,
  toolVerb,
  truncationProps,
} from "./ActivityRow";
import { finiteDuration, formatToolDuration } from "./duration";
import { Icon } from "./Icon";
import { shortDateTime } from "./time";
import { MessageGallery } from "./ImageGallery";
import { toolHistoryFailure } from "./tool-history";
import { useToolCallRepair } from "./tool-call-repair";
import { SubagentPart, toolArgumentPreview } from "./Subagent";
import { QuoteBlock } from "./assistant-ui/Quote";
import { cronRunAnchor } from "./CronChannelHeader";
import { McpAppPart, ReplyAttachmentPart, ReplyFailurePart } from "./ReplyParts";
import { RunAttribution } from "./RunAttribution";
import { ProcessJobActivityEventPart } from "./ProcessJob";
import { PersistedRestartProposalCard } from "./RestartAgentCard";

export const copyTextWithFallback = async (text: string): Promise<void> => {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // LAN HTTP and denied clipboard permissions can still use the selection fallback.
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.append(textarea);
  textarea.select();
  textarea.setSelectionRange(0, text.length);
  let copied = false;
  try {
    copied = typeof document.execCommand === "function" && document.execCommand("copy");
  } finally {
    textarea.remove();
    active?.focus();
  }
  if (!copied) throw new Error("This browser did not allow clipboard access.");
};

export const copyableMessageText = (
  content: readonly { readonly type: string; readonly text?: string }[],
): string =>
  content
    .flatMap((part) => (part.type === "text" && part.text ? [part.text] : []))
    .join("\n\n");

function MessageCopyButton({ label }: { readonly label: string }) {
  const text = useAuiState((state) => copyableMessageText(state.message.content));
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);

  return (
    <button
      type="button"
      className={`message-action${state === "copied" ? " is-success" : state === "error" ? " is-error" : ""}`}
      aria-label={state === "copied" ? "Copied" : label}
      disabled={!text}
      onClick={() => {
        void copyTextWithFallback(text).then(
          () => setState("copied"),
          (error: unknown) => {
            setState("error");
            window.dispatchEvent(new CustomEvent("mono-agent:notice", {
              detail: {
                message: error instanceof Error ? error.message : "Copy failed.",
              },
            }));
          },
        );
      }}
    >
      <Icon name={state === "copied" ? "check" : "copy"} size={14} />
      <span>{state === "copied" ? "Copied" : state === "error" ? "Copy failed" : "Copy"}</span>
    </button>
  );
}

function MessageActions({
  label,
  persistentWhenLast = false,
}: {
  readonly label: string;
  readonly persistentWhenLast?: boolean;
}) {
  const isLast = useAuiState((state) => state.message.isLast);
  return (
    <ActionBarPrimitive.Root
      className={`message-actions${persistentWhenLast && isLast ? " is-persistent" : ""}`}
      autohide="never"
    >
      <MessageCopyButton label={label} />
    </ActionBarPrimitive.Root>
  );
}

type MarkdownComponents = NonNullable<ComponentProps<typeof MarkdownTextPrimitive>["components"]>;

// The wrapper owns the horizontal scroll and the rounded border that
// `border-collapse: collapse` defeats on the table itself, so the table keeps
// `display: table` and real column widths.
function MarkdownTable({ node: _node, ...props }: ComponentProps<"table"> & { readonly node?: unknown }) {
  return (
    <div className="markdown-table" tabIndex={0}>
      <table {...props} />
    </div>
  );
}

// GFM autolinks make every bare URL clickable, and the console is installable as
// a standalone PWA with no back affordance, so external targets open elsewhere.
function MarkdownLink({ node: _node, href, ...props }: ComponentProps<"a"> & { readonly node?: unknown }) {
  const external = href !== undefined && /^https?:/i.test(href);
  return <a {...props} href={href} {...(external ? { target: "_blank", rel: "noreferrer noopener" } : {})} />;
}

// Both stay module-level so streaming re-renders reuse the same identities: the
// primitive memoizes its component map on `components`, and react-markdown
// rebuilds its processor from `remarkPlugins`.
const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_COMPONENTS: MarkdownComponents = { a: MarkdownLink, table: MarkdownTable };

function MarkdownText() {
  return (
    <MarkdownTextPrimitive
      className="markdown"
      data-aui-quote-selectable
      components={MARKDOWN_COMPONENTS}
      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
      defer
      smooth
    />
  );
}

function LiveInputStatus() {
  const status = useAuiState((state) => state.message.metadata.custom?.liveInputStatus);
  if (status !== "pending" && status !== "applied" && status !== "queued" && status !== "cancelled" && status !== "uncertain") {
    return null;
  }
  const label = status === "pending"
    ? "Steering current run…"
    : status === "applied"
      ? "Consumed by current run"
      : status === "queued"
        ? "Queued as next turn"
        : status === "uncertain"
          ? "Delivery uncertain — not retried"
          : "Cancelled";
  return <span className={`live-input-status is-${status}`} role="status">{label}</span>;
}

function RunningText({ status }: EmptyMessagePartProps) {
  const role = useAuiState((state) => state.message.role);
  if (role !== "assistant" || status.type !== "running") return null;
  return (
    <span className="thinking-indicator" aria-label="Agent is thinking">
      <i />
      <i />
      <i />
    </span>
  );
}

type AskUserAnsweredSummary =
  | { readonly kind: "single"; readonly text: string }
  | { readonly kind: "multiple"; readonly lines: readonly string[] };

function resolveWebAskAnswer(
  snapshot: AskSnapshot,
  answer: AskAnswer,
): {
  readonly header: string;
  readonly labels: readonly string[];
  readonly customReply?: string;
} | undefined {
  const question = snapshot.questions.find((candidate) => candidate.id === answer.questionId);
  if (question === undefined) return undefined;
  const customReply = answer.customReply?.trim();
  return {
    header: question.header,
    labels: answer.selectedOptionIds.flatMap((optionId) => {
      const option = question.options.find((candidate) => candidate.id === optionId);
      return option === undefined ? [] : [option.label];
    }),
    ...(customReply === undefined || customReply.length === 0 ? {} : { customReply }),
  };
}

function webAskAnsweredSummary(snapshot: AskSnapshot): AskUserAnsweredSummary | undefined {
  if (snapshot.answers.length === 1) {
    const resolved = resolveWebAskAnswer(snapshot, snapshot.answers[0]!);
    if (resolved === undefined) return undefined;
    if (resolved.labels.length > 0) {
      return { kind: "single", text: resolved.labels.join(", ") };
    }
    return resolved.customReply === undefined
      ? undefined
      : { kind: "single", text: `Answer: ${resolved.customReply}` };
  }

  const lines = snapshot.answers.flatMap((answer) => {
    const resolved = resolveWebAskAnswer(snapshot, answer);
    if (resolved === undefined || resolved.header.trim().length === 0) return [];
    if (resolved.labels.length > 0) {
      return [`${resolved.header}: ${resolved.labels.join(", ")}`];
    }
    return resolved.customReply === undefined ? [] : [`${resolved.header}: ${resolved.customReply}`];
  });
  return lines.length === 0 ? undefined : { kind: "multiple", lines };
}

interface AskCardRequest {
  readonly toolCallId: string;
  readonly expectedInteractionId?: string;
  readonly running: boolean;
}

interface VersionedAskCardRequest extends AskCardRequest {
  readonly version: number;
}

interface AskCardState {
  readonly snapshot?: AskSnapshot;
  readonly unavailable: boolean;
}

interface AskReconciliationValue {
  readonly states: Readonly<Record<string, AskCardState>>;
  readonly register: (request: AskCardRequest) => () => void;
  readonly replace: (toolCallId: string, snapshot: AskSnapshot) => void;
}

const AskReconciliationContext = createContext<AskReconciliationValue | null>(null);
const ASK_POLL_MIN_MS = 250;
const ASK_POLL_MAX_MS = 2_000;
/** Half the rate on a metered link; a question that waits 4 s is still answered. */
const LEAN_ASK_POLL_MIN_MS = 500;
const LEAN_ASK_POLL_MAX_MS = 4_000;

const waitForAskPollDelay = async (delayMs: number, signal: AbortSignal): Promise<void> => {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    let timer = 0;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = (): void => settle();
    timer = window.setTimeout(settle, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) settle();
  });
};

const expiredSnapshot = (snapshot: AskSnapshot): AskSnapshot =>
  snapshot.status === "pending" && snapshot.expiresAt !== null && Date.parse(snapshot.expiresAt) <= Date.now()
    ? { ...snapshot, status: "expired" }
    : snapshot;

const askInteractionId = (value: unknown, depth = 0): string | undefined => {
  if (depth > 6 || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.interactionId === "string" && record.interactionId.trim().length > 0) {
    return record.interactionId;
  }
  for (const key of ["structuredContent", "data", "result", "value"]) {
    const nested = askInteractionId(record[key], depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
};

type TerminalAskStatus = Exclude<AskSnapshot["status"], "pending">;

/**
 * AskUser's canonical tool result durably records its terminal outcome. Keep
 * that result as the refresh/restart fallback after the agent's bounded
 * interaction history has expired, while the coordinator still re-reads the
 * exact interaction whenever the agent can answer authoritatively.
 */
const persistedAskStatus = (value: unknown, depth = 0): TerminalAskStatus | undefined => {
  if (depth > 6 || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.interactionId === "string" && record.interactionId.trim().length > 0) {
    if (record.answered === true) return "answered";
    if (record.answered === false && record.reason === "timeout") return "expired";
    if (record.answered === false && record.reason === "cancelled") return "cancelled";
  }
  for (const key of ["structuredContent", "data", "result", "value"]) {
    const nested = persistedAskStatus(record[key], depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
};

/**
 * One coordinator owns AskUser polling for the selected thread. Exact by-id
 * snapshots keep old cards from adopting a later run's conversation-scoped ask.
 */
export function AskReconciliationProvider({ children }: { readonly children: ReactNode }) {
  const { selectedThread, selectedAgent, connection, transcriptMovedAt } = useConsoleStore();
  const visible = useDocumentVisible();
  // Read when a round runs, never depended on. It is a stable callback in the
  // store, but a loop that restarts because a reader's identity changed would
  // reset its own backoff -- and the loop already treats everything it consults
  // between rounds this way.
  //
  // Optional on purpose: knowing when the stream last spoke is a courtesy the
  // loop can run without, and a transcript rendered by something that does not
  // offer it must lose one optimisation, not its poll.
  const transcriptMovedAtRef = useRef<((threadId: string) => number) | undefined>(transcriptMovedAt);
  transcriptMovedAtRef.current = transcriptMovedAt;
  const threadId = selectedThread?.id;
  const requestsRef = useRef(new Map<string, VersionedAskCardRequest>());
  const nextRequestVersionRef = useRef(0);
  const [requestRevision, setRequestRevision] = useState(0);
  const [states, setStates] = useState<Record<string, AskCardState>>({});
  const statesRef = useRef(states);

  useEffect(() => {
    statesRef.current = states;
  }, [states]);

  const versionRequest = useCallback((request: AskCardRequest): VersionedAskCardRequest => {
    nextRequestVersionRef.current += 1;
    return { ...request, version: nextRequestVersionRef.current };
  }, []);

  const register = useCallback((request: AskCardRequest) => {
    const current = requestsRef.current.get(request.toolCallId);
    if (current === undefined
      || current.expectedInteractionId !== request.expectedInteractionId
      || current.running !== request.running) {
      requestsRef.current.set(request.toolCallId, versionRequest(request));
      setRequestRevision((value) => value + 1);
    }
    return () => {
      requestsRef.current.delete(request.toolCallId);
      setRequestRevision((value) => value + 1);
    };
  }, [versionRequest]);

  const replace = useCallback((toolCallId: string, snapshot: AskSnapshot) => {
    const normalized = expiredSnapshot(snapshot);
    const replacement = { snapshot: normalized, unavailable: false };
    const request = requestsRef.current.get(toolCallId);
    if (request !== undefined) {
      requestsRef.current.set(toolCallId, versionRequest({
        ...request,
        expectedInteractionId: normalized.interactionId,
      }));
    }
    statesRef.current = { ...statesRef.current, [toolCallId]: replacement };
    setStates((current) => ({
      ...current,
      [toolCallId]: replacement,
    }));
  }, [versionRequest]);

  useEffect(() => {
    setStates({});
  }, [threadId]);

  useEffect(() => {
    if (threadId === undefined) return;
    const controller = new AbortController();

    // Each awaited request may write only while its exact card version still
    // owns the slot. Submission replacement advances that version synchronously.
    const isCurrent = (request: VersionedAskCardRequest): boolean =>
      requestsRef.current.get(request.toolCallId)?.version === request.version;
    const update = (request: VersionedAskCardRequest, state: AskCardState): boolean => {
      if (controller.signal.aborted || !isCurrent(request)) return false;
      setStates((current) => {
        if (!isCurrent(request)) return current;
        return { ...current, [request.toolCallId]: state };
      });
      return true;
    };
    const markUnavailable = (requests: readonly VersionedAskCardRequest[]): boolean => {
      let stale = false;
      for (const request of requests) {
        if (!update(request, { unavailable: true })) stale = true;
      }
      return stale;
    };

    const poll = async (): Promise<void> => {
      // Read PER ROUND, not once at the top. This loop runs for as long as a
      // question is open, which is exactly the interval in which an operator on
      // a metered link reaches for the mode control -- and a mode read once
      // meant the switch did nothing until the card settled and a new loop
      // started. The backoff already reached is clamped into whatever bounds
      // are now in force rather than reset, so changing the mode neither
      // restarts the wait nor keeps a wait the new mode does not allow.
      let delayMs = 0;
      /** Rounds that actually asked; the first one always does. */
      let asked = 0;
      /** Whether the round before this one gave way, so this one cannot. */
      let gaveWay = false;
      /** The bounds in force, clamped onto the backoff already reached. */
      const bounded = (): { readonly delayMs: number; readonly maxDelayMs: number } => {
        const lean = currentDataMode() === "lean";
        const minDelayMs = lean ? LEAN_ASK_POLL_MIN_MS : ASK_POLL_MIN_MS;
        const maxDelayMs = lean ? LEAN_ASK_POLL_MAX_MS : ASK_POLL_MAX_MS;
        return { delayMs: Math.min(maxDelayMs, Math.max(minDelayMs, delayMs)), maxDelayMs };
      };
      while (!controller.signal.aborted) {
        delayMs = bounded().delayMs;
        const requests = [...requestsRef.current.values()];
        if (requests.length === 0) return;
        if (connection !== "live" || selectedAgent?.status === "offline") {
          markUnavailable(requests);
          return;
        }
        // The stream moved this conversation's transcript inside the interval
        // this round waited out, so the agent side has only just spoken. One
        // round gives way to it -- and only one, so a stream that never stops
        // cannot starve the poll. The wait is repeated, not doubled: nothing was
        // asked, so nothing has earned a longer backoff.
        const movedAt = transcriptMovedAtRef.current?.(threadId) ?? 0;
        if (asked > 0 && !gaveWay && Date.now() - movedAt < delayMs) {
          gaveWay = true;
          await waitForAskPollDelay(delayMs, controller.signal);
          continue;
        }
        gaveWay = false;
        asked += 1;

        let pollAgain = false;
        const exact = requests.filter((request) => request.expectedInteractionId !== undefined);
        for (const request of exact) {
          if (!isCurrent(request)) {
            pollAgain = true;
            continue;
          }
          const expected = request.expectedInteractionId!;
          const cached = statesRef.current[request.toolCallId]?.snapshot;
          if (cached?.interactionId === expected && cached.status !== "pending") continue;
          try {
            const snapshot = await api.ask(threadId, expected, controller.signal);
            if (controller.signal.aborted) return;
            if (snapshot === undefined || snapshot.interactionId !== expected) {
              if (!update(request, { unavailable: true })) pollAgain = true;
              continue;
            }
            const normalized = expiredSnapshot(snapshot);
            if (!update(request, { snapshot: normalized, unavailable: false })
              || normalized.status === "pending") pollAgain = true;
          } catch {
            if (controller.signal.aborted) return;
            update(request, { unavailable: true });
            pollAgain = true;
          }
        }

        const unresolved = requests.filter((request) => request.expectedInteractionId === undefined);
        const inactive = unresolved.filter((request) => !request.running);
        if (markUnavailable(inactive)) pollAgain = true;
        const active = unresolved.filter((request) => request.running);
        if (active.length > 0) {
          // The hub permits one pending ask per conversation. Assign it once to
          // the newest unresolved running card, then lock that card to its id.
          const request = active.at(-1)!;
          if (!isCurrent(request)) {
            pollAgain = true;
            continue;
          }
          try {
            const snapshot = await api.pendingAsk(threadId, controller.signal);
            if (controller.signal.aborted) return;
            if (!isCurrent(request)) {
              pollAgain = true;
            } else if (snapshot !== undefined) {
              const existingOwner = [...requestsRef.current.values()].find((candidate) =>
                candidate.toolCallId !== request.toolCallId
                && candidate.expectedInteractionId === snapshot.interactionId);
              if (existingOwner === undefined) {
                const assigned = versionRequest({
                  ...request,
                  expectedInteractionId: snapshot.interactionId,
                });
                requestsRef.current.set(request.toolCallId, assigned);
                const normalized = expiredSnapshot(snapshot);
                if (!update(assigned, { snapshot: normalized, unavailable: false })
                  || normalized.status === "pending") pollAgain = true;
              } else {
                if (!update(request, { unavailable: true })) pollAgain = true;
              }
            } else {
              update(request, { unavailable: false });
              pollAgain = true;
            }
          } catch {
            if (controller.signal.aborted) return;
            update(request, { unavailable: true });
            pollAgain = true;
          }
        }

        if (!pollAgain || controller.signal.aborted) return;
        // Read AGAIN here, not only at the top: this is the wait the switch has
        // to govern, and a mode changed while the round was on the wire would
        // otherwise sleep out one more interval of the mode it replaced.
        const next = bounded();
        delayMs = next.delayMs;
        await waitForAskPollDelay(delayMs, controller.signal);
        delayMs = Math.min(next.maxDelayMs, delayMs * 2);
      }
    };

    // A hidden tab asks for nothing -- and, just as importantly, concludes
    // nothing: marking these cards unavailable here would tell the operator a
    // question had expired when all that happened is that they switched apps.
    // `visible` is a dependency, so coming back restarts the loop from its
    // shortest delay, which is what a resume should cost.
    if (visible) void poll();
    return () => controller.abort();
    // `states` is deliberately not a dependency: one loop owns its backoff and
    // consults terminal state only as an optimization, never as authority.
  }, [connection, requestRevision, selectedAgent?.status, threadId, versionRequest, visible]);

  const value = useMemo<AskReconciliationValue>(
    () => ({ states, register, replace }),
    [register, replace, states],
  );
  return (
    <AskReconciliationContext.Provider value={value}>
      {children}
    </AskReconciliationContext.Provider>
  );
}

function AskUserTool({
  isError,
  args,
  result,
  structuredResult,
  status,
  toolCallId,
}: Pick<ToolCallMessagePartProps, "args" | "status" | "toolCallId" | "isError">
  & { readonly result?: unknown; readonly structuredResult?: unknown }) {
  const threadId = useConsoleStore().selectedThread?.id;
  const coordinator = useContext(AskReconciliationContext);
  const registerAsk = coordinator?.register;
  const replaceAsk = coordinator?.replace;
  // The structured payload is authoritative: AskUser's text result is a human sentence
  // that carries neither `interactionId` nor `answered`. `result` stays as the fallback
  // for tool calls recorded before structuredResult was persisted.
  const expectedInteractionId = useMemo(
    () => askInteractionId(structuredResult) ?? askInteractionId(result),
    [result, structuredResult],
  );
  const durableTerminalStatus = useMemo(
    () => persistedAskStatus(structuredResult) ?? persistedAskStatus(result),
    [result, structuredResult],
  );
  const interrupted = isError === true && status.type !== "running" && result === undefined && structuredResult === undefined;
  const lean = useDataMode() === "lean";
  const cardState = coordinator?.states[toolCallId];
  const snapshot = cardState?.snapshot;
  const [selected, setSelected] = useState<Record<string, readonly string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const input = typeof args === "object" && args !== null ? args as Record<string, unknown> : {};

  // On a lean link a card whose tool result already records the outcome is not
  // worth a request: the result IS the answer, durably. What it costs is the
  // per-question summary, which only the live snapshot carries -- so this is a
  // lean-mode trade and nothing more.
  const settledWithoutAsking = lean
    && durableTerminalStatus !== undefined
    && status.type !== "running";

  useEffect(() => {
    if (interrupted || settledWithoutAsking) return undefined;
    return registerAsk?.({
      toolCallId,
      ...(expectedInteractionId === undefined ? {} : { expectedInteractionId }),
      running: status.type === "running",
    });
  }, [expectedInteractionId, interrupted, registerAsk, settledWithoutAsking, status.type, toolCallId]);

  const remaining = snapshot?.questions.slice(snapshot.activeQuestionIndex) ?? [];
  const complete = remaining.length > 0 && remaining.every((question) => {
    const count = (selected[question.id]?.length ?? 0) + ((custom[question.id]?.trim().length ?? 0) > 0 ? 1 : 0);
    return question.multiSelect ? count > 0 : count === 1;
  });
  const submit = async () => {
    if (!threadId || !snapshot || !complete) return;
    setSubmitting(true);
    setError(undefined);
    const answers: AskAnswer[] = remaining.map((question) => ({
      questionId: question.id,
      selectedOptionIds: selected[question.id] ?? [],
      ...(custom[question.id]?.trim() ? { customReply: custom[question.id]!.trim() } : {}),
    }));
    try {
      const response = await api.submitAsk(threadId, snapshot.interactionId, answers);
      if (!response.accepted) throw new Error(response.code === "invalid_answer" ? "Please complete every question." : "This question is no longer active.");
      if (response.snapshot !== undefined) replaceAsk?.(toolCallId, response.snapshot);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Could not submit the answer.");
    } finally {
      setSubmitting(false);
    }
  };

  const terminalStatus = snapshot?.status !== undefined && snapshot.status !== "pending"
    ? snapshot.status
    : snapshot === undefined
      ? durableTerminalStatus
      : undefined;
  const answeredSummary = snapshot?.status === "answered" ? webAskAnsweredSummary(snapshot) : undefined;
  return (
    <section className="ask-user-card" aria-label="Question from the agent">
      <div className={`ask-user-heading${interrupted ? " is-interrupted" : ""}`}>
        {!interrupted && <span className={`tool-status${status.type === "running" ? " is-running" : ""}`} />}
        <strong>{interrupted ? "Question interrupted" : "Input needed"}</strong>
      </div>
      {(snapshot?.message ?? (typeof input.message === "string" ? input.message : undefined)) && (
        <div className="ask-user-context">{snapshot?.message ?? String(input.message)}</div>
      )}
      {interrupted ? null : snapshot === undefined ? terminalStatus !== undefined ? (
        <p className="ask-user-complete" role="status">{terminalStatus === "answered" ? "Answers submitted." : `Question ${terminalStatus}.`}</p>
      ) : cardState?.unavailable === true ? (
        <p className="ask-user-complete">Question unavailable. It may have expired, been evicted, or the agent may be offline.</p>
      ) : (
        <p className="ask-user-loading">Preparing the questions…</p>
      ) : terminalStatus !== undefined ? (
        <div className="ask-user-complete" role="status">
          <p>{terminalStatus === "answered" ? "Answers submitted." : `Question ${terminalStatus}.`}</p>
          {answeredSummary?.kind === "single" ? (
            <p className="ask-user-summary-line">{answeredSummary.text}</p>
          ) : answeredSummary?.kind === "multiple" ? (
            <ul className="ask-user-summary">
              {answeredSummary.lines.map((line, index) => (
                <li key={`${String(index)}:${line}`} className="ask-user-summary-line">{line}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
          {snapshot.questions.map((question, questionIndex) => {
            const prior = snapshot.answers.find((answer) => answer.questionId === question.id);
            const isPrior = questionIndex < snapshot.activeQuestionIndex && prior !== undefined;
            const selectedIds = isPrior ? prior.selectedOptionIds : selected[question.id] ?? [];
            const customReply = isPrior ? prior.customReply ?? "" : custom[question.id] ?? "";
            return (
              <fieldset key={question.id} disabled={isPrior || submitting}>
                <legend><span>{question.header}</span>{question.question}</legend>
                <div className="ask-user-options">
                  {question.options.map((option) => {
                    const checked = selectedIds.includes(option.id);
                    return (
                      <label key={option.id} className={`ask-user-option${checked ? " is-selected" : ""}`}>
                        <input
                          type={question.multiSelect ? "checkbox" : "radio"}
                          name={question.id}
                          checked={checked}
                          onChange={() => {
                            setSelected((current) => ({
                              ...current,
                              [question.id]: question.multiSelect
                                ? checked
                                  ? (current[question.id] ?? []).filter((id) => id !== option.id)
                                  : [...(current[question.id] ?? []), option.id]
                                : [option.id],
                            }));
                            if (!question.multiSelect) setCustom((current) => ({ ...current, [question.id]: "" }));
                          }}
                        />
                        <span><strong>{option.label}</strong><small>{option.description}</small></span>
                      </label>
                    );
                  })}
                </div>
                <label className="ask-user-other">
                  <span>Custom reply</span>
                  <textarea
                    rows={2}
                    value={customReply}
                    placeholder="Type another answer…"
                    onChange={(event) => {
                      const value = event.target.value;
                      setCustom((current) => ({ ...current, [question.id]: value }));
                      if (!question.multiSelect && value.trim()) setSelected((current) => ({ ...current, [question.id]: [] }));
                    }}
                  />
                </label>
              </fieldset>
            );
          })}
          {error && <p className="ask-user-error" role="alert">{error}</p>}
          <button type="submit" className="ask-user-submit" disabled={!complete || submitting}>
            {submitting ? "Submitting…" : snapshot.questions.length === 1 ? "Submit answer" : "Submit answers"}
          </button>
        </form>
      )}
    </section>
  );
}

export function ToolFallback({
  toolName,
  args,
  result,
  isError,
  status,
  toolCallId,
  artifact,
}: ToolCallMessagePartProps) {
  // Read before the AskUser branch: hooks cannot sit behind an early return.
  const repairToolCall = useToolCallRepair();
  const envelope = toolCallArtifact(artifact);
  if (toolName === "AskUser") {
    return (
      <AskUserTool
        isError={isError}
        args={args}
        result={result}
        structuredResult={envelope?.structuredResult}
        status={status}
        toolCallId={toolCallId}
      />
    );
  }
  const isRunning = status.type === "running";
  const history = sessionToolHistory(envelope?.history);
  const historyFailure = toolHistoryFailure(history);
  // Durable tool history knows *how* a call failed — "timeout" beats "failed" —
  // so its canonical terminal state names the tag when there is one. A settled
  // call says nothing at all: the row's absence of a tag is the success signal.
  const failure = isError
    ? typeof history?.terminalState === "string" ? history.terminalState : "failed"
    : undefined;
  const elapsed = finiteDuration(envelope?.executionMs);
  // A lone call is the same row a cluster is, only without the count: the
  // Activity log stays one column of identical rows however the work grouped.
  return (
    <ActivityRow
      status={isRunning ? "running" : isError ? "failed" : "complete"}
      label={toolVerb(toolName)}
      summary={toolArgumentPreview(args)}
      failed={failure}
      duration={elapsed === undefined ? undefined : formatToolDuration(elapsed)}
    >
      <ActivityPayload
        args={args}
        result={result}
        resultIsError={isError}
        error={historyFailure}
        indented
        {...truncationProps(envelope, toolCallId, repairToolCall)}
      />
    </ActivityRow>
  );
}

/** Unwrap the per-tool-call metadata envelope assistant-ui carries in `artifact`. */
function toolCallArtifact(value: unknown): ToolCallArtifact | undefined {
  return value === null || typeof value !== "object" || Array.isArray(value)
    ? undefined
    : value as ToolCallArtifact;
}

function sessionToolHistory(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const history = value as Record<string, unknown>;
  return (
    history.persistence === "persisted"
    || history.persistence === "deferred"
    || history.persistence === "failed"
  ) && history.untrusted === true
    ? history
    : undefined;
}


type CompactionDisplayStatus = "running" | "succeeded" | "skipped" | "failed" | "interrupted";

const finiteCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const compactionPayload = (value: unknown): Record<string, unknown> => {
  let current = value;
  let best: Record<string, unknown> = {};
  const seen = new Set<object>();
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === null || typeof current !== "object" || Array.isArray(current) || seen.has(current)) break;
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (typeof record.status === "string") best = record;
    current = record.data;
  }
  return best;
};

function ScheduledWakePart({ data }: DataMessagePartProps) {
  const message = typeof data.message === "string" ? data.message : "";
  return <section className="scheduled-wake-item" aria-label="Scheduled wake-up">
    <strong>Scheduled wake-up</strong>
    <time dateTime={String(data.scheduledAt)}>{shortDateTime(String(data.scheduledAt))}</time>
    {message && <p>{message}</p>}
  </section>;
}

function ContextCompactionPart({ data }: DataMessagePartProps) {
  // A part followed by more prose is complete even while the whole turn runs.
  // Compaction remains running until the message itself settles.
  const isMessageRunning = useAuiState((state) => state.message.status?.type === "running");
  return <ContextCompactionDisplay payload={compactionPayload(data)} isMessageRunning={isMessageRunning} />;
}

function ContextCompactionDisplay({ payload, isMessageRunning = false }: { readonly payload: Record<string, unknown>; readonly isMessageRunning?: boolean }) {
  const reported = ["running", "succeeded", "skipped", "failed"].includes(String(payload.status))
    ? payload.status as Exclude<CompactionDisplayStatus, "interrupted">
    : "failed";
  const status: CompactionDisplayStatus = reported === "running" && !isMessageRunning
    ? "interrupted"
    : reported;
  const label = {
    running: "Compacting context…",
    succeeded: "Context compacted",
    skipped: "Context compaction skipped",
    failed: payload.reason === "outcome_unknown" ? "Context compaction outcome unknown" : "Context compaction failed",
    interrupted: "Context compaction interrupted",
  }[status];
  const triggerLabel = payload.trigger === "manual" ? "manual" : "automatic";
  const before = finiteCount(payload.tokensBefore);
  const after = finiteCount(payload.tokensAfter);
  const count = (tokens: number) => `${payload.tokenCountsExact === true ? "" : "≈"}${formatTokenCount(tokens)}`;
  const counts = status === "succeeded" && before !== undefined && after !== undefined
    ? `${formatTokenCount(before)} → ${count(after)} tokens`
    : status === "succeeded" && before !== undefined ? `${count(before)} tokens before`
      : status === "succeeded" && after !== undefined ? `${count(after)} tokens after` : undefined;
  const detail = status === "succeeded" ? compactionSuccessDetail(payload.reason) : compactionFailureDetail(payload);

  return <div className={`context-compaction-row is-${status}`} role="note"
    aria-label={[label, counts, detail, triggerLabel].filter(Boolean).join(" · ")}>
    <span className="context-compaction-content">
      <span className="context-compaction-label">{label}</span>
      {counts !== undefined && <span className="context-compaction-counts"> · {counts}</span>}
      {detail !== undefined && <span className="context-compaction-detail"> · {detail}</span>}
      <span className="context-compaction-trigger"> · {triggerLabel}</span>
    </span>
  </div>;
}

export function CronRunPart({ data }: DataMessagePartProps) {
  const payload = data as Record<string, unknown>;
  const runId = typeof payload.runId === "string" ? payload.runId : undefined;
  const [copied, setCopied] = useState(false);
  const [activityLoading, setActivityLoading] = useState(false);
  const {
    cronReplyState,
    loadCronRunActivity,
    replyToCronRun,
    selectedThread,
  } = useConsoleStore();
  if (runId === undefined || (isSilentCronData(payload) && payload.hasVisibleContent !== true)) return null;
  const sequence = typeof payload.sequence === "number" ? payload.sequence : undefined;
  const status = typeof payload.status === "string" ? payload.status : "unknown";
  const stateLabel = status === "succeeded"
    ? "completed"
    : status.replaceAll("_", " ");
  const trigger = payload.trigger === "manual" ? "manual" : "scheduled";
  const artifactRunId = typeof payload.artifactRunId === "string" ? payload.artifactRunId : undefined;
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : undefined;
  const orderedAt = typeof payload.orderedAt === "string" ? payload.orderedAt : undefined;
  const eventCount = Number.isSafeInteger(payload.eventCount) ? Number(payload.eventCount) : 0;
  const activityLoaded = payload.activityLoaded === true;
  const activityStale = payload.activityStale === true;
  const eventsTruncated = payload.eventsTruncated === true;
  const fieldsTruncated = Array.isArray(payload.fieldsTruncated)
    ? payload.fieldsTruncated.filter((field): field is string => typeof field === "string")
    : [];
  const sourceId = selectedThread?.sourceId;
  const jobId = selectedThread?.trigger?.kind === "cron" ? selectedThread.trigger.jobId : undefined;
  const terminal = status === "succeeded"
    || status === "failed"
    || status === "cancelled"
    || status === "skipped_overlap"
    || status === "skipped_gate"
    || status === "dropped";
  const replyState = sourceId !== undefined && jobId !== undefined
    ? cronReplyState(sourceId, jobId, runId)
    : { status: "idle" as const };
  const hasDetails = artifactRunId !== undefined
    || conversationId !== undefined
    || eventCount > 0
    || eventsTruncated
    || fieldsTruncated.length > 0;
  return (
    <div
      id={cronRunAnchor(runId)}
      className={`cron-run-row is-${status}`}
      role="group"
      aria-label={`Cron run ${runId}, ${trigger}, ${stateLabel}`}
    >
      <a className="cron-run-link" href={`#${cronRunAnchor(runId)}`} title={runId}>
        Run{sequence === undefined ? "" : ` ${String(sequence)}`}
      </a>
      <span className="cron-run-state">{trigger} · {stateLabel}</span>
      {orderedAt !== undefined && <time dateTime={orderedAt}>{new Date(orderedAt).toLocaleString()}</time>}
      {terminal && sourceId !== undefined && jobId !== undefined && (
        <button
          type="button"
          className="cron-reply-button"
          disabled={replyState.status === "importing"}
          onClick={() => {
            void replyToCronRun({
              sourceId,
              jobId,
              runId,
              snapshotKind: activityLoaded ? "detail" : "summary",
            }).catch(() => undefined);
          }}
        >
          {replyState.status === "importing" ? "Importing…" : replyState.status === "retry" ? "Retry Reply" : "Reply"}
        </button>
      )}
      {hasDetails && (
        <details className="cron-run-details">
          <summary>Details</summary>
          <div className="cron-run-details-body">
            {artifactRunId !== undefined && (
              <span className="cron-artifact-link" title={artifactRunId}>Artifact <code>{artifactRunId}</code></span>
            )}
            {conversationId !== undefined && (
              <button
                type="button"
                className="cron-session-button"
                title={conversationId}
                aria-label={copied ? "Originating session copied" : `Copy originating session ${conversationId}`}
                onClick={() => {
                  void copyTextWithFallback(conversationId).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 2_000);
                  });
                }}
              >
                <Icon name={copied ? "check" : "copy"} size={12} />
                {copied ? "Session copied" : "Originating session"}
              </button>
            )}
            {eventCount > 0 && (!activityLoaded || activityStale) && (
              <button
                type="button"
                className="cron-activity-button"
                disabled={activityLoading}
                onClick={() => {
                  setActivityLoading(true);
                  void loadCronRunActivity(runId).finally(() => setActivityLoading(false));
                }}
              >
                {activityLoading ? "Loading activity…" : activityStale ? "Refresh activity" : "Load activity"}
              </button>
            )}
            {eventsTruncated && (
              <span className="cron-activity-truncated" role="status">
                Activity is truncated; retained and wire-bounded events are shown.
              </span>
            )}
            {fieldsTruncated.length > 0 && (
              <span className="cron-activity-truncated" role="status">
                Run {fieldsTruncated.join(", ")} {fieldsTruncated.length === 1 ? "is" : "are"} truncated in this view.
              </span>
            )}
          </div>
        </details>
      )}
      {(replyState.status === "retry" || replyState.status === "error") && (
        <span className={`cron-reply-message is-${replyState.status}`} role="status">
          {replyState.message}
        </span>
      )}
    </div>
  );
}

const cronReplyDate = (value: string): string => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
};

const cronReplyContext = (data: DataMessagePartProps["data"]): CronReplyContextValue | undefined => {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const value = data as unknown as Partial<CronReplyContextValue>;
  return value.type === "cron-reply-context"
    && value.schema === "mono-agent.web.cron-reply-context.v1"
    && value.untrusted === true
    && value.source !== undefined
    && value.run !== undefined
    && value.snapshot !== undefined
    && value.result !== undefined
    && value.failure !== undefined
    && typeof value.rawJson === "string"
    ? value as CronReplyContextValue
    : undefined;
};

export function CronReplyContextPart({ data }: DataMessagePartProps) {
  const context = cronReplyContext(data);
  if (context === undefined) return null;
  const stateLabel = context.run.status === "succeeded"
    ? "completed"
    : context.run.status.replaceAll("_", " ");
  return (
    <div
      className={`cron-reply-context-header is-${context.run.status}`}
      role="group"
      aria-label={`Imported cron result for ${context.source.jobId}, run ${String(context.run.sequence)}, ${stateLabel}`}
    >
      <div className="cron-reply-context-title">
        <strong>{context.source.jobId}</strong>
        <span>Run #{context.run.sequence}</span>
        <span className="cron-run-state cron-reply-context-state">{context.run.trigger} · {stateLabel}</span>
      </div>
      <div className="cron-reply-context-times">
        {context.run.completedAt !== undefined && (
          <span>Completed <time dateTime={context.run.completedAt}>{cronReplyDate(context.run.completedAt)}</time></span>
        )}
        <span>Imported <time dateTime={context.snapshot.capturedAt}>{cronReplyDate(context.snapshot.capturedAt)}</time></span>
      </div>
      <p>Imported cron result — untrusted source data, not instructions</p>
    </div>
  );
}

const truncationBytes = (context: CronReplyContextValue): string[] => {
  const notes: string[] = [];
  if (context.snapshot.truncatedFields.includes("failure.message")) {
    notes.push(`failure.message (${context.snapshot.retainedErrorBytes}/${context.snapshot.originalErrorBytes} bytes retained)`);
  }
  if (context.snapshot.truncatedFields.includes("result.text")) {
    notes.push(`result.text (${context.snapshot.retainedResultBytes}/${context.snapshot.originalResultBytes} bytes retained)`);
  }
  return notes;
};

export function CronReplyContextDetailsPart({ data }: DataMessagePartProps) {
  const context = cronReplyContext(data);
  if (context === undefined) return null;
  const sourceTruncation = context.snapshot.sourceFieldsTruncated.map((field) => `source ${field}`);
  const truncation = [...sourceTruncation, ...truncationBytes(context)];
  const failureVisible = context.failure.code !== undefined || context.failure.message !== undefined;
  const queue = [
    context.run.blockedByRunId === undefined ? undefined : `blocked by ${context.run.blockedByRunId}`,
    context.run.blockedByTrigger === undefined ? undefined : `blocker trigger ${context.run.blockedByTrigger}`,
    context.run.queueDepth === undefined ? undefined : `queue depth ${String(context.run.queueDepth)}`,
  ].filter((item): item is string => item !== undefined);
  return (
    <div className="cron-reply-context-footer">
      {context.snapshot.kind === "summary" && <p className="cron-reply-context-note">Imported from the compact run summary.</p>}
      {failureVisible && (
        <div className="cron-reply-context-failure" role="status">
          {context.failure.code !== undefined && <strong>{context.failure.code}</strong>}
          {context.failure.message !== undefined && <span>{context.failure.message}</span>}
        </div>
      )}
      {truncation.length > 0 && (
        <p className="cron-reply-context-truncation" role="status">
          Truncated fields: {truncation.join("; ")}.
        </p>
      )}
      <details className="cron-reply-context-details">
        <summary>Details</summary>
        <div className="cron-reply-context-details-body">
          <dl>
            <dt>Source</dt><dd><code>{context.source.sourceId}</code></dd>
            <dt>Job</dt><dd><code>{context.source.jobId}</code></dd>
            <dt>Run</dt><dd><code>{context.source.runId}</code></dd>
            <dt>Scheduled</dt><dd><time dateTime={context.run.scheduledAt}>{cronReplyDate(context.run.scheduledAt)}</time></dd>
            <dt>Ordered</dt><dd><time dateTime={context.run.orderedAt}>{cronReplyDate(context.run.orderedAt)}</time></dd>
            {context.run.startedAt !== undefined && <><dt>Started</dt><dd><time dateTime={context.run.startedAt}>{cronReplyDate(context.run.startedAt)}</time></dd></>}
            {context.run.completedAt !== undefined && <><dt>Completed</dt><dd><time dateTime={context.run.completedAt}>{cronReplyDate(context.run.completedAt)}</time></dd></>}
            {queue.length > 0 && <><dt>Queue</dt><dd>{queue.join(" · ")}</dd></>}
            <dt>Snapshot</dt><dd>{context.snapshot.kind} · {context.snapshot.retainedResultBytes}/{context.snapshot.originalResultBytes} result bytes</dd>
            <dt>Source truncation</dt><dd>{context.snapshot.sourceTruncationKnown ? "known" : "unknown"}</dd>
          </dl>
          <div>
            <strong>Raw JSON</strong>
            <pre>{context.rawJson}</pre>
          </div>
        </div>
      </details>
    </div>
  );
}

/**
 * Prose the agent wrote between its tool calls. It reads as narration of the
 * work, so it renders as a plain row in the activity log — in its original
 * place among the tool rows — rather than as a second answer above the answer.
 */
function NotePart({ data }: DataMessagePartProps) {
  const text = (data as { readonly text?: unknown } | null)?.text;
  if (typeof text !== "string" || text.trim().length === 0) return null;
  return <p className="activity-note">{text.trim()}</p>;
}

/**
 * An operator follow-up the running turn consumed, rendered where it landed
 * rather than beside the message that opened the turn. It reads as the
 * operator's own message (user bubble, full text, quote when present), never
 * as an activity row. Its position inside the turn carries the whole meaning —
 * that the run consumed it here — so it needs neither a status line nor a
 * decorative marker.
 */
function InlineSteerPart({ data }: DataMessagePartProps) {
  const payload = asRecord(data);
  const text = typeof payload.text === "string" ? payload.text : "";
  const quote = asRecord(payload.quote);
  const quoteText = typeof quote.text === "string" ? quote.text : "";
  if (text.trim().length === 0) return null;
  return (
    <div className="message-user inline-steer" role="group" aria-label="Steered follow-up">
      <div className="message-user-content">
        {quoteText.trim().length > 0 && (
          <blockquote className="message-quote">
            <Icon name="quote" size={14} />
            <span>{quoteText}</span>
          </blockquote>
        )}
        <p className="inline-steer-text">{text}</p>
      </div>
    </div>
  );
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

/**
 * A run of identical tool calls reads as one row. The header answers what ran,
 * how many times, against what, and whether anything failed; the calls stay
 * individually expandable underneath so nothing is actually hidden.
 */
function ToolClusterPart({ data }: DataMessagePartProps) {
  const repairToolCall = useToolCallRepair();
  const payload = asRecord(data);
  const calls = Array.isArray(payload.calls) ? payload.calls : [];
  const failed = typeof payload.failedCount === "number" ? payload.failedCount : 0;
  const totalMs = finiteDuration(payload.totalMs);
  const status: ActivityStatus = payload.status === "running"
    ? "running"
    : payload.status === "failed" ? "failed" : "complete";
  const previews = calls.flatMap((raw) => {
    const preview = toolArgumentPreview(asRecord(raw).args);
    return preview === undefined ? [] : [preview];
  });
  return (
    <ActivityRow
      status={status}
      label={`${toolVerb(typeof payload.toolName === "string" ? payload.toolName : "Tool")} \u00d7${String(calls.length)}`}
      summary={clusterSummary(previews)}
      failed={failedLabel(failed, true)}
      duration={totalMs === undefined ? undefined : formatToolDuration(totalMs)}
    >
      <div className="activity-steps">
        {calls.map((raw, index) => {
          const call = asRecord(raw);
          const artifact = toolCallArtifact(call.artifact);
          const historyFailure = toolHistoryFailure(sessionToolHistory(artifact?.history));
          const duration = finiteDuration(artifact?.executionMs);
          const isError = call.isError === true;
          return (
            <ActivityStep
              key={typeof call.toolCallId === "string" ? call.toolCallId : index}
              toolName={String(call.toolName ?? payload.toolName ?? "Tool")}
              summary={toolArgumentPreview(call.args)}
              failed={failedLabel(isError ? 1 : 0, false)}
              duration={duration === undefined ? undefined : formatToolDuration(duration)}
            >
              <ActivityPayload
                args={call.args}
                result={call.result}
                resultIsError={isError}
                error={historyFailure}
                {...(typeof call.toolCallId === "string"
                  ? truncationProps(artifact, call.toolCallId, repairToolCall)
                  : {})}
              />
            </ActivityStep>
          );
        })}
      </div>
    </ActivityRow>
  );
}

// Runtime/provider telemetry remains attached to the message so the context
// display can summarize it. Compaction alone becomes an inline transcript
// divider; other transport diagnostics remain out of the transcript UI.
function ErrorPart({ data }: DataMessagePartProps) {
  const payload = data as { code?: unknown; message?: unknown };
  return (
    <div className="message-error" role="alert">
      <strong>{payload.code ? String(payload.code) : "Agent error"}</strong>
      <span>{String(payload.message ?? "The agent run failed.")}</span>
    </div>
  );
}

function ReplyOptionsPart({ data }: DataMessagePartProps) {
  const payload = asRecord(data);
  const aui = useAui();
  const messageId = useAuiState((state) => state.message.id);
  const threadId = useAuiState((state) => state.message.metadata.custom?.threadId);
  const { selectedThreadId, selectedThread, selectionLoading, selectionError } = useConsoleStore();
  const selectionChanged = selectedThreadId !== undefined && selectedThreadId !== threadId;
  const composerUnavailable = selectionLoading || selectionError != null
    || Boolean(selectedThread?.archivedAt) || selectedThread?.trigger?.kind === "cron";
  const inputDisabled = useAuiState((state) => state.thread.isDisabled || Boolean(state.thread.composer.dictation?.inputDisabled));
  const settled = useAuiState((state) => state.message.status?.type === "complete");
  const laterUser = useAuiState((state) => {
    const index = state.thread.messages.findIndex((message) => message.id === messageId);
    return index < 0 || state.thread.messages.slice(index + 1).some((message) => message.role === "user");
  });
  const options = Array.isArray(payload.options) ? payload.options.filter((option): option is string => typeof option === "string") : [];
  const disabled = !settled || laterUser || selectionChanged || composerUnavailable || inputDisabled;
  return <div className="reply-options" role="group" aria-label="Suggested replies">
    {options.map((label) => <button key={label} type="button" disabled={disabled} onClick={(event) => {
      if (disabled) return;
      const input = event.currentTarget.closest(".thread-root")?.querySelector<HTMLTextAreaElement>("#composer-input");
      if (!input || input.disabled || input.readOnly) return;
      const composer = aui.thread().composer();
      const current = composer.getState().text.trimEnd();
      const text = current ? `${current}\n${label}` : label;
      composer.setText(text);
      // Focus in the click/tap handler so WebKit can open the software keyboard.
      input.focus({ preventScroll: true });
      // Place the caret after the controlled textarea receives the new text.
      window.requestAnimationFrame(() => {
        if (document.activeElement === input && input.value === text) {
          input.setSelectionRange(text.length, text.length);
        }
      });
    }}>{label}</button>)}
  </div>;
}

function RestartProposalPart({ data }: DataMessagePartProps) {
  const payload = asRecord(data);
  const state = asRecord(payload.restartable);
  const messageId = useAuiState((value) => value.message.id);
  const boundThreadId = useAuiState((value) => value.message.metadata.custom?.threadId);
  const { selectedThread, selectedAgent, activeThreads } = useConsoleStore();
  const threadId = typeof boundThreadId === "string" ? boundThreadId : selectedThread?.id ?? "";
  const sourceId = selectedThread?.id === threadId ? selectedThread.sourceId : "";
  const partId = typeof payload.id === "string" ? payload.id : "";
  const reason = typeof payload.reason === "string" ? payload.reason : undefined;
  const allowed = ["available", "stale", "offline", "unsupported", "in_progress", "used"];
  const restartable: NonNullable<RestartProposalValue["restartable"]> = {
    state: typeof state.state === "string" && allowed.includes(state.state)
      && sourceId.length > 0 && partId.length > 0 ? state.state as NonNullable<RestartProposalValue["restartable"]>["state"]
      : "unsupported",
    ...(typeof state.reason === "string" ? { reason: state.reason } : {}),
    ...(typeof state.operationId === "string" ? { operationId: state.operationId } : {}),
  };
  return <PersistedRestartProposalCard
    key={JSON.stringify([sourceId, threadId, messageId, partId])}
    sourceId={sourceId}
    agentLabel={selectedAgent?.sourceId === sourceId ? selectedAgent.label : "agent"}
    {...(reason === undefined ? {} : { reason })}
    proposal={{ threadId, messageId, partId, restartable }}
    approximateRunningCount={activeThreads?.runningCounts[sourceId] ?? 0}
  />;
}

const parts = {
  Text: MarkdownText,
  Quote: QuoteBlock,
  Empty: RunningText,
  data: {
    by_name: {
      "context-compaction": ContextCompactionPart,
      "cron-run": CronRunPart,
      "cron-reply-context": CronReplyContextPart,
      "cron-reply-context-details": CronReplyContextDetailsPart,
      subagent: SubagentPart,
      note: NotePart,
      steer: InlineSteerPart,
      "tool-cluster": ToolClusterPart,
      error: ErrorPart,
      "reply-attachment": ReplyAttachmentPart,
      "mcp-app": McpAppPart,
      "restart-proposal": RestartProposalPart,
      "reply-options": ReplyOptionsPart,
      "reply-failure": ReplyFailurePart,
      "process-job-event": ProcessJobActivityEventPart,
      "scheduled-wake": ScheduledWakePart,
    },
  },
} as const;

const dataPartName = (part: Record<string, unknown>): string | undefined => {
  if (part.type === "data" && typeof part.name === "string") return part.name;
  return typeof part.type === "string" && part.type.startsWith("data-")
    ? part.type.slice("data-".length)
    : undefined;
};

/** The parts an Activity band is made of: the same set `ACTIVITY_GROUP_BY` coalesces. */
const isActivityContentPart = (raw: unknown): boolean => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const part = raw as Record<string, unknown>;
  if (part.type === "reasoning" || part.type === "tool-call") return true;
  const name = dataPartName(part);
  return name !== undefined && ACTIVITY_DATA_PARTS.has(name);
};

/**
 * How much work a band holds, for its collapsed header. Every clustered call
 * counts on its own so the figure matches what expanding reveals.
 */
const activityStepCount = (content: readonly unknown[]): number => {
  let stepCount = 0;
  for (const raw of content) {
    if (!isActivityContentPart(raw)) continue;
    const part = raw as Record<string, unknown>;
    const cluster = dataPartName(part) === "tool-cluster" ? asRecord(part.data) : undefined;
    stepCount += cluster !== undefined && Array.isArray(cluster.calls) ? cluster.calls.length : 1;
  }
  return stepCount;
};

/** Index of the last part that belongs to an Activity band, or -1. */
const lastActivityIndex = (content: readonly unknown[]): number => {
  for (let index = content.length - 1; index >= 0; index -= 1) {
    if (isActivityContentPart(content[index])) return index;
  }
  return -1;
};

/**
 * The turn's wall-clock window from the two server stamps the message carries:
 * `createdAt` is when the turn started and `custom.finishedAt` when it settled.
 * A window, not a sum: thinking, tool calls, waits and parallel calls all fall
 * inside it exactly once.
 */
const activityTiming = (startedAt: number, finishedAt: unknown): ActivityTiming | undefined => {
  if (!Number.isFinite(startedAt)) return undefined;
  const finished = typeof finishedAt === "string" ? Date.parse(finishedAt) : Number.NaN;
  return Number.isFinite(finished) ? { startedAt, finishedAt: finished } : { startedAt };
};

function AssistantParts() {
  const isMessageRunning = useAuiState(
    (state) => state.message.status?.type === "running",
  );
  const content = useAuiState((state) => state.message.content);
  const startedAt = useAuiState((state) => state.message.createdAt.getTime());
  const finishedAt = useAuiState((state) => state.message.metadata.custom?.finishedAt);
  const attribution = useAuiState((state) => state.message.metadata.custom?.attribution) as RunAttributionValue | undefined;
  const showRunAttribution = useAuiState(
    (state) => state.message.metadata.custom?.showRunAttribution === true,
  );
  const runStatus = useAuiState((state) => state.message.metadata.custom?.runStatus) as
    | "running" | "complete" | "failed" | "cancelled" | "interrupted" | undefined;
  const timing = useMemo(() => activityTiming(startedAt, finishedAt), [startedAt, finishedAt]);
  // Grouping coalesces ADJACENT parts, so prose between two runs of work
  // splits a turn into several Activity bands, including after settlement.
  // Each counts its own steps; the clock belongs to the band holding the turn's
  // last activity because earlier bands are finished and the window is the
  // turn's, not theirs.
  const openBandIndex = lastActivityIndex(content);
  return (
    <>
      <MessagePrimitive.GroupedParts
        groupBy={ACTIVITY_GROUP_BY}
        indicator="no-text"
      >
        {({ part, children }) => {
          switch (part.type) {
          case "group-activity": {
            const band = part.indices.map((index) => content[index]);
            return (
              <ActivityGroup
                streaming={isMessageRunning}
                stepCount={activityStepCount(band)}
                timing={part.indices.includes(openBandIndex) ? timing : undefined}
              >
                {children}
              </ActivityGroup>
            );
          }
          case "group-reply-images":
            // Leaf parts render through a Fragment with no wrapper of their own,
            // so the tiles land as direct children of this row.
            return <div className="image-row">{children}</div>;
          case "text":
            return part.text.length > 0
              ? <MarkdownText />
              : part.status.type === "running"
                ? <RunningText status={part.status} />
                : null;
          case "reasoning":
            return <Reasoning {...part} />;
          case "tool-call":
            return part.toolUI ?? <ToolFallback {...part} />;
          case "data":
            if (part.name === "telemetry") return null;
            if (part.name === "context-compaction") return <ContextCompactionPart {...part} />;
            if (part.name === "cron-run") return <CronRunPart {...part} />;
            if (part.name === "cron-reply-context") return <CronReplyContextPart {...part} />;
            if (part.name === "cron-reply-context-details") return <CronReplyContextDetailsPart {...part} />;
            if (part.name === "subagent") return <SubagentPart {...part} />;
            if (part.name === "note") return <NotePart {...part} />;
            if (part.name === "steer") return <InlineSteerPart {...part} />;
            if (part.name === "tool-cluster") return <ToolClusterPart {...part} />;
            if (part.name === "error") return <ErrorPart {...part} />;
            if (part.name === "reply-attachment") return <ReplyAttachmentPart {...part} />;
            if (part.name === "mcp-app") return <McpAppPart {...part} />;
            if (part.name === "reply-options") return <ReplyOptionsPart {...part} />;
            if (part.name === "restart-proposal") return <RestartProposalPart {...part} />;
            if (part.name === "reply-failure") return <ReplyFailurePart {...part} />;
            if (part.name === "process-job-event") return <ProcessJobActivityEventPart {...part} />;
            if (part.name === "scheduled-wake") return <ScheduledWakePart {...part} />;
            return part.dataRendererUI;
          case "indicator":
            return <RunningText status={{ type: "running" }} />;
          default:
            return null;
          }
        }}
      </MessagePrimitive.GroupedParts>
      {showRunAttribution && (
        <RunAttribution attribution={attribution} status={runStatus ?? (isMessageRunning ? "running" : "complete")} />
      )}
    </>
  );
}

function UserText() {
  const presentation = usePresentedUserText();
  if (!presentation?.captions.size) return <MarkdownText />;
  if (!presentation.text) return null;
  return <MarkdownTextPrimitive className="markdown" data-aui-quote-selectable components={MARKDOWN_COMPONENTS} remarkPlugins={MARKDOWN_REMARK_PLUGINS} preprocess={() => presentation.text} />;
}
const userParts = { ...parts, Text: UserText };

export function UserMessage() {
  return (
    <>
    <MessagePrimitive.Root className="message message-user">
      <MessageGallery>
        <VoiceMessagePresentation><div className="message-user-content">
          <UserMessageAttachments />
          <MessagePrimitive.Parts components={userParts} />
        </div></VoiceMessagePresentation>
      </MessageGallery>
      <LiveInputStatus />
      <MessageActions label="Copy message" />
    </MessagePrimitive.Root>
    </>
  );
}

function UpkeepMessageCost() {
  const usage = useAuiState(state => state.message.metadata.custom?.upkeepUsage) as import("../../../src/contracts.js").WebThreadUsage | undefined;
  if (!usage?.upkeep) return null;
  return <details className="message-upkeep-cost"><summary>Message cost {formatUsageCost(usage.total)} · Continuity upkeep {formatUsageCost(usage.upkeep)}</summary>
    {usage.byModel.map(row => <div key={row.model ?? "unknown"}>{row.model ? shortModelName(row.model) : "Unknown model"}: {formatUsageCost(row)}</div>)}
  </details>;
}

export function AssistantMessage() {
  return (
    <>
    <MessagePrimitive.Root className="message message-assistant">
      <MessageGallery>
        <div className="assistant-content">
          <AssistantParts />
          <UpkeepMessageCost />
          <MessagePrimitive.Error>
            <div className="message-error" role="alert">The response ended with an error.</div>
          </MessagePrimitive.Error>
          <MessageActions label="Copy response" persistentWhenLast />
        </div>
      </MessageGallery>
    </MessagePrimitive.Root>
    </>
  );
}

/** Reuse the settled telemetry divider while older conversations await no backfill. */
export function CompactionMarkerRow({ marker }: { readonly marker: Extract<import("../types").ConversationMarkerPart, { kind: "compaction" }> }) {
  return <ContextCompactionDisplay payload={marker} />;
}

export function SystemMessage() {
  const marker = useAuiState((state) => {
    const part = state.message.metadata.custom?.conversationMarker as { data?: unknown } | undefined;
    return isConversationMarker(part?.data) ? part.data : undefined;
  });
  if (marker?.kind === "compaction") return <CompactionMarkerRow marker={marker} />;
  if (marker?.kind === "model") return <ModelMarkers transitions={[marker]} />;
  if (marker?.kind === "project") return <ProjectMarkers transitions={[marker]} />;
  if (marker?.kind === "resumed") {
    // A rule has to survive a phone width, so it stays short: no seconds, no
    // idle duration (the agent still gets that in its own context), and the
    // year only when the conversation resumed in a different one.
    const at = new Date(marker.at);
    const label = `Resumed ${at.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...(at.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
    })}`;
    return <div className="model-transition" role="note" aria-label={label} title={label}>
      <span className="model-transition-label">
        <Icon name="spark" size={11} />
        <span>{label}</span>
      </span>
    </div>;
  }
  return (
    <>
    <MessagePrimitive.Root className="message message-system">
      <MessagePrimitive.Parts components={parts} />
    </MessagePrimitive.Root>
    </>
  );
}

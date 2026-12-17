import { TextMessagePartProvider } from "@assistant-ui/react";
import { useState } from "react";
import type { AskAnswer, AskSnapshot } from "../types";
import { Icon, type IconName } from "./Icon";
import { MessageMarkdown } from "./MessageMarkdown";

export type AskUserAnsweredSummary =
  | { readonly kind: "single"; readonly text: string }
  | { readonly kind: "multiple"; readonly lines: readonly string[] };

export type AskUserCardState =
  | {
    readonly status: "pending";
    readonly snapshot: AskSnapshot;
    readonly submitting: boolean;
    readonly error: string | undefined;
    readonly onSubmit: (answers: AskAnswer[]) => void;
  }
  | { readonly status: "answered"; readonly summary?: AskUserAnsweredSummary | undefined }
  | { readonly status: "interrupted" | "unavailable" | "loading" | Exclude<AskSnapshot["status"], "pending" | "answered"> };

// Tool context used to be plain text; formatting it should not start fetching
// remote images as soon as the card appears or history is loaded.
const DISALLOWED_CONTEXT_ELEMENTS = ["img"];

const TITLES: Record<AskUserCardState["status"], string> = {
  pending: "Input required",
  answered: "Answered",
  expired: "Question expired",
  cancelled: "Question cancelled",
  interrupted: "Question interrupted",
  unavailable: "Question unavailable",
  loading: "Preparing the questions…",
};

// One quiet glyph per state; only the pending card uses the warning colour.
const GLYPHS: Record<AskUserCardState["status"], IconName> = {
  pending: "alert",
  answered: "check",
  expired: "clock",
  cancelled: "close",
  interrupted: "stop",
  unavailable: "alert",
  loading: "more",
};

export function AskUserCard({ state, message, toolCallId }: {
  readonly state: AskUserCardState;
  readonly message?: string | undefined;
  /** The call this card answers; an Inbox question lands on it. */
  readonly toolCallId?: string | undefined;
}) {
  // Keep the draft with the card: a temporarily unavailable snapshot can recover.
  const [selected, setSelected] = useState<Record<string, readonly string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const pending = state.status === "pending" ? state : undefined;
  const snapshot = pending?.snapshot;
  const remaining = snapshot?.questions.slice(snapshot.activeQuestionIndex) ?? [];
  const complete = remaining.length > 0 && remaining.every((question) => {
    const count = (selected[question.id]?.length ?? 0) + ((custom[question.id]?.trim().length ?? 0) > 0 ? 1 : 0);
    return question.multiSelect ? count > 0 : count === 1;
  });
  const submit = () => {
    if (!pending || !complete || pending.submitting) return;
    pending.onSubmit(remaining.map((question) => ({
      questionId: question.id,
      selectedOptionIds: selected[question.id] ?? [],
      ...(custom[question.id]?.trim() ? { customReply: custom[question.id]!.trim() } : {}),
    })));
  };
  const context = message ? (
    <TextMessagePartProvider text={message}>
      <MessageMarkdown className="markdown ask-user-context" smooth={false} skipHtml disallowedElements={DISALLOWED_CONTEXT_ELEMENTS} />
    </TextMessagePartProvider>
  ) : null;
  const summary = state.status === "answered" ? state.summary : undefined;
  const { submitting, error } = pending ?? {};

  return (
    <section className={`ask-user-card${pending ? " is-pending" : ` is-${state.status}`}`} aria-label="Question from the agent" data-ask-tool-call={toolCallId}>
      <div className="ask-user-status" role="status">
        <h3 className="ask-user-heading">
          <span className="ask-user-glyph" aria-hidden="true"><Icon name={GLYPHS[state.status]} size={pending ? 15 : 12} strokeWidth={pending ? 2 : 2.4} /></span>
          {TITLES[state.status]}
        </h3>
        {summary?.kind === "single" ? (
          <p className="ask-user-summary-line">{summary.text}</p>
        ) : summary?.kind === "multiple" ? (
          <ul className="ask-user-summary">
            {summary.lines.map((line, index) => (
              <li key={`${String(index)}:${line}`} className="ask-user-summary-line">{line}</li>
            ))}
          </ul>
        ) : null}
      </div>
      {state.status === "unavailable" && <p className="ask-user-note">It may have expired, been evicted, or the agent may be offline.</p>}
      {context && (pending || state.status === "loading" ? context : (
        <details className="ask-user-context-details">
          {/* Pointer presses must not leave a focus ring on the toggle; keyboard focus still shows one. */}
          <summary onMouseDown={(event) => event.preventDefault()}>
            <Icon name="chevron" size={12} strokeWidth={2.4} />
            Question context
          </summary>
          {context}
        </details>
      ))}
      {snapshot && (
        <form onSubmit={(event) => { event.preventDefault(); submit(); }}>
          {snapshot.questions.map((question, questionIndex) => {
            const prior = snapshot.answers.find((answer) => answer.questionId === question.id);
            const isPrior = questionIndex < snapshot.activeQuestionIndex && prior !== undefined;
            const selectedIds = isPrior ? prior.selectedOptionIds : selected[question.id] ?? [];
            const customReply = isPrior ? prior.customReply ?? "" : custom[question.id] ?? "";
            // Non-blank text is submitted (alongside any options in multi-select), so it
            // carries the same selected-answer treatment as a chosen option.
            const customSelected = customReply.trim().length > 0;
            return (
              // A wrapper carries the separator: a legend straddles its fieldset's top edge.
              <div key={question.id} className="ask-user-question">
                <fieldset disabled={isPrior || submitting}>
                  <legend>
                    <span className="ask-user-question-meta">
                      <span className="ask-user-question-chip">{question.header}</span>
                      {snapshot.questions.length > 1 && (
                        <span><span className="sr-only">Question </span>{questionIndex + 1} of {snapshot.questions.length}</span>
                      )}
                      {isPrior && <span>Answered</span>}
                    </span>
                    <span className="ask-user-question-text">{question.question}</span>
                  </legend>
                  <div className="ask-user-options">
                    {question.options.map((option) => {
                      const checked = selectedIds.includes(option.id);
                      return (
                        <label key={option.id} className={`ask-user-option${checked ? " is-selected" : ""}`}>
                          <span className="ask-user-control">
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
                            {question.multiSelect && <Icon name="check" size={12} strokeWidth={3} />}
                          </span>
                          <span className="ask-user-option-text"><strong>{option.label}</strong><small>{option.description}</small></span>
                        </label>
                      );
                    })}
                  </div>
                  <label className={`ask-user-other${customSelected ? " is-selected" : ""}`}>
                    <span className="sr-only">Custom reply</span>
                    {customSelected && (
                      <span className="ask-user-other-mark" aria-hidden="true"><Icon name="check" size={10} strokeWidth={3} /></span>
                    )}
                    <textarea
                      rows={2}
                      value={customReply}
                      placeholder="Or write your own answer…"
                      onChange={(event) => {
                        const value = event.target.value;
                        setCustom((current) => ({ ...current, [question.id]: value }));
                        if (!question.multiSelect && value.trim()) setSelected((current) => ({ ...current, [question.id]: [] }));
                      }}
                    />
                  </label>
                </fieldset>
              </div>
            );
          })}
          {error && <p className="ask-user-error" role="alert">{error}</p>}
          <div className="ask-user-actions">
            <button type="submit" className="ask-user-submit" disabled={!complete || submitting}>
              {submitting ? "Submitting…" : snapshot.questions.length === 1 ? "Submit answer" : "Submit answers"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

import { useEffect, useId, useRef, type ReactNode, type Ref } from "react";
// The segment, shimmer and panel styles are the host update panel's. Each
// surface that renders this imports them here, so a chat card is styled even
// when Settings and Updates have never loaded.
import "../host-updates/host-updates.css";
import "./lifecycle-progress.css";

/**
 * A step's state is evidence, not a time estimate: `unknown` is a step whose
 * outcome could not be confirmed (its label says so), never success.
 */
export type LifecycleStepState = "done" | "active" | "pending" | "unknown";
export interface LifecycleStep { readonly label: string; readonly state: LifecycleStepState }

const spoken: Record<Exclude<LifecycleStepState, "unknown">, string> = { done: "done", active: "in progress", pending: "pending" };

/** The segmented steps of Save & restart, Undo & restart and agent restart. */
export function LifecycleSteps({ label, steps }: { readonly label: string; readonly steps: readonly LifecycleStep[] }) {
  return <ol className="lifecycle-steps" aria-label={label}>
    {steps.map(({ label: step, state }) => <li key={step} data-state={state} aria-current={state === "active" ? "step" : undefined}>
      <span className="host-update-bar-segment" data-indeterminate={state === "active" ? "" : undefined} aria-hidden="true">
        {state === "done" && <span className="host-update-bar-fill" style={{ width: "100%" }} />}
      </span>
      {step}{state !== "unknown" && <span className="sr-only">, {spoken[state]}</span>}
    </li>)}
  </ol>;
}

export interface LifecycleProgressProps {
  /** The action this panel reports, e.g. "Save & restart". */
  readonly eyebrow: ReactNode;
  readonly title: ReactNode;
  /** `active` while work is in flight; terminal panels say how it ended. */
  readonly result: "active" | "succeeded" | "interrupted";
  readonly steps?: { readonly label: string; readonly items: readonly LifecycleStep[] };
  /** Under the title, inside the heading block. */
  readonly note?: ReactNode;
  /** One paragraph under the steps. */
  readonly detail?: ReactNode;
  readonly action?: ReactNode;
  readonly className?: string;
  readonly headingLevel?: 2 | 3;
  readonly headingRef?: Ref<HTMLHeadingElement>;
  /** Announce title changes. Off where the surrounding screen already announces them. */
  readonly live?: boolean;
  /** Move focus to the title once, on mount: the control that started the work has gone. */
  readonly focusOnMount?: boolean;
  readonly children?: ReactNode;
}

/** One panel for lifecycle work that interrupts an agent, wherever it is shown. */
export function LifecycleProgress({
  eyebrow, title, result, steps, note, detail, action, className, headingLevel = 2, headingRef, live = true, focusOnMount = false, children,
}: LifecycleProgressProps) {
  const id = useId();
  const ownRef = useRef<HTMLHeadingElement | null>(null);
  const focusAtMount = useRef(focusOnMount);
  useEffect(() => {
    if (focusAtMount.current) ownRef.current?.focus({ preventScroll: true });
  }, []);
  const setHeading = (node: HTMLHeadingElement | null) => {
    ownRef.current = node;
    if (typeof headingRef === "function") headingRef(node);
    else if (headingRef) headingRef.current = node;
  };
  const Heading = headingLevel === 3 ? "h3" : "h2";
  return <section className={`host-update-progress lifecycle-progress${className ? ` ${className}` : ""}`} data-result={result} aria-labelledby={`${id}-title`}>
    <div className="host-update-progress-head"><div className="host-update-progress-copy">
      <span className="lifecycle-progress-eyebrow">{eyebrow}</span>
      <Heading className="host-update-headline" id={`${id}-title`} tabIndex={-1} ref={setHeading} aria-live={live ? "polite" : undefined}>{title}</Heading>
      {note !== undefined && <span className="host-update-detail">{note}</span>}
    </div>{action}</div>
    {steps && <LifecycleSteps label={steps.label} steps={steps.items} />}
    {detail !== undefined && <p className="host-update-detail">{detail}</p>}
    {children}
  </section>;
}

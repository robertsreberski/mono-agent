import { formatToolPreview } from "./tool-preview";

/**
 * Tool previews from an Antigravity turn: a short, redacted input and result the host shares with this console for a
 * successful step only, each independently optional. They are untrusted excerpts, shown as plain text, never parsed,
 * never proof of an effect and never a complete record. Absent means not shared: nothing is filled in for it.
 */
export type ExternalStepStatus = "running" | "complete" | "failed";

/** Only non-empty text counts; anything else (an older record's shape, an empty string) is "not shared". */
export const previewText = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value : undefined;

/** A one-line summary for a step: its input when shared, else the first line of its result. */
export function externalStepSummary(toolName: string, input: string | undefined, output: string | undefined, max = 72): string | undefined {
  if (input !== undefined) return formatToolPreview(toolName, input, undefined, max)?.preview;
  const line = output?.split("\n").map((entry) => entry.trim()).find(Boolean);
  return line === undefined ? undefined : formatToolPreview("", line, undefined, max)?.preview;
}

const absent = (status: ExternalStepStatus) => status === "running" ? "Antigravity shares a preview only once a step completes."
  : status === "failed" ? "Antigravity shares no preview for a failed step." : "Antigravity shared no input or output for this step.";

/** One step's shared input and output, each shown only when present. */
export function ExternalToolPayload({ input, output, status }: { readonly input: string | undefined; readonly output: string | undefined; readonly status: ExternalStepStatus }) {
  return <div className="activity-payload is-external">
    {input !== undefined && <><span>Input</span><pre>{input}</pre></>}
    {output !== undefined && <><span>Output</span><pre>{output}</pre></>}
    {input === undefined && output === undefined ? <p className="activity-payload-note">{absent(status)}</p>
      : <p className="activity-payload-note">Shortened excerpt shared by Antigravity.</p>}
  </div>;
}

export interface ExternalStep {
  readonly id: string;
  readonly toolName: string;
  readonly input: string | undefined;
  readonly output: string | undefined;
  readonly status: ExternalStepStatus;
}

/** A run of the same tool: each member keeps its own input next to its own output, in order. */
export function ExternalToolGroup({ steps }: { readonly steps: readonly ExternalStep[] }) {
  return <div className="activity-payload is-external">
    <ol className="external-tool-steps">{steps.map((step) => {
      const summary = externalStepSummary(step.toolName, step.input, step.output, 96);
      return <li key={step.id} data-status={step.status}>
        <p className="external-tool-step-head"><span>{summary ?? step.toolName}</span>{step.status !== "complete" && <span className="external-tool-step-status">{step.status}</span>}</p>
        {step.input !== undefined && <><span>Input</span><pre>{step.input}</pre></>}
        {step.output !== undefined && <><span>Output</span><pre>{step.output}</pre></>}
        {step.input === undefined && step.output === undefined && <p className="activity-payload-note">{absent(step.status)}</p>}
      </li>;
    })}</ol>
    {steps.some((step) => step.input !== undefined || step.output !== undefined) && <p className="activity-payload-note">Shortened excerpts shared by Antigravity.</p>}
  </div>;
}

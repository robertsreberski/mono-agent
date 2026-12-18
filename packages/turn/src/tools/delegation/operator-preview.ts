import { SUBAGENT_STEP_NAMES, type SubagentStep, type SubagentStepName } from "@mono-agent/contracts";

/** Host-only, already filtered presentation text. Never put it in a provider
 * block or captured runtime event: those also feed histories and telemetry.
 * Cloning or serializing an event intentionally loses its preview. */
interface Preview extends Pick<SubagentStep, "argsSummary" | "resultPreview" | "diffExcerpt"> { readonly stepName?: SubagentStepName }
const previews = new WeakMap<object, Preview>();

export function attachOperatorToolPreview(event: object, preview: Preview): void {
  const { argsSummary, resultPreview, diffExcerpt, stepName } = preview;
  if (stepName !== undefined && !SUBAGENT_STEP_NAMES.includes(stepName)) return;
  if (diffExcerpt !== undefined && (stepName !== "Edit" || resultPreview !== undefined)) return;
  const output = diffExcerpt ?? resultPreview;
  if ((argsSummary !== undefined && (typeof argsSummary !== "string" || !argsSummary.trim() || Buffer.byteLength(argsSummary) > 256))
    || (output !== undefined && (typeof output !== "string" || !output.trim() || Buffer.byteLength(output) > 512))) return;
  previews.set(event, Object.freeze({ ...(stepName ? { stepName } : {}), ...(argsSummary ? { argsSummary } : {}),
    ...(resultPreview ? { resultPreview } : {}), ...(diffExcerpt ? { diffExcerpt } : {}) }));
}

export function operatorToolPreview(event: object): Preview | undefined {
  return previews.get(event);
}

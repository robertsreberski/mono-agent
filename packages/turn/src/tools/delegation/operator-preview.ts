import { SUBAGENT_STEP_NAMES, isSubagentThought, type SubagentStep, type SubagentStepName, type SubagentThought } from "@mono-agent/contracts";

/** Host-only filtered display copies. Cloning or serializing an event
 * intentionally loses its preview, including on the private job callback. */
interface Preview extends Pick<SubagentStep, "argsSummary" | "resultPreview" | "diffExcerpt" | "workdir"> {
  readonly stepName?: SubagentStepName;
  readonly toolName?: string;
}
const previews = new WeakMap<object, Preview>();
const thoughts = new WeakMap<object, SubagentThought>();

export function attachOperatorToolPreview(event: object, preview: Preview): void {
  const { argsSummary, resultPreview, diffExcerpt, stepName, toolName, workdir } = preview;
  if (stepName !== undefined && !SUBAGENT_STEP_NAMES.includes(stepName)) return;
  if (diffExcerpt !== undefined && (toolName ?? stepName) !== "Edit") return;
  for (const [value, limit] of [[argsSummary, 1024], [resultPreview, 2000], [diffExcerpt, 1024], [toolName, 128], [workdir, 256]] as const) {
    if (value !== undefined && (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > limit)) return;
  }
  previews.set(event, Object.freeze({ ...(stepName ? { stepName } : {}), ...(toolName ? { toolName } : {}),
    ...(workdir ? { workdir } : {}), ...(argsSummary ? { argsSummary } : {}),
    ...(resultPreview ? { resultPreview } : {}), ...(diffExcerpt ? { diffExcerpt } : {}) }));
}

export function operatorToolPreview(event: object): Preview | undefined {
  return previews.get(event);
}

export function attachOperatorThought(event: object, thought: SubagentThought): void {
  if (isSubagentThought(thought)) thoughts.set(event, Object.freeze({ ...thought }));
}

export function operatorThought(event: object): SubagentThought | undefined {
  return thoughts.get(event);
}

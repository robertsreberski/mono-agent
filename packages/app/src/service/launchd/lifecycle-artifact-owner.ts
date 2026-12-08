import { currentProcessIncarnation, isProcessIncarnationLive, processIncarnationFromJson, type ProcessIncarnation } from "@mono-agent/conversation/process-incarnation";

export interface LifecycleArtifactOwner {
  readonly pid: number;
  readonly incarnation: ProcessIncarnation;
}

export async function currentLifecycleArtifactOwner(): Promise<LifecycleArtifactOwner> {
  return { pid: process.pid, incarnation: await currentProcessIncarnation() };
}

export function lifecycleArtifactOwner(value: unknown): LifecycleArtifactOwner | undefined {
  if (value === null || typeof value !== "object" || !("pid" in value) || !("incarnation" in value)
    || typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid < 1) return undefined;
  const incarnation = processIncarnationFromJson(value.incarnation);
  return incarnation === undefined ? undefined : { pid: value.pid, incarnation };
}

export async function lifecycleArtifactOwnerIsDead(owner: LifecycleArtifactOwner): Promise<boolean> {
  try { return !await isProcessIncarnationLive(owner.pid, owner.incarnation); } catch { return false; }
}

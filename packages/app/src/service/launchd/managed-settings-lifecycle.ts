import { dirname, resolve } from "node:path";
import { acquireFilesystemLifecycleLock, type BackgroundLifecycleTarget } from "./launchd-lifecycle-lock.js";

interface Ownership {
  readonly target: BackgroundLifecycleTarget;
  readonly release: () => Promise<void>;
  readonly finished: Promise<void>;
  retained: boolean;
}
const live = new WeakMap<object, Ownership>();

/** An in-process handle, never reconstructed from a receipt, operation ID or record. */
export async function withManagedSettingsLifecycle<T>(
  target: BackgroundLifecycleTarget,
  run: (held: object) => Promise<T>,
  options?: { readonly onAcquireError?: () => Error; readonly acquire?: typeof acquireFilesystemLifecycleLock },
): Promise<T | undefined> {
  const release = await (options?.acquire ?? acquireFilesystemLifecycleLock)(target, { purpose: "lifecycle", waitTimeoutMs: 0 }).catch((error: unknown) => { throw options?.onAcquireError?.() ?? error; });
  if (release === undefined) return undefined;
  const held = Object.freeze({});
  let done!: () => void;
  const ownership = { target, release, retained: false, finished: new Promise<void>((resolve) => { done = resolve; }) };
  live.set(held, ownership);
  try { return await run(held); }
  finally {
    live.delete(held);
    done();
    if (!ownership.retained) await release();
  }
}

export function managedSettingsLifecycleTarget(held: object): BackgroundLifecycleTarget {
  return requireOwnership(held).target;
}

/** Transfer release to shutdown without letting it outrun the final operation checkpoint. */
export function retainManagedSettingsLifecycle(held: object, target: BackgroundLifecycleTarget): () => Promise<void> {
  const ownership = requireOwnership(held, target);
  if (ownership.retained) throw new Error("Managed settings restart ownership was already transferred.");
  ownership.retained = true;
  return async () => { await ownership.finished; await ownership.release(); };
}

export function assertManagedSettingsLifecycle(held: object, target: BackgroundLifecycleTarget): void {
  requireOwnership(held, target);
}

function requireOwnership(held: object, target?: BackgroundLifecycleTarget): Ownership {
  const entry = live.get(held);
  if (entry === undefined || (target !== undefined && (entry.target.label !== target.label
    || resolve(dirname(entry.target.paths.logDir)) !== resolve(dirname(target.paths.logDir))))) {
    throw new Error("Managed settings lifecycle ownership is unavailable.");
  }
  return entry;
}

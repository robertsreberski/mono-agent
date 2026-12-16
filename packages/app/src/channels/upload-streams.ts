import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, opendir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserTurnOperator } from "@mono-agent/channel-operator";
import type { ConversationHarnessOptions } from "@mono-agent/conversation";
import { receiveWebUploads, type WebStatePathOptions } from "@mono-agent/web";

type Run = NonNullable<BrowserTurnOperator["runUpload"]>;
type Scope = Parameters<Run>[0];
interface Binding {
  scope: Scope;
  options: WebStatePathOptions;
  release(): void;
  state: "pending" | "reading" | "received" | "closed";
}
const active = new WeakMap<object, Binding>();
const expected = new AsyncLocalStorage<Binding>();
const invalid = () => new Error("Could not verify the file transfer for this message.");

/** The operator pins the exact metadata object, never a serializable marker.
 * ALS only refuses dropped bindings; it cannot confer authority. */
export function uploadOperator(options: WebStatePathOptions = {}): Run {
  let receiver: Binding | undefined;
  return async (scope, metadata, respond) => {
    if (receiver || active.has(metadata)) throw invalid();
    const binding: Binding = { scope, options, state: "pending", release: () => { if (receiver === binding) receiver = undefined; } };
    receiver = binding;
    active.set(metadata, binding);
    try {
      const result = await expected.run(binding, respond);
      if (binding.state !== "received") throw invalid();
      return result;
    } finally { binding.release(); binding.state = "closed"; active.delete(metadata); }
  };
}

export const takeUploads: NonNullable<ConversationHarnessOptions["streamedAttachmentsForRequest"]> = request => {
  const { metadata } = request;
  const binding = metadata && active.get(metadata);
  const guard = expected.getStore();
  if (guard?.state === "pending" && binding !== guard) throw invalid();
  if (!binding) return;
  const { scope } = binding;
  const web = metadata?.web as Record<string, unknown> | undefined;
  if (binding.state !== "pending" || request.attachments || metadata?.source !== "web" || metadata.cron || metadata.webhook
    || web?.turnId !== scope.turnId || web.threadId !== scope.threadId || web.userMessageId !== scope.userMessageId
    || typeof web.ownerText !== "string" || web.trigger !== undefined
    || request.conversationId.replace(/#\d{4}-\d{2}-\d{2}$/u, "") !== `web:${scope.threadId}`) throw invalid();
  return async function* (signal) {
    if (binding.state !== "pending") throw invalid();
    binding.state = "reading";
    yield* receiveWebUploads(scope, signal, binding.options);
    binding.state = "received";
    binding.release();
  };
};

/** Owned startup only. Leave published bundles and recent attempts alone. */
export async function sweepUploadPartials(root: string): Promise<void> {
  const owner = await lstat(root).catch(() => undefined);
  if (!owner?.isDirectory() || owner.isSymbolicLink() || owner.uid !== process.getuid?.()) return;
  for await (const entry of await opendir(root)) {
    if (!entry.isDirectory() || !/^\.partial-upload-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(entry.name)) continue;
    const path = join(root, entry.name);
    const current = await lstat(path).catch(() => undefined);
    if (current?.isDirectory() && (current.mode & 0o077) === 0 && current.uid === process.getuid?.()
      && current.mtimeMs < Date.now() - 24 * 60 * 60_000) await rm(path, { force: true, recursive: true });
  }
}

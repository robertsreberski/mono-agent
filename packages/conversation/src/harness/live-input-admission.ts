import { randomUUID } from "node:crypto";
import type { RuntimeLiveInputMessage, RuntimePromptOverrides } from "@mono-agent/turn/host/types";
import { createPendingLiveInput, type PendingTurnInput } from "../history/pending-turn/contract.js";
import type { LiveInputMailbox } from "../sessions/live-input.js";
import { clearContinuityInput, continuityOwnerTextCandidate, stageContinuityInput } from "../tool-history/continuity-input.js";

interface LiveInputAdmission {
  readonly mailbox: LiveInputMailbox | undefined;
  readonly prompts: RuntimePromptOverrides | undefined;
  readonly captureInputs: boolean;
  readonly webOwner: boolean;
  readonly admit: ((input: PendingTurnInput) => Promise<void>) | undefined;
}

/** Each attempt owns its reader, but a replacement lease on the same mailbox
 * offer must wait for the original durable admission, not start a second one. */
export function withLiveInputAdmission(source: AsyncIterable<RuntimeLiveInputMessage>, options: LiveInputAdmission): AsyncIterable<RuntimeLiveInputMessage> {
  const admissions = new WeakMap<object, Promise<string | undefined>>();

  async function prepare(message: RuntimeLiveInputMessage) {
    let input: PendingTurnInput;
    try {
      input = options.mailbox ? options.mailbox.durableAdmission(message, options.prompts)
        : createPendingLiveInput({ id: message.id ?? `wake:${randomUUID()}`, persistText: "",
          receivedAt: message.receivedAt ?? new Date().toISOString() }, message.body, "wake", options.prompts);
    } catch (error) {
      // Archival identity constraints must not become a new live-input
      // contract for uncoordinated channels. They remain unknown.
      if (options.admit) throw error;
      if (message.logicalOwner) clearContinuityInput(message.logicalOwner);
      return undefined;
    }
    if (options.captureInputs) {
      const ownerText = options.webOwner && message.kind === "user" ? continuityOwnerTextCandidate(input) : undefined;
      stageContinuityInput(input, ownerText, message.logicalOwner);
    }
    if (options.admit) await options.admit(input);
    return input.id;
  }

  return {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]();
      let closed = false;
      let admitting: RuntimeLiveInputMessage | undefined;

      async function close() {
        // A generator's own return() queues behind next(). Unregister the
        // source immediately, including when it is idle between attempts.
        if (!closed) {
          closed = true;
          if (admitting) release(admitting);
          await iterator.return?.();
        }
        return { done: true as const, value: undefined };
      }

      async function* read() {
        while (!closed) {
          const next = await iterator.next();
          if (next.done) { closed = true; return; }
          const message = next.value;
          if (closed) { release(message); return; }
          admitting = message;
          const owner = options.mailbox && message.logicalOwner;
          let id: string | undefined;
          try {
            const admission = (owner && admissions.get(owner)) ?? prepare(message);
            if (owner) admissions.set(owner, admission);
            id = await admission;
          } catch (error) {
            if (owner) admissions.delete(owner);
            void close().catch(() => {}); // Preserve the admission error even if source cleanup fails.
            throw error;
          } finally {
            admitting = undefined;
          }
          if (closed) return;
          yield id === undefined ? message : { ...message, id };
        }
      }

      const reader = read();
      return { next: () => reader.next(), return: close };
    },
  };
}

function release(message: RuntimeLiveInputMessage): void {
  try { message.reject?.(); } catch { /* No native handoff occurred. */ }
}

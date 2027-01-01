import { createHash } from "node:crypto";

import {
  appendReplyPartFallback,
  assertMatchingReplyAttachment,
  collectExactReplyArtifactBytes,
  isAgentResponseCancelledError,
  type AgentReplyAttachmentPart,
  type AgentReplyPart,
  type AgentResponder,
  type AgentResponse,
} from "@mono-agent/contracts";

import { telegramThreadParams } from "./conversation.js";
import { redactTelegramErrorMessage } from "./log-redaction.js";
import type { TelegramMessageStream, TelegramMessageStreamLogger } from "./message-stream.js";
import type { TelegramChatId, TelegramMessageSender } from "./types.js";

const CONFIRMED_DELIVERY_CACHE_MAX = 512;

export interface TelegramReplyFileTarget {
  readonly conversationId: string;
  readonly chatId: TelegramChatId;
  /** Forum topic the file belongs in; omit outside topics. */
  readonly messageThreadId?: number;
  readonly replyToMessageId?: number;
  readonly silent?: boolean;
  readonly signal?: AbortSignal;
}

/** Native generated-file delivery with retry-safe, destination-bound deduplication. */
export class TelegramReplyFileDelivery {
  private readonly confirmed = new Map<string, true>();
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(
    private readonly sender: Pick<TelegramMessageSender, "sendMessage" | "sendDocument">,
    private readonly responder: Pick<AgentResponder, "openReplyArtifact">,
    private readonly logger?: TelegramMessageStreamLogger,
  ) {}

  async deliverAnswer(
    stream: Pick<TelegramMessageStream, "finish" | "dismissTransient">,
    { text, parts = [] }: AgentResponse,
    target: TelegramReplyFileTarget,
    mode: "interactive" | "proactive",
  ): Promise<void> {
    const attachments = parts.filter((part) => part.type === "attachment");
    if (
      attachments.length === 0
      || this.responder.openReplyArtifact === undefined
      || this.sender.sendDocument === undefined
    ) {
      await stream.finish(text, { parts });
      return;
    }

    const textParts = parts.filter((part) => part.type !== "attachment");
    let textFailure: { error: unknown } | undefined;
    try {
      if ((text?.trim().length ?? 0) > 0 || textParts.length > 0) {
        await stream.finish(text, { parts: textParts });
      } else {
        // finish() would post the empty-answer notice even for a files-only reply.
        await stream.dismissTransient();
      }
    } catch (error) {
      // Unlike an interactive reply, a proactive text failure must not get
      // ahead of a retry by sending files without their introduction.
      if (mode === "proactive" || target.signal?.aborted || isAgentResponseCancelledError(error)) {
        throw error;
      }
      textFailure = { error };
    }

    target.signal?.throwIfAborted();
    const remaining = await this.deliver(attachments, target);
    target.signal?.throwIfAborted();
    const fallback = appendReplyPartFallback(undefined, remaining);
    if (fallback !== undefined) {
      try {
        await this.sender.sendMessage({
          chat_id: target.chatId,
          ...telegramThreadParams(target),
          text: fallback,
          ...(target.replyToMessageId === undefined ? {} : {
            reply_to_message_id: target.replyToMessageId,
            allow_sending_without_reply: true,
          }),
          ...(target.silent === undefined ? {} : { disable_notification: target.silent }),
        }, target.signal === undefined ? undefined : { signal: target.signal });
      } catch (error) {
        if (!target.signal?.aborted) {
          this.logger?.warn?.("Telegram reply file fallback message failed.", {
            error: redactTelegramErrorMessage(error),
          });
        }
      }
    }
    target.signal?.throwIfAborted();
    if (textFailure !== undefined) throw textFailure.error;
  }

  async deliver(
    parts: readonly AgentReplyPart[] | undefined,
    target: TelegramReplyFileTarget,
  ): Promise<readonly AgentReplyPart[] | undefined> {
    if (parts === undefined || parts.length === 0) return parts;
    const remaining: AgentReplyPart[] = [];
    for (const part of parts) {
      if (part.type !== "attachment" || target.signal?.aborted || !(await this.deliverAttachment(part, target))) {
        remaining.push(part);
      }
    }
    return remaining.length === 0 ? undefined : remaining;
  }

  private async deliverAttachment(
    part: AgentReplyAttachmentPart,
    target: TelegramReplyFileTarget,
  ): Promise<boolean> {
    if (this.responder.openReplyArtifact === undefined || this.sender.sendDocument === undefined) {
      return false;
    }
    const key = deliveryKey(part.integrityId, target.chatId, target.messageThreadId, target.replyToMessageId);
    if (this.confirmed.delete(key)) {
      this.confirmed.set(key, true);
      return true;
    }
    const active = this.inFlight.get(key);
    if (active !== undefined) return active;

    const delivery = this.upload(part, target)
      .then(() => {
        this.confirmed.set(key, true);
        while (this.confirmed.size > CONFIRMED_DELIVERY_CACHE_MAX) {
          const oldest = this.confirmed.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          this.confirmed.delete(oldest);
        }
        return true;
      })
      .catch(() => {
        if (!target.signal?.aborted) {
          this.logger?.warn?.("Telegram reply file upload failed.", { partId: part.id });
        }
        return false;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, delivery);
    return delivery;
  }

  private async upload(
    part: AgentReplyAttachmentPart,
    target: TelegramReplyFileTarget,
  ): Promise<void> {
    const openReplyArtifact = this.responder.openReplyArtifact;
    const sendDocument = this.sender.sendDocument;
    if (openReplyArtifact === undefined || sendDocument === undefined) {
      throw new Error("Telegram reply-file upload capability is unavailable.");
    }
    const opened = await openReplyArtifact.call(this.responder, {
      conversationId: target.conversationId,
      reference: part.reference,
      expectedIntegrityId: part.integrityId,
    });
    assertMatchingReplyAttachment(part, opened.attachment);
    const document = await collectExactReplyArtifactBytes(opened.body, part.sizeBytes, target.signal);
    target.signal?.throwIfAborted();
    const requestOptions = target.signal === undefined ? undefined : { signal: target.signal };
    await sendDocument.call(
      this.sender,
      {
        chat_id: target.chatId,
        ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
        document,
        filename: part.name,
        ...(target.replyToMessageId === undefined
          ? {}
          : {
              reply_to_message_id: target.replyToMessageId,
              allow_sending_without_reply: true,
            }),
        ...(target.silent === undefined ? {} : { disable_notification: target.silent }),
      },
      requestOptions,
    );
  }
}

function deliveryKey(
  integrityId: string,
  chatId: TelegramChatId,
  messageThreadId: number | undefined,
  replyToMessageId: number | undefined,
): string {
  return createHash("sha256")
    .update("telegram-reply-file-v2\0")
    .update(integrityId)
    .update("\0")
    .update(String(chatId))
    .update("\0")
    .update(messageThreadId === undefined ? "" : String(messageThreadId))
    .update("\0")
    .update(replyToMessageId === undefined ? "" : String(replyToMessageId))
    .digest("hex");
}

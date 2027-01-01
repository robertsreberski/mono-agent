import type {
  AgentReplyAttachmentPart,
  AgentReplyArtifactStream,
} from "@mono-agent/contracts";
import { describe, expect, it, vi } from "vitest";

import { TelegramReplyFileDelivery } from "../reply-files.js";

const part: AgentReplyAttachmentPart = {
  type: "attachment",
  id: "reply-file-1",
  reference: { scheme: "mono-agent-artifact", id: "11111111-1111-4111-8111-111111111111" },
  name: "report.txt",
  mediaType: "text/plain",
  sizeBytes: 5,
  integrityId: `sha256:${"b".repeat(64)}`,
};

function artifact(): AgentReplyArtifactStream {
  return {
    attachment: part,
    body: (async function* () { yield new TextEncoder().encode("hello"); })(),
  };
}

function fixture() {
  const openReplyArtifact = vi.fn(async () => artifact());
  const sendDocument = vi.fn(async () => ({ message_id: 99, date: 0, chat: { id: 42, type: "private" } }));
  const delivery = new TelegramReplyFileDelivery({ sendMessage: vi.fn(), sendDocument }, { openReplyArtifact });
  const target = {
    conversationId: "telegram:42",
    chatId: 42,
    replyToMessageId: 7,
    silent: true,
  } as const;
  return { delivery, target, openReplyArtifact, sendDocument };
}

describe("Telegram native reply files", () => {
  it("sends a document in the exact chat/reply and removes it after confirmation", async () => {
    const { delivery, target, openReplyArtifact, sendDocument } = fixture();

    await expect(delivery.deliver([part], target)).resolves.toBeUndefined();

    expect(openReplyArtifact).toHaveBeenCalledWith({
      conversationId: target.conversationId,
      reference: part.reference,
      expectedIntegrityId: part.integrityId,
    });
    expect(sendDocument).toHaveBeenCalledWith({
      chat_id: 42,
      document: new TextEncoder().encode("hello"),
      filename: "report.txt",
      reply_to_message_id: 7,
      allow_sending_without_reply: true,
      disable_notification: true,
    }, undefined);
  });

  it("keeps all parts in the original message when sendDocument is unavailable", async () => {
    const { target, openReplyArtifact } = fixture();
    const sendMessage = vi.fn();
    const delivery = new TelegramReplyFileDelivery({ sendMessage }, { openReplyArtifact });
    const stream = { finish: vi.fn(), dismissTransient: vi.fn() };

    await delivery.deliverAnswer(stream, { text: "Answer", parts: [part] }, target, "interactive");

    expect(stream.finish).toHaveBeenCalledExactlyOnceWith("Answer", { parts: [part] });
    expect(openReplyArtifact).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("preserves textual fallback when sendDocument fails", async () => {
    const { delivery, target, sendDocument } = fixture();
    sendDocument.mockRejectedValueOnce(new Error("send failed"));

    await expect(delivery.deliver([part], target)).resolves.toEqual([part]);
  });

  it.each(["metadata", "short", "oversized", "cancelled"] as const)(
    "retains fallback without starting native upload for %s artifacts",
    async (failure) => {
      const { delivery, target, openReplyArtifact, sendDocument } = fixture();
      const controller = new AbortController();
      if (failure === "cancelled") controller.abort(new Error("caller cancelled"));
      const content = failure === "short" ? "hell" : failure === "oversized" ? "hello!" : "hello";
      openReplyArtifact.mockResolvedValueOnce({
        attachment: failure === "metadata" ? { ...part, mediaType: "application/json" } : part,
        body: (async function* () { yield new TextEncoder().encode(content); })(),
      });
      await expect(delivery.deliver([part], { ...target, signal: controller.signal })).resolves.toEqual([part]);
      expect(sendDocument).not.toHaveBeenCalled();
    },
  );

  it("deduplicates only confirmed delivery for the same integrity id and destination", async () => {
    const { delivery, target, sendDocument } = fixture();

    await delivery.deliver([part], target);
    await delivery.deliver([part], target);
    expect(sendDocument).toHaveBeenCalledOnce();

    await delivery.deliver([part], { ...target, replyToMessageId: 8 });
    expect(sendDocument).toHaveBeenCalledTimes(2);
  });
});

import type { Meta, StoryObj } from "@storybook/react-vite";
import type { Branch } from "../../branches";
import { BranchCard } from "../../components/BranchCard";
import { agent, thread } from "../../test/fixtures";
import type { ThreadSummary } from "../../types";

export default { title: "Chat & Messages/BranchCard", component: BranchCard, tags: ["autodocs"] } satisfies Meta<typeof BranchCard>;
const card = (branch: Partial<Branch>, row: Partial<ThreadSummary> = {}): StoryObj<typeof BranchCard> => ({
  args: {
    agent: agent("sage"), unread: !!row.messageCount, onOpen: () => undefined,
    thread: thread("gardens", "sage", {
      title: "Garden walking route", parentThreadId: "trip", updatedAt: new Date().toISOString(),
      branch: { origin: "agent", mode: "summary", anchorMessageId: "answer", anchorTurnId: "first", state: "ready",
        forkedAt: "2026-07-17T10:00:00Z", task: { state: "none" }, ...branch }, ...row,
    }),
  },
});
export const Preparing = card({ state: "dispatched", progress: { stage: "summarize", part: "history", attempt: 1, sequence: 2, operationId: "summary" } });
export const Idle = card({ origin: "user" }, { messageCount: 6, lastMessagePreview: "The north gate is a short walk from the station. Follow the lake path past the roses and turn west at the fountain to reach the glasshouse." });
export const Running = card({}, { runState: { status: "running" } });
export const NeedsInput = card({}, { runState: { status: "running" }, awaitingInput: true });
export const Failed = card({ state: "failed" });
export const Unknown = card({ state: "unknown" });
export const Queued = card({ task: { state: "pending" } });
export const Held = card({ task: { state: "held" } });
export const BeforeFirstTurn = card({ anchorMessageId: undefined, anchorTurnId: undefined });
export const CouldNotStart = card({ task: { state: "held", heldReason: "failed_before_dispatch" } });
export const Expired = card({ task: { state: "expired" } });
export const Uncertain = card({ task: { state: "uncertain" } });
export const Archived = card({}, { archivedAt: "2026-08-01T10:00:00Z" });

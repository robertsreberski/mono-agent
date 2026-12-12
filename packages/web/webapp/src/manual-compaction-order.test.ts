import { describe, expect, it } from "vitest";
import { thread } from "./test/fixtures";
import { createManualCompactionOrder } from "./manual-compaction-order";

const running = thread("garden", "alpha", { compaction: {
  status: "running", trigger: "manual", startedAt: "2026-09-28T10:00:00Z",
} });

describe("console compaction ordering", () => {
  it("fences equal-revision late detail and listing rows after a clear without a result", () => {
    const order = createManualCompactionOrder();
    expect(order.accept(running).compaction?.status).toBe("running");
    expect(order.accept({ ...running, compaction: undefined }).compaction).toBeUndefined();
    expect(order.accept(running).compaction).toBeUndefined();
    expect(order.accept({ ...running, revision: running.revision + 1 }).compaction).toBeUndefined();
    const next = { ...running, compaction: { ...running.compaction!, startedAt: "2026-09-28T10:10:00Z" } };
    expect(order.accept(next).compaction?.startedAt).toBe(next.compaction.startedAt);
  });
  it("cannot let older same-revision reads clear a live operation, but a fresh reconnect read can settle it", () => {
    const order = createManualCompactionOrder();
    const idle = { ...running, compaction: undefined };
    const operationId = "abcdef01-2345-4678-89ab-cdef01234567";
    const start = { ...running, compaction: { ...running.compaction!, progress: { stage: "prepare" as const, operationId, sequence: 1 } } };
    const save = { ...start, compaction: { ...start.compaction, progress: { stage: "save" as const, operationId, sequence: 4 } } };
    const received = [order.issue(), order.issue(), order.issue()];
    expect(order.accept(running).compaction).toBeDefined();
    expect(order.accept(start).compaction?.progress?.stage).toBe("prepare");
    for (const issuedAt of received) expect(order.accept(idle, issuedAt).compaction).toEqual(start.compaction);
    expect(order.accept(save).compaction?.progress?.stage).toBe("save");
    expect(order.accept(idle, order.issue()).compaction).toBeUndefined();
    expect(order.accept(start, received[0]).compaction).toBeUndefined();
    expect(order.accept(save).compaction).toBeUndefined();
    const next = { ...start, compaction: { ...start.compaction, progress: { ...start.compaction.progress,
      operationId: "abcdef02-2345-4678-89ab-cdef01234567" } } };
    expect(order.accept(next).compaction).toEqual(next.compaction);
  });
  it("keeps the newest validated fact and requires exact terminal identity when available", () => {
    const order = createManualCompactionOrder();
    const operationId = "abcdef01-2345-4678-89ab-cdef01234567";
    const stage = { ...running, compaction: { ...running.compaction!, progress: { stage: "save" as const, operationId, sequence: 4 } } };
    expect(order.accept(stage).compaction?.progress).toEqual(stage.compaction.progress);
    expect(order.accept(running).compaction?.progress).toEqual(stage.compaction.progress);
    expect(order.accept({ ...stage, compaction: { ...stage.compaction, progress: { stage: "prepare", operationId, sequence: 1 } } }).compaction?.progress?.stage).toBe("save");
    expect(order.clear(running.id, Date.parse(running.compaction!.startedAt) + 1, "old-operation")).toBe(false);
    expect(order.clear(running.id, Date.parse(running.compaction!.startedAt), operationId)).toBe(true);
    expect(order.accept(stage).compaction).toBeUndefined();
    const next = { ...stage, compaction: { ...stage.compaction, progress: { stage: "prepare" as const, sequence: 1, operationId: "abcdef02-2345-4678-89ab-cdef01234567" } } };
    expect(order.accept(next).compaction?.progress).toEqual(next.compaction.progress);
  });
  it("clears on the persisted result but does not confuse an older result with this run", () => {
    const order = createManualCompactionOrder();
    order.accept(running);
    expect(order.clear(running.id, Date.parse("2026-09-28T09:59:00Z"))).toBe(false);
    expect(order.accept(running).compaction).toBeDefined();
    expect(order.clear(running.id, Date.parse("2026-09-28T10:00:01Z"))).toBe(true);
    expect(order.accept(running).compaction).toBeUndefined();
  });
});

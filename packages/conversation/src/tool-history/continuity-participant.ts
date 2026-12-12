import { isCompactionOperationId } from "@mono-agent/contracts";
import { retryToolHistoryRead } from "./busy-wait.js";
import { CONTINUITY_GENERATION_MAX_BYTES, CONTINUITY_GENERATION_MAX_RECORDS } from "./continuity-contracts.js";
import { continuityQuotation } from "./continuity-input.js";
import type { ToolHistoryReader } from "./reader.js";
import { retainContinuityText } from "./continuity-payload.js";
import { createHash } from "node:crypto";
import type { ConversationHistoryContinuityParticipant, OwnedContinuityMutation } from "../history/continuity-contracts.js";
import type { ContinuityGapInput, ContinuityPreparation, ContinuityPublication, ContinuityReconciliation, ContinuityReconciliationResult, ContinuityRecordInput } from "./continuity-contracts.js";
import { continuityGenerationId, continuityRecordId } from "./continuity-storage.js";

export interface ContinuityPublicationWriter {
  recordContinuityGap(input: ContinuityGapInput): Promise<void>;
  prepareContinuity(input: ContinuityPreparation): Promise<unknown>;
  commitContinuity(input: ContinuityPublication): Promise<void>;
  reconcileContinuity(input: ContinuityReconciliation): Promise<ContinuityReconciliationResult>;
  resetConversation(logicalConversationId: string): Promise<void>;
}

/** The canonical store supplies and retains ownership throughout every awaited call. */
export function createContinuityParticipant(options: {
  readonly writer: ContinuityPublicationWriter;
  readonly logicalConversationId: (conversationId: string) => string;
  readonly reader: Pick<ToolHistoryReader, "getContinuity">;
  readonly protectedConversations: () => readonly string[];
  readonly onWarning?: (message: string) => void;
}): ConversationHistoryContinuityParticipant {
  const warn = (text: string) => { try { options.onWarning?.(text); } catch { /* diagnostics never replace publication */ } };
  // Only bounded, content-free diagnostics survive a transient writer outage.
  // A process death while the whole sidecar is unavailable cannot be journalled
  // there; digest-bound reconciliation still prevents publishing wrong evidence.
  const pendingGaps: ContinuityGapInput[] = [];
  const purging = new Set<string>();
  const purgeKey = (scope: "logical" | "physical", id: string) => JSON.stringify([scope, id]);
  const discardPurgeGaps = (scope: "logical" | "physical", id: string) => {
    for (let index = pendingGaps.length - 1; index >= 0; index--) {
      const gap = pendingGaps[index]!;
      if ((scope === "logical" ? gap.logicalConversationId : gap.conversationId) === id) pendingGaps.splice(index, 1);
    }
    purging.add(purgeKey(scope, id));
    if (purging.size > 128) purging.delete(purging.values().next().value!);
  };
  const resumeCapture = (id: string) => {
    purging.delete(purgeKey("physical", id));
    purging.delete(purgeKey("logical", options.logicalConversationId(id)));
  };
  const flushGaps = async () => {
    if (pendingGaps.length) {
      try { await options.writer.recordContinuityGap(pendingGaps[0]!); pendingGaps.shift(); }
      catch { /* Leave the bounded queue for the next successful operation. */ }
    }
  };
  const gap = async (conversationId: string, beforeDigest: string | null, afterDigest: string | null, reason: ContinuityGapInput["reason"], writerAnswered = false) => {
    warn(`Continuity is degraded (${reason}); coverage is incomplete. Canonical history remains available.`);
    // Purge failures are not missed captures. Never resurrect pre-reset digests
    // while an owed purge is being serviced; new publication resumes capture.
    if (purging.has(purgeKey("physical", conversationId)) || purging.has(purgeKey("logical", options.logicalConversationId(conversationId)))) return;
    if (pendingGaps.length >= 128) pendingGaps.shift();
    pendingGaps.push({ generationId: continuityGenerationId(), conversationId, logicalConversationId: options.logicalConversationId(conversationId), beforeDigest, afterDigest, reason });
    // A failed operation already established an outage. Do not pay a second
    // request ceiling for diagnostics; flush after a later successful call.
    if (reason !== "sidecar_unavailable" || writerAnswered) await flushGaps();
  };
  return {
    logicalConversationId: options.logicalConversationId,
    purging: discardPurgeGaps,
    async checkpoint(context) {
      resumeCapture(context.conversationId);
      await context.assertOwned();
      let ownershipFailed = false;
      const assertOwned = async () => {
        try { await context.assertOwned(); } catch (error) { ownershipFailed = true; throw error; }
      };
      try {
        const evidence = context.evidence, logicalConversationId = options.logicalConversationId(context.conversationId);
        const recordId = continuityRecordId(context.conversationId, `summary:${evidence.journalId}:${evidence.operationId}`);
        const retained = retainContinuityText(evidence.summary);
        if (retained.truncated) throw Object.assign(new Error("Portable summary cannot be retained completely; compaction continues without retained evidence."), { code: "continuity_summary_unavailable" });
        const proof = { status: "published" as const, journalId: evidence.journalId, operationId: evidence.operationId,
          sourceDigest: evidence.sourceDigest, summaryDigest: retained.sha256,
          ...(isCompactionOperationId(evidence.previewOperationId) ? { previewOperationId: evidence.previewOperationId } : {}) };
        const preparation = (generationId: string): ContinuityPreparation => ({ generationId, conversationId: context.conversationId, logicalConversationId,
          action: "checkpoint", beforeDigest: context.current.digest, afterDigest: context.current.digest, latestSummaryRecordId: recordId,
          records: [{ recordId, runId: context.runId, kind: "summary", sequence: 0, provenance: "generated", text: evidence.summary,
            source: { journalId: evidence.journalId, operationId: evidence.operationId,
              ...(isCompactionOperationId(evidence.previewOperationId) ? { previewOperationId: evidence.previewOperationId } : {}),
              ...(context.current.epoch === undefined ? {} : { epoch: context.current.epoch }),
              ...(context.current.revision === undefined ? {} : { revision: context.current.revision }) },
            summary: { model: evidence.model, operationId: evidence.operationId, trigger: evidence.trigger, coverage: { sourceDigest: evidence.sourceDigest } } }] });
        const known = await retryToolHistoryRead(() => options.reader.getContinuity({ logicalConversationId, currentConversationId: context.conversationId, currentRunId: context.runId, recordId }));
        await assertOwned();
        if (known.status === "available") {
          if (known.record?.sha256 !== retained.sha256 || known.record.summary?.coverage.sourceDigest !== evidence.sourceDigest
            || known.record.summary.model !== evidence.model || known.record.summary.trigger !== evidence.trigger
            || (evidence.previewOperationId !== undefined && known.record.source?.previewOperationId !== evidence.previewOperationId)) {
            // Let the worker durably account for the idempotency conflict too.
            await options.writer.prepareContinuity(preparation(known.record!.generationId));
            throw Object.assign(new Error("Conflicting durable summary identity."), { code: "continuity_conflict" });
          }
          return;
        }
        if (context.phase === "committed") {
          const result = await options.writer.reconcileContinuity({ conversationId: context.conversationId, canonicalDigest: context.current.digest, checkpoint: proof });
          if (result.status === "committed") { await assertOwned(); return; }
        }
        const generationId = continuityGenerationId();
        await options.writer.prepareContinuity(preparation(generationId));
        await assertOwned();
        if (context.phase === "committed") await options.writer.commitContinuity({ conversationId: context.conversationId, generationId, canonicalDigest: context.current.digest, checkpoint: proof });
      } catch (error) {
        if (ownershipFailed) throw error;
        await gap(context.conversationId, context.current.digest, context.current.digest,
          (error as { code?: string }).code === "continuity_quota_exhausted" ? "capture_quota"
            : (error as { code?: string }).code === "continuity_summary_unavailable" ? "capture_bounds" : "sidecar_unavailable",
          (error as { code?: string }).code === "continuity_conflict" || (error as { code?: string }).code === "continuity_publication_mismatch");
      }
      await context.assertOwned();
    },
    async recoverCheckpoint(context) {
      await context.assertOwned();
      const evidence = context.evidence;
      try {
        await options.writer.reconcileContinuity({ conversationId: context.conversationId, canonicalDigest: context.current.digest,
          checkpoint: evidence ? { status: "published", journalId: evidence.journalId, operationId: evidence.operationId, sourceDigest: evidence.sourceDigest, summaryDigest: retainContinuityText(evidence.summary).sha256 } : { status: "absent" } });
        await flushGaps();
      } catch { await gap(context.conversationId, context.current.digest, context.current.digest, "sidecar_unavailable"); }
      await context.assertOwned();
    },
    async protectedConversations() {
      try { return options.protectedConversations(); }
      catch {
        warn("Continuity is degraded: retention protection is unavailable; canonical retention continues.");
        return [];
      }
    },
    async reconcile(context) {
      await context.assertOwned();
      try {
        const result = await options.writer.reconcileContinuity({ conversationId: context.conversationId, canonicalDigest: context.current.digest });
        await flushGaps();
        if (result.status === "abandoned") warn("Continuity coverage gap: canonical history advanced past a preparation; unpublished evidence was abandoned.");
      } catch { await gap(context.conversationId, context.current.digest, context.current.digest, "sidecar_unavailable"); }
      await context.assertOwned();
    },
    async prepare(mutation) {
      if (mutation.action === "publish") resumeCapture(mutation.conversationId);
      else discardPurgeGaps("physical", mutation.conversationId);
      await mutation.assertOwned();
      if (mutation.before.digest === mutation.after.digest) return undefined;
      const generationId = continuityGenerationId();
      const records = mutation.action === "publish" ? appendedRecords(mutation, generationId) : [];
      if (records.length > CONTINUITY_GENERATION_MAX_RECORDS || records.reduce((bytes, record) => bytes + Buffer.byteLength(record.text), 0) > CONTINUITY_GENERATION_MAX_BYTES) {
        await gap(mutation.conversationId, mutation.before.digest, mutation.after.digest, "capture_bounds");
        return undefined;
      }
      try {
        await options.writer.prepareContinuity({ generationId, conversationId: mutation.conversationId,
          logicalConversationId: options.logicalConversationId(mutation.conversationId),
          beforeDigest: mutation.before.digest, afterDigest: mutation.after.digest, action: mutation.action, records });
        await flushGaps();
      } catch (error) {
        await gap(mutation.conversationId, mutation.before.digest, mutation.after.digest,
          (error as { code?: string }).code === "continuity_quota_exhausted" ? "capture_quota" : "sidecar_unavailable");
        return undefined;
      }
      await mutation.assertOwned();
      return {
        async commit(current) {
          await mutation.assertOwned();
          try { await options.writer.commitContinuity({ generationId, conversationId: mutation.conversationId, canonicalDigest: current.digest }); await flushGaps(); }
          catch { await gap(mutation.conversationId, mutation.before.digest, current.digest, "sidecar_unavailable"); }
          await mutation.assertOwned();
        },
      };
    },
    async resetLogical(context) {
      discardPurgeGaps("logical", options.logicalConversationId(context.conversationId));
      await context.assertOwned();
      try { await options.writer.resetConversation(options.logicalConversationId(context.conversationId)); await flushGaps(); }
      catch { await gap(context.conversationId, null, null, "sidecar_unavailable"); }
      await context.assertOwned();
    },
  };
}

function appendedRecords(mutation: OwnedContinuityMutation, generationId: string): readonly ContinuityRecordInput[] {
  const before = mutation.before.messages, after = mutation.after.messages;
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const oldIds = before.map(hash), newIds = after.map(hash);
  let overlap = Math.min(oldIds.length, newIds.length);
  while (overlap > 0 && !newIds.slice(0, overlap).every((id, index) => id === oldIds[oldIds.length - overlap + index])) overlap -= 1;
  return after.slice(overlap).flatMap((message, index): ContinuityRecordInput[] => {
    // Canonical imports/legacy roles cannot acquire host-owner provenance. System
    // prompts and unverified legacy tool envelopes are not retained here.
    if (message.role !== "user" && message.role !== "assistant") return [];
    // These typed host accounts contain partial assistant streams and nested
    // lifecycle/retrieval envelopes. They are canonical reconstruction data,
    // not eligible retained assistant text. Do not parse/promote their body.
    if (message.role === "assistant" && (message.idempotencyKey?.startsWith("cancelled-turn:v1:")
      || message.idempotencyKey?.startsWith("failed-turn:v1:")
      || (mutation.after.settlement !== undefined && mutation.after.settlement.turnId === message.runId && mutation.after.settlement.outcome !== "completed"))) return [];
    const stamp = continuityQuotation(message);
    const owner = message.role === "user" && stamp?.ownerText !== undefined;
    return [{ recordId: continuityRecordId(mutation.conversationId, `${generationId}:${index}`),
      runId: message.runId ?? `canonical:${mutation.after.digest}`, ...(stamp ? { inputId: stamp.inputId } : {}),
      kind: owner ? "owner" : message.role === "user" ? "user" : message.name === "context-import" ? "imported" : "assistant",
      provenance: owner ? "host-owner" : "unknown", sequence: index, text: owner ? stamp!.ownerText! : message.content,
      source: { ...(owner ? { attestation: { inputId: stamp!.inputId, requestDigest: stamp!.requestDigest } } : {}), ...(mutation.after.epoch === undefined ? {} : { epoch: mutation.after.epoch }),
        ...(mutation.after.revision === undefined ? {} : { revision: mutation.after.revision }), ...stamp?.source } }];
  });
}

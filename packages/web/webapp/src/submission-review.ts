import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { forgetSubmissionRecoveryReference, readSubmissionRecoveryReferences, type SubmissionRecoveryReference } from "./submission-recovery";
import type { SubmissionReceipt } from "./types";

type Review = SubmissionRecoveryReference & { readonly status: "unknown" | "checking" | "accepted" };
const key = (item: SubmissionRecoveryReference) => JSON.stringify([item.threadId, item.submissionId]);

/** Session storage holds IDs only. After reload we cannot infer which draft
 * (or mode) an ID came from. Resolve it before consuming ANY new draft for
 * this thread. Never infer non-delivery from a missing GET receipt. */
export function useSubmissionReview(threadId: string | null, apply: (receipt: SubmissionReceipt) => void,
  settled: (item: SubmissionRecoveryReference) => void) {
  const [reviews] = useState(() => new Map<string, Review>(readSubmissionRecoveryReferences(sessionStorage)
    .map(item => [key(item), { ...item, status: "unknown" }])));
  const [revision, update] = useState(0);
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const track = useCallback((item: SubmissionRecoveryReference) => {
    if (!reviews.has(key(item))) {
      reviews.set(key(item), { ...item, status: "unknown" });
      update(n => n + 1);
    }
  }, [reviews]);
  const release = useCallback((item: SubmissionRecoveryReference) => {
    if (reviews.delete(key(item))) update(n => n + 1);
  }, [reviews]);
  const forget = useCallback((item: SubmissionRecoveryReference) => {
    forgetSubmissionRecoveryReference(sessionStorage, item);
    settled(item);
    release(item);
  }, [release, settled]);
  const check = useCallback(async (item: Review, close = false) => {
    const id = key(item);
    if (reviews.get(id) !== item || item.status !== "unknown") return;
    const checking: Review = { ...item, status: "checking" };
    reviews.set(id, checking);
    update(n => n + 1);
    try {
      const receipt = close ? await api.closeUnsentSubmission(item.threadId, item.submissionId)
        : await api.submission(item.threadId, item.submissionId);
      if (reviews.get(id) !== checking || receipt?.threadId !== item.threadId || receipt.submissionId !== item.submissionId) return;
      if (receipt.outcome === "rejected") {
        forget(item);
        return;
      }
      if (receipt.outcome !== "turn" && receipt.outcome !== "live-input") return;
      // A receipt cannot prove that the *current* editable draft is the
      // accepted text. Keep both it and the ID until explicit acknowledgement.
      reviews.set(id, { ...item, status: "accepted" });
      applyRef.current(receipt);
    } catch { /* Leave a bounded, actionable check, never a speculative POST. */ }
    finally {
      if (reviews.get(id) === checking) reviews.set(id, { ...item, status: "unknown" });
      update(n => n + 1);
    }
  }, [forget, reviews]);
  useEffect(() => {
    const recover = () => { for (const item of reviews.values()) void check(item); };
    recover();
    window.addEventListener("focus", recover);
    window.addEventListener("online", recover);
    return () => {
      window.removeEventListener("focus", recover);
      window.removeEventListener("online", recover);
    };
  }, [check, reviews]);
  return useMemo(() => {
    const find = (id: string) => [...reviews.values()].find(item => item.threadId === id);
    const current = threadId && find(threadId);
    return {
      track, release, find,
      current: current ? {
        status: current.status,
        check: () => void check(current),
        close: () => void check(current, true),
        acknowledge: () => { if (current.status === "accepted" && reviews.get(key(current)) === current) forget(current); },
      } : undefined,
    };
  }, [check, forget, release, reviews, revision, threadId, track]);
}

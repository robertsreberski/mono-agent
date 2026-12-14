import { useLayoutEffect, useRef, useState } from "react";
import type { AgentManualCompactionResult } from "@mono-agent/contracts";
import { api, ApiError } from "../api";

interface ContextActions {
  readonly threadId?: string;
  readonly compactThreadId?: string;
  readonly compactBlocked?: boolean;
  readonly manualCompacting?: boolean;
}

/** A single popup and admission latch for both the context ring and /compact. */
export function useContextDisplayController({ threadId, compactThreadId, compactBlocked, manualCompacting }: ContextActions) {
  const [open, setOpen] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [compactResult, setCompactResult] = useState<AgentManualCompactionResult | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);
  const request = useRef<symbol | null>(null);
  const busy = compacting || !!manualCompacting;
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) { setCompactResult(null); setCompactError(null); }
  };
  useLayoutEffect(() => {
    changeOpen(false);
    setCompacting(false);
    return () => { request.current = null; };
  }, [threadId]);
  const compact = async () => {
    if (!compactThreadId || busy || compactBlocked || request.current) return;
    const token = request.current = Symbol();
    setOpen(true); setCompacting(true); setCompactError(null); setCompactResult(null);
    try {
      const result = await api.compactThread(compactThreadId);
      if (request.current === token) setCompactResult(result);
    } catch (error) {
      if (request.current === token) setCompactError(error instanceof ApiError ? error.message
        : "Connection lost — the outcome is unknown. Refresh this conversation.");
    } finally {
      if (request.current === token) { request.current = null; setCompacting(false); }
    }
  };
  return { open, changeOpen, compact, busy, compactResult, compactError };
}

import { Dialog } from "@base-ui/react/dialog";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import type { WebCompactionPreview } from "../../../src/contracts.js";
import type { CompactionPreviewMarker } from "../compaction-presentation";
import { formatTokenCount } from "../usage";
import { Icon } from "./Icon";

interface PreviewScope {
  readonly threadId: string;
  readonly scopeKey: string;
  readonly markers: ReadonlyMap<string, CompactionPreviewMarker>;
}
const Scope = createContext<PreviewScope | null>(null);

export function CompactionPreviewScope({ value, children }: { readonly value: PreviewScope | null; readonly children: ReactNode }) {
  return <Scope.Provider value={value}>{children}</Scope.Provider>;
}

export function CompactionPreviewAction({ operationId, trigger, markerId }: {
  readonly operationId: unknown;
  readonly trigger: CompactionPreviewMarker["trigger"];
  readonly markerId?: string;
}) {
  const scope = useContext(Scope);
  const binding = scope && typeof operationId === "string" ? scope.markers.get(operationId) : undefined;
  if (!scope || !binding || binding.trigger !== trigger || (markerId !== undefined && binding.messageId !== markerId)) return null;
  return <PreviewDialog key={JSON.stringify([scope.scopeKey, operationId, binding.messageId])} threadId={scope.threadId} markerId={binding.messageId} />;
}

type State = { status: "loading" | "unavailable" } | { status: "ready"; preview: WebCompactionPreview };

function PreviewDialog({ threadId, markerId }: { readonly threadId: string; readonly markerId: string }) {
  const [state, setState] = useState<State | null>(null);
  const pending = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => () => { pending.current?.abort(); }, []);

  const read = () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setState({ status: "loading" });
    // Retry replaces its button. Keep focus in the modal until content lands.
    content.current?.focus();
    void api.compactionPreview(threadId, markerId, controller.signal).then(preview => {
      if (controller.signal.aborted || pending.current !== controller) return;
      setState(preview ? { status: "ready", preview } : { status: "unavailable" });
    }).catch(() => {
      if (!controller.signal.aborted && pending.current === controller) setState({ status: "unavailable" });
    });
  };

  return <Dialog.Root open={state !== null} onOpenChange={open => {
    if (open) read();
    else { pending.current?.abort(); pending.current = null; setState(null); }
  }}>
    <Dialog.Trigger className="compaction-preview-trigger" ref={trigger}>
      <Icon name="file" size={14} /> View saved summary
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="compaction-preview-backdrop" />
      <Dialog.Popup className="compaction-preview-dialog" initialFocus={close} finalFocus={trigger}>
        <header className="compaction-preview-header">
          <div>
            <Dialog.Title>Saved compaction summary</Dialog.Title>
            <Dialog.Description>Read-only context retained by this compaction.</Dialog.Description>
          </div>
          <Dialog.Close ref={close} className="compaction-preview-close" aria-label="Close saved summary">
            <Icon name="close" size={19} />
          </Dialog.Close>
        </header>
        <div className="compaction-preview-body" tabIndex={0} role="region" aria-label="Saved summary content" ref={content}>
          {state?.status === "loading" && <p role="status">Loading saved summary…</p>}
          {state?.status === "unavailable" && <div className="compaction-preview-unavailable">
            <p role="status">Saved summary is unavailable.</p>
            <p>It may no longer be retained, or the agent may be unavailable.</p>
            <button type="button" className="compaction-preview-trigger" onClick={read}>Try again</button>
          </div>}
          {state?.status === "ready" && <>
            <TokenSavings preview={state.preview} />
            {state.preview.redacted && <p className="compaction-preview-redaction">Some private details were removed.</p>}
            <pre className="compaction-preview-text">{state.preview.text}</pre>
          </>}
        </div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}

function TokenSavings({ preview }: { readonly preview: WebCompactionPreview }) {
  const { tokensBefore: before, tokensAfter: after, tokenCountsExact } = preview;
  const count = (value: number | undefined) => value === undefined ? "Not reported" : `${tokenCountsExact === true ? "" : "≈"}${formatTokenCount(value)}`;
  const saved = before === undefined || after === undefined ? undefined : before - after;
  return <dl className="compaction-preview-counts" aria-label={tokenCountsExact === true ? "Token counts" : "Estimated token counts"}>
    <div><dt>Tokens before</dt><dd>{count(before)}</dd></div>
    <div><dt>Tokens after</dt><dd>{count(after)}</dd></div>
    <div><dt>Tokens saved</dt><dd>{saved === undefined ? "Not reported" : saved > 0 ? count(saved) : "No reduction"}</dd></div>
  </dl>;
}

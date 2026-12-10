import { useEffect, useId, useRef, useState } from "react";
import { ApiError } from "../../api";
import { useConsoleStore } from "../../console-store";
import type { AgentSummary } from "../../types";
import { AgentMark } from "../dashboard/AgentMark";

const SUPPORTED_TYPES = ["image/png", "image/jpeg", "image/webp"];
const LIMITS = "Static PNG, JPEG or WebP · 512 KiB maximum · up to 1024 × 1024 px.";

export function AgentLogoSettings({ agent }: { agent: AgentSummary }) {
  const { updateAgentLogo } = useConsoleStore();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<{ file: File; url: string } | null>(null);
  const [pending, setPending] = useState<"save" | "remove" | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (file === null) return;
    const url = URL.createObjectURL(file);
    setPreview({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);

  async function write(next: File | null, trigger: HTMLButtonElement) {
    if (pending !== null) return;
    setPending(next ? "save" : "remove");
    setError("");
    setStatus("");
    try {
      await updateAgentLogo(agent.sourceId, agent.logoUrl, next);
      if (document.activeElement === trigger) inputRef.current?.focus();
      if (inputRef.current) inputRef.current.value = "";
      setFile(null);
      setStatus(next ? "Logo saved." : "Logo removed.");
    } catch (issue) {
      setError(issue instanceof ApiError && issue.status < 500 ? issue.message : "Could not confirm the change. Check the current logo before trying again.");
    } finally { setPending(null); }
  }

  const previewUrl = file && preview?.file === file ? preview.url : undefined;
  return <section className="settings-group settings-logo-group" aria-labelledby={`${id}-title`}>
    <h2 id={`${id}-title`} className="settings-section-title">Logo</h2>
    <div className="settings-row settings-logo-row">
      <AgentMark label={agent.label} url={previewUrl ?? agent.logoUrl} className="settings-logo-tile" />
      <div className="settings-row-copy settings-logo-controls">
        <p id={`${id}-hint`} className="settings-row-note">{LIMITS} A square image works best. No restart needed.</p>
        <div className="settings-row-actions settings-logo-actions">
          <label className="settings-button is-compact settings-logo-choose" htmlFor={`${id}-file`}>
            Choose image…
            <input ref={inputRef} id={`${id}-file`} className="sr-only" type="file" accept={SUPPORTED_TYPES.join(",")} aria-describedby={`${id}-hint`}
              aria-disabled={pending !== null || undefined} onClick={(event) => { if (pending !== null) event.preventDefault(); }} onChange={(event) => {
                if (pending !== null) return;
                setStatus(""); setError("");
                const chosen = event.currentTarget.files?.[0];
                if (chosen && (!SUPPORTED_TYPES.includes(chosen.type) || chosen.size === 0 || chosen.size > 512 * 1024)) {
                  event.currentTarget.value = "";
                  setFile(null); setError(`Choose a supported image. ${LIMITS}`); return;
                }
                setFile(chosen ?? null);
              }} />
          </label>
          <button type="button" className="settings-button is-compact" aria-disabled={pending !== null || !file} onClick={(event) => { if (file) void write(file, event.currentTarget); }}>Save logo</button>
          {(agent.logoUrl || pending === "remove") && <button type="button" className="settings-button is-compact" aria-disabled={pending !== null} onClick={(event) => void write(null, event.currentTarget)}>Remove logo</button>}
        </div>
        <span className="settings-row-note" role="status">{pending === "save" ? "Saving logo…" : pending === "remove" ? "Removing logo…" : file?.name ?? status}</span>
        {error && <span className="settings-row-note is-danger" role="alert">{error}</span>}
      </div>
    </div>
  </section>;
}

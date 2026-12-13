import { createContext, useContext, useEffect, useState } from "react";
import type { LocalProviderDetection, LocalProviderStatus } from "../../../../src/contracts.js";
import { SETTINGS_V2_MAX_ROWS, type SettingsV2Row, type SettingsV2RowEdit } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../../api";
import { Icon } from "../Icon";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";
import "./add-provider.css";

export const ActiveProviderIds = createContext<readonly string[]>([]);

const cloud = [
  { id: "github-copilot", name: "GitHub Copilot", hint: "GitHub device code" },
  { id: "openai-codex", name: "OpenAI Codex", hint: "ChatGPT sign-in" },
  { id: "anthropic", name: "Claude", hint: "Anthropic sign-in" },
  { id: "opencode-go", name: "OpenCode Go", hint: "API key" },
] as const;
const local = [{ id: "ollama", name: "Ollama" }, { id: "lmstudio", name: "LM Studio" }] as const;
export const providerPreset = (id: string) => [...cloud, ...local].find((item) => item.id === id);
const detectionText: Record<LocalProviderStatus, string> = {
  configured: "Configured", detected: "Models detected", empty: "Detected · No models",
  "no-response": "No response", unavailable: "Detection unavailable",
};

type Props = {
  readonly editor: Pick<AgentSettingsEditor, "source" | "current" | "loading" | "error" | "review" | "refresh">;
  readonly saved: readonly SettingsV2Row[]; readonly rows: readonly SettingsV2RowEdit[];
  readonly label: string; readonly disabled: boolean; readonly trigger: string;
  readonly persist: (rows: readonly SettingsV2RowEdit[]) => void; readonly custom: () => void;
};

export function AddProvider({ editor, saved, rows, label, disabled, trigger, persist, custom }: Props) {
  const [open, setOpen] = useState(false);
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<LocalProviderDetection | "error">();
  const source = editor.source;
  const activeIds = useContext(ActiveProviderIds);
  const snapshot = editor.current;
  const full = rows.length >= SETTINGS_V2_MAX_ROWS;
  const locked = disabled || !snapshot || editor.error || editor.loading || editor.review !== undefined;
  useEffect(() => {
    if (!open || locked || !source) return;
    const controller = new AbortController();
    setResult(undefined);
    const timer = window.setTimeout(() => { controller.abort(); setResult("error"); }, 8_000);
    void api.detectLocalProviders(source, controller.signal).then((view) => {
      if (controller.signal.aborted) return;
      const valid = view?.process && typeof view.revision === "string" && local.every(({ id }) =>
        typeof view[id] === "string" && Object.hasOwn(detectionText, view[id]));
      setResult(valid ? view : "error");
    }).catch(() => { if (!controller.signal.aborted) setResult("error"); }).finally(() => window.clearTimeout(timer));
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [open, source, locked, attempt, snapshot?.revision]);
  const stale = !!result && result !== "error" && (result.revision !== snapshot?.revision
    || result.process.pid !== snapshot?.process.pid || result.process.startedAt !== snapshot?.process.startedAt);
  const close = () => {
    setOpen(false);
    setResult(undefined);
    document.getElementById(trigger)?.focus();
  };
  const option = (preset: typeof cloud[number] | typeof local[number]) => {
    const { id, name } = preset;
    const base = saved.find((row) => row.cells.id === id);
    const current = rows.find((row) => row.cells.id === id || (base && row.handle === base.handle));
    const edited = current && (!current.handle || Object.keys(current.cells).length > 0 || current.models !== undefined);
    const enable = base?.cells.enabled === false && current && !edited;
    // A configured model route already activates cloud auth. A local route
    // (even a discovered one) still needs an execution declaration.
    const active = "hint" in preset && (snapshot?.eligibleProviders.includes(id) || activeIds.includes(id));
    const status = edited ? "In draft" : base && !current ? "Removal in draft" : enable ? "Off · Enable saved setup"
      : base?.afterRestart ? "Saved · Restart needed" : base ? "Configured" : active ? "Already added" : undefined;
    const detection = "hint" in preset ? undefined : result === "error" ? "unavailable" : result?.[preset.id];
    const localHint = stale || locked ? detectionText.unavailable : detection ? detectionText[detection] : "Checking…";
    const hint = status ?? ("hint" in preset ? preset.hint : localHint);
    const blocked = locked || stale || (!enable && (full || status !== undefined || detection === "configured"));
    return <button key={id} type="button" className="provider-option" disabled={blocked} onClick={() => {
      persist(enable
        ? rows.map((row) => row === current ? { ...row, cells: { ...row.cells, enabled: true } } : row)
        : [...rows, { cells: { id } }]);
      close();
    }}><span><strong>{name}</strong><small>{hint}</small></span>{!blocked && <Icon name="new" size={14} />}</button>;
  };
  return <div className="provider-add" onKeyDown={(event) => {
    if (open && event.key === "Escape") { event.preventDefault(); close(); }
  }}>
    <div className="provider-local-title">{open && <strong>Add provider</strong>}
      <button id={trigger} className={open ? "settings-button is-ghost" : "settings-button is-accent"} type="button" disabled={!open && locked} aria-expanded={open} aria-controls={open ? `${trigger}-choices` : undefined}
        onClick={() => open ? close() : setOpen(true)}><Icon name={open ? "close" : "new"} size={14} />{open ? "Cancel" : "Add provider"}</button>
    </div>
    {open && <section id={`${trigger}-choices`} className="provider-choices" aria-label="Choose a provider">
      <p className="settings-row-note">Choose a provider for {label}. Review and save, then restart. Your default model stays the same.</p>
      <strong>Cloud</strong>
      <div className="provider-options">{cloud.map(option)}</div>
      <div className="provider-local-title"><strong>On {label}’s host</strong><button type="button" className="settings-button is-ghost" disabled={locked || !result} onClick={() => retry((n) => n + 1)}><Icon name="refresh" size={12} />Retry detection</button></div>
      <div className="provider-options" aria-live="polite">{local.map(option)}</div>
      <p className="settings-row-note">Only the default ports are checked. You can add a local server before it’s running.</p>
      {stale && <p role="alert">Agent settings changed. <button className="settings-button" type="button" onClick={editor.refresh}>Refresh settings</button></p>}
      {full && <p className="settings-row-note">Provider limit reached.</p>}
      <button className="provider-option" type="button" disabled={locked || stale || full} onClick={() => { close(); custom(); }}><span><strong>Custom endpoint</strong><small>Enter your own address and settings</small></span><Icon name="chevron" size={14} /></button>
    </section>}
  </div>;
}

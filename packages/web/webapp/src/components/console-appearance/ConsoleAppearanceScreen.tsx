import { useEffect, useRef, useState } from "react";
import { WEB_CONSOLE_NAME_MAX_CHARACTERS, WEB_THEMES, type WebTheme } from "../../../../src/appearance-contract.js";
import { useConsoleStore } from "../../console-store";
import { Icon } from "../Icon";
import "./console-appearance.css";

const SWATCHES: Record<WebTheme, { label: string; accent: string }> = {
  evergreen: { label: "Evergreen", accent: "#c5e748" },
  ocean: { label: "Ocean", accent: "#48c5e7" },
  plum: { label: "Plum", accent: "#c548e7" },
  terracotta: { label: "Terracotta", accent: "#e78748" },
};

type AppearanceFields = { name: string; theme: WebTheme; monogram: string };
type DraftField<T> =
  | { readonly value: T; readonly kind: "edit" }
  | { readonly value: T; readonly kind: "reverted"; readonly savedAtEdit: T };
type Draft = { [K in keyof AppearanceFields]?: DraftField<AppearanceFields[K]> };
const normalizeName = (value: string) => value.trim();
const normalizeMonogram = (value: string) => value.replace(/[a-z]/g, (letter) => letter.toUpperCase());

function draftValue<T>(field: DraftField<T> | undefined, latest: T): T {
  // Local edits survive live changes. A normalized revert follows the saved
  // value again, but keeps raw text (such as a trailing space) until it changes.
  return field && (field.kind === "edit" || field.savedAtEdit === latest) ? field.value : latest;
}

export function useConsoleAppearanceDraft() {
  const { bootstrap, saveConsoleAppearance } = useConsoleStore();
  const identity = bootstrap?.console;
  const saved = identity?.appearance;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const latest: AppearanceFields = { name: saved?.name ?? "", theme: saved?.theme ?? "evergreen", monogram: saved?.monogram ?? "" };
  const nameInput = draftValue(draft?.name, latest.name);
  const theme = draftValue(draft?.theme, latest.theme);
  const monogram = normalizeMonogram(draftValue(draft?.monogram, latest.monogram));
  const name = normalizeName(nameInput);
  const validMonogram = /^[A-Z0-9]{0,2}$/u.test(monogram);
  const validName = [...name].length <= WEB_CONSOLE_NAME_MAX_CHARACTERS && !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e]/u.test(nameInput);
  // Send only local changes; a save before the next SSE update still cannot
  // clobber another tab's changes to untouched fields.
  const changes = {
    ...(name !== latest.name ? { name: name || null } : {}),
    ...(theme !== latest.theme ? { theme } : {}),
    ...(monogram !== latest.monogram ? { monogram: monogram || null } : {}),
  };
  const dirty = saved !== undefined && Object.keys(changes).length !== 0;
  const update = <K extends keyof AppearanceFields>(key: K, value: AppearanceFields[K], normalize: (value: AppearanceFields[K]) => AppearanceFields[K] = value => value) => {
    // Compare an explicit edit to the current saved value, not to the value
    // when the draft started. After SSE, the old name may be an intentional edit.
    const savedAtEdit = latest[key];
    const field: DraftField<AppearanceFields[K]> = normalize(value) === savedAtEdit
      ? { kind: "reverted", value, savedAtEdit }
      : { kind: "edit", value };
    setDraft(current => ({ ...current, [key]: field }));
    setStatus("");
    setError("");
  };
  const preview = new URLSearchParams({ theme, monogram: validMonogram ? monogram : "" });

  async function save() {
    if (busy || !dirty || !validMonogram || !validName) return;
    setBusy(true);
    setError("");
    try {
      await saveConsoleAppearance(changes);
      setDraft(null);
      setStatus("Appearance saved.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save appearance.");
    } finally { setBusy(false); }
  }

  const discard = () => { setDraft(null); setError(""); setStatus(""); };
  return { identity, saved, nameInput, theme, monogram, validName, validMonogram, preview, update, save,
    discard, hasDraft: draft !== null, dirty, busy, error, status };
}

type AppearanceDraft = ReturnType<typeof useConsoleAppearanceDraft>;

export function ConsoleAppearanceScreen({ layout, onClose }: { readonly layout: "stacked" | "split"; readonly onClose: () => void }) {
  const draft = useConsoleAppearanceDraft();
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { titleRef.current?.focus({ preventScroll: true }); }, []);
  return <div className="settings-screen console-appearance" data-modal-surface="settings" data-section="console">
    <header className="settings-header">
      {layout === "stacked" && <button type="button" className="project-back settings-back" aria-label="Back from appearance" onClick={onClose}><Icon name="chevron-left" size={18} /></button>}
      <div className="settings-identity"><div className="settings-title-block"><span className="eyebrow">Console</span><h1 ref={titleRef} tabIndex={-1} className="settings-agent-name">Appearance</h1></div></div>
      {layout === "split" && <span className="settings-header-actions"><button type="button" className="icon-button" aria-label="Close appearance" onClick={onClose}><Icon name="close" size={16} /></button></span>}
    </header>
    <main className="settings-content"><div className="settings-pane appearance-pane"><ConsoleAppearanceFields draft={draft} /></div></main>
  </div>;
}

export function ConsoleAppearanceFields({ draft, embedded = false }: { readonly draft: AppearanceDraft; readonly embedded?: boolean }) {
  const { identity, saved, nameInput, theme, monogram, validName, validMonogram, preview, update, save,
    discard, hasDraft, dirty, busy, error, status } = draft;
  const group = embedded ? "appearance-group" : "settings-group appearance-group";
  return <>
        <p className="settings-section-summary">Personalize this console across all your devices. You don’t need to restart it.</p>
        {saved === undefined ? <p>{identity === undefined ? "Loading appearance…" : "Appearance settings aren’t available on this console version."}</p> :
          <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <fieldset className="appearance-fields" disabled={busy}>
              <div className={group}>
                <label className="appearance-field" htmlFor="console-name">Console name
                  <input className="settings-input" id="console-name" value={nameInput} onChange={(event) => update("name", event.target.value, normalizeName)}
                    placeholder={identity?.hostName} aria-describedby="console-name-help" aria-invalid={!validName} />
                  <span id="console-name-help">{validName ? "Shown in the browser and on the home screen. Leave blank to use the hostname." : "Use at most 80 characters without line breaks or control characters."}</span>
                </label>
                <fieldset className="appearance-themes">
                  <legend>Theme</legend>
                  <div className="appearance-swatches">
                    {WEB_THEMES.map((option) => <label key={option}>
                      <input type="radio" name="console-theme" value={option} checked={theme === option} onChange={() => update("theme", option)} />
                      <span className="appearance-swatch" aria-hidden="true" style={{ backgroundColor: SWATCHES[option].accent }} />
                      {SWATCHES[option].label}
                    </label>)}
                  </div>
                </fieldset>
              </div>
              <div className={`${group} appearance-icon`}>
                <div className="appearance-field">
                  <label htmlFor="console-monogram">Icon monogram <span>(optional)</span></label>
                  <div className="appearance-preview">
                    <input className="settings-input" id="console-monogram" value={monogram} autoCapitalize="characters" autoComplete="off" spellCheck={false}
                      onChange={(event) => update("monogram", event.target.value, normalizeMonogram)} maxLength={2} aria-describedby="console-monogram-help" aria-invalid={!validMonogram} />
                    <img src={`/console-icon-preview.png?${preview}`} alt="Home-screen icon preview" width="44" height="44" />
                  </div>
                  <span id="console-monogram-help">Use up to two letters A–Z or digits 0–9.</span>
                </div>
                <p className="appearance-reinstall">Remove and reinstall the app to refresh its home-screen icon.</p>
              </div>
            </fieldset>
            <div className="appearance-actions">
              <button type="button" className="settings-button" disabled={!hasDraft || busy} onClick={discard}>Cancel</button>
              <button type="submit" className="settings-button is-primary" disabled={!dirty || !validName || !validMonogram || busy}>{busy ? "Saving…" : "Save appearance"}</button>
            </div>
            {error && <p className="settings-notice" role="alert">{error}</p>}
            <p className="appearance-status" role="status">{status}</p>
          </form>}
  </>;
}

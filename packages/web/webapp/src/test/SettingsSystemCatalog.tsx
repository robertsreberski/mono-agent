import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../components/Icon";
import "../components/agent-settings/capability-tree.css";
import "../components/agent-settings/subagents.css";
import "../components/settings/settings-workspace.css";

/**
 * The Settings design system, drawn from the product's own classes
 * (`components/settings/settings-system.css`). Nothing here is a copy: change a
 * token or a primitive and this page changes with every Settings surface.
 * All names and values are fictional.
 */
const type = [
  ["page", "Page and dialog titles", "Capabilities"],
  ["title", "Section, node and object titles", "Model routes"],
  ["body", "Labels, values, sentences", "The model that answers, and what takes over if it fails."],
  ["help", "Notes under a control, supporting facts", "Attempts per fallback: 1–10. Default: 1 attempt."],
  ["meta", "Overlines, chips, counts", "IDENTITY & MODELS"],
  ["control", "Text inside a field", "Atlas Research"],
  ["action", "Button labels", "Review changes"],
  ["code", "Identifiers and paths", "prompts/reviewer.md"],
] as const;
const space = ["space-1", "space-2", "space-3", "space-4", "space-5", "space-6"] as const;
const measures = ["control-height", "compact-height", "hit-height", "control-radius", "control-pad", "row-padding", "label-width", "field-width", "form-width", "measure"] as const;

function useTokens(names: readonly string[]) {
  const probe = useRef<HTMLDivElement>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  useEffect(() => {
    const read = () => { if (probe.current) { const style = getComputedStyle(probe.current); setValues(Object.fromEntries(names.map((name) => [name, style.getPropertyValue(`--settings-${name}`).trim()]))); } };
    read();
    const coarse = matchMedia("(any-pointer: coarse), (hover: none)");
    coarse.addEventListener("change", read);
    return () => coarse.removeEventListener("change", read);
  }, [names]);
  return { probe, values };
}
function Specimen({ title, note, children }: { readonly title: string; readonly note?: string; readonly children: ReactNode }) {
  return <section className="settings-page-section" aria-label={title}>
    <h2 className="settings-title">{title}</h2>
    {note && <p className="settings-row-note">{note}</p>}
    {children}
  </section>;
}
function Mixed() {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => { if (box.current) box.current.indeterminate = true; }, []);
  return <label className="cap-tap cap-checkbox"><input ref={box} type="checkbox" aria-checked="mixed" readOnly /><span>Not set · follows Atlas</span></label>;
}
const tokenNames = [...type.map(([role]) => `type-${role}`), ...space, ...measures];

export function SettingsSystemCatalog({ part = "all" }: { readonly part?: "all" | "tokens" | "controls" | "rows" | "surfaces" }) {
  const { probe, values } = useTokens(tokenNames);
  const [segment, setSegment] = useState("shared");
  const [on, setOn] = useState(true);
  const show = (name: typeof part) => part === "all" || part === name;
  return <div className="settings-screen settings-page" data-leaf="reference" style={{ height: "auto", minHeight: "100vh", overflow: "visible" }}>
    <header className="settings-header"><div className="settings-title-block"><span className="eyebrow">Foundations · fictional data</span><h1 className="settings-agent-name">Settings system</h1></div></header>
    <main className="settings-content" style={{ overflow: "visible" }}><div className="settings-pane cap-editor" ref={probe}>
      <p className="settings-section-summary">One scale and one set of primitives for the Settings directory, every leaf, and the dialogs and sheets they open. Two densities, chosen by the pointer: 32px controls and 13px text with a mouse, 44px controls and 16px field text on anything that can be touched, including a touchscreen laptop. Emulate touch to see the second; emulate forced colours to see every state redrawn in system colours.</p>

      {show("tokens") && <>
        <Specimen title="Type" note="Five reading steps plus control, action and code. Nothing is set below 11px; help text is never below 12px.">
          <div className="settings-group">{type.map(([role, use, sample]) => <div className="settings-kv" key={role}>
            <span className="settings-kv-label"><code>--settings-type-{role}</code></span>
            <div className="settings-kv-value"><span style={{ fontSize: `var(--settings-type-${role})`, fontFamily: role === "code" ? "var(--font-mono)" : undefined, ...(role === "meta" ? { letterSpacing: "0.08em", color: "var(--text-muted)" } : {}) }}>{sample}</span><code>{values[`type-${role}`]} · {use}</code></div>
          </div>)}</div>
        </Specimen>
        <Specimen title="Space and measures" note="A 4px grid. Measures keep fields and text to a readable width.">
          <div className="settings-group">{space.map((name) => <div className="settings-kv" key={name}>
            <span className="settings-kv-label"><code>--settings-{name}</code></span>
            <div className="settings-kv-value"><span aria-hidden="true" style={{ display: "block", width: `var(--settings-${name})`, height: 12, background: "var(--accent)", borderRadius: 2 }} /><code>{values[name]}</code></div>
          </div>)}{measures.map((name) => <div className="settings-kv" key={name}>
            <span className="settings-kv-label"><code>--settings-{name}</code></span><div className="settings-kv-value"><code>{values[name]}</code></div>
          </div>)}</div>
        </Specimen>
      </>}

      {show("controls") && <>
        <Specimen title="Fields" note="One field for text, numbers, secrets, selects and long text: subtle fill, strong hairline, the composer's raised fill and accent ring on focus. Tab through the row to see focus; hover needs a mouse.">
          {/* As in the product, fields sit in a node body: its inset is the gutter the unsaved dot hangs in. */}
          <div className="cap-body"><div className="cap-v2">
            <div className="cap-v2-cell"><label htmlFor="ss-text">Text</label><div><label className="cap-tap cap-text-wrap"><input id="ss-text" className="cap-drawn cap-input" defaultValue="Atlas Research" /></label><p className="settings-row-note">Resting. Notes sit under the control, on its left edge.</p></div><div className="cap-v2-aside"><button type="button" className="settings-button is-ghost">Use default</button></div></div>
            <div className="cap-v2-cell"><label htmlFor="ss-default">Default</label><div><label className="cap-tap cap-text-wrap"><input id="ss-default" className="cap-drawn cap-input" placeholder="Atlas" /></label><p className="settings-row-note">Unset: the placeholder shows the value in effect, and the aside says Default.</p></div><div className="cap-v2-aside">Default</div></div>
            <div className="cap-v2-cell" data-dirty><label htmlFor="ss-dirty">Changed</label><div><label className="cap-tap cap-text-wrap"><input id="ss-dirty" className="cap-drawn cap-input" defaultValue="Atlas Field Notes" /></label><p className="settings-row-note">Saved: <b>Atlas</b> <button type="button" className="cap-revert">Revert</button></p></div><div className="cap-v2-aside"><button type="button" className="settings-button is-ghost">Use default</button></div></div>
            <div className="cap-v2-cell"><label htmlFor="ss-invalid">Invalid</label><div><label className="cap-tap cap-text-wrap"><input id="ss-invalid" className="cap-drawn cap-input" defaultValue="Not a name!" aria-invalid="true" aria-describedby="ss-invalid-note" /></label><p id="ss-invalid-note" className="settings-row-note cap-error">Use lowercase letters, digits and hyphens.</p></div><div className="cap-v2-aside" /></div>
            <div className="cap-v2-cell"><label htmlFor="ss-disabled">Disabled</label><div><label className="cap-tap cap-text-wrap"><input id="ss-disabled" className="cap-drawn cap-input" defaultValue="Locked while saving" disabled /></label></div><div className="cap-v2-aside" /></div>
            <div className="cap-v2-cell"><label htmlFor="ss-secret">Secret</label><div><label className="cap-tap cap-text-wrap"><input id="ss-secret" className="cap-drawn cap-input" type="password" defaultValue="fictional-token" autoComplete="off" /></label><p className="settings-row-note">Stored values are never shown again.</p></div><div className="cap-v2-aside" /></div>
            <div className="cap-v2-cell"><label htmlFor="ss-number">Number and unit</label><div><div className="cap-duration"><label className="cap-tap"><input id="ss-number" className="cap-drawn cap-input is-number" inputMode="numeric" defaultValue="45" /></label><label className="cap-tap"><select className="cap-drawn cap-select" aria-label="Unit" defaultValue="minutes"><option>seconds</option><option>minutes</option><option>hours</option></select><Icon className="cap-select-chevron" name="arrow-down" size={14} /></label></div></div><div className="cap-v2-aside" /></div>
            <div className="cap-v2-cell"><label htmlFor="ss-select">Select</label><div><label className="cap-tap"><select id="ss-select" className="cap-drawn cap-select" defaultValue="daily"><option value="none">Off</option><option value="daily">Daily</option></select><Icon className="cap-select-chevron" name="arrow-down" size={14} /></label></div><div className="cap-v2-aside" /></div>
            <div className="cap-v2-cell"><label htmlFor="ss-area">Long text</label><div><textarea id="ss-area" className="settings-textarea" rows={3} defaultValue="Checks a finished draft and lists each mistake with a fix." /></div><div className="cap-v2-aside" /></div>
          </div></div>
        </Specimen>
        <Specimen title="Choices" note="A checkbox has three drawn states: off, on, and the neutral dash for a value that is not set. A segmented control shows a short exclusive set at once; a switch applies immediately.">
          <div className="cap-v2">
            <div className="cap-v2-cell"><strong>Checkbox</strong><div className="cap-composed-controls"><label className="cap-tap cap-checkbox"><input type="checkbox" defaultChecked /><span>On</span></label><label className="cap-tap cap-checkbox"><input type="checkbox" /><span>Off</span></label><Mixed /><label className="cap-tap cap-checkbox"><input type="checkbox" disabled /><span>Disabled</span></label></div><div className="cap-v2-aside" /></div>
            <div className="cap-v2-cell"><strong>Segmented</strong><div><div className="sa-segmented" role="radiogroup" aria-label="Tools source">{[["shared", "Shared (6)"], ["own", "Own list"]].map(([value, text]) => <label key={value} className={segment === value ? "is-selected" : undefined}><input type="radio" name="ss-segment" checked={segment === value} onChange={() => setSegment(value!)} />{text}</label>)}</div></div><div className="cap-v2-aside" /></div>
            <div className="cap-v2-cell"><strong>Tokens</strong><div className="cap-tokens"><span className="cap-token"><span>Read</span><button type="button" className="cap-token-remove" aria-label="Remove Read"><Icon name="close" size={12} /></button></span><span className="cap-token"><span>Grep</span><button type="button" className="cap-token-remove" aria-label="Remove Grep"><Icon name="close" size={12} /></button></span><span className="cap-token is-retained"><code>LegacyShell</code><small>not recognized</small><button type="button" className="cap-token-remove" aria-label="Remove LegacyShell, not recognized"><Icon name="close" size={12} /></button></span><label className="cap-tap"><select className="cap-drawn cap-select is-add" aria-label="Add a tool" defaultValue=""><option value="">Add a tool…</option><option>Glob</option></select><Icon className="cap-select-chevron" name="arrow-down" size={14} /></label></div><div className="cap-v2-aside" /></div>
          </div>
          <div className="settings-group"><button type="button" role="switch" aria-checked={on} className="settings-row settings-switch-row" onClick={() => setOn(!on)}><span className="settings-row-copy"><span className="settings-row-title">Switch</span><span className="settings-row-note">Applies as soon as it is flipped; no Save step. The whole row is the target.</span></span>
            <span className="settings-switch" data-checked={on ? "" : undefined}><span className="settings-switch-thumb" /></span></button></div>
        </Specimen>
        <Specimen title="Buttons" note="One height per pointer. One primary action per area; destructive actions are tinted, never filled.">
          <div className="settings-row-actions"><button type="button" className="settings-button is-primary">Review changes</button><button type="button" className="settings-button">Refresh</button><button type="button" className="settings-button is-accent">Set up background…</button><button type="button" className="settings-button is-ghost">Discard</button><button type="button" className="settings-button is-danger">Remove profile</button><button type="button" className="settings-button is-primary" disabled>Saving…</button></div>
          <div className="settings-row-actions"><span className="settings-hit"><button type="button" className="settings-button is-compact">Check access</button></span><span className="settings-hit"><button type="button" className="settings-button is-compact is-ghost">Re-authenticate</button></span><span className="settings-row-note">Compact: beside a title. Drawn small, tapped at 44px.</span></div>
        </Specimen>
      </>}

      {show("rows") && <>
        <Specimen title="Rows, facts and disclosures" note="Rows are separated by hairlines, not boxes. A fact row puts its label in the same column as every field label.">
          <div className="settings-group">
            <div className="settings-row"><span className="settings-row-copy"><span className="settings-row-title">Restart Atlas</span><span className="settings-row-note">Running work is interrupted. 2 conversations are active.</span></span><span className="settings-row-actions"><button type="button" className="settings-button">Restart…</button></span></div>
            <div className="settings-kv"><span className="settings-kv-label">Agent config</span><div className="settings-kv-value"><span>Atlas Standard · Medium</span><code>atlas:standard · medium</code></div></div>
            <button type="button" className="settings-row"><span className="settings-row-copy"><span className="settings-row-title">Console</span><span className="settings-row-note">Shared by all agents</span></span><Icon name="chevron" size={14} /></button>
          </div>
          <div className="cap-tree">
            <details className="cap-group" open><summary><Icon name="chevron" size={12} className="cap-tree-chevron" /><span className="cap-group-title">Identity &amp; models</span><span className="cap-count">2</span><span className="cap-rollup settings-nav-badge is-warning">1 unsaved</span></summary>
              <div className="cap-nodes">
                <details className="cap-node" open><summary><Icon name="chevron" size={12} className="cap-tree-chevron" /><span className="cap-node-copy"><span className="cap-node-title">Identity<span className="settings-chip is-warning">1 unsaved</span></span><span className="settings-row-note">The agent’s name and role.</span></span><span className="cap-tree-state is-configured">Configured</span></summary>
                  <div className="cap-body"><div className="cap-field"><div className="cap-field-key">Display name</div><div className="cap-field-value"><span className="settings-fact-value">Atlas</span><span className="settings-row-note">A read-only fact shares its label’s baseline.</span></div></div></div></details>
                <details className="cap-node"><summary><Icon name="chevron" size={12} className="cap-tree-chevron" /><span className="cap-node-copy"><span className="cap-node-title">MCP servers</span><span className="settings-row-note"><strong>Next:</strong> Run mono-agent validate.</span></span><span className="cap-tree-state is-attention"><i />Needs attention</span></summary></details>
              </div></details>
          </div>
        </Specimen>
        <Specimen title="Chips and status" note="A chip counts or tags. A status is words in a tone; warning and danger keep their colour in every theme.">
          <div className="settings-chips"><span className="settings-chip">Agent config</span><span className="settings-chip is-accent">New</span><span className="settings-chip is-warning">Edited</span><span className="settings-chip is-danger">2 to fix</span><span className="settings-nav-badge is-warning">Unsaved</span><span className="settings-nav-badge is-accent">Applying</span><span className="cap-source-chip">CONFIG</span></div>
        </Specimen>
      </>}

      {show("surfaces") && <>
        <Specimen title="Callouts" note="A callout interrupts the column once. Warnings are never hidden or shortened.">
          <p className="settings-notice"><span><b>Atlas is offline.</b> Changes that need the agent are paused. Using the agent config still works.</span></p>
          <p className="settings-notice is-danger" role="alert">The saved profiles can’t be shown safely here. Fix them in the agent folder.</p>
        </Specimen>
        <Specimen title="Save bar" note="Sticky while a page has unsaved changes. The count, then Discard, then the one primary action.">
          <div className="settings-savebar cap-savebar" role="region" aria-label="Unsaved changes (example)"><span className="settings-savebar-text"><i className="settings-dot" aria-hidden="true" />2 unsaved changes <b className="cap-save-branches">Identity · Built-in tools</b></span><button type="button" className="settings-button is-ghost">Discard</button><button type="button" className="settings-button is-primary">Review changes</button></div>
        </Specimen>
        <Specimen title="Dialog" note="A confirmation is a title, one paragraph and its actions, with the safe action first in focus order. Shown in place here; in the product it is portalled and carries .settings-surface.">
          <div className="settings-surface browser-cache-confirm" role="group" aria-label="Example confirmation" style={{ position: "static", transform: "none", width: "min(100%, 400px)" }}><h2>Discard 2 unsaved changes?</h2><p>Discard your edits to Atlas’s settings. Nothing has been saved.</p><div className="browser-cache-actions"><button type="button" className="settings-button">Keep editing</button><button type="button" className="settings-button is-danger">Discard</button></div></div>
        </Specimen>
      </>}
    </div></main>
  </div>;
}

import { useEffect, useId, useState } from "react";
import { SUBAGENT_NATIVE_TOOLS, type SubagentAccess } from "@mono-agent/contracts/subagent-presentation";
import { Icon } from "../Icon";
import { Duration, Text, Tokens } from "./ExpandedSettings";
import { problemOf, type SectionProps } from "./ProfileIdentitySections";
import { SheetField } from "./SettingsSheet";
import { humanDuration } from "./subagents-model";

export const ACCESS_TEXT: Readonly<Record<SubagentAccess, readonly [string, string]>> = {
  "read-only": ["Read-only", "Read and search only. No edits, no commands."],
  edit: ["Edit", "Read and edit files in the working folder."],
  auto: ["Auto", "Edit files and run commands inside the sandbox."],
  unrestricted: ["Unrestricted", "No permission checks. Anything this agent’s machine allows."],
};

/** One access level for every model and provider: a list of whole-row choices, Unrestricted marked high risk. */
export function ProfileAccess({ view, dispatch, locked, label }: SectionProps) {
  const id = useId();
  return <section className="sa-sheet-group" aria-labelledby={`${id}-access`}><h3 id={`${id}-access`}>Access</h3>
    <p className="settings-row-note">What this subagent may do. One level, applied the same on every model and provider.</p>
    <SheetField label={<span id={`${id}-level`}>Level</span>}>
      <div className="sa-access" role="radiogroup" aria-labelledby={`${id}-level`}>
        {(Object.entries(ACCESS_TEXT) as [SubagentAccess, readonly [string, string]][]).map(([value, [title, text]]) => <label key={value} data-access={value}
          className={`sa-access-row${value === "unrestricted" ? " is-danger" : ""}`}>
          <input type="radio" className="settings-radio" name={`${id}-level`} checked={view.access === value} disabled={locked} aria-describedby={`${id}-${value}-text`}
            onChange={() => dispatch({ type: "profile-access", index: view.index, value })} />
          <span className="sa-access-text"><span>{title}</span><small id={`${id}-${value}-text`}>{text}</small></span>
          {value === "unrestricted" && <span className="settings-chip is-danger">High risk</span>}
        </label>)}
      </div>
      {view.access === "unrestricted" && <p className="settings-notice is-danger sa-risk" role="note"><span><strong>High risk.</strong> No permission checks on any model: this subagent can edit files,
        run commands and use the web and MCP tools without asking. Only this agent’s sandbox, when it is on, and the folder it starts in limit it. Only you can choose this, never {label}, and Review flags it.</span></p>}
      <p className="settings-row-note">{label} can’t change the level per call. This agent’s sandbox and the tools blocked for {label} always apply on top.</p>
    </SheetField>
  </section>;
}

/** Native-only tool lists that can only narrow the access level, collapsed until asked for or needing a fix. */
export function ProfileAdvanced({ view, dispatch, locked, label, issues, knownTools, servers, inheritedTurns }: SectionProps & {
  readonly knownTools: readonly string[]; readonly servers: readonly string[]; readonly inheritedTurns: number;
}) {
  const id = useId();
  const problem = problemOf(issues, "native");
  const [open, setOpen] = useState(problem !== undefined);
  // A problem that appears while it is closed (a narrower access level, say) opens it, so its alert is seen and heard.
  useEffect(() => { if (problem !== undefined) setOpen(true); }, [problem]);
  const { index, native } = view;
  const tools = SUBAGENT_NATIVE_TOOLS[view.access];
  const ceiling: readonly string[] = tools.ceiling;
  const set = (key: "native.allowedTools" | "native.disallowedTools" | "native.mcpServers" | "native.maxTurns", value: readonly string[] | number | null) =>
    dispatch({ type: "profile-cell", index, key, value });
  const fixable = issues.find((issue) => issue.cell === "native" && issue.fix?.type === "profile-clear-native");
  return <details className="sa-advanced" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary><Icon name="chevron" size={12} className="cap-tree-chevron" />Advanced: native tool overrides<small>{problem !== undefined ? "Needs a fix" : view.overrides === 0 ? "None" : `${view.overrides} ${view.overrides === 1 ? "override" : "overrides"}`}</small></summary>
    <div className="sa-advanced-body">
    <p className="settings-row-note"><strong>Native models only.</strong> For turns where {label} runs the tools itself. Antigravity models bring their own tools, so only the access level above applies to them.</p>
    {problem !== undefined && open && <div className="settings-notice cap-error" role="alert"><span>{problem}</span>
      {fixable && <button type="button" className="settings-button" disabled={locked} onClick={() => dispatch({ type: "profile-clear-native", index })}>Clear overrides</button>}</div>}
    <SheetField label={<span id={`${id}-allowed`}>Allowed tools</span>}>
      <div className="sa-segmented" role="radiogroup" aria-labelledby={`${id}-allowed`}>
        {([["level", "From access level"], ["own", "Own list"]] as const).map(([mode, text]) => <label key={mode} className={(native.allowedTools !== undefined) === (mode === "own") ? "is-selected" : undefined}>
          <input type="radio" name={`${id}-allowed-mode`} checked={(native.allowedTools !== undefined) === (mode === "own")} disabled={locked}
            onChange={() => set("native.allowedTools", mode === "own" ? [...tools.preset] : null)} />{text}</label>)}
      </div>
      {native.allowedTools === undefined ? <p className="settings-row-note">{tools.preset.join(", ")}.</p>
        : <Tokens value={native.allowedTools} options={ceiling} accepts={(name) => ceiling.includes(name)} ineffective={(name) => !ceiling.includes(name)} noun="tool" disabled={locked}
          set={(list) => set("native.allowedTools", list)} />}
      <p className="settings-row-note">A list can only narrow what the access level allows.</p>
    </SheetField>
    <SheetField label="Denied tools">
      <Tokens value={native.disallowedTools ?? []} options={knownTools} noun="tool" disabled={locked} set={(list) => set("native.disallowedTools", list.length ? list : null)} />
      <p className="settings-row-note">Shared blocks and tools blocked for {label} always apply too.</p>
    </SheetField>
    <SheetField label={<span id={`${id}-servers`}>MCP servers</span>}>
      <div className="sa-segmented" role="radiogroup" aria-labelledby={`${id}-servers`}>
        {([["none", "None"], ["own", "Own list"]] as const).map(([mode, text]) => <label key={mode} className={(native.mcpServers !== undefined) === (mode === "own") ? "is-selected" : undefined}>
          <input type="radio" name={`${id}-servers-mode`} checked={(native.mcpServers !== undefined) === (mode === "own")} disabled={locked}
            onChange={() => set("native.mcpServers", mode === "own" ? [] : null)} />{text}</label>)}
      </div>
      {native.mcpServers !== undefined && <Tokens value={native.mcpServers} options={servers} noun="server" disabled={locked} set={(list) => set("native.mcpServers", list)} />}
    </SheetField>
    <SheetField label="Model turns" htmlFor={`${id}-turns`}>
      <Text id={`${id}-turns`} type="number" min={1} max={400} step={1} disabled={locked} placeholder={String(inheritedTurns)} aria-describedby={`${id}-turns-note`}
        value={native.maxTurns ?? ""} onChange={(event) => {
          const raw = event.currentTarget.valueAsNumber;
          if (event.currentTarget.value === "") set("native.maxTurns", null); else if (Number.isSafeInteger(raw) && raw >= 1 && raw <= 400) set("native.maxTurns", raw);
        }} />
      <p id={`${id}-turns-note`} className="settings-row-note">{native.maxTurns === undefined ? `Uses ${label}’s limit: ${inheritedTurns}.` : "Own limit."}</p>
    </SheetField>
    </div>
  </details>;
}

/** How long one run may take. */
export function ProfileLimits({ view, dispatch, locked, label, inheritedMs }: SectionProps & { readonly inheritedMs: number }) {
  const id = useId();
  return <section className="sa-sheet-group" aria-labelledby={`${id}-limits`}><h3 id={`${id}-limits`}>Limits</h3>
    <SheetField label="Time per run" htmlFor={`${id}-timeout`}>
      <Duration id={`${id}-timeout`} label="Time per run" value={view.timeoutMs} defaultMs={inheritedMs} disabled={locked} set={(ms) => dispatch({ type: "profile-cell", index: view.index, key: "timeoutMs", value: ms ?? null })} />
      <p className="settings-row-note">{view.timeoutMs !== undefined ? `Own: ${humanDuration(view.timeoutMs)}.` : `Uses ${label}’s time per run: ${humanDuration(inheritedMs)}.`} At most 4 hours.</p>
    </SheetField>
  </section>;
}

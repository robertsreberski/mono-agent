import { INLINE_SUBAGENT_UNGRANTABLE } from "../../../../../contracts/src/subagent-tools.js";
import { useId, useState, useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_EFFECTS, SETTINGS_V2_MAX_ROWS, SETTINGS_V2_PROMPT_BYTES, parseSettingsV2Edit, settingsV2Rows, settingsV2WebBackendLabel,
  type SettingsV2Capability, type SettingsV2Change, type SettingsV2Effect, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Projection,
  type SettingsV2ModelRow, type SettingsV2ModelRowEdit, type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Sandbox, type SettingsV2Scalar, type SettingsV2Snapshot, type SettingsV2Unavailable, type SettingsV2Value,
} from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";
import { ModelName, RoutePicker, SelectWrap, activateBand, type SettingsCatalog } from "./AgentSettingsField";
import { durations, exactDuration, naturalUnit, parseDuration, type DurationUnit } from "./agent-settings-presentation";
import type { AgentSettingsEffort } from "@mono-agent/channel-operator/agent-settings";
import { Icon } from "../Icon";

export const expandedTitles: Record<SettingsV2Capability, string> = {
  subagents: "Subagents", "subagent-instances": "Persistent subagents", peers: "Peers", "tool-policy": "Built-in tools",
  "files-history": "Files and history", mcp: "MCP servers", "computer-use": "Desktop control", sandbox: "Sandbox",
  "web-search": "Web search", "web-fetch": "Web fetch", "provider-definitions": "Provider definitions",
};
export const expandedNodes: Record<SettingsV2Capability, string> = {
  subagents: "subagents", "subagent-instances": "persistent-subagents", peers: "peers", "tool-policy": "built-in-tools",
  "files-history": "files-history", mcp: "mcp", "computer-use": "desktop-control", sandbox: "sandbox",
  "web-search": "web-search", "web-fetch": "web-fetch", "provider-definitions": "provider-definitions",
};
export const expandedLabels: Record<SettingsV2Field, string> = {
  "subagents.enabled": "Delegation", "subagents.definitions": "Profiles", "subagents.models": "Model choices",
  "subagents.maxConcurrent": "Concurrent helpers", "subagents.maxPerTurn": "Helpers per turn", "subagents.timeoutMs": "Helper timeout",
  "subagents.commandTimeoutMs": "Command timeout", "subagents.maxTurns": "Helper turn limit", "subagents.providerRetryBudgetMs": "Retry budget",
  "subagents.inline.enabled": "Inline helpers", "subagents.inline.allowedTools": "Inline tool ceiling", "subagents.instances.enabled": "Persistent helpers",
  "subagents.instances.maxPerConversation": "Per conversation", "subagents.instances.idleTtlMs": "Idle time kept", "subagents.instances.maxTurns": "Turn limit",
  peers: "Peers", "tools.allowedTools": "Allowed tools", "tools.disallowedTools": "Always blocked",
  "tools.filesystem.readableRoots": "File tools can read", "tools.filesystem.writableRoots": "File tools can write",
  "tools.conversationSearch.datedSnippets": "Dated snippets", "tools.conversationRead.enabled": "Read other conversations",
  "tools.mcpConfigPath": "MCP configuration file", "tools.mcpRequestContextServers": "Request context", "tools.continuationServers": "Continuation reporting",
  "tools.mcpCallTimeoutMs": "Call timeout", "tools.mcpCallMaxTotalTimeoutMs": "Total call timeout",
  "tools.computerUse.backend": "Desktop driver", "tools.computerUse.command": "Driver executable", "sandbox.mode": "Protection", "sandbox.network.mode": "Network",
  "sandbox.network.allowlist": "Listed hosts", "sandbox.readableRoots": "Commands can read", "sandbox.writableRoots": "Commands can write", "sandbox.denyWrite": "Never write",
  "sandbox.fallback": "If the sandbox can’t start",
  "tools.web.search.backend": "Backends", "tools.web.search.searxng.endpoint": "SearXNG address",
  "tools.web.search.ollama.baseUrl": "Ollama address", "tools.web.search.ollama.trustPublicUrl": "Trust public Ollama",
  "tools.web.search.codex.model": "Codex search model", "tools.web.search.maxRequestsPerRun": "Requests per run",
  "tools.web.coordination": "Shared limits", "tools.web.fetch.provider": "Providers", "tools.web.fetch.render": "Render pages",
  "tools.web.fetch.browserCommand": "Browser command", providers: "Providers", "providers.piNative.transport": "Transport",
  "providers.piNative.cacheRetention": "Cache retention", "providers.piNative.promptCacheDiagnostics": "Cache diagnostics",
  "providers.piNative.piMaxRetries": "Request retries", "providers.piNative.maxRetryDelayMs": "Maximum retry delay",
  "providers.piNative.requestRetryBudgetMs": "Request retry budget",
};
const inlineUngrantable = (name: string) => INLINE_SUBAGENT_UNGRANTABLE.some((denied) => denied.toLowerCase() === name.toLowerCase());
const choices: Readonly<Record<string, string>> = { native: "Native sandbox", off: "Off", none: "No network", localhost: "This machine only",
  allowlist: "Listed hosts", all: "Any host", "fail-closed": "Stop the command", "unsafe-host-process": "Run on the host, unprotected", "cua-driver": "CuaDriver", never: "Never", auto: "Automatic", process: "Per agent process", host: "Shared across the host",
  ollama: "Ollama", lmstudio: "LM Studio", openai_compat: "OpenAI-compatible" };
const reasons: Record<SettingsV2Unavailable["code"], string> = {
  "path-platform-unsupported": "Path editing isn’t available on Windows. The console can’t verify path ownership on this host.",
  "protection-off": "Kept, but not applied while Protection is Off.", "desktop-unavailable": "Not available on this host. CuaDriver needs macOS or Windows.",
  "needs-bujo": "Needs BuJo memory.",
  "needs-agent-tools": "Needs the Agent and AgentManage tools. Allow both before starting persistent helpers.",
  "needs-mcp-file": "Attach a trusted MCP configuration file first, then restart to load its servers.",
  "mcp-unavailable": "The running agent has not reported this file’s server inventory. Other settings can still be saved.",
  "credential-bound": "Locked while a key is bound. Detach it in the owner terminal and restart before changing the address.",
  "opaque-value": "This saved value can’t be safely represented here. Edit it in the agent folder.",
  "collection-too-large": "This saved list exceeds the editor’s limit. It stays intact; edit it in the agent folder.",
};
const rowLabels: Record<string, string> = {
  name: "Name", alias: "Alias", model: "Model", description: "Description", promptPath: "Prompt file", effort: "Effort",
  allowedTools: "Allowed tools", disallowedTools: "Blocked tools", mcpServers: "MCP servers", maxTurns: "Turn limit",
  timeoutMs: "Timeout", context1M: "Context", sourceId: "Agent",
};
const bytes = (value: string) => new TextEncoder().encode(value).length;
function textDraft(input: HTMLInputElement): string | number | undefined {
  if (!input.value) return undefined;
  if (input.type !== "number") return bytes(input.value) <= 512 ? input.value : undefined;
  return Number.isSafeInteger(input.valueAsNumber) && input.valueAsNumber >= 0 ? input.valueAsNumber : undefined;
}
/* B1a control metrics: one drawn height, a 44px coarse band, 16px touch type. */
const Select = ({ className, ...props }: ComponentProps<"select">) => <SelectWrap><select {...props} className={`cap-drawn cap-select${className ? ` ${className}` : ""}`} /></SelectWrap>;
const Text = ({ className, ...props }: ComponentProps<"input">) => <label className={`cap-tap${props.type === "number" ? "" : " cap-text-wrap"}`} onClick={activateBand}>
  <input {...props} className={`cap-drawn cap-input${props.type === "number" ? " is-number" : ""}${className ? ` ${className}` : ""}`} /></label>;
const More = ({ title, count, children }: { readonly title: string; readonly count: string; readonly children: ReactNode }) => <details className="cap-manual cap-editor-more cap-v2-advanced">
  <summary><Icon name="chevron" size={12} className="cap-tree-chevron" />{title} <small>{count}</small></summary>{children}</details>;
const Reason = ({ text }: { readonly text: string }) => { const cut = text.indexOf(". "); return cut < 0 ? <strong>{text}</strong> : <><strong>{text.slice(0, cut + 1)}</strong>{" "}{text.slice(cut + 2)}</>; };
function Checkbox({ id, value, disabled, describe, defaultOn = false, set }: { readonly id: string; readonly value?: unknown; readonly disabled: boolean;
  readonly describe?: string; readonly defaultOn?: boolean; readonly set: (value: boolean) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { if (ref.current) ref.current.indeterminate = value === undefined; }, [value]);
  return <label className="cap-tap cap-checkbox" htmlFor={id}>
    <input id={id} ref={ref} type="checkbox" aria-describedby={describe} aria-checked={value === undefined ? "mixed" : value === true}
      checked={value === true} disabled={disabled} onChange={() => set(value !== true)} />
    <span>{value === undefined ? `Default · ${defaultOn ? "On" : "Off"}` : value ? "On" : "Off"}</span>
  </label>;
}
function Duration({ id, label, value, defaultMs, disabled, describe, set }: { readonly id: string; readonly label: string; readonly value?: unknown;
  readonly defaultMs?: number; readonly disabled: boolean; readonly describe?: string; readonly set: (value: number | undefined) => void }) {
  const [preferred, choose] = useState<DurationUnit>();
  const [typing, type] = useState<string>();
  const ms = typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
  const sample = ms ?? defaultMs;
  const formatted = sample === undefined ? undefined : exactDuration(sample, preferred ?? naturalUnit(sample));
  const unit = formatted?.unit ?? preferred ?? "seconds";
  return <div className="cap-duration">
    <Text id={id} aria-describedby={describe} inputMode="decimal" maxLength={23} disabled={disabled}
      value={typing ?? (ms === undefined ? "" : formatted?.text ?? "")} placeholder={ms === undefined ? formatted?.text ?? "Default" : undefined}
      onBlur={() => type(undefined)} onChange={(event) => {
        const raw = event.currentTarget.value;
        if (raw === "") { type(undefined); set(undefined); return; }
        const parsed = parseDuration(raw.replace(/\.$/u, ""), unit);
        if (parsed !== undefined) { choose(unit); type(raw); set(parsed); }
      }} />
    <Select aria-label={`${label} unit`} value={unit} disabled={disabled} onChange={(event) => { type(undefined); choose(event.currentTarget.value as DurationUnit); }}>
      {Object.keys(durations).map((u) => <option key={u}>{u}</option>)}
    </Select>
  </div>;
}
const defaultLabels: Partial<Record<SettingsV2Field, string>> = { "subagents.maxConcurrent": "5", "subagents.maxPerTurn": "20", "subagents.maxTurns": "100",
  "sandbox.network.mode": "No network", "sandbox.fallback": "Stop the command", "tools.computerUse.backend": "Off", "tools.web.coordination": "Per agent process", "tools.web.fetch.render": "Never",
  "tools.web.fetch.browserCommand": "agent-browser", "tools.web.search.maxRequestsPerRun": "4", "tools.web.search.codex.model": "gpt-5.6-luna",
  "tools.web.search.ollama.baseUrl": "http://127.0.0.1:11434", "providers.piNative.cacheRetention": "Long" };
const durationDefaults: Partial<Record<SettingsV2Field, number>> = { "subagents.timeoutMs": 14_400_000, "subagents.instances.idleTtlMs": 86_400_000, "subagents.commandTimeoutMs": 1_800_000,
  "tools.mcpCallTimeoutMs": 120_000, "tools.mcpCallMaxTotalTimeoutMs": 2_700_000 };
function Tokens({ value, set, options, noun, disabled, describe, ineffective }: { readonly value: readonly string[]; readonly set: (value: readonly string[]) => void;
  readonly options?: readonly string[]; readonly ineffective?: (name: string) => boolean; readonly noun: string; readonly disabled: boolean; readonly describe?: string }) {
  const [entry, setEntry] = useState("");
  const [announcement, announce] = useState("");
  const id = useId();
  const add = (name: string) => {
    if (!name || bytes(name) > 512 || value.includes(name) || value.length >= SETTINGS_V2_MAX_ROWS) return;
    set([...value, name]); setEntry(""); announce(`${name} added. ${value.length + 1} entries.`);
  };
  const remaining = options?.filter((name) => !value.includes(name));
  const remove = (name: string, index: number) => {
    set(value.filter((_, n) => n !== index)); announce(`${name} removed.`);
    requestAnimationFrame(() => (document.getElementById(`${id}-${index}`) ?? document.getElementById(id))?.focus());
  };
  return <div className="cap-tokens" aria-describedby={describe}>
    {value.map((name, index) => {
      const unavailable = ineffective?.(name) === true;
      const unknown = !unavailable && options !== undefined && !options.includes(name);
      return <span className={`cap-token${unknown || unavailable ? " is-retained" : ""}`} key={`${name}:${index}`}>{options === undefined || unknown || unavailable ? <code>{name}</code> : <span>{name}</span>}{unavailable ? <small>configured, ineffective</small> : unknown && <small>not recognized</small>}
        <button id={`${id}-${index}`} type="button" className="cap-token-remove" disabled={disabled} aria-label={`Remove ${name}${unavailable ? ", configured but ineffective" : unknown ? ", not recognized" : ""}`} onClick={() => remove(name, index)}><Icon name="close" size={11} strokeWidth={2} /></button></span>;
    })}
    {remaining !== undefined ? <Select id={id} className="is-add" aria-label={`Add a ${noun}`} value="" disabled={disabled || value.length >= SETTINGS_V2_MAX_ROWS || !remaining.length} onChange={(event) => add(event.currentTarget.value)}>
      <option value="">Add a {noun}…</option>{remaining.map((name) => <option key={name}>{name}</option>)}
    </Select> : <div className="cap-token-entry"><Text id={id} aria-label={`Add a ${noun}`} placeholder={`Add a ${noun}`} value={entry} maxLength={512}
      disabled={disabled || value.length >= SETTINGS_V2_MAX_ROWS} onChange={(event) => { if (bytes(event.currentTarget.value) <= 512) setEntry(event.currentTarget.value); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(entry.trim()); } }} />
      <button type="button" className="settings-button cap-drawn" disabled={disabled || !entry.trim() || value.includes(entry.trim()) || value.length >= SETTINGS_V2_MAX_ROWS} onClick={() => { add(entry.trim()); document.getElementById(id)?.focus(); }}>Add</button></div>}
    {options !== undefined && value.some((name) => !ineffective?.(name) && !options.includes(name)) && <p className="settings-row-note">Unrecognized entries stay as written until you remove them.</p>}
    <span className="sr-only" role="status">{announcement}</span>
  </div>;
}
const strings = (raw: unknown): readonly string[] => Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
const collection = (raw: SettingsV2Value): readonly SettingsV2Row[] => raw.state === "value" && Array.isArray(raw.value) ? raw.value as readonly SettingsV2Row[] : [];
const scalar = (raw: SettingsV2Value): SettingsV2Scalar | undefined => raw.state === "value" ? raw.value as SettingsV2Scalar : undefined;

function Rows({ field, snapshot, editor, catalog, label, disabled, describe }: { readonly label: string; readonly field: SettingsV2Projection; readonly snapshot: SettingsV2Snapshot;
  readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly disabled: boolean; readonly describe?: string }) {
  const id = useId();
  const [opened, setOpened] = useState<string>();
  const [announcement, announce] = useState("");
  const [promptMode, setPromptMode] = useState<Readonly<Record<string, "prompt" | "promptPath">>>({});
  const type = SETTINGS_V2_FIELDS[field.id][2];
  if (!settingsV2Rows(type)) return null;
  const profile = field.id === "subagents.definitions";
  const peers = field.id === "peers";
  const singular = profile ? "profile" : peers ? "peer" : "model choice";
  const stored = collection(field.saved);
  const originals = new Map(stored.map((row) => [row.handle, row.cells]));
  const draft = editor.expanded[field.id];
  const rows: readonly SettingsV2RowEdit[] = draft?.kind === "rows" ? draft.rows : draft?.kind === "unset" ? [] : stored.map(({ handle }) => ({ handle, cells: {} }));
  const renderCells = (row: SettingsV2RowEdit) => {
    const result = { ...originals.get(row.handle ?? ""), ...row.cells };
    if (row.cells.prompt !== undefined && row.cells.promptPath === undefined) delete result.promptPath;
    if (row.cells.promptPath !== undefined && row.cells.prompt === undefined) delete result.prompt;
    return result;
  };
  const persist = (next: readonly SettingsV2RowEdit[]) => editor.changeExpanded(field.id,
    next.length === stored.length && next.every((row, i) => row.handle === stored[i]?.handle && !Object.keys(row.cells).length)
      ? undefined : { field: field.id, kind: "rows", rows: next });
  const rowKey = (row: SettingsV2RowEdit, index: number) => row.handle ?? `new-${index}`;
  const focus = (key: string, slot: string) => requestAnimationFrame(() => document.getElementById(`${id}-${key}-${slot}`)?.focus());
  const handleCell = (index: number, name: string, value: SettingsV2Scalar | null) => {
    const row = rows[index]!;
    const payload = { ...row.cells };
    const old = originals.get(row.handle ?? "")?.[name];
    if (JSON.stringify(value) === JSON.stringify(old ?? null)) delete payload[name];
    else payload[name] = value;
    if (name === "prompt" && value !== null) delete payload.promptPath;
    if (name === "promptPath" && value !== null) delete payload.prompt;
    persist(rows.map((item, i) => i === index ? { ...row, cells: payload } : item));
  };
  const List = type.ordered ? "ol" : "ul";
  const cancelled = stored.filter((row) => !rows.some(({ handle }) => row.handle === handle));
  return <section className="cap-list" aria-label={expandedLabels[field.id]} aria-describedby={describe}>
    {!peers && <header><strong>{expandedLabels[field.id]} <small>{rows.length}</small></strong><span className="settings-row-note">{profile ? `Named helpers ${label} can start.` : `Shown in this order when ${label} delegates.`}</span></header>}
    <List>
      {rows.map((row, index) => {
        const key = rowKey(row, index);
        const cells = renderCells(row);
        const alias = cells.alias ?? cells.name;
        const model = typeof cells.model === "string" ? cells.model : "Same as agent";
        const name = typeof alias === "string" && alias ? alias : profile ? "New profile" : peers ? "New peer" : row.handle === undefined ? "New model choice" : model;
        const open = opened === key;
        const saved = row.handle !== undefined;
        const offline = peers && saved && typeof cells.sourceId === "string" && !snapshot.peers.includes(cells.sourceId);
        const cell = (name: string, keyType: string | readonly string[]) => {
          const item = cells[name];
          const controlId = `${id}-${key}-${name}`;
          const immutable = saved && (name === "alias" || (name === "name" && originals.get(row.handle ?? "")?.name !== undefined));
          let control: ReactNode;
          if (immutable) control = <span><code>{String(item)}</code><small className="settings-row-note"> Fixed after save. To rename, add a new {singular} and remove this one.</small></span>;
          else if (typeof keyType !== "string") control = <Select id={controlId} disabled={disabled} value={typeof item === "string" ? item : ""}
            onChange={(event) => handleCell(index, name, event.currentTarget.value || null)}><option value="">Default</option>{keyType.map((choice) => <option key={choice}>{choice}</option>)}</Select>;
          else if (keyType === "tools" || keyType === "servers") control = <Tokens noun={keyType === "tools" ? "tool" : "server"} value={strings(item)}
            options={keyType === "tools" ? snapshot.knownTools.filter((tool) => !["Agent", "AgentManage"].includes(tool)) : snapshot.mcpServers.map(({ name }) => name)}
            disabled={disabled} set={(list) => handleCell(index, name, list)} />;
          else if (keyType === "model") control = <RoutePicker catalog={catalog} used={new Map()} label={rowLabels.model!} disabled={disabled}
            route={typeof item === "string" ? { model: item, ...(typeof cells.effort === "string" ? { effort: cells.effort as AgentSettingsEffort } : {}) } : undefined}
            onModel={(model) => handleCell(index, name, model)} onEffort={profile && typeof item === "string" ? (effort) => handleCell(index, "effort", effort ?? null) : undefined} />;
          else if (keyType === "peer") control = <Select id={controlId} disabled={disabled} value={typeof item === "string" ? item : ""}
            onChange={(event) => handleCell(index, name, event.currentTarget.value || null)}>
            <option value="" disabled>Choose an agent</option>
            {typeof item === "string" && !snapshot.peers.includes(item) && <option value={item}>{item} · retained</option>}
            {snapshot.peers.map((peer) => <option key={peer}>{peer}</option>)}
          </Select>;
          else if (keyType === "boolean") control = <Select id={controlId} disabled={disabled} value={item == null ? "" : String(item)} onChange={(event) => handleCell(index, name, event.currentTarget.value === "" ? null : event.currentTarget.value === "true")}>
            <option value="">Default context</option><option value="false">Standard</option><option value="true">1M</option></Select>;
          else if (keyType === "duration") control = <Duration id={controlId} label={rowLabels[name] ?? name} value={item ?? undefined} disabled={disabled} set={(ms) => handleCell(index, name, ms ?? null)} />;
          else control = <Text id={controlId} disabled={disabled || (name === "promptPath" && field.promptPathUnavailable !== undefined)} type={keyType === "integer" ? "number" : "text"} value={typeof item === "number" || typeof item === "string" ? item : ""}
            maxLength={keyType === "id" ? 40 : 512} min={0} step={1} placeholder={keyType === "id" ? rowLabels[name] : ""}
            onChange={(event) => {
              const next = textDraft(event.currentTarget);
              if (next !== undefined || (!event.currentTarget.value && !event.currentTarget.validity.badInput)) handleCell(index, name, next ?? null);
            }} />;
          return <div className="cap-v2-cell" key={name}><label htmlFor={immutable || keyType === "model" ? undefined : controlId}>{rowLabels[name] ?? name}</label>
            <div className={profile ? "cap-row-control" : "cap-flat-control"}>{control}
              {keyType === "id" && !saved && <p className="settings-row-note">Lowercase letters, digits and hyphens. It can’t be changed after the first save.</p>}
              {profile && keyType === "model" && typeof item === "string" && <button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} onClick={() => handleCell(index, name, null)}>Use {label}’s model</button>}</div></div>;
        };
        const persistentMode = promptMode[key] ?? (cells.promptPath == null ? "prompt" : "promptPath");
        const inline = typeof cells.prompt === "string" ? cells.prompt : "";
        const advancedSet = ["disallowedTools", "mcpServers", "maxTurns", "timeoutMs"].filter((key) => cells[key] != null).length;
        return <li id={`${id}-${key}-row`} key={key} data-dirty={!saved || Object.keys(row.cells).length > 0 || (type.ordered && stored[index]?.handle !== row.handle) || undefined}>
          <div className="cap-item-row" data-open={open || undefined}>
            <div className="cap-item-id">{profile ? <button id={`${id}-${key}-open`} type="button" className="settings-button is-ghost" aria-expanded={open} onClick={() => setOpened(open ? undefined : key)}><Icon name="chevron" size={12} />{name}</button> : <><small aria-hidden="true">{type.ordered ? index + 1 : ""}</small>{name}</>}</div>
            <div className="cap-item-summary">{profile ? <>{typeof cells.model === "string" ? <ModelName model={cells.model} catalog={catalog} /> : model}<small> · {typeof cells.effort === "string" ? cells.effort : "Default effort"} · {strings(cells.allowedTools).length || "Default"} tools</small></>
              : peers ? <>{!saved && cell("alias", "id")}{cell("sourceId", "peer")}</> : <>{!saved && cell("name", "id")}{cell("model", "model")}{cell("context1M", "boolean")}</>}</div>
            <span className="cap-item-state">{!saved ? "New" : offline ? "Offline" : undefined}</span>
            <div className="cap-item-actions cap-route-actions">{type.ordered && [-1, 1].map((delta) => <button key={delta} id={`${id}-${key}-move-${delta}`} type="button" className="settings-button is-ghost cap-drawn" data-move={delta}
              disabled={disabled || index + delta < 0 || index + delta >= rows.length} aria-label={`Move ${name} ${delta < 0 ? "up" : "down"}`} onClick={() => {
                const next = [...rows]; next.splice(index + delta, 0, next.splice(index, 1)[0]!); persist(next);
                announce(`${name} moved to position ${index + delta + 1} of ${rows.length}.`);
                focus(rowKey(row, index + delta), `move-${index + 2 * delta < 0 || index + 2 * delta >= rows.length ? -delta : delta}`);
              }}><Icon name="chevron-down" size={14} strokeWidth={2} /></button>)}
              <button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} aria-label={`Remove ${name}`}
                onClick={() => { persist(rows.filter((_, i) => i !== index)); announce(`${name} removed.${saved ? " Restore is available until you save." : ""}`); saved ? focus(key, "restore") : focus("add", "add"); }}><Icon name="close" size={14} strokeWidth={2} /></button></div>
          </div>
          {offline && <p className="settings-row-note cap-item-reason">Kept as configured; {label} can’t reach it until it is back.</p>}
          {profile && open && <div className="cap-item-body">
            {cell("name", "id")}{cell("description", "text")}
            <div className="cap-v2-cell"><label htmlFor={`${id}-${key}-prompt-source`}>Prompt source</label><Select id={`${id}-${key}-prompt-source`} disabled={disabled}
              value={persistentMode} onChange={(event) => setPromptMode((previous) => ({ ...previous, [key]: event.currentTarget.value as "prompt" | "promptPath" }))}>
              <option value="prompt">Written here</option><option value="promptPath" disabled={field.promptPathUnavailable !== undefined}>From a file</option></Select></div>
            {field.promptPathUnavailable && <p className="settings-row-note">{reasons[field.promptPathUnavailable]}</p>}
            {persistentMode === "prompt" ? <div className="cap-v2-cell"><label htmlFor={`${id}-${key}-prompt`}>Inline prompt</label><div>
              <textarea id={`${id}-${key}-prompt`} rows={4} disabled={disabled} maxLength={SETTINGS_V2_PROMPT_BYTES} value={inline} placeholder={cells.prompt && typeof cells.prompt === "object" ? "Saved prompt is hidden. Enter text to replace it." : "Write the helper’s instructions"}
                onChange={(event) => { if (bytes(event.currentTarget.value) <= SETTINGS_V2_PROMPT_BYTES) handleCell(index, "prompt", event.currentTarget.value || null); }} />
              <p className="settings-row-note">{inline ? `${bytes(inline)} / ${SETTINGS_V2_PROMPT_BYTES} bytes` : "Review shows the prompt’s size, not its text."}</p></div></div> : cell("promptPath", "path")}
            {cell("model", "model")}{typeof cells.model !== "string" && cell("effort", ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])}{cell("allowedTools", "tools")}
            <More title="Advanced" count={`4 settings${advancedSet ? ` · ${advancedSet} set` : ""}`}>
              {cell("disallowedTools", "tools")}{cell("mcpServers", "servers")}{cell("maxTurns", "integer")}{cell("timeoutMs", "duration")}</More>
          </div>}
        </li>;
      })}
      {cancelled.map((row) => {
        const name = String(row.cells.name ?? row.cells.alias ?? row.cells.model ?? singular);
        return <li data-dirty className="cap-item-row is-removed" key={row.handle}><s>{name}</s><span>Removed</span><button id={`${id}-${row.handle}-restore`} type="button" className="settings-button cap-drawn" aria-label={`Restore ${name}`} disabled={disabled} onClick={() => {
          const rowIndex = stored.indexOf(row), next = [...rows];
          const before = next.findIndex(({ handle }) => stored.findIndex((entry) => handle === entry.handle) > rowIndex);
          next.splice(before < 0 ? next.length : before, 0, { handle: row.handle, cells: {} }); persist(next); announce(`${name} restored.`); if (profile) focus(row.handle, "open");
          else if (peers) focus(row.handle, "sourceId");
          else requestAnimationFrame(() => document.getElementById(`${id}-${row.handle}-row`)?.querySelector<HTMLElement>("[data-slot=model-selector-trigger]")?.focus());
        }}>Restore</button></li>;
      })}
    </List>
    <button id={`${id}-add-add`} type="button" className="settings-button is-ghost cap-drawn cap-add-trigger" disabled={disabled || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => {
      const key = `new-${rows.length}`; persist([...rows, { cells: {} }]); setOpened(key); announce(`${singular} added. ${rows.length + 1} entries.`);
      focus(key, peers ? "alias" : "name");
    }}><Icon name="new" size={14} />Add {singular}</button>
    <span className="sr-only" role="status">{announcement}</span>
  </section>;
}

const webDestinations: Readonly<Record<string, string>> = { local: "This machine · no key", parallel: "Parallel’s hosted service", searxng: "This machine · no key",
  ollama: "Your Ollama address", codex: "ChatGPT subscription", keyless: "Public search engines · no key", duckduckgo: "duckduckgo.com · no key", startpage: "startpage.com · no key" };
const moveFocus = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());
const ActionIcon = ({ action, label, ...props }: { readonly action: "up" | "down" | "close"; readonly label: string } & Omit<ComponentProps<"button">, "type">) =>
  <button {...props} type="button" className="settings-button is-ghost cap-drawn" data-move={action === "up" ? -1 : action === "down" ? 1 : undefined} aria-label={label} title={label}><Icon name={action === "close" ? "close" : "chevron-down"} size={14} strokeWidth={2} /></button>;

function WebChain({ id, allowed, selected, disabled, isDefault, dirty, set, revert }: { readonly id: "tools.web.search.backend" | "tools.web.fetch.provider";
  readonly allowed: readonly string[]; readonly selected: readonly string[]; readonly disabled: boolean; readonly isDefault: boolean; readonly dirty: boolean;
  readonly set: (value: readonly string[] | undefined) => void; readonly revert: () => void }) {
  const prefix = useId();
  const [announcement, announce] = useState("");
  const options = allowed.filter((name) => !selected.includes(name));
  const search = id === "tools.web.search.backend";
  const noun = search ? "backend" : "provider";
  return <section className="cap-list cap-web-chain" aria-label={expandedLabels[id]} data-dirty={dirty || undefined}>
    <header><strong>{expandedLabels[id]} <small>{selected.length}</small></strong><span className="settings-row-note">Tried in this order. {search ? "Queries go to the first backend that answers." : "Fetch URLs go to the first provider that can return a page."}</span></header>
    <ol className="cap-list-items">{selected.map((name, index) => <li className="cap-item" key={name}><div className="cap-item-row">
      <span className="cap-item-id"><small>{index + 1}.</small> {settingsV2WebBackendLabel(name)}</span><span className="cap-item-summary">{webDestinations[name]}</span>
      <div className="cap-item-actions cap-route-actions">{([-1, 1] as const).map((delta) => {
        const direction = delta < 0 ? "up" : "down", to = index + delta;
        return <ActionIcon key={direction} id={`${prefix}-${name}-${direction}`} action={direction} label={`Move ${settingsV2WebBackendLabel(name)} ${direction}`} disabled={disabled || to < 0 || to >= selected.length} onClick={() => {
          const next = [...selected]; next.splice(to, 0, next.splice(index, 1)[0]!); set(next);
          announce(`${settingsV2WebBackendLabel(name)} moved to position ${to + 1} of ${next.length}.`);
          moveFocus(`${prefix}-${name}-${to + delta < 0 || to + delta >= next.length ? delta < 0 ? "down" : "up" : direction}`);
        }} />;
      })}<ActionIcon action="close" label={`Remove ${settingsV2WebBackendLabel(name)}`} disabled={disabled || selected.length <= 1} onClick={() => {
        set(selected.filter((id) => id !== name)); announce(`${settingsV2WebBackendLabel(name)} removed.`); moveFocus(`${prefix}-add`);
      }} /></div>
    </div></li>)}</ol>
    <div className="cap-web-chain-actions"><Select id={`${prefix}-add`} className="is-add" aria-label={`Add a ${noun}`} disabled={disabled || options.length === 0} value="" onChange={({ currentTarget }) => {
      if (!currentTarget.value) return;
      set([...selected, currentTarget.value]); announce(`${settingsV2WebBackendLabel(currentTarget.value)} added.`);
      if (options.length === 1) moveFocus(`${prefix}-${currentTarget.value}-up`);
    }}><option value="">Add a {noun}…</option>{options.map((name) => <option key={name} value={name}>{settingsV2WebBackendLabel(name)}</option>)}</Select>
    {isDefault ? <span className="cap-v2-aside">Default</span> : <button className="settings-button is-ghost cap-drawn" type="button" disabled={disabled} onClick={() => set(undefined)}>Use default order</button>}
    {dirty && <button className="cap-revert" type="button" disabled={disabled} onClick={revert}>Revert</button>}</div>
    <span className="sr-only" role="status">{announcement}</span>
  </section>;
}

// Keep unvalidated address text in the input only. Reject it before it enters
// the shared draft (and clear it from the input); paste never sends credentials.
function Endpoint({ id, value, disabled, set, ...props }: { readonly id: string; readonly value?: string | undefined; readonly disabled: boolean;
  readonly set: (value: string | undefined) => void; readonly placeholder?: string | undefined; readonly "aria-describedby"?: string | undefined }) {
  const ref = useRef<HTMLInputElement>(null);
  const [invalid, setInvalid] = useState(false);
  useLayoutEffect(() => { if (ref.current) ref.current.value = value ?? ""; }, [value]);
  return <><label className="cap-tap cap-text-wrap" onClick={activateBand}><input ref={ref} id={id} type="text" inputMode="url" maxLength={512} spellCheck={false} autoComplete="off"
    className="cap-drawn cap-input" disabled={disabled} placeholder={props.placeholder} aria-invalid={invalid || undefined}
    aria-describedby={invalid ? `${id}-invalid` : props["aria-describedby"]} onBlur={({ currentTarget }) => {
      const address = currentTarget.value;
      if (address) {
        try { parseSettingsV2Edit({ kind: "set", field: "tools.web.search.searxng.endpoint", value: address }); }
        catch { currentTarget.value = value ?? ""; setInvalid(true); return; }
      }
      setInvalid(false); if ((address || undefined) !== value) set(address || undefined);
    }} /></label>{invalid && <p className="settings-row-note is-danger" role="alert" id={`${id}-invalid`}>Address not kept. Use an HTTP(S) URL with no user name, password, query or fragment.</p>}</>;
}

const modelLabels: Readonly<Record<string, string>> = { name: "Model name", alias: "Alias", displayName: "Display name", enabled: "Enabled",
  "capabilities.tool_use": "Tool use", "capabilities.reasoning": "Reasoning", "capabilities.reasoning_mode": "Reasoning mode", "capabilities.reasoning_levels": "Reasoning levels",
  "capabilities.reasoning_disable_supported": "Can disable reasoning", "capabilities.vision": "Vision", "capabilities.json_mode": "JSON mode",
  "capabilities.context_window": "Context window", "capabilities.num_ctx": "Native context tokens", "capabilities.max_tokens": "Max output tokens",
  "capabilities.family": "Model family", "capabilities.advertised_capabilities": "Advertised capabilities", "pricing.input_per_million": "Input / million",
  "pricing.cached_input_per_million": "Cached input / million", "pricing.cache_write_per_million": "Cache write / million", "pricing.output_per_million": "Output / million" };
const providerLabels: Readonly<Record<string, string>> = { id: "Provider ID", type: "Type", baseUrl: "Address", enabled: "Enabled", trustPublicUrl: "Trust public address", maxAdvertisedModels: "Advertised model limit" };
const boundCopy = "Locked while a key is bound. Detach it in the owner terminal and restart before changing Type or Address, or removing this provider.";
function providerControl(id: string, key: string, label: string, kind: string | readonly string[], value: unknown, disabled: boolean,
  set: (value: SettingsV2Scalar | null) => void, note?: ReactNode) {
  const describe = note === undefined ? undefined : `${id}-note`;
  const props = { id, disabled, "aria-describedby": describe };
  return <div key={id} className="cap-v2-cell"><label htmlFor={id}>{label}</label><div>
    {kind === "endpoint" ? <Endpoint {...props} value={typeof value === "string" ? value : undefined} set={(v) => set(v ?? null)} placeholder="http://127.0.0.1:8080/v1" />
      : kind === "boolean" ? <Select {...props} value={value === undefined ? "" : String(value)} onChange={({ currentTarget }) => set(currentTarget.value === "" ? null : currentTarget.value === "true")}>
        <option value="">Default{key === "enabled" ? " · on" : ""}</option><option value="true">On</option><option value="false">Off</option></Select>
      : typeof kind !== "string" ? <Select {...props} value={typeof value === "string" ? value : ""} onChange={({ currentTarget }) => set(currentTarget.value || null)}>
        <option value="">Default</option>{kind.map((item) => <option key={item} value={item}>{choices[item] ?? item}</option>)}</Select>
      : kind === "effort-list" || kind === "advertised-list" ? <div id={id}><Tokens value={strings(value)} noun={kind === "effort-list" ? "reasoning level" : "capability"} disabled={disabled} describe={describe}
        {...(kind === "effort-list" ? { options: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] } : {})} set={set} />{value !== undefined && <button className="settings-button is-ghost cap-drawn" type="button" disabled={disabled} onClick={() => set(null)}>Use default</button>}</div>
      : <Text {...props} type={["integer", "positive", "price"].includes(kind) ? "number" : "text"} min={kind === "positive" || key === "maxAdvertisedModels" ? 1 : 0} step={kind === "price" ? "any" : 1}
        max={key === "maxAdvertisedModels" ? 200 : undefined} maxLength={512} value={typeof value === "string" || typeof value === "number" ? value : ""}
        onChange={({ currentTarget }) => {
          if (currentTarget.validity.badInput || currentTarget.validity.rangeUnderflow || currentTarget.validity.rangeOverflow) return;
          const next = kind === "price" && Number.isFinite(currentTarget.valueAsNumber) ? currentTarget.valueAsNumber : textDraft(currentTarget);
          if (next !== undefined || !currentTarget.value) set(next ?? null);
        }} />}
    {note && <p className="settings-row-note" id={describe}>{note}</p>}</div></div>;
}
const withCells = (base: SettingsV2ModelRow | undefined, row: SettingsV2ModelRowEdit) => {
  const values = { ...base?.cells };
  for (const [key, value] of Object.entries(row.cells)) { if (value === null) delete values[key]; else values[key] = value; }
  return values;
};
function changeCells(row: SettingsV2ModelRowEdit, base: SettingsV2ModelRow | undefined, key: string, value: SettingsV2Scalar | null) {
  const cells = { ...row.cells };
  if ((value ?? undefined) === base?.cells[key]) delete cells[key]; else cells[key] = value;
  return cells;
}

function DefinitionList<Edit extends SettingsV2ModelRowEdit>({ saved, rows, disabled, noun, set, render, title, blank, restore, agent = "The agent", foot }: { readonly agent?: string; readonly foot?: ReactNode; readonly saved: readonly SettingsV2ModelRow[]; readonly rows: readonly Edit[]; readonly blank: () => Edit; readonly restore: (handle: string) => Edit;
  readonly disabled: boolean; readonly noun: "provider" | "model"; readonly set: (rows: readonly Edit[]) => void;
  readonly title?: string; readonly render: (base: SettingsV2ModelRow | undefined, row: Edit, key: string, disabled: boolean, update: (row: Edit) => void) => ReactNode }) {
  const prefix = useId();
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [announcement, announce] = useState("");
  const label = (cells: SettingsV2ModelRow["cells"]) => String(cells[noun === "provider" ? "id" : "name"] ?? `New ${noun}`);
  const removed = saved.filter(({ handle }) => !rows.some((row) => row.handle === handle));
  return <section className={`cap-list cap-definitions cap-${noun}-list`} aria-label={title ?? "Provider definitions"}>
    {title && <header><strong>{title} <small>{rows.length}</small></strong></header>}
    <ul className="cap-list-items">{rows.map((row, index) => {
      const base = saved.find(({ handle }) => handle === row.handle), key = row.handle ?? `new-${index}`;
      const id = `${prefix}-${key}`, cells = withCells(base, row), name = label(cells), title = cells.displayName ?? cells.baseUrl ?? (cells.type && choices[String(cells.type)]);
      const provider = noun === "provider" ? base as SettingsV2Row | undefined : undefined;
      const expanded = opened.has(key);
      const status = !base ? "New" : provider?.afterRestart ? "After restart" : cells.enabled === false ? "Off" : provider?.credentialBound ? "Key bound" : undefined;
      return <li key={key} className="cap-item" data-dirty={!base || Object.keys(row.cells).length > 0 || "models" in row || undefined}><div className="cap-item-row" data-open={expanded || undefined}>
        <div className="cap-item-id"><button className="settings-button is-ghost" id={`${id}-toggle`} type="button" aria-expanded={expanded} aria-controls={`${id}-body`} onClick={() => setOpened((old) => {
          const next = new Set(old); if (expanded) next.delete(key); else next.add(key); return next;
        })}><Icon name="chevron" size={12} className="cap-tree-chevron" />{name}</button></div>
        <span className="cap-item-summary">{typeof title === "string" && title}</span>{status && <span className="cap-item-state" data-tone={status === "Key bound" || status === "Off" ? "quiet" : undefined}><i aria-hidden="true" />{status}</span>}
        <div className="cap-item-actions cap-route-actions"><ActionIcon action="close" label={`Remove ${name}`} disabled={disabled || provider?.credentialBound === true || base?.opaque === true}
          onClick={() => { set(rows.filter((_, n) => n !== index)); announce(`${name} removed.`); moveFocus(base ? `${id}-restore` : `${prefix}-add`); }} /></div>
      </div>
      {provider?.credentialBound && !expanded && <p className="settings-row-note cap-item-reason cap-v2-reason"><Reason text={boundCopy} /></p>}
      {base?.opaque && <p className="settings-row-note cap-item-reason cap-v2-reason"><Reason text="Retained settings. This row can’t be removed here; unrecognized values stay in the file." /></p>}
      {provider?.afterRestart && <p className="settings-row-note cap-item-reason cap-v2-reason"><Reason text={`Not in Model routes yet. ${agent} loads this provider when it next starts.`} /></p>}
      {expanded && <div id={`${id}-body`} className="cap-item-body">{render(base, row, id, disabled, (next) => set(rows.map((item, n) => n === index ? next : item)))}</div>}</li>;
    })}{removed.map((row) => <li className="cap-item" data-dirty key={row.handle}><div className="cap-item-row is-removed"><s>{label(row.cells)}</s><span>Removed</span>
      <button id={`${prefix}-${row.handle}-restore`} type="button" className="settings-button cap-drawn" aria-label={`Restore ${label(row.cells)}`} disabled={disabled} onClick={() => {
        set([...rows, restore(row.handle)]); announce(`${label(row.cells)} restored.`); moveFocus(`${prefix}-${row.handle}-toggle`);
      }}>Restore</button></div></li>)}</ul>
    <div className="cap-list-foot"><button id={`${prefix}-add`} type="button" className="settings-button is-ghost cap-drawn cap-add-trigger" disabled={disabled || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => {
      const key = `new-${rows.length}`; set([...rows, blank()]); setOpened((old) => new Set([...old, key])); announce(`New ${noun} added.`);
      moveFocus(`${prefix}-${key}-${noun === "provider" ? "id" : "name"}`);
    }}><Icon name="new" size={14} />Add {noun}</button>{foot}</div><span className="sr-only" role="status">{announcement}</span>
  </section>;
}

function ProviderRows({ field, editor, disabled, providerLink, label }: { readonly label: string; readonly field: SettingsV2Projection; readonly editor: AgentSettingsEditor; readonly disabled: boolean; readonly providerLink: ReactNode }) {
  const saved = collection(field.saved);
  const defaults = saved.map(({ handle }) => ({ handle, cells: {} }));
  const draft = editor.expanded.providers;
  const rows = draft?.kind === "rows" ? draft.rows : defaults;
  const persist = (next: readonly SettingsV2RowEdit[]) => {
    const ordered = [...saved.flatMap(({ handle }) => next.filter((row) => row.handle === handle)), ...next.filter(({ handle }) => handle === undefined)];
    editor.changeExpanded("providers", JSON.stringify(defaults) === JSON.stringify(ordered) ? undefined : { field: "providers", kind: "rows", rows: ordered });
  };
  return <><p className="settings-row-note">Changes apply when {label} next starts. Add a provider and restart before choosing its models in Model routes.</p>
    {providerLink && <div className="cap-links">{providerLink}</div>}
    <DefinitionList<SettingsV2RowEdit> blank={() => ({ cells: {} })} restore={(handle) => ({ handle, cells: {} })} saved={saved} rows={rows} disabled={disabled} noun="provider" set={persist} agent={label}
      foot={draft && <button className="cap-revert" type="button" disabled={disabled} onClick={() => editor.changeExpanded("providers")}>Revert</button>}
      render={(base, edit, id, disabled, update) => {
        const provider = base as SettingsV2Row | undefined, row = edit as SettingsV2RowEdit;
        const cells = withCells(base, row), providerId = String(cells.id ?? ""), intrinsic = providerId === "ollama" || providerId === "lmstudio";
        const bound = provider?.credentialBound === true;
        const editCell = (key: string, value: SettingsV2Scalar | null) => update({ ...row, cells: changeCells(row, base, key, value) });
        const control = (key: keyof typeof SETTINGS_V2_FIELDS.providers[2]["keys"], lock = false, note?: ReactNode) => providerControl(`${id}-${key}`, key, providerLabels[key]!, SETTINGS_V2_FIELDS.providers[2].keys[key], cells[key], disabled || lock, (value) => editCell(key, value), note);
        const modelDefaults = provider?.models?.map(({ handle }) => ({ handle, cells: {} })) ?? [];
        return <>{base ? <div className="cap-v2-cell"><strong>Provider ID</strong><div><code>{providerId || "Unavailable"}</code><p className="settings-row-note">Fixed after the first save.</p></div></div>
          : control("id", false, "Lowercase letters, digits and hyphens. Fixed after the first save.")}
          {control("type", bound || !!provider?.builtin || intrinsic, intrinsic ? `Built-in local type: ${choices[providerId]}.` : provider?.builtin ? "Pi owns the endpoint for this provider. You can narrow its catalog." : undefined)}
          {control("baseUrl", bound || !!provider?.builtin || !!provider?.addressUnavailable, provider?.addressUnavailable || bound ? <>
            {bound && <Reason text={boundCopy} />}{provider?.addressUnavailable && <>{bound && " "}This saved address is hidden. Correct it in the owner terminal.</>}
            </> : provider?.builtin ? "Pi owns this address." : "Public endpoints require HTTPS and explicit trust. Never put a key in an address.")}
          {control("enabled")}{control("trustPublicUrl", !!provider?.builtin)}{control("maxAdvertisedModels")}
          {!provider?.builtin && <More title={bound ? "Key set in terminal" : "Set up in terminal"} count=""><p className="settings-row-note">In the agent folder, put the key in <code>.env</code> (or the configured environment file) and set this provider’s <code>apiKeyEnv</code> to the variable’s name. Then restart {label}. To move or remove the provider later, remove its <code>apiKeyEnv</code> and any old inline <code>apiKey</code> first, then restart. Keys are never shown here and are not part of Undo.</p></More>}
          {provider?.modelsUnavailable ? <p className="settings-row-note"><Reason text={reasons[provider.modelsUnavailable]} /></p> : <DefinitionList<SettingsV2ModelRowEdit> blank={() => ({ cells: {} })} restore={(handle) => ({ handle, cells: {} })} saved={provider?.models ?? []} rows={row.models ?? modelDefaults} noun="model" title="Models" disabled={disabled}
            set={(models) => {
              const ordered = [...modelDefaults.flatMap(({ handle }) => models.filter((model) => model.handle === handle)), ...models.filter(({ handle }) => handle === undefined)];
              const { models: _prior, ...rest } = row;
              update(JSON.stringify(modelDefaults) === JSON.stringify(ordered) ? rest : { ...rest, models: ordered });
            }} render={(baseModel, model, modelId, disabled, patchModel) => {
              const values = withCells(baseModel, model);
              const keys = SETTINGS_V2_FIELDS.providers[2].models;
              const controls = (advanced: boolean) => (Object.keys(keys) as (keyof typeof keys)[]).filter((key) => key.includes(".") === advanced).map((key) => providerControl(`${modelId}-${key}`, key, modelLabels[key]!, keys[key], values[key], disabled || key === "name" && baseModel?.opaque === true,
                (value) => patchModel({ ...model, cells: changeCells(model, baseModel, key, value) }),
                key === "name" && baseModel?.opaque ? "Retained metadata locks the model name. Edit the model in the agent folder to rename it." : undefined));
              const setCount = Object.keys(values).filter((key) => key.includes(".")).length;
              return <>{controls(false)}<More title="Capabilities and pricing" count={`16 settings${setCount ? ` · ${setCount} set` : ""}`}>{controls(true)}</More></>;
            }} />}
        </>;
      }} /></>;
}

export function SandboxSummary({ value, label, preview = false }: { readonly value: SettingsV2Sandbox; readonly label: string; readonly preview?: boolean }) {
  const retained = value.effective === "native" && (value.loadedMode ?? value.configured) === "off" && value.retainedJobs > 0;
  const effective = { native: retained ? "Native sandbox, workspace only" : "Native sandbox", off: "None", blocked: "Commands blocked", "unsafe-host-process": "Unprotected", unprobed: preview ? "Native sandbox" : "Native sandbox not yet checked" }[value.effective];
  const explanation = { native: retained ? <><strong>Retained ProcessJobs protection still applies.</strong> {value.retainedJobs} protected job {value.retainedJobs === 1 ? "folder keeps" : "folders keep"} commands sandboxed while Protection is Off.</>
    : preview ? "Commands run inside the sandbox with the reviewed network and folders."
      : "Commands run inside the sandbox using the settings loaded on the last start.", off: `Commands run directly on the host with ${label}’s own permissions.`,
    blocked: `The sandbox can’t start, and ${label} stops a command rather than run it unprotected.`,
    "unsafe-host-process": "The sandbox can’t start, so commands run directly on the host.", unprobed: preview ? `Checked when ${label} next starts; this review does not start the sandbox.` : `The console hasn’t verified sandbox availability for ${label}.` }[value.effective];
  return <div className="cap-v2-cell cap-effective" role="status"><strong>{preview ? "After restart" : "In effect"}</strong><div><strong className="cap-live" data-effect={value.effective}><i aria-hidden="true" />{effective}</strong>
    <p className="settings-row-note">{explanation}</p></div></div>;
}
export function ExpandedCapability({ capability, snapshot, editor, catalog, label, memoryMode, jump, providerLink }: { readonly capability: SettingsV2Capability; readonly snapshot: SettingsV2Snapshot;
  readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly label: string; readonly memoryMode?: string; readonly jump: (target: NonNullable<SettingsV2Unavailable["target"]>) => void; readonly providerLink?: ReactNode }) {
  const [toolSelection, setToolSelection] = useState(false);
  const fields = snapshot.fields.filter((field) => SETTINGS_V2_FIELDS[field.id][1] === capability);
  const resolved = (id: SettingsV2Field) => {
    const edit = editor.expanded[id];
    return edit?.kind === "set" ? edit.value : edit?.kind === "unset" ? undefined : scalar(snapshot.fields.find((field) => field.id === id)?.saved ?? { state: "unset" });
  };
  const search = strings(resolved("tools.web.search.backend") ?? ["parallel", "ollama"]);
  const visibleWebField = ({ id, saved }: SettingsV2Projection) => saved.state !== "unset" || editor.expanded[id] !== undefined
    || (id.includes(".ollama.") ? search.includes("ollama") : id.includes(".searxng.") ? search.includes("searxng") : id.includes(".codex.") ? search.includes("codex") : true);
  const visibleSearchFields = fields.filter(visibleWebField);
  const protectedOff = (resolved("sandbox.mode") ?? snapshot.sandbox?.configured) === "off";
  const network = resolved("sandbox.network.mode");
  const backend = resolved("tools.computerUse.backend");
  const locked = !editor.canSubmit || editor.saving || editor.flight !== undefined || editor.drift;
  const render = (field: SettingsV2Projection) => {
    const id = field.id, kind = SETTINGS_V2_FIELDS[id][2], value = resolved(id);
    const controlId = `agent-setting-${id}`;
    const helpId = `${controlId}-reason`;
    const protectedControl = id.startsWith("sandbox.") && id !== "sandbox.mode" && id !== "sandbox.fallback";
    const unavailable = protectedControl ? protectedOff ? { code: "protection-off" as const } : field.unavailable?.code === "protection-off" ? undefined : field.unavailable : field.unavailable;
    const renderUnsupported = id === "tools.web.fetch.render" && unavailable?.code === "path-platform-unsupported";
    const disabled = locked || unavailable !== undefined && !renderUnsupported;
    const repeated = unavailable !== undefined && ((unavailable.code === "protection-off" && id !== "sandbox.network.mode") || (unavailable.code === "desktop-unavailable" && id !== "tools.computerUse.backend"));
    const reason = unavailable === undefined || repeated ? undefined : <p id={helpId} className="settings-row-note cap-v2-reason"><Reason text={renderUnsupported ? "Automatic rendering is unavailable on Windows. The console can’t verify the browser command on this host." : reasons[unavailable.code]} />
      {unavailable.code === "needs-bujo" && memoryMode && ` Memory is set to ${memoryMode}.`}
      {field.saved.state === "oversized" && ` ${field.saved.count} entries retained.`}
      {"target" in unavailable && unavailable.target !== undefined && <button className="cap-revert" type="button" onClick={() => jump(unavailable.target!)}>Go to {unavailable.target === "memory" ? "Memory" : expandedTitles[unavailable.target]}</button>}</p>;
    const set = (next: SettingsV2Scalar | undefined) => editor.changeExpanded(id, next === undefined ? { kind: "unset", field: id } : { kind: "set", field: id, value: next });
    if (id === "providers") return <div key={id} id={controlId}><ProviderRows field={field} editor={editor} disabled={disabled} providerLink={providerLink} label={label} />{reason}</div>;
    if (settingsV2Rows(kind)) return <div id={controlId} key={id}><Rows field={field} snapshot={snapshot} editor={editor} catalog={catalog} label={label} disabled={disabled} describe={unavailable && helpId} />{reason}</div>;
    if (id === "tools.web.search.backend" || id === "tools.web.fetch.provider") return <div id={controlId} key={id}>
      <WebChain id={id} allowed={SETTINGS_V2_FIELDS[id][2].chain} selected={value === undefined ? id === "tools.web.search.backend" ? ["parallel", "ollama"] : ["local"] : strings(value)}
        disabled={disabled} isDefault={value === undefined} dirty={editor.expanded[id] !== undefined} set={set} revert={() => editor.changeExpanded(id)} />{reason}</div>;
    let body: ReactNode;
    const attrs = { id: `${controlId}-input`, disabled, "aria-describedby": unavailable && !repeated ? helpId : undefined };
    const defaultLabel = id === "sandbox.mode" ? fields.some((entry) => entry.id !== id && resolved(entry.id) !== undefined)
      ? "Native sandbox" : "Off until configured" : defaultLabels[id];
    const offDraft = id === "sandbox.mode" && value === "off" && editor.expanded[id] !== undefined;
    const webNote = id === "tools.web.search.searxng.endpoint" ? "Must be on this machine. If the file still uses the older name for this setting, saving replaces it."
      : id === "tools.web.search.ollama.baseUrl" ? "Use the exact https://ollama.com origin for hosted search. Save it before adding a key."
      : id === "tools.web.fetch.render" ? "Automatic rendering can run page scripts. Requires Local in the provider chain."
      : id === "tools.web.fetch.browserCommand" ? "One bare executable name or absolute path. No arguments." : undefined;
    const note = webNote ?? (offDraft ? (snapshot.sandbox?.retainedJobs ?? 0) > 0
      ? "After restart, retained ProcessJobs protection still applies."
      : `After restart, commands run directly on the host with ${label}’s own permissions.`
      : id.startsWith("tools.filesystem") ? `Relative paths start at ${label}’s agent folder.` : id === "sandbox.denyWrite" ? "Use absolute paths or patterns from the workspace. Deny rules win over write access. An empty list uses the defaults."
      : protectedControl && kind === "folders" ? "Relative paths start at the workspace." : id === "tools.computerUse.command" ? "One bare executable name or absolute path. No arguments."
        : id === "tools.mcpConfigPath" ? "Attach an existing trusted file. Server commands and credentials stay in that file."
          : id === "tools.disallowedTools" ? "Blocked tools stay blocked, whatever is allowed above." : undefined);
    if (id === "tools.allowedTools") {
      const list = strings(value);
      const mode = value === undefined ? "default" : list.includes("*") ? "all" : !list.length && !toolSelection ? "none" : "selected";
      body = <><Select {...attrs} value={mode} onChange={(event) => {
        const next = event.currentTarget.value; setToolSelection(next === "selected");
        set(next === "default" ? undefined : next === "all" ? ["*", ...list.filter((item) => item !== "*")] : next === "none" ? [] : list.filter((item) => item !== "*"));
      }}><option value="default">Default · all tools</option><option value="all">All tools</option><option value="selected">Selected tools</option><option value="none">No tools</option></Select>
        {(mode === "selected" || (mode === "all" && list.length > 1)) && <Tokens value={list.filter((item) => item !== "*")} options={snapshot.knownTools} noun="tool" disabled={disabled} set={(next) => set(mode === "all" ? ["*", ...next] : next)} />}
        <p className="settings-row-note">{mode === "default" ? "Nothing is set in the file; all built-ins are allowed unless blocked." : mode === "all" ? "Written as *. Blocked tools stay blocked." : mode === "none" ? "An empty list, not unset. Built-in tools are not offered." : `Choose the tools ${label} may call.`}</p></>;
    } else if (kind === "boolean") body = <Checkbox id={attrs.id} disabled={disabled} describe={attrs["aria-describedby"]} value={value}
      defaultOn={id === "subagents.inline.enabled"} set={set} />;
    else if (kind === "endpoint") body = <Endpoint {...attrs} value={typeof value === "string" ? value : undefined} set={set} placeholder={defaultLabel} />;
    else if (typeof kind !== "string") body = "chain" in kind ? null : <Select {...attrs} value={typeof value === "string" ? value : field.saved.state === "invalid" && !editor.expanded[id] ? "invalid" : ""} onChange={(event) => set(event.currentTarget.value || undefined)}>
      {field.saved.state === "invalid" && <option value="invalid" disabled>Invalid — choose a replacement</option>}<option value="">{defaultLabel ? `Default · ${defaultLabel}` : "Default"}</option>
      {kind.map((item) => <option key={item} value={item} disabled={renderUnsupported && item === "auto"}>{id === "tools.web.fetch.render" && item === "auto" ? "When a page needs it" : choices[item] ?? item}</option>)}</Select>;
    else if (["tools", "servers", "hosts", "folders"].includes(kind)) body = <Tokens value={strings(value).length === 0 && id === "sandbox.denyWrite" ? field.defaultTokens ?? [] : strings(value)}
      noun={kind === "tools" ? "tool" : kind === "servers" ? "server" : kind === "hosts" ? "host" : id === "sandbox.denyWrite" ? "path" : "folder"}
      options={kind === "tools" ? id === "subagents.inline.allowedTools" ? snapshot.knownTools.filter((name) => !inlineUngrantable(name)) : snapshot.knownTools : kind === "servers" ? snapshot.mcpServers.filter((server) => id === "tools.mcpRequestContextServers" ? server.transport === "stdio" : server.transport !== "remote").map(({ name }) => name) : undefined}
      {...(id === "subagents.inline.allowedTools" ? { ineffective: inlineUngrantable } : {})}
      disabled={disabled} describe={unavailable && !repeated ? helpId : undefined} set={set} />;
    else if (kind === "duration") body = <Duration id={attrs.id} label={expandedLabels[id]} value={value} defaultMs={durationDefaults[id]} disabled={disabled} describe={attrs["aria-describedby"]} set={set} />;
    else body = <Text {...attrs} disabled={disabled || (id === "tools.computerUse.command" && backend !== "cua-driver")}
      type={kind === "integer" || kind === "positive" ? "number" : "text"} min={kind === "positive" ? 1 : 0} step={1} maxLength={512} placeholder={id === "tools.computerUse.command" ? "cua-driver" : defaultLabel ?? "Default"}
      value={typeof value === "number" || typeof value === "string" ? value : ""} onChange={(event) => {
        const next = textDraft(event.currentTarget);
        if ((next !== undefined && (kind !== "positive" || next !== 0)) || (!event.currentTarget.value && !event.currentTarget.validity.badInput)) set(next);
      }} />;
    if (id === "sandbox.network.allowlist" && network !== "allowlist" && !protectedOff && value === undefined) return null;
    return <div className="cap-v2-cell" id={controlId} key={id} data-dirty={editor.expanded[id] !== undefined || undefined}>
      <label htmlFor={attrs.id}>{expandedLabels[id]}</label><div>{body}{note && <p className="settings-row-note">{note}</p>}{reason}</div>
      {unavailable && !renderUnsupported ? unavailable.code === "protection-off" || repeated ? null : <span className="cap-v2-aside">Unavailable</span>
        : <div className="cap-v2-aside">{value === undefined ? <span>Default</span> : <button type="button" className="settings-button is-ghost cap-drawn" aria-label={`Use default for ${expandedLabels[id]}`} disabled={disabled} onClick={() => set(undefined)}>Use default</button>}
          {editor.expanded[id] && <button type="button" className="cap-revert" disabled={locked} onClick={() => editor.changeExpanded(id)}>Revert</button>}</div>}</div>;
  };
  return <div className="cap-v2" key={`${snapshot.revision}:${capability}`}>
    {capability === "sandbox" && snapshot.sandbox && <SandboxSummary value={snapshot.sandbox} label={label} />}
    {capability === "subagents" ? <>{fields.filter(({ id }) => ["subagents.enabled", "subagents.definitions", "subagents.models"].includes(id)).map(render)}
      {resolved("subagents.enabled") !== true && <button className="settings-button cap-drawn" type="button" disabled={locked || editor.count > 0 || !editor.groups.some((group) => group.group === "tools")} onClick={() => void editor.reviewChanges("subagents-enable")}>Turn on delegation…</button>}
      <More title="Limits" count="6 settings">{fields.filter(({ id }) => !["subagents.enabled", "subagents.definitions", "subagents.models"].includes(id) && !id.includes(".inline.")).map(render)}</More>
      <More title="Inline helpers" count="2 settings">{fields.filter(({ id }) => id.includes(".inline.")).map(render)}</More></>
      : capability === "provider-definitions" ? <>{fields.filter(({ id }) => id === "providers").map(render)}
        <More title="Pi request options" count={`${fields.length - 1} settings`}>{fields.filter(({ id }) => id !== "providers").map(render)}</More></>
      : capability === "web-search" ? <>{visibleSearchFields.filter(({ id }) => id === "tools.web.search.backend" || id === "tools.web.search.searxng.endpoint").map(render)}
        <More title="Advanced" count={`${visibleSearchFields.filter(({ id }) => id !== "tools.web.search.backend" && id !== "tools.web.search.searxng.endpoint").length} settings`}>{visibleSearchFields.filter(({ id }) => id !== "tools.web.search.backend" && id !== "tools.web.search.searxng.endpoint").map(render)}</More></>
      : fields.filter(({ id }) => id !== "sandbox.fallback").map(render)}
    {capability === "sandbox" && <More title="Advanced" count="1 setting">{fields.filter(({ id }) => id === "sandbox.fallback").map(render)}</More>}
    {capability === "tool-policy" && <div className="cap-v2-cell"><strong>Can call</strong><div><strong className="cap-live">{snapshot.callableTools.length} {snapshot.callableTools.length === 1 ? "tool" : "tools"}</strong>
      <p className="settings-row-note">{snapshot.callableTools.join(", ") || "None"}. {snapshot.toolEvidence === "last-turn" ? `As of ${label}’s last turn that used tools.` : `Built-in tools before ${label} first uses tools. External tools aren’t checked.`}</p></div></div>}
    {capability === "mcp" && snapshot.mcpServers.length > 0 && <p className="settings-row-note">Loaded server names: {snapshot.mcpServers.map(({ name, transport }) => `${name} (${transport})`).join(", ")}.</p>}
  </div>;
}

const headings = { execution: "Execution and access", protection: "Protection and network", audience: "Who receives data", model: "Model use and cost" } as const;
const effectCopy = (label: string) => ({
  "tools-expanded": [`${label} can call more tools.`],
  "delegation-expanded": ["Helpers can do more.", "They can run more at once, for longer, or with more tools."],
  "child-lifetime-expanded": [`${label} can keep more persistent helpers,`, "or keep them going for more turns."],
  "desktop-enabled": [`${label} can control this computer’s screen,`, "with the permissions the driver already has."],
  "mcp-exposure": ["More outside tool servers can offer tools", `to ${label} or its helpers.`],
  "history-access": [`${label} can read more of your earlier conversations`, "in owner web conversations."],
  "file-access-expanded": ["File tools can reach more folders."],
  "sandbox-defaults": ["This turns the sandbox on.", "Unless you change them, commands get no network and stop if the sandbox can’t start."],
  "sandbox-weakened": ["Commands are less confined.", "They can reach more folders or run with less protection."],
  "network-expanded": ["Commands can reach more of the network."],
  "retained-job-protection": ["Retained ProcessJobs protection still applies.", "Commands stay sandboxed even with Protection Off."],
  "peer-audience": [`${label} can hand text to another agent.`, "A peer was added, or now points at a different agent."],
  "peer-alias-retained": ["Earlier peer conversations stay where they are.", "Removing or renaming a peer does not move or delete them."],
  "mcp-context": ["More tool servers receive request details", "or can report follow-up work."],
  "child-expiry-changed": ["Persistent helper conversations are kept for a different time.", "Nothing is deleted now."],
  "delegation-model-changed": ["Helpers may use a different model.", "Usage and cost can change with it."],
  "model-route-restored": [`${label} goes back to its earlier models`, "for new turns."],
  "ollama-credential-required": ["Hosted Ollama stays unavailable until a key is bound."],
  "search-audience": ["Search queries reach a different destination or order."],
  "fetch-audience": ["Fetch URLs or content reach a different destination or order."],
  "browser-rendering-disabled": ["Local fetch no longer starts a browser to render pages."],
  "text-route-restored": ["A model is no longer marked embedding-only.", "It can be offered for text generation after restart."],
  "browser-rendering": ["Local fetch can start the browser executable.", "Rendering can run the page’s scripts."],
  "host-web-coordination": ["Web quotas and cooldowns change scope.", "Host coordination shares them across agents; process coordination keeps them separate."],
  "provider-destination": ["Inference can go to a different endpoint.", "A bound key cannot be moved with these settings."],
  "pi-retry-cache": ["Retry or cache policy changes.", "This can affect provider billing or retention."],
  "pi-diagnostics": ["Run artifacts change what cache metadata they keep."],
  "pricing-probe-unavailable": ["Check access will stop running for this provider.", "It needs comparable prices for the eligible models before it can run again."],
  "pricing-probe-changed": ["Check access may test a different model.", "When model prices are comparable, the check picks the lowest estimated cost. These prices don’t change what the provider bills."],
  "embedding-only-route": ["An embedding-only model is not a text route.", "It won’t appear in the text model picker."],
  "search-budget-model": ["Web search model use or request budget changes.", "This can affect usage or quota."],
  "other-config-restored": ["Undo also restores settings this page does not show.", "Check the file in the owner terminal if you need to see them."],
} satisfies Record<SettingsV2Effect["code"], readonly [string, string?]>);
export function SettingsEffects({ effects, label, undo = false, basic }: { readonly label: string; readonly effects: readonly SettingsV2Effect[]; readonly undo?: boolean;
  readonly basic?: Partial<Record<keyof typeof headings, readonly ReactNode[]>> }) {
  const copy = effectCopy(label);
  const count = effects.length + Object.values(basic ?? {}).reduce((sum, items) => sum + items.length, 0);
  if (!count) return null;
  return <section className="cap-effects"><header><h3>{undo ? "What undoing allows" : "What these changes allow"}</h3><span>{count} {count === 1 ? "thing" : "things"} to check</span></header>
    {(Object.keys(headings) as (keyof typeof headings)[]).map((heading) => {
      const rows = effects.filter(({ code }) => SETTINGS_V2_EFFECTS[code][0] === heading);
      if (rows.length === 0 && !basic?.[heading]?.length) return null;
      return <div className="cap-effect-category" key={heading}><h4>{headings[heading]}</h4><ul>{rows.map(({ code, count, order, strict }) => {
        const capability = SETTINGS_V2_EFFECTS[code][1];
        const first = order?.[0];
        const lead = code === "ollama-credential-required" && strict === true ? "Web search is unavailable until a key is bound."
          : first === undefined ? copy[code][0] : `${code === "search-audience" ? "Search queries" : "Fetch URLs"} go to ${settingsV2WebBackendLabel(first)}${order!.length > 1 ? " first" : ""}.`;
        return <li key={code}><strong>{lead}</strong>{order && order.length > 1 ? ` Next, if needed: ${order.slice(1).map(settingsV2WebBackendLabel).join(", then ")}.` : copy[code][1] ? ` ${copy[code][1]}` : null}{count === undefined ? "" : ` (${count} ${count === 1 ? "folder" : "folders"})`} <small>{capability === "settings" ? "Config file" : expandedTitles[capability]}</small></li>;
      })}{basic?.[heading]?.map((row, i) => <li key={i}>{row}</li>)}</ul></div>;
    })}</section>;
}
export const expandedIssueText: Record<SettingsV2Issue["code"], string> = {
  "path-platform-unsupported": "Path editing isn’t available on Windows. Change this binding in the owner terminal.",
  "invalid-value": "Check the value or choose a supported one.", "unknown-row": "The saved list changed. Refresh and review again.",
  inapplicable: "This setting isn’t applicable with the other settings in this draft.", "unsafe-path": "A path is missing or unsafe. Check it in the agent folder.",
  "collection-too-large": "At most 32 entries per list and 64 edits per review are supported.", "prompt-too-large": "An inline prompt exceeds 8 KiB.",
  "request-too-large": "These edits exceed 64 KiB. Review fewer changes together.", "response-too-large": "The review exceeds 128 KiB. Review fewer changes together.",
  "candidate-invalid": "The composed settings did not pass validation. Check the draft or run mono-agent validate in the agent folder.",
  "undo-unavailable": "The exact backup could not be verified.", "plugin-declarations-changed": "Plugin declarations changed. Restore this file in the owner terminal.",
  "model-unavailable": "Choose a model available to the running agent.", "needs-agent-tools": "Allow the required Agent tools without changing deny rules.",
  "mcp-unavailable": "The server list or reserved computer-use name could not be verified. Load the selected MCP file with the agent, or check its names and transports.",
  "credential-bound": "Locked while a key is bound. Detach it in the owner terminal and restart before changing its destination. Credential changes cannot be undone here.",
  "route-stranded": "A configured text route would become unavailable. Select a compatible loaded route first or include its replacement in this review.",
  "opaque-row": "This row has settings the console can’t safely replace or remove. Keep it or edit it in the agent folder.",
};
function RowFacts({ row, catalog }: { readonly row: SettingsV2ModelRow; readonly catalog: SettingsCatalog }) {
  const facts = Object.entries(row.cells).filter(([key]) => !["name", "alias", "id"].includes(key));
  return <>{facts.map(([key, cell], index) => <span key={key}>{index > 0 && " · "}{key === "prompt" && typeof cell === "object" && "digest" in cell
    ? `Prompt written here, ${cell.bytes} bytes` : <>{modelLabels[key] ?? providerLabels[key] ?? rowLabels[key] ?? key}: {key === "model" && typeof cell === "string" ? <ModelName model={cell} catalog={catalog} />
      : Array.isArray(cell) ? cell.join(", ") : typeof cell === "boolean" ? cell ? "On" : "Off" : choices[String(cell)] ?? String(cell)}</>}</span>)}</>;
}
function ExpandedValues({ value, order = false }: { readonly value: SettingsV2Value; readonly order?: boolean }) {
  if (value.state !== "value") return <>{value.state === "unset" ? "Default" : value.state === "oversized" ? `${value.count} retained entries` : "Not representable"}</>;
  const raw = scalar(value);
  if (order && Array.isArray(raw) && raw.length) return <>{raw.map((name) => settingsV2WebBackendLabel(String(name))).join(", ")}</>;
  return <>{Array.isArray(raw) ? <code>{raw.length ? raw.join(", ") : "[empty]"}</code> : typeof raw === "boolean" ? raw ? "On" : "Off" : choices[String(raw)] ?? String(raw)}</>;
}

function DefinitionDiff({ before, after, catalog }: { readonly before: readonly SettingsV2Row[]; readonly after: readonly SettingsV2Row[]; readonly catalog: SettingsCatalog }) {
  const cellDiff = (a: SettingsV2ModelRow, b: SettingsV2ModelRow) => {
    const keys = [...new Set([...Object.keys(a.cells), ...Object.keys(b.cells)])].filter((key) => JSON.stringify(a.cells[key]) !== JSON.stringify(b.cells[key]));
    if (!keys.length) return null;
    const shown = (cell: unknown) => cell === undefined ? "Default" : Array.isArray(cell) ? cell.join(", ") : typeof cell === "boolean" ? cell ? "On" : "Off" : choices[String(cell)] ?? String(cell);
    return <>{keys.map((key) => <div className="cap-diff-line" key={key}><span className="cap-before">{modelLabels[key] ?? providerLabels[key] ?? key}: {shown(a.cells[key])}</span><span aria-hidden="true">→</span><strong>{shown(b.cells[key])}</strong></div>)}</>;
  };
  const modelDelta = (old: readonly SettingsV2ModelRow[], next: readonly SettingsV2ModelRow[]) => {
    const match = (a: SettingsV2ModelRow, b: SettingsV2ModelRow) => a.handle === b.handle || a.cells.name !== undefined && a.cells.name === b.cells.name;
    return [...old.filter((row) => !next.some((item) => match(item, row))).map((row) => <div key={row.handle}><s>{String(row.cells.name ?? "Model")}</s> · Removed</div>),
      ...next.flatMap((row) => {
        const prior = old.find((item) => match(item, row));
        const cellChange = prior ? cellDiff(prior, row) : null;
        const diff = prior ? cellChange && <><small>{String(row.cells.name ?? "Model")}</small>{cellChange}</> : <><strong>{String(row.cells.name ?? "Model")}</strong> · Added <small><RowFacts row={row} catalog={catalog} /></small></>;
        return diff ? [<div key={row.handle}>{diff}</div>] : [];
      })];
  };
  const same = (a: SettingsV2Row, b: SettingsV2Row) => a.handle === b.handle || a.cells.id !== undefined && a.cells.id === b.cells.id;
  return <div className="cap-row-diff">{before.filter((row) => !after.some((item) => same(item, row))).map((row) => <div key={row.handle}><s>{String(row.cells.id ?? "Provider")}</s> · Removed</div>)}
    {after.flatMap((row) => {
      const prior = before.find((item) => same(item, row));
      const models = modelDelta(prior?.models ?? [], row.models ?? []);
      if (!prior) return [<div key={row.handle}><strong>{String(row.cells.id ?? "Provider")}</strong> · Added <small><RowFacts row={row} catalog={catalog} /></small>{models}</div>];
      const diff = cellDiff(prior, row);
      return diff || models.length ? [<div key={row.handle}><strong>{String(row.cells.id ?? "Provider")}</strong>{diff}{models}</div>] : [];
    })}</div>;
}

export function ExpandedDiff({ change, catalog }: { readonly change: SettingsV2Change; readonly catalog: SettingsCatalog }) {
  const kind = SETTINGS_V2_FIELDS[change.field][2];
  if (["tools", "servers", "hosts", "folders"].includes(String(kind)) && change.before.state === "value" && change.after.state === "value") {
    const old = strings(change.before.value), next = strings(change.after.value);
    const added = next.filter((item) => !old.includes(item)), removed = old.filter((item) => !next.includes(item));
    if (added.length || removed.length) return <ul className="cap-list-diff">
      {added.map((item) => <li key={`add:${item}`}><strong>{item}</strong> Added</li>)}
      {removed.map((item) => <li key={`remove:${item}`}><s>{item}</s> Removed</li>)}
    </ul>;
  }
  if (change.field === "providers" && change.before.state !== "oversized" && change.after.state !== "oversized") return <DefinitionDiff catalog={catalog} before={collection(change.before)} after={collection(change.after)} />;
  const order = typeof kind === "object" && "chain" in kind;
  if (!settingsV2Rows(kind) || change.before.state === "oversized" || change.after.state === "oversized") return <div className="cap-diff-line">
    <span className="cap-before"><ExpandedValues value={change.before} order={order} /></span><span aria-hidden="true">→</span>
    <strong><ExpandedValues value={change.after} order={order} /></strong></div>;
  const old = collection(change.before), next = collection(change.after);
  const label = (row: SettingsV2Row) => String(row.cells.name ?? row.cells.alias ?? row.cells.model ?? "Row");
  const matches = (a: SettingsV2Row, b: SettingsV2Row) => a.handle === b.handle || label(a) === label(b);
  const orderChanged = kind.ordered && old.length === next.length && old.every((row) => next.some((item) => matches(row, item)))
    && old.some((row, i) => !matches(row, next[i]!));
  return <div className="cap-row-diff">
    {old.filter((row) => !next.some((item) => matches(row, item))).map((row) => <div key={row.handle}><s>{label(row)}</s> · Removed</div>)}
    {next.flatMap((row) => {
      const previous = old.find((item) => matches(row, item));
      if (!previous) return [<div key={row.handle}><strong>{label(row)}</strong> Added <small><RowFacts row={row} catalog={catalog} /></small></div>];
      if (JSON.stringify(previous.cells) === JSON.stringify(row.cells)) return [];
      return [<div className="cap-diff-line" key={row.handle}><span className="cap-before"><RowFacts row={previous} catalog={catalog} /></span><span aria-hidden="true">→</span><strong><RowFacts row={row} catalog={catalog} /></strong></div>];
    })}
    {orderChanged && <div className="cap-diff-line"><span className="cap-before">{old.map(label).join(", ")}</span><span aria-hidden="true">→</span><strong>{next.map(label).join(", ")}</strong></div>}
    {next.length === 0 && old.length === 0 && <span>{change.after.state === "unset" ? "Reset to default" : "Empty list"}</span>}
  </div>;
}

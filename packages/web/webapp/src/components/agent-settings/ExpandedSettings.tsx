import { useId, useState, type ReactNode } from "react";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_EFFECTS, SETTINGS_V2_EFFECT_TEXT, SETTINGS_V2_MAX_ROWS, SETTINGS_V2_PROMPT_BYTES, settingsV2Rows,
  type SettingsV2Capability, type SettingsV2Change, type SettingsV2Effect, type SettingsV2Field, type SettingsV2Issue, type SettingsV2Projection,
  type SettingsV2Row, type SettingsV2RowEdit, type SettingsV2Sandbox, type SettingsV2Scalar, type SettingsV2Snapshot, type SettingsV2Unavailable, type SettingsV2Value,
} from "../../../../../channel-operator/src/agent-settings-v2.js";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";
import type { SettingsCatalog } from "./AgentSettingsField";
import { Icon } from "../Icon";

export const expandedTitles: Record<SettingsV2Capability, string> = {
  subagents: "Subagents", "subagent-instances": "Persistent subagents", peers: "Peers", "tool-policy": "Built-in tools",
  "files-history": "Files and history", mcp: "MCP servers", "computer-use": "Desktop control", sandbox: "Sandbox",
};
export const expandedNodes: Record<SettingsV2Capability, string> = {
  subagents: "subagents", "subagent-instances": "persistent-subagents", peers: "peers", "tool-policy": "built-in-tools",
  "files-history": "files-history", mcp: "mcp", "computer-use": "desktop-control", sandbox: "sandbox",
};
export const expandedLabels: Record<SettingsV2Field, string> = {
  "subagents.enabled": "Delegation", "subagents.definitions": "Profiles", "subagents.models": "Model choices",
  "subagents.maxConcurrent": "Concurrent helpers", "subagents.maxPerTurn": "Helpers per turn", "subagents.timeoutMs": "Helper timeout (ms)",
  "subagents.commandTimeoutMs": "Command timeout (ms)", "subagents.maxTurns": "Helper turn limit", "subagents.providerRetryBudgetMs": "Retry budget (ms)",
  "subagents.inline.enabled": "Inline helpers", "subagents.inline.allowedTools": "Inline tool ceiling", "subagents.instances.enabled": "Persistent helpers",
  "subagents.instances.maxPerConversation": "Per conversation", "subagents.instances.idleTtlMs": "Idle time kept (ms)", "subagents.instances.maxTurns": "Turn limit",
  peers: "Peers", "tools.allowedTools": "Allowed tools", "tools.disallowedTools": "Always blocked",
  "tools.filesystem.readableRoots": "File tools can read", "tools.filesystem.writableRoots": "File tools can write",
  "tools.conversationSearch.datedSnippets": "Dated snippets", "tools.conversationRead.enabled": "Read other conversations",
  "tools.mcpConfigPath": "MCP configuration file", "tools.mcpRequestContextServers": "Request context", "tools.continuationServers": "Continuation reporting",
  "tools.mcpCallTimeoutMs": "Call timeout (ms)", "tools.mcpCallMaxTotalTimeoutMs": "Total call timeout (ms)",
  "tools.computerUse.backend": "Desktop driver", "tools.computerUse.command": "Driver executable", "sandbox.mode": "Protection", "sandbox.network.mode": "Network",
  "sandbox.network.allowlist": "Listed hosts", "sandbox.readableRoots": "Commands can read", "sandbox.writableRoots": "Commands can write", "sandbox.denyWrite": "Never write",
  "sandbox.fallback": "If the sandbox can’t start",
};
const choices: Readonly<Record<string, string>> = { native: "Native sandbox", off: "Off", none: "No network", localhost: "This machine only",
  allowlist: "Listed hosts", all: "Any host", "fail-closed": "Stop the command", "unsafe-host-process": "Run on the host, unprotected", "cua-driver": "CuaDriver" };
const reasons: Record<SettingsV2Unavailable["code"], string> = {
  "protection-off": "Kept, but not applied while Protection is Off.", "desktop-unavailable": "Not available on this host. A supported desktop host is required.",
  "needs-bujo": "Needs BuJo memory. Dated snippets aren’t available at the current memory tier.",
  "needs-agent-tools": "Needs the Agent and AgentManage tools. Allow both before starting persistent helpers.",
  "needs-mcp-file": "Attach a trusted MCP configuration file first, then restart to load its servers.",
  "opaque-value": "This saved value can’t be safely represented here. Edit it in the agent folder.",
  "collection-too-large": "This saved list exceeds the editor’s limit. It stays intact; edit it in the agent folder.",
};
const rowLabels: Record<string, string> = {
  name: "Name", alias: "Alias", model: "Model", description: "Description", promptPath: "Prompt file", effort: "Effort",
  allowedTools: "Allowed tools", disallowedTools: "Blocked tools", mcpServers: "MCP servers", maxTurns: "Turn limit",
  timeoutMs: "Timeout (ms)", context1M: "Long context", sourceId: "Agent source ID",
};
const bytes = (value: string) => new TextEncoder().encode(value).length;
function Tokens({ value, set, options, noun, disabled, describe }: { readonly value: readonly string[]; readonly set: (value: readonly string[]) => void;
  readonly options?: readonly string[]; readonly noun: string; readonly disabled: boolean; readonly describe?: string }) {
  const [entry, setEntry] = useState("");
  const [announcement, announce] = useState("");
  const id = useId();
  const add = (name: string) => {
    if (!name || value.includes(name) || value.length >= SETTINGS_V2_MAX_ROWS) return;
    set([...value, name]); setEntry(""); announce(`${name} added. ${value.length + 1} entries.`);
  };
  const remaining = options?.filter((name) => !value.includes(name));
  const remove = (name: string, index: number) => {
    set(value.filter((_, n) => n !== index)); announce(`${name} removed.`);
    requestAnimationFrame(() => (document.getElementById(`${id}-${index}`) ?? document.getElementById(id))?.focus());
  };
  return <div className="cap-tokens" aria-describedby={describe}>
    {value.map((name, index) => {
      const unknown = options !== undefined && !options.includes(name);
      return <span className={`cap-token${unknown ? " is-retained" : ""}`} key={`${name}:${index}`}><code>{name}</code>{unknown && <small>not recognized</small>}
        <button id={`${id}-${index}`} type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} aria-label={`Remove ${name}${unknown ? ", not recognized" : ""}`} onClick={() => remove(name, index)}>×</button></span>;
    })}
    {remaining !== undefined ? <select id={id} aria-label={`Add a ${noun}`} value="" disabled={disabled || value.length >= SETTINGS_V2_MAX_ROWS || !remaining.length} onChange={(event) => add(event.currentTarget.value)}>
      <option value="">Add a {noun}…</option>{remaining.map((name) => <option key={name}>{name}</option>)}
    </select> : <div className="cap-token-entry"><input id={id} aria-label={`Add a ${noun}`} placeholder={`Add a ${noun}`} value={entry} maxLength={512}
      disabled={disabled || value.length >= SETTINGS_V2_MAX_ROWS} onChange={(event) => setEntry(event.currentTarget.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(entry.trim()); } }} />
      <button type="button" className="settings-button cap-drawn" disabled={disabled || !entry.trim() || value.includes(entry.trim()) || value.length >= SETTINGS_V2_MAX_ROWS} onClick={() => { add(entry.trim()); document.getElementById(id)?.focus(); }}>Add</button></div>}
    {options !== undefined && value.some((name) => !options.includes(name)) && <p className="settings-row-note">Unrecognized entries stay as written until you remove them.</p>}
    <span className="sr-only" role="status">{announcement}</span>
  </div>;
}
const strings = (raw: unknown): readonly string[] => Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
const collection = (raw: SettingsV2Value): readonly SettingsV2Row[] => raw.state === "value" && Array.isArray(raw.value) ? raw.value as readonly SettingsV2Row[] : [];
const scalar = (raw: SettingsV2Value): SettingsV2Scalar | undefined => raw.state === "value" ? raw.value as SettingsV2Scalar : undefined;

function Rows({ field, snapshot, editor, catalog, disabled, describe }: { readonly field: SettingsV2Projection; readonly snapshot: SettingsV2Snapshot;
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
  const modelOptions = catalog.options.map((option) => option.id);
  const List = type.ordered ? "ol" : "ul";
  const cancelled = stored.filter((row) => !rows.some(({ handle }) => row.handle === handle));
  return <section className="cap-list" aria-label={expandedLabels[field.id]} aria-describedby={describe}>
    {!peers && <header><strong>{expandedLabels[field.id]} <span className="settings-chip">{rows.length}</span></strong><span className="settings-row-note">{profile ? "Named helpers the agent can start." : "Shown in this order when the agent delegates."}</span></header>}
    <List>
      {rows.map((row, index) => {
        const key = rowKey(row, index);
        const cells = renderCells(row);
        const alias = cells.alias ?? cells.name;
        const model = typeof cells.model === "string" ? cells.model : "Same as agent";
        const name = typeof alias === "string" && alias ? alias : profile ? "New profile" : peers ? "New peer" : model;
        const open = opened === key;
        const saved = row.handle !== undefined;
        const offline = peers && saved && typeof cells.sourceId === "string" && !snapshot.peers.includes(cells.sourceId);
        const cell = (name: string, keyType: string | readonly string[]) => {
          const item = cells[name];
          const controlId = `${id}-${key}-${name}`;
          const immutable = saved && (name === "alias" || (name === "name" && originals.get(row.handle ?? "")?.name !== undefined));
          let control: ReactNode;
          if (immutable) control = <span><code>{String(item)}</code><small className="settings-row-note"> Fixed after save. To rename, add a new {singular} and remove this one.</small></span>;
          else if (typeof keyType !== "string") control = <select id={controlId} disabled={disabled} value={typeof item === "string" ? item : ""}
            onChange={(event) => handleCell(index, name, event.currentTarget.value || null)}><option value="">Default</option>{keyType.map((choice) => <option key={choice}>{choice}</option>)}</select>;
          else if (keyType === "tools" || keyType === "servers") control = <Tokens noun={keyType === "tools" ? "tool" : "server"} value={strings(item)}
            options={keyType === "tools" ? snapshot.knownTools.filter((tool) => !["Agent", "AgentManage"].includes(tool)) : snapshot.mcpServers.map(({ name }) => name)}
            disabled={disabled} set={(list) => handleCell(index, name, list)} />;
          else if (keyType === "boolean") control = <select id={controlId} disabled={disabled} value={item == null ? "" : String(item)} onChange={(event) => handleCell(index, name, event.currentTarget.value === "" ? null : event.currentTarget.value === "true")}>
            <option value="">Default</option><option value="true">On</option><option value="false">Off</option></select>;
          else control = <input id={controlId} disabled={disabled} type={keyType === "integer" || keyType === "duration" ? "number" : "text"}
            list={keyType === "model" ? `${id}-models` : keyType === "peer" ? `${id}-peers` : undefined} value={typeof item === "number" || typeof item === "string" ? item : ""}
            maxLength={keyType === "id" ? 40 : 512} min={0} step={1} placeholder={keyType === "id" ? "lowercase-name" : keyType === "model" ? "provider:model" : ""}
            onChange={(event) => handleCell(index, name, !event.currentTarget.value ? null : event.currentTarget.type === "number" ? event.currentTarget.valueAsNumber : event.currentTarget.value)} />;
          return <div className="cap-v2-cell" key={name}><label htmlFor={immutable ? undefined : controlId}>{rowLabels[name] ?? name}</label>{control}</div>;
        };
        const persistentMode = promptMode[key] ?? (cells.promptPath == null ? "prompt" : "promptPath");
        const inline = typeof cells.prompt === "string" ? cells.prompt : "";
        return <li key={key}>
          <div className="cap-item-row" data-open={open || undefined}>
            <div className="cap-item-id">{profile ? <button id={`${id}-${key}-open`} type="button" className="settings-button is-ghost" aria-expanded={open} onClick={() => setOpened(open ? undefined : key)}><Icon name="chevron" size={12} />{name}</button> : <><small aria-hidden="true">{type.ordered ? index + 1 : ""}</small>{name}</>}</div>
            <div className="cap-item-summary">{profile ? <>{model}<small> · {typeof cells.effort === "string" ? cells.effort : "Default effort"} · {strings(cells.allowedTools).length || "Default"} tools</small></>
              : peers ? <>{!saved && cell("alias", "id")}{cell("sourceId", "peer")}</> : <>{cell("model", "model")}{cell("name", "id")}{cell("context1M", "boolean")}</>}</div>
            <span className="cap-item-state">{!saved ? "New" : offline ? "Offline" : undefined}</span>
            <div className="cap-item-actions">{type.ordered && [-1, 1].map((delta) => <button key={delta} id={`${id}-${key}-move-${delta}`} type="button" className="settings-button is-ghost cap-drawn"
              disabled={disabled || index + delta < 0 || index + delta >= rows.length} aria-label={`Move ${name} ${delta < 0 ? "up" : "down"}`} onClick={() => {
                const next = [...rows]; next.splice(index + delta, 0, next.splice(index, 1)[0]!); persist(next);
                announce(`${name} moved to position ${index + delta + 1} of ${rows.length}.`);
                focus(rowKey(row, index + delta), `move-${index + 2 * delta < 0 || index + 2 * delta >= rows.length ? -delta : delta}`);
              }}>{delta < 0 ? "↑" : "↓"}</button>)}
              <button type="button" className="settings-button is-ghost cap-drawn" disabled={disabled} aria-label={`Remove ${name}`}
                onClick={() => { persist(rows.filter((_, i) => i !== index)); announce(`${name} removed.${saved ? " Restore is available until you save." : ""}`); saved ? focus(key, "restore") : focus("add", "add"); }}>×</button></div>
          </div>
          {offline && <p className="settings-row-note cap-item-reason">Offline. Kept as configured; the agent can’t reach it until it is back.</p>}
          {profile && open && <div className="cap-item-body">
            {cell("name", "id")}{cell("description", "text")}
            <div className="cap-v2-cell"><label htmlFor={`${id}-${key}-prompt-source`}>Prompt source</label><select id={`${id}-${key}-prompt-source`} disabled={disabled}
              value={persistentMode} onChange={(event) => setPromptMode((previous) => ({ ...previous, [key]: event.currentTarget.value as "prompt" | "promptPath" }))}>
              <option value="prompt">Written here</option><option value="promptPath">From a file</option></select></div>
            {persistentMode === "prompt" ? <div className="cap-v2-cell"><label htmlFor={`${id}-${key}-prompt`}>Inline prompt</label><div>
              <textarea id={`${id}-${key}-prompt`} rows={4} disabled={disabled} maxLength={SETTINGS_V2_PROMPT_BYTES} value={inline} placeholder={cells.prompt && typeof cells.prompt === "object" ? "Saved prompt is hidden. Enter text to replace it." : "Write the helper’s instructions"}
                onChange={(event) => handleCell(index, "prompt", event.currentTarget.value || null)} />
              <p className="settings-row-note">{inline ? `${bytes(inline)} / ${SETTINGS_V2_PROMPT_BYTES} bytes` : "Prompt text is not returned in Review."}</p></div></div> : cell("promptPath", "path")}
            {cell("model", "model")}{cell("effort", ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"])}{cell("allowedTools", "tools")}
            <details className="cap-v2-advanced"><summary>Advanced · 4 settings{Object.keys(cells).filter((k) => ["disallowedTools", "mcpServers", "maxTurns", "timeoutMs"].includes(k)).length > 0 ? " · set" : ""}</summary>
              {cell("disallowedTools", "tools")}{cell("mcpServers", "servers")}{cell("maxTurns", "integer")}{cell("timeoutMs", "duration")}</details>
          </div>}
        </li>;
      })}
      {cancelled.map((row) => {
        const name = String(row.cells.name ?? row.cells.alias ?? row.cells.model ?? singular);
        return <li className="cap-item-row is-removed" key={row.handle}><s>{name}</s><span>Removed</span><button id={`${id}-${row.handle}-restore`} type="button" className="settings-button cap-drawn" aria-label={`Restore ${name}`} disabled={disabled} onClick={() => {
          const rowIndex = stored.indexOf(row), next = [...rows];
          const before = next.findIndex(({ handle }) => stored.findIndex((entry) => handle === entry.handle) > rowIndex);
          next.splice(before < 0 ? next.length : before, 0, { handle: row.handle, cells: {} }); persist(next); announce(`${name} restored.`); focus(row.handle, "open");
        }}>Restore</button></li>;
      })}
    </List>
    <button id={`${id}-add-add`} type="button" className="settings-button is-ghost cap-drawn" disabled={disabled || rows.length >= SETTINGS_V2_MAX_ROWS} onClick={() => {
      const key = `new-${rows.length}`; persist([...rows, { cells: {} }]); setOpened(key); announce(`${singular} added. ${rows.length + 1} entries.`);
      focus(key, peers ? "alias" : profile ? "name" : "model");
    }}>+ Add {singular}</button>
    <span className="sr-only" role="status">{announcement}</span>
    <datalist id={`${id}-models`}>{modelOptions.slice(0, 128).map((model) => <option key={model} value={model} />)}</datalist>
    <datalist id={`${id}-peers`}>{snapshot.peers.map((peer) => <option key={peer} value={peer} />)}</datalist>
  </section>;
}

export function SandboxSummary({ value, preview = false }: { readonly value: SettingsV2Sandbox; readonly preview?: boolean }) {
  const effective = { native: "Native sandbox", off: "None", blocked: "Commands blocked", "unsafe-host-process": "Unprotected host process", unprobed: "Native sandbox not verified" }[value.effective];
  return <div className="cap-v2-cell cap-effective" role="status"><strong>{preview ? "After restart" : "In effect"}</strong><div><strong>{effective}</strong>
    <p className="settings-row-note">{value.retainedJobs > 0 ? <>Retained ProcessJobs protection still applies. {value.retainedJobs} protected {value.retainedJobs === 1 ? "folder" : "folders"} remain excluded from commands. </> : null}
      {value.effective === "unprobed" ? "This review does not probe the sandbox engine. " : ""}Network: {choices[value.network]}. Fallback: {choices[value.fallback]}.</p></div></div>;
}
export function ExpandedCapability({ capability, snapshot, editor, catalog, jump }: { readonly capability: SettingsV2Capability; readonly snapshot: SettingsV2Snapshot;
  readonly editor: AgentSettingsEditor; readonly catalog: SettingsCatalog; readonly jump: (target: NonNullable<SettingsV2Unavailable["target"]>) => void }) {
  const [toolSelection, setToolSelection] = useState(false);
  const fields = snapshot.fields.filter((field) => SETTINGS_V2_FIELDS[field.id][1] === capability);
  const resolved = (id: SettingsV2Field) => {
    const edit = editor.expanded[id];
    return edit?.kind === "set" ? edit.value : edit?.kind === "unset" ? undefined : scalar(snapshot.fields.find((field) => field.id === id)?.saved ?? { state: "unset" });
  };
  const protectedOff = resolved("sandbox.mode") === "off";
  const network = resolved("sandbox.network.mode");
  const backend = resolved("tools.computerUse.backend");
  const locked = !editor.canSubmit || editor.saving || editor.flight !== undefined || editor.drift;
  const render = (field: SettingsV2Projection) => {
    const id = field.id, kind = SETTINGS_V2_FIELDS[id][2], value = resolved(id);
    const controlId = `agent-setting-${id}`;
    const helpId = `${controlId}-reason`;
    const protectedControl = id.startsWith("sandbox.") && id !== "sandbox.mode" && id !== "sandbox.fallback";
    const unavailable = protectedControl ? protectedOff ? { code: "protection-off" as const } : field.unavailable?.code === "protection-off" ? undefined : field.unavailable : field.unavailable;
    const disabled = locked || unavailable !== undefined;
    const reason = unavailable === undefined ? undefined : <p id={helpId} className="settings-row-note cap-v2-reason"><strong>{reasons[unavailable.code]}</strong>
      {field.saved.state === "oversized" && ` ${field.saved.count} entries retained.`}
      {"target" in unavailable && unavailable.target !== undefined && <button className="cap-revert" type="button" onClick={() => jump(unavailable.target!)}>Go to {unavailable.target === "memory" ? "Memory" : expandedTitles[unavailable.target]}</button>}</p>;
    const set = (next: SettingsV2Scalar | undefined) => editor.changeExpanded(id, next === undefined ? { kind: "unset", field: id } : { kind: "set", field: id, value: next });
    if (settingsV2Rows(kind)) return <div id={controlId} key={id}><Rows field={field} snapshot={snapshot} editor={editor} catalog={catalog} disabled={disabled} describe={unavailable && helpId} />{reason}</div>;
    let body: ReactNode;
    const attrs = { id: `${controlId}-input`, disabled, "aria-describedby": unavailable && helpId };
    const note = id.startsWith("tools.filesystem") ? "Relative paths start at the agent folder (cwd)." : id === "sandbox.denyWrite" ? "Wins over write access. Relative paths start at the workspace."
      : protectedControl && kind === "folders" ? "Relative paths start at the workspace." : id === "tools.computerUse.command" ? "One bare executable name or absolute path. No arguments."
        : id === "tools.mcpConfigPath" ? "Attach an existing trusted file. Server commands and credentials stay in that file."
          : id === "tools.disallowedTools" ? "Blocked tools stay blocked, whatever is allowed above." : undefined;
    if (id === "tools.allowedTools") {
      const list = strings(value);
      const mode = value === undefined ? "default" : list.includes("*") ? "all" : !list.length && !toolSelection ? "none" : "selected";
      body = <><select {...attrs} value={mode} onChange={(event) => {
        const next = event.currentTarget.value; setToolSelection(next === "selected");
        set(next === "default" ? undefined : next === "all" ? ["*", ...list.filter((item) => item !== "*")] : next === "none" ? [] : list.filter((item) => item !== "*"));
      }}><option value="default">Default · all tools</option><option value="all">All tools</option><option value="selected">Selected tools</option><option value="none">No tools</option></select>
        {(mode === "selected" || (mode === "all" && list.length > 1)) && <Tokens value={list.filter((item) => item !== "*")} options={snapshot.knownTools} noun="tool" disabled={disabled} set={(next) => set(mode === "all" ? ["*", ...next] : next)} />}
        <p className="settings-row-note">{mode === "default" ? "Nothing is set in the file; all built-ins are allowed unless blocked." : mode === "all" ? "Written as *. Blocked tools stay blocked." : mode === "none" ? "An empty list, not unset. Built-in tools are not offered." : "Choose the built-ins this agent may call."}</p></>;
    } else if (kind === "boolean") body = <select {...attrs} value={value === undefined ? "" : String(value)} onChange={(event) => { const raw = event.currentTarget.value; set(raw === "" ? undefined : raw === "true"); }}>
      <option value="">Default</option><option value="true">On</option><option value="false">Off</option></select>;
    else if (typeof kind !== "string") body = <select {...attrs} value={typeof value === "string" ? value : field.saved.state === "invalid" && !editor.expanded[id] ? "invalid" : ""} onChange={(event) => set(event.currentTarget.value || undefined)}>
      {field.saved.state === "invalid" && <option value="invalid" disabled>Invalid — choose a replacement</option>}<option value="">{id === "tools.computerUse.backend" ? "Off" : "Default"}</option>
      {kind.map((item) => <option key={item} value={item}>{choices[item] ?? item}</option>)}</select>;
    else if (["tools", "servers", "hosts", "folders"].includes(kind)) body = <Tokens value={strings(value)} noun={kind === "tools" ? "tool" : kind === "servers" ? "server" : kind === "hosts" ? "host" : "folder"}
      options={kind === "tools" ? snapshot.knownTools : kind === "servers" ? snapshot.mcpServers.filter((server) => id === "tools.mcpRequestContextServers" ? server.transport === "stdio" : server.transport !== "remote").map(({ name }) => name) : undefined}
      disabled={disabled} describe={unavailable && helpId} set={set} />;
    else body = <input {...attrs} disabled={disabled || (id === "tools.computerUse.command" && backend !== "cua-driver")}
      type={kind === "integer" || kind === "duration" ? "number" : "text"} min={0} step={1} maxLength={512} placeholder={id === "tools.computerUse.command" ? "cua-driver" : "Default"}
      value={typeof value === "number" || typeof value === "string" ? value : ""} onChange={(event) => set(event.currentTarget.value === "" ? undefined : event.currentTarget.type === "number" ? event.currentTarget.valueAsNumber : event.currentTarget.value)} />;
    if (id === "sandbox.network.allowlist" && network !== "allowlist" && !protectedOff && value === undefined) return null;
    return <div className="cap-v2-cell" id={controlId} key={id} data-dirty={editor.expanded[id] !== undefined || undefined}>
      <label htmlFor={attrs.id}>{expandedLabels[id]}</label><div>{body}{note && <p className="settings-row-note">{note}</p>}{reason}</div>
      {unavailable ? <small className="settings-chip">Unavailable</small> : editor.expanded[id] ? <button type="button" className="cap-revert" disabled={locked} onClick={() => editor.changeExpanded(id)}>Revert</button> : null}</div>;
  };
  return <div className="cap-v2" key={`${snapshot.revision}:${capability}`}>
    {capability === "sandbox" && snapshot.sandbox && <SandboxSummary value={snapshot.sandbox} />}
    {capability === "subagents" ? <>{fields.filter(({ id }) => ["subagents.enabled", "subagents.definitions", "subagents.models"].includes(id)).map(render)}
      {resolved("subagents.enabled") !== true && <button className="settings-button cap-drawn" type="button" disabled={locked || editor.count > 0 || !editor.groups.some((group) => group.group === "tools")} onClick={() => void editor.reviewChanges("subagents-enable")}>Review Enable</button>}
      <details className="cap-v2-advanced"><summary>Limits · 6 settings</summary>{fields.filter(({ id }) => !["subagents.enabled", "subagents.definitions", "subagents.models"].includes(id) && !id.includes(".inline.")).map(render)}</details>
      <details className="cap-v2-advanced"><summary>Inline helpers · 2 settings</summary>{fields.filter(({ id }) => id.includes(".inline.")).map(render)}</details></>
      : fields.filter(({ id }) => id !== "sandbox.fallback").map(render)}
    {capability === "sandbox" && <details className="cap-v2-advanced"><summary>Advanced · 1 setting</summary>{fields.filter(({ id }) => id === "sandbox.fallback").map(render)}</details>}
    {capability === "tool-policy" && <div className="cap-v2-cell"><strong>Can call</strong><p><strong>{snapshot.callableTools.length} tools</strong> · {snapshot.callableTools.join(", ") || "None"}. {snapshot.toolEvidence === "last-turn" ? "Observed on the last tool-enabled turn." : "Built-in policy before a tool loadout was observed. External tools aren’t probed."}</p></div>}
    {capability === "mcp" && snapshot.mcpServers.length > 0 && <p className="settings-row-note">Loaded server names: {snapshot.mcpServers.map(({ name, transport }) => `${name} (${transport})`).join(", ")}.</p>}
  </div>;
}

const headings = { execution: "Execution and access", protection: "Protection and network", audience: "Who receives data", model: "Model use and cost" } as const;
export function SettingsEffects({ effects, undo = false, basic }: { readonly effects: readonly SettingsV2Effect[]; readonly undo?: boolean;
  readonly basic?: Partial<Record<keyof typeof headings, readonly ReactNode[]>> }) {
  const count = effects.length + Object.values(basic ?? {}).reduce((sum, items) => sum + items.length, 0);
  if (!count) return null;
  return <section className="cap-effects"><header><h3>{undo ? "What undoing allows" : "What these changes allow"}</h3><span>{count} {count === 1 ? "thing" : "things"} to check</span></header>
    {(Object.keys(headings) as (keyof typeof headings)[]).map((heading) => {
      const rows = effects.filter(({ code }) => SETTINGS_V2_EFFECTS[code][0] === heading);
      if (rows.length === 0 && !basic?.[heading]?.length) return null;
      return <div className="cap-effect-category" key={heading}><h4>{headings[heading]}</h4><ul>{rows.map(({ code, count }) => {
        const capability = SETTINGS_V2_EFFECTS[code][1];
        return <li key={code}><strong>{SETTINGS_V2_EFFECT_TEXT[code]}</strong>{count === undefined ? "" : ` (${count} folders)`} <small>{capability === "settings" ? "Config file" : expandedTitles[capability]}</small></li>;
      })}{basic?.[heading]?.map((row, i) => <li key={i}>{row}</li>)}</ul></div>;
    })}</section>;
}
export const expandedIssueText: Record<SettingsV2Issue["code"], string> = {
  "invalid-value": "Check the value or choose a supported one.", "unknown-row": "The saved list changed. Refresh and review again.",
  inapplicable: "This setting isn’t applicable with the other settings in this draft.", "unsafe-path": "A path is missing or unsafe. Check it in the agent folder.",
  "collection-too-large": "At most 32 entries per list and 64 edits per review are supported.", "prompt-too-large": "An inline prompt exceeds 8 KiB.",
  "request-too-large": "These edits exceed 64 KiB. Review fewer changes together.", "response-too-large": "The review exceeds 128 KiB. Review fewer changes together.",
  "candidate-invalid": "The composed settings did not pass validation. Check the draft or run mono-agent validate in the agent folder.",
  "undo-unavailable": "The exact backup could not be verified.", "plugin-declarations-changed": "Plugin declarations changed. Restore this file in the owner terminal.",
  "model-unavailable": "Choose a model available to the running agent.", "needs-agent-tools": "Allow the required Agent tools without changing deny rules.",
  "mcp-unavailable": "Choose servers present in the selected MCP file with a supported transport.",
};
export function ExpandedValues({ field, value }: { readonly field: SettingsV2Field; readonly value: SettingsV2Value }) {
  if (value.state !== "value") return <>{value.state === "unset" ? "Default" : value.state === "oversized" ? `${value.count} retained entries` : "Not representable"}</>;
  if (settingsV2Rows(SETTINGS_V2_FIELDS[field][2])) return <ol>{collection(value).map((row) => <li key={row.handle}>
    <strong>{String(row.cells.name ?? row.cells.alias ?? row.cells.model ?? "Row")}</strong>
    {Object.entries(row.cells).filter(([key]) => !["name", "alias"].includes(key)).map(([key, cell]) => <small key={key}> · {key === "prompt" && typeof cell === "object" && "digest" in cell
      ? `Inline prompt: ${cell.bytes} bytes · ${cell.digest}` : `${rowLabels[key] ?? key}: ${Array.isArray(cell) ? cell.join(", ") : String(cell)}`}</small>)}</li>)}</ol>;
  const raw = scalar(value);
  return <>{Array.isArray(raw) ? <code>{raw.length ? raw.join(", ") : "[empty]"}</code> : typeof raw === "boolean" ? raw ? "On" : "Off" : choices[String(raw)] ?? String(raw)}</>;
}

export function ExpandedDiff({ change }: { readonly change: SettingsV2Change }) {
  const kind = SETTINGS_V2_FIELDS[change.field][2];
  if (!settingsV2Rows(kind) || change.before.state === "oversized" || change.after.state === "oversized") return <div className="cap-diff-line">
    <span className="cap-before"><ExpandedValues field={change.field} value={change.before} /></span><span aria-hidden="true">→</span>
    <strong><ExpandedValues field={change.field} value={change.after} /></strong></div>;
  const old = collection(change.before), next = collection(change.after);
  const label = (row: SettingsV2Row) => String(row.cells.name ?? row.cells.alias ?? row.cells.model ?? "Row");
  const matches = (a: SettingsV2Row, b: SettingsV2Row) => a.handle === b.handle || label(a) === label(b);
  const orderChanged = kind.ordered && old.length === next.length && old.every((row) => next.some((item) => matches(row, item)))
    && old.some((row, i) => !matches(row, next[i]!));
  const slug = (row: SettingsV2Row): SettingsV2Value => ({ state: "value", value: [row] });
  return <div className="cap-row-diff">
    {old.filter((row) => !next.some((item) => matches(row, item))).map((row) => <div key={row.handle}><s>{label(row)}</s> · Removed</div>)}
    {next.flatMap((row) => {
      const previous = old.find((item) => matches(row, item));
      if (!previous) return [<div key={row.handle}><strong>{label(row)}</strong> · Added <ExpandedValues field={change.field} value={slug(row)} /></div>];
      if (JSON.stringify(previous.cells) === JSON.stringify(row.cells)) return [];
      return [<div className="cap-diff-line" key={row.handle}><span className="cap-before"><ExpandedValues field={change.field} value={slug(previous)} /></span><span aria-hidden="true">→</span><strong><ExpandedValues field={change.field} value={slug(row)} /></strong></div>];
    })}
    {orderChanged && <div><small>Before: {old.map(label).join(" → ")}</small><br /><strong>After: {next.map(label).join(" → ")}</strong></div>}
    {next.length === 0 && old.length === 0 && <span>{change.after.state === "unset" ? "Reset to default" : "Empty list"}</span>}
  </div>;
}

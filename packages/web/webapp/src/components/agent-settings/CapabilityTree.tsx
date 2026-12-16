import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "../Icon";
import { capabilityGroups, stateLabel, type CapabilityField, type CapabilityLink, type CapabilityNode, type CapabilityState } from "./capability-tree-model";
import type { AgentSummary, WebCapabilitySetupSnapshot } from "../../types";
import "./capability-tree.css";

export type CapabilityExpansion = { readonly [id: string]: boolean | undefined };
type CapabilityFragment = { readonly id: string; readonly sourceId: string; readonly revealed?: true };

/** Bind on entry at the Settings owner, before the capability report is ready. */
export function useCapabilityFragment(active: boolean, sourceId: string | undefined) {
  const [fragment, setFragment] = useState<CapabilityFragment>();
  useLayoutEffect(() => {
    const bind = () => {
      const id = window.location.hash.slice(1);
      setFragment(current => {
        if (current?.id === id) return current;
        return active && sourceId && id.startsWith("capability-") ? { id, sourceId } : undefined;
      });
    };
    bind();
    window.addEventListener("hashchange", bind);
    return () => window.removeEventListener("hashchange", bind);
  }, [active, sourceId]);
  return {
    fragment: fragment && fragment.sourceId === sourceId && !fragment.revealed ? fragment : undefined,
    onReveal: (request: CapabilityFragment) => setFragment(current => current === request ? { ...current, revealed: true } : current),
  };
}

export type CapabilityAnchor = ReturnType<typeof useCapabilityFragment>;
const emptyExpansion: CapabilityExpansion = {};
const links: Record<CapabilityLink, string> = {
  providers: "Providers", "new-conversations": "New conversations", console: "Console", "browser-data": "This browser", automations: "Automations", subagents: "Open Subagents",
};

function Chevron() { return <Icon name="chevron" size={12} className="cap-tree-chevron" />; }

export function Terminal({ file }: { readonly file?: string | undefined }) {
  return <span className="cap-terminal"><Icon name="terminal" size={12} />Terminal{file && ` · ${file}`}</span>;
}

function State({ state }: { readonly state: CapabilityState }) {
  return <span className={`cap-tree-state is-${state}`}>
    {(state === "active" || state === "attention" || state === "pending") && <i aria-hidden="true" />}
    {stateLabel[state]}
  </span>;
}

function Disclosure({ id, className, summary, children, open, onOpen }: {
  readonly id: string; readonly className: string; readonly summary: ReactNode; readonly children: ReactNode;
  readonly open: boolean; readonly onOpen: (id: string, open: boolean) => void;
}) {
  return <details className={className} id={id} open={open} onToggle={(event) => {
    // Native toggles also fire when React sets `open`. Record user choices only,
    // not defaults or an event from a nested disclosure.
    if (event.target === event.currentTarget && open !== event.currentTarget.open) onOpen(id, event.currentTarget.open);
  }}>
    <summary><Chevron />{summary}</summary>
    {children}
  </details>;
}

function jsonExample(steps: readonly string[]) {
  return steps.find(step => {
    if (!step.trimStart().startsWith("{")) return false;
    try { JSON.parse(step); return true; } catch { return false; }
  });
}

function ManualSetup({ node, open, onOpen }: { readonly node: CapabilityNode; readonly open: boolean; readonly onOpen: (id: string, open: boolean) => void }) {
  const card = node.card;
  const [variant, setVariant] = useState(card?.selectedVariant ?? card?.variants?.[0]?.id);
  const choice = card?.variants?.find(item => item.id === variant) ?? card;
  // The composite tools recipe mixes three owners. Use the specific manual
  // guide for each row rather than presenting a combined policy as a value.
  const example = choice && card?.id !== "tools" ? jsonExample(choice.steps) : undefined;
  if (!node.guide) return null;
  const [guide, href] = node.guide;
  return <Disclosure id={`capability-${node.id}-manual`} className="cap-manual" summary="Manual setup" open={open} onOpen={onOpen}>
    {!!card?.variants?.length && <label className="capability-choice">Inspect memory tier (read-only)
      <select className="settings-select" value={choice?.id} onChange={(event) => setVariant(event.target.value)}>
        {card.variants.map(item => <option key={item.id} value={item.id}>{item.title}{card.selectedVariant === item.id ? " · configured" : " · not selected"}</option>)}
      </select>
    </label>}
    {node.id === "tracing" ? <ol><li>Use <code>mono-agent runs</code> to inspect local run evidence.</li></ol> : <ol>
      <li>In the agent folder, back up <code>mono-agent.config.json</code> and any files you intend to change.</li>
      <li>Follow the guide below. Preserve unrelated settings and access rules.{example && <> This example is not your current configuration; replace any placeholders before use.
        <pre aria-label="JSON configuration example"><code>{example}</code></pre></>}
      </li>
      <li>Run <code>mono-agent validate</code>, then restart the agent to load config changes.</li>
    </ol>}
    {choice && card?.id !== "tools" && <p className="settings-row-note">{choice.requirements.join(" ")}</p>}
    {node.checks && <p className="settings-row-note">Checks: {node.checks.map(check => `${check.id}: ${check.status}`).join(" · ")}</p>}
    {card?.variants && choice && <p className="settings-row-note">{choice.usage}</p>}
    <p className="settings-row-note">These settings are managed in the owner terminal. <a className="cap-guide-link" href={`https://docs.mono-agent.dev${href}`}>{guide}</a></p>
  </Disclosure>;
}

function Field({ field, control }: { readonly field: CapabilityField; readonly control: ReactNode }) {
  if ((field.disposition === "setting" || field.disposition === "expanded") && control != null) return control;
  if (field.disposition === "action" || field.disposition === "credential") {
    // The existing controls own their labels, preview/status and form lifecycle.
    // Run now and pause names its row, so "Active" never reads as the jobs' state.
    if (control != null && field.value === "cron-controls") return <div className="cap-field" data-slot={field.id}>
      <div className="cap-field-key">{field.label}</div><div className="cap-field-value">{control}</div></div>;
    return control == null ? null : <div className="cap-field cap-field-control" data-slot={field.id}>{control}</div>;
  }
  return <div className="cap-field" data-slot={field.id}>
    <div className="cap-field-key">{field.label}</div>
    <div className="cap-field-value">
      {field.disposition === "terminal" ? <Terminal file={field.value} /> : field.value !== undefined ? <>
        <span className="settings-fact-value">{field.disposition === "read-only" && field.modelRef === field.value ? <code>{field.value}</code> : field.value}</span>
        {field.disposition === "read-only" && field.modelRef && field.modelRef !== field.value && <code>{field.modelRef}</code>}
        {field.disposition === "read-only" && field.provenance && <span className="settings-row-note">{field.provenance}</span>}
      </> : <span className="settings-row-note">Not reported</span>}
    </div>
  </div>;
}

export function CapabilityTree({ agent, groups, expansion = emptyExpansion, onOpen, control, link, preflight, anchor }: {
  readonly agent: AgentSummary; readonly groups: ReturnType<typeof capabilityGroups>; readonly expansion?: CapabilityExpansion | undefined;
  readonly onOpen: (id: string, open: boolean) => void; readonly control: (node: CapabilityNode, field: CapabilityField) => ReactNode;
  readonly link?: ((leaf: CapabilityLink, label: string) => ReactNode) | undefined; readonly preflight: WebCapabilitySetupSnapshot["hostPreflight"]; readonly anchor?: CapabilityAnchor | undefined;
}) {
  const treeRef = useRef<HTMLDivElement>(null);
  const fragment = anchor?.fragment;
  const setOpen = useRef(onOpen); setOpen.current = onOpen;
  const onReveal = useRef(anchor?.onReveal); onReveal.current = anchor?.onReveal;
  const fragmentTarget = useRef<{ row: HTMLDetailsElement; request: CapabilityFragment } | null>(null);
  useEffect(() => {
    fragmentTarget.current = null;
    if (!fragment || fragment.sourceId !== agent.sourceId) return;
    // Do not turn the fragment into an arbitrary selector.
    const row = Array.from(treeRef.current?.querySelectorAll<HTMLDetailsElement>(".cap-node") ?? []).find(item => item.id === fragment.id);
    const group = row?.closest<HTMLDetailsElement>(".cap-group");
    if (!row || !group) return;
    fragmentTarget.current = { row, request: fragment };
    setOpen.current(group.id, true);
    setOpen.current(row.id, true);
  }, [agent.sourceId, fragment]);
  useEffect(() => {
    const target = fragmentTarget.current;
    if (!target?.row.open || !target.row.closest<HTMLDetailsElement>(".cap-group")?.open) return;
    fragmentTarget.current = null;
    target.row.querySelector("summary")?.focus();
    onReveal.current?.(target.request);
  }, [expansion, fragment]);

  // Keep headings available to assistive navigation without embedding them
  // inside the native disclosure button or duplicating the visual title.
  return <div className="cap-tree" ref={treeRef}>
    {groups.map(group => {
      const id = `capability-group-${group.id}`;
      const attention = group.nodes.filter(node => node.state === "attention").length;
      const pending = group.nodes.some(node => node.state === "pending" || node.pending);
      const issues = group.nodes.reduce((count, node) => count + (node.rollup?.endsWith("to fix") ? Number.parseInt(node.rollup, 10) : 0), 0);
      const unsaved = group.nodes.reduce((count, node) => count + (node.rollup?.endsWith("unsaved") ? Number.parseInt(node.rollup, 10) : 0), 0);
      const rollup = issues ? `${issues} to fix` : unsaved ? `${unsaved} unsaved` : attention > 0 ? `${attention} needs attention` : pending ? stateLabel.pending : null;
      return <Fragment key={id}>
        <h2 className="sr-only">{group.label}</h2>
        <Disclosure id={id} className="cap-group" open={expansion[id] ?? (group.id === "identity-models" || rollup !== null)} onOpen={onOpen} summary={<>
          <span className="cap-group-title">{group.label}</span><span className="cap-count">{group.nodes.length}</span>
          {rollup && <span className="cap-rollup settings-nav-badge is-warning">{rollup}</span>}
        </>}>
          <div className="cap-nodes">
            {group.nodes.map(node => {
              const id = `capability-${node.id}`;
              const open = expansion[id] ?? false;
              const next = node.next && <span className="settings-row-note cap-next"><strong>Next:</strong> {node.next}</span>;
              return <Fragment key={id}>
                <h3 className="sr-only">{node.label}</h3>
                <Disclosure id={id} className="cap-node" open={open} onOpen={onOpen} summary={<>
                  <span className="cap-node-copy"><span className="cap-node-title">{node.label}{node.rollup && <span className={`settings-chip ${node.rollup.endsWith("to fix") ? "is-danger" : "is-warning"}`}>{node.rollup}</span>}</span>
                    {!open && (node.state === "attention" || node.state === "unavailable") && next ? next : <span className="settings-row-note" title={node.purpose}>{node.purpose}</span>}
                  </span>
                  {node.pending ? <State state="pending" /> : <State state={node.state} />}
                </>}>
                  <div className="cap-body">
                    {next}
                    {node.fields.map(field => <Field key={field.id} field={field} control={control(node, field)} />)}
                    {node.disclosure && <Disclosure id={`capability-${node.disclosure.id}`} className="cap-manual cap-editor-more"
                      summary={<>{node.disclosure.title} <small>{node.disclosure.fields.length} settings</small>{node.disclosure.rollup && <span className="settings-chip is-warning">{node.disclosure.rollup}</span>}</>}
                      open={expansion[`capability-${node.disclosure.id}`] ?? node.disclosure.rollup !== undefined} onOpen={onOpen}>
                      {node.disclosure.fields.map(field => <Field key={field.id} field={field} control={control(node, field)} />)}
                    </Disclosure>}
                    {node.links && <div className="cap-links">{node.linksNote && <p className="settings-row-note">{node.linksNote}</p>}{node.links.map(leaf => <span key={leaf}>{link?.(leaf, links[leaf]) ?? links[leaf]}</span>)}</div>}
                    {node.guide && <ManualSetup key={agent.generation ?? "unknown"} node={node} open={expansion[`${id}-manual`] ?? false} onOpen={onOpen} />}
                  </div>
                </Disclosure>
              </Fragment>;
            })}
            {group.id === "host-storage" && preflight && <Disclosure id="capability-host-preflight" className="cap-preflight" summary="Host preflight (optional)" open={expansion["capability-host-preflight"] ?? false} onOpen={onOpen}>
              <ul>{preflight.checks.map(check => <li key={check.id}>{check.id}: {check.status}</li>)}</ul>
            </Disclosure>}
          </div>
        </Disclosure>
      </Fragment>;
    })}
  </div>;
}

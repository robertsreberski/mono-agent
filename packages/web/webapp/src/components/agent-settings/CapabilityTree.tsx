import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon } from "../Icon";
import { capabilityGroups, stateLabel, type CapabilityField, type CapabilityLink, type CapabilityNode, type CapabilityState } from "./capability-tree-model";
import type { AgentSummary, WebCapabilitySetupSnapshot } from "../../types";
import "./capability-tree.css";

export type CapabilityExpansion = { readonly [id: string]: boolean | undefined };
const emptyExpansion: CapabilityExpansion = {};
const links: Record<CapabilityLink, string> = {
  providers: "Providers", "new-conversations": "New conversations", console: "Console", "browser-data": "This browser", automations: "Automations",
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
      <select value={choice?.id} onChange={(event) => setVariant(event.target.value)}>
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
  if (field.disposition === "action" || field.disposition === "credential") {
    // The existing controls own their labels, preview/status and form lifecycle.
    return control == null ? null : <div className="cap-field cap-field-control" data-slot={field.id}>{control}</div>;
  }
  return <div className="cap-field" data-slot={field.id}>
    <div className="cap-field-key">{field.label}</div>
    <div className="cap-field-value">
      {field.disposition === "terminal" ? <Terminal file={field.value} /> : field.value !== undefined ? <>
        <span className="settings-fact-value">{field.modelRef === field.value ? <code>{field.value}</code> : field.value}</span>
        {field.modelRef && field.modelRef !== field.value && <code>{field.modelRef}</code>}
        {field.provenance && <span className="settings-row-note">{field.provenance}</span>}
      </> : <span className="settings-row-note">Not reported</span>}
    </div>
  </div>;
}

export function CapabilityTree({ agent, groups, expansion = emptyExpansion, onOpen, control, link, preflight, revealedFragment }: {
  readonly agent: AgentSummary; readonly groups: ReturnType<typeof capabilityGroups>; readonly expansion?: CapabilityExpansion | undefined;
  readonly onOpen: (id: string, open: boolean) => void; readonly control: (node: CapabilityNode, field: CapabilityField) => ReactNode;
  readonly link?: ((leaf: CapabilityLink, label: string) => ReactNode) | undefined; readonly preflight: WebCapabilitySetupSnapshot["hostPreflight"]; readonly revealedFragment: RefObject<string | null>;
}) {
  const treeRef = useRef<HTMLDivElement>(null);
  const fragmentTarget = useRef<HTMLDetailsElement | null>(null);
  const setOpen = useRef(onOpen); setOpen.current = onOpen;
  // A fragment on the existing Capabilities handoff opens its ancestors after
  // the report arrives. Never parse an arbitrary selector or change the source.
  useEffect(() => {
    const reveal = () => {
      fragmentTarget.current = null;
      const target = window.location.hash.slice(1);
      if (target === revealedFragment.current) return;
      revealedFragment.current = null;
      const row = Array.from(treeRef.current?.querySelectorAll<HTMLDetailsElement>(".cap-node") ?? []).find(item => item.id === target);
      const group = row?.closest<HTMLDetailsElement>(".cap-group");
      if (!row || !group) return;
      revealedFragment.current = target;
      fragmentTarget.current = row;
      setOpen.current(group.id, true);
      setOpen.current(row.id, true);
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [agent.sourceId, revealedFragment]);
  useEffect(() => {
    const row = fragmentTarget.current;
    if (!row?.open || !row.closest<HTMLDetailsElement>(".cap-group")?.open) return;
    fragmentTarget.current = null;
    row.querySelector("summary")?.focus();
  }, [expansion]);

  return <div className="cap-tree" ref={treeRef}>
    {groups.map(group => {
      const id = `capability-group-${group.id}`;
      const attention = group.nodes.filter(node => node.state === "attention").length;
      const pending = group.nodes.some(node => node.state === "pending");
      const rollup = attention > 0 ? `${attention} needs attention` : pending ? stateLabel.pending : null;
      return <Disclosure key={id} id={id} className="cap-group" open={expansion[id] ?? (group.id === "identity-models" || rollup !== null)} onOpen={onOpen} summary={<>
        <h2>{group.label}</h2><span className="cap-count">{group.nodes.length}</span>
        {rollup && <span className="cap-rollup settings-nav-badge is-warning">{rollup}</span>}
      </>}>
        <div className="cap-nodes">
          {group.nodes.map(node => {
            const id = `capability-${node.id}`;
            const open = expansion[id] ?? false;
            const next = node.next && <p className="settings-row-note cap-next"><strong>Next:</strong> {node.next}</p>;
            return <Disclosure key={id} id={id} className="cap-node" open={open} onOpen={onOpen} summary={<>
              <div className="cap-node-copy"><h3>{node.label}</h3>
                {!open && node.state === "attention" && next ? next : <p className="settings-row-note" title={node.purpose}>{node.purpose}</p>}
              </div>
              <State state={node.state} />
            </>}>
              <div className="cap-body">
                {next}
                {node.fields.map(field => <Field key={field.id} field={field} control={control(node, field)} />)}
                {node.links && <div className="cap-links">{node.links.map(leaf => <span key={leaf}>{link?.(leaf, links[leaf]) ?? links[leaf]}</span>)}</div>}
                {node.guide && <ManualSetup key={agent.generation ?? "unknown"} node={node} open={expansion[`${id}-manual`] ?? false} onOpen={onOpen} />}
              </div>
            </Disclosure>;
          })}
          {group.id === "host-storage" && preflight && <details className="cap-preflight">
            <summary>Host preflight (optional)</summary>
            <ul>{preflight.checks.map(check => <li key={check.id}>{check.id}: {check.status}</li>)}</ul>
          </details>}
        </div>
      </Disclosure>;
    })}
  </div>;
}

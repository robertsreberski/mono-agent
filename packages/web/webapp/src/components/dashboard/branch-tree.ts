import { useEffect, useMemo, useState } from "react";
import { groupBranches } from "../../branches";
import type { ThreadSummary } from "../../types";

const EXPANDED = "mono-agent.web.expanded-branches";
function remembered(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(EXPANDED) ?? "[]");
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === "string"));
  } catch { /* Disclosures still work when storage is disabled. */ }
  return new Set();
}

export interface Disclosure {
  readonly rows: readonly ThreadSummary[];
  readonly expanded: boolean;
  readonly unread: boolean;
  readonly toggle: () => void;
}

export function useBranchTree(rows: readonly ThreadSummary[], selectedId: string | null, unread: ReadonlySet<string>) {
  const active = useMemo(() => rows.filter(row => !row.archivedAt), [rows]);
  const groups = useMemo(() => groupBranches(active), [active]);
  const ids = useMemo(() => new Set(active.map(row => row.id)), [active]);
  const selected = rows.find(row => row.id === selectedId);
  const parent = selected?.parentThreadId ?? (selected && groups.has(selected.id) ? selected.id : undefined);
  const [expanded, setExpanded] = useState(remembered);
  useEffect(() => {
    if (parent) setExpanded(current => current.has(parent) ? current : new Set([...current, parent]));
  }, [parent, selectedId]);
  useEffect(() => {
    try { localStorage.setItem(EXPANDED, JSON.stringify([...expanded].slice(-256))); } catch { /* Memory only. */ }
  }, [expanded]);
  const nested = (row: ThreadSummary) => !row.archivedAt && !!row.parentThreadId && ids.has(row.parentThreadId);
  return {
    nested,
    hidden: (row: ThreadSummary) => !!row.parentThreadId && nested(row) && !expanded.has(row.parentThreadId),
    disclosure: (id: string): Disclosure | undefined => {
      const children = groups.get(id);
      if (!children) return;
      return {
        rows: children,
        expanded: expanded.has(id),
        unread: children.some(child => unread.has(child.id)),
        toggle: () => setExpanded(current => {
          const next = new Set(current);
          if (!next.delete(id)) next.add(id);
          return next;
        }),
      };
    },
  };
}

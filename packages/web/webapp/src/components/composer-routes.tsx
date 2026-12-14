import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CommandActions, CommandContext } from "../composer-commands";
import type { StoredRunPreference, useConsoleStore } from "../console-store";
import type { useRunControls } from "./run-controls";

interface RouteChange {
  readonly scope: string;
  readonly revision: number;
  readonly previous: Partial<StoredRunPreference>;
  readonly effectiveModel: string;
  readonly label: string;
}

export function canUndoRoute(ctx: CommandContext, prior: RouteChange, revision: number) {
  if (ctx.scope !== prior.scope || ctx.running || ctx.compacting || !ctx.settled || prior.revision !== revision) return false;
  const previous = prior.previous;
  const model = ctx.models.find(row => row.id === (previous.model || prior.effectiveModel))
    ?? (!previous.model ? ctx.models.find(row => row.id === "") : undefined);
  return !!model && !model.unavailableReason
    && (!previous.effort || model.efforts.some(item => item.id === previous.effort))
    && (previous.context1M == null || !!model.supportsContext1M);
}

export function useComposerRoutes(store: ReturnType<typeof useConsoleStore>, context: CommandContext, run?: ReturnType<typeof useRunControls>) {
  const [last, setLast] = useState<RouteChange>();
  const [invalidated, invalidate] = useState<number>();
  const applied = useRef<{ revision: number; override: Partial<StoredRunPreference> } | undefined>(undefined);
  const current = last && context.scope === last.scope && !context.running && context.settled
    && last.revision === store.runOverrideRevision;
  const available = current && invalidated !== last.revision && canUndoRoute(context, last, store.runOverrideRevision);
  useLayoutEffect(() => {
    // An update from another tab can replace the optimistic route without
    // going through this tab's setters. Never undo someone else's change.
    if (current) {
      const previous = applied.current;
      const override = store.runOverride;
      if (previous?.revision !== last.revision) applied.current = { revision: last.revision, override };
      else if (override.model !== previous.override.model || override.effort !== previous.override.effort
        || override.context1M !== previous.override.context1M) setLast(undefined);
    }
    // A temporarily incompatible catalog must not resurrect stale Undo later.
    if (current && !available) invalidate(last.revision);
  }, [current, available, last, store.runOverride]);
  useEffect(() => {
    if (!last) return;
    if (!current) { setLast(undefined); return; }
    const timer = window.setTimeout(() => setLast(undefined), 8_000);
    return () => window.clearTimeout(timer);
  }, [last, current]);

  const route: CommandActions["route"] = (id, arg) => {
    if (!run) return;
    const prefix = { model: "Model", effort: "Effort", window: "Context window", reset: "Run overrides reset" }[id];
    const label = arg ? `${prefix}: ${arg.label}${arg.reset ? ` · ${arg.reset}` : ""}` : prefix;
    // These are optimistic selections, not a claim that a PATCH has landed.
    // Any other toolbar write or failed request advances the store revision.
    setLast({ scope: context.scope, revision: store.runOverrideRevision + 1, previous: store.runOverride,
      effectiveModel: run.effectiveModel, label });
    if (id === "reset") run.resetRunOverride();
    else if (arg && id === "model") run.setModel(arg.value);
    else if (arg && id === "effort") run.setEffort(arg.value);
    else if (arg && id === "window") run.setContext1M(arg.value === "1M");
  };
  return { route, clear: () => setLast(undefined), feedback: current && last && (
    <div className="composer-route-feedback">
      <span role="status" aria-live="polite">{last.label}</span>
      {available && <button type="button" onClick={() => {
        if (canUndoRoute(context, last, store.runOverrideRevision)) store.restoreRunOverride(last.previous);
        setLast(undefined);
      }}>Undo</button>}
    </div>
  ) };
}

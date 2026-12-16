import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { findComposerInput } from "../composer-input";
import type { CommandActions, CommandContext } from "../composer-commands";
import type { StoredRunPreference, useConsoleStore } from "../console-store";
import type { useRunControls } from "./run-controls";

const undoDuration = 8_000;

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
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || (available && focused);
  const remaining = useRef(undoDuration);
  useEffect(() => {
    remaining.current = undoDuration;
    if (!last) { setHovered(false); setFocused(false); }
  }, [last]);
  useEffect(() => {
    if (!last) return;
    if (!current) { setLast(undefined); return; }
    if (paused) return;
    const started = performance.now();
    const timer = window.setTimeout(() => setLast(undefined), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= performance.now() - started;
    };
  }, [last, current, paused]);

  const route: CommandActions["route"] = (id, arg) => {
    if (!run) return;
    const prefix = { model: "Model", effort: "Effort", window: "Context window", reset: "Reset to agent default", preset: "Starred" }[id];
    const reset = arg?.reset ? ` · ${arg.reset.replace(/^Resets /u, "")} reset` : "";
    const label = arg ? `${prefix}: ${arg.label}${arg.preset ? ` · ${arg.detail.replace(/^Starred · /u, "")}` : ""}${reset}` : prefix;
    // These are optimistic selections, not a claim that a PATCH has landed.
    // Any other toolbar write or failed request advances the store revision.
    const change = { scope: context.scope, revision: store.runOverrideRevision + 1, previous: store.runOverride,
      effectiveModel: run.effectiveModel, label };
    if (id === "preset") {
      // The guards `/model` shows, enforced here too: the picker reaches this
      // path directly. One change for all three fields. A refused or
      // already-current star changes nothing, so it records no feedback that
      // a later, unrelated write could otherwise adopt as its own Undo.
      if (!arg || context.running || context.compacting || !context.settled) return false;
      if (!run.presets?.apply(arg.value)) return false;
      setLast(change);
      return true;
    }
    setLast(change);
    if (id === "reset") run.resetRunOverride();
    else if (arg && id === "model") run.setModel(arg.value);
    else if (arg && id === "effort") run.setEffort(arg.value);
    else if (arg && id === "window") run.setContext1M(arg.value === "1M");
  };
  return { route, clear: () => setLast(undefined), feedback: (
    <div className={current ? "composer-route-feedback" : "sr-only"}
      onPointerEnter={event => { if (event.pointerType !== "touch") setHovered(true); }}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      <span role="status" aria-live="polite">{current && last.label}</span>
      {available && last && <button type="button" onClick={event => {
        const input = findComposerInput(event.currentTarget.form);
        if (canUndoRoute(context, last, store.runOverrideRevision)) store.restoreRunOverride(last.previous);
        setLast(undefined);
        input?.focus({ preventScroll: true });
      }}>Undo</button>}
    </div>
  ) };
}

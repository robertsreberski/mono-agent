import { Popover } from "@base-ui/react/popover";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Command } from "cmdk";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "../Icon";
import type { AgentProvider } from "../../types";
import {
  effortName,
  groupSelectorModels,
  selectorProvides,
  type ModelSelectorOption,
} from "../model-catalog";
import { runPresetMatches, type RunPresetRow } from "../run-presets";
import type { RunPreset } from "../../types";

export type { ModelSelectorEffortOption, ModelSelectorOption } from "../model-catalog";

/** Starred presets for a conversation picker; never offered in `editor` mode. */
export type ModelSelectorPresets = {
  readonly rows: readonly RunPresetRow[];
  /**
   * The current settings are already a star. The header then offers no
   * action: that star's own row (marked current) has the Remove button.
   */
  readonly starred: boolean;
  /** Why Star current is unavailable (shown, never silent). */
  readonly starBlocked?: string;
  /** Why no star can be applied right now; every Apply is disabled with it. */
  readonly applyBlocked?: string;
  readonly onStarCurrent: () => Promise<void>;
  readonly onRemove: (preset: RunPreset) => Promise<void>;
  /** Applies a valid row. True closes the picker; false keeps it open. */
  readonly onApply: (row: RunPresetRow) => boolean;
};

const failure = (error: unknown) => error instanceof Error && error.message.trim() ? error.message : "Couldn't update stars. Try again.";

export type ProviderCatalogStatus = "loading" | "loaded" | "error";

export type ModelSelectorProps = {
  readonly models: readonly ModelSelectorOption[];
  readonly value: string;
  readonly effort: string;
  readonly context1M?: boolean | null;
  readonly onContext1MChange?: (enabled: boolean) => void;
  readonly onValueChange: (value: string) => void;
  readonly onEffortChange: (effort: string) => void;
  readonly disabled?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly badge?: "custom" | "default";
  /** Keeps the composer trigger to the resolved model and effort labels. */
  readonly conciseValue?: boolean;
  readonly side?: "top" | "bottom";
  readonly align?: "start" | "center" | "end";
  /** Marks the row this agent starts new conversations on. */
  readonly agentDefaultId?: string;
  /** Offered only while a conversation override is in force. */
  readonly onReset?: () => void;
  /** Asks the caller to fetch a provider's catalog lazily (chips and open). */
  readonly onProviderRequest?: (provider: string) => void;
  /** Providers the agent advertises, so a declared-but-unfetched one still gets a chip. */
  readonly agentProviders?: readonly AgentProvider[];
  /** Fetch state per provider, used to tell "still loading" from "no match". */
  readonly providerStatus?: Readonly<Record<string, ProviderCatalogStatus>>;
  /** Explains the next-turn context rebuild for an existing conversation. */
  readonly showModelChangeHint?: boolean;
  /** The value is the conversation's next-turn run setting, so a 1M choice is repeated on the trigger. */
  readonly nextTurnFeedback?: boolean;
  /** Starred run presets, listed above the models in the same scroller. */
  readonly presets?: ModelSelectorPresets;
  /** Separate authored-value mode; conversation and composer defaults remain unchanged. */
  readonly editor?: {
    readonly label: string;
    readonly catalog: "current" | "stale" | "loading";
    readonly add?: boolean;
    readonly invalid?: boolean;
    readonly descriptionId?: string;
    readonly onContextChange?: (value: boolean | null) => void;
    /** The trigger's ID, so a visible label can name it. */
    readonly id?: string;
    /** What an unset value means, shown instead of "Select model". */
    readonly empty?: string;
    /**
     * Where the models come from, chosen inside the picker like provider
     * navigation (Settings model choices only). The caller swaps `models`.
     */
    readonly sources?: {
      readonly label: string;
      readonly value: string;
      readonly options: readonly { readonly id: string; readonly label: string; readonly disabledReason?: string }[];
      readonly onChange: (id: string) => void;
    };
    /** A subdued source marker shown in the trigger beside the value. */
    readonly marker?: ReactNode;
    /** Shown for the value when it isn't one of `models` (another source, or not listed yet). */
    readonly current?: ModelSelectorOption;
    /** Status and deliberate actions for this list, in place of the generic hints. */
    readonly status?: ReactNode;
    /** What an empty list says when nothing is searched. */
    readonly emptyList?: string;
    /** A typed value that isn't listed may be chosen as written. */
    readonly freeform?: { readonly accepts: (query: string) => boolean; readonly label: (query: string) => string; readonly onSelect: (query: string) => void };
    /** Close once a model is chosen. */
    readonly closeOnSelect?: boolean;
  };
};

/**
 * The automatic row is always reachable; empty means "let the agent pick".
 * Real rows key off their model id so filtering and grouping never invalidate
 * the value cmdk highlights.
 */
const commandValue = (model: ModelSelectorOption) =>
  model.id === "" ? "model::automatic" : `model:${model.id}`;

/** Overflow cues follow geometry, including resize and catalog changes. */
function useHorizontalOverflow() {
  const ref = useRef<HTMLDivElement>(null);
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    ref.current = node;
    setElement(node);
  }, []);
  useEffect(() => {
    if (!element) return;
    const update = () => {
      const remaining = element.scrollWidth - element.clientWidth - element.scrollLeft;
      element.dataset.overflowStart = String(element.scrollLeft > 1);
      element.dataset.overflowEnd = String(remaining > 1);
    };
    const wheel = (event: WheelEvent) => {
      // Leave native horizontal gestures alone, and never trap a wheel at an edge.
      if (event.deltaX !== 0 || event.deltaY === 0 || event.ctrlKey || event.shiftKey) return;
      const limit = element.scrollWidth - element.clientWidth;
      if (limit <= 1 || (event.deltaY < 0 ? element.scrollLeft <= 0 : element.scrollLeft >= limit - 1)) return;
      const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? element.clientWidth : 1;
      element.scrollLeft += event.deltaY * unit;
      event.preventDefault();
      update();
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    const mutation = new MutationObserver(() => {
      for (const child of element.children) observer.observe(child);
      update();
    });
    mutation.observe(element, { childList: true });
    element.addEventListener("scroll", update);
    element.addEventListener("wheel", wheel, { passive: false });
    update();
    return () => {
      observer.disconnect();
      mutation.disconnect();
      element.removeEventListener("scroll", update);
      element.removeEventListener("wheel", wheel);
    };
  }, [element]);
  return { ref, attach };
}

/**
 * Controlled model and reasoning-effort picker adapted from assistant-ui's
 * Base UI model-selector registry component. The data-slot names intentionally
 * follow the upstream registry so styling and future source comparisons remain
 * straightforward.
 *
 * Source: https://r.assistant-ui.com/base/model-selector.json
 */
export function ModelSelector({
  models,
  value,
  effort,
  onValueChange,
  onEffortChange,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
  badge,
  conciseValue = false,
  side = "bottom",
  align = "start",
  agentDefaultId,
  onReset,
  onProviderRequest,
  providerStatus,
  agentProviders,
  context1M,
  onContext1MChange,
  showModelChangeHint = false,
  nextTurnFeedback = false,
  presets: presetOptions,
  editor,
}: ModelSelectorProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchHeight, setSearchHeight] = useState(0);
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const presetHeadingId = useId();
  const presetReasonId = useId();
  /** The star action or preset in flight, and the last failure, in place. */
  const [presetBusy, setPresetBusy] = useState<string | null>(null);
  const [presetError, setPresetError] = useState<{ readonly id: string; readonly message: string } | null>(null);
  const presets = editor ? undefined : presetOptions;
  const { ref: effortRef, attach: attachEffort } = useHorizontalOverflow();
  const { attach: attachProviders } = useHorizontalOverflow();
  const keyboardOpenRef = useRef(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = useCallback(
    (nextOpen: boolean) => {
      if (controlledOpen === undefined) setInternalOpen(nextOpen);
      onOpenChange?.(nextOpen);
    },
    [controlledOpen, onOpenChange],
  );
  const selectedModel = useMemo<ModelSelectorOption | undefined>(() => {
    const exact = models.find((model) => model.id === value);
    if (exact) return exact;
    if (editor?.current !== undefined && editor.current.id === value) return editor.current;
    // A controlled nonblank value is still the truth even if a lazy catalog
    // row is briefly unavailable. Never mislabel it as the first/default row.
    if (value !== "") return { id: value, name: value, description: value, efforts: [] };
    return editor ? undefined : models[0];
  }, [editor, models, value]);
  const activeEffort = selectedModel?.efforts.find((option) => option.id === effort)
    // A persisted nonblank effort remains authoritative while exact model
    // metadata is unavailable. Show it in the trigger without adding it to the
    // selectable effort ladder below.
    ?? (effort !== "" ? { id: effort, name: effortName(effort) } : undefined);
  const hasEffort = (selectedModel?.efforts.length ?? 0) > 0;
  const hasContextChoice = editor
    ? editor.onContextChange !== undefined && (selectedModel?.supportsContext1M === true || context1M != null)
    : selectedModel?.supportsContext1M === true && onContext1MChange !== undefined;
  const contextEnabled = context1M ?? selectedModel?.context1M ?? false;
  // Run controls describe the NEXT turn, so the trigger repeats a 1M choice
  // compactly; it is a request for that turn, not a measured window.
  const showContextBadge = nextTurnFeedback && !editor && context1M === true && selectedModel?.supportsContext1M === true;
  const contextBadgeId = useId();
  const standardWindow = selectedModel?.standardContextWindow;
  const standardLabel = standardWindow !== undefined && Number.isFinite(standardWindow) && standardWindow > 0
    ? new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(standardWindow)
    : "Standard";
  const selectedCommandValue = selectedModel ? commandValue(selectedModel) : undefined;
  // The automatic row already explains inheritance; avoid a second default badge.
  const showAgentDefaultBadge = !models.some((model) => model.id === "");

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      return;
    }
    if (!open) {
      keyboardOpenRef.current = false;
      setPresetError(null);
      setQuery("");
      setSearchHeight(0);
      setActiveProvider(null);
      return;
    }
  }, [disabled, open, setOpen]);

  useEffect(() => {
    // Filtering should start at the first match, not the old catalog offset.
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [query, activeProvider]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      effortRef.current?.querySelector("[data-checked]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, activeEffort?.id, selectedModel?.id]);

  const closeSelector = () => {
    setOpen(false);
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  };

  // A stale catalog cannot admit a different model: show those rows as disabled, not inert.
  const unselectable = (model: ModelSelectorOption) => model.unavailableReason !== undefined || (editor?.catalog === "stale" && model.id !== value);
  const selectModel = (model: ModelSelectorOption) => {
    if (unselectable(model)) return;
    onValueChange(model.id);
    if (editor?.add || editor?.closeOnSelect) closeSelector();
  };

  const normalizeQuery = (value: string) =>
    value.replace(/[A-Z]/g, (character) =>
      String.fromCharCode(character.charCodeAt(0) + 32),
    );
  const matchesQuery = (model: ModelSelectorOption, search: string) =>
    [model.id, model.name, model.description]
      .some((part) => part !== undefined && normalizeQuery(part).includes(search));

  const filteredModels = useMemo(() => {
    const byProvider = activeProvider === null
      ? models
      : models.filter((model) => !model.provider || model.provider === activeProvider);
    const search = normalizeQuery(query.trim());
    return search.length === 0 ? byProvider : byProvider.filter((model) => matchesQuery(model, search));
  }, [activeProvider, models, query]);

  const groups = useMemo(() => groupSelectorModels(filteredModels), [filteredModels]);
  // Search covers stars; provider chips filter only the ordinary model list.
  const presetRows = useMemo(
    () => presets?.rows.filter((row) => runPresetMatches(row, query)) ?? [],
    [presets?.rows, query],
  );
  const runPresetAction = (id: string, action: () => Promise<void>) => {
    if (presetBusy !== null) return;
    setPresetBusy(id);
    setPresetError(null);
    void action().catch((error: unknown) => setPresetError({ id, message: failure(error) }))
      .finally(() => setPresetBusy(null));
  };
  const presetSection = presets !== undefined && (query.trim().length === 0 || presetRows.length > 0) && (
    <section data-slot="model-selector-presets" className="model-selector__presets" aria-labelledby={presetHeadingId}
      onKeyDown={(event) => {
        // cmdk owns Enter and the arrows on its root; a focused preset button
        // must activate itself, never the highlighted model row.
        if (["Enter", " ", "Home", "End", "ArrowUp", "ArrowDown"].includes(event.key)) event.stopPropagation();
      }}>
      <div className="model-selector__presets-header">
        <h3 id={presetHeadingId} className="model-selector__presets-heading">Starred</h3>
        {!presets.starred && <button type="button" className="model-selector__star"
          aria-busy={presetBusy === "star" || undefined}
          disabled={disabled || presetBusy !== null || presets.starBlocked !== undefined}
          onClick={() => runPresetAction("star", presets.onStarCurrent)}>
          <Icon name="star" size={14} />
          {presetBusy === "star" ? "Saving…" : "Star current"}
        </button>}
      </div>
      {!presets.starred && presets.starBlocked !== undefined && (
        <p className="model-selector__preset-note">{presets.starBlocked}</p>
      )}
      {presets.applyBlocked !== undefined && presets.rows.length > 0 && (
        <p className="model-selector__preset-note" id={`${presetReasonId}-blocked`}>{presets.applyBlocked}</p>
      )}
      {presetError?.id === "star" && <p className="model-selector__preset-error" role="alert">{presetError.message}</p>}
      {presets.rows.length === 0 && query.trim().length === 0 && (
        <p className="model-selector__preset-note">Star the current model, effort and window to reuse them here.</p>
      )}
      {presetRows.length > 0 && <ul className="model-selector__preset-list">
        {presetRows.map((row, index) => {
          const reasonId = `${presetReasonId}-${index}`;
          const unavailable = row.problem !== undefined;
          const blocked = presets.applyBlocked !== undefined;
          return (
            <li key={row.id} className="model-selector__preset" data-current={row.current || undefined}
              data-unavailable={unavailable || undefined}>
              <button type="button" className="model-selector__preset-apply"
                aria-label={`Apply ${row.label}${row.current ? ", current" : ""}`}
                aria-disabled={disabled || unavailable || blocked || presetBusy !== null || undefined}
                aria-describedby={unavailable ? reasonId : blocked ? `${presetReasonId}-blocked` : undefined}
                onClick={() => {
                  if (disabled || unavailable || blocked || presetBusy !== null) return;
                  if (presets.onApply(row)) closeSelector();
                }}>
                <Icon name="star" size={14} fill="currentColor" />
                <span className="model-selector__item-copy">
                  <span className="model-selector__item-name">{row.name}</span>
                  <span className="model-selector__preset-detail">{row.detail}</span>
                  {unavailable && <span id={reasonId} className="model-selector__preset-problem">{row.problem}</span>}
                </span>
                {row.current && <span className="model-selector__item-default">current</span>}
              </button>
              <button type="button" className="model-selector__preset-remove" aria-label={`Remove star: ${row.label}`}
                aria-busy={presetBusy === row.id || undefined}
                disabled={presetBusy !== null}
                onClick={() => runPresetAction(row.id, () => presets.onRemove(row.preset))}>
                <Icon name="close" size={14} />
              </button>
              {presetError?.id === row.id && <p className="model-selector__preset-error" role="alert">{presetError.message}</p>}
            </li>
          );
        })}
      </ul>}
    </section>
  );
  const providerGroups = useMemo(() => groupSelectorModels(models), [models]);
  const provides = useMemo(
    () => selectorProvides(providerGroups, agentProviders),
    [agentProviders, providerGroups],
  );

  const emptyMessage = query.trim().length === 0
    ? activeProvider !== null && (
        providerStatus?.[activeProvider] === "loading" ||
        providerStatus?.[activeProvider] === undefined
      )
      ? "Loading models…"
      : editor?.emptyList ?? "No models found."
    : "No models match.";
  const typed = query.trim();
  const freeform = editor?.freeform !== undefined && typed !== "" && editor.freeform.accepts(typed) && !models.some((model) => model.id === typed) ? editor.freeform : undefined;

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        ref={triggerRef}
        data-slot="model-selector-trigger"
        id={editor?.id}
        className={editor?.add ? "settings-button is-ghost cap-drawn cap-add-trigger" : "model-selector__trigger"}
        aria-label={editor?.label ?? "Model and reasoning effort"}
        aria-invalid={editor?.invalid || undefined}
        aria-describedby={editor?.descriptionId ?? (showContextBadge ? contextBadgeId : undefined)}
        aria-haspopup="dialog"
        disabled={disabled}
        onPointerDown={() => { keyboardOpenRef.current = false; }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          keyboardOpenRef.current = true;
          event.preventDefault();
          setOpen(true);
        }}
      >
        {editor?.add ? <><Icon name="new" size={14} />{editor.label}</> : <><span data-slot="model-selector-value" className="model-selector__value">
          {editor?.marker}
          <span className={`model-selector__model-name${editor && selectedModel?.retained ? " is-retained" : ""}`} title={editor && selectedModel?.retained ? selectedModel.id : undefined}>
            {conciseValue
              ? selectedModel?.name.replace(/^Default · /u, "") ?? "Select model"
              : selectedModel?.name ?? (editor?.add ? "Add fallback" : editor?.empty ?? "Select model")}
          </span>
          {activeEffort && selectedModel && (
            <span className={`model-selector__effort-value${editor && activeEffort.id === "" ? " is-provider-default" : ""}`}>
              {editor && activeEffort.id ? activeEffort.id === "xhigh" ? "XHigh" : activeEffort.name.replace(/ · as written$/u, "") : conciseValue ? activeEffort.name.replace(/^Default · /u, "") : activeEffort.name}
            </span>
          )}
          {editor && context1M === true && <span className="model-selector__badge">1M</span>}
          {showContextBadge && <>
            <span data-slot="model-selector-context-badge" className="model-selector__badge is-context" aria-hidden="true">1M</span>
            <span id={contextBadgeId} hidden>1M context window requested for the next reply</span>
          </>}
          {badge !== undefined && <span className={`model-selector__badge is-${badge}`}>{badge}</span>}
        </span>
        <Icon name="arrow-down" size={14} /></>}
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Backdrop
          data-slot="model-selector-backdrop"
          className="model-selector__backdrop"
        />
        <Popover.Positioner
          data-slot="model-selector-positioner"
          className="model-selector__positioner"
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={12}
        >
          <Popover.Popup
            ref={popupRef}
            initialFocus={(interaction) =>
              interaction === "keyboard" || keyboardOpenRef.current
                ? searchRef.current : popupRef.current
            }
            data-slot="model-selector-content"
            className="model-selector__content"
            style={{ "--model-selector-search-height": `${searchHeight}px` } as CSSProperties}
            aria-label={editor?.label ?? "Model and reasoning effort"}
          >
            <Command
              data-slot="model-selector-command"
              className="model-selector__command"
              label="Search models"
              loop
              shouldFilter={false}
              {...(selectedCommandValue ? { defaultValue: selectedCommandValue } : {})}
            >
              <div
                data-slot="model-selector-search-wrapper"
                className="model-selector__search-wrapper"
              >
                <Icon name="search" size={15} />
                <Command.Input
                  ref={searchRef}
                  data-slot="model-selector-search"
                  className="model-selector__search"
                  value={query}
                  onValueChange={(nextQuery) => {
                    if (query.length === 0 && nextQuery.length > 0) setSearchHeight(popupRef.current?.getBoundingClientRect().height ?? 0);
                    if (nextQuery.length === 0) setSearchHeight(0);
                    setQuery(nextQuery);
                  }}
                  placeholder="Search models…"
                  aria-label="Search models"
                  disabled={editor?.catalog === "loading" || editor?.catalog === "stale"}
                />
              </div>

              {editor?.sources !== undefined && (
                <div data-slot="model-selector-sources" className="model-selector__providers model-selector__sources"
                  onKeyDown={(event) => {
                    if (event.key === "Home" || event.key === "End") event.stopPropagation();
                    if (event.key === "ArrowUp" || event.key === "ArrowDown") searchRef.current?.focus();
                  }}>
                  <RadioGroup className="model-selector__provider-options" value={editor.sources.value} aria-label={editor.sources.label}
                    onValueChange={(next) => { if (typeof next === "string" && next !== editor.sources!.value) editor.sources!.onChange(next); }}>
                    {editor.sources.options.map((option) => (
                      <Radio.Root key={option.id} data-slot="model-selector-source-option" className="model-selector__provider-option" value={option.id}
                        disabled={option.disabledReason !== undefined} title={option.disabledReason}>{option.label}</Radio.Root>
                    ))}
                  </RadioGroup>
                </div>
              )}

              {provides.length > 1 && editor?.catalog !== "stale" && (
                <div
                  data-slot="model-selector-providers"
                  className="model-selector__providers"
                  onKeyDown={(event) => {
                    if (event.key === "Home" || event.key === "End") {
                      event.stopPropagation();
                    }
                    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                      searchRef.current?.focus();
                    }
                  }}
                >
                  <RadioGroup
                    ref={attachProviders}
                    className="model-selector__provider-options"
                    value={activeProvider ?? ""}
                    onValueChange={(nextProvider) => {
                      const provider = nextProvider || null;
                      setActiveProvider(provider);
                      if (provider !== null) onProviderRequest?.(provider);
                    }}
                    aria-label="Filter by provider"
                    onFocusCapture={(event) => event.target.scrollIntoView({ block: "nearest", inline: "nearest" })}
                  >
                    <Radio.Root
                      data-slot="model-selector-provider-option"
                      className="model-selector__provider-option"
                      value=""
                    >
                      All
                    </Radio.Root>
                    {provides.map(({ provider, label }) => (
                      <Radio.Root
                        key={provider}
                        data-slot="model-selector-provider-option"
                        className="model-selector__provider-option"
                        value={provider}
                      >
                        {label}
                      </Radio.Root>
                    ))}
                  </RadioGroup>
                </div>
              )}

              {editor?.catalog === "stale" && <p className="model-selector__change-hint" role="status">The model list is out of date. Restart the agent before choosing a different model.</p>}
              {editor?.catalog === "loading" && <p className="model-selector__change-hint" role="status">Loading this agent’s models…</p>}
              {editor?.status !== undefined ? <div className="model-selector__status" onKeyDown={(event) => { if (["Enter", " ", "Home", "End"].includes(event.key)) event.stopPropagation(); }}>{editor.status}</div>
                : editor?.catalog === "current" && models.every((model) => model.retained || model.unavailableReason || model.id === value) && <p className="model-selector__change-hint">No other models are available.</p>}
              {/* One vertical scroller: stars sit above the model rows, outside the
                  cmdk listbox so their buttons are never nested in an option. */}
              <div ref={scrollRef} data-slot="model-selector-scroll" className="model-selector__scroll">
              {presetSection}
              <Command.List
                ref={listRef}
                data-slot="model-selector-list"
                className="model-selector__list"
              >
                <Command.Empty
                  data-slot="model-selector-empty"
                  className="model-selector__empty"
                >
                  {emptyMessage}
                </Command.Empty>
                <Command.Group
                  data-slot="model-selector-group"
                  className="model-selector__group"
                  heading={editor && filteredModels.some((row) => row.retained) ? "Current" : undefined}
                >
                  {filteredModels.filter((model) => !model.provider).map((model) => {
                    const selected = model.id === value;
                    return (
                      <Command.Item
                        key={`${commandValue(model)}:${model.name}`}
                        data-slot="model-selector-item"
                        data-model-selected={selected || undefined}
                        className="model-selector__item"
                        value={commandValue(model)}
                        keywords={[
                          model.id,
                          model.name,
                          ...(model.description ? [model.description] : []),
                        ]}
                        disabled={unselectable(model)}
                        onSelect={() => selectModel(model)}
                      >
                        <span className="model-selector__item-copy">
                          <span className="model-selector__item-name">{model.name}</span>
                          {model.description && (
                            <span className="model-selector__item-description">
                              {model.description}
                            </span>
                          )}
                        </span>
                        {model.unavailableReason && <span className="model-selector__item-default">{model.unavailableReason}</span>}
                        {showAgentDefaultBadge && model.id !== "" && model.id === agentDefaultId && (
                          <span className="model-selector__item-default">agent default</span>
                        )}
                        {selected && (
                          <span
                            data-slot="model-selector-selected-indicator"
                            className="model-selector__selected-indicator"
                            aria-hidden="true"
                          >
                            <Icon name="check" size={15} />
                          </span>
                        )}
                      </Command.Item>
                    );
                  })}
                </Command.Group>
                {groups.map((group) => (
                  <Command.Group
                    key={group.provider}
                    heading={group.label}
                    data-slot="model-selector-group"
                    className="model-selector__group"
                  >
                    {group.models.map((model) => {
                      const selected = model.id === value;
                      return (
                        <Command.Item
                          key={`${commandValue(model)}:${model.name}`}
                          data-slot="model-selector-item"
                          data-model-selected={selected || undefined}
                          className="model-selector__item"
                          value={commandValue(model)}
                          keywords={[
                            model.id,
                            model.name,
                            ...(model.description ? [model.description] : []),
                          ]}
                          disabled={unselectable(model)}
                          onSelect={() => selectModel(model)}
                        >
                          <span className="model-selector__item-copy">
                            <span className="model-selector__item-name">{model.name}</span>
                            {model.description && (
                              <span className="model-selector__item-description">
                                {model.description}
                              </span>
                            )}
                          </span>
                          {model.unavailableReason && <span className="model-selector__item-default">{model.unavailableReason}</span>}
                          {showAgentDefaultBadge && model.id !== "" && model.id === agentDefaultId && (
                            <span className="model-selector__item-default">agent default</span>
                          )}
                          {selected && (
                            <span
                              data-slot="model-selector-selected-indicator"
                              className="model-selector__selected-indicator"
                              aria-hidden="true"
                            >
                              <Icon name="check" size={15} />
                            </span>
                          )}
                        </Command.Item>
                      );
                    })}
                  </Command.Group>
                ))}
                {freeform !== undefined && (
                  <Command.Group data-slot="model-selector-group" className="model-selector__group">
                    <Command.Item data-slot="model-selector-item" className="model-selector__item" value={`freeform:${typed}`}
                      onSelect={() => { freeform.onSelect(typed); closeSelector(); }}>
                      <span className="model-selector__item-copy"><span className="model-selector__item-name">{freeform.label(typed)}</span></span>
                    </Command.Item>
                  </Command.Group>
                )}
                {showModelChangeHint && (
                  <p className="model-selector__change-hint">
                    Changing the model rebuilds context on the next reply. Effort{hasContextChoice ? " and context window" : ""} changes don&apos;t.
                  </p>
                )}
              </Command.List>
              </div>

              <div className="model-selector__options-panel" data-visible={hasEffort || hasContextChoice}
                aria-hidden={!hasEffort && !hasContextChoice} inert={!hasEffort && !hasContextChoice}>
                <div className="model-selector__options-panel-inner">
                  <div data-slot="model-selector-effort" className="model-selector__effort"
                    onKeyDown={(event) => {
                      if (event.key === "Home" || event.key === "End") event.stopPropagation();
                      if (event.key === "ArrowUp" || event.key === "ArrowDown") searchRef.current?.focus();
                    }}>
                    {hasEffort && <>
                      <span className="model-selector__effort-label">Thinking</span>
                      <RadioGroup ref={attachEffort} className="model-selector__effort-options" value={activeEffort?.id ?? ""}
                        onValueChange={(nextEffort) => onEffortChange(nextEffort)} aria-label="Reasoning effort" disabled={disabled}
                        onFocusCapture={(event) => event.target.scrollIntoView({ block: "nearest", inline: "nearest" })}>
                        {selectedModel?.efforts.map((option) => (
                          <Radio.Root key={`${option.id}:${option.name}`} data-slot="model-selector-effort-option"
                            className="model-selector__effort-option" value={option.id}>{option.name}</Radio.Root>
                        ))}
                      </RadioGroup>
                    </>}
                    <div className="model-selector__context-window" data-visible={hasContextChoice}
                      aria-hidden={!hasContextChoice} inert={!hasContextChoice}>
                      <div className="model-selector__context-window-inner">
                        <div className="model-selector__context-window-content" data-after-effort={hasEffort}>
                          <span className="model-selector__effort-label">Context window</span>
                          <RadioGroup className="model-selector__effort-options" aria-label="Context window"
                            aria-orientation="horizontal" value={editor && context1M == null ? "default" : contextEnabled ? "1m" : "standard"}
                            disabled={disabled || !hasContextChoice}
                            onKeyDown={(event) => event.stopPropagation()}
                            onValueChange={(next) => { if (!hasContextChoice) return; if (editor) editor.onContextChange?.(next === "default" ? null : next === "1m"); else onContext1MChange?.(next === "1m"); }}>
                            {editor && <Radio.Root className="model-selector__effort-option" value="default">Default</Radio.Root>}
                            <Radio.Root className="model-selector__effort-option" value="standard" disabled={Boolean(editor && (editor.catalog === "stale" || !selectedModel?.supportsContext1M))}
                              onClick={() => { if (!editor && hasContextChoice && !disabled && !contextEnabled) onContext1MChange?.(false); }}>
                              {editor ? "Standard" : standardLabel}
                            </Radio.Root>
                            <Radio.Root className="model-selector__effort-option" value="1m" disabled={Boolean(editor && (editor.catalog === "stale" || !selectedModel?.supportsContext1M))}
                              onClick={() => { if (!editor && hasContextChoice && !disabled && contextEnabled) onContext1MChange?.(true); }}>1M</Radio.Root>
                          </RadioGroup>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="model-selector__actions">
                {onReset !== undefined && (
                  <button
                    type="button"
                    className="model-selector__reset"
                    onClick={() => {
                      onReset();
                      closeSelector();
                    }}
                  >
                    <Icon name="restore" size={13} />
                    Reset to agent default
                  </button>
                )}
                <button
                  type="button"
                  className="model-selector__close"
                  onClick={closeSelector}
                >
                  Close
                </button>
              </div>
            </Command>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

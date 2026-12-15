import { useLayoutEffect, useRef } from "react";
import type { ComposerQuery, Suggestions } from "../../composer-commands";
import { Icon } from "../Icon";

function markOverflow(list: HTMLElement) {
  const overflow = String(list.scrollHeight - list.scrollTop > list.clientHeight + 1);
  if (list.dataset.overflowEnd !== overflow) list.dataset.overflowEnd = overflow;
}

export function ComposerTriggerPopover({ id, query, rows, notice, active, confirm, dismiss, hide }: Suggestions & {
  readonly id: string;
  readonly query: ComposerQuery;
  readonly active: number;
  readonly confirm: (id: string) => void;
  readonly dismiss?: () => void;
  readonly hide?: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = list.current?.closest<HTMLElement>(".composer-root");
    if (!root || !dismiss) return;
    const outside = (event: PointerEvent) => {
      // Touch scrolling cancels the pointer before release. A press alone
      // must not turn a pending command into sendable text.
      const gesture = event.pointerType === "touch" ? "pointerup" : "pointerdown";
      if (event.type !== gesture) return;
      if (event.target instanceof Node && !root.contains(event.target)) dismiss();
    };
    const leave = (event: FocusEvent) => {
      // Switching apps and closing a software keyboard are not requests
      // to send a literal command. Only an explicit outside press is.
      if (!document.hasFocus()) return;
      if (!(event.relatedTarget instanceof Node) || !root.contains(event.relatedTarget)) hide?.();
    };
    root.addEventListener("focusout", leave);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("pointerup", outside, true);
    return () => {
      root.removeEventListener("focusout", leave);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("pointerup", outside, true);
    };
  }, [dismiss, hide]);
  useLayoutEffect(() => {
    const element = list.current;
    const row = element?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!element || !row) return;
    const bounds = element.getBoundingClientRect();
    const selected = row.getBoundingClientRect();
    const fade = element.scrollTop + element.clientHeight < element.scrollHeight - 1
      ? Math.min(28, Math.max(0, bounds.height - selected.height)) : 0;
    if (selected.top < bounds.top) element.scrollTop -= bounds.top - selected.top;
    else if (selected.bottom > bounds.bottom - fade) element.scrollTop += selected.bottom - bounds.bottom + fade;
  }, [active, query]);
  useLayoutEffect(() => {
    if (list.current) markOverflow(list.current);
  }, [rows, notice]);
  useLayoutEffect(() => {
    const element = list.current;
    const root = element?.closest(".composer-root");
    if (!element || !root) return;
    const viewport = window.visualViewport;
    const measure = () => {
      const available = root.getBoundingClientRect().top - (viewport?.offsetTop ?? 0) - 30;
      element.style.setProperty("--composer-room", `${Math.max(49, available)}px`);
    };
    const resize = new ResizeObserver(entries => {
      if (entries.some(entry => entry.target === root)) measure();
      markOverflow(element);
    });
    resize.observe(root);
    resize.observe(element);
    viewport?.addEventListener("resize", measure);
    measure();
    return () => { resize.disconnect(); viewport?.removeEventListener("resize", measure); };
  }, []);
  const skills = query.trigger === "$";
  const name = skills ? "Skills" : query.command === "reference" ? "Conversations"
    : query.command === "model" ? "Models" : query.command === "effort" ? "Reasoning effort"
      : query.command === "window" ? "Context window" : query.command === "browser" ? "Browser access"
        : query.command === "computer" ? "Desktop control" : "Commands";
  const count = `${rows.length} ${skills ? "skill " : ""}suggestion${rows.length === 1 ? "" : "s"} available.`;
  return <div data-slot="composer-trigger-popover" className="composer-trigger-popover" onMouseDown={event => event.preventDefault()}>
    <div role="listbox" aria-label={name} ref={list} id={id} className="composer-trigger-list" data-command={query.command}
      onScroll={event => markOverflow(event.currentTarget)}
      data-slot={skills ? "skill-autocomplete-list" : "composer-trigger-list"}>
      {(notice || !rows.length) && <div id={`${id}-notice`} className={rows.length ? "composer-trigger-notice" : "composer-trigger-empty"}>
        {notice ?? `No matching ${name.toLowerCase()}`}
      </div>}
      {rows.map(({ id: key, command, argument, label, detail, disabled }, index) => (
        <div key={key} role="option" id={`${id}-${index}`} aria-selected={index === active} aria-disabled={!!disabled}
          aria-describedby={notice && (disabled === notice || query.command === "computer" || query.command === "browser") ? `${id}-notice` : undefined}
          className="composer-trigger-item" data-slot={skills ? "skill-autocomplete-item" : "composer-trigger-item"}
          onClick={() => { if (!disabled) confirm(key); }}>
          <span className="composer-trigger-item-icon" data-command-icon={command.icon}><Icon name={command.icon} size={16} /></span>
          <span className="composer-trigger-item-copy">
            <strong>{label}</strong>
            {(detail || (disabled && disabled !== notice)) && <small title={command.id === "reference" && argument ? `web:${argument.value}` : detail}>
              {disabled && disabled !== notice ? disabled : detail}
            </small>}
            {!disabled && argument?.reset && <small className="composer-reset-note">{argument.reset}</small>}
          </span>
          {!argument && <kbd>/{command.id}</kbd>}
          {argument?.availability && <span className="skill-status" data-availability={argument.availability}>
            {argument.availability === "inlined" ? "In prompt" : "On demand"}
          </span>}
          {argument?.current && <span className="skill-status">Current</span>}
        </div>
      ))}
    </div>
    <span className="sr-only" role="status" aria-live="polite">{notice ? `${notice}. ` : ""}{count}</span>
  </div>;
}

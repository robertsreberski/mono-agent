import { Fragment, useLayoutEffect, useRef } from "react";
import type { ComposerQuery, Suggestions } from "../../composer-commands";
import { Icon } from "../Icon";

function measureRoom(list: HTMLElement) {
  const root = list.closest(".composer-root");
  if (!root) return;
  // The keyboard can pan a frame before the shell follows. On touch, measure
  // against the transcript's clipping edge below the header: both rects move together.
  const transcript = root.closest(".thread-viewport");
  const top = transcript && window.matchMedia?.("(hover: none), (pointer: coarse)").matches
    ? transcript.getBoundingClientRect().top : window.visualViewport?.offsetTop ?? 0;
  const available = root.getBoundingClientRect().top - top - 30;
  list.style.setProperty("--composer-room", `${Math.max(49, available)}px`);
}

function markOverflow(list: HTMLElement) {
  list.dataset.overflowStart = String(list.scrollTop > 1);
  const overflow = String(list.scrollHeight - list.scrollTop > list.clientHeight + 1);
  if (list.dataset.overflowEnd !== overflow) list.dataset.overflowEnd = overflow;
}

export function ComposerTriggerPopover({ id, query, rows, notice, active, confirm, highlight, dismiss, hide }: Suggestions & {
  readonly id: string;
  readonly query: ComposerQuery;
  readonly active: number;
  readonly confirm: (id: string) => void;
  readonly highlight?: (id: string) => void;
  readonly dismiss?: () => void;
  readonly hide?: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const hovering = useRef(false);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const root = list.current?.closest<HTMLElement>(".composer-root");
    if (!root || !dismiss) return;
    const outside = (event: PointerEvent) => {
      // Touch and pen scrolling cancels the pointer before release. A press alone
      // must not turn a pending command into sendable text.
      const gesture = event.pointerType === "touch" || event.pointerType === "pen" ? "pointerup" : "pointerdown";
      if (event.type !== gesture) return;
      if (event.target instanceof Node && !root.contains(event.target)) dismiss();
    };
    const leave = (event: FocusEvent) => {
      // Switching apps and closing a software keyboard are not requests
      // to send a literal command. Only an explicit outside press is.
      if (!document.hasFocus()) return;
      if (!(event.relatedTarget instanceof Node) || !root.contains(event.relatedTarget)) hide?.();
    };
    // Record after option handlers, including moves outside the list. WebKit
    // can report zero movement deltas even when client coordinates change.
    const remember = (event: MouseEvent) => { pointer.current = { x: event.clientX, y: event.clientY }; };
    document.addEventListener("mousemove", remember);
    root.addEventListener("focusout", leave);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("pointerup", outside, true);
    return () => {
      document.removeEventListener("mousemove", remember);
      root.removeEventListener("focusout", leave);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("pointerup", outside, true);
    };
  }, [dismiss, hide]);
  useLayoutEffect(() => {
    if (list.current) measureRoom(list.current);
  }, [rows, notice]);
  useLayoutEffect(() => {
    // Do not pull a partially visible row out from under a moving pointer.
    if (hovering.current) { hovering.current = false; return; }
    const element = list.current;
    const row = element?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!element || !row) return;
    const bounds = element.getBoundingClientRect();
    const selected = row.getBoundingClientRect();
    const fade = Math.min(28, Math.max(0, (bounds.height - selected.height) / 2));
    const top = bounds.top + (element.scrollTop > 1 ? fade : 0);
    const bottom = bounds.bottom - (element.scrollTop + element.clientHeight < element.scrollHeight - 1 ? fade : 0);
    if (selected.top < top) element.scrollTop -= top - selected.top;
    else if (selected.bottom > bottom) element.scrollTop += selected.bottom - bottom;
  }, [active, query]);
  useLayoutEffect(() => {
    if (list.current) markOverflow(list.current);
  }, [rows, notice]);
  useLayoutEffect(() => {
    const element = list.current;
    const root = element?.closest(".composer-root");
    if (!element || !root) return;
    const transcript = root.closest(".thread-viewport");
    const viewport = window.visualViewport;
    const measure = () => measureRoom(element);
    const resize = new ResizeObserver(entries => {
      if (entries.some(entry => entry.target !== element)) measure();
      markOverflow(element);
    });
    resize.observe(root);
    if (transcript) resize.observe(transcript);
    resize.observe(element);
    viewport?.addEventListener("resize", measure);
    viewport?.addEventListener("scroll", measure);
    return () => {
      resize.disconnect();
      viewport?.removeEventListener("resize", measure);
      viewport?.removeEventListener("scroll", measure);
    };
  }, []);
  const skills = query.trigger === "$";
  const name = skills ? "Skills" : query.command === "reference" ? "Conversations"
    : query.command === "model" ? "Models" : query.command === "effort" ? "Reasoning effort"
      : query.command === "window" ? "Context window" : query.command === "browser" ? "Browser access"
        : query.command === "computer" ? "Desktop control" : query.command === "fork" ? "Branch conversation"
          : query.command === "tag" ? "Tags" : "Commands";
  const grouped = !query.command && !query.query;
  const shared = notice && !query.command ? rows.findIndex(row => row.disabled === notice) : -1;
  const message = <div id={`${id}-notice`} className={rows.length ? "composer-trigger-notice" : "composer-trigger-empty"}>
    {notice ?? `No matching ${name.toLowerCase()}`}
  </div>;
  const count = `${rows.length} ${skills ? "skill " : ""}suggestion${rows.length === 1 ? "" : "s"} available.`;
  const announced = notice && shared <= 0 ? notice : undefined;
  // With nothing to choose, say why instead of only how many rows there are.
  const reasons = rows.some(row => !row.disabled) ? []
    : [...new Set(rows.flatMap(row => row.disabled && row.disabled !== announced ? [row.disabled] : []))];
  return <div data-slot="composer-trigger-popover" className="composer-trigger-popover" onMouseDown={event => event.preventDefault()}>
    <div role="listbox" aria-label={name} ref={list} id={id} className="composer-trigger-list" data-command={query.command}
      onScroll={event => markOverflow(event.currentTarget)}
      data-slot={skills ? "skill-autocomplete-list" : "composer-trigger-list"}>
      {shared < 0 && (notice || !rows.length) && message}
      {rows.map(({ id: key, command, argument, label, detail, disabled }, index) => (
        <Fragment key={key}>
          {shared === index ? message : grouped && (shared < 0 || index < shared)
            && index > 0 && command.group !== rows[index - 1]?.command.group
            && <div className="composer-trigger-divider" aria-hidden="true" />}
          <div role="option" id={`${id}-${index}`} aria-selected={index === active} aria-disabled={!!disabled} aria-checked={argument?.checked}
            aria-describedby={notice && (disabled === notice || query.command === "computer" || query.command === "browser") ? `${id}-notice` : undefined}
            className="composer-trigger-item" data-slot={skills ? "skill-autocomplete-item" : "composer-trigger-item"}
            onMouseMove={event => {
              // Scrolling a row under a parked pointer is not a new selection.
              const last = pointer.current;
              if (last ? event.clientX === last.x && event.clientY === last.y : !event.movementX && !event.movementY) return;
              if (!disabled && index !== active && highlight) {
                hovering.current = true;
                highlight(key);
              }
            }}
            onClick={() => { if (!disabled) confirm(key); }}>
            {/* A star row keeps its command's tint but shows the star glyph. */}
            <span className="composer-trigger-item-icon" data-command-icon={argument?.icon ?? command.icon} data-tag-color={argument?.color}>
              <Icon name={argument?.icon ?? (argument?.preset ? "star" : command.icon)} size={16} />
            </span>
            <span className="composer-trigger-item-copy">
              <strong>{label}</strong>
              {(detail || (disabled && disabled !== notice)) && <small title={command.id === "reference" && argument ? `web:${argument.value}` : detail}>
                {disabled && disabled !== notice ? disabled : detail}
              </small>}
              {!disabled && argument?.reset && <small className="composer-reset-note">{argument.reset}</small>}
            </span>
            {!argument && <kbd>/{command.aliases.includes(query.query) ? query.query : command.id}</kbd>}
            {argument?.availability && <span className="skill-status" data-availability={argument.availability}>
              {argument.availability === "inlined" ? "In prompt" : "On demand"}
            </span>}
            {argument?.current && <span className="skill-status">Current</span>}
            {argument?.checked && <Icon name="check" size={16} className="composer-trigger-check" aria-hidden="true" />}
          </div>
        </Fragment>
      ))}
    </div>
    <span className="sr-only" role="status" aria-live="polite">{[announced, ...reasons].filter(Boolean).map(reason => `${reason}. `).join("")}{count}</span>
  </div>;
}

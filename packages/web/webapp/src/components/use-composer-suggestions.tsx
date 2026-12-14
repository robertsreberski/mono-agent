import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { confirmedSuggestion, detectComposerQuery, suggestions, type CommandActions, type CommandContext, type ComposerQuery } from "../composer-commands";
import type { ComposerInputHandle, ComposerRange } from "../composer-input";
import { insertSkillReference } from "../skill-discovery";
import { ComposerTriggerPopover } from "./assistant-ui/ComposerTriggerPopover";

type Options = {
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  readonly text: string;
  readonly selection: ComposerRange;
  readonly context: CommandContext;
  readonly actions: CommandActions;
  readonly openCatalog?: () => void;
};

/** One caret and keyboard owner. Only a local edit or the tools menu can
 * activate slash commands: restoring a draft cannot turn Enter into an action. */
export function useComposerSuggestions({ inputRef, text, selection, context, actions, openCatalog }: Options) {
  const id = useId();
  const [composing, setComposing] = useState(false);
  const [editing, setEditing] = useState<{ text: string; scope: string; localLine?: number }>();
  const [menu, setMenu] = useState<number>();
  const [highlight, setHighlight] = useState<{ key: string; id: string }>();
  const [literals, setLiterals] = useState<readonly number[]>([]);
  useLayoutEffect(() => {
    if (literals.some(start => text[start] !== "/")) setLiterals(literals.filter(start => text[start] === "/"));
  }, [text, literals]);
  const dismiss = () => { setEditing(undefined); setMenu(undefined); setHighlight(undefined); };
  const localEdit = (next: string, programmatic = false) => {
    // Only arm the edited line. Moving the caret into a restored or pasted
    // command after typing elsewhere must not turn Enter into an action.
    const caret = inputRef.current?.getSelection().end ?? next.length;
    const localLine = next.lastIndexOf("\n", caret - 1) + 1;
    setHighlight(undefined);
    if (programmatic || (menu !== undefined && next[menu] !== "/")) setMenu(undefined);
    setEditing({ text: next, scope: context.scope, localLine: programmatic ? undefined : localLine });
  };
  const eligible = editing?.scope === context.scope && editing.text === text;
  useEffect(() => { if (!eligible && editing) dismiss(); }, [eligible, editing]);
  const query = useMemo<ComposerQuery | null>(() => {
    if (!eligible || composing || selection.start !== selection.end) return null;
    // A tools-menu invocation can be in the middle of prose. Scope its
    // temporary slash token to that position, not to the start of the line.
    const offset = menu !== undefined && menu < selection.start && text[menu] === "/" ? menu : 0;
    const caret = selection.end - offset;
    const match = detectComposerQuery(text.slice(offset), { start: caret, end: caret }, composing);
    const found = match && { ...match, start: match.start + offset, end: selection.end };
    if (found?.trigger === "@" && editing.localLine === undefined) return null;
    if (found?.trigger === "/" && found.start !== menu && (found.start !== editing.localLine || literals.includes(found.start))) return null;
    return found;
  }, [text, selection.start, selection.end, eligible, editing, composing, menu, literals]);
  const { rows, notice, requirePick } = query ? suggestions(context, query) : { rows: [] };
  const visible = query && (rows.length > 0 || (query.trigger === "/" && !!query.command) || query.trigger === "@");
  function dismissToken() {
    if (query?.trigger === "/" && text[query.start] === "/" && !literals.includes(query.start)) {
      setLiterals([...literals, query.start]);
    }
    dismiss();
  }
  const key = JSON.stringify(query);
  const enabled = rows.filter(row => !row.disabled);
  const active = (highlight?.key === key ? enabled.find(row => row.id === highlight.id) : undefined)
    ?? (requirePick ? undefined : enabled[0]);
  // A list of supported effort examples is not a match for the typed prose.
  const pending = !!visible && query.trigger === "/" && rows.length > 0 && (!requirePick || !!active);
  // Pin even the implicit first option while additional provider pages arrive.
  useLayoutEffect(() => {
    if (query?.command === "model" && active && (highlight?.key !== key || highlight.id !== active.id)) setHighlight({ key, id: active.id });
  }, [active?.id, key, highlight, query?.command]);
  const opening = query?.command === "model" && context.hasSettings && !context.running && context.settled;
  const loaded = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!opening) { loaded.current = undefined; return; }
    if (loaded.current === context.scope) return;
    loaded.current = context.scope;
    openCatalog?.();
  }, [opening, context.scope, openCatalog]);

  const latest = useRef({ context, actions });
  useLayoutEffect(() => { latest.current = { context, actions }; });
  function confirm(rowId: string) {
    const input = inputRef.current;
    if (!input?.editable || input.composing || !query || input.text !== text) return;
    const range = input.getSelection();
    if (range.start !== selection.start || range.end !== selection.end) return;
    const row = confirmedSuggestion(latest.current.context, context.scope, query, rowId);
    if (!row) return;
    const { command, argument } = row;
    const { start, end } = query;
    const drill = !argument && !!command.arguments;
    let replacement = "";
    let target: number | undefined;
    if (drill) replacement = `/${command.id} `;
    if (query.trigger === "$" && argument) {
      const skill = insertSkillReference(text, start, end, argument.label);
      target = skill.selectionStart;
      replacement = skill.text.slice(start, skill.text.length - (text.length - end));
    } else if (command.id === "reference" && argument) {
      replacement = `web:${argument.value}${/^\s/u.test(text.slice(end)) ? "" : " "}`;
    }
    // Remove the separator only for a whole command line, never inline prose.
    const from = !replacement && text[start - 1] === "\n" && (end === text.length || text[end] === "\n")
      ? start - 1 : start;
    const next = input.replaceRange({ start: from, end }, replacement);
    const caret = target ?? from + replacement.length;
    // A native controlled textarea can defer selection to a frame. Do not
    // pull the caret backwards over characters already typed by then.
    const position = { start: caret, end: caret };
    input.setSelection(position);
    input.restoreSelection(position, { ifFocusedWithText: next });
    dismiss();
    if (drill) {
      setMenu(menu);
      setEditing({ text: next, scope: context.scope, localLine: start });
      return;
    }
    if (query.trigger !== "$") command.execute(latest.current.actions, argument);
  }
  function confirmEnter() {
    if (!visible) return false;
    if (active) confirm(active.id);
    return pending || !!active;
  }
  function onKeyDown(event: KeyboardEvent) {
    if (!visible || event.isComposing || event.keyCode === 229) return false;
    if (event.key === "Tab") {
      if (!event.shiftKey && active) { confirm(active.id); return true; }
      dismissToken();
      return false;
    }
    // Backspace naturally returns to the command list by deleting the space.
    if (event.key === "Escape") { dismissToken(); return true; }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = active ? enabled.indexOf(active) : step > 0 ? -1 : 0;
      const next = enabled[(index + step + enabled.length) % enabled.length];
      if (next) setHighlight({ key, id: next.id });
      return true;
    }
    if (event.key !== "Enter" || event.shiftKey && !(event.ctrlKey || event.metaKey)) return false;
    if (event.ctrlKey || event.metaKey) return pending;
    return event.repeat ? pending || !!active : confirmEnter();
  }
  const activeIndex = active ? rows.indexOf(active) : -1;
  const aria = {
    "aria-expanded": !!visible,
    "aria-controls": visible ? id : undefined,
    "aria-activedescendant": visible && activeIndex >= 0 ? `${id}-${activeIndex}` : undefined,
  };
  const openMenu = () => {
    const input = inputRef.current;
    if (!input?.editable || input.composing) return;
    input.focus({ preventScroll: true });
    const pos = input.getSelection().end;
    const next = input.replaceRange({ start: pos, end: pos }, "/");
    const caret = { start: pos + 1, end: pos + 1 };
    input.setSelection(caret);
    input.restoreSelection(caret, { ifFocusedWithText: next });
    setMenu(pos);
    setEditing({ text: next, scope: context.scope, localLine: pos });
    return input.element;
  };
  return { pending, dismiss, openMenu, localEdit, confirmEnter, onKeyDown, setComposing, aria,
    popover: visible && <ComposerTriggerPopover id={id} query={query} rows={rows} active={activeIndex} notice={notice} confirm={confirm} dismiss={dismissToken} /> };
}

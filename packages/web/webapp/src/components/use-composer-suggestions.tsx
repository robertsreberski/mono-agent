import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { commands, confirmedSuggestion, detectComposerQuery, suggestions, typedInlineSlash, type CommandActions, type CommandContext, type ComposerQuery } from "../composer-commands";
import type { ComposerEditOrigin, ComposerInputHandle, ComposerRange } from "../composer-input";
import { inMarkdownLiteral } from "../conversation-references";
import { insertSkillReference } from "../skill-discovery";
import { ComposerTriggerPopover } from "./assistant-ui/ComposerTriggerPopover";

type Options = {
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  readonly text: string;
  readonly selection: ComposerRange;
  readonly context: CommandContext;
  readonly actions: CommandActions;
  readonly openCatalog?: () => void;
  readonly openTags?: () => void;
};

function replace(input: ComposerInputHandle, range: ComposerRange, replacement: string, target?: number) {
  const next = input.replaceRange(range, replacement);
  const caret = target ?? range.start + replacement.length;
  input.setSelection({ start: caret, end: caret });
  return next;
}

const queryKey = (query: ComposerQuery | null) => JSON.stringify(query && [query.start, query.end, query.trigger, query.command, query.query]);

/** One caret and keyboard owner. Only a local edit or the tools menu can
 * activate slash commands: restoring a draft cannot turn Enter into an action.
 * A slash typed mid-prose at a word boundary shares the tools menu's
 * position-scoped token, but stays the user's text when dismissed. */
export function useComposerSuggestions({ inputRef, text, selection, context, actions, openCatalog, openTags }: Options) {
  const id = useId();
  const [composing, setComposing] = useState(false);
  const [editing, setEditing] = useState<{ text: string; scope: string; localLine?: number }>();
  // Rich reference boundaries can add a separator on either side of the
  // inserted slash. Only remove that padding when removing the menu token.
  // `typed` marks a slash the user typed inline: never removed on dismissal.
  const [menu, setMenu] = useState<{ start: number; from: number; trailing: boolean; typed?: true }>();
  const [highlight, setHighlight] = useState<{ key: string; id: string }>();
  // A star refused while its catalog is revalidated keeps the highlight: the
  // ordinary model row beside it must never be what the next Enter applies.
  const [revalidating, setRevalidating] = useState<{ key: string; id: string }>();
  const [literals, setLiterals] = useState<readonly number[]>([]);
  useLayoutEffect(() => { setLiterals([]); setMenu(undefined); }, [context.scope]);
  const dismiss = () => { setEditing(undefined); setMenu(undefined); setHighlight(undefined); setRevalidating(undefined); };
  const localEdit = (next: string, origin: ComposerEditOrigin = "typed") => {
    const programmatic = origin !== "typed";
    // Only arm the edited line. Moving the caret into a restored or pasted
    // command after typing elsewhere must not turn Enter into an action.
    const caret = inputRef.current?.getSelection().end ?? next.length;
    const localLine = next.lastIndexOf("\n", caret - 1) + 1;
    setHighlight(undefined);
    setRevalidating(undefined);
    // A dismissed slash can survive in the unchanged prefix or suffix,
    // but replacing a selection with a new slash must activate the new one.
    if (literals.length) setLiterals(literals.flatMap(start => {
      if (selection.start <= start && start < selection.end) return [];
      const shifted = start + next.length - text.length;
      if (shifted >= caret && next.slice(shifted) === text.slice(start)) return [shifted];
      if (start < caret && start < selection.start && next.startsWith(text.slice(0, start + 1))) return [start];
      return [];
    }));
    // A clipboard paste into the argument of an armed command keeps it armed.
    // Only the command name and its first separator are protected. A pasted
    // command name or separator, a paste across lines, and undo, redo or any
    // programmatic replacement never arm one.
    const armed = editing?.scope === context.scope && editing.text === text ? editing : undefined;
    const anchor = menu && text[menu.start] === "/" ? menu.start : armed?.localLine;
    const head = armed && anchor !== undefined ? /^\/[\p{L}\p{N}_-]+[ \t]/u.exec(text.slice(anchor)) : null;
    const argument = anchor !== undefined && head ? anchor + head[0].length : Infinity;
    const lineEnd = anchor === undefined ? -1 : text.indexOf("\n", anchor);
    // Validate the editor's pre-paste range, not the last rendered selection.
    const pasted = typeof origin === "object" ? origin.paste : undefined;
    const intoArgument = !!pasted && pasted.start >= argument && (lineEnd < 0 || pasted.end <= lineEnd)
      && next.startsWith(text.slice(0, argument)) && !next.slice(anchor, caret).includes("\n");
    const local = !programmatic || intoArgument;
    // Only a typed slash arms mid-prose; paste, undo or a restore never do.
    const inline = programmatic ? undefined : typedInlineSlash(text, next, selection, caret);
    // An edit on another line releases a typed token, like a line-start one.
    const released = !!menu?.typed && next.slice(menu.start, caret).includes("\n");
    if (inline !== undefined) setMenu({ start: inline, from: inline, trailing: false, typed: true });
    else if (!local || released || (menu && (caret <= menu.start || !next.startsWith(text.slice(0, menu.start + 1))))) setMenu(undefined);
    setEditing({ text: next, scope: context.scope, localLine: !local ? undefined : intoArgument ? armed?.localLine : localLine });
  };
  const eligible = editing?.scope === context.scope && editing.text === text;
  useEffect(() => { if (!eligible && editing) dismiss(); }, [eligible, editing]);
  const query = useMemo<ComposerQuery | null>(() => {
    if (!eligible || composing || selection.start !== selection.end) return null;
    // A tools-menu invocation can be in the middle of prose. Scope its
    // temporary slash token to that position, not to the start of the line.
    const detect = (offset: number) => {
      const caret = selection.end - offset;
      const match = detectComposerQuery(text.slice(offset), { start: caret, end: caret }, composing);
      return match && { ...match, start: match.start + offset, end: selection.end };
    };
    const anchored = menu && menu.start < selection.start && text[menu.start] === "/" ? menu : undefined;
    let found = detect(anchored?.start ?? 0);
    // A typed inline slash anchors only its own token, outside Markdown code.
    // Anything else after it is detected exactly as without the anchor.
    if (anchored?.typed && (found?.trigger !== "/" || found.start !== anchored.start || inMarkdownLiteral(text, anchored.start))) found = detect(0);
    if (found?.trigger === "@" && editing.localLine === undefined) return null;
    if (found?.trigger === "/" && found.start !== menu?.start && (found.start !== editing.localLine || literals.includes(found.start))) return null;
    return found;
  }, [text, selection.start, selection.end, eligible, editing, composing, menu, literals]);
  const { rows, notice, requirePick } = query ? suggestions(context, query) : { rows: [] };
  const visible = query && (rows.length > 0 || (query.trigger === "/" && !!query.command) || query.trigger === "@");
  // The user's own typed slash is never generated text to remove.
  const menuToken = menu && !menu.typed && query?.trigger === "/" && query.start === menu.start
    ? { start: menu.from, end: menu.trailing && text[query.end] === " " ? query.end + 1 : query.end } : undefined;
  // A checklist (/tag) is a command, not prose: leaving it removes its token.
  const checklist = query?.trigger === "/" && !!query.command && !!commands.find(cmd => cmd.id === query.command)?.multiple;
  /** Remove the command token, and its line when it was the whole line. */
  function removeToken(input: ComposerInputHandle, range: ComposerRange, line = true) {
    const token = menuToken ?? range;
    const wholeLine = line && text[token.start - 1] === "\n" && (token.end === text.length || text[token.end] === "\n");
    return replace(input, wholeLine ? { ...token, start: token.start - 1 } : token, "");
  }
  /** `continuing` keeps the caret where the token was, for prose to follow. */
  function dismissToken(continuing = false) {
    if (checklist && query && inputRef.current?.text === text) {
      removeToken(inputRef.current, query, !continuing);
    } else if (menuToken && !query?.command && !query?.query && inputRef.current?.text === text) {
      replace(inputRef.current, menuToken, "");
    } else if (query?.trigger === "/" && text[query.start] === "/" && !literals.includes(query.start)) {
      setLiterals([...literals, query.start]);
    }
    dismiss();
  }
  const key = queryKey(query);
  const enabled = rows.filter(row => !row.disabled);
  // While it is checked the star is disabled and nothing else is active;
  // once verified it is active again. Arrow keys choose something else.
  const waiting = revalidating?.key === key ? rows.find(row => row.id === revalidating.id) : undefined;
  const active = waiting ? (waiting.disabled ? undefined : waiting)
    : (highlight?.key === key ? enabled.find(row => row.id === highlight.id) : undefined)
    // The current MODEL row keeps the initial highlight; a current star is
    // the fallback, so stars above it never move where navigation starts.
    ?? (query?.command && !query.query.trim()
      ? enabled.find(row => row.argument?.current && !row.argument.preset) ?? enabled.find(row => row.argument?.current)
      : undefined)
    ?? (requirePick ? undefined : enabled[0]);
  // A single unknown argument is likely a typo. Keep it pending until
  // explicitly dismissed; unmatched multi-word prose stays sendable.
  const pending = !!visible && query.trigger === "/" && (!!active || (rows.length > 0 && !requirePick)
    || (!!query.command && /^\S+$/u.test(query.query.trim()))
    || ((query.command === "computer" || query.command === "browser") && !query.query.trim()));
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
  // Like the header tag menu, refresh the agent's tags as the list opens.
  const tagging = query?.command === "tag" && !!context.conversation?.tags && context.settled;
  const tagsLoaded = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!tagging) { tagsLoaded.current = undefined; return; }
    if (tagsLoaded.current === context.scope) return;
    tagsLoaded.current = context.scope;
    openTags?.();
  }, [tagging, context.scope, openTags]);
  // Space on an empty checklist filter means “done”: the prose continues.
  const finished = checklist && !query.query && /[ \t]{2}$/u.test(text.slice(query.start, query.end));
  useLayoutEffect(() => { if (finished) dismissToken(true); }, [finished]);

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
    // Checked BEFORE the token is replaced: a star whose catalog evidence
    // expired is revalidated while the command stays typed and listed.
    if (argument?.preset && latest.current.actions.presetReady?.(argument.value) === false) {
      setRevalidating({ key, id: rowId });
      return;
    }
    const { start, end } = query;
    const drill = !argument && !!command.arguments && !command.optionalArgument;
    // Toggling a checklist choice keeps its list open with the filter cleared.
    const toggle = !!command.multiple && argument?.checked !== undefined;
    let replacement = "";
    let target: number | undefined;
    if (drill || toggle) replacement = `/${command.id} `;
    if (query.trigger === "$" && argument) {
      const skill = insertSkillReference(text, start, end, argument.label);
      target = skill.selectionStart;
      replacement = skill.text.slice(start, skill.text.length - (text.length - end));
    } else if (command.id === "reference" && argument) {
      replacement = `web:${argument.value}${/^\s/u.test(text.slice(end)) ? "" : " "}`;
    }
    // Remove the separator only for a whole command line, never inline prose.
    const next = replacement ? replace(input, { start, end }, replacement, target) : removeToken(input, { start, end });
    dismiss();
    if (drill || toggle) {
      setMenu(menu);
      setEditing({ text: next, scope: context.scope, localLine: start });
      // Keep the toggled choice active for another toggle or arrow key.
      if (toggle) setHighlight({ key: queryKey({ ...query, end: start + replacement.length, query: "" }), id: rowId });
      else return;
    }
    // A current star may only match inherited values; applying it still
    // authors them, and the route refuses one that is already authored.
    if (query.trigger !== "$" && !(argument?.current && !argument.preset && !query.query.trim())) command.execute(latest.current.actions, argument);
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
      // Tab must not dismiss the typed command while its star is checked.
      if (!event.shiftKey && waiting) return true;
      dismissToken();
      return false;
    }
    // Backspace naturally returns to the command list by deleting the space.
    if (event.key === "Escape") { dismissToken(); return true; }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const step = event.key === "ArrowDown" ? 1 : -1;
      const index = active ? enabled.indexOf(active) : step > 0 ? -1 : 0;
      const next = enabled[(index + step + enabled.length) % enabled.length];
      if (next) { setRevalidating(undefined); setHighlight({ key, id: next.id }); }
      return true;
    }
    if (event.key !== "Enter" || event.shiftKey && !(event.ctrlKey || event.metaKey)) return false;
    if (event.ctrlKey || event.metaKey) return pending;
    return event.repeat ? pending || !!active : confirmEnter();
  }
  // A star being checked stays the visible highlight even while disabled.
  const shown = active ?? waiting;
  const activeIndex = shown ? rows.indexOf(shown) : -1;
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
    const length = input.text.length;
    const next = input.replaceRange({ start: pos, end: pos }, "/");
    // The rich editor may have inserted a separator before the slash.
    const start = next[pos] === "/" ? pos : input.getSelection().end - 1;
    if (next[start] !== "/") return input.element;
    const caret = { start: start + 1, end: start + 1 };
    input.setSelection(caret);
    const trailing = next.length - caret.end > length - pos;
    setMenu({ start, from: pos, trailing });
    setEditing({ text: next, scope: context.scope, localLine: start });
    return input.element;
  };
  return { pending, dismiss, openMenu, localEdit, confirmEnter, onKeyDown, setComposing, aria,
    popover: visible && <ComposerTriggerPopover id={id} query={query} rows={rows} active={activeIndex} notice={notice}
      highlight={id => setHighlight({ key, id })} confirm={confirm} dismiss={dismissToken} hide={() => setEditing(undefined)} /> };
}

import { branchTitleProblem } from "./branches";
import type { ComposerRange } from "./composer-input";
import type { IconName } from "./components/Icon";
import type { ModelSelectorOption } from "./components/model-catalog";
import type { RunPresetRow } from "./components/run-presets";
import { inMarkdownLiteral } from "./conversation-references";
import { detectSkillQuery, rankSkills } from "./skill-discovery";
import { relativeTime } from "./components/time";
import type { SkillInfo, TagColor, TagSummary } from "./types";

export type CommandId = "model" | "effort" | "window" | "context" | "reset" | "compact" | "stop" | "new" | "skill" | "reference"
  | "voice" | "attach" | "browser" | "computer" | "copy-ref" | "rename" | "schedule" | "project" | "tag" | "fork";
type Trigger = "/" | "$" | "@";
type Availability = "enabled" | "hidden" | { readonly disabled: string };
export interface CommandContext {
  /** Agent process, selection and active run identity. Never reuse across scopes. */
  readonly scope: string;
  readonly settled: boolean;
  readonly running: boolean;
  readonly canCreate: boolean;
  readonly voiceBusy: boolean;
  readonly canUpload: boolean;
  readonly recordingBlocked?: string;
  readonly browser?: { readonly auto: boolean; readonly chrome: boolean; readonly queueOff: boolean };
  readonly computer?: { readonly state: "on" | "off" | "default"; readonly automatic: boolean; readonly problem?: string };
  /**
   * `project: false` in a branch: it follows its parent's project. `branch` is
   * absent wherever the conversation menu offers no branch (a branch, an
   * automation or an archive); `empty` means no turn has completed yet.
   * `tags` mirrors the header tag control: offered for a persisted conversation.
   */
  readonly conversation?: { readonly schedule: boolean; readonly project?: boolean; readonly tags?: boolean; readonly branch?: "ready" | "empty" | "creating" };
  /** The agent's tags and whether each is applied to this conversation. */
  readonly tags?: { readonly items: readonly TagChoice[]; readonly loading: boolean };
  readonly hasContext: boolean;
  readonly canCompact: boolean;
  readonly compacting: boolean;
  readonly hasSettings: boolean;
  readonly hasOverride: boolean;
  readonly models: readonly ModelSelectorOption[];
  /** Starred presets, offered first by `/model`. Absent on an older server. */
  readonly presets?: readonly RunPresetRow[];
  readonly model: string;
  readonly effort: string;
  readonly context1M?: boolean | null;
  readonly overriddenEffort?: string;
  readonly overriddenWindow?: boolean | null;
  readonly catalogStates: readonly string[];
  readonly skills: readonly SkillInfo[];
  readonly references: readonly { readonly id: string; readonly title: string; readonly agent: string; readonly updatedAt?: string }[];
}

type TagChoice = Pick<TagSummary, "id" | "name" | "color"> & { readonly applied: boolean };
export interface CommandArgument {
  readonly value: string;
  readonly label: string;
  readonly detail: string;
  readonly current?: boolean;
  /** A checklist choice: whether it is on. Picking it toggles it. */
  readonly checked?: boolean;
  readonly color?: TagColor;
  readonly icon?: IconName;
  readonly disabled?: string;
  readonly reset?: string;
  readonly availability?: SkillInfo["availability"];
  /** A starred preset: `value` is its preset id, never a model id. */
  readonly preset?: true;
}
export interface ConversationActions {
  readonly copyFeedback?: "Copied" | "Copy failed" | null;
  copyReference(): void;
  rename(): void;
  schedule(): void;
  project(): void;
}
interface TagActions {
  /** Apply or remove a tag on the current conversation. */
  toggle(tagId: string, checked: boolean): void;
  /** Open the tag creation sheet for the current conversation. */
  create(): void;
}
export interface CommandActions {
  voice(): void;
  attach(): void;
  browser(value: "auto" | "off"): void;
  computer(value: "on" | "off" | "auto"): void;
  conversation?: ConversationActions;
  tags?: TagActions;
  /** The conversation menu's branch action, with an optional title. */
  fork?(title?: string): void;
  /** Answers false when a star was refused (nothing changed). */
  route(id: "model" | "effort" | "window" | "reset" | "preset", choice?: CommandArgument): boolean | void;
  /**
   * Whether a starred preset can be applied now. False keeps the typed
   * command and the list open (its catalog evidence is being revalidated).
   */
  presetReady?(presetId: string): boolean;
  context(): void;
  compact(): void;
  stop(): void;
  create(): void;
  browse(): void;
}
interface Definition {
  readonly group: "settings" | "run" | "compose" | "access" | "conversation";
  readonly id: CommandId;
  readonly label: string;
  readonly aliases: readonly string[];
  readonly icon: IconName;
  readonly syntax: string;
  readonly triggers: readonly Trigger[];
  readonly surfaces: readonly ("composer" | "palette")[];
  /** The bare command runs at once; text typed after it is its argument. */
  readonly optionalArgument?: boolean;
  /** A checklist: toggling a choice keeps the argument list open for more. */
  readonly multiple?: boolean;
  availability(context: CommandContext): Availability;
  arguments?(context: CommandContext, query: string): readonly CommandArgument[];
  execute(actions: CommandActions, choice?: CommandArgument): void;
}

const normalize = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
function score(text: string, query: string): number {
  const value = normalize(text);
  if (!query || value === query) return 0;
  if (value.startsWith(query)) return 1;
  if (value.split(/[^\p{L}\p{N}]+/u).some(word => word.startsWith(query))) return 2;
  if (value.includes(query)) return 3;
  let cursor = 0;
  for (const letter of query) {
    const next = value.indexOf(letter, cursor);
    if (next === -1) return Infinity;
    cursor = next + letter.length;
  }
  return 4;
}

/** Stable sort keeps catalog order within each tier. Never synthesize IDs. */
function ranked<T>(items: readonly T[], query: string, fields: (item: T) => string[]) {
  const key = normalize(query);
  if (!key) return items;
  return items.map(item => ({ item, rank: Math.min(...fields(item).map(field => score(field, key))) }))
    .filter(match => Number.isFinite(match.rank)).sort((a, b) => a.rank - b.rank).map(match => match.item);
}

const selected = (ctx: CommandContext) => ctx.models.find(row => row.id === ctx.model);
const duringRun = { disabled: "Available after this response" };
const idle = (ctx: CommandContext): Availability => ctx.running ? duringRun
  : ctx.compacting ? { disabled: "Available after compaction" } : "enabled";
const route = (ctx: CommandContext): Availability => !ctx.hasSettings ? "hidden" : idle(ctx);

function presetArguments(ctx: CommandContext, query: string): CommandArgument[] {
  return ranked(ctx.presets ?? [], query, row => [row.name, row.preset.model, row.detail, row.preset.effort ?? ""]).map(row => ({
    value: row.id, label: row.name, current: row.current, disabled: row.problem, preset: true,
    detail: `Starred · ${row.detail}`,
  }));
}
function modelArguments(ctx: CommandContext, query: string): CommandArgument[] {
  // Stars first: one choice that sets model, effort and window together.
  return [...presetArguments(ctx, query), ...modelRowArguments(ctx, query)];
}
function modelRowArguments(ctx: CommandContext, query: string): CommandArgument[] {
  return ranked(ctx.models, query, row => [row.name, row.id, row.providerLabel ?? "", row.provider ?? ""]).map(row => {
    const resets = [];
    if (ctx.overriddenEffort && !row.efforts.some(item => item.id === ctx.overriddenEffort)) resets.push("effort");
    if (ctx.overriddenWindow != null && !row.supportsContext1M) resets.push("context window");
    const reset = resets.length ? `Resets ${resets.join(" and ")}` : undefined;
    return {
      value: row.id, label: row.name, current: row.id === ctx.model, disabled: row.unavailableReason, reset,
      detail: [row.providerLabel, row.description ?? row.id].filter(Boolean).join(" · "),
    };
  });
}
function effortArguments(ctx: CommandContext, query: string): CommandArgument[] {
  const model = selected(ctx);
  if (!model) return [];
  // The suffix of “Default · …” is explanatory, not an alias for an explicit grade.
  const choices = ranked(model.efforts, query, row => [row.id ? row.name : "Default", row.id]);
  return choices.map(row => ({
    value: row.id, label: row.name, detail: !row.id || choices.length === 1 ? model.name : "", current: row.id === ctx.effort,
  }));
}
function referenceIdPrefix(query: string) {
  const key = normalize(query);
  if (key.startsWith("web:")) return key.slice(4);
  return /^[\da-f]{8}/u.test(key) ? key : undefined;
}
function referenceArguments(ctx: CommandContext, query: string): CommandArgument[] {
  const prefix = referenceIdPrefix(query);
  const matches = prefix !== undefined
    ? ctx.references.filter(row => row.id.toLowerCase().startsWith(prefix))
    : ranked(ctx.references, query, row => [row.title]);
  return matches.slice(0, 40)
    .map(row => ({
      value: row.id, label: row.title || `Conversation ${row.id.slice(0, 8)}`,
      detail: row.updatedAt ? `${row.agent} · ${relativeTime(row.updatedAt)}` : row.agent,
    }));
}

const upload = (ctx: CommandContext): Availability => !ctx.canUpload ? { disabled: "Uploads aren't available in this conversation" }
  : ctx.voiceBusy ? { disabled: "Finish recording first" } : "enabled";
const conversation = (ctx: CommandContext): Availability => ctx.conversation ? "enabled" : { disabled: "Available after the first message" };

// Access choices accept only a literal value or prefix. Fuzzy matches must
// never turn a misspelt Off into a grant, or a disabled On into another mode.
function browserArguments({ browser }: CommandContext, query: string): CommandArgument[] {
  if (!browser) return [];
  return [
    { value: "auto", label: "Auto", current: browser.auto, detail: browser.chrome
      ? "The agent can browse when needed. Connected Chrome can use your sign‑ins."
      : "The agent can browse when needed, without your sign‑ins." },
    { value: "off", label: "Off", current: !browser.auto, detail: browser.queueOff
      ? "Stops the agent's browsing now and blocks it for queued and new messages."
      : "Stops the agent's browsing now and blocks it for new messages." },
  ].filter(row => row.value.startsWith(normalize(query)));
}
function computerArguments({ computer }: CommandContext, query: string): CommandArgument[] {
  if (!computer) return [];
  const { state, automatic, problem } = computer;
  const items: CommandArgument[] = [
    { value: "on", label: "On · Use Computer", current: state === "on", disabled: problem,
      detail: "The agent can see and control this desktop. You can't send while it's unavailable." },
    { value: "off", label: "Off", current: state === "off", detail: "Blocks desktop control for new messages. Doesn't stop the current response." },
  ];
  if (automatic) items.unshift({ value: "auto", label: "Auto", current: state === "default", disabled: problem,
    detail: "The agent can start desktop control when needed." });
  return items.filter(row => row.value.startsWith(normalize(query)));
}

// The argument is free text, not a filter: offer exactly what was typed.
function forkArguments(_: CommandContext, query: string): CommandArgument[] {
  const title = query.trim();
  if (!title) return [{ value: "", label: "Branch conversation", detail: "From the latest reply · type a title to name it" }];
  return [{ value: title, label: `Branch as “${title}”`, detail: "From the latest reply", disabled: branchTitleProblem(title) }];
}
// Tags filter by name and toggle in place. The final row creates a new tag.
function tagArguments(ctx: CommandContext, query: string): CommandArgument[] {
  const tags = ranked(ctx.tags?.items ?? [], query, tag => [tag.name]);
  return [
    ...tags.map(tag => ({ value: tag.id, label: tag.name, detail: "", checked: tag.applied, color: tag.color })),
    { value: "", label: "New tag…", detail: "Create a tag and add it to this conversation", icon: "new" as const },
  ];
}

const fork = (ctx: CommandContext): Availability => {
  if (!ctx.conversation) return conversation(ctx);
  const { branch } = ctx.conversation;
  return !branch ? "hidden" : branch === "empty" ? { disabled: "Available after the first reply" }
    : branch === "creating" ? { disabled: "Creating a branch…" } : "enabled";
};

const slash = { surfaces: ["composer"], triggers: ["/"], aliases: [] } as const;
export const newConversation: Definition = {
  ...slash, group: "conversation", id: "new", label: "New conversation", icon: "new", syntax: "Start a clean conversation", surfaces: ["composer", "palette"],
  availability: ctx => !ctx.canCreate ? { disabled: "Send or remove attachments, quote or recording first" } : idle(ctx),
  execute: actions => actions.create(),
};

export const renameConversation: Definition = {
  ...slash, group: "conversation", id: "rename", label: "Rename conversation", icon: "pencil", syntax: "Edit the title in the header", surfaces: ["composer", "palette"],
  availability: conversation, execute: actions => actions.conversation?.rename(),
};

export const commands: readonly Definition[] = [
  { ...slash, group: "settings", id: "model", label: "Choose model", aliases: ["route"], icon: "spark", syntax: "Type a name to filter, e.g. /model sonnet",
    availability: route, arguments: modelArguments, execute: (actions, arg) => actions.route(arg?.preset ? "preset" : "model", arg) },
  { ...slash, group: "settings", id: "effort", label: "Reasoning effort", aliases: ["thinking"], icon: "bulb", syntax: "Type a name to filter, e.g. /effort high",
    availability: ctx => route(ctx) !== "enabled" ? route(ctx) : selected(ctx)?.efforts.length ? "enabled" : { disabled: "Not supported by this model" },
    arguments: effortArguments, execute: (actions, arg) => actions.route("effort", arg) },
  { ...slash, group: "settings", id: "window", label: "Context window", icon: "expand", syntax: "Choose Standard or 1M",
    availability: ctx => !selected(ctx)?.supportsContext1M ? "hidden" : idle(ctx),
    arguments: (ctx, query) => ranked(["Standard", "1M"], query, label => [label]).map(label => ({
      label, value: label, detail: "", current: !!ctx.context1M === (label === "1M"),
    })), execute: (actions, arg) => actions.route("window", arg) },
  { ...slash, group: "settings", id: "reset", label: "Reset to agent default", icon: "restore", syntax: "Back to the agent's own settings",
    availability: ctx => ctx.hasOverride ? idle(ctx) : "hidden", execute: actions => actions.route("reset") },

  { ...slash, group: "run", id: "context", label: "Context usage", icon: "activity", syntax: "View tokens and cost",
    availability: ctx => ctx.hasContext ? "enabled" : "hidden", execute: actions => actions.context() },
  { ...slash, group: "run", id: "compact", label: "Compact context", icon: "refresh", syntax: "Summarize earlier turns",
    availability: ctx => ctx.canCompact ? idle(ctx) : "hidden", execute: actions => actions.compact() },
  { ...slash, group: "run", id: "stop", label: "Stop response", icon: "stop", syntax: "Cancel the current agent run",
    availability: ctx => !ctx.running ? "hidden" : ctx.voiceBusy ? { disabled: "Finish recording first" } : "enabled",
    execute: actions => actions.stop() },

  { ...slash, group: "compose", id: "attach", label: "Upload files", icon: "file", syntax: "Choose one or more files",
    availability: upload, execute: actions => actions.attach() },
  { ...slash, group: "compose", id: "voice", label: "Record audio", icon: "mic", syntax: "Start a voice note without sending",
    availability: ctx => upload(ctx) !== "enabled" ? upload(ctx) : ctx.recordingBlocked ? { disabled: ctx.recordingBlocked } : "enabled",
    execute: actions => actions.voice() },
  { ...slash, group: "compose", id: "skill", label: "Browse skills", icon: "book", syntax: "Or type $ and a skill name", triggers: ["/", "$"],
    availability: ctx => ctx.voiceBusy ? { disabled: "Finish recording first" } : "enabled",
    execute: actions => actions.browse() },
  { ...slash, group: "compose", id: "reference", label: "Reference conversation", icon: "threads", syntax: "Or type @ and a title", triggers: ["/", "@"],
    availability: () => "enabled", arguments: referenceArguments, execute: () => { /* insertion is the action */ } },

  { ...slash, group: "access", id: "browser", label: "Browser access", icon: "globe", syntax: "Choose Auto or Off for this chat",
    availability: ctx => ctx.browser ? "enabled" : "hidden", arguments: browserArguments,
    execute: (actions, arg) => { if (arg?.value === "auto" || arg?.value === "off") actions.browser(arg.value); } },
  { ...slash, group: "access", id: "computer", label: "Desktop control", icon: "desktop", syntax: "On, Auto or Off for new messages",
    availability: ctx => ctx.computer ? "enabled" : "hidden", arguments: computerArguments,
    execute: (actions, arg) => { if (arg?.value === "on" || arg?.value === "off" || arg?.value === "auto") actions.computer(arg.value); } },

  newConversation,
  { ...slash, group: "conversation", id: "fork", label: "Branch conversation", aliases: ["branch"], icon: "branch",
    syntax: "From the latest reply, e.g. /fork Plan B", optionalArgument: true, availability: fork, arguments: forkArguments,
    execute: (actions, arg) => actions.fork?.(arg?.value || undefined) },
  renameConversation,
  { ...slash, group: "conversation", id: "project", label: "Choose project", icon: "folder", syntax: "Add or move this conversation",
    availability: ctx => ctx.conversation?.project === false ? "hidden" : conversation(ctx), execute: actions => actions.conversation?.project() },
  { ...slash, group: "conversation", id: "tag", label: "Tags", aliases: ["tags"], icon: "tag", syntax: "Add or remove tags, e.g. /tag errands",
    multiple: true, availability: ctx => ctx.conversation?.tags ? "enabled" : "hidden", arguments: tagArguments,
    execute: (actions, arg) => {
      if (!arg || !actions.tags) return;
      if (arg.checked === undefined) actions.tags.create();
      else actions.tags.toggle(arg.value, !arg.checked);
    } },
  { ...slash, group: "conversation", id: "schedule", aliases: ["wake"], label: "Wake-up schedule", icon: "clock", syntax: "Set when this conversation wakes up",
    availability: ctx => ctx.conversation?.schedule === false ? "hidden" : conversation(ctx), execute: actions => actions.conversation?.schedule() },
  { ...slash, group: "conversation", id: "copy-ref", label: "Copy reference", icon: "copy", syntax: "Copy a reference to paste elsewhere",
    availability: conversation, execute: actions => actions.conversation?.copyReference() },
];

export interface ComposerQuery extends ComposerRange {
  readonly trigger: Trigger;
  readonly query: string;
  readonly command?: CommandId;
}

export function detectComposerQuery(text: string, range: ComposerRange, composing: boolean): ComposerQuery | null {
  if (composing || range.start !== range.end || range.end > text.length) return null;
  const end = range.end;
  const line = text.slice(end ? text.lastIndexOf("\n", end - 1) + 1 : 0, end);
  const slash = /^\/([\p{L}\p{N}_-]*)(?:[ \t]+(.*))?$/u.exec(line);
  if (slash) {
    const start = end - line.length;
    if (inMarkdownLiteral(text, start)) return null;
    const name = slash[1]!.toLowerCase();
    const match = commands.find(cmd => cmd.id === name || cmd.aliases.includes(name));
    if (slash[2] !== undefined && match?.arguments) return { start, end, trigger: "/", command: match.id, query: slash[2] };
    if (slash[2] === undefined) return { start, end, trigger: "/", query: name };
  }
  const skill = detectSkillQuery(text, end);
  if (skill && !inMarkdownLiteral(text, skill.offset)) return { start: skill.offset, end, trigger: "$", command: "skill", query: skill.query };
  const at = /(?:^|\s)@([^@\s]*)$/u.exec(line);
  if (!at) return null;
  const start = end - at[1]!.length - 1;
  return inMarkdownLiteral(text, start) ? null : { start, end, trigger: "@", command: "reference", query: at[1]! };
}

/**
 * A slash command token may start only at a word boundary: the start of the
 * text or a line, or after whitespace (like `@`). Never inside a word, URL,
 * path or fraction (`and/or`, `https://`, `src/a`, `1/2`) or Markdown code.
 */
export function slashBoundary(text: string, index: number): boolean {
  if (text[index] !== "/") return false;
  return (index === 0 || /\s/u.test(text[index - 1]!)) && !inMarkdownLiteral(text, index);
}

/**
 * Where a local edit typed one `/` into prose (mid-line) at a word boundary.
 * Only a single slash inserted at the caret, or replacing the selection the
 * edit started from, qualifies; deleting back to an existing slash, bulk
 * replacement and line starts (armed by their own line) do not.
 */
export function typedInlineSlash(previous: string, next: string, replaced: ComposerRange, caret: number): number | undefined {
  const start = caret - 1;
  if (start <= 0 || next[start] !== "/" || next[start - 1] === "\n") return undefined;
  const before = next.slice(0, start);
  const after = next.slice(caret);
  const inserted = previous.slice(0, start) === before && previous.slice(start) === after;
  const typedOver = replaced.start === start && replaced.end > start && previous.slice(0, start) === before
    && previous.slice(replaced.end) === after;
  return (inserted || typedOver) && slashBoundary(next, start) ? start : undefined;
}

export interface Suggestion {
  readonly command: Definition;
  readonly argument?: CommandArgument;
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly disabled?: string;
}
export interface Suggestions {
  readonly rows: readonly Suggestion[];
  readonly notice?: string;
  /** Show choices, but leave Enter to the editor until the user picks one. */
  readonly requirePick?: boolean;
}

export function suggestions(ctx: CommandContext, input: ComposerQuery): Suggestions {
  const available = (cmd: Definition) => ctx.settled ? cmd.availability(ctx) : { disabled: "Wait for the conversation to load" };
  if (!input.command) {
    const candidates = commands.filter(cmd => cmd.surfaces.includes("composer") && cmd.triggers.includes(input.trigger));
    // An exact disabled command must not fall through to a fuzzy match
    // (for example, /new also matches the letters in “Context window”).
    const exact = candidates.find(cmd => cmd.id === input.query || cmd.aliases.includes(input.query));
    const fields = (cmd: Definition) => [cmd.id, cmd.label, ...cmd.aliases];
    const matches = exact ? [exact] : ranked(candidates, input.query, fields);
    const rows = matches.flatMap(command => {
      const state = available(command);
      if (state === "hidden") return [];
      return [{ command, id: command.id, label: command.label, detail: command.syntax,
        disabled: state === "enabled" ? undefined : state.disabled }];
    });
    // A typed command prefix takes precedence over a label prefix, regardless
    // of the visual group order (e.g. /con means /context, not /window).
    if (!exact && input.query) {
      const tokenMatch = (cmd: Definition) => cmd.id.startsWith(input.query) || cmd.aliases.some(alias => alias.startsWith(input.query));
      rows.sort((a, b) => Number(tokenMatch(b.command)) - Number(tokenMatch(a.command)));
    }
    const notice = rows.find((row, i) => row.disabled && rows.some((other, j) => i !== j && other.disabled === row.disabled))?.disabled;
    // Keep a shared reason next to the rows it describes, not above unrelated actions.
    if (notice) rows.sort((a, b) => Number(a.disabled === notice) - Number(b.disabled === notice));
    const first = rows.find(row => !row.disabled);
    // Contains and subsequence hits can still be picked with arrows or a tap.
    return { rows, notice, requirePick: !!first && !fields(first.command).some(field => score(field, normalize(input.query)) <= 2) };
  }
  const command = commands.find(cmd => cmd.id === input.command && cmd.triggers.includes(input.trigger));
  if (!command) return { rows: [] };
  const state = available(command);
  const access = command.id === "browser" || command.id === "computer";
  if (state === "hidden" && access) return { rows: [], notice: "Access settings aren’t available here" };
  if (state === "hidden" && command.id === "fork") return { rows: [], notice: "Branching isn’t available in this conversation" };
  if (state === "hidden" && command.id === "tag") return { rows: [], notice: ctx.conversation
    ? "Tags aren’t available in this conversation" : "Available after the first message" };
  if (state === "hidden") return { rows: [], notice: command.id === "window"
    ? "This model doesn’t support a 1M context window" : "Model settings aren’t available for this agent" };
  if (command.id === "effort" && state !== "enabled" && !selected(ctx)?.efforts.length) {
    return { rows: [{ command, id: command.id, label: command.label, detail: command.syntax, disabled: state.disabled }] };
  }
  let args: readonly CommandArgument[] = input.trigger === "$"
    ? rankSkills(ctx.skills, input.query).map(skill => ({ value: skill.name, label: skill.reference!, detail: skill.description, availability: skill.availability }))
    : command.arguments?.(ctx, input.query) ?? [];
  const unsupportedEffort = command.id === "effort" && !args.length && state === "enabled";
  if (unsupportedEffort) args = effortArguments(ctx, "");
  const rows = args.map(argument => ({ command, argument, id: `${command.id}:${argument.value}`,
    label: argument.label, detail: argument.detail, disabled: state === "enabled" ? argument.disabled : state.disabled }));
  let notice = state === "enabled" ? undefined : state.disabled;
  if (access) {
    if (!notice && !rows.length) notice = `No access option matches “${input.query.trim()}”`;
    if (!notice && command.id === "computer") notice = ctx.computer?.problem
      ?? "Desktop control for new messages · resets when you reload";
    if (!notice) notice = "Browser access in this chat · resets when you reload";
    return { rows, notice, requirePick: rows.length > 1 || !input.query.trim() };
  }
  if (!notice && command.id === "model") {
    if (ctx.catalogStates.includes("loading")) notice = "Loading models…";
    else if (ctx.catalogStates.includes("error")) notice = "Some provider models couldn’t be loaded";
    else if (!rows.length && input.query.trim()) notice = `No model matches “${input.query.trim()}”`;
  }
  if (unsupportedEffort) notice = `No effort level matches “${input.query.trim()}”`;
  if (command.id === "tag") {
    const matched = rows.length > 1;
    if (!notice && !ctx.tags?.items.length) notice = ctx.tags?.loading ? "Loading tags…" : "No tags yet";
    else if (!notice && !matched) notice = `No tag matches “${input.query.trim()}”`;
    // Unmatched words after a space read as prose: leave Enter to the editor.
    return { rows, notice, requirePick: !matched && /\s/u.test(input.query.trim()) };
  }
  // Short prefixes like “@me” are common prose even if “Meeting notes”
  // is loaded. Accept exact matches or a meaningful title/ID prefix only.
  if (input.trigger === "@" && args[0]) {
    const prefix = referenceIdPrefix(input.query);
    const query = normalize(input.query);
    const title = normalize(args[0].label);
    const strong = prefix !== undefined ? prefix.length > 0
      : title === query || ([...query].length >= 3 && title.startsWith(query));
    return { rows, notice, requirePick: !strong };
  }
  return { rows, notice, requirePick: unsupportedEffort };
}

/** Re-resolve the exact offered ID, never an arbitrary typed argument. */
export function confirmedSuggestion(ctx: CommandContext, scope: string, input: ComposerQuery, id: string) {
  if (ctx.scope !== scope || !ctx.settled) return;
  return suggestions(ctx, input).rows.find(row => row.id === id && !row.disabled);
}

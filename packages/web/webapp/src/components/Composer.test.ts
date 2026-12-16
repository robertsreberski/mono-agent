import { describe, expect, it, vi } from "vitest";
import { commands, confirmedSuggestion, detectComposerQuery, slashBoundary, suggestions, typedInlineSlash, type CommandActions, type CommandContext } from "../composer-commands";
import { canUndoRoute } from "./composer-routes";

const efforts = ["Default", "Extra high", "High"].map((name, i) => ({ name, id: ["", "xhigh", "high"][i]! }));
const models = ["Reason", "Sonnet", "Són", "Other Sonnet", "Standard"].map((name, i) => ({
  id: `vendor:${i}`, name, efforts: i ? [] : efforts, supportsContext1M: i ? undefined : true as const,
}));
const ctx: CommandContext = {
  scope: "scope", settled: true, running: false, canCreate: true, voiceBusy: false, canUpload: true, hasContext: true,
  canCompact: true, compacting: false, hasSettings: true, hasOverride: true, models, model: "vendor:0",
  effort: "xhigh", overriddenEffort: "xhigh", overriddenWindow: false, catalogStates: [], skills: [], references: [],
};
const detect = (text: string) => detectComposerQuery(text, { start: text.length, end: text.length }, false);
const show = (text: string, patch: Partial<CommandContext> = {}) => suggestions({ ...ctx, ...patch }, detect(text)!);

describe("composer registry", () => {
  it.each(["email@host", "https://example.test/", "word /model", "`@text", "```\n/new", "    @item", "`code $skill"])("ignores %s", text => {
    expect(detect(text)).toBeNull();
  });
  it("starts a slash token only at a word boundary outside Markdown code", () => {
    const at = (text: string) => slashBoundary(text, text.lastIndexOf("/"));
    for (const text of ["/", "Note\n/", "please summarise /", "tab\t/", "a (b) /"]) expect(at(text)).toBe(true);
    for (const text of ["and/", "https:/", "https://", "src/a/", "1/", "word/", "`code /", "```\nfence /"]) {
      expect(at(text)).toBe(false);
    }
    expect(slashBoundary("[see /docs](https://example.test)", 5)).toBe(false);
    expect(slashBoundary("a b", 1)).toBe(false);
  });
  it("arms only a single slash typed into prose at a word boundary", () => {
    const typed = (previous: string, next: string, caret: number, replaced = { start: caret - 1, end: caret - 1 }) =>
      typedInlineSlash(previous, next, replaced, caret);
    expect(typed("please summarise ", "please summarise /", 18)).toBe(17);
    expect(typed("see  later", "see / later", 5)).toBe(4);
    // A stale selection still recognizes an exact single-character insertion.
    expect(typed("see ", "see /", 5, { start: 0, end: 0 })).toBe(4);
    // Typing over a selection.
    expect(typed("see that", "see /", 5, { start: 4, end: 8 })).toBe(4);
    // Line starts are armed by their own line, not as inline prose.
    expect(typed("", "/", 1)).toBeUndefined();
    expect(typed("Plan\n", "Plan\n/", 6)).toBeUndefined();
    for (const [previous, next] of [["and", "and/"], ["https:", "https:/"], ["https:/", "https://"], ["src/a", "src/a/"], ["1", "1/"]]) {
      expect(typed(previous!, next!, next!.length)).toBeUndefined();
    }
    expect(typed("run `ls ", "run `ls /", 9)).toBeUndefined();
    // Deleting back to an existing slash, or a bulk edit, never arms one.
    expect(typed("see /x", "see /", 5, { start: 5, end: 5 })).toBeUndefined();
    expect(typed("", "see /", 5, { start: 0, end: 0 })).toBeUndefined();
    expect(typed("see ", "see //", 6)).toBeUndefined();
  });
  it("matches an inline command token scoped to its own slash", () => {
    const prose = "please summarise /comp";
    expect(detect(prose)).toBeNull();
    const start = prose.indexOf("/");
    const token = prose.slice(start);
    expect(detectComposerQuery(token, { start: token.length, end: token.length }, false)).toMatchObject({ trigger: "/", query: "comp", start: 0 });
    expect(show(token).rows[0]?.id).toBe("compact");
    expect(show("/model son").rows[0]?.label).toBe("Són");
    expect(detect("/tmp")).toMatchObject({ query: "tmp" });
    expect(show("/tmp").rows).toEqual([]);
  });
  it("requires a collapsed, committed caret and recognizes a new logical line", () => {
    expect(detectComposerQuery("/", { start: 0, end: 1 }, false)).toBeNull();
    expect(detectComposerQuery("/", { start: 1, end: 1 }, true)).toBeNull();
    expect(detect("Discuss\n/model son")).toMatchObject({ command: "model", start: 8, query: "son" });
  });
  it("ranks canonical choices, previews resets, and never accepts arbitrary IDs", () => {
    expect(show("/model son").rows.map(row => row.label)).toEqual(["Són", "Sonnet", "Other Sonnet", "Reason"]);
    expect(show("/model son").rows[0]?.argument?.reset).toBe("Resets effort and context window");
    expect(show("/model vendor").rows.map(row => row.label)).toEqual(models.map(row => row.name));
    expect(show("/model xxx")).toMatchObject({ rows: [], notice: "No model matches “xxx”" });
    expect(show("/effort hi").rows.map(row => row.label)).toEqual(["High", "Extra high"]);
    expect(show("/effort unknown")).toMatchObject({ notice: "No effort level matches “unknown”", rows: expect.any(Array) });
    expect(show("/effort hi", { model: "vendor:1" }).rows[0]?.disabled).toBe("Not supported by this model");
    expect(show("/window 1M", { model: "vendor:1" })).toMatchObject({ rows: [], notice: "This model doesn’t support a 1M context window" });
    expect(show("/model son", { hasSettings: false }).notice).toBe("Model settings aren’t available for this agent");
  });
  it("uses titles for @ prose and only explicit prefixes for conversation IDs", () => {
    const references = [{ id: "10abcdee-1111-4000-8000-111111111111", title: "Meeting notes", agent: "Garden" }];
    const pick = (query: string) => show(`@${query}`, { references });
    expect(detect("ping @alice and bob")).toBeNull();
    expect(detect("@alice ")).toBeNull();
    for (const word of ["10", "web", "11111111", "web:abcdee"]) expect(pick(word).rows).toHaveLength(0);
    for (const prefix of ["10abcdee", "web:10", "meet"]) {
      expect(pick(prefix).rows[0]?.label).toBe("Meeting notes");
      expect(pick(prefix).requirePick).toBe(false);
    }
    for (const weak of ["me", "notes", "eet", "mtng"]) expect(pick(weak).requirePick).toBe(true);
    expect(show("@go", { references: [{ ...references[0]!, title: "Go" }] }).requirePick).toBe(false);
  });
  it("ranks command and alias prefixes before label matches without losing registry order", () => {
    const access = { conversation: { schedule: true }, computer: { state: "default" as const, automatic: true } };
    const ids = (query: string) => show(query, access).rows.map(row => row.id);
    expect(ids("/co").slice(0, 4)).toEqual(["context", "compact", "computer", "copy-ref"]);
    expect(ids("/re").slice(0, 4)).toEqual(["reset", "reference", "rename", "effort"]);
    expect(ids("/TH")[0]).toBe("effort");
    expect(ids("/wa")[0]).toBe("schedule");
    for (const prefix of ["/con", "/cont", "/conte", "/contex"]) expect(ids(prefix).slice(0, 2)).toEqual(["context", "window"]);
  });
  it("does not implicitly pick a fuzzy slash command", () => {
    expect(show("/no").requirePick).toBe(true);
    expect(show("/new").requirePick).toBe(false);
    expect(show("/conv").requirePick).toBe(false);
  });
  it("groups commands and moves shared unavailability reasons behind usable actions", () => {
    expect(commands.map(command => command.id)).toEqual([
      "model", "effort", "window", "reset", "context", "compact", "stop", "attach", "voice", "skill", "reference",
      "browser", "computer", "new", "fork", "rename", "project", "schedule", "copy-ref",
    ]);
    const fresh = show("/");
    expect(fresh.notice).toBe("Available after the first message");
    expect(fresh.rows.slice(-5).map(row => row.id)).toEqual(["fork", "rename", "project", "schedule", "copy-ref"]);
    const running = show("/", { running: true, conversation: { schedule: true } });
    expect(running.rows[0]?.id).toBe("context");
    expect(running.rows.slice(-6).map(row => row.id)).toEqual(["model", "effort", "window", "reset", "compact", "new"]);
    expect(running.rows.slice(0, -6).every(row => !row.disabled)).toBe(true);
  });
  it("guards the composer independently of palette availability", () => {
    expect(commands.filter(row => row.surfaces.includes("palette")).map(row => row.id)).toEqual(["new", "rename"]);
    const { rows: running, notice } = show("/", { running: true });
    expect(notice).toBe("Available after this response");
    expect(show("/model", { running: true }).notice).toBeUndefined();
    for (const id of ["model", "effort", "new", "window", "reset", "compact"]) {
      expect(running.find(row => row.id === id)?.disabled).toBe("Available after this response");
    }
    expect(show("/stop", { running: true, voiceBusy: true }).rows[0]?.disabled).toBeTruthy();
    expect(show("/stop").rows).toEqual([]);
    expect(show("/new", { canCreate: false }).rows).toMatchObject([{ id: "new", disabled: "Send or remove attachments, quote or recording first" }]);
  });
  it.each(["voice", "attach"])("revalidates /%s against capture and upload eligibility", id => {
    const token = `/${id}`;
    expect(confirmedSuggestion(ctx, ctx.scope, detect(token)!, id)).toBeDefined();
    for (const patch of [{ canUpload: false }, { voiceBusy: true }]) {
      expect(show(token, patch).rows[0]?.disabled).toBeTruthy();
      expect(confirmedSuggestion({ ...ctx, ...patch }, ctx.scope, detect(token)!, id)).toBeUndefined();
    }
    const blocked = { recordingBlocked: "No room for audio" };
    expect(show(token, blocked).rows[0]?.disabled).toBe(id === "voice" ? blocked.recordingBlocked : undefined);
  });
  it.each(["copy-ref", "rename", "project", "schedule", "wake"])("requires an active conversation for /%s", name => {
    const id = name === "wake" ? "schedule" : name;
    const input = detect(`/${name}`)!;
    const eligible = { ...ctx, conversation: { schedule: true } };
    expect(confirmedSuggestion(eligible, ctx.scope, input, id)?.command.id).toBe(id);
    expect(confirmedSuggestion(eligible, "another", input, id)).toBeUndefined();
    expect(confirmedSuggestion(ctx, ctx.scope, input, id)).toBeUndefined();
    expect(suggestions(ctx, input).rows[0]?.disabled).toBe("Available after the first message");
    if (id === "schedule") expect(show(`/${name}`, { conversation: { schedule: false } }).rows).toEqual([]);
  });
  describe("/fork", () => {
    const ready = { conversation: { schedule: true, branch: "ready" as const } };
    const pick = (text: string, patch: Partial<CommandContext> = ready) => {
      const input = detect(text)!;
      const row = suggestions({ ...ctx, ...patch }, input).rows[0];
      return row && confirmedSuggestion({ ...ctx, ...patch }, ctx.scope, input, row.id);
    };
    it("runs bare, or names the branch with the trimmed text typed after it", () => {
      expect(show("/fork", ready).rows).toMatchObject([{ id: "fork", label: "Branch conversation", detail: "From the latest reply, e.g. /fork Plan B" }]);
      expect(show("/branch", ready).rows.map(row => row.id)).toEqual(["fork"]);
      expect(show("/fo", ready).rows[0]?.id).toBe("fork");
      expect(commands.find(row => row.id === "fork")).toMatchObject({ optionalArgument: true, surfaces: ["composer"] });
      expect(detect("Plan\n/fork  Plan B ")).toMatchObject({ command: "fork", query: "Plan B " });
      expect(pick("/fork  Plan B ")).toMatchObject({ id: "fork:Plan B", label: "Branch as “Plan B”", argument: { value: "Plan B" } });
      expect(pick("/fork ")).toMatchObject({ id: "fork:", label: "Branch conversation", argument: { value: "" } });
      const fork = vi.fn();
      const run = (text: string) => { const row = pick(text)!; row.command.execute({ fork } as unknown as CommandActions, row.argument); };
      run("/fork");
      run("/fork ");
      run("/fork Plan B");
      expect(fork.mock.calls).toEqual([[undefined], [undefined], ["Plan B"]]);
    });
    it("resolves aliases with an argument to the same command", () => {
      expect(detect("/branch Plan B")).toMatchObject({ command: "fork", query: "Plan B" });
      expect(detect("/BRANCH ")).toMatchObject({ command: "fork", query: "" });
      expect(pick("/branch  Plan B ")).toMatchObject({ id: "fork:Plan B", argument: { value: "Plan B" } });
      expect(detect("/thinking hi")).toMatchObject({ command: "effort", query: "hi" });
      expect(detect("/route son")).toMatchObject({ command: "model", query: "son" });
      // An alias of a command without arguments is still prose after a space.
      expect(detect("/wake at nine")).toBeNull();
    });
    it("validates the title as the server does", () => {
      const limit = "x".repeat(80);
      expect(pick(`/fork ${limit}`)?.argument?.value).toBe(limit);
      expect(pick(`/fork ${limit}y`)).toBeUndefined();
      expect(show(`/fork ${limit}y`, ready)).toMatchObject({ requirePick: false, rows: [{ disabled: "Titles can be up to 80 characters" }] });
      expect(show("/fork Plan \ud800", ready).rows[0]?.disabled).toBe("Remove unsupported characters");
      expect(show("/fork 🌱 Seedlings", ready).rows[0]?.disabled).toBeUndefined();
    });
    it("follows the conversation menu’s availability", () => {
      expect(show("/fork").rows[0]?.disabled).toBe("Available after the first message");
      expect(show("/fork", { conversation: { schedule: true, branch: "empty" } }).rows[0]?.disabled).toBe("Available after the first reply");
      expect(show("/fork", { conversation: { schedule: true, branch: "creating" } }).rows[0]?.disabled).toBe("Creating a branch…");
      for (const conversation of [{ schedule: true, project: false }, { schedule: false }]) {
        expect(show("/fork", { conversation }).rows).toEqual([]);
        expect(show("/", { conversation }).rows.some(row => row.id === "fork")).toBe(false);
        expect(show("/fork Plan B", { conversation })).toEqual({ rows: [], notice: "Branching isn’t available in this conversation" });
        expect(pick("/fork Plan B", { conversation })).toBeUndefined();
      }
      // A run in progress doesn't block the menu either; a branch carries settled turns only.
      expect(show("/fork", { ...ready, running: true }).rows[0]?.disabled).toBeUndefined();
      expect(pick("/fork", { ...ready, settled: false })).toBeUndefined();
      expect(confirmedSuggestion({ ...ctx, ...ready }, "stale", detect("/fork")!, "fork")).toBeUndefined();
    });
  });
  it("only offers supported access values and rechecks them before execution", () => {
    const browser = { auto: false, chrome: true, queueOff: true };
    const computer = { state: "default" as const, automatic: true };
    const access = { ...ctx, browser, computer };
    for (const [query, id] of [["/browser of", "browser:off"], ["/browser au", "browser:auto"],
      ["/computer au", "computer:auto"], ["/computer on", "computer:on"], ["/computer off", "computer:off"]]) {
      const input = detect(query)!;
      expect(confirmedSuggestion(access, ctx.scope, input, id)).toMatchObject({ id });
      expect(confirmedSuggestion(ctx, ctx.scope, input, id)).toBeUndefined();
      expect(confirmedSuggestion(access, "stale", input, id)).toBeUndefined();
    }
    expect(show("/browser").rows).toEqual([]);
    expect(show("/computer").rows).toEqual([]);
    expect(show("/browser shared", access).rows).toEqual([]);
    expect(show("/computer o", access).requirePick).toBe(true);
    expect(show("/computer auto", { computer: { ...computer, automatic: false } }).rows).toEqual([]);
    expect(show("/browser off", access).rows[0]?.detail).toBe("Stops the agent's browsing now and blocks it for queued and new messages.");
    expect(show("/browser auto", access).rows[0]?.detail).toContain("sign‑ins");
    const problem = "Agent offline";
    const offline = { ...ctx, computer: { ...computer, problem } };
    expect(show("/computer", offline).rows[0]?.disabled).toBeUndefined();
    for (const reason of [problem, "Console disconnected", "Desktop control isn’t configured"]) {
      const unavailable = { ...access, computer: { ...computer, problem: reason } };
      expect(show("/computer ", unavailable)).toMatchObject({ notice: reason, rows: [
        { id: "computer:auto", disabled: reason }, { id: "computer:on", disabled: reason }, { id: "computer:off", disabled: undefined },
      ] });
      expect(confirmedSuggestion(unavailable, ctx.scope, detect("/computer off")!, "computer:off")).toBeDefined();
    }
    expect(confirmedSuggestion(offline, ctx.scope, detect("/computer on")!, "computer:on")).toBeUndefined();
    expect(show("/computer off", { computer: { ...computer, state: "on", problem } }).rows[0]?.disabled).toBeUndefined();
  });
  it("rejects stale selections, catalog removals, run starts and invalid undo snapshots", () => {
    const input = detect("/model son")!;
    const id = show("/model son").rows[0]!.id;
    const prior = { scope: ctx.scope, revision: 1, effectiveModel: ctx.model, previous: { model: ctx.model, effort: "high", context1M: false }, label: "Choice" };
    expect(confirmedSuggestion(ctx, ctx.scope, input, id)).toBeDefined();
    expect(canUndoRoute(ctx, prior, 1)).toBe(true);
    expect(canUndoRoute(ctx, prior, 2)).toBe(false);
    for (const patch of [{ scope: "next" }, { settled: false }, { running: true }, { models: [] }]) {
      const changed = { ...ctx, ...patch };
      expect(confirmedSuggestion(changed, ctx.scope, input, id)).toBeUndefined();
      expect(canUndoRoute(changed, prior, 1)).toBe(false);
    }
  });
});

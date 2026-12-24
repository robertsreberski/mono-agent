import { describe, expect, it } from "vitest";
import { parseSettingsV2PreviewInput, parseSettingsV2Snapshot, SETTINGS_V2_MAX_ROWS, type SettingsV2Row } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { SUBAGENT_ACCESS_LEVELS, SUBAGENT_NATIVE_TOOLS, type SubagentAccess } from "@mono-agent/contracts/subagent-presentation";
import {
  ACCESS_RANK, aliasProblem, approvedModels, effortChoice, MODELS_FIELD, modelUsage, profileIssues, profileView, profileViews, PROFILES_FIELD, subagentsReducer, table, tableEdit,
  type ApprovedModel, type ProfileView, type SubagentsAction, type SubagentsDraft,
} from "./subagent-draft";
import type { SettingsCatalog } from "./AgentSettingsField";
import { catalogEfforts } from "./model-source";

// Fictional inventory: two native models from the fixture catalog, two Antigravity models (one with a verified effort map,
// one unclassified) and one explicit-only Antigravity model.
const h = (n: number) => n.toString(16).padStart(64, "0");
const MODELS: Readonly<Record<"standard" | "deep" | "nova" | "plain" | "archive", SettingsV2Row>> = {
  standard: { handle: h(1), cells: { name: "standard", harness: "native", model: "morgan:standard" } },
  deep: { handle: h(2), cells: { name: "deep", harness: "native", model: "harbor:deep", context1M: true } },
  nova: { handle: h(3), cells: { name: "nova", harness: "antigravity-cli", model: "example-nova", label: "Example Nova", efforts: ["low=example-nova-low", "high=example-nova-high"] } },
  plain: { handle: h(4), cells: { name: "plain", harness: "antigravity-cli", model: "example-plain" } },
  archive: { handle: h(5), cells: { name: "archive", harness: "antigravity-cli", model: "example-archive", visibility: "explicit" } },
};
const MIXES = { none: [], native: ["standard", "deep"], agy: ["nova", "plain", "archive"], mixed: ["standard", "deep", "nova", "plain", "archive"] } as const;
type Mix = keyof typeof MIXES;
const nativeEfforts = (model: ApprovedModel) => model.model === "morgan:standard" ? ["low", "medium", "high"] : model.model === "harbor:deep" ? ["none", "low", "high"] : undefined;
const profile = (n: number, cells: Record<string, unknown>): SettingsV2Row => ({ handle: h(100 + n), cells: { name: `p${n}`, description: "A fictional profile.", promptPath: `prompts/p${n}.md`, ...cells } as SettingsV2Row["cells"] });
function draftOf(mix: Mix, profiles: readonly SettingsV2Row[]): SubagentsDraft {
  return { profiles: table(profiles, undefined), models: table(MIXES[mix].map((name) => MODELS[name]), undefined) };
}
const run = (draft: SubagentsDraft, ...actions: readonly SubagentsAction[]) => actions.reduce(subagentsReducer, draft);
/** What a profile may run: concrete targets, the "all" promise and its access. */
function grant(view: ProfileView) {
  return {
    targets: new Set(view.allowed.map((model) => `${model.harness}:${model.model}`)),
    all: view.all,
    access: ACCESS_RANK[view.access],
  };
}
type Grant = ReturnType<typeof grant>;

/** Check the same three grant bounds without formatting any diagnostics on success. */
function widening(was: Grant, now: Grant): string | undefined {
  for (const target of now.targets) {
    if (!was.targets.has(target)) return `targets [${[...now.targets]}] ⊄ [${[...was.targets]}]`;
  }
  if (!(now.access <= was.access)) return `access rank ${now.access} is not ≤ ${was.access}`;
  if (now.all && was.all !== true) return 'the "all models" grant was enabled';
  return undefined;
}
/** Every saved-cell combination the sheet must read: source mix × selection × default × effort × access. */
function* combinations() {
  for (const mix of Object.keys(MIXES) as Mix[]) {
    const names = MIXES[mix] as readonly string[];
    const native = names.find((name) => MODELS[name as keyof typeof MODELS].cells.harness === "native");
    const agy = names.find((name) => MODELS[name as keyof typeof MODELS].cells.harness === "antigravity-cli");
    const selections: readonly (["all", "all"] | ["list", readonly string[]] | ["empty", readonly string[] | undefined])[] = [["all", "all"], ["list", names.filter((_, i) => i % 2 === 0)], ["empty", []], ["empty", undefined]];
    for (const [selection, models] of selections) {
      for (const defaultAlias of [undefined, native, agy].filter((value, i, all) => i === 0 || (value !== undefined && all.indexOf(value) === i))) {
        for (const effort of [undefined, "high", "medium"]) {
          for (const access of SUBAGENT_ACCESS_LEVELS) {
            yield { mix, selection, cells: { ...(models === undefined ? {} : { models }), ...(defaultAlias === undefined ? {} : { default: defaultAlias }), ...(effort === undefined ? {} : { effort }), access } };
          }
        }
      }
    }
  }
}

describe("profile views", () => {
  it("reads every saved combination consistently: what it may use, its default and the problems to fix", () => {
    let count = 0;
    for (const { mix, cells } of combinations()) {
      count += 1;
      const draft = draftOf(mix, [profile(1, cells)]);
      const view = profileView(draft, 0);
      const inventory = approvedModels(draft.models);
      // "all" is every approved model except explicit-only ones; a list is exactly its approved names; omitted is empty.
      if (cells.models === "all") expect(view.allowed.map(({ name }) => name)).toEqual(inventory.filter((model) => !model.explicit).map(({ name }) => name));
      else expect(view.allowed.map(({ name }) => name)).toEqual(((cells.models ?? []) as readonly string[]).filter((name) => inventory.some((model) => model.name === name)));
      expect(view.access).toBe(cells.access);
      const issues = profileIssues(draft, view, nativeEfforts);
      const defaultProblem = issues.some((issue) => issue.cell === "default");
      expect(defaultProblem).toBe(cells.default !== undefined && !view.allowed.some((model) => model.name === cells.default));
      // An effort is flagged only against a default model whose levels are verified.
      const choice = effortChoice(view, nativeEfforts);
      expect(issues.some((issue) => issue.cell === "effort")).toBe(view.defaultModel !== undefined && view.effort !== undefined && choice.verified && !choice.options.includes(view.effort));
      // The parent's model is always native: overrides are only refused for an Antigravity default without a native model.
      expect(view.nativeReachable).toBe(view.defaultAlias === undefined || view.allowed.some((model) => model.harness === "native"));
    }
    expect(count).toBeGreaterThan(300);
  });

  it("offers efforts from the default model: verified Antigravity levels, catalog levels, or every level for the parent", () => {
    const draft = draftOf("mixed", [profile(1, { models: "all", default: "nova" }), profile(2, { models: "all", default: "plain" }), profile(3, { models: "all", default: "deep" }), profile(4, { models: "all" })]);
    const [nova, plain, deep, parent] = profileViews(draft);
    expect(effortChoice(nova!, nativeEfforts)).toEqual({ options: ["low", "high"], verified: true, basis: "verified" });
    expect(effortChoice(plain!, nativeEfforts)).toEqual({ options: [], verified: false, basis: "antigravity-unknown" });
    expect(effortChoice(deep!, nativeEfforts)).toEqual({ options: ["none", "low", "high"], verified: true, basis: "verified" });
    expect(effortChoice(parent!, nativeEfforts)).toMatchObject({ verified: false, basis: "parent" });
    expect(effortChoice(parent!, nativeEfforts).options).toContain("xhigh");
  });

  it("offers no effort for a native model without reasoning, keeps a saved one as a problem, and never calls an unlisted native model Antigravity", () => {
    // Fictional catalog: morgan:standard reasons, morgan:mini doesn't; harbor:custom isn't listed at all.
    const catalog = { options: [{ id: "morgan:standard", efforts: [{ id: "" }, { id: "low" }, { id: "high" }] }, { id: "morgan:mini", efforts: [{ id: "" }, { id: "none" }] }],
      nonReasoning: new Set(["morgan:mini"]) } as unknown as SettingsCatalog;
    const levels = catalogEfforts(catalog);
    const models = [MODELS.standard, { handle: h(6), cells: { name: "mini", harness: "native", model: "morgan:mini" } }, { handle: h(7), cells: { name: "custom", harness: "native", model: "harbor:custom" } }] as const;
    const draft: SubagentsDraft = { profiles: table([profile(1, { models: "all", default: "mini", effort: "none" }), profile(2, { models: "all", default: "custom" }), profile(3, { models: "all", default: "standard" })], undefined),
      models: table(models, undefined) };
    const [mini, custom, standard] = profileViews(draft);
    expect(effortChoice(mini!, levels)).toEqual({ options: [], verified: true, basis: "verified" });
    expect(profileIssues(draft, mini!, levels).map(({ cell, fix }) => [cell, fix])).toEqual([["effort", { type: "profile-effort", index: 0, value: null }]]);
    expect(effortChoice(custom!, levels)).toMatchObject({ verified: false, basis: "native-unknown" });
    expect(effortChoice(standard!, levels)).toEqual({ options: ["low", "high"], verified: true, basis: "verified" });
  });

  it("names who uses each approved model and who is only offered it by allowing all", () => {
    const draft = draftOf("mixed", [profile(1, { models: "all", default: "deep" }), profile(2, { models: ["nova", "archive"] }), profile(3, { models: [] })]);
    const usage = modelUsage(profileViews(draft));
    expect(usage.get("deep")).toEqual({ uses: ["p1"], offered: [] });
    expect(usage.get("nova")).toEqual({ uses: ["p2"], offered: ["p1"] });
    expect(usage.get("archive")).toEqual({ uses: ["p2"], offered: [] });
    expect(usage.get("standard")).toEqual({ uses: [], offered: ["p1"] });
  });
});

describe("the reducer never widens implicitly", () => {
  /** Every action that must not widen any profile. */
  const narrowing = (view: ProfileView, inventory: readonly ApprovedModel[]): readonly SubagentsAction[] => {
    return [
      ...view.listed.map((name): SubagentsAction => ({ type: "profile-model", index: 0, name, on: false })),
      ...inventory.map((model): SubagentsAction => ({ type: "model-remove", index: model.index })),
      { type: "profile-all-models", index: 0, on: false },
      { type: "profile-default", index: 0, value: "parent" },
      ...view.allowed.map((model): SubagentsAction => ({ type: "profile-default", index: 0, value: model.name })),
      { type: "profile-effort", index: 0, value: null }, { type: "profile-effort", index: 0, value: "low" },
      ...SUBAGENT_ACCESS_LEVELS.filter((level) => ACCESS_RANK[level] <= ACCESS_RANK[view.access]).map((value): SubagentsAction => ({ type: "profile-access", index: 0, value })),
      { type: "profile-clear-native", index: 0 },
      { type: "profile-cell", index: 0, key: "description", value: "Changed." },
      { type: "model-move", index: 0, delta: 1 }, { type: "model-context", index: 0, value: false },
      { type: "profile-add" },
    ];
  };

  function grantAndActions(draft: SubagentsDraft) {
    const inventory = approvedModels(draft.models);
    const view = profileView(draft, 0, inventory);
    return { grant: grant(view), actions: narrowing(view, inventory) };
  }

  // Partition the full matrix so a single test timeout does not cover every transition.
  const matrix = [...combinations()];
  const groups = new Map<string, typeof matrix>();
  for (const combination of matrix) {
    const key = `${combination.mix}/${combination.selection}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [combination]);
    else group.push(combination);
  }

  it("covers more than 300 saved combinations in the non-widening matrix", () => {
    const count = [...groups.values()].reduce((total, group) => total + group.length, 0);
    expect(count).toBeGreaterThan(300);
  });

  it.each([...groups])(
    "keeps every non-widening edit within the profile's grant, in every combination, including twice in a row (%s)",
    (_key, group) => {
      for (const { mix, cells } of group) {
        const check = (was: Grant, now: Grant, first: SubagentsAction, second?: SubagentsAction) => {
          const reason = widening(was, now);
          if (reason !== undefined) throw new Error(`${reason}\n${JSON.stringify({ mix, cells, first, second })}`);
        };
        const draft = draftOf(mix, [profile(1, cells), profile(2, { models: "all" })]);
        const initial = grantAndActions(draft);
        for (const first of initial.actions) {
          const once = subagentsReducer(draft, first);
          const next = grantAndActions(once);
          check(initial.grant, next.grant, first);
          for (const second of next.actions) {
            const twice = subagentsReducer(once, second);
            check(next.grant, grant(profileView(twice, 0)), first, second);
          }
        }
      }
    },
  );

  it("reverts a profile to exactly what is saved, and nothing else", () => {
    for (const { mix, cells } of combinations()) {
      const draft = draftOf(mix, [profile(1, cells), profile(2, { models: [] })]);
      const edited = run(draft, { type: "profile-all-models", index: 0, on: false }, { type: "profile-access", index: 0, value: "read-only" }, { type: "profile-model", index: 1, name: "nova", on: true });
      expect(run(edited, { type: "profile-revert", index: 0 }).profiles.rows).toEqual([draft.profiles.rows[0], edited.profiles.rows[1]]);
    }
  });

  it("widens only the profile a deliberate widening names", () => {
    for (const { mix, cells } of combinations()) {
      const draft = draftOf(mix, [profile(1, cells), profile(2, { models: ["standard"], access: "read-only" })]);
      const widening: readonly SubagentsAction[] = [{ type: "profile-all-models", index: 0, on: true },
        ...approvedModels(draft.models).map((model): SubagentsAction => ({ type: "profile-model", index: 0, name: model.name, on: true })),
        ...SUBAGENT_ACCESS_LEVELS.map((value): SubagentsAction => ({ type: "profile-access", index: 0, value }))];
      for (const action of widening) expect(subagentsReducer(draft, action).profiles.rows[1]).toEqual(draft.profiles.rows[1]);
    }
  });

  it("never turns an emptied list into all, and keeps a default that is no longer allowed as a visible problem", () => {
    const draft = draftOf("mixed", [profile(1, { models: ["nova"], default: "nova", effort: "high" })]);
    const emptied = run(draft, { type: "profile-model", index: 0, name: "nova", on: false });
    const view = profileView(emptied, 0);
    expect(view.cells.models).toEqual([]);
    expect(view.all).toBe(false);
    expect(view.defaultAlias).toBe("nova");
    expect(profileIssues(emptied, view, nativeEfforts).map(({ cell }) => cell)).toEqual(["default"]);
    // Removing the model from the inventory narrows lists the same way.
    const removed = run(draftOf("mixed", [profile(1, { models: ["nova", "standard"], default: "nova" })]), { type: "model-remove", index: 2 });
    expect(profileView(removed, 0).cells.models).toEqual(["standard"]);
    expect(profileView(removed, 0).defaultAlias).toBe("nova");
  });

  it("turns all models off to the empty list a saved profile without one has, and to exactly its saved list, explicit-only names included", () => {
    // Omitted means none (config semantics): all on then off is exactly what is saved, not a frozen copy of all.
    const omitted = draftOf("mixed", [profile(1, {})]);
    expect(run(omitted, { type: "profile-all-models", index: 0, on: true }, { type: "profile-all-models", index: 0, on: false })).toEqual(omitted);
    expect(profileView(omitted, 0).allowed).toEqual([]);
    const explicit = draftOf("mixed", [profile(1, { models: ["archive", "deep"] })]);
    const back = run(explicit, { type: "profile-all-models", index: 0, on: true }, { type: "profile-all-models", index: 0, on: false });
    expect(back).toEqual(explicit);
    expect(profileView(back, 0).allowed.map(({ name }) => name)).toEqual(["deep", "archive"]);
  });

  it("turns all models off to exactly what it may use now, or back to its saved list, and on again only when asked", () => {
    const fresh = run(draftOf("mixed", []), { type: "profile-add" });
    expect(profileView(fresh, 0).cells).toEqual({ models: "all", access: "read-only" });
    const off = run(fresh, { type: "profile-all-models", index: 0, on: false });
    expect(profileView(off, 0).listed).toEqual(["standard", "deep", "nova", "plain"]);
    const saved = draftOf("mixed", [profile(1, { models: ["deep"] })]);
    const back = run(saved, { type: "profile-all-models", index: 0, on: true }, { type: "profile-all-models", index: 0, on: false });
    expect(back.profiles.rows[0]!.cells).toEqual({});
    // Ticking with all on is no edit: the list shows only while it is off.
    expect(run(fresh, { type: "profile-model", index: 0, name: "nova", on: false })).toEqual(fresh);
  });

  it("follows a new model's rename in lists and defaults, but never takes a reserved, used or saved alias", () => {
    const base = run(draftOf("native", [profile(1, { models: [] })]), { type: "model-add", name: "fresh", target: { harness: "antigravity-cli", model: "example-fresh" } });
    const ticked = run(base, { type: "profile-model", index: 0, name: "fresh", on: true }, { type: "profile-default", index: 0, value: "fresh" });
    const renamed = run(ticked, { type: "model-rename", index: 2, name: "renamed" });
    expect(profileView(renamed, 0).cells).toMatchObject({ models: ["renamed"], default: "renamed" });
    for (const name of ["parent", "standard", "p1", "Bad Name", ""]) expect(run(ticked, { type: "model-rename", index: 2, name })).toBe(ticked);
    expect(run(ticked, { type: "model-rename", index: 0, name: "other" })).toBe(ticked);
    expect(run(ticked, { type: "model-add", name: "standard", target: { harness: "native", model: "morgan:mini" } })).toBe(ticked);
  });
});

describe("aliases never reattach a profile's saved grant to another model", () => {
  // Fictional: profile p1 is saved allowing just `a` (a native model) and defaulting to it.
  const saved = (): SubagentsDraft => ({ models: table([{ handle: h(1), cells: { name: "a", harness: "native", model: "morgan:standard" } }, MODELS.deep], undefined),
    profiles: table([profile(1, { models: ["a"], default: "a" }), profile(2, { models: "all" })], undefined) });
  const fresh = { harness: "antigravity-cli", model: "example-fresh" } as const;

  it("refuses, keystroke by keystroke, a rename that would match an alias the draft removed, and the restored profile never gets the new model", () => {
    const removed = run(saved(), { type: "profile-remove", index: 0 }, { type: "model-remove", index: 0 }, { type: "model-add", name: "fresh", target: fresh }, { type: "profile-restore", handle: h(101) });
    expect(profileView(removed, 0).name).toBe("p1");
    const index = approvedModels(removed.models).find((model) => model.name === "fresh")!.index;
    let draft = removed;
    for (const typed of ["a", "am", "amb", "ambe", "amber"]) {
      const next = subagentsReducer(draft, { type: "model-rename", index, name: typed });
      if (typed === "a") expect(next).toBe(draft);
      draft = next;
      const p1 = profileView(draft, 0);
      expect(p1.allowed.map(({ model }) => model)).not.toContain("example-fresh");
      expect(p1.defaultModel).toBeUndefined();
      expect(p1.cells).toMatchObject({ models: ["a"], default: "a" });
    }
    expect(approvedModels(draft.models).map(({ name }) => name)).toEqual(["deep", "amber"]);
    expect(aliasProblem("a", draft)).toBe("Another approved model already uses this alias.");
  });

  it("refuses to add a model under an alias that was saved or that a profile still names, removed or not", () => {
    const removed = run(saved(), { type: "profile-remove", index: 0 }, { type: "model-remove", index: 0 });
    expect(run(removed, { type: "model-add", name: "a", target: fresh })).toBe(removed);
    // A name a profile refers to though no model has it: the profile's dangling default stays a problem, never a new grant.
    const dangling: SubagentsDraft = { models: table([MODELS.deep], undefined), profiles: table([profile(1, { models: ["deep"], default: "ghost" })], undefined) };
    expect(run(dangling, { type: "model-add", name: "ghost", target: fresh })).toBe(dangling);
    expect(run(dangling, { type: "model-add", name: "spirit", target: fresh }).models.rows).toHaveLength(2);
  });
});

describe("what saving an approved model approves", () => {
  const novaAt = (draft: SubagentsDraft) => approvedModels(draft.models).find((model) => model.name === "nova")!;
  const draft = draftOf("mixed", []);
  const nova = novaAt(draft).index;

  it("is new when an Antigravity alias comes back on its base ID without the exact IDs its saved effort map approved", () => {
    expect(novaAt(draft).newTarget).toBe(false);
    const native = run(draft, { type: "model-target", index: nova, target: { harness: "native", model: "morgan:mini" } });
    expect(novaAt(native).newTarget).toBe(true);
    const back = run(native, { type: "model-target", index: nova, target: { harness: "antigravity-cli", model: "example-nova" } });
    expect(novaAt(back).model).toBe("example-nova");
    expect(novaAt(back).newTarget).toBe(true);
  });

  it("is new when the effort map under the same model ID approves other exact IDs, and not when it is the same map in another order", () => {
    const changed = run(draft, { type: "model-target", index: nova, target: { harness: "antigravity-cli", model: "example-nova", label: "Example Nova", efforts: ["low=example-nova-low", "high=example-nova-max"] } });
    expect(novaAt(changed).newTarget).toBe(true);
    const reordered = run(draft, { type: "model-target", index: nova, target: { harness: "antigravity-cli", model: "example-nova", label: "Example Nova", efforts: ["high=example-nova-high", "low=example-nova-low"] } });
    expect(novaAt(reordered).newTarget).toBe(false);
    // A native alias pointed away and back is the saved target again.
    const standard = approvedModels(draft.models).find((model) => model.name === "standard")!.index;
    const away = run(draft, { type: "model-target", index: standard, target: { harness: "native", model: "morgan:mini" } }, { type: "model-target", index: standard, target: { harness: "native", model: "morgan:standard" } });
    expect(approvedModels(away.models)[standard]!.newTarget).toBe(false);
  });
});

describe("the profile limit", () => {
  it("keeps Restore within the profile limit: a removed profile comes back only after another is removed", () => {
    const full = draftOf("none", Array.from({ length: SETTINGS_V2_MAX_ROWS }, (_, n) => profile(n, {})));
    const swapped = run(full, { type: "profile-remove", index: 3 }, { type: "profile-add" });
    expect(swapped.profiles.rows).toHaveLength(SETTINGS_V2_MAX_ROWS);
    expect(run(swapped, { type: "profile-restore", handle: h(103) })).toBe(swapped);
    expect(run(swapped, { type: "profile-remove", index: SETTINGS_V2_MAX_ROWS - 1 }, { type: "profile-restore", handle: h(103) }).profiles.rows[3]!.handle).toBe(h(103));
  });
});

describe("invalid drafts stay actionable", () => {
  it("fixes every flagged problem with its own edit, without widening", () => {
    let flagged = 0;
    for (const { mix, cells } of combinations()) {
      for (const extra of [{}, { "native.allowedTools": ["Read", "Edit", "Bash"] }, { "native.mcpServers": ["docs"] }]) {
        const draft = draftOf(mix, [profile(1, { ...cells, ...extra })]);
        for (const issue of profileIssues(draft, profileView(draft, 0), nativeEfforts)) {
          if (issue.fix === undefined) continue;
          flagged += 1;
          const fixed = subagentsReducer(draft, issue.fix);
          expect(widening(grant(profileView(draft, 0)), grant(profileView(fixed, 0)))).toBeUndefined();
          expect(profileIssues(fixed, profileView(fixed, 0), nativeEfforts).some((after) => after.cell === issue.cell && after.text === issue.text)).toBe(false);
        }
      }
    }
    expect(flagged).toBeGreaterThan(100);
  });

  it("asks for a name, description and instructions on a new profile instead of sending an incomplete one", () => {
    const draft = run(draftOf("none", []), { type: "profile-add" });
    expect(profileIssues(draft, profileView(draft, 0), nativeEfforts).map(({ cell }) => cell)).toEqual(["name", "description", "instructions"]);
    const filled = run(draft, { type: "profile-cell", index: 0, key: "name", value: "helper" }, { type: "profile-cell", index: 0, key: "description", value: "Helps." },
      { type: "profile-cell", index: 0, key: "prompt", value: "Do the fictional task." });
    expect(profileIssues(filled, profileView(filled, 0), nativeEfforts)).toEqual([]);
  });

  it("flags native tools beyond the access level, and native overrides when only Antigravity can run", () => {
    for (const access of SUBAGENT_ACCESS_LEVELS) {
      const draft = draftOf("mixed", [profile(1, { access, "native.allowedTools": ["Read", "Write", "Bash", "NodeRepl"] })]);
      const issue = profileIssues(draft, profileView(draft, 0), nativeEfforts).find(({ cell }) => cell === "native");
      const ceiling: readonly string[] = SUBAGENT_NATIVE_TOOLS[access as SubagentAccess].ceiling;
      expect(issue !== undefined).toBe(!["Read", "Write", "Bash", "NodeRepl"].every((tool) => ceiling.includes(tool)));
    }
    const agyOnly = draftOf("mixed", [profile(1, { models: ["nova"], default: "nova", "native.maxTurns": 12 })]);
    expect(profileIssues(agyOnly, profileView(agyOnly, 0), nativeEfforts).map(({ cell }) => cell)).toEqual(["native"]);
  });
});

describe("instructions", () => {
  it("never deletes saved instructions when the box is cleared, and switching to a file clears them explicitly", () => {
    const draft = draftOf("none", [{ handle: h(100), cells: { name: "p0", description: "A fictional profile.", prompt: { bytes: 40, digest: "d".repeat(12) } } }]);
    expect(run(draft, { type: "profile-cell", index: 0, key: "prompt", value: "New text." }, { type: "profile-cell", index: 0, key: "prompt", value: null })).toEqual(draft);
    expect(run(draft, { type: "profile-cell", index: 0, key: "promptPath", value: "prompts/p0.md" }).profiles.rows[0]!.cells).toEqual({ promptPath: "prompts/p0.md", prompt: null });
    expect(tableEdit(PROFILES_FIELD, draft.profiles)).toBeUndefined();
    expect(tableEdit(PROFILES_FIELD, run(draft, { type: "profile-remove", index: 0 }).profiles)).toEqual({ kind: "rows", field: PROFILES_FIELD, rows: [] });
  });
});

describe("drafts survive reopening and rebasing", () => {
  const edits: readonly SubagentsAction[] = [{ type: "profile-model", index: 0, name: "nova", on: true }, { type: "profile-default", index: 0, value: "nova" },
    { type: "profile-effort", index: 0, value: "low" }, { type: "profile-access", index: 0, value: "edit" }, { type: "profile-cell", index: 0, key: "native.maxTurns", value: 8 }];

  it("reads the same profile after the draft is stored and read again (closing and reopening the sheet)", () => {
    for (const { mix, cells } of combinations()) {
      const draft = run(draftOf(mix, [profile(1, cells)]), ...edits);
      const stored = { profiles: draft.profiles.stored, models: draft.models.stored };
      const reopened: SubagentsDraft = { profiles: table(stored.profiles, tableEdit(PROFILES_FIELD, draft.profiles)), models: table(stored.models, tableEdit(MODELS_FIELD, draft.models)) };
      expect(profileViews(reopened)).toEqual(profileViews(draft));
    }
  });

  it("keeps the operator's edits over another saved base, and nothing it didn't touch", () => {
    const edited = run(draftOf("mixed", [profile(1, { models: ["standard"], access: "read-only" })]), { type: "profile-model", index: 0, name: "nova", on: true });
    const patch = tableEdit(PROFILES_FIELD, edited.profiles);
    // The saved row changed meanwhile: a wider "all", a wider access level and a timeout.
    const rebased = { ...edited, profiles: table([profile(1, { models: "all", access: "auto", timeoutMs: 60_000 })], patch) };
    const view = profileView(rebased, 0);
    expect(view.listed).toEqual(["standard", "nova"]);
    expect(view.access).toBe("auto");
    expect(view.timeoutMs).toBe(60_000);
  });

  it("sends a draft the operator parser accepts", () => {
    const draft = run(draftOf("mixed", [profile(1, { models: "all" })]), { type: "profile-add" }, { type: "profile-cell", index: 1, key: "name", value: "helper" },
      { type: "profile-cell", index: 1, key: "description", value: "Helps." }, { type: "profile-cell", index: 1, key: "prompt", value: "Fictional instructions." },
      { type: "profile-all-models", index: 1, on: false }, { type: "profile-model", index: 1, name: "plain", on: false }, { type: "profile-default", index: 1, value: "nova" },
      { type: "profile-effort", index: 1, value: "high" }, { type: "profile-access", index: 1, value: "unrestricted" },
      { type: "model-add", name: "fresh", target: { harness: "antigravity-cli", model: "example-fresh-low", label: "Example Fresh", efforts: ["low=example-fresh-low"] } },
      { type: "model-context", index: 1, value: null }, { type: "profile-clear-native", index: 0 });
    const edits = [tableEdit(MODELS_FIELD, draft.models)!, tableEdit(PROFILES_FIELD, draft.profiles)!];
    const input = { version: 2, process: { pid: 1, startedAt: "2030-01-02T12:00:00.000Z" }, revision: "a".repeat(64), groups: ["delegation"], intent: { kind: "edit", basic: [], edits } };
    expect(() => parseSettingsV2PreviewInput(input, { subagents: true })).not.toThrow();
    expect(() => parseSettingsV2PreviewInput(input)).toThrow();
  });
});

describe("the v2 wire contract", () => {
  it("reads the console's fixture through the operator parser, which refuses saved subagent values without the v2 echo and admits an unnegotiated projection", async () => {
    const { fixture } = await import("../../test/subagents-settings-fixture");
    const snapshot = parseSettingsV2Snapshot(fixture("delegation"));
    const saved = (id: string) => { const field = snapshot.fields.find((item) => item.id === id); return field?.saved.state === "value" ? field.saved.value : undefined; };
    const draft: SubagentsDraft = { profiles: table(saved(PROFILES_FIELD), undefined), models: table(saved(MODELS_FIELD), undefined) };
    expect(approvedModels(draft.models).map(({ name, harness }) => [name, harness])).toEqual([["standard", "native"], ["deep", "native"], ["hydrogen", "antigravity-cli"], ["carbon", "antigravity-cli"]]);
    expect(profileViews(draft).map((view) => [view.name, view.all, view.listed, view.defaultAlias ?? "parent", view.access])).toEqual([
      ["reviewer", true, [], "parent", "read-only"], ["researcher", true, [], "parent", "read-only"], ["builder", false, ["standard", "hydrogen", "carbon"], "hydrogen", "auto"],
      ["planner", true, [], "deep", "edit"], ["migrator", false, ["carbon"], "carbon", "unrestricted"], ["editor", false, [], "parent", "read-only"]]);
    // Without the echo the parser refuses saved values; the console's unnegotiated fixture projects none, so it is admitted.
    const { subagents: _echo, ...unechoed } = fixture("delegation");
    expect(() => parseSettingsV2Snapshot(unechoed)).toThrow();
    expect(parseSettingsV2Snapshot(fixture("delegation", undefined, {}, false)).fields.filter(({ id }) => id.startsWith("subagents.")).every(({ saved }) => saved.state === "unset")).toBe(true);
  });
});

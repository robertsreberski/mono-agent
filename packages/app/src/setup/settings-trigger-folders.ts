import { realpath } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";
import { normalizeOptionalString, type SettingsJson } from "@mono-agent/contracts";
import type { SettingsV2FolderBinding, SettingsV2FolderStart, SettingsV2Issue } from "@mono-agent/channel-operator";
import { MAX_CRON_JOBS } from "@mono-agent/trigger-cron";
import { lookup } from "./agent-settings-registry.js";
import { OversizedSettingsFolder, settingsPathTrust, UnsafeSettingsFolder, type SettingsFolderManifest } from "./settings-path-trust.js";
import { managedStartEnvironment, shellStartEnvironment } from "./settings-trigger-starts.js";
import { WEBHOOK_MAX_FOLDER_MEMBERS } from "./settings-trigger-inputs.js";

type Env = Readonly<Record<string, string | undefined>>;
export type TriggerFolderKind = "cron" | "webhook";
export const triggerFolderField = (kind: TriggerFolderKind) => `${kind}.dir` as const;
export const triggerFolderChanged = (kind: TriggerFolderKind, before: SettingsJson, after: SettingsJson) => lookup(before, triggerFolderField(kind)) !== lookup(after, triggerFolderField(kind));
const envName = { cron: "MONO_AGENT_CRON_DIR", webhook: "MONO_AGENT_WEBHOOK_DIR" } as const;
const limit = { cron: MAX_CRON_JOBS, webhook: WEBHOOK_MAX_FOLDER_MEMBERS } as const;

/** A relative spelling that never climbs above the agent folder. The manifest
 * independently checks the resolved target, including symlinks. */
function authorable(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw || raw !== raw.trim() || Buffer.byteLength(raw) > 512
    || posix.isAbsolute(raw) || win32.isAbsolute(raw) || /[\\:\p{Cc}\p{Cf}]/u.test(raw)) return false;
  let depth = 0;
  for (const part of raw.split("/")) {
    if (part === "..") { if (--depth < 0) return false; }
    else if (part && part !== ".") depth++;
  }
  return true;
}

/** The App supplies no separate host dir today. Embedded adapter hosts may
 * supply one: its precedence is the same as the loaders' `dir` argument. */
function binding(kind: TriggerFolderKind, json: SettingsJson, cwd: string, env: Env, host?: string) {
  const saved = lookup(json, triggerFolderField(kind));
  const config = typeof saved === "string" ? normalizeOptionalString(saved) : undefined;
  const environment = normalizeOptionalString(env[envName[kind]]), override = normalizeOptionalString(host);
  const source = override !== undefined ? "host" : environment !== undefined ? "environment" : config !== undefined ? "config" : "default";
  return { path: resolve(cwd, override ?? environment ?? config ?? kind), source, explicit: source !== "default", saved } as const;
}
type Binding = ReturnType<typeof binding>;
const external = ({ source }: Binding) => source === "environment" || source === "host";
const read = (kind: TriggerFolderKind, b: Binding, options?: Parameters<ReturnType<typeof settingsPathTrust>["markdownFolder"]>[3]) =>
  settingsPathTrust().markdownFolder(b.path, b.explicit, limit[kind], options);
const retainedManifest = (kind: TriggerFolderKind, b: Binding) => read(kind, b, { retainRefusal: true });

export async function triggerFolderProjection(kind: TriggerFolderKind, json: SettingsJson, cwd: string, durable: Env | null | undefined, live: Env): Promise<SettingsV2FolderBinding> {
  const env = managedStartEnvironment(durable, live), managed = binding(kind, json, cwd, env);
  const shell = binding(kind, json, cwd, shellStartEnvironment(env, live, (key) => key === envName[kind]));
  const inspect = async (b: Binding): Promise<{ view: SettingsV2FolderStart; canonical?: string }> => {
    const source = { source: b.source, ...(b.source === "environment" ? { environment: envName[kind] } : {}) };
    try {
      if (b.saved !== undefined && typeof b.saved !== "string") throw new UnsafeSettingsFolder();
      const manifest = await read(kind, b, b.source === "config" && authorable(b.saved) ? { within: cwd } : undefined);
      return { view: { ...source, ...(manifest.missing ? { state: "missing" } : { state: "found", count: manifest.files.length }) },
        ...(manifest.canonical === undefined ? {} : { canonical: manifest.canonical }) };
    } catch (error) { return { view: { ...source, state: error instanceof OversizedSettingsFolder ? "oversized" : "unsafe" } }; }
  };
  const { view, canonical } = await inspect(managed);
  const kept = managed.saved !== undefined && (!authorable(managed.saved) || view.state === "unsafe" && managed.source === "config");
  const root = kept && view.source === "config" && canonical !== undefined ? await realpath(cwd).catch(() => undefined) : undefined;
  const at = root !== undefined && canonical !== undefined ? relative(root, canonical) : undefined;
  const outside = at !== undefined && (isAbsolute(at) || at === ".." || at.startsWith(`..${sep}`));
  return { managed: view, ...(durable == null || shell.path === managed.path && shell.source === managed.source ? {} : { shell: (await inspect(shell)).view }),
    ...(kept ? { kept: true } : {}), ...(outside ? { outside: true } : {}) };
}

export interface ReviewedTriggerFolder extends SettingsFolderManifest {
  readFolder(binding: { readonly path: string; readonly explicit: boolean }): Promise<SettingsFolderManifest["files"]>;
}
function forLoader(manifest: SettingsFolderManifest, binding: Binding): ReviewedTriggerFolder {
  return { ...manifest, async readFolder(actual) {
    // Use exactly the verified bytes, and fail closed if adapter path
    // resolution diverges from the binding whose proof we reviewed.
    if (actual.path !== binding.path || actual.explicit !== binding.explicit) throw new UnsafeSettingsFolder();
    manifest.assertCurrent();
    return manifest.files;
  } };
}

export type FolderReview = { readonly prior: ReviewedTriggerFolder; readonly proposed: ReviewedTriggerFolder; readonly applies: boolean };
export function folderIssue(kind: TriggerFolderKind, start: number, reason: NonNullable<SettingsV2Issue["reason"]>): SettingsV2Issue {
  return { code: "trigger-folder-rejected", field: triggerFolderField(kind), start: start === 0 ? "managed" : "shell", reason };
}

/** Guard a binding change only, never tighten the rules of ordinary startup or
 * other edits. Undo can restore a historically saved spelling, not author one. */
export async function reviewTriggerFolders(kind: TriggerFolderKind, old: SettingsJson, next: SettingsJson,
  input: { readonly cwd: string; readonly env: Env | null; readonly undo?: boolean }, starts: readonly Env[]) {
  const reviews: (FolderReview | undefined)[] = [], issues: SettingsV2Issue[] = [];
  if (!triggerFolderChanged(kind, old, next)) return { reviews, issues };
  const field = triggerFolderField(kind), { cwd } = input;
  if (!input.undo && input.env === null) return { reviews, issues: [{ code: "durable-env-unavailable", field }] as SettingsV2Issue[] };
  for (const [index, env] of starts.entries()) {
    const before = binding(kind, old, cwd, env), after = binding(kind, next, cwd, env);
    if (index === 0 && !input.undo && external(after)) return { reviews, issues: [{ code: "environment", field }] as SettingsV2Issue[] };
    try {
      if (after.saved !== undefined && (typeof after.saved !== "string" || !input.undo && !authorable(after.saved))) throw new UnsafeSettingsFolder();
      const prior = await retainedManifest(kind, before);
      if (!input.undo && prior.refusal instanceof OversizedSettingsFolder) throw prior.refusal;
      const proposed = await read(kind, after, !input.undo && after.source === "config" ? { within: cwd } : undefined);
      prior.assertCurrent();
      reviews[index] = { prior: forLoader(prior, before), proposed: forLoader(proposed, after), applies: !external(after) && (before.path !== after.path || before.explicit !== after.explicit) };
    } catch (error) {
      issues.push(folderIssue(kind, index, error instanceof OversizedSettingsFolder ? "oversized-folder" : "unsafe-folder"));
    }
  }
  return { reviews, issues };
}

export function folderReviewEvidence(reviews: readonly (FolderReview | undefined)[]) {
  return { evidence: reviews.map((entry) => entry === undefined ? null : [entry.prior.evidence, entry.proposed.evidence]),
    assertCurrent() { for (const entry of reviews) { entry?.prior.assertCurrent(); entry?.proposed.assertCurrent(); } } };
}

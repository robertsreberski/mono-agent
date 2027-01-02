import { createHash } from "node:crypto";

import type { GeneratedFile } from "../setup/types.js";

export const PROJECT_SKILL_NAMES = ["mono-agent-memory", "mono-agent-browser", "mono-agent-visuals"] as const;
export const RETIRED_PROJECT_SKILL_NAMES = ["mono-agent-configure"] as const;
export const PROJECT_SKILL_MANIFEST_PATH = "skills/.mono-agent-managed.json";
const V1 = "mono-agent.managed-project-skills.v1";
const V2 = "mono-agent.managed-project-skills.v2";

// Bundle values are contents; manifest values are digests. Neither accepts
// arbitrary paths, even when supplied by a previously installed binary.
type SkillFiles = Readonly<Record<string, string> & { "SKILL.md": string }>;
export type ProjectSkillBundle = Readonly<Record<(typeof PROJECT_SKILL_NAMES)[number], SkillFiles>>;

interface ManagedSkillManifest {
  readonly schema: typeof V1 | typeof V2;
  readonly version: string;
  readonly skills: Readonly<Record<string, { readonly files: SkillFiles }>>;
}

export function sha256(contents: string | Buffer): string {
  return createHash("sha256").update(contents).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSkillFiles(name: string, files: unknown, digests: boolean): asserts files is SkillFiles {
  if (!isRecord(files) || !Object.hasOwn(files, "SKILL.md")) {
    throw new Error(`Missing SKILL.md entry for ${name}.`);
  }
  for (const [path, value] of Object.entries(files)) {
    if (path !== "SKILL.md" && !/^references\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u.test(path)) {
      throw new Error(`Invalid managed file path for ${name}: ${JSON.stringify(path)}.`);
    }
    if (typeof value !== "string" || (digests && !/^[a-f0-9]{64}$/u.test(value))) {
      throw new Error(`Invalid ${digests ? "SHA-256" : "contents"} for ${name}/${path}.`);
    }
  }
}

export function projectSkillInventory(bundle: ProjectSkillBundle, version: string) {
  if (Object.keys(bundle).length !== PROJECT_SKILL_NAMES.length) {
    throw new Error("Unexpected set of bundled project skills.");
  }
  const files: GeneratedFile[] = [];
  const skills: Record<string, { files: SkillFiles }> = {};
  for (const name of PROJECT_SKILL_NAMES) {
    const contents = bundle[name];
    assertSkillFiles(name, contents, false);
    const digests: Record<string, string> & { "SKILL.md": string } = { "SKILL.md": sha256(contents["SKILL.md"]) };
    for (const path of Object.keys(contents).sort()) {
      files.push({ path: `skills/${name}/${path}`, contents: contents[path]! });
      if (path !== "SKILL.md") digests[path] = sha256(contents[path]!);
    }
    skills[name] = { files: digests };
  }
  const manifest: ManagedSkillManifest = { schema: V2, version, skills };
  const ledger = { path: PROJECT_SKILL_MANIFEST_PATH, contents: `${JSON.stringify(manifest, null, 2)}\n` };
  return { manifest, files, ledger };
}

function versionParts(version: unknown): number[] {
  if (typeof version !== "string" || !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u.test(version)) {
    throw new Error("Invalid project skill bundle version.");
  }
  return version.split(".").map(Number);
}

/** Validate the entire ledger before any of its keys can reach the filesystem. */
export function decodeProjectSkillManifest(contents: Buffer, path: string, currentVersion: string): ManagedSkillManifest {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents));
    if (!isRecord(parsed) || (parsed.schema !== V1 && parsed.schema !== V2)) {
      throw new Error("Unsupported managed project skill schema.");
    }
    if (Object.keys(parsed).length !== 3 || !isRecord(parsed.skills) || typeof parsed.version !== "string") {
      throw new Error("Invalid manifest fields.");
    }
    const current = versionParts(currentVersion);
    const installed = versionParts(parsed.version);
    const difference = installed.findIndex((part, index) => part !== current[index]);
    if (difference !== -1 && installed[difference]! > current[difference]!) {
      throw new Error(`Bundle ${parsed.version} is newer than ${currentVersion}.`);
    }
    const skills: Record<string, { files: SkillFiles }> = {};
    for (const [name, entry] of Object.entries(parsed.skills)) {
      if (![...PROJECT_SKILL_NAMES, ...RETIRED_PROJECT_SKILL_NAMES].some(known => known === name)) {
        throw new Error(`Unsupported managed skill name: ${JSON.stringify(name)}.`);
      }
      if (!isRecord(entry) || Object.keys(entry).length !== 1) throw new Error(`Invalid entry for ${name}.`);
      const files = parsed.schema === V1 ? { "SKILL.md": entry.sha256 } : entry.files;
      assertSkillFiles(name, files, true);
      skills[name] = { files };
    }
    return { schema: parsed.schema, version: parsed.version, skills };
  } catch (error) {
    // Do not echo arbitrary JSON parser excerpts from an invalid local file.
    const reason = error instanceof Error && !(error instanceof SyntaxError) ? error.message : "Invalid JSON.";
    throw new Error(`Cannot use managed project skill manifest ${path}: ${reason} Use a compatible mono-agent or restore a valid backup.`);
  }
}

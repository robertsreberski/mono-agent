import fs from "node:fs";
import path from "node:path";

import { DEPENDENCY_SECTIONS } from "./package-graph.mjs";

export const PINNED_RUNTIME_DEPENDENCIES = Object.freeze({
  "@earendil-works/pi-agent-core": "1.10.0",
  "@earendil-works/pi-ai": "1.10.0",
});

/**
 * Mono Agent's own agent-browser CLI: exactly the official platform packages
 * of one reviewed upstream release, declared only by the app, only as exact
 * optional dependencies. They carry no install script and no bin, so nothing
 * runs at install and nothing lands on PATH; the app locates and verifies the
 * host's executable by size and SHA-256 at use (`BUNDLED_AGENT_BROWSER_PINS`
 * in packages/app/src/service/managed-runtime/agent-browser-placement.ts), and the
 * lockfile pins every tarball to the integrity below. The `agent-browser`
 * wrapper (install-time download, bin shim) is never a dependency. Changing
 * any entry is a reviewed bump with new digests, provenance and notices.
 * `executable` repeats the app's pin of each package's `bin/agent-browser` so
 * the packed consumer can check installed bytes without the app's source.
 */
export const PINNED_PLATFORM_DEPENDENCIES = Object.freeze({
  owner: "@mono-agent/app",
  section: "optionalDependencies",
  packages: Object.freeze({
    "@agent-browser/cli-darwin-arm64": Object.freeze({
      version: "0.45.0", os: "darwin", cpu: "arm64",
      integrity: "sha512-5oXJso0waXDJ4JhRlf0HMFWPfzCVGCDsAmQKrN05cDluqCCUj55ImWK0XEtiFkjwdJDpHJIJV3f6OOJD+K85Bg==",
      executable: Object.freeze({ size: 20_087_232, sha256: "bdd665cddefcc61488e0ffe383d7aee33d47b7a6b5b36dc75ae10d1e827826f7" }),
    }),
    "@agent-browser/cli-darwin-x64": Object.freeze({
      version: "0.45.0", os: "darwin", cpu: "x64",
      integrity: "sha512-ILY9co+hxsupMFvKsh+qi3+5I2QiDM44eEgf/3S8scKpP4rVX/vXEk6gScJQ9fw4qQyg37A58JLqbVSZbKUsbw==",
      executable: Object.freeze({ size: 22_157_960, sha256: "4696167af4c90394c1cd1da78d461f39bd074d3e0d686ac57cf67b29e28b2171" }),
    }),
    "@agent-browser/cli-linux-arm64-gnu": Object.freeze({
      version: "0.45.0", os: "linux", cpu: "arm64", libc: "glibc",
      integrity: "sha512-CpYFt3QaKtnKoytgXHt/pdQjN5ZSC179YrXXhLATEGxNhyJgfuSyHGPrAtfSJ1EKDEWwhcf7Lm1yn7UKBiT8XQ==",
      executable: Object.freeze({ size: 20_192_928, sha256: "dcdab91ae7ce8ee3bd6a189e3e5ce41b8f713e4b07c25cb18506b984960cd224" }),
    }),
    "@agent-browser/cli-linux-x64-gnu": Object.freeze({
      version: "0.45.0", os: "linux", cpu: "x64", libc: "glibc",
      integrity: "sha512-3Ep+BDxFHLEqPElw/68w1OWJNs+/ucQ9RvJ47O2weqsXCLvjiDF2pmVhteXcMgbH0hUI3QK6+LG3/2ZIuC2jBQ==",
      executable: Object.freeze({ size: 23_180_784, sha256: "5eff2baaabb337ec728e4571ccfb228ad1fb6babce529fcaf7a6062fcdec6087" }),
    }),
  }),
});

const AGENT_BROWSER_WRAPPER = "agent-browser";
const AGENT_BROWSER_SCOPE = "@agent-browser/";

export function releaseDependencyPinIssues(packages) {
  const issues = [];
  for (const pkg of packages) {
    for (const { section, name, range } of pinnedDependencyReferences(pkg.packageJson)) {
      if (section !== "devDependencies" && pkg.name !== "@mono-agent/turn") {
        issues.push(`${pkg.name} ${section}.${name} must be owned by @mono-agent/turn; test-only Pi dependencies belong in devDependencies`);
      }
      const expected = PINNED_RUNTIME_DEPENDENCIES[name];
      if (range !== expected) {
        issues.push(
          `${pkg.name} ${section}.${name} must pin known-compatible version ${expected} exactly; found ${range}`,
        );
      }
    }
  }
  issues.push(...platformDependencyIssues(packages));
  return issues;
}

/**
 * Every agent-browser reference in these manifests, in any section: only the
 * pinned platform packages, only in the owner's optional dependencies, each
 * exactly, and the owner must declare every one of them. A missing pin is an
 * issue, never a smaller supported set.
 */
export function platformDependencyIssues(packages) {
  const { owner, section: ownerSection, packages: pinned } = PINNED_PLATFORM_DEPENDENCIES;
  const issues = [];
  for (const pkg of packages) {
    const packageJson = pkg.packageJson ?? {};
    for (const section of [...DEPENDENCY_SECTIONS, "devDependencies"]) {
      for (const [name, range] of Object.entries(packageJson[section] ?? {})) {
        if (name === AGENT_BROWSER_WRAPPER) {
          issues.push(`${pkg.name} ${section}.${name} must not be declared; Mono Agent uses only its pinned agent-browser platform packages`);
        } else if (name.startsWith(AGENT_BROWSER_SCOPE)) {
          if (!Object.hasOwn(pinned, name)) {
            issues.push(`${pkg.name} ${section}.${name} is not a pinned agent-browser platform package`);
          } else if (pkg.name !== owner || section !== ownerSection) {
            issues.push(`${pkg.name} ${section}.${name} must be declared only by ${owner} in ${ownerSection}`);
          } else if (range !== pinned[name].version) {
            issues.push(`${owner} ${ownerSection}.${name} must pin ${pinned[name].version} exactly; found ${range}`);
          }
        }
      }
    }
    if (pkg.name === owner) {
      for (const [name, { version }] of Object.entries(pinned)) {
        if (!Object.hasOwn(packageJson[ownerSection] ?? {}, name)) {
          issues.push(`${owner} ${ownerSection}.${name} must pin ${version} exactly; found (missing)`);
        }
      }
    }
  }
  return issues;
}

/**
 * The lockfile resolves exactly the pinned platform packages: the owner's
 * importer records each at its exact version, each package entry carries the
 * pinned tarball integrity and exactly its os, cpu and libc constraint and
 * nothing that could run or link at install, each snapshot is only optional,
 * and no other agent-browser package or importer reference exists.
 */
export function platformLockfileIssues(lockfile) {
  const { owner, section, packages: pinned } = PINNED_PLATFORM_DEPENDENCIES;
  const issues = [];
  const record = (value) => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : {});
  const ownerImporter = `packages/${owner.split("/")[1]}`;
  const importers = record(lockfile?.importers);
  for (const [importer, sections] of Object.entries(importers)) {
    for (const [importerSection, entries] of Object.entries(record(sections))) {
      for (const [name, entry] of Object.entries(record(entries))) {
        if (name !== AGENT_BROWSER_WRAPPER && !name.startsWith(AGENT_BROWSER_SCOPE)) continue;
        const expected = pinned[name]?.version;
        if (importer !== ownerImporter || importerSection !== section || expected === undefined
          || record(entry).specifier !== expected || record(entry).version !== expected) {
          issues.push(`pnpm-lock.yaml importers.${importer}.${importerSection}.${name} must be only the exact pinned ${owner} ${section} entry`);
        }
      }
    }
  }
  const ownerEntries = record(record(importers[ownerImporter])[section]);
  const expectedKeys = new Set();
  for (const [name, { version, os, cpu, libc, integrity }] of Object.entries(pinned)) {
    if (!Object.hasOwn(ownerEntries, name)) {
      issues.push(`pnpm-lock.yaml importers.${ownerImporter}.${section}.${name} is missing`);
    }
    const key = `${name}@${version}`;
    expectedKeys.add(key);
    const entry = record(record(lockfile?.packages)[key]);
    const expectedEntry = {
      resolution: { integrity },
      cpu: [cpu],
      os: [os],
      ...(libc === undefined ? {} : { libc: [libc] }),
    };
    if (JSON.stringify(sortedKeys(entry)) !== JSON.stringify(sortedKeys(expectedEntry))) {
      issues.push(`pnpm-lock.yaml packages.${key} must be exactly ${JSON.stringify(expectedEntry)}; found ${JSON.stringify(entry)}`);
    }
    const snapshot = record(lockfile?.snapshots)[key];
    if (JSON.stringify(snapshot) !== JSON.stringify({ optional: true })) {
      issues.push(`pnpm-lock.yaml snapshots.${key} must be only optional; found ${JSON.stringify(snapshot ?? null)}`);
    }
  }
  for (const part of ["packages", "snapshots"]) {
    for (const key of Object.keys(record(lockfile?.[part]))) {
      const name = key.startsWith("@") ? `@${key.slice(1).split("@")[0]}` : key.split("@")[0];
      if ((name === AGENT_BROWSER_WRAPPER || name.startsWith(AGENT_BROWSER_SCOPE)) && !expectedKeys.has(key)) {
        issues.push(`pnpm-lock.yaml ${part}.${key} is not a pinned agent-browser platform package`);
      }
    }
  }
  return issues;
}

function sortedKeys(value) {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys(value[key])]));
}

export function assertPackedDependencyResolution(consumerDir, packages, options = {}) {
  const readJson = options.readJson ?? readJsonFile;
  const resolveManifestFrom = options.resolveManifestFrom
    ?? ((name, fromManifestPath, reader) =>
      findInstalledPackageManifest(name, fromManifestPath, consumerDir, reader));
  const checked = new Set();

  for (const pkg of packages) {
    const installedManifestPath = installedPackageManifestPath(consumerDir, pkg.name);
    const installedManifest = readJson(installedManifestPath);
    // The packed manifest itself must keep exactly the pinned platform packages.
    const [platformIssue] = platformDependencyIssues([{ name: pkg.name, packageJson: installedManifest }]);
    if (platformIssue !== undefined) throw new Error(`Packed ${platformIssue}`);
    const expectedReferences = pinnedDependencyReferences(pkg.packageJson ?? installedManifest);
    for (const { section, name } of expectedReferences) {
      const expected = PINNED_RUNTIME_DEPENDENCIES[name];
      const range = installedManifest[section]?.[name];
      if (range !== expected) {
        throw new Error(
          `Packed ${pkg.name} ${section}.${name} must remain ${expected}; found ${range ?? "(missing)"}`,
        );
      }
      // Packed development-only fixtures keep their exact pin, but are not
      // installed or resolved as part of the consumer runtime closure.
      if (section === "devDependencies") continue;
      assertResolvedVersion({
        checked,
        expected,
        fromManifestPath: installedManifestPath,
        name,
        owner: pkg.name,
        readJson,
        resolveManifestFrom,
      });
    }
  }
}

function assertResolvedVersion({
  checked,
  expected,
  fromManifestPath,
  name,
  owner,
  readJson,
  resolveManifestFrom,
}) {
  const checkKey = `${fromManifestPath}\0${name}`;
  if (checked.has(checkKey)) return;
  checked.add(checkKey);

  const resolvedManifestPath = resolveManifestFrom(name, fromManifestPath, readJson);
  const resolvedManifest = readJson(resolvedManifestPath);
  if (resolvedManifest.version !== expected) {
    throw new Error(
      `Packed consumer resolved ${name}@${resolvedManifest.version ?? "(missing)"} from ${owner}; expected ${expected}`,
    );
  }

  // Verify Pi AI resolution from Core as well as turn. A manifest pin alone
  // does not prove which copy a packed consumer actually loads.
  if (name === "@earendil-works/pi-agent-core") {
    const piAi = "@earendil-works/pi-ai";
    assertResolvedVersion({
      checked,
      expected: PINNED_RUNTIME_DEPENDENCIES[name],
      fromManifestPath: resolvedManifestPath,
      name: piAi,
      owner: `${name}@${resolvedManifest.version}`,
      readJson,
      resolveManifestFrom,
    });
  }
}

function pinnedDependencyReferences(packageJson) {
  const references = [];
  for (const section of [...DEPENDENCY_SECTIONS, "devDependencies"]) {
    for (const [name, range] of Object.entries(packageJson[section] ?? {})) {
      if (Object.hasOwn(PINNED_RUNTIME_DEPENDENCIES, name)) {
        references.push({ section, name, range });
      }
    }
  }
  return references;
}

function installedPackageManifestPath(consumerDir, name) {
  return path.join(consumerDir, "node_modules", ...name.split("/"), "package.json");
}

function findInstalledPackageManifest(name, fromManifestPath, consumerDir, readJson) {
  const consumerRoot = path.resolve(consumerDir);
  let directory = path.dirname(fromManifestPath);
  if (directory !== consumerRoot && !directory.startsWith(`${consumerRoot}${path.sep}`)) {
    throw new Error(`Refusing to resolve ${name} outside packed consumer ${consumerRoot}`);
  }
  for (;;) {
    const candidate = path.join(directory, "node_modules", ...name.split("/"), "package.json");
    try {
      if (readJson(candidate).name === name) return candidate;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
    if (directory === consumerRoot) break;
    directory = path.dirname(directory);
  }
  throw new Error(`Could not resolve installed ${name} from ${fromManifestPath}`);
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

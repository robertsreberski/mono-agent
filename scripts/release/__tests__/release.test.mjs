import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";
import { parse as parseYaml } from "yaml";

import { packageCatalog } from "../../package-catalog.mjs";
import {
  PINNED_PLATFORM_DEPENDENCIES,
  PINNED_RUNTIME_DEPENDENCIES,
  platformDependencyIssues,
  platformLockfileIssues,
} from "../dependency-policy.mjs";
import {
  discoverPackages,
  sortForPublish,
} from "../package-graph.mjs";
import {
  assertPackResult,
  orphanedBuildArtifacts,
  parsePnpmPackOutput,
} from "../pack-release.mjs";
import {
  RELEASE_REPOSITORY,
  releaseVersionFromTag,
  validateRelease,
} from "../validate-release.mjs";
import {
  PUBLIC_NPM_REGISTRY,
  assertBuildMarkerForHead,
  assertCurrentBuildProvenance,
  assertReleaseGitState,
  computeTarballIntegrity,
  executeFrozenPublish,
  isAlreadyPublishedRejection,
  freezeReleaseTarballs,
  publicNpmEnvironment,
  readVerifiedReleaseTarballs,
  runWorkspaceBuild,
  stagingDistTagForRelease,
  writeFrozenReleaseManifest,
} from "../publish-release.mjs";
import { SUPPORTED_NODE_ENGINE } from "../../node-version.mjs";

const APP_PLATFORM_PINS = Object.fromEntries(
  Object.entries(PINNED_PLATFORM_DEPENDENCIES.packages).map(([name, { version }]) => [name, version]),
);
const expectedPublishablePackages = packageCatalog.filter((entry) => entry.publishable === true);
const expectedPublishablePackageCount = expectedPublishablePackages.length;
const expectedPublishablePackageNames = expectedPublishablePackages.map((entry) => entry.name).sort();

function packageRecord({
  name,
  version = "1.2.3",
  publishable = true,
  privatePackage = false,
  publishConfig = { access: "public" },
  dependencies = {},
  optionalDependencies = {},
  peerDependencies = {},
  devDependencies = {},
  nodeEngine = SUPPORTED_NODE_ENGINE,
  repository,
}) {
  const relativeDir = `packages/${name.split("/").pop()}`;
  return {
    name,
    version,
    private: privatePackage,
    publishConfig,
    relativeDir,
    location: "workspace",
    catalogEntry: { publishable },
    packageJson: {
      name,
      version,
      private: privatePackage,
      publishConfig,
      repository: repository === undefined
        ? { ...RELEASE_REPOSITORY, directory: relativeDir }
        : repository,
      ...(nodeEngine === null ? {} : { engines: { node: nodeEngine } }),
      dependencies,
      optionalDependencies,
      peerDependencies,
      devDependencies,
    },
  };
}

function rootPackageRecord({
  dependencies = {},
  optionalDependencies = {},
  peerDependencies = {},
  devDependencies = {},
  nodeEngine = SUPPORTED_NODE_ENGINE,
} = {}) {
  return {
    engines: { node: nodeEngine },
    dependencies,
    optionalDependencies,
    peerDependencies,
    devDependencies,
  };
}

describe("release tag validation", () => {
  test("extracts semver release versions from v-prefixed tags", () => {
    expect(releaseVersionFromTag("v1.2.3")).toBe("1.2.3");
    expect(releaseVersionFromTag("v1.2.3-beta.1")).toBe("1.2.3-beta.1");
    expect(() => releaseVersionFromTag("1.2.3")).toThrow(/must look like v1\.2\.3/);
  });
});

describe("release graph validation", () => {
  test("validates exact versions and returns dependency-first publish order", () => {
    const contracts = packageRecord({ name: "@mono-agent/contracts" });
    const adapter = packageRecord({
      name: "@mono-agent/channel-slack",
      dependencies: {
        "@mono-agent/contracts": "workspace:1.2.3",
      },
    });

    const result = validateRelease({
      tag: "v1.2.3",
      packages: [adapter, contracts],
      rootPackageJson: rootPackageRecord(),
      silent: true,
    });

    expect(result.version).toBe("1.2.3");
    expect(result.publishablePackages.map((pkg) => pkg.name)).toEqual([
      "@mono-agent/contracts",
      "@mono-agent/channel-slack",
    ]);
  });

  test("requires exact lockstep ranges in every root internal dependency section", () => {
    const contracts = packageRecord({ name: "@mono-agent/contracts" });
    const exactRootPackageJson = rootPackageRecord({
      dependencies: { "@mono-agent/contracts": "workspace:1.2.3" },
      optionalDependencies: { "@mono-agent/contracts": "workspace:1.2.3" },
      peerDependencies: { "@mono-agent/contracts": "workspace:1.2.3" },
      devDependencies: {
        "@mono-agent/contracts": "workspace:1.2.3",
        vitest: "^3.1.4",
      },
    });

    expect(() => validateRelease({
      tag: "v1.2.3",
      packages: [contracts],
      rootPackageJson: exactRootPackageJson,
      silent: true,
    })).not.toThrow();

    for (const section of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
      const staleRootPackageJson = structuredClone(exactRootPackageJson);
      staleRootPackageJson[section]["@mono-agent/contracts"] = "workspace:1.2.2";

      try {
        validateRelease({
          tag: "v1.2.3",
          packages: [contracts],
          rootPackageJson: staleRootPackageJson,
          silent: true,
        });
        throw new Error(`validateRelease did not reject the stale root ${section} reference`);
      } catch (error) {
        expect(error.issues).toEqual([
          `root package.json ${section}.@mono-agent/contracts must be workspace:1.2.3; found workspace:1.2.2`,
        ]);
      }
    }
  });

  test("requires exact lockstep ranges in package-local devDependencies", () => {
    const contracts = packageRecord({ name: "@mono-agent/contracts" });
    const web = packageRecord({
      name: "@mono-agent/web",
      devDependencies: { "@mono-agent/contracts": "workspace:1.2.2" },
    });

    try {
      validateRelease({
        tag: "v1.2.3",
        packages: [contracts, web],
        rootPackageJson: rootPackageRecord(),
        silent: true,
      });
      throw new Error("validateRelease did not reject the stale package devDependency");
    } catch (error) {
      expect(error.issues).toEqual([
        "@mono-agent/web devDependencies.@mono-agent/contracts must be workspace:1.2.3; found workspace:1.2.2",
      ]);
    }
  });

  test("rejects packages that are not launch-ready", () => {
    const contracts = packageRecord({
      name: "@mono-agent/contracts",
      publishConfig: null,
    });
    const adapter = packageRecord({
      name: "@mono-agent/channel-slack",
      dependencies: {
        "@mono-agent/contracts": "workspace:*",
      },
    });
    const runtime = packageRecord({
      name: "@mono-agent/turn",
      version: "1.2.4",
    });

    expect(() =>
      validateRelease({
        tag: "v1.2.3",
        packages: [contracts, adapter, runtime],
        rootPackageJson: rootPackageRecord(),
        silent: true,
      }),
    ).toThrow(
      /@mono-agent\/contracts publishConfig\.access must be public[\s\S]*@mono-agent\/turn version must be 1\.2\.3[\s\S]*@mono-agent\/channel-slack dependencies\.@mono-agent\/contracts must be workspace:1\.2\.3/,
    );
  });

  test("rejects root or publishable manifests outside the supported Node floor", () => {
    const missing = packageRecord({
      name: "@mono-agent/contracts",
      nodeEngine: null,
    });
    const stale = packageRecord({
      name: "@mono-agent/turn",
      nodeEngine: ">=20",
    });

    try {
      validateRelease({
        tag: "v1.2.3",
        packages: [missing, stale],
        rootPackageJson: rootPackageRecord({ nodeEngine: ">=20" }),
        nodeVersionFile: "22.18.0",
        silent: true,
      });
      throw new Error("validateRelease did not reject stale Node engine metadata");
    } catch (error) {
      expect(error.issues).toEqual([
        "root package.json engines.node must be >=24.15.0; found >=20",
        ".nvmrc must be 24.15.0; found 22.18.0",
        "@mono-agent/contracts engines.node must be >=24.15.0; found (missing)",
        "@mono-agent/turn engines.node must be >=24.15.0; found >=20",
      ]);
    }
  });

  test("requires exact public repository metadata for every publishable package", () => {
    const missing = packageRecord({
      name: "@mono-agent/contracts",
      repository: null,
    });
    const wrongDirectory = packageRecord({
      name: "@mono-agent/turn",
      repository: { ...RELEASE_REPOSITORY, directory: "packages/wrong" },
    });

    try {
      validateRelease({
        tag: "v1.2.3",
        packages: [missing, wrongDirectory],
        rootPackageJson: rootPackageRecord(),
        silent: true,
      });
      throw new Error("validateRelease did not reject stale repository metadata");
    } catch (error) {
      expect(error.issues).toEqual([
        "@mono-agent/contracts repository must be git git+https://github.com/robertsreberski/mono-agent.git at packages/contracts",
        "@mono-agent/turn repository must be git git+https://github.com/robertsreberski/mono-agent.git at packages/turn",
      ]);
    }
  });

  test("rejects publishable packages that depend on nonpublishable workspace packages", () => {
    const a2a = packageRecord({
      name: "@mono-agent/channel-a2a",
      publishable: false,
      privatePackage: true,
      publishConfig: null,
    });
    const orchestrator = packageRecord({
      name: "@mono-agent/orchestrator",
      publishable: false,
      privatePackage: true,
      publishConfig: null,
    });
    const whatsapp = packageRecord({
      name: "@mono-agent/channel-whatsapp",
      publishable: false,
      privatePackage: true,
      publishConfig: null,
    });
    const app = packageRecord({
      name: "@mono-agent/app",
      dependencies: {
        "@mono-agent/channel-a2a": "workspace:1.2.3",
      },
      optionalDependencies: {
        ...APP_PLATFORM_PINS,
        "@mono-agent/orchestrator": "workspace:1.2.3",
      },
      peerDependencies: {
        "@mono-agent/channel-whatsapp": "workspace:1.2.3",
      },
    });

    try {
      validateRelease({
        tag: "v1.2.3",
        packages: [app, a2a, orchestrator, whatsapp],
        rootPackageJson: rootPackageRecord(),
        silent: true,
      });
      throw new Error("validateRelease did not reject the nonpublishable workspace dependencies");
    } catch (error) {
      expect(error.issues).toEqual([
        "@mono-agent/app dependencies.@mono-agent/channel-a2a points at nonpublishable workspace package @mono-agent/channel-a2a",
        "@mono-agent/app optionalDependencies.@mono-agent/orchestrator points at nonpublishable workspace package @mono-agent/orchestrator",
        "@mono-agent/app peerDependencies.@mono-agent/channel-whatsapp points at nonpublishable workspace package @mono-agent/channel-whatsapp",
      ]);
    }
  });

  test("rejects floating Pi dependencies in every publishable consumer", () => {
    const app = packageRecord({
      name: "@mono-agent/app",
      dependencies: { "@earendil-works/pi-ai": "^0.80.6" },
      optionalDependencies: APP_PLATFORM_PINS,
    });
    const runtime = packageRecord({
      name: "@mono-agent/turn",
      dependencies: {
        "@earendil-works/pi-agent-core": "~0.80.6",
        "@earendil-works/pi-ai": "0.80.8",
      },
    });
    try {
      validateRelease({
        tag: "v1.2.3",
        packages: [app, runtime],
        rootPackageJson: rootPackageRecord(),
        silent: true,
      });
      throw new Error("validateRelease did not reject floating Pi dependencies");
    } catch (error) {
      expect(error.issues).toEqual([
        "@mono-agent/app dependencies.@earendil-works/pi-ai must be owned by @mono-agent/turn; test-only Pi dependencies belong in devDependencies",
        "@mono-agent/app dependencies.@earendil-works/pi-ai must pin known-compatible version 1.11.0 exactly; found ^0.80.6",
        "@mono-agent/turn dependencies.@earendil-works/pi-agent-core must pin known-compatible version 1.11.0 exactly; found ~0.80.6",
        "@mono-agent/turn dependencies.@earendil-works/pi-ai must pin known-compatible version 1.11.0 exactly; found 0.80.8",
      ]);
    }
  });

  test("permits only exact development-only Pi pins outside turn", () => {
    const app = packageRecord({
      name: "@mono-agent/app",
      optionalDependencies: APP_PLATFORM_PINS,
      devDependencies: { "@earendil-works/pi-ai": "1.11.0" },
    });
    expect(() => validateRelease({ tag: "v1.2.3", packages: [app], rootPackageJson: rootPackageRecord(), silent: true }))
      .not.toThrow();
    app.packageJson.devDependencies["@earendil-works/pi-ai"] = "^1.11.0";
    expect(() => validateRelease({ tag: "v1.2.3", packages: [app], rootPackageJson: rootPackageRecord(), silent: true }))
      .toThrow(/devDependencies\.@earendil-works\/pi-ai must pin/u);
  });

  test("requires the app to pin exactly the four agent-browser platform packages, and nobody else to declare any", () => {
    const issuesFor = (packages) => {
      try {
        validateRelease({ tag: "v1.2.3", packages, rootPackageJson: rootPackageRecord(), silent: true });
        return [];
      } catch (error) {
        return error.issues;
      }
    };
    const app = (optionalDependencies, extra = {}) => packageRecord({ name: "@mono-agent/app", optionalDependencies, ...extra });
    expect(Object.keys(PINNED_PLATFORM_DEPENDENCIES.packages)).toEqual([
      "@agent-browser/cli-darwin-arm64",
      "@agent-browser/cli-darwin-x64",
      "@agent-browser/cli-linux-arm64-gnu",
      "@agent-browser/cli-linux-x64-gnu",
    ]);
    expect(PINNED_PLATFORM_DEPENDENCIES).toMatchObject({ owner: "@mono-agent/app", section: "optionalDependencies" });
    expect(Object.isFrozen(PINNED_PLATFORM_DEPENDENCIES.packages)).toBe(true);
    expect(issuesFor([app(APP_PLATFORM_PINS)])).toEqual([]);

    // A missing pin is never a smaller supported set.
    expect(issuesFor([app({})])).toEqual(Object.keys(APP_PLATFORM_PINS).map((name) =>
      `@mono-agent/app optionalDependencies.${name} must pin 0.45.0 exactly; found (missing)`));
    const { "@agent-browser/cli-darwin-x64": _dropped, ...withoutOne } = APP_PLATFORM_PINS;
    expect(issuesFor([app(withoutOne)])).toEqual([
      "@mono-agent/app optionalDependencies.@agent-browser/cli-darwin-x64 must pin 0.45.0 exactly; found (missing)",
    ]);
    for (const range of ["^0.45.0", "~0.45.0", "0.45.1", "latest", "npm:@agent-browser/cli-darwin-arm64@0.45.0"]) {
      expect(issuesFor([app({ ...APP_PLATFORM_PINS, "@agent-browser/cli-darwin-arm64": range })])).toEqual([
        `@mono-agent/app optionalDependencies.@agent-browser/cli-darwin-arm64 must pin 0.45.0 exactly; found ${range}`,
      ]);
    }
    // Production dependencies would install every platform's package; the wrapper downloads at install.
    expect(issuesFor([app(withoutOne, { dependencies: { "@agent-browser/cli-darwin-x64": "0.45.0" } })])).toEqual([
      "@mono-agent/app dependencies.@agent-browser/cli-darwin-x64 must be declared only by @mono-agent/app in optionalDependencies",
      "@mono-agent/app optionalDependencies.@agent-browser/cli-darwin-x64 must pin 0.45.0 exactly; found (missing)",
    ]);
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
      expect(issuesFor([app(APP_PLATFORM_PINS, { [section]: { ...(section === "optionalDependencies" ? APP_PLATFORM_PINS : {}), "agent-browser": "0.45.0" } })]))
        .toEqual([`@mono-agent/app ${section}.agent-browser must not be declared; Mono Agent uses only its pinned agent-browser platform packages`]);
    }
    expect(issuesFor([app({ ...APP_PLATFORM_PINS, "@agent-browser/cli-linux-x64-musl": "0.45.0" })])).toEqual([
      "@mono-agent/app optionalDependencies.@agent-browser/cli-linux-x64-musl is not a pinned agent-browser platform package",
    ]);
    // Any other publishable package, in any section, is refused.
    const web = packageRecord({ name: "@mono-agent/web", devDependencies: { "@agent-browser/cli-linux-x64-gnu": "0.45.0" } });
    expect(issuesFor([app(APP_PLATFORM_PINS), web])).toEqual([
      "@mono-agent/web devDependencies.@agent-browser/cli-linux-x64-gnu must be declared only by @mono-agent/app in optionalDependencies",
    ]);
  });

  test("keeps the shipped app manifest and lockfile on exactly the pinned platform packages", () => {
    const app = JSON.parse(fs.readFileSync(new URL("../../../packages/app/package.json", import.meta.url), "utf8"));
    expect(app.optionalDependencies).toEqual(APP_PLATFORM_PINS);
    expect(app.files).toContain("THIRD_PARTY_NOTICES.md");
    expect(platformDependencyIssues(discoverPackages())).toEqual([]);
    const lockfile = parseYaml(fs.readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8"));
    expect(platformLockfileIssues(lockfile)).toEqual([]);
  });

  test("refuses a lockfile that drifts from the pinned platform packages", () => {
    const key = "@agent-browser/cli-linux-x64-gnu@0.45.0";
    const lockfile = () => ({
      importers: { "packages/app": { optionalDependencies: Object.fromEntries(Object.entries(APP_PLATFORM_PINS)
        .map(([name, version]) => [name, { specifier: version, version }])) } },
      packages: Object.fromEntries(Object.entries(PINNED_PLATFORM_DEPENDENCIES.packages).map(([name, { version, os, cpu, libc, integrity }]) =>
        [`${name}@${version}`, { resolution: { integrity }, cpu: [cpu], os: [os], ...(libc === undefined ? {} : { libc: [libc] }) }])),
      snapshots: Object.fromEntries(Object.entries(APP_PLATFORM_PINS).map(([name, version]) => [`${name}@${version}`, { optional: true }])),
    });
    expect(platformLockfileIssues(lockfile())).toEqual([]);
    const drift = (edit) => { const value = lockfile(); edit(value); return platformLockfileIssues(value); };
    expect(drift((value) => { value.packages[key].resolution.integrity = "sha512-AAAA"; })).toHaveLength(1);
    expect(drift((value) => { delete value.packages[key].libc; })).toHaveLength(1);
    expect(drift((value) => { value.packages[key].hasBin = true; })).toHaveLength(1);
    expect(drift((value) => { value.packages[key].requiresBuild = true; })).toHaveLength(1);
    expect(drift((value) => { value.snapshots[key] = { optional: true, dependencies: { "agent-browser": "0.45.0" } }; })).toHaveLength(1);
    expect(drift((value) => { delete value.importers["packages/app"].optionalDependencies["@agent-browser/cli-linux-x64-gnu"]; }))
      .toEqual(["pnpm-lock.yaml importers.packages/app.optionalDependencies.@agent-browser/cli-linux-x64-gnu is missing"]);
    expect(drift((value) => { value.importers["packages/app"].optionalDependencies["@agent-browser/cli-linux-x64-gnu"].specifier = "^0.45.0"; }))
      .toHaveLength(1);
    expect(drift((value) => { value.importers["packages/web"] = { dependencies: { "agent-browser": { specifier: "0.45.0", version: "0.45.0" } } }; }))
      .toEqual(["pnpm-lock.yaml importers.packages/web.dependencies.agent-browser must be only the exact pinned @mono-agent/app optionalDependencies entry"]);
    expect(drift((value) => { value.packages["agent-browser@0.45.0"] = { resolution: { integrity: "sha512-AAAA" } }; }))
      .toEqual(["pnpm-lock.yaml packages.agent-browser@0.45.0 is not a pinned agent-browser platform package"]);
    expect(drift((value) => { value.snapshots["@agent-browser/cli-linux-x64-musl@0.45.0"] = { optional: true }; }))
      .toEqual(["pnpm-lock.yaml snapshots.@agent-browser/cli-linux-x64-musl@0.45.0 is not a pinned agent-browser platform package"]);
  });

  test("detects cycles before publishing", () => {
    const one = packageRecord({
      name: "@mono-agent/one",
      dependencies: { "@mono-agent/two": "workspace:1.2.3" },
    });
    const two = packageRecord({
      name: "@mono-agent/two",
      dependencies: { "@mono-agent/one": "workspace:1.2.3" },
    });

    expect(() => sortForPublish([one, two])).toThrow(/cycle in publishable package dependencies/);
  });
});

describe("release pack validation", () => {
  const pkg = packageRecord({ name: "@mono-agent/example" });

  test("parses pnpm pack JSON output", () => {
    expect(parsePnpmPackOutput(JSON.stringify({ name: pkg.name, filename: "example.tgz", files: [] }))).toEqual({
      name: pkg.name,
      filename: "example.tgz",
      files: [],
    });
  });

  test("parses pnpm 10 output with prepack lifecycle logs before the JSON document", () => {
    const json = JSON.stringify({ name: pkg.name, filename: "example.tgz", files: [] }, null, 2);
    const stdout = `\n> ${pkg.name}@1.2.3 prepack /tmp/example\n> pnpm run build\n\n${json}\n`;

    expect(parsePnpmPackOutput(stdout)).toEqual({
      name: pkg.name,
      filename: "example.tgz",
      files: [],
    });
  });

  test("classifies only an already-published rejection as tolerable for a dry run", () => {
    // Between releases the workspace still carries the last released version, so every dry-run
    // publish is rejected for that reason alone — the PR job must not read that as a broken
    // release. Anything else still fails, and the real publish never takes this path.
    expect(isAlreadyPublishedRejection({
      stderr: "npm error You cannot publish over the previously published versions: 0.15.4.",
    })).toBe(true);
    expect(isAlreadyPublishedRejection({ stdout: "npm error code EPUBLISHCONFLICT" })).toBe(true);
    expect(isAlreadyPublishedRejection({ stderr: "npm error 403 Forbidden" })).toBe(false);
    expect(isAlreadyPublishedRejection({ stderr: "npm error ENEEDAUTH" })).toBe(false);
    expect(isAlreadyPublishedRejection({})).toBe(false);
  });

  test("parses past pnpm diagnostics that open with the same bracket as a JSON array", () => {
    const json = JSON.stringify([{ name: pkg.name, filename: "example.tgz", files: [] }], null, 2);
    const stdout = `[WARN] This project is configured to use 11.18.0 of pnpm. Your current pnpm is v11.5.2\n${json}\n`;

    expect(parsePnpmPackOutput(stdout)).toEqual({
      name: pkg.name,
      filename: "example.tgz",
      files: [],
    });
    expect(() => parsePnpmPackOutput("[WARN] no document follows\n")).toThrow(
      "pnpm pack did not return JSON output",
    );
  });

  test("asserts required files and a non-empty tarball", () => {
    const packDestination = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-pack-test-"));
    try {
      const tarballPath = path.join(packDestination, "mono-agent-example-1.2.3.tgz");
      fs.writeFileSync(tarballPath, "tgz");

      expect(
        assertPackResult(pkg, {
          name: pkg.name,
          version: "1.2.3",
          filename: tarballPath,
          files: [{ path: "package.json" }, { path: "README.md" }],
        }, packDestination),
      ).toEqual({
        fileCount: 2,
        tarballPath,
        tarballSize: 3,
      });
    } finally {
      fs.rmSync(packDestination, { recursive: true, force: true });
    }
  });

  test("requires web to include its built PWA assets", () => {
    const packageName = "@mono-agent/web";
    const webPackage = packageRecord({ name: packageName });
    const packDestination = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-pack-test-"));
    try {
      const tarballPath = path.join(packDestination, `${packageName.replace("@mono-agent/", "mono-agent-")}-1.2.3.tgz`);
      fs.writeFileSync(tarballPath, "tgz");

      expect(() =>
        assertPackResult(webPackage, {
          name: webPackage.name,
          version: "1.2.3",
          filename: tarballPath,
          files: [{ path: "package.json" }, { path: "README.md" }],
        }, packDestination),
      ).toThrow(/webapp\/dist\/index\.html/);
      // The extension ships with its build fingerprint record.
      expect(() =>
        assertPackResult(webPackage, {
          name: webPackage.name,
          version: "1.2.3",
          filename: tarballPath,
          files: ["package.json", "README.md", "webapp/dist/index.html", "extension/dist/manifest.json"].map((file) => ({ path: file })),
        }, packDestination),
      ).toThrow(/missing extension\/dist\/build\.json$/);
    } finally {
      fs.rmSync(packDestination, { recursive: true, force: true });
    }
  });

  test("keeps turn tarballs dist-only with declarations and the native runner", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-turn-pack-contract-"));
    try {
      const filename = path.join(directory, "fictional.tgz");
      fs.writeFileSync(filename, "fixture archive");
      const turn = { name: "@mono-agent/turn", relativeDir: "packages/turn" };
      const runner = "dist/host/sandbox/srt-embed-runner.mjs";
      const packed = (extra = [], includeRunner = true) => ({ filename,
        files: ["package.json", "README.md", "dist/index.js", "dist/index.d.ts", "dist/host/sandbox/srt-embed-runner.d.mts",
          ...(includeRunner ? [runner] : []), ...extra].map((path) => ({ path })) });
      expect(assertPackResult(turn, packed(), directory, { packageDir: directory }).fileCount).toBe(6);
      for (const file of ["src/index.js", "types/index.d.ts", "dist/__tests__/test.js", "dist/fixtures/worker.mjs",
        "dist/index.ts", "dist/worker.mts", "dist/index.js.map", "dist/index.d.ts.map"]) {
        expect(() => assertPackResult(turn, packed([file]), directory, { packageDir: directory })).toThrow(/non-shipping files/);
      }
      expect(() => assertPackResult(turn, packed([], false), directory)).toThrow(/missing the sandbox runner/);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("rejects compiled output whose source was deleted", () => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-orphan-test-"));
    const packDestination = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-pack-test-"));
    try {
      fs.mkdirSync(path.join(packageDir, "src", "nested"), { recursive: true });
      fs.writeFileSync(path.join(packageDir, "src", "index.ts"), "");
      fs.writeFileSync(path.join(packageDir, "src", "nested", "kept.ts"), "");
      fs.writeFileSync(path.join(packageDir, "src", "runner.mjs"), "");
      const tarballPath = path.join(packDestination, "mono-agent-example-1.2.3.tgz");
      fs.writeFileSync(tarballPath, "tgz");
      const packOutput = (distFiles) => ({
        name: pkg.name,
        version: "1.2.3",
        filename: tarballPath,
        files: [
          { path: "package.json" },
          { path: "README.md" },
          ...distFiles.map((file) => ({ path: file })),
        ],
      });

      // Emit that still mirrors src — declarations, maps, a copied .mjs, and the bundler
      // output that lives outside dist/ — must all pass.
      expect(
        assertPackResult(pkg, packOutput([
          "dist/index.js",
          "dist/index.d.ts",
          "dist/index.js.map",
          "dist/nested/kept.js",
          "dist/runner.mjs",
          "dist/.tsbuildinfo",
          "webapp/dist/assets/index-a1b2c3.js",
        ]), packDestination, { packageDir }),
      ).toMatchObject({ tarballPath });

      expect(() =>
        assertPackResult(pkg, packOutput(["dist/index.js", "dist/gone.js"]), packDestination, { packageDir }),
      ).toThrow(/ships build artifacts with no source: dist\/gone\.js/);
      expect(() =>
        assertPackResult(pkg, packOutput(["dist/nested/gone.d.ts"]), packDestination, { packageDir }),
      ).toThrow(/dist\/nested\/gone\.d\.ts/);
    } finally {
      fs.rmSync(packageDir, { recursive: true, force: true });
      fs.rmSync(packDestination, { recursive: true, force: true });
    }
  });

  test("rejects declaration-only output whose source was deleted", () => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-orphan-test-"));
    const packDestination = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-pack-test-"));
    try {
      fs.mkdirSync(path.join(packageDir, "src", "nested"), { recursive: true });
      fs.writeFileSync(path.join(packageDir, "src", "index.ts"), "");
      fs.writeFileSync(path.join(packageDir, "src", "nested", "kept.js"), "");
      fs.writeFileSync(path.join(packageDir, "src", "runner.mjs"), "");
      const tarballPath = path.join(packDestination, "mono-agent-example-1.2.3.tgz");
      fs.writeFileSync(tarballPath, "tgz");
      const packOutput = (typeFiles) => ({
        name: pkg.name,
        version: "1.2.3",
        filename: tarballPath,
        files: [
          { path: "package.json" },
          { path: "README.md" },
          ...typeFiles.map((file) => ({ path: file })),
        ],
      });

      // Declaration-only emit keeps the source-relative index, nesting, and module extension.
      expect(
        assertPackResult(pkg, packOutput([
          "types/index.d.ts",
          "types/nested/kept.d.ts",
          "types/runner.d.mts",
        ]), packDestination, { packageDir }),
      ).toMatchObject({ tarballPath });

      expect(() =>
        assertPackResult(pkg, packOutput(["types/x.d.ts"]), packDestination, { packageDir }),
      ).toThrow(/ships build artifacts with no source: types\/x\.d\.ts/);
    } finally {
      fs.rmSync(packageDir, { recursive: true, force: true });
      fs.rmSync(packDestination, { recursive: true, force: true });
    }
  });

  test("skips the orphan check for packages that ship no src directory", () => {
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-orphan-test-"));
    try {
      expect(orphanedBuildArtifacts(packageDir, ["dist/anything.js"])).toEqual([]);
    } finally {
      fs.rmSync(packageDir, { recursive: true, force: true });
    }
  });

  test("rejects pack output without a tarball", () => {
    const packDestination = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-pack-test-"));
    try {
      expect(() =>
        assertPackResult(pkg, {
          name: pkg.name,
          version: "1.2.3",
          filename: "missing.tgz",
          files: [{ path: "package.json" }, { path: "README.md" }],
        }, packDestination),
      ).toThrow(/did not create/);
    } finally {
      fs.rmSync(packDestination, { recursive: true, force: true });
    }
  });
});

describe("current launch manifest", () => {
  test("discovers all catalog-publishable packages", () => {
    const publishable = discoverPackages().filter((pkg) => pkg.catalogEntry.publishable);
    const publishableNames = publishable.map((pkg) => pkg.name);

    expect(publishable).toHaveLength(expectedPublishablePackageCount);
    expect([...publishableNames].sort()).toEqual(expectedPublishablePackageNames);
    expect(publishableNames).not.toContain("@mono-agent/tui");
    expect(publishableNames).not.toContain(`@mono-agent/${"agent"}-${"host"}`);
    // memory-mcp was retired: the BuJo recall tool is now auto-provisioned in-app
    // from the single config.memory block (no separate stdio MCP package).
    expect(publishableNames).not.toContain("@mono-agent/memory-mcp");
    // operator-console and the first-party Phoenix/OTLP extra were retired.
    expect(publishableNames).not.toContain("@mono-agent/operator-console");
    expect(publishableNames).not.toContain("@mono-agent/observability-phoenix");
    expect(publishableNames).not.toContain(`@mono-agent/${"sandbox"}`);
    expect(publishableNames).not.toContain(`@mono-agent/${"tui"}-${"adapter"}`);
    expect(publishableNames).not.toContain(`@mono-agent/${"live"}-${"adapter"}`);
    expect(publishableNames).toContain("@mono-agent/channel-operator");
    expect(publishableNames).toContain("@mono-agent/turn");
    expect(publishableNames).not.toContain("@mono-agent/runtime-adapter");
    expect(publishableNames).toContain("@mono-agent/app");
    expect(publishableNames).toContain("@mono-agent/observability");
  });

  test("validates the repository for its current release tag", async () => {
    // Derive the version from a workspace manifest so this test keeps
    // validating the real repository state across version bumps.
    const { readFileSync } = await import("node:fs");
    const { version } = JSON.parse(readFileSync(new URL("../../../packages/app/package.json", import.meta.url), "utf8"));

    const result = validateRelease({ tag: `v${version}`, silent: true });

    expect(result.publishablePackages).toHaveLength(expectedPublishablePackageCount);
    expect(result.publishablePackages.map((pkg) => pkg.name).sort()).toEqual(expectedPublishablePackageNames);
    expect(result.publishablePackages.every((pkg) => pkg.version === version)).toBe(true);
  });

  test("keeps the runtime migration baseline aligned with the package version", () => {
    const runtime = JSON.parse(fs.readFileSync(
      new URL("../../../packages/turn/package.json", import.meta.url),
      "utf8",
    ));
    const migration = fs.readFileSync(
      new URL("../../../packages/turn/MIGRATION.md", import.meta.url),
      "utf8",
    );
    const version = /^(\d+)\.(\d+)\.\d+(?:[-+].*)?$/u.exec(runtime.version);

    expect(version).not.toBeNull();
    if (version === null) {
      throw new Error(`turn version is not valid semver: ${runtime.version}`);
    }
    const expectedBaseline = `${version[1]}.${version[2]}.x`;
    expect(migration).toContain(
      `This guide describes the published \`${expectedBaseline}\` package contract.`,
    );
  });

  test("keeps canonical Pi guidance aligned with the enforced exact pins", () => {
    const guidance = fs.readFileSync(
      new URL("../../../skills/pi-upstream-recon/SKILL.md", import.meta.url),
      "utf8",
    ).replace(/\s+/gu, " ");
    const migration = fs.readFileSync(
      new URL("../../../packages/turn/MIGRATION.md", import.meta.url),
      "utf8",
    ).replace(/\s+/gu, " ");
    const app = JSON.parse(fs.readFileSync(
      new URL("../../../packages/app/package.json", import.meta.url), "utf8",
    ));
    expect(app.dependencies).not.toHaveProperty("@earendil-works/pi-ai");
    expect(app.devDependencies["@earendil-works/pi-ai"]).toBe(PINNED_RUNTIME_DEPENDENCIES["@earendil-works/pi-ai"]);
    const piAi = PINNED_RUNTIME_DEPENDENCIES["@earendil-works/pi-ai"];
    const piCore = PINNED_RUNTIME_DEPENDENCIES["@earendil-works/pi-agent-core"];

    expect(piCore).toBe("1.11.0");
    expect(guidance).toContain(
      `packages/turn\`: \`@earendil-works/pi-ai\` and \`@earendil-works/pi-agent-core\` at \`${piCore}\``,
    );
    expect(guidance).not.toContain("pi-tui");
    expect(migration).toContain(
      `The runtime exact-pins Pi AI and Pi Agent Core at \`${piCore}\``,
    );
    expect(migration).toContain(
      `exact Pi AI \`${piAi}\` and Pi Agent Core \`${piCore}\` compatibility pins inside the runtime and its engine dependency`,
    );
    expect(migration).not.toContain("`^0.80.x`");
  });

  test("keeps the release workflow statically ready for npm OIDC without claiming tokenless promotion", () => {
    const workflow = fs.readFileSync(
      new URL("../../../.github/workflows/npm-release.yml", import.meta.url),
      "utf8",
    );

    expect(workflow).toContain("id-token: write");
    expect(workflow).toContain(`test "$(npm --version)" = '11.12.1'`);
    expect(workflow).toContain("NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}");
    expect(workflow).toContain('node scripts/release/publish-release.mjs --tag "$GITHUB_REF_NAME" --from-verified');
  });
});

describe("hardened local release publish", () => {
  const head = "a".repeat(40);
  const other = "b".repeat(40);

  function fakeGit(responses, calls = []) {
    return (_command, args, options) => {
      const key = args.join(" ");
      calls.push({ key, options });
      const response = responses[key];
      if (response === undefined) {
        return { status: 1, stdout: "", stderr: `unexpected git call: ${key}` };
      }
      return typeof response === "string"
        ? { status: 0, stdout: response, stderr: "" }
        : response;
    };
  }

  test("requires a clean HEAD at the exact requested release tag", () => {
    const cleanTagged = fakeGit({
      "status --porcelain=v1 --untracked-files=all": "",
      "rev-parse HEAD": `${head}\n`,
      "rev-parse --verify refs/tags/v1.2.3^{commit}": `${head}\n`,
    });
    expect(assertReleaseGitState("v1.2.3", { spawn: cleanTagged, repo: "/repo" })).toBe(head);

    const dirty = fakeGit({
      "status --porcelain=v1 --untracked-files=all": " M package.json\n",
    });
    expect(() => assertReleaseGitState("v1.2.3", { spawn: dirty, repo: "/repo" }))
      .toThrow(/HEAD is not clean/u);

    const wrongTag = fakeGit({
      "status --porcelain=v1 --untracked-files=all": "",
      "rev-parse HEAD": `${head}\n`,
      "rev-parse --verify refs/tags/v1.2.3^{commit}": `${other}\n`,
    });
    expect(() => assertReleaseGitState("v1.2.3", { spawn: wrongTag, repo: "/repo" }))
      .toThrow(/does not point at HEAD/u);
  });

  test("requires build provenance for the exact clean HEAD", () => {
    expect(() => assertBuildMarkerForHead({ gitSha: other, sourceState: "clean" }, head))
      .toThrow(/build provenance is for/u);
    expect(() => assertBuildMarkerForHead({ gitSha: head, sourceState: "dirty" }, head))
      .toThrow(/sourceState must be clean/u);
    expect(() => assertBuildMarkerForHead({ gitSha: head, sourceState: "clean" }, head))
      .not.toThrow();
  });

  test("safely verifies current build output and dependency digests", () => {
    const marker = {
      gitSha: head,
      sourceState: "clean",
      outputDigest: "output-digest",
      dependencyDigest: "dependency-digest",
    };
    const report = { status: "ok", marker, fingerprint: "marker-fingerprint" };
    const valid = {
      repo: "/repo",
      readMarker: () => report,
      computeOutputDigest: () => "output-digest",
      computeDependencyDigest: () => "dependency-digest",
    };
    expect(() => assertCurrentBuildProvenance(head, valid)).not.toThrow();
    expect(() => assertCurrentBuildProvenance(head, {
      ...valid,
      readMarker: () => ({ status: "unsafe" }),
    })).toThrow(/marker is unsafe/u);
    expect(() => assertCurrentBuildProvenance(head, {
      ...valid,
      computeOutputDigest: () => "changed-after-pack",
    })).toThrow(/output digest does not match/u);
    expect(() => assertCurrentBuildProvenance(head, {
      ...valid,
      computeDependencyDigest: () => "changed-dependencies",
    })).toThrow(/dependency digest does not match/u);

    let reads = 0;
    expect(() => assertCurrentBuildProvenance(head, {
      ...valid,
      readMarker: () => ({
        ...report,
        fingerprint: reads++ === 0 ? "marker-fingerprint" : "replacement-fingerprint",
      }),
    })).toThrow(/marker changed during verification/u);
  });

  test("computes npm-compatible SHA-512 tarball integrity", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-integrity-test-"));
    try {
      const tarball = path.join(directory, "package.tgz");
      fs.writeFileSync(tarball, "frozen release bytes");
      expect(computeTarballIntegrity(tarball)).toBe(
        "sha512-Rm9vf6vSGsnWmxOMBDQxmAB/WyIo6WnAERp7+O/ixVBit2plzZWpw2uzuFy6ZWhJGRdyfGe/c2prtLyvCT8hKw==",
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("pins npm to the public registry and removes ambient proxy registry config", () => {
    const env = publicNpmEnvironment({
      PATH: "/bin",
      NPM_CONFIG_REGISTRY: "http://127.0.0.1:9999/",
      npm_config_userconfig: "/home/user/.npmrc",
      "npm_config_@mono-agent:registry": "http://127.0.0.1:9999/",
      NODE_AUTH_TOKEN: "not-a-real-token",
    });

    expect(env).toMatchObject({
      PATH: "/bin",
      NPM_CONFIG_REGISTRY: PUBLIC_NPM_REGISTRY,
      NPM_CONFIG_USERCONFIG: "/dev/null",
      "npm_config_@mono-agent:registry": PUBLIC_NPM_REGISTRY,
      "npm_config_//registry.npmjs.org/:_authToken": "not-a-real-token",
    });
    expect(env.npm_config_userconfig).toBeUndefined();
    expect(env.NODE_AUTH_TOKEN).toBeUndefined();
  });

  test("scrubs npm credentials from git, build, and pack subprocesses", () => {
    const authKey = "npm_config_//registry.npmjs.org/:_authToken";
    const envSource = {
      PATH: "/bin",
      NODE_AUTH_TOKEN: "not-a-real-token",
      NPM_TOKEN: "not-a-real-token",
      NPM_DEV_TOKEN: "not-a-real-token",
      [authKey]: "not-a-real-token",
    };
    const childEnvironments = [];
    const gitCalls = [];
    const cleanTagged = fakeGit({
      "status --porcelain=v1 --untracked-files=all": "",
      "rev-parse HEAD": `${head}\n`,
      "rev-parse --verify refs/tags/v1.2.3^{commit}": `${head}\n`,
    }, gitCalls);
    assertReleaseGitState("v1.2.3", {
      spawn: cleanTagged,
      repo: "/repo",
      envSource,
    });
    childEnvironments.push(...gitCalls.map((call) => call.options.env));

    runWorkspaceBuild({
      repo: "/repo",
      envSource,
      log: () => {},
      spawn: (_command, _args, options) => {
        childEnvironments.push(options.env);
        return { status: 0 };
      },
    });

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-pack-env-test-"));
    try {
      freezeReleaseTarballs(
        [{ name: "@mono-agent/example", version: "1.2.3" }],
        directory,
        {
          envSource,
          log: () => {},
          spawn: (_command, _args, options) => {
            childEnvironments.push(options.env);
            return { status: 0, stdout: "", stderr: "" };
          },
          pack: (pkg, destination, packOptions) => {
            packOptions.spawn("pnpm", ["pack"], { encoding: "utf8" });
            const tarballPath = path.join(destination, "example.tgz");
            fs.writeFileSync(tarballPath, "tarball");
            return { name: pkg.name, version: pkg.version, tarballPath };
          },
        },
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }

    expect(childEnvironments.length).toBeGreaterThan(0);
    for (const env of childEnvironments) {
      expect(env.NODE_AUTH_TOKEN).toBeUndefined();
      expect(env.NPM_TOKEN).toBeUndefined();
      expect(env.NPM_DEV_TOKEN).toBeUndefined();
      expect(env[authKey]).toBeUndefined();
      expect(env.PATH).toBe("/bin");
    }
  });

  test("refuses to prepare artifacts when the launching process has an npm credential", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-prepare-no-auth-"));
    const { version } = JSON.parse(fs.readFileSync(new URL("../../../packages/app/package.json", import.meta.url), "utf8"));
    try {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL("../publish-release.mjs", import.meta.url)),
        "--tag", `v${version}`, "--prepare-frozen", path.join(directory, "artifact")], {
        env: { ...process.env, NODE_AUTH_TOKEN: "fictional-token" }, encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("preparation must run without npm credentials");
      expect(result.stdout).not.toContain("pnpm run build");
      expect(fs.existsSync(path.join(directory, "artifact/manifest.json"))).toBe(false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  function withFrozenArtifact(testArtifact) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-agent-frozen-artifact-"));
    try {
      const source = path.join(root, "upload");
      const directory = path.join(root, "download");
      fs.mkdirSync(source);
      const tag = "v1.2.3";
      const publishablePackages = [packageRecord({ name: "@mono-agent/z" }), packageRecord({ name: "@mono-agent/a" })];
      const frozenPackages = publishablePackages.map((pkg, index) => {
        const tarballPath = path.join(source, `package-${index}.tgz`);
        fs.writeFileSync(tarballPath, `fixture content ${index}`);
        return { ...pkg, tarballPath, integrity: computeTarballIntegrity(tarballPath) };
      });
      const expectedDigest = writeFrozenReleaseManifest(source, { tag, head, frozenPackages });
      fs.cpSync(source, directory, { recursive: true });
      testArtifact({ source, directory, options: { tag, head, expectedDigest, publishablePackages }, frozenPackages });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  test("checks a transferred artifact against its independent digest and local dependency order", () => {
    withFrozenArtifact(({ directory, options, frozenPackages }) => {
      const loaded = readVerifiedReleaseTarballs(directory, options);
      expect(loaded).toEqual(frozenPackages.map((pkg) => ({
        ...pkg, tarballPath: path.join(directory, path.basename(pkg.tarballPath)),
      })));
      expect(Object.isFrozen(loaded)).toBe(true);
      expect(() => readVerifiedReleaseTarballs(directory, { ...options, expectedDigest: undefined }))
        .toThrow(/Expected a SHA-256 manifest digest/u);
      expect(() => readVerifiedReleaseTarballs(directory, { ...options, head: other }))
        .toThrow(/exact tagged release/u);
      expect(() => readVerifiedReleaseTarballs(directory, { ...options, tag: "v1.2.4" }))
        .toThrow(/exact tagged release/u);
      expect(() => readVerifiedReleaseTarballs(directory, { ...options, publishablePackages: [...options.publishablePackages].reverse() }))
        .toThrow(/Unexpected package/u);
      fs.writeFileSync(path.join(directory, "extra.tgz"), "not verified");
      expect(() => readVerifiedReleaseTarballs(directory, options)).toThrow(/exactly the expected files/u);
    });
  });

  test("rejects corruption of the tarballs, a symlink, and tampering with the manifest itself", () => {
    withFrozenArtifact(({ source, directory, options }) => {
      const tgz = path.join(directory, "package-0.tgz");
      fs.writeFileSync(tgz, "changed");
      expect(() => readVerifiedReleaseTarballs(directory, options)).toThrow(/frozen tarball changed/u);
      fs.unlinkSync(tgz);
      fs.symlinkSync(path.join(source, "package-0.tgz"), tgz);
      expect(() => readVerifiedReleaseTarballs(directory, options)).toThrow(/frozen tarball changed/u);

      const manifestFile = path.join(directory, "manifest.json");
      const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      manifest.packages[0].file = "../upload/package-0.tgz";
      fs.chmodSync(manifestFile, 0o644);
      const bytes = JSON.stringify(manifest);
      fs.writeFileSync(manifestFile, bytes);
      expect(() => readVerifiedReleaseTarballs(directory, options)).toThrow(/manifest digest mismatch/u);
      const tamperedDigest = createHash("sha256").update(bytes).digest("hex");
      expect(() => readVerifiedReleaseTarballs(directory, { ...options, expectedDigest: tamperedDigest }))
        .toThrow(/Invalid filename/u);
    });
  });

  test("fails a partial retry on integrity mismatch before any registry mutation", async () => {
    const frozenPackages = [
      { name: "@mono-agent/a", version: "1.2.3", integrity: "sha512-a" },
      { name: "@mono-agent/b", version: "1.2.3", integrity: "sha512-b" },
    ];
    const mutations = [];

    await expect(executeFrozenPublish({
      frozenPackages,
      dryRun: false,
      stagingTag: "mono-agent-stage-1-2-3",
      finalDistTag: "latest",
      readIntegrity: (pkg) => (pkg.name.endsWith("/a") ? "sha512-wrong" : null),
      publishTarball: (pkg) => mutations.push(`publish:${pkg.name}`),
      waitForIntegrity: (pkg) => pkg.integrity,
      promote: (pkg) => mutations.push(`promote:${pkg.name}`),
      log: () => {},
    })).rejects.toThrow(/exists with integrity sha512-wrong/u);
    expect(mutations).toEqual([]);
  });

  test("stages missing packages, verifies the complete set, then promotes", async () => {
    const frozenPackages = [
      { name: "@mono-agent/a", version: "1.2.3", integrity: "sha512-a" },
      { name: "@mono-agent/b", version: "1.2.3", integrity: "sha512-b" },
    ];
    const operations = [];

    await executeFrozenPublish({
      frozenPackages,
      dryRun: false,
      stagingTag: "mono-agent-stage-1-2-3",
      finalDistTag: "latest",
      readIntegrity: (pkg) => {
        operations.push(`inspect:${pkg.name}`);
        return pkg.name.endsWith("/a") ? pkg.integrity : null;
      },
      publishTarball: (pkg, options) => {
        operations.push(`publish:${pkg.name}:${options.distTag}`);
      },
      waitForIntegrity: (pkg) => {
        operations.push(`verify:${pkg.name}`);
        return pkg.integrity;
      },
      promote: (pkg, distTag) => {
        operations.push(`promote:${pkg.name}:${distTag}`);
      },
      log: () => {},
    });

    expect(operations).toEqual([
      "inspect:@mono-agent/a",
      "inspect:@mono-agent/b",
      "publish:@mono-agent/b:mono-agent-stage-1-2-3",
      "verify:@mono-agent/a",
      "verify:@mono-agent/b",
      "promote:@mono-agent/a:latest",
      "promote:@mono-agent/b:latest",
    ]);
    expect(stagingDistTagForRelease("v1.2.3-beta.1")).toBe("mono-agent-stage-1-2-3-beta-1");
  });

  test("keeps dry-run publication non-mutating and skips registry inspection", async () => {
    const frozenPackages = [
      { name: "@mono-agent/a", version: "1.2.3", integrity: "sha512-a" },
    ];
    const operations = [];

    await executeFrozenPublish({
      frozenPackages,
      dryRun: true,
      stagingTag: "mono-agent-stage-1-2-3",
      finalDistTag: "latest",
      readIntegrity: () => {
        throw new Error("dry run must not inspect npm");
      },
      publishTarball: (pkg, options) => operations.push({ name: pkg.name, ...options }),
      waitForIntegrity: () => {
        throw new Error("dry run must not wait for npm");
      },
      promote: () => {
        throw new Error("dry run must not promote");
      },
      log: () => {},
    });

    expect(operations).toEqual([{
      name: "@mono-agent/a",
      distTag: "mono-agent-stage-1-2-3",
      dryRun: true,
    }]);
  });
});

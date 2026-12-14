import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { assertPackedDependencyResolution, PINNED_PLATFORM_DEPENDENCIES } from "../dependency-policy.mjs";
import {
  assertIsolatedInstallLayout,
  assertMinimumNodeRuntime,
  assertPackedReleaseMetadata,
  buildIsolatedConsumerManifest,
  buildPackedConsumerManifest,
  declaredInternalPackageClosure,
  declaredInternalPackageNames,
  packedConsumerCommands,
  parsePackedConsumerArgs,
  runIsolatedPackedConsumers,
  runPackedConsumerVerification,
  verifyPackedHostTypes,
} from "../verify-packed-consumer.mjs";
import { expectedPackedAgentBrowser } from "../fixtures/packed-consumer/agent-browser.mjs";
import { assertPackedAgentBrowserInstall, hostPlatformPackage, packedConsumerParent } from "../packed-agent-browser.mjs";
import {
  parsePackedSmokeArgs,
  publicExportSpecifiers,
} from "../fixtures/packed-consumer/public-exports.mjs";

import { validateRelease } from "../validate-release.mjs";

const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("packed consumer verification", () => {
  test("parses the release tag and exact-minimum guard", () => {
    expect(parsePackedConsumerArgs(["--", "--tag", "v1.2.3", "--require-minimum"])).toEqual({
      tag: "v1.2.3",
      requireMinimum: true,
    });
    expect(() => parsePackedConsumerArgs(["--tag"])).toThrow(/--tag requires a value/u);
    expect(() => parsePackedConsumerArgs(["--unknown"])).toThrow(/Unknown argument/u);
  });

  test("requires the exact minimum when the proof flag is used", () => {
    expect(() => assertMinimumNodeRuntime("24.15.0")).not.toThrow();
    expect(() => assertMinimumNodeRuntime("24.14.0")).toThrow(/must run on Node\.js 24\.15\.0/u);
    expect(() => assertMinimumNodeRuntime("24.0.0")).toThrow(/current Node\.js is 24\.0\.0/u);
  });

  test.each([false, true])("checks app declarations only in an app-reachable installed consumer (app=%s)", (includeApp) => {
    const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), "packed-app-declarations-"));
    temporaryDirectories.push(consumerDir);
    fs.mkdirSync(path.join(consumerDir, "host-type-output"));
    fs.writeFileSync(path.join(consumerDir, "host-type-output/host-types-only.js"), "export {};\n");
    if (includeApp) {
      const installedApp = path.join(consumerDir, "node_modules/@mono-agent/app");
      fs.mkdirSync(installedApp, { recursive: true });
      fs.writeFileSync(path.join(installedApp, "package.json"), "{}\n");
    }
    let compilerArgs;
    verifyPackedHostTypes(consumerDir, (_command, args) => {
      compilerArgs = args;
      return { status: 0 };
    });
    expect(compilerArgs).toEqual(expect.arrayContaining(["host-contract.ts", "host-types-only.ts", "engine-contract.ts"]));
    expect(compilerArgs.includes("app-contract.ts")).toBe(includeApp);
  });

  test("builds a deterministic all-tarball consumer manifest", () => {
    const manifest = buildPackedConsumerManifest(
      {
        name: "consumer",
        engines: { node: ">=24.15.0" },
      },
      [
        { name: "@mono-agent/z", tarballPath: "/tmp/z.tgz" },
        { name: "@mono-agent/a", tarballPath: "/tmp/a.tgz" },
      ],
    );

    expect(manifest.dependencies).toEqual({
      "@mono-agent/a": "file:/tmp/a.tgz",
      "@mono-agent/z": "file:/tmp/z.tgz",
    });
    expect(() => buildPackedConsumerManifest({ engines: { node: ">=20" } }, [])).toThrow(
      /template engines\.node must be >=24\.15\.0/u,
    );
  });

  test("installs the full supplied frozen tarball set without repacking or falling back", () => {
    const { version } = JSON.parse(fs.readFileSync(new URL("../../../packages/app/package.json", import.meta.url), "utf8"));
    const tag = `v${version}`;
    const { publishablePackages } = validateRelease({ tag, silent: true });
    const packedPackages = publishablePackages.map((pkg, index) => ({
      name: pkg.name, version: pkg.version, tarballPath: `/frozen/${index}.tgz`,
    }));
    const options = {
      parsed: { tag, requireMinimum: false },
      consumerParent: () => fs.realpathSync(os.tmpdir()),
      packOptions: { spawn: () => { throw new Error("must not repack"); } },
      spawn: (command, args, { cwd }) => {
        expect([command, args[0]]).toEqual(["npm", "install"]);
        const consumer = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
        expect(consumer.dependencies).toEqual(Object.fromEntries(packedPackages.map((pkg) => [pkg.name, `file:${pkg.tarballPath}`])));
        throw new Error("observed exact install inputs");
      },
    };
    expect(() => runPackedConsumerVerification({ ...options, packedPackages })).toThrow(/observed exact install inputs/u);
    expect(() => runPackedConsumerVerification({ ...options, packedPackages: packedPackages.slice(1) }))
      .toThrow(/one distinct frozen tarball/u);
    const [first, ...rest] = packedPackages;
    expect(() => runPackedConsumerVerification({ ...options, packedPackages: [{ ...first, version: "0.0.0" }, ...rest] }))
      .toThrow(/invalid frozen tarball/u);
  });

  test("derives every concrete runtime export from a packed manifest", () => {
    expect(publicExportSpecifiers("@mono-agent/example", {
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./feature": { types: "./dist/feature.d.ts", default: "./dist/feature.js" },
        "./package.json": "./package.json",
        "./blocked": null,
      },
    })).toEqual([
      "@mono-agent/example",
      "@mono-agent/example/feature",
      "@mono-agent/example/package.json",
    ]);
    expect(publicExportSpecifiers("create-example", { bin: { create: "./cli.js" } })).toEqual([]);
    expect(publicExportSpecifiers("legacy-example", { main: "./index.js" })).toEqual(["legacy-example"]);
    expect(() => publicExportSpecifiers("@mono-agent/example", {
      exports: { "./features/*": "./dist/features/*.js" },
    })).toThrow(/wildcard export/u);
    expect(parsePackedSmokeArgs(["--target", "@mono-agent/example"])).toEqual({
      target: "@mono-agent/example",
      agentBrowser: null,
    });
    expect(() => parsePackedSmokeArgs(["--target"])).toThrow(/requires a package name/u);
    for (const agentBrowser of ["installed", "omitted"]) {
      expect(parsePackedSmokeArgs(["--agent-browser", agentBrowser])).toEqual({ target: null, agentBrowser });
    }
    for (const argv of [["--agent-browser"], ["--agent-browser", "present"], ["--agent-browser", "--target"]]) {
      expect(() => parsePackedSmokeArgs(argv)).toThrow(/--agent-browser requires installed or omitted/u);
    }
  });

  test("builds an isolated manifest with only the target as a direct dependency", () => {
    const template = { name: "consumer", engines: { node: ">=24.15.0" } };
    const packedPackages = [
      { name: "@mono-agent/target", tarballPath: "/tmp/target.tgz" },
      { name: "@mono-agent/declared", tarballPath: "/tmp/declared.tgz" },
      { name: "@mono-agent/peer", tarballPath: "/tmp/peer.tgz" },
      { name: "@mono-agent/hidden", tarballPath: "/tmp/hidden.tgz" },
    ];

    const manifest = buildIsolatedConsumerManifest(
      template,
      { name: "@mono-agent/target" },
      packedPackages,
    );

    expect(manifest.dependencies).toEqual({
      "@mono-agent/target": "file:/tmp/target.tgz",
    });
    expect(manifest.overrides).toEqual({
      "@mono-agent/declared": "file:/tmp/declared.tgz",
      "@mono-agent/hidden": "file:/tmp/hidden.tgz",
      "@mono-agent/peer": "file:/tmp/peer.tgz",
    });
    expect(manifest.dependencies["@mono-agent/hidden"]).toBeUndefined();
    expect(declaredInternalPackageNames({
      dependencies: { "@mono-agent/declared": "1.2.3" },
      peerDependencies: { "@mono-agent/peer": "1.2.3" },
    }, packedPackages)).toEqual([
      "@mono-agent/declared",
      "@mono-agent/peer",
    ]);
  });

  test("ships four concrete host entrypoints without a forwarding package", () => {
    const runtime = JSON.parse(fs.readFileSync(new URL("../../../packages/turn/package.json", import.meta.url), "utf8"));
    for (const [subpath, file] of [["host", "index"], ["host/config", "config"], ["host/types", "types"], ["host/sandbox", "sandbox/index"]]) {
      expect(runtime.exports[`./${subpath}`]).toEqual({ types: `./dist/host/${file}.d.ts`, default: `./dist/host/${file}.js` });
      expect(Object.keys(runtime.exports[`./${subpath}`])).toEqual(["types", "default"]);
    }
    expect(runtime.files).toContain("dist/**/*.mjs");
    expect(runtime.dependencies).not.toHaveProperty("@mono-agent/runtime-adapter");
    expect(fs.existsSync(new URL("../../../packages/runtime-adapter", import.meta.url))).toBe(false);
  });

  test("ships exactly three engine entrypoints from runtime, excluding engine tests", () => {
    const runtime = JSON.parse(fs.readFileSync(new URL("../../../packages/turn/package.json", import.meta.url), "utf8"));
    const expected = ["./engine", "./engine/sessions.js", "./engine/owned-fs.js"];
    expect(Object.keys(runtime.exports).filter((key) => key.startsWith("./engine"))).toEqual(expected);
    for (const [subpath, file] of [["engine", "index"], ["engine/sessions.js", "sessions"], ["engine/owned-fs.js", "owned-fs"]]) {
      expect(runtime.exports[`./${subpath}`]).toEqual({ types: `./dist/engine/${file}.d.ts`, default: `./dist/engine/${file}.js` });
      expect(Object.keys(runtime.exports[`./${subpath}`])).toEqual(["types", "default"]);
    }
    expect(runtime.files).toContain("!dist/**/__tests__/**");
    for (const entry of [...Object.values(runtime.exports), ...Object.values(runtime.imports)]) {
      expect(entry.types).toMatch(/^\.\/dist\//);
      expect(entry.default).toMatch(/^\.\/dist\//);
    }
  });

  test("keeps provider interoperability on the runtime-owned public boundary", async () => {
    const runtimeManifestUrl = new URL(
      "../../../packages/turn/package.json",
      import.meta.url,
    );
    const runtime = JSON.parse(fs.readFileSync(runtimeManifestUrl, "utf8"));
    const packedRuntime = {
      name: runtime.name,
      tarballPath: "/tmp/mono-agent-agent-runtime.tgz",
    };
    const consumer = buildIsolatedConsumerManifest(
      {
        name: "runtime-only-consumer",
        version: "0.0.0",
        private: true,
        type: "module",
        engines: { node: ">=24.15.0" },
      },
      packedRuntime,
      [packedRuntime],
    );

    expect(consumer.dependencies).toEqual({
      "@mono-agent/turn": "file:/tmp/mono-agent-agent-runtime.tgz",
    });
    expect(consumer.dependencies).not.toHaveProperty("@earendil-works/pi-ai");
    expect(consumer.dependencies).not.toHaveProperty("@earendil-works/pi-agent-core");
    expect(runtime.dependencies).toMatchObject({
      "@earendil-works/pi-ai": "1.10.0",
      "@earendil-works/pi-agent-core": "1.10.0",
    });
    expect(runtime.dependencies).not.toHaveProperty("@mono-agent/engine");
    expect(fs.existsSync(new URL("../../../packages/engine", import.meta.url))).toBe(false);

    const packedImports = publicExportSpecifiers(runtime.name, runtime);
    expect(packedImports.sort()).toEqual([
      "@mono-agent/turn", "@mono-agent/turn/ai", "@mono-agent/turn/agent", "@mono-agent/turn/tools",
      "@mono-agent/turn/host", "@mono-agent/turn/host/config", "@mono-agent/turn/host/types", "@mono-agent/turn/host/sandbox",
      "@mono-agent/turn/engine", "@mono-agent/turn/engine/sessions.js", "@mono-agent/turn/engine/owned-fs.js",
    ].sort());

    const ai = await import(publicRuntimeExportUrl(runtimeManifestUrl, runtime, "./ai"));
    for (const exportName of [
      "getPiBuiltinModel",
      "listPiBuiltinModels",
      "loginPiOAuth",
      "reasoningLevelsForPiModel",
      "resolvePiOAuthApiKey",
    ]) {
      expect(ai[exportName], `${exportName} must be exported by the public AI barrel`).toBeTypeOf("function");
    }
    const listedPiModels = ai.listPiBuiltinModels("anthropic");
    expect(listedPiModels.length).toBeGreaterThan(0);
    expect(ai.getPiBuiltinModel("anthropic", listedPiModels[0].id)).toEqual(listedPiModels[0]);
    expect(listedPiModels.some((model) =>
      Object.values(model.thinkingLevelMap || {}).some((value) => value === null),
    )).toBe(true);
    const tieredPiModel = ai.listPiBuiltinModels("openai").find(
      (model) => Array.isArray(model.cost?.tiers) && model.cost.tiers.length > 0,
    );
    expect(tieredPiModel?.cost.tiers[0]).toMatchObject({
      inputTokensAbove: expect.any(Number),
      input: expect.any(Number),
      output: expect.any(Number),
      cacheRead: expect.any(Number),
      cacheWrite: expect.any(Number),
    });

    const codexClient = await import(publicRuntimeExportUrl(
      runtimeManifestUrl,
      runtime,
      "./ai",
    ));
    expect(codexClient.createCodexAppServerClient).toBeTypeOf("function");
  });

  test("derives the complete declared internal dependency closure", () => {
    const manifests = new Map([
      ["@mono-agent/target", { dependencies: { "@mono-agent/direct": "1.2.3" } }],
      ["@mono-agent/direct", { optionalDependencies: { "@mono-agent/transitive": "1.2.3" } }],
      ["@mono-agent/transitive", {}],
      ["@mono-agent/unrelated", {}],
    ]);

    expect(declaredInternalPackageClosure("@mono-agent/target", manifests)).toEqual([
      "@mono-agent/direct",
      "@mono-agent/target",
      "@mono-agent/transitive",
    ]);
    expect(() => declaredInternalPackageClosure("@mono-agent/missing", manifests)).toThrow(
      /Packed manifest missing/u,
    );
  });

  test("requires exact release repository metadata in the packed manifest", () => {
    const pkg = {
      name: "@mono-agent/example",
      version: "1.2.3",
      relativeDir: "packages/example",
    };
    const manifest = {
      name: pkg.name,
      version: pkg.version,
      repository: {
        type: "git",
        url: "git+https://github.com/robertsreberski/mono-agent.git",
        directory: pkg.relativeDir,
      },
    };

    expect(() => assertPackedReleaseMetadata(pkg, manifest)).not.toThrow();
    expect(() => assertPackedReleaseMetadata(pkg, {
      ...manifest,
      repository: { ...manifest.repository, directory: "packages/wrong" },
    })).toThrow(/Packed @mono-agent\/example repository must be/u);
  });

  test("isolated packed install exposes an undeclared dependency masked by the combined consumer", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "packed-isolation-regression-"));
    temporaryDirectories.push(root);
    const target = packSyntheticPackage(root, {
      name: "@mono-agent/target",
      version: "1.2.3",
      type: "module",
      exports: { ".": "./index.js" },
    }, 'import { hidden } from "@mono-agent/hidden"; export { hidden };\n');
    const hidden = packSyntheticPackage(root, {
      name: "@mono-agent/hidden",
      version: "1.2.3",
      type: "module",
      exports: { ".": "./index.js" },
    }, "export const hidden = true;\n");
    const template = {
      name: "consumer",
      version: "0.0.0",
      private: true,
      type: "module",
      engines: { node: ">=24.15.0" },
    };

    const combinedDir = path.join(root, "combined");
    fs.mkdirSync(combinedDir);
    writeJson(path.join(combinedDir, "package.json"), buildPackedConsumerManifest(
      template,
      [target, hidden],
    ));
    expect(runNpmInstall(combinedDir).status).toBe(0);
    expect(importPackage(combinedDir, target.name).status).toBe(0);

    const isolatedDir = path.join(root, "isolated");
    fs.mkdirSync(isolatedDir);
    const isolatedManifest = buildIsolatedConsumerManifest(
      template,
      target,
      [target, hidden],
    );
    writeJson(path.join(isolatedDir, "package.json"), isolatedManifest);
    expect(runNpmInstall(isolatedDir).status).toBe(0);
    expect(() => assertIsolatedInstallLayout(
      isolatedDir,
      target.name,
      declaredInternalPackageClosure(target.name, new Map([
        [target.name, target.packageJson],
        [hidden.name, hidden.packageJson],
      ])),
      [target.name, hidden.name],
    )).not.toThrow();
    const isolatedImport = importPackage(isolatedDir, target.name);
    expect(isolatedImport.status).not.toBe(0);
    expect(isolatedImport.stderr).toMatch(/Cannot find package '@mono-agent\/hidden'/u);
  });

  test("accepts exact packed Pi pins and their actual installed resolution", () => {
    const fixture = packedDependencyFixture();

    expect(() =>
      assertPackedDependencyResolution(fixture.consumerDir, fixture.packages),
    ).not.toThrow();
  });

  test("does not resolve development-only Pi from the packed app", () => {
    const fixture = packedDependencyFixture({ rootPiVersion: "0.80.8", nestedRuntimePiVersion: "1.10.0" });
    expect(() => assertPackedDependencyResolution(fixture.consumerDir, fixture.packages)).not.toThrow();
  });

  test("rejects an incompatible host Pi copy that rewires Pi Agent Core", () => {
    const fixture = packedDependencyFixture({
      rootPiVersion: "0.80.8",
      nestedCorePiVersion: null,
      nestedRuntimePiVersion: "1.10.0",
    });
    const runtimePackages = fixture.packages.filter(
      (pkg) => pkg.name === "@mono-agent/turn",
    );

    expect(runtimePackages).toHaveLength(1);
    expect(() =>
      assertPackedDependencyResolution(fixture.consumerDir, runtimePackages),
    ).toThrow(
      "Packed consumer resolved @earendil-works/pi-ai@0.80.8 from @earendil-works/pi-agent-core@1.10.0; expected 1.10.0",
    );
  });

  test("rejects a packed manifest that can float to a newer Pi runtime", () => {
    const fixture = packedDependencyFixture({ runtimePiRange: "^1.10.0" });

    expect(() =>
      assertPackedDependencyResolution(fixture.consumerDir, fixture.packages),
    ).toThrow(
      /Packed @mono-agent\/turn dependencies\.@earendil-works\/pi-ai must remain 1\.10\.0; found \^1\.10\.0/u,
    );
  });

  test("rejects an incompatible Pi AI nested under the pinned core", () => {
    const fixture = packedDependencyFixture({ nestedCorePiVersion: "0.80.8" });

    expect(() =>
      assertPackedDependencyResolution(fixture.consumerDir, fixture.packages),
    ).toThrow(
      /resolved @earendil-works\/pi-ai@0\.80\.8 from @earendil-works\/pi-agent-core@1\.10\.0; expected 1\.10\.0/u,
    );
  });

  test("rejects a packed app that drops, floats or adds to its agent-browser platform pins", () => {
    const { "@agent-browser/cli-linux-x64-gnu": _dropped, ...withoutOne } = APP_PLATFORM_PINS;
    for (const [appOptionalDependencies, message] of [
      [withoutOne, "Packed @mono-agent/app optionalDependencies.@agent-browser/cli-linux-x64-gnu must pin 0.45.0 exactly; found (missing)"],
      [{ ...APP_PLATFORM_PINS, "@agent-browser/cli-darwin-arm64": "^0.45.0" },
        "Packed @mono-agent/app optionalDependencies.@agent-browser/cli-darwin-arm64 must pin 0.45.0 exactly; found ^0.45.0"],
      [{ ...APP_PLATFORM_PINS, "@agent-browser/cli-linux-x64-musl": "0.45.0" },
        "Packed @mono-agent/app optionalDependencies.@agent-browser/cli-linux-x64-musl is not a pinned agent-browser platform package"],
      [{ ...APP_PLATFORM_PINS, "agent-browser": "0.45.0" },
        "Packed @mono-agent/app optionalDependencies.agent-browser must not be declared; Mono Agent uses only its pinned agent-browser platform packages"],
    ]) {
      const fixture = packedDependencyFixture({ appOptionalDependencies });
      expect(() => assertPackedDependencyResolution(fixture.consumerDir, fixture.packages)).toThrow(message);
    }
  });
});

describe("packed agent-browser install", () => {
  // Inert synthetic layouts as npm leaves them: a fictional executable pinned
  // by this test, never run; nothing is installed or fetched.
  const BYTES = Buffer.from("#!/bin/sh\n# Fictional agent-browser stand-in. Never executed.\nexit 97\n");
  const HOST_PACKAGE = "@agent-browser/cli-linux-x64-gnu";
  const linuxGlibc = { platform: "linux", arch: "x64", glibc: () => true };
  const pinned = {
    ...PINNED_PLATFORM_DEPENDENCIES,
    packages: Object.fromEntries(Object.entries(PINNED_PLATFORM_DEPENDENCIES.packages).map(([name, pin]) =>
      [name, { ...pin, executable: { size: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex") } }])),
  };
  const notices = `${Object.entries(APP_PLATFORM_PINS).map(([name, version]) => `${name}@${version}`).join("\n")}\nApache-2.0 MPL-2.0 GPL-3.0-only\n`;
  const check = (consumerDir, expectation, host = linuxGlibc) =>
    assertPackedAgentBrowserInstall(consumerDir, { expect: expectation, host, pinned });

  function consumer({ placement = "beside", name = HOST_PACKAGE, install = true, manifest = {} } = {}) {
    const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), "packed-agent-browser-"));
    temporaryDirectories.push(consumerDir);
    const app = path.join(consumerDir, "node_modules", "@mono-agent", "app");
    fs.mkdirSync(app, { recursive: true });
    writeJson(path.join(app, "package.json"), { name: "@mono-agent/app", version: "1.2.3", optionalDependencies: APP_PLATFORM_PINS });
    fs.writeFileSync(path.join(app, "THIRD_PARTY_NOTICES.md"), notices);
    if (!install) return { consumerDir, app };
    const pin = PINNED_PLATFORM_DEPENDENCIES.packages[name];
    const dir = path.join(placement === "beside" ? consumerDir : app, "node_modules", ...name.split("/"));
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    writeJson(path.join(dir, "package.json"), { name, version: pin?.version ?? "0.45.0", os: [pin?.os ?? "linux"], cpu: [pin?.cpu ?? "x64"],
      ...(pin?.libc === undefined ? {} : { libc: [pin.libc] }), ...manifest });
    const executable = path.join(dir, "bin", "agent-browser");
    fs.writeFileSync(executable, BYTES, { mode: 0o755 });
    fs.chmodSync(executable, 0o755);
    return { consumerDir, app, dir, executable };
  }

  test("maps only npm's own platform, architecture and glibc choice to a pinned package", () => {
    expect(hostPlatformPackage(linuxGlibc)).toBe(HOST_PACKAGE);
    expect(hostPlatformPackage({ platform: "linux", arch: "arm64", glibc: () => true })).toBe("@agent-browser/cli-linux-arm64-gnu");
    expect(hostPlatformPackage({ platform: "linux", arch: "x64", glibc: () => false })).toBeUndefined();
    expect(hostPlatformPackage({ platform: "darwin", arch: "arm64", glibc: () => { throw new Error("libc is never read off Linux"); } }))
      .toBe("@agent-browser/cli-darwin-arm64");
    expect(hostPlatformPackage({ platform: "darwin", arch: "x64", glibc: () => false })).toBe("@agent-browser/cli-darwin-x64");
    for (const [platform, arch] of [["win32", "x64"], ["linux", "ia32"], ["freebsd", "x64"]]) {
      expect(hostPlatformPackage({ platform, arch, glibc: () => true })).toBeUndefined();
    }
  });

  test("accepts exactly the host's pinned copy, beside or inside the app, with the notices and no wrapper", () => {
    for (const placement of ["beside", "inside"]) {
      const fixture = consumer({ placement });
      expect(check(fixture.consumerDir, "installed")).toEqual({ packageName: HOST_PACKAGE, executable: fixture.executable });
      expect(expectedPackedAgentBrowser(fixture.app, fixture.consumerDir, HOST_PACKAGE)).toBe(fs.realpathSync(fixture.executable));
    }
    // A host without a pin installs nothing, and that is all it may have.
    const bare = consumer({ install: false });
    expect(() => expectedPackedAgentBrowser(bare.app, bare.consumerDir, HOST_PACKAGE)).toThrow(/exactly one/u);
    expect(check(bare.consumerDir, "installed", { platform: "win32", arch: "x64", glibc: () => false }))
      .toEqual({ packageName: undefined, executable: undefined });
    // The missing-copy check requires both npm placements to be empty.
    expect(check(bare.consumerDir, "omitted")).toEqual({ packageName: undefined, executable: undefined });
    expect(() => check(bare.consumerDir, "installed")).toThrow(/must be \["@agent-browser\/cli-linux-x64-gnu"\] \(installed\); found \[\]/u);
    expect(() => check(consumer().consumerDir, "omitted")).toThrow(/must be \[\] \(omitted\); found \["@agent-browser\/cli-linux-x64-gnu"\]/u);
    expect(() => check(bare.consumerDir, "absent")).toThrow(/Unknown agent-browser expectation/u);
  });

  test("refuses another platform's copy, an unpinned package, a wrapper or a shim", () => {
    expect(() => check(consumer({ name: "@agent-browser/cli-darwin-arm64" }).consumerDir, "installed"))
      .toThrow(/must be \["@agent-browser\/cli-linux-x64-gnu"\] \(installed\); found \["@agent-browser\/cli-darwin-arm64"\]/u);
    expect(() => check(consumer({ name: "@agent-browser/cli-linux-x64-musl" }).consumerDir, "installed"))
      .toThrow(/installed unpinned @agent-browser\/cli-linux-x64-musl/u);
    const both = consumer();
    const second = consumer({ placement: "inside" });
    fs.cpSync(path.join(second.app, "node_modules"), path.join(both.app, "node_modules"), { recursive: true });
    expect(() => expectedPackedAgentBrowser(both.app, both.consumerDir, HOST_PACKAGE)).toThrow(/exactly one/u);
    expect(() => check(both.consumerDir, "installed")).toThrow(/found \["@agent-browser\/cli-linux-x64-gnu","@agent-browser\/cli-linux-x64-gnu"\]/u);
    for (const entry of [["node_modules", "agent-browser"], ["node_modules", ".bin", "agent-browser"],
      ["node_modules", "@mono-agent", "app", "node_modules", ".bin", "agent-browser"]]) {
      const fixture = consumer();
      fs.mkdirSync(path.dirname(path.join(fixture.consumerDir, ...entry)), { recursive: true });
      fs.writeFileSync(path.join(fixture.consumerDir, ...entry), "#!/bin/sh\n");
      expect(() => check(fixture.consumerDir, "installed")).toThrow(/must not install/u);
    }
  });

  test("refuses a copy that is linked, scripted, misdeclared, hard-linked, writable or not the pinned bytes", () => {
    const linked = consumer();
    const elsewhere = path.join(linked.consumerDir, "elsewhere");
    fs.renameSync(linked.dir, elsewhere);
    fs.symlinkSync(elsewhere, linked.dir, "dir");
    expect(() => check(linked.consumerDir, "installed")).toThrow(/must be a real npm package directory/u);
    for (const [manifest, message] of [[{ version: "0.45.1" }, /manifest does not match its pin/u], [{ libc: ["musl"] }, /manifest does not match/u],
      [{ cpu: ["arm64"] }, /manifest does not match/u], [{ bin: { "agent-browser": "bin/agent-browser" } }, /must not declare bin/u],
      [{ scripts: { postinstall: "node install.js" } }, /must not declare scripts/u], [{ dependencies: { other: "1.0.0" } }, /must not declare dependencies/u]]) {
      expect(() => check(consumer({ manifest }).consumerDir, "installed")).toThrow(message);
    }
    const hardLinked = consumer();
    fs.linkSync(hardLinked.executable, path.join(hardLinked.consumerDir, "second-link"));
    expect(() => check(hardLinked.consumerDir, "installed")).toThrow(/single-link executable/u);
    for (const mode of [0o775, 0o757, 0o644, 0o4755]) {
      const fixture = consumer();
      fs.chmodSync(fixture.executable, mode);
      expect(() => check(fixture.consumerDir, "installed"), mode.toString(8)).toThrow(/single-link executable/u);
    }
    const otherOwner = consumer();
    expect(() => assertPackedAgentBrowserInstall(otherOwner.consumerDir, { expect: "installed", host: linuxGlibc, pinned, uid: process.getuid() + 1 }))
      .toThrow(/owned by this user/u);
    const changed = consumer();
    fs.writeFileSync(changed.executable, Buffer.from(BYTES.toString("utf8").replace("97", "98")));
    expect(() => check(changed.consumerDir, "installed")).toThrow(/does not match its pinned size and SHA-256/u);
    // The real pins are the released executables, never these bytes.
    expect(() => assertPackedAgentBrowserInstall(consumer().consumerDir, { expect: "installed", host: linuxGlibc }))
      .toThrow(/does not match its pinned size and SHA-256/u);
  });

  test("requires the app's notices to name every pinned package and license", () => {
    const missing = consumer();
    fs.rmSync(path.join(missing.app, "THIRD_PARTY_NOTICES.md"));
    expect(() => check(missing.consumerDir, "installed")).toThrow(/missing THIRD_PARTY_NOTICES\.md/u);
    for (const text of ["@agent-browser/cli-darwin-x64@0.45.0", "MPL-2.0", "GPL-3.0-only"]) {
      const fixture = consumer();
      fs.writeFileSync(path.join(fixture.app, "THIRD_PARTY_NOTICES.md"), notices.replace(text, ""));
      expect(() => check(fixture.consumerDir, "installed"), text).toThrow(`must name ${text}`);
    }
  });

  test("installs consumers only where the app trusts its own location, without weakening that trust", () => {
    const directory = (uid, mode) => ({ isDirectory: () => true, isSymbolicLink: () => false, uid, mode: 0o040000 | mode });
    const tree = (entries) => ({
      realpath: (target) => target,
      lstat: (target) => {
        if (!Object.hasOwn(entries, target)) throw new Error(`unexpected lstat ${target}`);
        return entries[target];
      },
    });
    const uid = 501;
    const home = "/home/user";
    const base = { "/": directory(0, 0o755), "/home": directory(0, 0o755), [home]: directory(uid, 0o750) };
    // An owner-private temporary directory is used as is.
    expect(packedConsumerParent({ uid, tmpdir: `${home}/tmp`, homedir: home,
      ...tree({ ...base, [`${home}/tmp`]: directory(uid, 0o700) }) })).toBe(`${home}/tmp`);
    // Linux's sticky, world-writable /tmp is not trusted: the account home is.
    expect(packedConsumerParent({ uid, tmpdir: "/tmp", homedir: home,
      ...tree({ ...base, "/tmp": directory(0, 0o1777) }) })).toBe(home);
    // Group-writable, foreign or non-directory components never qualify.
    for (const entry of [directory(uid, 0o770), directory(uid + 1, 0o750), { ...directory(uid, 0o750), isSymbolicLink: () => true }]) {
      expect(() => packedConsumerParent({ uid, tmpdir: "/tmp", homedir: home,
        ...tree({ ...base, [home]: entry, "/tmp": directory(0, 0o1777) }) })).toThrow(/needs a temporary or home directory/u);
    }
    expect(() => packedConsumerParent({ uid, tmpdir: `${home}/tmp`, homedir: home,
      ...tree({ ...base, "/home": directory(0, 0o775), [`${home}/tmp`]: directory(uid, 0o700) }) })).toThrow(/needs a temporary or home directory/u);
  });

  test("uses a full install for both combined and isolated public smoke", () => {
    const base = ["install", "--no-audit", "--no-fund", "--package-lock=false"];
    expect(packedConsumerCommands({ target: null, packageNames: ["@mono-agent/app", "@mono-agent/turn"] })).toEqual({
      install: base, smoke: ["run", "smoke", "--", "--agent-browser", "installed"], agentBrowser: "installed",
    });
    expect(packedConsumerCommands({ target: null, packageNames: ["@mono-agent/turn"] })).toEqual({
      install: base, smoke: ["run", "smoke"], agentBrowser: null,
    });
    expect(packedConsumerCommands({ target: "@mono-agent/app", packageNames: ["@mono-agent/app"] })).toEqual({
      install: base, smoke: ["run", "smoke", "--", "--target", "@mono-agent/app", "--agent-browser", "installed"],
      agentBrowser: "installed",
    });
    expect(packedConsumerCommands({ target: "create-mono-agent", packageNames: ["create-mono-agent"] })).toEqual({
      install: base, smoke: ["run", "smoke", "--", "--target", "create-mono-agent"], agentBrowser: null,
    });
  });

  // Simulate npm and the child processes, but exercise the actual isolated
  // runner, including the layout checks and filesystem changes.
  function isolatedApp(placement, failAt) {
    const combined = consumer({ placement });
    const temporaryRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "packed-smoke-"));
    temporaryDirectories.push(temporaryRoot);
    const packages = [{ name: "@mono-agent/app", tarballPath: path.join(temporaryRoot, "app.tgz") }];
    const steps = [];
    function spawn(command, args, { cwd }) {
      const modules = path.join(cwd, "node_modules");
      const native = path.join(modules, "@fixture", "native", "package.json");
      if (command === "npm" && args[0] === "install") {
        expect(args).toEqual(["install", "--no-audit", "--no-fund", "--package-lock=false"]);
        fs.cpSync(path.join(combined.consumerDir, "node_modules"), modules, { recursive: true });
        fs.mkdirSync(path.dirname(native), { recursive: true });
        writeJson(native, { name: "@fixture/native" });
        steps.push("install");
      } else if (command === "npm") {
        expect(args).toEqual(["run", "smoke", "--", "--target", "@mono-agent/app", "--agent-browser", "installed"]);
        expect(check(cwd, "installed").packageName).toBe(HOST_PACKAGE);
        steps.push("full");
        if (failAt === "linked") {
          fs.renameSync(modules, path.join(cwd, "original"));
          fs.symlinkSync(path.join(combined.consumerDir, "node_modules"), modules, "dir");
        }
      } else {
        expect(command).toBe(process.execPath);
        expect(args).toEqual(["missing-agent-browser.mjs"]);
        expect(fs.existsSync(path.join(cwd, args[0]))).toBe(true);
        expect(check(cwd, "omitted").packageName).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(native, "utf8")).name).toBe("@fixture/native");
        expect(fs.readFileSync(path.join(modules, "@mono-agent/app/package.json")))
          .toEqual(fs.readFileSync(path.join(combined.app, "package.json")));
        steps.push("missing");
      }
      return { status: failAt === steps.at(-1) ? 17 : 0 };
    }
    const verify = () => runIsolatedPackedConsumers({ packedPackages: packages, publishablePackages: packages,
      combinedConsumerDir: combined.consumerDir, temporaryRoot, spawn, browserOptions: { host: linuxGlibc, pinned } });
    return { verify, steps, combined };
  }

  test.each(["beside", "inside"])("runs a separate missing-copy check only after full app smoke (%s)", (placement) => {
    const { verify, steps, combined } = isolatedApp(placement);
    verify();
    expect(steps).toEqual(["install", "full", "missing"]);
    expect(check(combined.consumerDir, "installed").executable).toBe(combined.executable);
  });

  test.each(["full", "missing"])("propagates %s smoke failure without continuing", (failAt) => {
    const { verify, steps } = isolatedApp("beside", failAt);
    expect(verify).toThrow(expect.objectContaining({ exitCode: 17 }));
    expect(steps).toEqual(failAt === "full" ? ["install", "full"] : ["install", "full", "missing"]);
  });

  test("never moves the browser package through a linked consumer directory", () => {
    const { verify, steps, combined } = isolatedApp("beside", "linked");
    expect(verify).toThrow(/inside the disposable isolated app consumer/u);
    expect(steps).toEqual(["install", "full"]);
    expect(check(combined.consumerDir, "installed").executable).toBe(combined.executable);
  });
});

const APP_PLATFORM_PINS = Object.fromEntries(
  Object.entries(PINNED_PLATFORM_DEPENDENCIES.packages).map(([name, { version }]) => [name, version]),
);

function packedDependencyFixture({
  runtimePiRange = "1.10.0",
  nestedCorePiVersion = "1.10.0",
  nestedRuntimePiVersion,
  rootPiVersion = "1.10.0",
  appOptionalDependencies = APP_PLATFORM_PINS,
} = {}) {
  const consumerDir = fs.mkdtempSync(path.join(os.tmpdir(), "packed-dependency-policy-"));
  temporaryDirectories.push(consumerDir);
  const modulesDir = path.join(consumerDir, "node_modules");

  writePackage(modulesDir, {
    name: "@mono-agent/app",
    version: "1.2.3",
    dependencies: { "@mono-agent/turn": "1.2.3" },
    optionalDependencies: appOptionalDependencies,
    devDependencies: { "@earendil-works/pi-ai": "1.10.0" },
  });
  const runtimeDir = writePackage(modulesDir, {
    name: "@mono-agent/turn",
    version: "1.2.3",
    dependencies: {
      "@earendil-works/pi-agent-core": "1.10.0",
      "@earendil-works/pi-ai": runtimePiRange,
    },
  });
  const coreDir = writePackage(modulesDir, {
    name: "@earendil-works/pi-agent-core",
    version: "1.10.0",
    dependencies: { "@earendil-works/pi-ai": "1.10.0" },
  });
  writePackage(modulesDir, {
    name: "@earendil-works/pi-ai",
    version: rootPiVersion,
  });
  if (nestedRuntimePiVersion !== undefined) {
    writePackage(path.join(runtimeDir, "node_modules"), {
      name: "@earendil-works/pi-ai",
      version: nestedRuntimePiVersion,
    });
  }
  if (nestedCorePiVersion !== null) {
    writePackage(path.join(coreDir, "node_modules"), {
      name: "@earendil-works/pi-ai",
      version: nestedCorePiVersion,
    });
  }

  return {
    consumerDir,
    packages: [
      {
        name: "@mono-agent/app",
        packageJson: {
          dependencies: { "@mono-agent/turn": "1.2.3" },
          optionalDependencies: APP_PLATFORM_PINS,
          devDependencies: { "@earendil-works/pi-ai": "1.10.0" },
        },
      },
      {
        name: "@mono-agent/turn",
        packageJson: {
          dependencies: {
            "@earendil-works/pi-agent-core": "1.10.0",
            "@earendil-works/pi-ai": "1.10.0",
          },
        },
      },
    ],
  };
}

function writePackage(modulesDir, manifest) {
  const packageDir = path.join(modulesDir, ...manifest.name.split("/"));
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    `${JSON.stringify({
      type: "module",
      exports: { ".": { import: "./index.js" } },
      ...manifest,
    }, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(packageDir, "index.js"), "export {};\n");
  return packageDir;
}

function packSyntheticPackage(root, packageJson, source) {
  const packageDir = path.join(root, packageJson.name.replace(/[^0-9A-Za-z]+/gu, "-"));
  const tarballDir = path.join(root, "tarballs");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.mkdirSync(tarballDir, { recursive: true });
  writeJson(path.join(packageDir, "package.json"), packageJson);
  fs.writeFileSync(path.join(packageDir, "index.js"), source);
  fs.writeFileSync(path.join(packageDir, "README.md"), `${packageJson.name}\n`);
  const result = spawnSync("npm", ["pack", "--json", "--pack-destination", tarballDir], {
    cwd: packageDir,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`synthetic npm pack failed: ${result.stderr || result.stdout}`);
  }
  const [packed] = JSON.parse(result.stdout);
  return {
    name: packageJson.name,
    packageJson,
    tarballPath: path.join(tarballDir, packed.filename),
  };
}

function runNpmInstall(directory) {
  return spawnSync("npm", [
    "install",
    "--no-audit",
    "--no-fund",
    "--package-lock=false",
  ], {
    cwd: directory,
    encoding: "utf8",
  });
}

function importPackage(directory, name) {
  return spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    `await import(${JSON.stringify(name)})`,
  ], {
    cwd: directory,
    encoding: "utf8",
  });
}

function publicRuntimeExportUrl(manifestUrl, manifest, subpath) {
  const target = manifest.exports?.[subpath];
  const runtimeTarget = typeof target === "string"
    ? target
    : target?.default ?? target?.import;
  if (typeof runtimeTarget !== "string") {
    throw new Error(`Runtime package export ${subpath} has no importable runtime target.`);
  }
  return new URL(runtimeTarget, manifestUrl);
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

import { describe, expect, it } from "vitest";

import {
  EXTENSION_BUILD_ALGORITHM,
  EXTENSION_BUILD_PLACEHOLDER,
  extensionBuildFingerprint,
  extensionBuildRecord,
  stampExtensionBuild,
  verifyExtensionBuild,
  type ExtensionBuildFile,
} from "../browser-extension-build.js";

const P = EXTENSION_BUILD_PLACEHOLDER;
const text = (name: string, value: string): ExtensionBuildFile => ({ name, data: Buffer.from(value, "utf8") });

/** A fictional placeholder-form build: one stamp site in the worker, a binary icon, a page and a style. */
function placeholderBuild(overrides: { worker?: string; icon?: Buffer; css?: string; stamps?: Record<string, number> } = {}): ExtensionBuildFile[] {
  return [
    text("manifest.json", `${JSON.stringify({ manifest_version: 3, name: "Example extension", version: "1.2.3" }, null, 2)}\n`),
    text("background.js", overrides.worker ?? `var EXTENSION_BUILD = "${P}";\nconsole.log(EXTENSION_BUILD);\n`),
    text("options.html", "<!doctype html><title>Options</title>\n"),
    text("panel.css", overrides.css ?? "body { color: black; }\n"),
    { name: "icon-16.png", data: overrides.icon ?? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]) },
    text("build.json", extensionBuildRecord(P, overrides.stamps ?? { "background.js": 1, "build.json": 1 })),
  ];
}

const byName = (files: readonly ExtensionBuildFile[], name: string): ExtensionBuildFile => files.find((file) => file.name === name)!;
const replace = (files: readonly ExtensionBuildFile[], name: string, data: Uint8Array): ExtensionBuildFile[] =>
  files.map((file) => (file.name === name ? { name, data } : file));

describe("build fingerprint", () => {
  it("is deterministic, independent of input order, and in a strict canonical record", () => {
    const files = placeholderBuild();
    const build = extensionBuildFingerprint(files);
    expect(build).toMatch(/^[0-9a-f]{64}$/u);
    expect(extensionBuildFingerprint([...files].reverse())).toBe(build);
    expect(stampExtensionBuild(files).build).toBe(build);
    expect(stampExtensionBuild([...files].reverse()).build).toBe(build);
    expect(extensionBuildRecord("b".repeat(64), { "build.json": 1, "background.js": 1 }))
      .toBe(`{"schema":1,"algorithm":"${EXTENSION_BUILD_ALGORITHM}","build":"${"b".repeat(64)}","stamps":{"background.js":1,"build.json":1}}\n`);
  });

  it("counts every byte of every file: scripts, pages, styles, icons, the manifest and the record", () => {
    const base = extensionBuildFingerprint(placeholderBuild());
    const changed = new Set<string>();
    for (const file of placeholderBuild()) {
      const data = Buffer.from(file.data);
      data[data.length - 1] = data[data.length - 1]! ^ 1;
      changed.add(extensionBuildFingerprint(replace(placeholderBuild(), file.name, data)));
    }
    expect(changed.size).toBe(6);
    expect(changed.has(base)).toBe(false);
    // A renamed, added or removed file changes it too.
    expect(extensionBuildFingerprint(placeholderBuild().map((file) => (file.name === "panel.css" ? { ...file, name: "panel2.css" } : file)))).not.toBe(base);
    expect(extensionBuildFingerprint([...placeholderBuild(), text("extra.txt", "x")])).not.toBe(base);
    expect(extensionBuildFingerprint(placeholderBuild().filter((file) => file.name !== "panel.css"))).not.toBe(base);
  });

  it("tells same-version builds apart by their assets alone", () => {
    const original = stampExtensionBuild(placeholderBuild());
    const otherIcon = stampExtensionBuild(placeholderBuild({ icon: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 4]) }));
    const otherStyle = stampExtensionBuild(placeholderBuild({ css: "body { color: navy; }\n" }));
    expect(new Set([original.build, otherIcon.build, otherStyle.build]).size).toBe(3);
    expect(byName(otherIcon.files, "manifest.json").data).toEqual(byName(original.files, "manifest.json").data);
    for (const stamped of [original, otherIcon, otherStyle]) expect(verifyExtensionBuild(stamped.files)).toEqual({ ok: true, build: stamped.build });
  });
});

describe("stamping", () => {
  it("writes the fingerprint at exactly the declared sites and nowhere else", () => {
    const { build, files } = stampExtensionBuild(placeholderBuild());
    expect(Buffer.from(byName(files, "background.js").data).toString("utf8")).toBe(`var EXTENSION_BUILD = "${build}";\nconsole.log(EXTENSION_BUILD);\n`);
    expect(JSON.parse(Buffer.from(byName(files, "build.json").data).toString("utf8"))).toMatchObject({ build, stamps: { "background.js": 1, "build.json": 1 } });
    for (const name of ["manifest.json", "options.html", "panel.css", "icon-16.png"]) {
      expect(byName(files, name).data).toEqual(byName(placeholderBuild(), name).data);
    }
  });

  it("refuses a placeholder count that differs from the declaration", () => {
    expect(() => stampExtensionBuild(placeholderBuild({ worker: `var a = "${P}", b = "${P}";\n` }))).toThrow(/exactly where build.json says/u);
    expect(() => stampExtensionBuild(placeholderBuild({ worker: "var a = 1;\n" }))).toThrow(/exactly where build.json says/u);
    // An undeclared literal placeholder elsewhere is never substituted silently.
    expect(() => stampExtensionBuild(placeholderBuild({ css: `/* ${P} */\n` }))).toThrow(/exactly where build.json says/u);
  });

  it("refuses an already stamped record and a record that is not in canonical form", () => {
    const { files } = stampExtensionBuild(placeholderBuild());
    expect(() => stampExtensionBuild(files)).toThrow(/already stamped/u);
    const record = Buffer.from(extensionBuildRecord(P, { "background.js": 1, "build.json": 1 }).replace("{\"schema\"", "{ \"schema\""));
    expect(() => stampExtensionBuild(replace(placeholderBuild(), "build.json", record))).toThrow(/canonical/u);
  });
});

describe("verification", () => {
  const stamped = stampExtensionBuild(placeholderBuild());

  it("accepts the stamped files and nothing that changed afterwards", () => {
    expect(verifyExtensionBuild(stamped.files)).toEqual({ ok: true, build: stamped.build });
    for (const file of stamped.files) {
      const data = Buffer.from(file.data);
      data[0] = data[0]! ^ 1;
      const result = verifyExtensionBuild(replace(stamped.files, file.name, data));
      expect(result.ok, file.name).toBe(false);
    }
  });

  it("refuses moved, extra or leftover stamp sites", () => {
    const worker = Buffer.from(byName(stamped.files, "background.js").data).toString("utf8");
    // The fingerprint copied into a file that declares no site.
    expect(verifyExtensionBuild(replace(stamped.files, "panel.css", Buffer.from(`/* ${stamped.build} */\n`)))).toEqual({ ok: false, reason: "stamp_mismatch" });
    // A placeholder left behind.
    expect(verifyExtensionBuild(replace(stamped.files, "background.js", Buffer.from(`${worker}// ${P}\n`)))).toEqual({ ok: false, reason: "stamp_mismatch" });
    // The site removed.
    expect(verifyExtensionBuild(replace(stamped.files, "background.js", Buffer.from(worker.replace(stamped.build, "c".repeat(64)))))).toEqual({ ok: false, reason: "stamp_mismatch" });
  });

  it("refuses a record that claims another fingerprint, other sites or more fields", () => {
    const other = "d".repeat(64);
    const claim = (build: string, stamps: Record<string, number>) => replace(stamped.files, "build.json", Buffer.from(extensionBuildRecord(build, stamps)));
    expect(verifyExtensionBuild(claim(other, { "background.js": 1, "build.json": 1 })).ok).toBe(false);
    expect(verifyExtensionBuild(claim(stamped.build, { "build.json": 1 }))).toEqual({ ok: false, reason: "stamp_mismatch" });
    expect(verifyExtensionBuild(claim(stamped.build, { "background.js": 1, "build.json": 1, "missing.js": 1 }))).toEqual({ ok: false, reason: "invalid_build_record" });
    expect(verifyExtensionBuild(claim(stamped.build, { "background.js": 1 }))).toEqual({ ok: false, reason: "invalid_build_record" });
    const extra = `{"schema":1,"algorithm":"${EXTENSION_BUILD_ALGORITHM}","build":"${stamped.build}","stamps":{"background.js":1,"build.json":1},"note":"x"}\n`;
    expect(verifyExtensionBuild(replace(stamped.files, "build.json", Buffer.from(extra)))).toEqual({ ok: false, reason: "invalid_build_record" });
    expect(verifyExtensionBuild(replace(stamped.files, "build.json", Buffer.from("not json")))).toEqual({ ok: false, reason: "invalid_build_record" });
    expect(verifyExtensionBuild(stamped.files.filter((file) => file.name !== "build.json"))).toEqual({ ok: false, reason: "missing_build_record" });
  });

  it("refuses non-canonical file sets", () => {
    const withFile = (file: ExtensionBuildFile) => verifyExtensionBuild([...stamped.files, file]);
    for (const name of [".hidden", "_metadata", "a/b.js", "a\\b.js", "x".repeat(65), "", "café.js"]) {
      expect(withFile(text(name, "x")), name).toEqual({ ok: false, reason: "invalid_file_set" });
    }
    expect(verifyExtensionBuild([...stamped.files, byName(stamped.files, "panel.css")])).toEqual({ ok: false, reason: "invalid_file_set" });
    expect(verifyExtensionBuild(stamped.files.filter((file) => file.name !== "manifest.json"))).toEqual({ ok: false, reason: "invalid_file_set" });
    const many = Array.from({ length: 64 }, (_, index) => text(`f${String(index)}.txt`, "x"));
    expect(verifyExtensionBuild([...stamped.files, ...many])).toEqual({ ok: false, reason: "invalid_file_set" });
    expect(withFile({ name: "big.bin", data: Buffer.alloc(16 * 1024 * 1024) })).toEqual({ ok: false, reason: "invalid_file_set" });
    expect(verifyExtensionBuild([])).toEqual({ ok: false, reason: "invalid_file_set" });
  });
});

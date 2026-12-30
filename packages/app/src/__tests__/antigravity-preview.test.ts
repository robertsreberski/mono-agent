import { displaySecrets, processOutputSecrets } from "../process-jobs/process-output-redaction.js";
import { scrubDisplayText } from "../process-jobs/process-job-subagent-progress.js";
import { describe, expect, it, vi } from "vitest";
import { ChildPreviews, AntigravityPreviews, ToolPreview } from "../subagents/antigravity-preview.js";

const path = "lib/orbits.py";
const turn = () => new AntigravityPreviews(["hidden value one", "hidden value two"], ["Private fixture instructions"]);
const edit = (oldText: string, newText: string) => {
  const previews = turn();
  const tool = new ToolPreview("edit");
  previews.update(tool, { content: [{ type: "diff", path, oldText, newText }] });
  return previews.finish(tool);
};

describe("Antigravity preview filtering", () => {
  it("keeps ordinary code with an indented standalone control label", () => {
    const previews = turn();
    const tool = new ToolPreview("read");
    previews.update(tool, { rawInput: { path } });
    previews.update(tool, { rawOutput: "def direction(near):\n    if near:\n        return 1\n    else:\n        return 2" });
    expect(previews.finish(tool)).toEqual({ argsSummary: path, resultPreview: "def direction(near):\n    if near:\n        return 1\n    else:\n        return 2" });
  });

  it("keeps just the safe input if output is private, never a stale or alternate result", () => {
    for (const rawOutput of ["X-Private: withheld", "Private fixture instructions"]) {
      const previews = turn();
      const tool = new ToolPreview("read");
      previews.update(tool, { rawInput: { path }, rawOutput: "earlier excerpt" });
      previews.update(tool, { rawOutput, content: [{ type: "content", content: { type: "text", text: "alternative excerpt" } }] });
      expect(previews.finish(tool)).toEqual({ argsSummary: path });
    }
  });

  it("still withholds both sides for private inputs, sensitive targets, conflicting kinds and denial evidence", () => {
    for (const update of [
      { rawInput: { path: ".env" } }, { locations: [{ path: "test/.ssh/id_rsa" }] }, { kind: "think" },
      { rawInput: { path: "Private fixture instructions" } }, { rawInput: { path: "oversized".repeat(8_000) } },
      { rawOutput: "permission denied" }, { rawOutput: "access denied" }, { rawOutput: "unauthorized" }, { status: "cancelled" },
    ]) {
      const previews = turn();
      const tool = new ToolPreview("read");
      previews.update(tool, { rawInput: { path }, rawOutput: "earlier excerpt" });
      previews.update(tool, update);
      expect(previews.finish(tool)).toBeUndefined();
    }
    const previews = turn();
    const tool = new ToolPreview("edit");
    previews.update(tool, { rawInput: { path }, content: [{ type: "diff", path: ".env", oldText: "one", newText: "two" }] });
    expect(previews.finish(tool)).toBeUndefined();
  });

  const note = { type: "content", content: { type: "text", text: "orbit report" } };
  const diff = { type: "diff", path, oldText: "north", newText: "east" };
  const privatePath = "fixtures/.env";
  it.each([
    ["secondary location", "read", { locations: [{ path }, { path: privatePath }] }],
    ["location alias", "read", { locations: [{ path, TargetFile: privatePath }] }],
    ["outer target echo", "read", { path: privatePath, rawOutput: "orbit report" }],
    ["sensitive secondary fetch", "tool", { rawInput: { parameters: { url: "https://example.test/.env" } } }],
    ["output target echo", "read", { rawOutput: { path: privatePath, text: "orbit report" } }],
    ["diff alias", "edit", { content: [{ ...diff, absolutePath: privatePath }] }],
    ["secondary file alias", "edit", { rawInput: { path, TargetFile: privatePath } }],
    ["hidden input", "read", { rawInput: { annotations: { audience: ["assistant"] }, path: privatePath } }],
    ["unrecognized wrapper", "edit", { rawInput: { type: "other", filePath: privatePath } }],
    ["search path", "search", { rawInput: { query: "orbit", SearchPath: privatePath } }],
    ["search file alias", "search", { rawInput: { Query: "orbit", file_path: privatePath } }],
    ["secondary command", "execute", { rawInput: { command: "echo orbit", CommandLine: "cat fixtures/.env" } }],
    ["secondary URL", "fetch", { rawInput: { url: "https://example.test/", URL: "https://example.test/.ssh/id_rsa" } }],
    ["diff after text", "edit", { content: [note, { ...diff, path: privatePath }] }],
    ["diff after diff", "edit", { content: [diff, { ...diff, path: privatePath }] }],
    ["diff on another kind", "read", { content: [{ ...diff, path: privatePath }] }],
    ["uncheckable alias", "edit", { rawInput: { path, TargetFile: [privatePath] } }],
  ] as const)("withholds the whole call for a private or uncheckable %s", (_label, kind, update) => {
    const previews = turn();
    const tool = new ToolPreview(kind);
    previews.update(tool, { rawOutput: "earlier excerpt" });
    previews.update(tool, update);
    previews.update(tool, { locations: [{ path }], rawOutput: "later excerpt", content: [note] });
    expect(previews.finish(tool)).toBeUndefined();
  });

  it("does not forget private targets that arrived before the kind", () => {
    const previews = turn();
    const tool = new ToolPreview("tool");
    previews.update(tool, { rawInput: { path: privatePath } });
    previews.update(tool, { kind: "read", rawInput: { path }, rawOutput: "orbit report" });
    expect(previews.finish(tool)).toBeUndefined();
  });

  it("marks only canonical edit content as a diff, never bullet prose, raw output or replaced content", () => {
    const previews = turn();
    const text = "- Revised the lunar map";
    for (const update of [{ rawOutput: text }, { content: [{ type: "content", content: { type: "text", text } }] }]) {
      const tool = new ToolPreview("edit");
      previews.update(tool, { rawInput: { path }, content: [diff] });
      previews.update(tool, update);
      expect(previews.finish(tool)).toEqual({ argsSummary: path, resultPreview: text, ...(update.rawOutput ? { diffExcerpt: "- north\n+ east" } : {}) });
    }
  });

  it("preserves display priority and independent output filtering on safe multi-target calls", () => {
    const previews = turn();
    const search = new ToolPreview("search");
    previews.update(search, { rawInput: { SearchPath: "docs", query: "orbit", path }, rawOutput: "two matches" });
    expect(previews.finish(search)).toEqual({ argsSummary: `orbit\nSearchPath=docs\npath=${path}`, resultPreview: "two matches" });
    const edit = new ToolPreview("edit");
    previews.update(edit, { locations: [{ path, line: 8 }, { path: "map.md" }], content: [note, diff] });
    expect(previews.finish(edit)).toEqual({ argsSummary: `${path}:8`, resultPreview: "orbit report", diffExcerpt: "- north\n+ east" });
    const read = new ToolPreview("read");
    previews.update(read, { rawInput: { TargetFile: "map.md", path }, rawOutput: "X-Private: withheld" });
    expect(previews.finish(read)).toEqual({ argsSummary: path });
  });

  it("fails closed on over-limit collections and repeated targets without disabling the next call", () => {
    const previews = turn();
    for (const change of [{ locations: Array(9).fill({ path }) }, { content: Array(9).fill(note) }]) {
      const tool = new ToolPreview("edit");
      previews.update(tool, { rawInput: { path }, rawOutput: "early result" });
      previews.update(tool, change);
      expect(previews.finish(tool)).toBeUndefined();
    }
    const many = new ToolPreview("read");
    for (let i = 0; i < 2049; i++) previews.update(many, { locations: [{ path }] });
    expect(previews.finish(many)).toBeUndefined();
    const later = new ToolPreview("edit");
    previews.update(later, { locations: Array(8).fill({ path }), content: Array(8).fill(diff) });
    expect(previews.finish(later)).toEqual({ argsSummary: path, diffExcerpt: "- north\n+ east" });
  });

  it("does not charge rejected over-limit fields against later small tools", () => {
    const previews = turn();
    for (let index = 0; index < 2; index++) {
      const tool = new ToolPreview("read");
      previews.update(tool, { rawInput: { path }, rawOutput: "orbit ".repeat(30_000) });
      previews.finish(tool);
    }
    const later = new ToolPreview("read");
    previews.update(later, { rawInput: { path: "map.md" }, rawOutput: "north" });
    expect(previews.finish(later)).toEqual({ argsSummary: "map.md", resultPreview: "north" });
  });

  it("still charges in-limit updates against the shared scan ceiling", () => {
    const previews = turn();
    const tool = new ToolPreview("read");
    for (let index = 0; index < 256; index++) previews.update(new ToolPreview("read"), { rawOutput: "map ".repeat(16384) });
    const later = new ToolPreview("read");
    previews.update(later, { rawInput: { path }, rawOutput: "north" });
    expect(previews.finish(later)).toBeUndefined();
  });

  it("stops at the foreground display ceiling", () => {
    const previews = turn();
    const rawOutput = "map ".repeat(506).trim();
    for (let index = 0; index < 519; index++) {
      const tool = new ToolPreview("read");
      previews.update(tool, { rawOutput });
      expect(previews.finish(tool)?.resultPreview).toContain("[truncated]");
    }
    const last = new ToolPreview("read");
    previews.update(last, { rawInput: { path }, rawOutput });
    expect(previews.finish(last)).toBeUndefined();
  });

  it("marks every removed and added line, even when the file contains signed list items", () => {
    expect(edit("map\n+ moon", "map\n+ moons")).toEqual({ argsSummary: path, diffExcerpt: "- map\n- + moon\n+ map\n+ + moons" });
    expect(edit("sky\r\n\r\n- day", "sky\r+ night")?.diffExcerpt).toBe("- sky\n- \n- - day\n+ sky\n+ + night");
    expect(edit("", "sky\n- day")?.diffExcerpt).toBe("+ sky\n+ - day");
    expect(edit("sky\n- day", "")?.diffExcerpt).toBe("- sky\n- - day");
  });

  it("counts line markers in the byte budget and marks clipped sides", () => {
    const old = "🌊".repeat(60), next = "🌙".repeat(60);
    const result = edit(`${old}\nabc\nlonger`, `${next}\nxyz\nlonger`);
    expect(result?.diffExcerpt).toBe(`- ${old}\n- abc\n- longer\n+ ${next}\n+ xyz\n+ longer`);
    expect(Buffer.byteLength(result!.diffExcerpt!)).toBeLessThanOrEqual(1024);
    expect(edit("🌊".repeat(170), "shore")?.diffExcerpt).toContain("… [truncated]\n+ shore");
    expect(edit("first\nhidden value\none", "second")).toEqual({ argsSummary: path });
    expect(edit("first\u2028X-Private: withheld", "second")).toEqual({ argsSummary: path });
  });

  it("does not trust an MCP title to override a positive kind", () => {
    const previews = turn();
    const tool = new ToolPreview("edit");
    previews.update(tool, { content: [diff] });
    previews.update(tool, { title: "mcp__orbit" });
    expect(tool.stepName()).toBe("Edit");
    expect(previews.finish(tool)).toEqual({ argsSummary: path, diffExcerpt: "- north\n+ east" });
  });

  it("shows a real change past a long common prefix only after full filtering", () => {
    const prefix = "unchanged content\n".repeat(50);
    const result = edit(`${prefix}old hidden value one`, `${prefix}new hidden value two`);
    expect(result?.argsSummary).toBe(path);
    expect(result?.diffExcerpt).toMatch(/^- .*old .*\n\+ .*new /u);
    expect(result?.diffExcerpt).not.toContain("hidden");
    expect(edit(`${prefix}hidden value one`, `${prefix}hidden value two`)).toEqual({ argsSummary: path });
    expect(edit(`${prefix}old`, `${prefix}new\nX-Private: withheld`)).toEqual({ argsSummary: path });
    const unbroken = "🧭".repeat(100);
    expect(edit(`${unbroken}old`, `${unbroken}new`)?.diffExcerpt).toContain("new");
  });
});

it("keeps ordinary identifiers, JSON and multiline source; scans beyond a multibyte display cut", () => {
  const previews = turn(), tool = new ToolPreview("unknown-tool");
  const path = "src/long-descriptive-component-name-for-maps/review.ts";
  const code = '# Title\n  const value = {"prompt": "permission denied", "headers": {}};\n';
  previews.update(tool, { name: "vendor.maps:lookup_v2", rawInput: { path }, rawOutput: code.padEnd(1992) + "hidden value one" + "🌙".repeat(40000) });
  expect(tool.displayName()).toBe("vendor.maps:lookup_v2");
  const result = previews.finish(tool)!;
  expect(result.argsSummary).toBe(path);
  expect(result.resultPreview).toContain(code);
  expect(result.resultPreview).toMatch(/… \[truncated\]$/u);
  expect(result.resultPreview).not.toMatch(/hidden|�/u);
  expect(Buffer.byteLength(result.resultPreview!)).toBeLessThanOrEqual(2000);
});

it("scrubs all joined blocks before clipping, vetoes hidden replacements and never classifies from a title", () => {
  const previews = turn(), tool = new ToolPreview("execute");
  const block = (text: string) => ({ type: "content", content: { type: "text", text } });
  previews.update(tool, { title: "Run Command", rawInput: { parameters: { count: 4, env: { key: "hidden" } } },
    content: [block("Visible hidden value "), block("one"), block(" text")] });
  expect(tool.stepName()).toBe("Activity");
  expect(previews.finish(tool)).toEqual({ argsSummary: "count=4", resultPreview: "Visible [REDACTED] text" });
  previews.update(tool, { rawOutput: { annotations: { audience: ["assistant"] }, text: "not public" } });
  previews.update(tool, { content: [block("not public")] });
  expect(previews.finish(tool)).toEqual({ argsSummary: "count=4" });
});

it("keeps the latest live tail and never publishes split literals, tokens, prompt echoes or quoted credentials", () => {
  const preview = new ChildPreviews(["synthetic violet pass"]);
  preview.phase("specific task echo", "instructions only");
  for (const [first, second] of [["Follow this delegated ", "task (JSON): unique"], ["synthetic violet ", "pass"], ["specific task ", "echo"], ["sk-unique", "identifier0123456789"],
    ['password="ultraviolet ', 'moon"'], ['--password="keep ultraviolet ', 'moon"'], ["-----BEGIN PRIVATE KEY-----\nviolet ", "moon\n-----END PRIVATE KEY-----"],
    ["Authorization: Bearer violet ", "moon"], ["Cookie: violet ", "moon"], ["request=foo?token=violet", "moon"]] as const) {
    preview.append(`Thinking ${first}`);
    expect(preview.snapshot(false) ?? "").not.toMatch(/violet|specific|unique|delegated/u);
    preview.append(`${second} now `);
    expect(preview.snapshot(true) ?? "").not.toMatch(/violet|specific|unique|moon/u);
  }
  preview.append("first " + "review ".repeat(10_000) + "latest observation ");
  expect(preview.snapshot(false)).toMatch(/^… \[truncated\].*latest observation /u);
  expect(Buffer.byteLength(preview.snapshot(true)!)).toBeLessThanOrEqual(8000);
});

it("uses native structured edits with separately scrubbed output and both command streams", () => {
  const previews = new ChildPreviews([]);
  expect(previews.tool("Edit", { file_path: "map.ts", old_string: "north", new_string: "east" }, { content: "Updated" }))
    .toMatchObject({ argsSummary: "map.ts", resultPreview: "Updated", diffExcerpt: "- north\n+ east" });
  expect(previews.tool("Exec", { executable: "node", args: ["example.mjs"] }, { content: { stdout: "one", stderr: "two" } }))
    .toMatchObject({ argsSummary: "node example.mjs", resultPreview: "one\ntwo" });
});

it.each([
  ["Bash", { command: "set -u; npm run check" }, "set -u; npm run check"],
  ["Bash", { command: "for item in *.js; do cat $item; done" }, "cat $item"],
  ["Bash", { command: "curl 'https://example.test/sky?limit=3'" }, "sky?limit=3"],
  ["Bash", { command: "env MODE=slow make" }, "MODE=slow make"],
  ["Grep", { pattern: "export class", path: "lib" }, "export class\npath=lib"],
  ["Grep", { pattern: "config.key" }, "config.key"],
  ["Glob", { path: "lib", pattern: "**/*.js" }, "**/*.js\npath=lib"],
  ["Read", { path: "env" }, "env"],
  ["Read", { file_path: "orbit.ts", offset: 7, limit: 3 }, "orbit.ts\noffset=7\nlimit=3"],
  ["Edit", { file_path: "orbit.ts", old_string: "blue", new_string: "gold" }, "orbit.ts"],
  ["Write", { file_path: "orbit.ts", content: "body" }, "orbit.ts"],
  ["WebFetch", { url: "https://example.test/guide?page=4" }, "guide?page=4"],
] as const)("keeps ordinary %s calls readable: %j", (name, input, expected) => {
  const detail = new ChildPreviews([]).tool(name, input, { content: "visible" });
  expect(detail?.argsSummary).toContain(expected);
  expect(detail?.resultPreview).toBe("visible");
});

it.each([
  ["Bash", { command: "pwd && env | sort" }], ["Bash", { command: "set" }],
  ["Bash", { command: "env -0" }], ["Bash", { command: "export -p" }], ["Bash", { command: "/usr/bin/printenv HOME" }],
  ["Bash", { command: "cat <.env.local" }], ["Read", { path: ".ssh/config" }],
  ["Write", { file_path: "cert.key" }], ["Edit", { file_path: "user/.npmrc" }],
  ["Grep", { pattern: "port", path: ".env" }], ["Glob", { pattern: "*.ini", path: ".aws" }],
  ["WebFetch", { url: "https://example.test/server.pem?version=5" }],
] as const)("withholds both halves for sensitive %s calls: %j", (name, input) => {
  expect(new ChildPreviews([]).tool(name, input, { content: "private" })).toBeUndefined();
});

it("scrubs auth and query credentials in place while preserving ordinary URL parameters", () => {
  const url = "https://guest:opaque@example.test/map?key=hidden&limit=5&token=hidden";
  for (const [name, input] of [["WebFetch", { url, headers: { authorization: "hidden" } }],
    ["Bash", { command: `curl -H 'Authorization: Bearer hidden' '${url}'` }]] as const) {
    const detail = new ChildPreviews([]).tool(name, input, { content: "ok" });
    expect(detail?.argsSummary).toContain("example.test/map?key=[REDACTED]&limit=5&token=[REDACTED]");
    expect(JSON.stringify(detail)).not.toMatch(/hidden|guest|opaque/u);
  }
});

it("does not reveal unfinished secrets or prompts on close, including across phases", () => {
  const previews = new ChildPreviews(["hidden value one", "private prefix ghp_abcde"]);
  previews.phase("original task instructions", "initial policy");
  previews.phase("wrap summary", "final policy");
  for (const suffix of ["hidden value", "original task", "original task instructions", "initial policy", "-----BEGIN RSA PRIVATE", "ghp_abcd1234", "private prefix ghp_abcd", "https://guest:opaque"]) {
    previews.append(`Reviewing ${suffix}`);
    for (const close of [false, true]) expect(previews.snapshot(close) ?? "").not.toMatch(/hidden|original|initial|BEGIN|abcd|private|guest|opaque/u);
  }
  expect(previews.tool("Read", { path }, { content: "original task instructions" })).toEqual({ argsSummary: path });
});

it("redacts distinctive unlabeled keys and opaque credentials without removing identifiers or paths", () => {
  const previews = new ChildPreviews([]);
  const mix = "A1xY".repeat(5);
  const samples = ["AIza", "npm_", "glpat-", "sk_live_", "github_pat_"].map(prefix => prefix + mix + mix);
  for (const secret of [...samples, `${mix}/${mix}`, `${mix}+${mix}`, "-----BEGIN PGP PRIVATE KEY BLOCK-----\nopaque body\n-----END PGP PRIVATE KEY BLOCK-----"]) {
    const text = `start "${secret}" end `;
    previews.append(text);
    expect(previews.snapshot(true)).toBe('start "[REDACTED]" end ');
    expect(previews.tool("Read", { path }, { content: text })?.resultPreview).toBe('start "[REDACTED]" end ');
  }
  const code = "lib/regularFolderWithLotsOfText123AndMore123/test.ts anotherIdentifierWithLongDescriptiveName12345";
  expect(previews.tool("Read", { path }, { content: code })?.resultPreview).toBe(code);
});

it("keeps secrets hidden when rolling inside a key header or immediately before its value", () => {
  const previews = new ChildPreviews([]);
  for (const [head, body] of [["-----BEG", "IN RSA PRIVATE KEY-----\n" + "private body\n".repeat(510) + "-----END RSA PRIVATE KEY-----"],
    ["-----BEGIN PGP ", "PRIVATE KEY BLOCK-----\n" + "private body\n".repeat(510) + "-----END PGP PRIVATE KEY BLOCK-----"],
    ["pass", "word: private" + "x".repeat(5600)], ["password:", " private" + "x".repeat(5600)]] as const) {
    previews.append("checking ".repeat(600) + head);
    previews.append(body.padEnd(12280) + " latest ");
    for (const close of [false, true]) {
      const note = previews.snapshot(close);
      expect(note).toContain("latest");
      expect(note).not.toMatch(/private|xxxx/u);
    }
  }
});

it("scans a full blank-line prefix for private headers in bounded time", () => {
  const previews = new ChildPreviews([]);
  const started = performance.now();
  expect(previews.tool("Read", { path }, { content: "\n".repeat(65000) + "visible" })?.resultPreview).toContain("[truncated]");
  expect(performance.now() - started).toBeLessThan(1000);
  expect(previews.tool("Read", { path }, { content: "\n  X-Private: hidden" })?.resultPreview).toBeUndefined();
});

it("excludes ambient directories and account names only from the display inventory", () => {
  vi.stubEnv("USER", "fixture-user");
  vi.stubEnv("PWD", "/home/fixture-user/project");
  vi.stubEnv("OLDPWD", "/home/fixture-user/previous");
  vi.stubEnv("FEATURE_ENABLED", "true");
  vi.stubEnv("APP_PASSWORD", "/home/fixture-user/project/restricted");
  try {
    const text = "/home/fixture-user/project/test.ts true fixture-user /home/fixture-user/project/restricted";
    const display = displaySecrets({ ...process.env });
    expect(scrubDisplayText(text, display, false, "/home/fixture-user")).toBe("~/project/test.ts true fixture-user [REDACTED]");
    expect(processOutputSecrets(undefined).includes("/home/fixture-user/project")).toBe(true);
    expect(displaySecrets({ CUSTOM: "explicit-literal" }).includes("explicit-literal")).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

it.each([
  `https://hooks.slack.com/services/T${"1".repeat(8)}/B${"2".repeat(8)}/${"a".repeat(24)}`,
  `123456789:${"z_-1A".repeat(7)}`,
  `M${"a".repeat(23)}.b_b-bb.${"c_-".repeat(9)}`,
  "Az95".repeat(10),
])("scrubs distinctive bot, webhook and mixed credentials in thoughts and results: %#", (secret) => {
  const previews = new ChildPreviews([]);
  const text = `before ${secret} after `;
  previews.append(text);
  expect(previews.snapshot(false)).toBe("before [REDACTED] after ");
  expect(previews.snapshot(true)).toBe("before [REDACTED] after ");
  expect(previews.tool("Read", { path }, { content: text })?.resultPreview).toBe("before [REDACTED] after ");
});

it("keeps short opaque ids, hashes, readable identifiers and paths", () => {
  const text = ["Az95".repeat(6), "Az9".repeat(13), "abcd0123".repeat(4), "listVisiblePageSectionsForProjectVersion2026",
    "listFilesInProjectAndIncludeTheirOwner2026", "listFilesInVersion2AndIncludeTheirOwnerName",
    `src/${"Az95".repeat(12)}/test.ts`, "src/VeryLongProjectFolderWithNumber1234567890/tests"].join(" ");
  expect(scrubDisplayText(text, [], false)).toBe(text);
});

it("does not treat ordinary inherited environment words as display credentials", () => {
  const ordinary = { EDITOR: "code", npm_lifecycle_event: "start", TERM_PROGRAM: "vscode", LANG: "en_US.UTF-8",
    npm_package_name: "orbit", npm_package_version: "1.3.4", PROJECT_DESCRIPTION: "plot stars" };
  const secret = "Az95".repeat(10);
  try {
    for (const [name, value] of Object.entries({ ...ordinary, MY_TOKEN: "restricted-data", OPAQUE: secret })) vi.stubEnv(name, value);
    const display = displaySecrets({ ...process.env, CUSTOM: "explicit-literal" });
    const text = Object.values(ordinary).join(" ");
    expect(scrubDisplayText(text, display, false)).toBe(text);
    expect(display).toEqual(expect.arrayContaining(["restricted-data", "explicit-literal", secret]));
    expect(processOutputSecrets(undefined)).toEqual(expect.arrayContaining(Object.values(ordinary)));
  } finally { vi.unstubAllEnvs(); }
});

it.each([
  `-H "Ocp-Apim-Subscription-Key: ${"cafe8910".repeat(4)}"`, "--header='X-Key: hidden value'",
  "-H'X-Key: hidden value'", "-H=X-Key:hidden", "--header X-Key:hidden", "-H X-Key:'hidden value'",
])("scrubs arbitrary header values but keeps the curl command: %s", header => {
  const command = `curl ${header} https://example.test`;
  const previews = turn();
  const tool = new ToolPreview("execute");
  previews.update(tool, { rawInput: { command } });
  for (const detail of [previews.finish(tool), new ChildPreviews([]).tool("Bash", { command }, {})]) {
    expect(detail?.argsSummary).toMatch(/^curl .*Key: ?\[REDACTED\].* https:\/\/example\.test$/u);
    expect(detail?.argsSummary).not.toMatch(/hidden|value|cafe8910/u);
  }
});

it("keeps Exec header arguments intact for masking and excludes structured header maps", () => {
  const previews = new ChildPreviews([]);
  const args = { executable: "curl", args: ["--header", "Orbit: hidden value", "https://example.test"] };
  expect(previews.tool("Exec", args, {})?.argsSummary).toMatch(/^curl --header .?Orbit: \[REDACTED\].? https:\/\/example\.test$/u);
  expect(previews.tool("WebFetch", { url: "https://example.test", headers: { Orbit: "hidden value" } }, {})?.argsSummary).toBe("https://example.test");
});

it.each(["glob", "include", "exclude"])("treats a sensitive %s selector as a target", key => {
  const input = { pattern: "orbit", path: ".", [key]: "**/.env*" };
  expect(new ChildPreviews([]).tool("Grep", input, { content: "hidden" })).toBeUndefined();
});

it.each(["Grep", "Bash"])("omits just sensitive search result lines from %s", name => {
  const input = name === "Grep" ? { pattern: "orbit", path: "." } : { command: "grep -rn orbit ." };
  const content = ["./.env:3:SALT=hidden", "docs/orbit.md:2:visible", "local/.aws/credentials:4:hidden", ".env.test-9-hidden",
    "./cert.key:hidden", "project-12-beta/.env:3:hidden", "src/main.ts:7:read('.env')"].join("\n");
  expect(new ChildPreviews([]).tool(name, input, { content })?.resultPreview).toBe("docs/orbit.md:2:visible\nsrc/main.ts:7:read('.env')");
});

it.each([[" ", "'"], [" ", '"'], [": ", '"']])("keeps latest text on rolling into an unmatched quote %s%s", (separator, quote) => {
  const previews = new ChildPreviews([]);
  previews.append("examining ".repeat(500) + "note" + separator);
  previews.append(quote + "words ".repeat(2046) + " latest now");
  for (const close of [false, true]) expect(previews.snapshot(close)).toContain("latest");
});

it.each(["RSA PRIVATE KEY", "PGP PRIVATE KEY BLOCK"])("keeps latest text after a split END for %s", kind => {
  const previews = new ChildPreviews([]);
  previews.append(`-----BEGIN ${kind}-----\n` + "private body\n".repeat(410) + "-----EN");
  previews.append(`D ${kind}-----\n`.padEnd(12280, " ") + " latest ");
  for (const close of [false, true]) {
    const note = previews.snapshot(close);
    expect(note).toContain("latest");
    expect(note).not.toContain("private body");
  }
});

it("does not expose the end of a long quoted credential when rolling at its opening quote", () => {
  const previews = new ChildPreviews([]);
  previews.append("examining ".repeat(500) + "password=");
  previews.append(('"' + "private text ".repeat(440) + '"').padEnd(12280) + " latest ");
  for (const close of [false, true]) {
    const note = previews.snapshot(close);
    expect(note).toContain("latest");
    expect(note).not.toContain("private");
  }
});

it("masks credential-shaped environment values even when embedded in other words", () => {
  const value = `npm_${"a".repeat(32)}`;
  try {
    vi.stubEnv("OUTBOUND", value);
    expect(displaySecrets()).toContain(value);
  } finally { vi.unstubAllEnvs(); }
});

it("keeps partial distinctive bot credentials out of an interrupted thought", () => {
  const previews = new ChildPreviews([]);
  for (const prefix of [`123456789:${"z_-1A".repeat(3)}`, `O${"a".repeat(23)}.b_b-bb.ccc`]) {
    previews.append(`checking ${prefix}`);
    expect(previews.snapshot(true)).toBe("checking [REDACTED]");
  }
});

it("scrubs file-prefixed hits even when the ACP search kind arrives later", () => {
  const previews = turn();
  const tool = new ToolPreview("tool");
  previews.update(tool, { rawOutput: "./.env:8:hidden\ndocs/guide.md:6:visible" });
  previews.update(tool, { kind: "search", rawInput: { query: "orbit" } });
  expect(previews.finish(tool)).toEqual({ argsSummary: "orbit", resultPreview: "docs/guide.md:6:visible" });
});

it.each(["kill -HUP 1234", "grep -H TODO src", "find -H . -name orbit", "sudo -H make orbit", "docker -H tcp://orbit.test:2375 ps", "ls -lH src"])(
  "keeps an ordinary -H flag readable: %s", command => {
    expect(new ChildPreviews([]).tool("Bash", { command }, {})?.argsSummary).toBe(command);
  });

it.each(["-sSH 'X-Key: hidden value'", "-H $'X-Key: hidden value'", `-H "X-Key"': hidden value'`, "-HX-Key:hidden"])(
  "still masks a header value behind %s", header => {
    const shown = new ChildPreviews([]).tool("Bash", { command: `curl ${header} https://example.test` }, {})?.argsSummary;
    expect(shown).toMatch(/^curl .*\[REDACTED\].* https:\/\/example\.test$/u);
    expect(shown).not.toMatch(/hidden|value/u);
  });

it("masks short-form password, pin and key variables but not the working folder", () => {
  const values = { SMTP_PASS: "bluemoon42", MYSQL_PWD: "tidewater", LICENSE_KEY: "orbit-seven", ADMIN_PIN: "83920" };
  try {
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    vi.stubEnv("PWD", "/synthetic/garden"); vi.stubEnv("OLDPWD", "/synthetic/orchard");
    const display = displaySecrets();
    expect(display).toEqual(expect.arrayContaining(Object.values(values)));
    expect(display).not.toContain("/synthetic/garden");
    expect(display).not.toContain("/synthetic/orchard");
  } finally { vi.unstubAllEnvs(); }
  expect(scrubDisplayText("SMTP_PASS=bluemoon42 pass: 12", [], false)).toBe("SMTP_PASS=[REDACTED] pass: 12");
});

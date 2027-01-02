import { createHash } from "node:crypto";
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

import type { AgentReplyAttachmentPart, AgentResponder, AgentResponse } from "@mono-agent/contracts";
import { parse, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReplyArtifactService, replyArtifactStorageBudgetFor, type ReplyArtifactService } from "../artifacts/reply-artifacts.js";
import { createReplyPartBudget } from "../delivery/reply-part-budget.js";

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "reply-publication-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((innerResolve) => { resolve = innerResolve; });
  return { promise, resolve };
}

async function collect(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function padJsonFileToLimit(path: string, maxBytes: number): Promise<void> {
  const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  let low = 0;
  let high = maxBytes;
  let best = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const serialized = `${JSON.stringify({ ...value, padding: "x".repeat(middle) })}\n`;
    if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
      best = serialized;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (best.length === 0) throw new Error("Test manifest could not be padded to its byte boundary.");
  await writeFile(path, best, "utf8");
}

const references = (paths: readonly string[]) => paths.map((path) => `![File](<${path}>)`).join("\n");
const attachments = (response: AgentResponse) => response.parts?.filter(
  (part): part is AgentReplyAttachmentPart => part.type === "attachment",
) ?? [];

async function reply(service: ReplyArtifactService, text: string, options: {
  runId?: string;
  source?: string;
  origin?: string;
  toolsDisabled?: boolean;
  deliveredText?: string;
  afterPublish?: () => Promise<void>;
  responseRunId?: string;
  parts?: AgentResponse["parts"];
} = {}) {
  const runId = options.runId ?? "run";
  const request = {
    conversationId: options.origin ?? "origin",
    userMessage: "Report",
    metadata: { source: options.source ?? "web" },
    abortSignal: new AbortController().signal,
    ...(options.toolsDisabled ? { continuation: { toolsDisabled: true } as never } : {}),
  };
  const wrapped = service.wrapResponder({
    async respond() {
      const extension = await service.createExtension({ runId, request, context: {} as never });
      try {
        await extension.onReply?.(text);
        await options.afterPublish?.();
      } finally {
        await extension.settleCleanup?.();
      }
      return { text: options.deliveredText ?? text, metadata: { runId: options.responseRunId ?? runId },
        ...(options.parts ? { parts: options.parts } : {}) };
    },
  });
  return await wrapped.respond({ conversationId: "delivery", text: "Report", abortSignal: request.abortSignal }, { async append() {} });
}

describe("reply artifact publication", () => {
  it("preserves context import with its original responder binding", async () => {
    const root = await tempDir();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const service = createReplyArtifactService({ artifactDir: join(root, "artifacts"), workspace });
    let owner: AgentResponder;
    const importContext = vi.fn(async function (this: AgentResponder) {
      expect(this).toBe(owner);
      return { status: "duplicate" as const };
    });
    owner = { respond: async () => ({ text: "ok" }), importContext };
    const wrapped = service.wrapResponder(owner);
    await expect(wrapped.importContext?.("c", { text: "snapshot", idempotencyKey: "run:1" }))
      .resolves.toEqual({ status: "duplicate" });
    expect(importContext).toHaveBeenCalledOnce();
  });

  it.each([
    ["cron", "cron"], ["webhook", "webhook"], ["tui", "tui"], ["tui", "acp"], ["tui", "other"],
    ["a2a", "web"], ["openai-api", "web"], ["plugin", "web"], ["cron", "web"],
  ])("leaves %s / %s byte-identical with no instructions or publication", async (channelId, source) => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    const service = createReplyArtifactService({ workspace, artifactDir, channelId });
    const text = "  ![Title](tmp/file.png)\r\n";
    expect(service.promptForRequest({ metadata: { source }, replyTo: { conversationId: "web:new" } } as never)).toBeUndefined();
    expect(await reply(service, text, { source })).toEqual({ text, metadata: { runId: "run" } });
    await expect(access(artifactDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["tui", "telegram", "slack"])("keeps disabled and tools-disabled %s turns untouched", async (channelId) => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    const text = "![Title](tmp/file.png)";
    for (const inline of [false, true]) {
      const service = createReplyArtifactService({ workspace, artifactDir, channelId, inline });
      const continuation = inline ? { toolsDisabled: true } : undefined;
      expect(service.promptForRequest({ metadata: { source: "web" }, continuation } as never)).toBeUndefined();
      expect(await reply(service, text, { toolsDisabled: inline })).toEqual({ text, metadata: { runId: "run" } });
    }
  });

  it("publishes only local inline images, never code, links, reference-style or foreign destinations", async () => {
    const workspace = await tempDir();
    const beforeSourceOpen = vi.fn();
    await writeFile(join(workspace, "skip.txt"), "not for publication");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts"), beforeSourceOpen });
    const text = [
      "`![code](skip.txt)`", "```md\n![example](skip.txt)\n```", "    ![code](skip.txt)",
      "[File](skip.txt) [![Title](skip.txt)](https://example.test) [![Title](skip.txt)][link]",
      "![Title][file]", "[file]: skip.txt\n[link]: https://example.test",
      "![x](https://example.test/skip.txt) ![x](//example.test) ![x](data:,skip) ![x](#skip) ![x](/api/skip)",
      "![Forged](reply-part:forged) ![x](FILE:skip.txt) \\![sample](skip.txt)",
    ].join("\n\n");
    expect(await reply(service, text)).toEqual({ text, metadata: { runId: "run" } });
    expect(beforeSourceOpen).not.toHaveBeenCalled();
  });

  it("rewrites each occurrence around host notices, with one publication and filename fallback", async () => {
    const workspace = await tempDir();
    const beforeSourceOpen = vi.fn();
    await writeFile(join(workspace, "plot.svg"), "<svg/>");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts"), beforeSourceOpen });
    const text = "🚲 ![A [B]](plot.svg) ![Absent](missing.txt)\n\n> ![](plot.svg)";
    const response = await reply(service, text, { deliveredText: `New day.\n${text}\nUsed fallback.` });
    expect(response.parts).toMatchObject([{ type: "attachment", mediaType: "image/svg+xml" }]);
    const id = response.parts![0]!.id;
    expect(response.text).toBe(`New day.\n🚲 ![A \\[B\\]](reply-part:${id}) ![Absent](reply-part:failed-not_found)\n\n> ![plot.svg](reply-part:${id})\nUsed fallback.`);
    expect(beforeSourceOpen).toHaveBeenCalledOnce();
  });

  it("prefers literal paths and only decodes missing paths once, with the same private-file checks", async () => {
    const workspace = await tempDir();
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts") });
    await mkdir(join(workspace, "tmp"));
    await writeFile(join(workspace, "tmp/my chart.png"), "chart");
    await writeFile(join(workspace, "literal%20name.png"), "literal");
    await writeFile(join(workspace, "literal name.png"), "decoded");
    await writeFile(join(workspace, ".env"), "private");
    const response = await reply(service, [
      "![C](tmp/my%20chart.png)", "![L](literal%20name.png)", "![P](%2eenv)",
      "![M](oops%ZZ.png)", "![D](tmp/my%2520chart.png)",
    ].join(" "));
    const parts = attachments(response);
    expect(parts.map((part) => part.name)).toEqual(["my chart.png", "literal%20name.png"]);
    expect(response.text).toBe([
      `![C](reply-part:${parts[0]!.id})`, `![L](reply-part:${parts[1]!.id})`, "![P](reply-part:failed-private)",
      "![M](reply-part:failed-not_found)", "![D](reply-part:failed-not_found)",
    ].join(" "));
  });

  it("keeps escaped table separators inside the rewritten image title", async () => {
    const workspace = await tempDir();
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts") });
    const text = "| Choice |\n| --- |\n| ![A \\| B](unknown.png) |";
    expect((await reply(service, text)).text).toBe(text.replace("unknown.png", "reply-part:failed-not_found"));
  });

  it("warns and delivers files below the response if the authored text cannot be located", async () => {
    const workspace = await tempDir();
    const warn = vi.fn();
    await writeFile(join(workspace, "file.txt"), "hello");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts"), logger: { warn } });
    const response = await reply(service, "![Text](file.txt)", { deliveredText: "The result changed" });
    expect(response.text).toBe("The result changed");
    expect(response.parts).toMatchObject([{ type: "attachment", name: "file.txt" }]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([true, false])("teaches the web reply format with on-demand visuals skill available=%s", async (available) => {
    const workspace = await tempDir();
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts") });
    const skills = available ? [{ name: "mono-agent-visuals", description: "Visual replies" }] : [];
    expect(service.promptForRequest({ metadata: { source: "web" } } as never, skills)).toBe([
      "Use visuals freely whenever they help: charts, diagrams, comparisons, timelines, mockups, infographics, slide decks, lessons and interactive guides.",
      "Skip them for short answers and routine coding.",
      `Save files under ${workspace} and place each where it belongs: \`![Title](tmp/file.ext)\`, relative to that folder.`,
      "Use this form for every file you hand over, PDFs and spreadsheets included: an ordinary link to a local file sends nothing.",
      "Images and SVG show in place; an `.html` file runs as a live sandboxed page (offline; local files it references are embedded) and should fill 100% width, with no outer max-width, centring or side padding, and at its natural height, with no maximum height or inner vertical scrolling, because the layout already sets the width and spacing and the conversation scrolls; PDFs open in a reader and other files become download cards; a ```mermaid block draws a diagram.",
      "Reference only files meant for everyone receiving this reply.",
      ...(available ? ["Before writing an `.html` page, load the `mono-agent-visuals` skill once: it has the page rules, the kit's classes and examples to copy."] : []),
    ].join(" "));
  });

  it.each(["telegram", "slack"])("uses titles and path-free failure reasons for %s", async (channelId) => {
    const workspace = await tempDir();
    const service = createReplyArtifactService({ channelId, workspace, artifactDir: join(workspace, "artifacts") });
    const text = "![Missing](missing.txt) ![Private](.env)";
    const response = await reply(service, text);
    expect(response.parts).toBeUndefined();
    expect(response.text).toBe("Missing (couldn't attach: file not found) Private (couldn't attach: private file)");
    const prompt = service.promptForRequest({} as never);
    expect(prompt).not.toMatch(/mermaid|\.html|mono-agent-visuals/u);
    expect(prompt).toContain("an ordinary link to a local file sends nothing.");
    expect(prompt).toContain("Files arrive as attachments after your message.");
  });

  it("keeps duplicate names isolated and deduplicates identical content, preserving existing parts", async () => {
    const workspace = await tempDir();
    await mkdir(join(workspace, "other"));
    await writeFile(join(workspace, "report.txt"), "one");
    await writeFile(join(workspace, "other/report.txt"), "two");
    await writeFile(join(workspace, "copy.txt"), "one");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts") });
    const response = await reply(service, references(["report.txt", "other/report.txt", "copy.txt"]), {
      parts: [{ type: "failure", id: "other", code: "artifact_publish_failed", message: "Other issue" }],
    });
    expect(response.parts?.map((part) => part.type)).toEqual(["failure", "attachment", "attachment"]);
    const [first, second] = attachments(response);
    expect(first!.id).not.toBe(second!.id);
    expect(response.text).toBe([first, second, first].map((part) => `![File](reply-part:${part!.id})`).join("\n"));
    const input = { reference: first!.reference, expectedIntegrityId: first!.integrityId };
    await expect(service.open({ ...input, conversationId: "foreign" })).rejects.toMatchObject({ code: "artifact_forbidden" });
    for (const conversationId of ["origin", "delivery"]) {
      expect((await collect((await service.open({ ...input, conversationId })).body)).toString()).toBe("one");
    }
  });

  it("allows ordinary workspace and exact current-run output files while excluding every private namespace", async () => {
    const root = await tempDir();
    const workspace = join(root, "workspace");
    const artifactDir = join(workspace, "data", "artifacts");
    const historyFile = join(workspace, "data", "history", `${"a".repeat(64)}.history.json`);
    const historySentinel = "durable-history-private-sentinel";
    const currentRunOutput = join(artifactDir, "outbound", "run-scope");
    const otherRunOutput = join(artifactDir, "outbound", "run-other");
    const memoryRoot = join(workspace, "knowledge-store");
    const stateRoot = join(workspace, "runtime-state");
    const nestedPrivateRoot = join(currentRunOutput, "nested-private");
    await Promise.all([
      mkdir(join(workspace, "exports"), { recursive: true }),
      mkdir(currentRunOutput, { recursive: true }),
      mkdir(otherRunOutput, { recursive: true }),
      mkdir(memoryRoot, { recursive: true }),
      mkdir(stateRoot, { recursive: true }),
      mkdir(nestedPrivateRoot, { recursive: true }),
      mkdir(join(workspace, "data", "history"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(workspace, "exports", "ordinary.txt"), "ordinary-public"),
      writeFile(join(currentRunOutput, "current.txt"), "current-run-public"),
      writeFile(join(otherRunOutput, "other.txt"), "other-run-private"),
      writeFile(join(memoryRoot, "harmless-name.txt"), "memory-private"),
      writeFile(join(stateRoot, "harmless-name.txt"), "state-private"),
      writeFile(join(nestedPrivateRoot, "harmless-name.txt"), "nested-private"),
      writeFile(join(artifactDir, "run-private.events.jsonl"), "transcript-private"),
      writeFile(historyFile, historySentinel),
    ]);
    const service = createReplyArtifactService({
      channelId: "tui", artifactDir, workspace,
      privateRoots: [memoryRoot, stateRoot, nestedPrivateRoot, join(workspace, "data", "history")],
    });
    const response = await reply(service, references([
      "exports/ordinary.txt", join(currentRunOutput, "current.txt"), join(otherRunOutput, "other.txt"),
      join(memoryRoot, "harmless-name.txt"), join(stateRoot, "harmless-name.txt"),
      join(nestedPrivateRoot, "harmless-name.txt"), join(artifactDir, "run-private.events.jsonl"), historyFile,
    ]), { runId: "run-scope" });
    expect(response.parts).toMatchObject([{ name: "ordinary.txt" }, { name: "current.txt" }]);
    expect(response.text?.match(/failed-private/gu)).toHaveLength(6);
    const stored = join(artifactDir, "reply-files", response.parts![0]!.id, "content");
    expect((await reply(service, references([stored]))).text).toBe("![File](reply-part:failed-private)");
    expect(JSON.stringify(response)).not.toContain(historySentinel);
  });

  it("rejects hidden, credential, key-store, state-database, and Unicode-disguised names at any depth", async () => {
    const root = await tempDir();
    const workspace = join(root, "workspace");
    await mkdir(join(workspace, "nested", ".hidden"), { recursive: true });
    const blocked = [
      ".env",
      ".ENV.local",
      "．ｅｎｖ",
      "nested/.hidden/value.txt",
      "nested/mono-agent.config.json",
      "nested/MCP.JSON",
      "nested/auth.json",
      "nested/provider-credentials.toml",
      "nested/ＳＥＣＲＥＴＳ.yaml",
      "nested/To\u200Dken.json",
      "nested/npmrc",
      "nested/id_ED25519",
      "nested/server.PEM",
      "nested/private.KEY",
      "nested/client.CRT",
      "nested/store.P12",
      "nested/vault.JKS",
      "nested/key-store.json",
      "nested/trust‍store.txt",
      "nested/OAuth2.json",
      "nested/cacerts",
      "nested/KUBECONFIG",
      "nested/memory.SQLite",
      "nested/passwords.KDBX",
      `nested/${"a".repeat(64)}.history.json`,
      `nested/${"b".repeat(64)}.dirty.json`,
      "nested/history-lock.sqlite-journal",
      "nested/history-lock.sqlite-shm",
      "nested/history-lock.sqlite-wal",
      "nested/legacy-lock.sqlite3-journal",
      "nested/legacy-lock.sqlite3-shm",
      "nested/legacy-lock.sqlite3-wal",
      "nested/memory.db-journal",
      "nested/memory.db-shm",
      "nested/memory.db-wal",
    ] as const;
    for (const path of blocked) await writeFile(join(workspace, path), `private:${path}`);
    const allowed = [
      "nested/re\u0301sume\u0301.txt",
      "nested/authors-notes.txt",
      "nested/tokenizer.txt",
      "nested/history.json",
      "nested/report-history.json",
      "nested/report.history.json.txt",
      "nested/dirty.json",
      "nested/report-dirty.json",
      "nested/report.dirty.json.txt",
      "nested/sqlite-report.txt",
      "nested/report.sqlite-wal.txt",
      "nested/report.db-shm.txt",
    ] as const;
    for (const path of allowed) await writeFile(join(workspace, path), `public:${path}`);

    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(root, "artifacts") });
    const failed = await reply(service, references(blocked));
    expect(failed.parts).toBeUndefined();
    expect(failed.text?.match(/failed-private/gu)).toHaveLength(blocked.length);
    expect((await reply(service, references(allowed))).parts).toHaveLength(allowed.length);
  });

  it("rejects hardlink aliases and a hardlink swapped in after canonical authorization", async () => {
    const root = await tempDir();
    const workspace = join(root, "workspace");
    const privateRoot = join(root, "private-root");
    await mkdir(workspace);
    await mkdir(privateRoot);
    const privateFile = join(privateRoot, "payload.txt");
    const alias = join(workspace, "ordinary-report.txt");
    await writeFile(privateFile, "hardlink-private-sentinel");
    await link(privateFile, alias);
    const directService = createReplyArtifactService({ channelId: "tui", artifactDir: join(root, "artifacts-direct"), workspace });
    expect((await reply(directService, references([alias]))).text).toBe("![File](reply-part:failed-failed)");
    const swapped = join(workspace, "swapped-report.txt");
    await writeFile(swapped, "initial-public");
    const swapService = createReplyArtifactService({
      artifactDir: join(root, "artifacts-swap"),
      channelId: "tui", workspace,
      beforeSourceOpen: async () => {
        await rm(swapped);
        await link(privateFile, swapped);
      },
    });
    expect((await reply(swapService, references([swapped]))).text).toBe("![File](reply-part:failed-failed)");
  });

  it("rejects a swapped directory component before any adversarial bytes are copied", async () => {
    const root = await tempDir();
    const workspace = join(root, "workspace");
    const sourceDirectory = join(workspace, "source");
    const outsideDirectory = join(root, "outside");
    await mkdir(sourceDirectory, { recursive: true });
    await mkdir(outsideDirectory);
    await writeFile(join(sourceDirectory, "report.txt"), "safe");
    await writeFile(join(outsideDirectory, "report.txt"), "private-secret");
    const service = createReplyArtifactService({
      artifactDir: join(root, "artifacts"),
      channelId: "tui", workspace,
      beforeSourceOpen: async () => {
        await rename(sourceDirectory, join(workspace, "source-original"));
        await symlink(outsideDirectory, sourceDirectory);
      },
    });
    const response = await reply(service, references(["source/report.txt"]));
    expect(response.parts).toBeUndefined();
    expect(response.text).toBe("![File](reply-part:failed-failed)");
  });

  it("preserves good files among traversal, symlink escape, oversize and missing failures", async () => {
    const root = await tempDir();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await writeFile(join(root, "outside.txt"), "out");
    await symlink(join(root, "outside.txt"), join(workspace, "link.txt"));
    await writeFile(join(workspace, "large.txt"), "large");
    await writeFile(join(workspace, "small.txt"), "ok");
    const artifactDir = join(root, "artifacts");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir, maxFileBytes: 3,
      storageBudget: replyArtifactStorageBudgetFor(artifactDir, "unlimited") });
    const response = await reply(service, references(["../outside.txt", "link.txt", "large.txt", "small.txt", "gone.txt"]));
    expect(response.parts).toMatchObject([{ type: "attachment", name: "small.txt" }]);
    expect(response.text).toBe(["failed-private", "failed-private", "failed-too_large", response.parts![0]!.id, "failed-not_found"]
      .map((id) => `![File](reply-part:${id})`).join("\n"));
  });

  it("infers new media types and sanitizes display names at Unicode boundaries", async () => {
    const workspace = await tempDir();
    const files = ["anim.gif", "photo.WebP", "plot.svg", "page.html", "short.htm", "talk.MP3", "chime.wav", "memo.m4a", "a.aac", "b.ogg", "c.oga", "d.opus", "e.flac", "quarterly report.txt", `Cafe\u0301\u202e\u2066-${"😀".repeat(58)}.txt`];
    for (const [index, path] of files.entries()) await writeFile(join(workspace, path), String(index));
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts") });
    const published = attachments(await reply(service, references(files)));
    expect(published.map((part) => part.mediaType)).toEqual([
      "image/gif", "image/webp", "image/svg+xml", "text/html", "text/html", "audio/mpeg", "audio/wav", "audio/mp4", "audio/aac", "audio/ogg", "audio/ogg", "audio/ogg", "audio/flac", "text/plain", "text/plain",
    ]);
    expect(published[13]?.name).toBe("quarterly report.txt");
    expect(published[14]?.name.startsWith("Café-")).toBe(true);
    expect(published[14]?.name).not.toMatch(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069�]/u);
    expect(Buffer.byteLength(published[14]!.name, "utf8")).toBeLessThanOrEqual(240);
  });

  it("rejects oversized owner metadata before publishing an unreadable manifest", async () => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    await writeFile(join(workspace, "report.txt"), "text");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir });
    const response = await reply(service, references(["report.txt"]), { origin: "x".repeat(17_000) });
    expect(response.parts).toBeUndefined();
    expect(response.text).toBe("![File](reply-part:failed-failed)");
    expect(await readdir(join(artifactDir, "reply-files"))).toEqual([".staging"]);
  });

  it("replaces a failed delivery binding at every occurrence without extra parts", async () => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    const root = join(artifactDir, "reply-files");
    await writeFile(join(workspace, "bad.txt"), "bad");
    await writeFile(join(workspace, "good.txt"), "good");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir });
    let badId = "";
    const response = await reply(service, references(["bad.txt", "good.txt", "bad.txt"]), {
      async afterPublish() {
        for (const id of await readdir(root)) {
          if (id === ".staging") continue;
          const path = join(root, id, "metadata.json");
          if (JSON.parse(await readFile(path, "utf8")).name === "bad.txt") {
            badId = id;
            await padJsonFileToLimit(path, 16 * 1024);
          }
        }
      },
    });
    expect(response.parts).toMatchObject([{ name: "good.txt" }]);
    expect(response.text).toBe(`![File](reply-part:failed-failed)\n![File](reply-part:${response.parts![0]!.id})\n![File](reply-part:failed-failed)`);
    await expect(access(join(root, badId))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readdir(join(root, response.parts![0]!.id))).sort()).toEqual(["content", "metadata.json"]);
  });

  it("checks integrity on access and pins an authorized stream across expiry", async () => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    const clock = new Date("2026-08-15T12:00:00Z");
    await writeFile(join(workspace, "report.txt"), "contents");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir, retentionDays: 1, now: () => clock });
    const part = attachments(await reply(service, references(["report.txt"])))[0]!;
    const input = { conversationId: "delivery", reference: part.reference };
    await expect(service.open({ ...input, expectedIntegrityId: "different" })).rejects.toMatchObject({ code: "artifact_integrity_failed" });
    const opened = await service.open(input);
    clock.setUTCDate(17);
    await expect(service.open(input)).rejects.toMatchObject({ code: "artifact_expired" });
    await service.cleanupExpired();
    const content = join(artifactDir, "reply-files", part.id, "content");
    await access(content);
    expect((await collect(opened.body)).toString()).toBe("contents");
    await service.cleanupExpired();
    await expect(service.open(input)).rejects.toMatchObject({ code: "artifact_missing" });
    clock.setUTCDate(15);
    const next = attachments(await reply(service, references(["report.txt"])))[0]!;
    await writeFile(join(artifactDir, "reply-files", next.id, "content"), "tampered");
    await expect(service.open({ ...input, reference: next.reference })).rejects.toMatchObject({ code: "artifact_integrity_failed" });
  });

  it("serializes storage admission, keeping staged and current-run files pinned through cleanup", async () => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    const root = join(artifactDir, "reply-files");
    const entered = deferred();
    const release = deferred();
    const clock = new Date("2026-08-15T12:00:00Z");
    const options = { channelId: "tui", workspace, artifactDir, retentionDays: 1, now: () => clock,
      stagingGraceMs: 1, storageBudget: replyArtifactStorageBudgetFor(artifactDir, 20_000) };
    const first = createReplyArtifactService({ ...options, async beforePublicationCommit() {
      entered.resolve();
      await release.promise;
    } });
    const second = createReplyArtifactService(options);
    await writeFile(join(workspace, "report.txt"), "content");
    const text = references(["report.txt"]);
    const pending = reply(first, text, { async afterPublish() {
      clock.setUTCDate(17);
      await second.cleanupExpired();
      expect(await readdir(root)).toHaveLength(2);
    } });
    try {
      await entered.promise;
      expect(await readdir(root)).toEqual([".staging"]);
      const stage = join(root, ".staging");
      const staged = await readdir(stage);
      expect(staged).toHaveLength(1);
      await utimes(join(stage, staged[0]!), 0, 0);
      const blocked = await reply(second, text);
      expect(blocked.parts).toBeUndefined();
      expect(blocked.text).toBe("![File](reply-part:failed-limit)");
      expect(await readdir(stage)).toEqual(staged);
    } finally { release.resolve(); }
    expect((await pending).parts).toMatchObject([{ type: "attachment" }]);
    await second.cleanupExpired();
    expect(await readdir(root)).toEqual([".staging"]);
  });

  it("counts durable MCP App and file storage and does not evict prior content to make room", async () => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    for (const namespace of ["mcp-apps", "reply-files"]) {
      await mkdir(join(artifactDir, namespace), { recursive: true });
      await writeFile(join(artifactDir, namespace, "existing"), "a".repeat(2048));
    }
    await writeFile(join(workspace, "report.txt"), "hello");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir,
      storageBudget: replyArtifactStorageBudgetFor(artifactDir, 20_000) });
    expect((await reply(service, references(["report.txt"]))).text).toBe("![File](reply-part:failed-limit)");
    expect(await readFile(join(artifactDir, "mcp-apps", "existing"), "utf8")).toHaveLength(2048);
  });

  it("shares the 20-part budget, counting neither repeated references nor rejected files", async () => {
    const workspace = await tempDir();
    const budget = createReplyPartBudget();
    budget.claim("run", "choices");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir: join(workspace, "artifacts"), replyPartBudget: budget });
    const paths = Array.from({ length: 20 }, (_, i) => `file-${i}.txt`);
    await Promise.all(paths.map((path) => writeFile(join(workspace, path), path)));
    const response = await reply(service, references(["missing.txt", ...paths, paths[0]!]));
    expect(response.parts).toHaveLength(19);
    expect(response.text?.match(/failed-limit/gu)).toHaveLength(1);
    expect(response.text?.split("\n").at(-1)).toBe(`![File](reply-part:${response.parts![0]!.id})`);
    expect((await reply(service, references(paths))).parts).toHaveLength(20);
  });

  it("discards files after settlement unless the response belongs to the published run", async () => {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir });
    await writeFile(join(workspace, "report.txt"), "content");
    const text = references(["report.txt"]);
    const response = await reply(service, text, { responseRunId: "other" });
    expect(response).toEqual({ text, metadata: { runId: "other" } });
    await expect(reply(service, text, { async afterPublish() { throw new Error("cancelled"); } })).rejects.toThrow("cancelled");
    expect(await readdir(join(artifactDir, "reply-files"))).toEqual([".staging"]);
  });
});

describe("local files in HTML reply artifacts", () => {
  async function setup(options: Partial<Parameters<typeof createReplyArtifactService>[0]> = {}) {
    const workspace = await tempDir();
    const artifactDir = join(workspace, "artifacts");
    const service = createReplyArtifactService({ channelId: "tui", workspace, artifactDir, ...options });
    async function publish(path = "page.html", afterPublish?: () => Promise<void>) {
      const response = await reply(service, references([path]), afterPublish === undefined ? {} : { afterPublish });
      const part = attachments(response)[0]!;
      expect(part).toMatchObject({ mediaType: "text/html" });
      const { body } = await service.open({ conversationId: "delivery", reference: part.reference });
      return { bytes: await collect(body), part };
    }
    return { workspace, artifactDir, publish, service };
  }

  function frameSources(page: string) {
    return parseFragment(page).childNodes.flatMap((node) => {
      if (!("tagName" in node) || node.tagName !== "iframe") return [];
      return [Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]))];
    });
  }

  it("embeds scripts, stylesheets, sources and posters using HTML positions and preserves other markup", async () => {
    const { workspace, publish } = await setup();
    const folder = join(workspace, "reports");
    await mkdir(folder);
    const entries = {
      "page.html": [
        '<!doctype html><HTML lang="en"><head>',
        '<link rel="StyleSheet" href="theme.css" media="screen">',
        '<SCRIPT type="module" src="code.js" data-kind="math">ignored</SCRIPT></head>',
        '<body>Olá 🚲 <!-- <img src=plot.png> -->',
        "<IMG alt='A &amp; B' SRC=plot%20%26%20legend.png>",
        '<picture><source src=plot.webp><img src="https://files.example/plot.png"></picture>',
        '<audio src="clip.mp3"></audio><video src=clip.mp4 poster="plot.webp"></video>',
        '<link rel="icon" href="plot.webp"><img src="//files.example/plot.png">',
        '</body></HTML>',
      ].join("\n"),
      "theme.css": 'p::after { content: "</style>" }',
      "code.js": 'const example = "</ScRiPt>";',
      "plot & legend.png": "png",
      "plot.webp": "webp",
      "clip.mp3": "audio",
      "clip.mp4": "video",
    };
    for (const [file, contents] of Object.entries(entries)) await writeFile(join(folder, file), contents);
    const { bytes } = await publish("reports/page.html");
    expect(bytes.toString()).toBe([
      '<!doctype html><HTML lang="en"><head>',
      '<style media="screen">p::after { content: "<\\2f style>" }</style>',
      '<SCRIPT type="module" data-kind="math">const example = "<\\/ScRiPt>";</SCRIPT></head>',
      '<body>Olá 🚲 <!-- <img src=plot.png> -->',
      "<IMG alt='A &amp; B' src=\"data:image/png;base64,cG5n\">",
      '<picture><source src="data:image/webp;base64,d2VicA=="><img src="https://files.example/plot.png"></picture>',
      '<audio src="data:audio/mpeg;base64,YXVkaW8="></audio><video src="data:video/mp4;base64,dmlkZW8=" poster="data:image/webp;base64,d2VicA=="></video>',
      '<link rel="icon" href="plot.webp"><img src="//files.example/plot.png">',
      '</body></HTML>',
    ].join("\n"));
  });

  it.each([false, true])("runs classic deferred scripts after the body in source order (nested=%s)", async (nested) => {
    const { workspace, publish } = await setup();
    const authored = '<!doctype html><html><head><script defer src="first.js" data-order="first"></script>'
      + '<script src="second.js" defer></script><script type="module" defer src="module.js"></script>'
      + '<script async defer src="async.js"></script></head><body><p id="status">Report</p></body></html>';
    await writeFile(join(workspace, "page.html"), nested ? '<iframe src="child.html"></iframe>' : authored);
    if (nested) await writeFile(join(workspace, "child.html"), authored);
    await writeFile(join(workspace, "first.js"), 'const statusPanel = document.getElementById("status");');
    await writeFile(join(workspace, "second.js"), 'statusPanel.textContent += " ready";');
    await writeFile(join(workspace, "module.js"), "export {};");
    await writeFile(join(workspace, "async.js"), "void 0;");

    const output = (await publish()).bytes.toString();
    const page = nested ? frameSources(output)[0]!.srcdoc! : output;
    expect(page).toBe('<!doctype html><html><head><script type="module" defer>export {};</script>'
      + '<script async defer>void 0;</script></head><body><p id="status">Report</p>'
      + '<script data-order="first">const statusPanel = document.getElementById("status");</script>'
      + '<script>statusPanel.textContent += " ready";</script></body></html>');

    const elements = (parent: DefaultTreeAdapterTypes.ParentNode): DefaultTreeAdapterTypes.Element[] =>
      parent.childNodes.filter((node): node is DefaultTreeAdapterTypes.Element => "tagName" in node);
    const body = elements(elements(parse(page))[0]!).find((node) => node.tagName === "body")!;
    const [paragraph, ...scripts] = elements(body);
    const status = { textContent: "Report" };
    const globals = createContext({ document: { getElementById: (id: string) => paragraph?.attrs[0]?.value === id ? status : null } });
    for (const script of scripts) {
      expect(script.tagName).toBe("script");
      const text = script.childNodes[0];
      if (!text || !("value" in text)) throw new Error("Expected script text");
      runInContext(text.value, globals);
    }
    expect(status.textContent).toBe("Report ready");
  });

  it("keeps the page parseable after script text containing a comment opener and a script opener", async () => {
    const { workspace, publish } = await setup();
    await writeFile(join(workspace, "page.html"), '<script src="examples.js"></script><p>After the script</p>');
    await writeFile(join(workspace, "examples.js"), 'const t = "<!--<script>";');
    const { bytes } = await publish();
    const [script, paragraph] = parseFragment(bytes.toString()).childNodes;
    expect(script).toMatchObject({ tagName: "script", childNodes: [{ value: 'const t = "<\\!--<script>";' }] });
    expect(paragraph).toMatchObject({ tagName: "p", childNodes: [{ value: "After the script" }] });
  });

  it("strips URL suffixes before looking up local files but preserves percent-encoded delimiters", async () => {
    const { workspace, publish } = await setup();
    await writeFile(join(workspace, "page.html"), '<script src="app.js?v=2#init"></script><link rel="stylesheet" href="s.css#x">'
      + '<img src="results%23a%3Fb.svg?v=3"><img src="#section"><img src="?only=query">');
    await writeFile(join(workspace, "app.js"), "void 2;");
    await writeFile(join(workspace, "s.css"), "p{color:red}");
    await writeFile(join(workspace, "results#a?b.svg"), "<svg/>");
    expect((await publish()).bytes.toString()).toBe('<script>void 2;</script><style>p{color:red}</style>'
      + '<img src="data:image/svg+xml;base64,PHN2Zy8+"><img src="#section"><img src="?only=query">');
  });

  it("embeds a sibling from the current run's output before cleanup", async () => {
    const { artifactDir, publish } = await setup();
    const output = join(artifactDir, "outbound", "run");
    await mkdir(output, { recursive: true });
    const page = join(output, "view.htm");
    await writeFile(page, '<img src="plot.svg">');
    await writeFile(join(output, "plot.svg"), "<svg/>");
    const { bytes } = await publish(page, async () => { await rm(output, { recursive: true }); });
    expect(bytes.toString()).toBe('<img src="data:image/svg+xml;base64,PHN2Zy8+">');
  });

  it("leaves missing, private, linked and out-of-run files in place without dropping the page", async () => {
    const { workspace, artifactDir, publish } = await setup();
    await mkdir(join(workspace, "assets"));
    await mkdir(join(artifactDir, "outbound", "other-run"), { recursive: true });
    await writeFile(join(workspace, "assets", "safe.png"), "safe");
    await writeFile(join(workspace, ".env"), "private");
    await writeFile(join(artifactDir, "outbound", "other-run", "hidden.svg"), "private");
    await symlink(join(workspace, "assets", "safe.png"), join(workspace, "alias.png"));
    await symlink(join(workspace, "assets"), join(workspace, "alias-dir"));
    await link(join(workspace, ".env"), join(workspace, "linked.png"));
    const unavailable = ["missing.png", ".env", "%2eenv", "artifacts/outbound/other-run/hidden.svg",
      "alias.png", "alias-dir/safe.png", "linked.png"].map((path) => `<img src="${path}">`).join("\n");
    await writeFile(join(workspace, "page.html"), `${unavailable}\n<img src="assets/safe.png">`);
    expect((await publish()).bytes.toString()).toBe(`${unavailable}\n<img src="data:image/png;base64,c2FmZQ==">`);
  });

  it("leaves a dependency switched after authorization out of the published bytes", async () => {
    let target: string;
    let alias: string;
    let opens = 0;
    const { workspace, publish } = await setup({
      async beforeSourceOpen() {
        if (++opens !== 2) return;
        await rm(alias);
        await symlink(target, alias);
      },
    });
    target = join(workspace, ".env");
    alias = join(workspace, "asset.png");
    await writeFile(target, "private");
    await writeFile(alias, "public");
    await writeFile(join(workspace, "page.html"), '<img src="asset.png">');
    expect((await publish()).bytes.toString()).toBe('<img src="asset.png">');
    expect(opens).toBe(2);
  });

  it("skips a self-include and a two-page cycle on the active stack, not repeated siblings", async () => {
    const { workspace, publish } = await setup();
    await writeFile(join(workspace, "page.html"), [
      '<iframe src="./page.html" title="Self"></iframe>',
      '<iframe src="child.html" title="Child"></iframe>',
      '<iframe src="child.html" title="Again"></iframe>',
      '<iframe src="child.html" srcdoc="Already written"></iframe>',
    ].join("\n"));
    const child = '<p>Child</p><iframe src="page.html"></iframe>';
    await writeFile(join(workspace, "child.html"), child);
    expect(frameSources((await publish()).bytes.toString())).toEqual([
      { src: "./page.html", title: "Self" },
      { srcdoc: child, title: "Child" },
      { srcdoc: child, title: "Again" },
      { src: "child.html", srcdoc: "Already written" },
    ]);
  });

  it("escapes and embeds four nested frames, resolving each path from its own page", async () => {
    const { workspace, publish } = await setup();
    let directory = workspace;
    for (let level = 0; level < 4; level++) {
      await writeFile(join(directory, "page.html"), `<iframe title="Level ${level + 1}" src=next/page.html></iframe>`);
      directory = join(directory, "next");
      await mkdir(directory);
    }
    await writeFile(join(directory, "page.html"), '<p title="&quot; &amp; &lt;">Final frame</p><img src=plot.png>');
    await writeFile(join(directory, "plot.png"), "image");
    let page = (await publish()).bytes.toString();
    for (let level = 1; level <= 4; level++) {
      const [attrs] = frameSources(page);
      expect(attrs).toMatchObject({ title: `Level ${level}`, srcdoc: expect.any(String) });
      expect(attrs).not.toHaveProperty("src");
      page = attrs!.srcdoc!;
    }
    expect(page).toBe('<p title="&quot; &amp; &lt;">Final frame</p><img src="data:image/png;base64,aW1hZ2U=">');
  });

  it("publishes invalid UTF-8 byte for byte, and leaves invalid text dependencies untouched", async () => {
    const { workspace, publish } = await setup();
    const bad = Buffer.concat([Buffer.from([0xff]), Buffer.from('<img src="existing.png">')]);
    await writeFile(join(workspace, "bad.html"), bad);
    await writeFile(join(workspace, "existing.png"), "image");
    expect((await publish("bad.html")).bytes).toEqual(bad);
    await writeFile(join(workspace, "page.html"), '<script src="bad.html"></script><iframe src="bad.html"></iframe>');
    expect((await publish()).bytes.toString()).toBe('<script src="bad.html"></script><iframe src="bad.html"></iframe>');
  });

  it("rejects an oversized source page even if embedding would shrink it below the limit", async () => {
    const beforeSourceOpen = vi.fn();
    const { workspace, service } = await setup({ maxFileBytes: 48, beforeSourceOpen });
    await writeFile(join(workspace, "page.html"), '<link rel="stylesheet" href="long-name-for-style.css">');
    await writeFile(join(workspace, "long-name-for-style.css"), "p{}");
    const response = await reply(service, references(["page.html"]));
    expect(response.text).toBe("![File](reply-part:failed-too_large)");
    expect(response.parts).toBeUndefined();
    expect(beforeSourceOpen).toHaveBeenCalledOnce();
  });

  it("fails the page when any authorized dependency is too large, even if its text is invalid UTF-8", async () => {
    const { workspace, service } = await setup({ maxFileBytes: 64 });
    await writeFile(join(workspace, "page.html"), '<iframe src="child.html"></iframe>');
    await writeFile(join(workspace, "child.html"), '<script src="too-big.js"></script>');
    await writeFile(join(workspace, "too-big.js"), Buffer.alloc(65, 0xff));
    const response = await reply(service, references(["page.html"]));
    expect(response.text).toBe("![File](reply-part:failed-too_large)");
    expect(response.parts).toBeUndefined();
  });

  it("rejects a page that grows beyond the finished byte limit", async () => {
    const { workspace, service } = await setup({ maxFileBytes: 64 });
    await writeFile(join(workspace, "page.html"), '<img src="plot.png">');
    await writeFile(join(workspace, "plot.png"), Buffer.alloc(40));
    const response = await reply(service, references(["page.html"]));
    expect(response.text).toBe("![File](reply-part:failed-too_large)");
    expect(response.parts).toBeUndefined();
  });

  it("uses the finished UTF-8 size and hash for storage admission, the manifest and the part", async () => {
    const reserve = vi.fn(async (_bytes: number) => ({ async release() {} }));
    const { workspace, artifactDir, publish } = await setup({
      maxFileBytes: 128,
      storageBudget: { ...replyArtifactStorageBudgetFor("test-budget", "unlimited"), reserve },
    });
    const output = '<p>Juin ☀</p><style>p{color:red}</style>';
    await writeFile(join(workspace, "page.html"), '<p>Juin ☀</p><link rel="stylesheet" href="about-this-report.css">');
    await writeFile(join(workspace, "about-this-report.css"), "p{color:red}");
    const { bytes, part } = await publish();
    const sizeBytes = Buffer.byteLength(output, "utf8");
    const integrityId = `sha256:${createHash("sha256").update(output).digest("hex")}`;
    expect(bytes.toString()).toBe(output);
    expect(reserve).toHaveBeenNthCalledWith(1, sizeBytes + 16 * 1024);
    expect(part).toMatchObject({ sizeBytes, integrityId });
    const metadata = JSON.parse(await readFile(join(artifactDir, "reply-files", part.reference.id, "metadata.json"), "utf8"));
    expect(metadata).toMatchObject({ sizeBytes, integrityId });
  });
});

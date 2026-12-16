import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sweepUploadPartials, takeUploads, uploadOperator } from "../channels/upload-streams.js";

it("refuses a copied, dropped or mismatched upload binding and never treats ordinary metadata as authority", async () => {
  const web = { threadId: "chat", turnId: "turn", userMessageId: "message", ownerText: "" };
  const metadata = { web, source: "web" };
  const request = { conversationId: "web:chat", userMessage: "", abortSignal: new AbortController().signal, metadata };
  const scope = { ...web, sourceId: "example", instance: "generation", grant: "synthetic" };
  expect(takeUploads(request)).toBeUndefined();
  await expect(uploadOperator()(scope, metadata, async () => {
    expect(() => takeUploads({ ...request, metadata: { ...metadata } })).toThrow(/verify/u);
    expect(() => takeUploads({ ...request, conversationId: "web:other" })).toThrow(/verify/u);
    expect(typeof takeUploads(request)).toBe("function");
    return { text: "skipped" };
  })).rejects.toThrow(/verify/u);
  expect(takeUploads(request)).toBeUndefined();
});

it("reaps only old private partial upload directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "upload-sweep-"));
  try {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const old = `.partial-upload-${uuid}`, published = `upload-${uuid}`, fresh = `${old.slice(0, -1)}6`;
    for (const name of [old, published, fresh, ".partial-upload-other"]) {
      await mkdir(join(root, name), { mode: 0o700 });
      if (name !== fresh) await utimes(join(root, name), 1, 1);
    }
    await sweepUploadPartials(root);
    expect((await readdir(root)).sort()).toEqual([fresh, published, ".partial-upload-other"].sort());
  } finally { await rm(root, { force: true, recursive: true }); }
});

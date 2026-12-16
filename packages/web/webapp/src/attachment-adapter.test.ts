import type { Attachment, PendingAttachment } from "@assistant-ui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, uploadContent } from "./api";
import {
  inferAttachmentContentType,
  WebUploadAttachmentAdapter,
} from "./attachment-adapter";
import { attachment, uploadLimits } from "./test/fixtures";

vi.mock("./api", () => ({
  api: {
    createUpload: vi.fn(),
    transcribe: vi.fn(),
    deleteUpload: vi.fn(),
    uploadAvailable: vi.fn(),
  },
  uploadContent: vi.fn(),
}));

const createFile = (name: string, size = 4, type = "") =>
  new File(["x".repeat(size)], name, { type });

describe("WebUploadAttachmentAdapter", () => {
  let nextId = 0;

  beforeEach(() => {
    nextId = 0;
    vi.clearAllMocks();
    vi.mocked(api.createUpload).mockImplementation(async (file) =>
      attachment(`upload-${++nextId}`, {
        name: file.name,
        contentType: file.type,
        sizeBytes: file.size,
        kind: file.type.startsWith("image/") ? "image" : "document",
      }),
    );
    vi.mocked(api.deleteUpload).mockResolvedValue(undefined);
    vi.mocked(uploadContent).mockImplementation(async (upload) => ({
      ...upload,
      uploaded: true,
    }));
  });

  it.each([
    ["README.md", "text/markdown"],
    ["rows.CSV", "text/csv"],
    ["photo.PNG", "image/png"],
    ["unknown.bin", "application/octet-stream"],
  ])("infers %s as %s when the browser omits File.type", (name, expected) => {
    expect(inferAttachmentContentType(createFile(name))).toBe(expected);
  });

  it("canonicalizes Safari's Voice Memo type to the allowlisted audio type", () => {
    expect(inferAttachmentContentType(createFile("memo.m4a", 4, "audio/x-m4a"))).toBe("audio/mp4");
    expect(inferAttachmentContentType(createFile("memo.m4a", 4, " Audio/X-M4A "))).toBe("audio/mp4");
  });

  it("falls back to the allowlisted type for an extension-only Voice Memo", () => {
    expect(inferAttachmentContentType(createFile("memo.m4a"))).toBe("audio/mp4");
  });

  it("does not resolve inherited Object properties as aliases", () => {
    expect(inferAttachmentContentType(createFile("odd.bin", 4, "constructor"))).toBe("constructor");
  });

  it("advertises both MIME types and file extensions to the device picker", () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    expect(adapter.accept).toContain("text/markdown");
    expect(adapter.accept).toContain(".md");
    expect(adapter.accept).toContain(".csv");
  });

  it("still offers .m4a when the allowlist includes the canonical audio type", () => {
    const adapter = new WebUploadAttachmentAdapter({
      ...uploadLimits,
      accept: [...uploadLimits.accept, "audio/mp4"],
    });
    expect(adapter.accept).toContain("audio/mp4");
    expect(adapter.accept).toContain(".m4a");
  });

  it("cancels a waiting batch immediately without bypassing a stalled predecessor", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    let release!: () => void;
    vi.mocked(api.createUpload).mockImplementationOnce(file => new Promise(resolve => {
      release = () => resolve(attachment("first", { name: file.name }));
    }));
    const first = adapter.add({ file: createFile("first.md") }).next();
    const owner = new AbortController();
    const waiting = adapter.stageNotes([createFile("notes.md", 4, "text/markdown")], owner.signal, () => []);
    const next = adapter.add({ file: createFile("last.md") }).next();
    owner.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, next]);
    expect(api.createUpload).toHaveBeenCalledTimes(2);
    adapter.disposeUnsent();
  });

  it("releases a stalled POST and cleans late reservations without waiting for DELETE", async () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxFilesPerTurn: 1 });
    let release!: () => void;
    vi.mocked(api.createUpload).mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(attachment("late"));
    }));
    vi.mocked(api.deleteUpload).mockImplementationOnce(() => new Promise(() => {}));
    const owner = new AbortController();
    const waiting = adapter.stageNotes([createFile("notes.md", 4, "text/markdown")], owner.signal, () => []);
    await vi.waitFor(() => expect(api.createUpload).toHaveBeenCalledTimes(1));
    owner.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await adapter.add({ file: createFile("manual.md") }).next();
    release();
    await vi.waitFor(() => expect(api.deleteUpload).toHaveBeenCalledWith("late"));
    expect(uploadContent).toHaveBeenCalledTimes(1);
    adapter.disposeUnsent();
  });

  it("keeps staged bytes private until transfer and never reuploads a retired file", async () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxFilesPerTurn: 1 });
    const file = createFile("notes.md", 4, "text/markdown");
    const batch = await adapter.stageNotes([file], new AbortController().signal, () => []);
    adapter.setPublishing(true);
    const item = (await adapter.add({ file }).next()).value as PendingAttachment;
    expect(item.file).toBe(file);
    expect(adapter.parkCompleted(item)).toEqual([]);
    expect(() => adapter.beginSend([item])).toThrow();
    expect(() => adapter.snapshotFiles([item])).toThrow();
    await expect(adapter.send(item)).rejects.toThrow();
    vi.mocked(api.deleteUpload).mockImplementationOnce(() => new Promise(() => {}));
    await adapter.remove(item);
    expect(() => batch.transfer()).toThrow();
    batch.rollback(); adapter.setPublishing(false);
    expect((await adapter.add({ file }).next()).done).toBe(true);
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    await adapter.add({ file: createFile("manual.md") }).next();
    adapter.disposeUnsent();
  });

  it("budgets voice against manual and failed chips, not revocable notes, and blocks it during publication", async () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxTurnBytes: 16, maxFilesPerTurn: 3 });
    await adapter.add({ file: createFile("manual.md", 6) }).next();
    const failed = { id: "failed", file: createFile("failed.md", 2) };
    const batch = await adapter.stageNotes([createFile("notes.md", 4, "text/markdown")], new AbortController().signal, () => []);
    expect(adapter.recordingBudget()).toBe(10);
    expect(adapter.recordingBudget([failed])).toBe(8);
    adapter.setPublishing(true);
    expect(adapter.recordingBudget()).toBe(0);
    batch.rollback(); adapter.setPublishing(false);
    expect(adapter.recordingBudget([failed])).toBe(8);
    adapter.disposeUnsent();
  });

  it("checks whole-batch bounds and refuses mismatched PUTs before any chip", async () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxTurnBytes: 6 });
    const file = () => createFile("notes.md", 4, "text/markdown");
    const stage = (...files: File[]) => adapter.stageNotes(files, new AbortController().signal, () => []);
    await expect(stage(file(), file())).rejects.toThrow();
    expect(api.createUpload).not.toHaveBeenCalled();
    for (const change of [{ id: "unknown" }, { uploaded: false }, { sizeBytes: 3 }, { contentType: "text/plain" }]) {
      vi.mocked(uploadContent).mockImplementationOnce(async upload => ({ ...upload, uploaded: true, ...change }));
      await expect(stage(file())).rejects.toThrow("mismatch");
    }
    expect(api.deleteUpload).toHaveBeenCalledTimes(4);
    expect(api.deleteUpload).not.toHaveBeenCalledWith("unknown");
  });

  it("uses the server's opaque classification and rejects over-limit companions before upload", async () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxFileBytes: 209715200, maxTurnBytes: 209715200, anyFile: true });
    expect(adapter.accept).toBe("*");
    const file = createFile("image.svg", 0, "image/svg+xml");
    Object.defineProperty(file, "size", { value: 209715200 });
    vi.mocked(api.createUpload).mockResolvedValueOnce(attachment("opaque", { sizeBytes: file.size, name: "image.svg", kind: "document", contentType: "application/octet-stream" }));
    for await (const chip of adapter.add({ file })) {
      expect(chip).toMatchObject({ type: "document", contentType: "application/octet-stream" });
    }
    await expect(adapter.add({ file: createFile("one", 1) }).next()).rejects.toThrow(/per-message/u);
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    adapter.disposeUnsent();
  });

  it("does not upload a missing staged-only companion as an empty replacement", async () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxFileBytes: 209715200, maxTurnBytes: 209715200, anyFile: true });
    adapter.restoreFiles([{ id: "expired", size: 209715199, name: "archive", recorded: false }]);
    vi.mocked(api.uploadAvailable).mockResolvedValueOnce(false);
    await expect(adapter.restage([{ id: "expired", name: "archive", type: "document", content: [], status: { type: "complete" } }],
      new AbortController().signal)).rejects.toThrow(/reselect/u);
    expect(api.createUpload).not.toHaveBeenCalled();
    expect(api.deleteUpload).not.toHaveBeenCalled();
  });

  it("serializes concurrent reservations so eleven simultaneous files cannot exceed ten", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const generators = Array.from({ length: 11 }, (_, index) =>
      adapter.add({ file: createFile(`file-${index}.md`) }),
    );

    const results = await Promise.allSettled(generators.map((generator) => generator.next()));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(10);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(api.createUpload).toHaveBeenCalledTimes(10);
    adapter.disposeUnsent();
  });

  it("serializes aggregate-byte checks across simultaneous files", async () => {
    const adapter = new WebUploadAttachmentAdapter({
      ...uploadLimits,
      maxTurnBytes: 8,
    });
    const generators = Array.from({ length: 3 }, (_, index) =>
      adapter.add({ file: createFile(`file-${index}.md`, 4) }),
    );

    const results = await Promise.allSettled(generators.map((generator) => generator.next()));

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(api.createUpload).toHaveBeenCalledTimes(2);
    adapter.disposeUnsent();
  });

  it("does not lose the completion wakeup when a local upload finishes immediately", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const generator = adapter.add({ file: createFile("fast.md") });

    expect((await generator.next()).value?.status.type).toBe("running");
    expect((await generator.next()).value?.status.type).toBe("requires-action");
  });

  it("removes a completed chip even when server cleanup transiently fails", async () => {
    vi.mocked(api.deleteUpload).mockRejectedValueOnce(new Error("temporary"));
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const generator = adapter.add({ file: createFile("notes.md") });
    await generator.next();
    const completed = (await generator.next()).value as PendingAttachment;

    await expect(adapter.remove(completed)).resolves.toBeUndefined();
    await expect(adapter.send(completed)).rejects.toThrow("has not finished uploading");
  });

  it("protects submitted IDs across thread creation and cleans them after a failed turn", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const generator = adapter.add({ file: createFile("turn.md") });
    await generator.next();
    const completed = (await generator.next()).value as PendingAttachment;

    expect(adapter.beginSend([completed])).toEqual(["upload-1"]);
    adapter.disposeUnsent();
    await Promise.resolve();
    expect(api.deleteUpload).not.toHaveBeenCalled();

    await adapter.failSend([completed]);

    expect(api.deleteUpload).toHaveBeenCalledWith("upload-1");
    await expect(adapter.send(completed)).rejects.toThrow("has not finished uploading");
  });

  it("rehydrates a recoverable failed send without uploading or deleting the staged file", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const generator = adapter.add({ file: createFile("retry.md") });
    await generator.next();
    const completed = (await generator.next()).value as PendingAttachment;
    const submitted = await adapter.send(completed);

    adapter.beginSend([submitted]);
    adapter.disposeUnsent();
    adapter.recoverSend([submitted]);

    const recoveryFile = adapter.prepareRecoveryAttachment(submitted);
    if (!(recoveryFile instanceof File)) throw new Error("Expected the original local file.");
    const recovery = adapter.add({ file: recoveryFile });
    const restored = (await recovery.next()).value as PendingAttachment;

    expect(restored).toMatchObject({
      id: "upload-1",
      status: { type: "requires-action", reason: "composer-send" },
    });
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    expect(api.deleteUpload).not.toHaveBeenCalled();
    await expect(adapter.send(restored)).resolves.toMatchObject({ id: "upload-1" });

    adapter.releaseRecovery([restored]);
    adapter.beginSend([restored]);
    adapter.completeSend([restored]);
    await expect(adapter.send(restored)).rejects.toThrow("has not finished uploading");
  });

  it("aborts an in-flight transfer and cannot resurrect it after removal", async () => {
    vi.mocked(uploadContent).mockImplementation(
      (_upload, _file, _onProgress, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("cancelled", "AbortError")),
            { once: true },
          );
        }),
    );
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const generator = adapter.add({ file: createFile("large.pdf", 6, "application/pdf") });
    const pending = (await generator.next()).value as PendingAttachment;

    await adapter.remove(pending as Attachment);

    await expect(generator.next()).rejects.toMatchObject({ name: "AbortError" });
    await expect(adapter.send(pending)).rejects.toThrow("has not finished uploading");
  });

  it("disposes staged uploads when the agent or thread context changes", async () => {
    vi.mocked(uploadContent).mockImplementation(
      (_upload, _file, _onProgress, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("context changed", "AbortError")),
            { once: true },
          );
        }),
    );
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const generator = adapter.add({ file: createFile("context.md") });
    await generator.next();

    adapter.disposeUnsent();

    await expect(generator.next()).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(api.deleteUpload).toHaveBeenCalledWith("upload-1"));
  });
  async function stageRecorded(adapter: WebUploadAttachmentAdapter, name = "recording.webm", recorded = true) {
    const file = createFile(name, 4, "audio/webm");
    if (recorded) adapter.registerRecording(file);
    let value!: PendingAttachment;
    for await (const update of adapter.add({ file })) value = update;
    return adapter.send(value);
  }
  it("uses explicit recording intent, not MIME or filenames", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const uploaded = await stageRecorded(adapter, "recording.webm", false);
    expect(adapter.hasRecordings([uploaded])).toBe(false);
    expect(await adapter.prepareRecordedText("Typed text", [uploaded], "thread", new AbortController().signal, () => true)).toBe("Typed text");
    expect(api.transcribe).not.toHaveBeenCalled();
  });
  it("serially prepares only recordings in attachment order and retains successful transcript cache through recovery", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const first = await stageRecorded(adapter, "first.webm");
    const generic = await stageRecorded(adapter, "arbitrary.webm", false);
    const second = await stageRecorded(adapter, "second.webm");
    const items = [first, generic, second];
    adapter.beginSend(items); adapter.disposeUnsent(); expect(api.deleteUpload).not.toHaveBeenCalled();
    vi.mocked(api.transcribe).mockResolvedValueOnce({ text: "First transcript" }).mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(adapter.prepareRecordedText("Authored", items, "thread", new AbortController().signal, () => true)).rejects.toThrow("provider unavailable");
    expect(api.transcribe).toHaveBeenCalledTimes(2);
    adapter.recoverSend(items);
    let restored!: PendingAttachment;
    for await (const update of adapter.add({ file: adapter.prepareRecoveryAttachment(first) as File })) restored = update;
    expect(restored.id).toBe(first.id);
    adapter.beginSend(items);
    vi.mocked(api.transcribe).mockResolvedValueOnce({ text: "Second transcript" });
    expect(await adapter.prepareRecordedText("Authored", items, "thread", new AbortController().signal, () => true)).toBe('Authored\n\nAudio transcript 1 ("first.webm"):\nFirst transcript\n\nAudio transcript 2 ("second.webm"):\nSecond transcript');
    expect(api.transcribe).toHaveBeenCalledTimes(3); expect((vi.mocked(api.transcribe).mock.calls[2]![1] as File).name).toBe("second.webm");
    adapter.completeSend(items); expect(adapter.hasRecordings(items)).toBe(false);
  });
  it("does not cache a cancelled or stale provider result, and rejects empty or oversized transcripts", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const item = await stageRecorded(adapter);
    const controller = new AbortController();
    vi.mocked(api.transcribe).mockImplementationOnce(async () => { controller.abort(); return { text: "stale" }; });
    await expect(adapter.prepareRecordedText("", [item], "thread", controller.signal, () => true)).rejects.toThrow();
    vi.mocked(api.transcribe).mockResolvedValueOnce({ text: "  " });
    await expect(adapter.prepareRecordedText("", [item], "thread", new AbortController().signal, () => true)).rejects.toThrow("empty");
    vi.mocked(api.transcribe).mockResolvedValueOnce({ text: "x".repeat(8001) });
    await expect(adapter.prepareRecordedText("", [item], "thread", new AbortController().signal, () => true)).rejects.toThrow("limit");
    vi.mocked(api.transcribe).mockResolvedValueOnce({ text: "current" });
    await expect(adapter.prepareRecordedText("x".repeat(200_000), [item], "thread", new AbortController().signal, () => true)).rejects.toThrow("message limit");
    expect(api.transcribe).toHaveBeenCalledTimes(4);
  });

  it("pending and restored recordings do not consume another message's attachment budget", async () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxFilesPerTurn: 1, maxTurnBytes: 4 });
    const first = await stageRecorded(adapter);
    expect(adapter.recordingBudget()).toBe(0);
    const files = adapter.snapshotFiles([first]);
    adapter.beginSend([first]);
    expect(adapter.recordingBudget()).toBe(4);
    adapter.restoreFiles(files);
    expect(adapter.recordingBudget()).toBe(4);
    await adapter.restage([first], new AbortController().signal);
    expect(adapter.recordingBudget()).toBe(4);
    const second = await stageRecorded(adapter, "other-conversation.webm");
    expect(second.id).not.toBe(first.id);
    expect(adapter.recordingBudget()).toBe(0);
  });

  it("counts failed composer files against the remaining capture byte/count budget", () => {
    const adapter = new WebUploadAttachmentAdapter({ ...uploadLimits, maxTurnBytes: 32 });
    expect(adapter.recordingBudget([{ id: "failed-one", file: createFile("one.webm", 14) }, { id: "failed-two", file: createFile("two.webm", 14) }])).toBe(4);
    expect(adapter.recordingBudget(Array.from({ length: 10 }, (_, index) => ({ id: `failed-${index}` })))).toBe(0);
  });

  it("blocks incomplete recordings but allows the adapter’s ready composer-send state", () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const file = createFile("recording.webm"); adapter.registerRecording(file);
    expect(adapter.hasIncompleteRecording([{ file, status: { type: "requires-action" } }])).toBe(false);
    expect(adapter.hasIncompleteRecording([{ file, status: { type: "incomplete" } }])).toBe(true);
    expect(adapter.hasIncompleteRecording([{ file: createFile("ordinary.webm"), status: { type: "incomplete" } }])).toBe(false);
  });

  it.each(["resolve", "reject"] as const)("cancels recorded reservation before a late %s without yielding or reviving a chip", async (outcome) => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const file = createFile("recording.webm", 4, "audio/webm"); const controller = new AbortController();
    adapter.registerRecording(file, controller.signal);
    let resolve!: (value: ReturnType<typeof attachment>) => void; let reject!: (error: Error) => void;
    vi.mocked(api.createUpload).mockImplementationOnce(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
    const generator = adapter.add({ file }); const next = generator.next();
    await vi.waitFor(() => expect(api.createUpload).toHaveBeenCalled()); controller.abort();
    if (outcome === "resolve") resolve(attachment("cancelled-reservation")); else reject(new Error("late refusal"));
    expect(await next).toEqual({ done: true, value: undefined }); expect(uploadContent).not.toHaveBeenCalled();
    if (outcome === "resolve") expect(api.deleteUpload).toHaveBeenCalledWith("cancelled-reservation");
    expect(adapter.hasRecordings([{ id: "cancelled-reservation" }])).toBe(false);
  });
  it("cleans a cancelled recorded transfer even when transport ignores abort and later succeeds", async () => {
    const adapter = new WebUploadAttachmentAdapter(uploadLimits);
    const file = createFile("recording.webm", 4, "audio/webm"); const controller = new AbortController();
    adapter.registerRecording(file, controller.signal);
    let resolve!: (value: ReturnType<typeof attachment>) => void;
    vi.mocked(uploadContent).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const generator = adapter.add({ file }); const first = (await generator.next()).value as PendingAttachment;
    controller.abort(); resolve({ ...attachment(first.id), uploaded: true });
    expect(await generator.next()).toEqual({ done: true, value: undefined });
    expect(api.deleteUpload).toHaveBeenCalledWith(first.id); expect(adapter.hasRecordings([first])).toBe(false);
  });

});

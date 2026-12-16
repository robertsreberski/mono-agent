import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_AGENT_ATTACHMENT_MAX_BYTES, DEFAULT_AGENT_ATTACHMENT_MIME_ALLOWLIST, decodeAgentAttachmentText } from "@mono-agent/contracts";
import type { ConversationHarnessOptions } from "./contracts.js";
import { fileIdentity, removeOwnedDirectory } from "./file-authority.js";

export type StreamSource = ReturnType<NonNullable<ConversationHarnessOptions["streamedAttachmentsForRequest"]>>;
const MAX_BYTES = 200 * 1024 * 1024;

/** A private per-attempt directory, published only once all descriptors and
 * the sender have confirmed the complete bundle. Never grant a directory. */
export async function materializeStreams(root: string, source: NonNullable<StreamSource>, abort: AbortSignal) {
  const id = randomUUID();
  const partial = join(root, `.partial-upload-${id}`);
  const final = join(root, `upload-${id}`);
  const signal = AbortSignal.any([abort, AbortSignal.timeout(120_000)]);
  signal.throwIfAborted();
  await mkdir(partial, { mode: 0o700 });
  const directory = await lstat(partial);
  let published = false;
  try {
    if (!directory.isDirectory()) throw new Error("Invalid attachment directory.");
    const files = [];
    let total = 0;
    for await (const { name, mimeType, sizeBytes, bytes } of source(signal)) {
      signal.throwIfAborted();
      if (files.length >= 10 || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || (total += sizeBytes) > MAX_BYTES
        || !name || name.length > 510 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\]/u.test(name)
        || (mimeType !== "application/octet-stream" && !DEFAULT_AGENT_ATTACHMENT_MIME_ALLOWLIST.includes(mimeType))) throw new Error("Invalid upload metadata.");
      const safe = name.replace(/[^\p{L}\p{N}._-]/gu, "_").replace(/^\.+/u, "") || "attachment";
      const chars = Array.from(safe);
      // Preserve the suffix and leave room for the index even on filesystems
      // with a 255-byte component limit.
      while (Buffer.byteLength(chars.join("")) > 220) chars.splice(Math.floor(chars.length / 2), 1);
      const filename = `${files.length}-${chars.join("")}`;
      const handle = await open(join(partial, filename), "wx", 0o600);
      try {
        const prefix = mimeType.startsWith("text/") && sizeBytes <= DEFAULT_AGENT_ATTACHMENT_MAX_BYTES
          ? Buffer.alloc(Math.min(sizeBytes, 32_004)) : undefined;
        let written = 0;
        for await (const chunk of bytes) {
          signal.throwIfAborted();
          if (written + chunk.length > sizeBytes) throw new Error("Excess upload data.");
          if (prefix && written < prefix.length) prefix.set(chunk.subarray(0, prefix.length - written), written);
          await handle.writeFile(chunk, { signal });
          written += chunk.length;
        }
        await handle.sync();
        const info = await handle.stat();
        if (written !== sizeBytes || !info.isFile() || info.nlink !== 1 || info.size !== sizeBytes) throw new Error("Incomplete upload.");
        const path = join(final, filename);
        const text = prefix && decodeAgentAttachmentText(mimeType, prefix);
        files.push({ identity: { path, ...fileIdentity(info) }, attachment: {
          kind: "document" as const, name, mimeType, sizeBytes, ...(text === undefined ? {} : { text }),
        } });
      } finally { await handle.close(); }
    }
    if (!files.length) throw new Error("Empty upload.");
    signal.throwIfAborted();
    await rename(partial, final);
    published = true;
    const saved = await lstat(final);
    if (!saved.isDirectory() || saved.dev !== directory.dev || saved.ino !== directory.ino) throw new Error("Attachment directory changed.");
    for (const { identity, attachment } of files) {
      const info = await lstat(identity.path);
      if (!info.isFile() || info.nlink !== 1 || info.size !== attachment.sizeBytes || info.dev !== identity.dev || info.ino !== identity.ino) {
        throw new Error("Attachment changed during publication.");
      }
    }
    signal.throwIfAborted();
    return files;
  } catch (error) {
    await removeOwnedDirectory(published ? final : partial, directory);
    throw error;
  }
}

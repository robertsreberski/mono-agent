import { DARWIN_O_NOFOLLOW_ANY, isSensitivePublicationComponent, wellFormed } from "./protected-publication-path.js";
import { DEFAULT_REPLY_FILE_STORAGE_MAX_BYTES } from "@mono-agent/config";
import { createHash, randomUUID } from "node:crypto";
import {
  close as closeFd,
  constants,
  fstat,
  openSync,
  read as readFd,
  type Dirent,
  type Stats,
} from "node:fs";
import {
  lstat,
  open as openFile,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

import {
  CodedError,
  DEFAULT_AGENT_ATTACHMENT_MAX_BYTES,
  type AgentReplyArtifactOpenRequest,
  type ChannelLogger,
  type AgentReplyArtifactStream,
  type AgentReplyAttachmentPart,
  type ReplyReference,
  type ReplyReferenceFailureCode,
  type AgentResponder,
} from "@mono-agent/contracts";
import type { ConversationHarnessRequest, SkillIndexSummary } from "@mono-agent/conversation";
import {
  inlineReplyMode, inlineReplyPrompt, localReplyImages, rewriteInlineReply,
  type InlineReply, type PublishedImage,
} from "./inline-reply.js";
import type { RuntimeOptionsExtension } from "../composition/runtime-option-extensions.js";
import { agentArtifactDerivedRoots } from "./agent-artifact-paths.js";
import { embedLocalFiles } from "./embed-local-files.js";
import {
  createReplyPartBudget,
  mergeReplyParts,
  type ReplyPartBudget,
} from "../delivery/reply-part-budget.js";

const ARTIFACT_ID = /^[0-9a-f]{8}-[0-9a-f-]{27,35}$/u;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u;
const MAX_DISPLAY_NAME_BYTES = 240;
const MAX_MANIFEST_BYTES = 16 * 1024;
const DEFAULT_RETENTION_DAYS = 30;
const READ_CHUNK_BYTES = 64 * 1024;
const STAGING_NAMESPACE = ".staging";
const DEFAULT_STAGING_GRACE_MS = 10 * 60 * 1000;
const REPLY_ARTIFACT_STORAGE_NAMESPACES = ["reply-files", "mcp-apps"] as const;
const BIDI_CONTROL = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

interface PublishInput {
  readonly path: string;
  readonly name?: string;
  readonly mediaType?: string;
}

interface ReplyArtifactManifest {
  readonly schema: 1;
  readonly id: string;
  readonly runId: string;
  readonly conversationId: string;
  readonly deliveryConversationId?: string;
  readonly name: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly integrityId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

interface ReplyArtifactServiceOptions {
  readonly channelId?: string | undefined;
  readonly inline?: boolean;
  readonly artifactDir: string;
  readonly workspace: string;
  /** Resolved state, memory, credential, config, and other private roots. */
  readonly privateRoots?: readonly string[];
  readonly retentionDays?: number;
  readonly maxFileBytes?: number;
  readonly now?: () => Date;
  /** Shared with other reply-part producers in the app composition root. */
  readonly replyPartBudget?: ReplyPartBudget;
  /** Shared aggregate durable-storage admission across rich-part producers. */
  readonly storageBudget?: ReplyArtifactStorageBudget;
  /** @internal deterministic cleanup/concurrency test seam. */
  readonly stagingGraceMs?: number;
  /** @internal runs after canonicalization and before the source fd is opened. */
  readonly beforeSourceOpen?: () => void | Promise<void>;
  /** @internal runs after all staged files are durable and before directory rename. */
  readonly beforePublicationCommit?: () => void | Promise<void>;
  /** Receives unexpected (non-policy) publication failures. */
  readonly logger?: ChannelLogger;
}

export interface ReplyArtifactService {
  promptForRequest(request: ConversationHarnessRequest, onDemandSkills?: readonly SkillIndexSummary[]): string | undefined;
  readonly createExtension: RuntimeOptionsExtension;
  wrapResponder(responder: AgentResponder): AgentResponder;
  open(request: AgentReplyArtifactOpenRequest): Promise<AgentReplyArtifactStream>;
  cleanupExpired(): Promise<void>;
}

type ReplyArtifactStorageNamespace = (typeof REPLY_ARTIFACT_STORAGE_NAMESPACES)[number];

export interface ReplyArtifactStorageReservation {
  release(): Promise<void>;
}

export interface ReplyArtifactStorageProtection {
  release(): Promise<void>;
}

export interface ReplyArtifactStorageBudget {
  readonly maxBytes: number | "unlimited";
  reserve(maximumBytes: number): Promise<ReplyArtifactStorageReservation | undefined>;
  protect(namespace: ReplyArtifactStorageNamespace, id: string): Promise<ReplyArtifactStorageProtection>;
  runExclusive<T>(
    operation: (isProtected: (namespace: ReplyArtifactStorageNamespace, id: string) => boolean) => Promise<T>,
  ): Promise<T>;
}

interface ReplyArtifactStorageState {
  readonly artifactDir: string;
  readonly maxBytes: number | "unlimited";
  readonly protections: Map<string, number>;
  reservedBytes: number;
  gate: Promise<void>;
}

const replyArtifactStorageStates = new Map<string, ReplyArtifactStorageState>();

/**
 * One process-wide coordinator per artifact root. Every admission re-inventories
 * both durable rich-reply namespaces, so a fresh process accounts for content
 * left by a previous one before accepting any new bytes.
 */
export function replyArtifactStorageBudgetFor(
  artifactDir: string,
  maxBytes: number | "unlimited" = DEFAULT_REPLY_FILE_STORAGE_MAX_BYTES,
): ReplyArtifactStorageBudget {
  if (maxBytes !== "unlimited" && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    throw new RangeError("reply artifact storage maxBytes must be a positive safe integer.");
  }
  const canonicalArtifactDir = resolve(artifactDir);
  const stateKey = `${canonicalArtifactDir}\0${String(maxBytes)}`;
  const state = replyArtifactStorageStates.get(stateKey) ?? {
    artifactDir: canonicalArtifactDir,
    maxBytes,
    protections: new Map<string, number>(),
    reservedBytes: 0,
    gate: Promise.resolve(),
  };
  replyArtifactStorageStates.set(stateKey, state);
  return {
    maxBytes,
    async reserve(maximumBytes) {
      if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
        throw new RangeError("reply artifact storage reservation must be a non-negative safe integer.");
      }
      return await runStorageExclusive(state, async () => {
        if (state.maxBytes !== "unlimited") {
          const storedBytes = await inventoryReplyArtifactBytes(state.artifactDir);
          if (
            maximumBytes > state.maxBytes
            || state.reservedBytes > state.maxBytes - maximumBytes
            || storedBytes > state.maxBytes - state.reservedBytes - maximumBytes
          ) return undefined;
          state.reservedBytes += maximumBytes;
        }
        let released = false;
        return {
          release: async () => {
            if (released) return;
            released = true;
            await runStorageExclusive(state, async () => {
              state.reservedBytes = Math.max(0, state.reservedBytes - maximumBytes);
            });
          },
        };
      });
    },
    async protect(namespace, id) {
      const key = storageProtectionKey(namespace, id);
      await runStorageExclusive(state, async () => {
        state.protections.set(key, (state.protections.get(key) ?? 0) + 1);
      });
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          await runStorageExclusive(state, async () => {
            const count = state.protections.get(key) ?? 0;
            if (count <= 1) state.protections.delete(key);
            else state.protections.set(key, count - 1);
          });
        },
      };
    },
    async runExclusive(operation) {
      return await runStorageExclusive(state, async () => await operation(
        (namespace, id) => state.protections.has(storageProtectionKey(namespace, id)),
      ));
    },
  };
}

export class ReplyArtifactStorageFullError extends Error {
  constructor() {
    super("The aggregate reply artifact storage ceiling was reached.");
    this.name = "ReplyArtifactStorageFullError";
  }
}

/**
 * Durable generated-file publisher. Its normal reply surface contains only
 * metadata and opaque ids; bytes stay below the private artifact root.
 */
export function createReplyArtifactService(options: ReplyArtifactServiceOptions): ReplyArtifactService {
  const artifactDir = resolve(options.artifactDir);
  const root = resolve(artifactDir, "reply-files");
  const stagingRoot = join(root, STAGING_NAMESPACE);
  const workspace = resolve(options.workspace);
  const outboundRoot = agentArtifactDerivedRoots(artifactDir).outbound;
  const privateRoots = [
    artifactDir,
    resolve(workspace, ".mono-agent"),
    ...(options.privateRoots ?? []).map((path) => resolve(path)),
  ];
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_AGENT_ATTACHMENT_MAX_BYTES;
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const stagingGraceMs = options.stagingGraceMs ?? DEFAULT_STAGING_GRACE_MS;
  const now = options.now ?? (() => new Date());
  const budget = options.replyPartBudget ?? createReplyPartBudget();
  const storage = options.storageBudget ?? replyArtifactStorageBudgetFor(artifactDir);
  const partsByRun = new Map<string, Map<string, AgentReplyAttachmentPart>>();
  const replies = new Map<string, InlineReply & {
    readonly conversationId: string;
    readonly promptedLine: string | undefined;
  }>();
  const feedback = new Map<string, string>();
  const artifactProtectionsByRun = new Map<string, Map<string, ReplyArtifactStorageProtection>>();
  const responseContext = new AsyncLocalStorage<{ readonly runIds: Set<string> }>();

  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new RangeError("reply artifact maxFileBytes must be a positive safe integer.");
  }
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    throw new RangeError("reply artifact retentionDays must be positive.");
  }
  if (!Number.isSafeInteger(stagingGraceMs) || stagingGraceMs < 1) {
    throw new RangeError("reply artifact stagingGraceMs must be a positive safe integer.");
  }

  const publishReference = async (binding: {
    readonly runId: string;
    readonly conversationId: string;
  }, input: PublishInput): Promise<AgentReplyAttachmentPart | ReplyReferenceFailureCode> => {
    let claimedIdentity: string | undefined;
    try {
      const runRoot = runOutboundRoot(outboundRoot, binding.runId);
      async function openSource(inputPath: string, rejectSymlinks = false) {
        let path = inputPath;
        const openPath = () => openAuthorizedSource(
          path, workspace, runRoot, privateRoots, options.beforeSourceOpen, rejectSymlinks,
        );
        // A literal percent is valid in a filename. Only retry a missing source,
        // and authorize the decoded path from scratch before copying any bytes.
        const source = await openPath().catch((error: unknown) => {
          if (!path.includes("%") || !isMissingSource(error)) throw error;
          try { path = decodeURIComponent(path); } catch { throw error; }
          return openPath();
        });
        return { source, path };
      }
      const { source, path } = await openSource(input.path);
      try {
        const sourceStat = await source.stat();
        if (!sourceStat.isFile()) throw new CodedError("artifact_publish_failed", "Only regular files can be published.");
        const mediaType = normalizeMediaType(input.mediaType, path);
        const htmlBytes = mediaType === "text/html" ? await embedLocalFiles({
          path: resolve(workspace, path), mediaType, ...await readSourceBytes(source, sourceStat, maxFileBytes),
        }, async (absolutePath) => {
          try {
            const dependency = await openSource(absolutePath, true);
            try {
              return {
                path: dependency.path,
                mediaType: normalizeMediaType(undefined, dependency.path),
                ...await readSourceBytes(dependency.source, await dependency.source.stat(), maxFileBytes),
              };
            } finally {
              await dependency.source.close();
            }
          } catch (error) {
            if (error instanceof CodedError && error.code === "artifact_too_large") throw error;
            // An unavailable dependency leaves its original reference intact.
            return undefined;
          }
        }, maxFileBytes) : undefined;
        const sizeBytes = htmlBytes?.byteLength ?? sourceStat.size;
        if (sizeBytes > maxFileBytes) {
          throw new CodedError("artifact_too_large", `Generated files may not exceed ${maxFileBytes} bytes.`);
        }
        const storageReservation = await storage.reserve(sizeBytes + MAX_MANIFEST_BYTES);
        if (storageReservation === undefined) throw new ReplyArtifactStorageFullError();
        const id = randomUUID();
        const directory = join(root, id);
        const stagingDirectory = join(stagingRoot, id);
        const contentPath = join(stagingDirectory, "content");
        const storageProtection = await storage.protect("reply-files", id);
        let published = false;
        try {
          await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
          await mkdir(stagingDirectory, { recursive: false, mode: 0o700 });
          const target = await openFile(contentPath, "wx", 0o600);
          const hash = createHash("sha256");
          let copied = 0;
          try {
            if (htmlBytes !== undefined) {
              await target.writeFile(htmlBytes);
              hash.update(htmlBytes);
              copied = htmlBytes.byteLength;
            } else {
              const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxFileBytes));
              for (;;) {
                const { bytesRead } = await source.read(buffer, 0, buffer.byteLength, copied);
                if (bytesRead === 0) break;
                copied += bytesRead;
                if (copied > maxFileBytes) {
                  throw new CodedError("artifact_too_large", `Generated files may not exceed ${maxFileBytes} bytes.`);
                }
                const chunk = buffer.subarray(0, bytesRead);
                hash.update(chunk);
                await target.write(chunk);
              }
            }
            await target.sync();
          } finally {
            await target.close();
          }
          if (htmlBytes === undefined) await verifySourceSnapshot(source, sourceStat, copied);
          const createdAt = now();
          const manifest: ReplyArtifactManifest = {
            schema: 1,
            id,
            runId: binding.runId,
            conversationId: binding.conversationId,
            name: sanitizeDisplayName(input.name ?? basename(path), id),
            mediaType,
            sizeBytes: copied,
            integrityId: `sha256:${hash.digest("hex")}`,
            createdAt: createdAt.toISOString(),
            expiresAt: new Date(createdAt.getTime() + retentionDays * 86_400_000).toISOString(),
          };
          const manifestJson = serializeBoundedJsonLine(manifest, MAX_MANIFEST_BYTES);
          await writeFile(join(stagingDirectory, "metadata.json"), manifestJson, {
            encoding: "utf8",
            mode: 0o600,
            flag: "wx",
          });
          await options.beforePublicationCommit?.();
          const identity = `attachment:${manifest.integrityId}`;
          const part = attachmentPart(manifest, id);
          const claim = budget.claim(binding.runId, identity);
          if (claim === "limit") return "limit";
          if (claim === "duplicate") return partsByRun.get(binding.runId)?.get(identity) ?? "failed";
          claimedIdentity = identity;
          await rename(stagingDirectory, directory);
          const parts = partsByRun.get(binding.runId) ?? new Map<string, AgentReplyAttachmentPart>();
          parts.set(identity, part);
          partsByRun.set(binding.runId, parts);
          const protections = artifactProtectionsByRun.get(binding.runId)
            ?? new Map<string, ReplyArtifactStorageProtection>();
          protections.set(id, storageProtection);
          artifactProtectionsByRun.set(binding.runId, protections);
          published = true;
          return part;
        } finally {
          if (!published) await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
          if (!published) await storageProtection.release();
          await storageReservation.release();
        }
      } finally {
        await source.close();
      }
    } catch (error) {
      if (claimedIdentity !== undefined) {
        partsByRun.get(binding.runId)?.delete(claimedIdentity);
        budget.unclaim(binding.runId, claimedIdentity);
      }
      if (!isExpectedPublishFailure(error)) {
        options.logger?.warn?.("Reply artifact publication failed unexpectedly.", {
          runId: binding.runId,
          error: errorMessage(error),
          errorCode: errnoCode(error),
        });
      }
      if (error instanceof ReplyArtifactStorageFullError) return "limit";
      if (error instanceof CodedError && error.code === "artifact_too_large") return "too_large";
      if (error instanceof CodedError && error.code === "artifact_private") return "private";
      if (isMissingSource(error)) return "not_found";
      return "failed";
    }
  };

  const createExtension: RuntimeOptionsExtension = async ({ request, runId }) => {
    const mode = inlineReplyMode(options, request);
    if (mode === "off") return {};
    const owner = responseContext.getStore();
    owner?.runIds.add(runId);
    await cleanupExpired().catch(() => undefined);
    const conversationId = request.conversationId;
    let promptedLine: string | undefined;
    return {
      decorateUserMessage(message) {
        promptedLine = feedback.get(conversationId);
        return promptedLine === undefined ? message : `${message}\n\nHost note: ${promptedLine}`;
      },
      async onReply(text) {
        const images = localReplyImages(text);
        if (!images.length && promptedLine === undefined) return;
        const references: PublishedImage[] = [];
        const byPath = new Map<string, ReplyReference>();
        for (const image of images) {
          let result = byPath.get(image.path);
          if (result === undefined) {
            const published = await publishReference({ runId, conversationId }, { path: image.path });
            result = typeof published === "string" ? { kind: "failure", code: published } : { kind: "part", partId: published.id };
            byPath.set(image.path, result);
          }
          references.push({ ...image, result });
        }
        replies.set(runId, { conversationId, mode, text, references, promptedLine });
      },
      settleCleanup: async () => {
        if (owner === undefined) await discardRun(runId);
      },
    };
  };

  async function open(request: AgentReplyArtifactOpenRequest): Promise<AgentReplyArtifactStream> {
    const protection = await storage.protect("reply-files", request.reference.id);
    try {
      const manifest = await readManifest(root, request.reference.id);
      if (
        request.conversationId !== manifest.conversationId
        && request.conversationId !== manifest.deliveryConversationId
      ) {
        throw new CodedError("artifact_forbidden", "The artifact does not belong to this conversation.");
      }
      if (Date.parse(manifest.expiresAt) <= now().getTime()) {
        throw new CodedError("artifact_expired", "The generated file has expired.");
      }
      if (request.expectedIntegrityId !== undefined && request.expectedIntegrityId !== manifest.integrityId) {
        throw new CodedError("artifact_integrity_failed", "The message integrity id does not match the artifact.");
      }
      const contentPath = join(root, manifest.id, "content");
      const handle = await openFile(contentPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const fileStat = await handle.stat();
        if (!fileStat.isFile() || fileStat.size !== manifest.sizeBytes || fileStat.size > maxFileBytes) {
          throw new CodedError("artifact_integrity_failed", "The generated file size no longer matches its manifest.");
        }
        const actualIntegrity = await hashHandle(handle, fileStat.size);
        if (actualIntegrity !== manifest.integrityId) {
          throw new CodedError("artifact_integrity_failed", "The generated file failed its integrity check.");
        }
        const attachment = attachmentPart(manifest, manifest.id);
        return {
          attachment,
          body: streamHandle(handle, fileStat.size, async () => await protection.release()),
        };
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
    } catch (error) {
      await protection.release();
      throw error;
    }
  }

  async function cleanupExpired(): Promise<void> {
    await storage.runExclusive(async (isProtected) => {
      let entries: string[];
      try {
        entries = await readdir(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const cutoff = now().getTime();
      await Promise.all(entries.filter((entry) => ARTIFACT_ID.test(entry)).map(async (entry) => {
        if (isProtected("reply-files", entry)) return;
        try {
          const manifest = await readManifest(root, entry);
          if (Date.parse(manifest.expiresAt) <= cutoff) {
            await rm(join(root, entry), { recursive: true, force: true });
          }
        } catch {
          // Partial/corrupt publications are never served. Remove only directories
          // whose names were minted by this service.
          await rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined);
        }
      }));
      await cleanupStaging(
        stagingRoot,
        cutoff - stagingGraceMs,
        (id) => isProtected("reply-files", id),
      );
    });
  }

  function wrapResponder(responder: AgentResponder): AgentResponder {
    return {
      ...responder,
      ...(responder.forkContext === undefined ? {} : { forkContext: responder.forkContext.bind(responder) }),
      ...(responder.importContext === undefined
        ? {}
        : { importContext: responder.importContext.bind(responder) }),
      async respond(request, stream) {
        const context = { runIds: new Set<string>() };
        let retainedRunId: string | undefined;
        try {
          const response = await responseContext.run(
            context,
            async () => await responder.respond(request, stream),
          );
          const runId = typeof response.metadata?.runId === "string" ? response.metadata.runId : undefined;
          if (runId === undefined || !context.runIds.has(runId)) return response;
          const reply = replies.get(runId);
          if (reply === undefined) return response;
          // Prompt construction can be retried, and a turn can still be cancelled
          // after onReply. Consume the note only when the responder returns an answer.
          if (reply.promptedLine !== undefined && feedback.get(reply.conversationId) === reply.promptedLine) {
            feedback.delete(reply.conversationId);
          }
          if (!reply.references.length) return response;
          const published = [...(partsByRun.get(runId)?.values() ?? [])];
          const finalized = await finalizeDeliveryParts(request.conversationId, published);
          const result = rewriteInlineReply(reply, response.text, new Set(finalized.map((part) => part.id)));
          if (!result.matched) {
            options.logger?.warn?.("Could not locate the authored reply; leaving files below the answer.", { runId });
          }
          if (result.failures.length) {
            feedback.set(reply.conversationId, `Couldn't attach in your previous reply: ${result.failures.join("; ")}.`);
          }
          await retainRun(runId);
          retainedRunId = runId;
          return { ...response,
            ...(result.text === undefined ? {} : { text: result.text }),
            ...(finalized.length ? { parts: mergeReplyParts(response.parts, finalized) } : {}),
            ...(finalized.length && response.metadata?.turnDisposition === "silent"
              ? { metadata: { ...response.metadata, turnDisposition: "visible" } } : {}) };
        } finally {
          await Promise.all([...context.runIds]
            .filter((runId) => runId !== retainedRunId)
            .map(async (runId) => await discardRun(runId)));
        }
      },
      openReplyArtifact: open,
    };
  }

  async function retainRun(runId: string): Promise<void> {
    const protections = [...(artifactProtectionsByRun.get(runId)?.values() ?? [])];
    partsByRun.delete(runId);
    replies.delete(runId);
    artifactProtectionsByRun.delete(runId);
    budget.release(runId);
    await Promise.all(protections.map(async (protection) => await protection.release()));
  }

  async function discardRun(runId: string): Promise<void> {
    const ids = [...(artifactProtectionsByRun.get(runId)?.keys() ?? [])];
    await retainRun(runId);
    await Promise.all(ids.map(async (id) => {
      await rm(join(root, id), { recursive: true, force: true }).catch(() => undefined);
    }));
  }

  async function finalizeDeliveryParts(
    conversationId: string,
    parts: readonly AgentReplyAttachmentPart[],
  ): Promise<AgentReplyAttachmentPart[]> {
    const finalized: AgentReplyAttachmentPart[] = [];
    for (const part of parts) {
      // Publication keeps its storage protection until retainRun. A failed
      // binding is reported at every occurrence, never as a trailing part.
      try {
        await bindDeliveryConversation(root, part, conversationId, storage);
        finalized.push(part);
      } catch {
        await rm(join(root, part.reference.id), { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return finalized;
  }

  return {
    createExtension, wrapResponder, open, cleanupExpired,
    promptForRequest: (request, onDemandSkills) => inlineReplyPrompt(
      inlineReplyMode(options, request), workspace,
      onDemandSkills?.some(({ name }) => name === "mono-agent-visuals") ?? false,
    ),
  };
}

async function openAuthorizedSource(
  pathInput: string,
  workspace: string,
  currentRunOutboundRoot: string | undefined,
  privateRoots: readonly string[],
  beforeOpen?: () => void | Promise<void>,
  rejectSymlinks = false,
): Promise<AuthorizedSource> {
  if (pathInput.includes("\0")) throw new CodedError("artifact_publish_failed", "Invalid generated file path.");
  const candidate = resolve(isAbsolute(pathInput) ? pathInput : join(workspace, pathInput));
  const outboundCandidate = currentRunOutboundRoot !== undefined
    && isPathInside(currentRunOutboundRoot, candidate);
  const authorizationRoot = outboundCandidate ? currentRunOutboundRoot : workspace;
  if (!isPathInside(authorizationRoot, candidate)) {
    throw new CodedError("artifact_private", "Generated file path is outside the authorized roots.");
  }
  assertSafePublicationComponents(authorizationRoot, candidate);
  if (isBlockedByPrivateRoot(candidate, privateRoots, outboundCandidate ? authorizationRoot : undefined)) {
    throw new CodedError("artifact_private", "Generated file path is private.");
  }
  const canonical = await realpath(candidate);
  const canonicalAuthorizationRoot = await realpath(authorizationRoot).catch(() => authorizationRoot);
  const canonicalPrivateRoots = await Promise.all(
    privateRoots.map(async (root) => await realpath(root).catch(() => root)),
  );
  if (!isPathInside(canonicalAuthorizationRoot, canonical)) {
    throw new CodedError("artifact_private", "Generated file path resolves outside the authorized roots.");
  }
  // Check authored components, not spelling differences between realpath and
  // the input on case-insensitive filesystems. Direct replies keep their policy.
  if (rejectSymlinks) {
    let component = authorizationRoot;
    for (const name of relative(authorizationRoot, candidate).split(sep)) {
      component = join(component, name);
      if ((await lstat(component)).isSymbolicLink()) {
        throw new CodedError("artifact_private", "HTML dependencies cannot be symlinks.");
      }
    }
  }
  assertSafePublicationComponents(canonicalAuthorizationRoot, canonical);
  if (isBlockedByPrivateRoot(
    canonical,
    canonicalPrivateRoots,
    outboundCandidate ? canonicalAuthorizationRoot : undefined,
  )) {
    throw new CodedError("artifact_private", "Generated file path resolves into private state.");
  }
  await beforeOpen?.();
  // Darwin rejects combining O_NOFOLLOW and O_NOFOLLOW_ANY; the latter is the
  // stronger flag because it covers the final component as well as parents.
  const flags = constants.O_RDONLY | (process.platform === "darwin"
    ? DARWIN_O_NOFOLLOW_ANY
    : (constants.O_NOFOLLOW ?? 0));
  // Node's promise-based fs.open currently rejects Darwin's O_NOFOLLOW_ANY
  // even though the kernel accepts it. Use the raw numeric flag through the
  // synchronous open syscall (the only synchronous operation is opening one
  // already-resolved path), then keep all copying on the owned descriptor.
  const handle: Omit<AuthorizedSource, "verify"> = process.platform === "darwin"
    ? sourceFromFd(openSync(canonical, flags))
    : await openFile(canonical, flags);
  const verify = async (): Promise<Stats> => {
    const [opened, currentPath, currentCanonical] = await Promise.all([
      handle.stat(),
      lstat(canonical),
      realpath(candidate),
    ]);
    if (!opened.isFile() || !currentPath.isFile()) {
      throw new CodedError("artifact_publish_failed", "Only regular files can be published.");
    }
    if (
      opened.nlink !== 1
      || currentPath.isSymbolicLink()
      || currentPath.nlink !== 1
      || currentCanonical !== canonical
      || opened.dev !== currentPath.dev
      || opened.ino !== currentPath.ino
    ) {
      throw new CodedError("artifact_publish_failed", "The generated file path changed during authorization.");
    }
    return opened;
  };
  try {
    await verify();
    return {
      stat: async () => await handle.stat(),
      read: async (buffer, offset, length, position) => await handle.read(buffer, offset, length, position),
      verify,
      close: async () => await handle.close(),
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

interface AuthorizedSource {
  stat(): Promise<Stats>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesRead: number }>;
  verify(): Promise<Stats>;
  close(): Promise<void>;
}

async function readSourceBytes(source: AuthorizedSource, snapshot: Stats, maxFileBytes: number) {
  if (snapshot.size > maxFileBytes) {
    throw new CodedError("artifact_too_large", `Generated files may not exceed ${maxFileBytes} bytes.`);
  }
  const bytes = Buffer.allocUnsafe(snapshot.size);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesRead } = await source.read(bytes, offset, Math.min(READ_CHUNK_BYTES, bytes.byteLength - offset), offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  await verifySourceSnapshot(source, snapshot, offset);
  return { bytes, identity: `${snapshot.dev}:${snapshot.ino}` };
}

async function verifySourceSnapshot(source: AuthorizedSource, snapshot: Stats, copied: number): Promise<void> {
  if (copied !== snapshot.size || !sameSourceSnapshot(snapshot, await source.verify())) {
    throw new CodedError("artifact_publish_failed", "The generated file changed while it was being published.");
  }
}

function sourceFromFd(fd: number): Omit<AuthorizedSource, "verify"> {
  let closed = false;
  return {
    stat: async () => await new Promise<Stats>((resolveStat, reject) => {
      fstat(fd, (error, value) => error === null ? resolveStat(value) : reject(error));
    }),
    read: async (buffer, offset, length, position) => await new Promise((resolveRead, reject) => {
      readFd(fd, buffer, offset, length, position, (error, bytesRead) => {
        if (error !== null) reject(error);
        else resolveRead({ bytesRead });
      });
    }),
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolveClose, reject) => {
        closeFd(fd, (error) => error === null ? resolveClose() : reject(error));
      });
    },
  };
}

function isPathInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function runOutboundRoot(outboundRoot: string, runId: string): string | undefined {
  if (
    runId.length === 0
    || runId.includes("\0")
    || runId.includes("/")
    || runId.includes("\\")
    || runId === "."
    || runId === ".."
  ) return undefined;
  const candidate = resolve(outboundRoot, runId);
  return isPathInside(outboundRoot, candidate) && candidate !== outboundRoot ? candidate : undefined;
}

function isBlockedByPrivateRoot(
  candidate: string,
  privateRoots: readonly string[],
  outboundExceptionRoot: string | undefined,
): boolean {
  return privateRoots.some((privateRoot) => {
    if (!isPathInside(privateRoot, candidate)) return false;
    return outboundExceptionRoot === undefined || !isPathInside(privateRoot, outboundExceptionRoot);
  });
}

function assertSafePublicationComponents(root: string, candidate: string): void {
  const path = relative(root, candidate);
  for (const component of path.split(/[\\/]/u).filter((value) => value.length > 0)) {
    if (isSensitivePublicationComponent(component)) {
      throw new CodedError("artifact_private", "Generated file path contains a private component.");
    }
  }
}

function sanitizeDisplayName(input: string, fallbackId: string): string {
  let name = wellFormed(basename(input)).normalize("NFC")
    .replace(BIDI_CONTROL, "")
    .replace(/[\u0000-\u001f\u007f]/gu, "_")
    .replace(/[\\/:]/gu, "_")
    .trim()
    .replace(/^\.+$/u, "");
  if (name.length === 0) name = `attachment-${fallbackId.slice(0, 8)}`;
  return truncateUtf8ByCodePoint(name, MAX_DISPLAY_NAME_BYTES);
}

function truncateUtf8ByCodePoint(input: string, maxBytes: number): string {
  let output = "";
  let bytes = 0;
  for (const codePoint of input) {
    const codePointBytes = Buffer.byteLength(codePoint, "utf8");
    if (bytes + codePointBytes > maxBytes) break;
    output += codePoint;
    bytes += codePointBytes;
  }
  return output;
}

function sameSourceSnapshot(before: Stats, after: Stats): boolean {
  return before.dev === after.dev
    && before.ino === after.ino
    && before.nlink === 1
    && after.nlink === 1
    && before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs;
}

function normalizeMediaType(input: string | undefined, path: string): string {
  const normalized = input?.trim().toLowerCase();
  if (normalized !== undefined && MEDIA_TYPE.test(normalized)) return normalized;
  return ({
    ".csv": "text/csv",
    ".json": "application/json",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".html": "text/html",
    ".htm": "text/html",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".txt": "text/plain",
    ".zip": "application/zip",
    // Audio says what it is, so a console can play it where it stands.
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
  } as Record<string, string>)[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function attachmentPart(manifest: ReplyArtifactManifest, partId: string): AgentReplyAttachmentPart {
  return {
    type: "attachment",
    id: partId,
    reference: { scheme: "mono-agent-artifact", id: manifest.id },
    name: manifest.name,
    mediaType: manifest.mediaType,
    sizeBytes: manifest.sizeBytes,
    integrityId: manifest.integrityId,
    expiresAt: manifest.expiresAt,
  };
}

async function cleanupStaging(
  stagingRoot: string,
  staleBeforeMs: number,
  isProtected: (id: string) => boolean,
): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(stagingRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await Promise.all(entries.filter((entry) => ARTIFACT_ID.test(entry) && !isProtected(entry)).map(async (entry) => {
    const path = join(stagingRoot, entry);
    try {
      const entryStat = await lstat(path);
      if (entryStat.mtimeMs > staleBeforeMs) return;
      await rm(path, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }));
}

async function bindDeliveryConversation(
  root: string,
  part: AgentReplyAttachmentPart,
  conversationId: string,
  storage: ReplyArtifactStorageBudget,
): Promise<void> {
  const manifest = await readManifest(root, part.reference.id);
  if (manifest.deliveryConversationId === conversationId) return;
  const directory = join(root, manifest.id);
  const temp = join(directory, `metadata.${randomUUID()}.partial`);
  const manifestJson = serializeBoundedJsonLine(
    { ...manifest, deliveryConversationId: conversationId },
    MAX_MANIFEST_BYTES,
  );
  const reservation = await storage.reserve(Buffer.byteLength(manifestJson, "utf8"));
  if (reservation === undefined) throw new ReplyArtifactStorageFullError();
  let committed = false;
  try {
    await writeFile(temp, manifestJson, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    await rename(temp, join(directory, "metadata.json"));
    committed = true;
  } finally {
    if (!committed) await rm(temp, { force: true }).catch(() => undefined);
    await reservation.release();
  }
}

async function readManifest(root: string, id: string): Promise<ReplyArtifactManifest> {
  if (!ARTIFACT_ID.test(id)) throw new CodedError("artifact_missing", "The generated file reference is invalid.");
  const path = join(root, id, "metadata.json");
  let data: Buffer;
  try {
    const fileStat = await stat(path);
    if (!fileStat.isFile() || fileStat.size > MAX_MANIFEST_BYTES) throw new Error("invalid manifest");
    data = await readFile(path);
  } catch {
    throw new CodedError("artifact_missing", "The generated file is missing.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString("utf8"));
  } catch {
    throw new CodedError("artifact_missing", "The generated file metadata is unavailable.");
  }
  if (!isManifest(raw) || raw.id !== id) {
    throw new CodedError("artifact_missing", "The generated file metadata is invalid.");
  }
  return raw;
}

function isManifest(value: unknown): value is ReplyArtifactManifest {
  if (!isRecord(value)) return false;
  return value.schema === 1
    && typeof value.id === "string"
    && typeof value.runId === "string"
    && typeof value.conversationId === "string"
    && (value.deliveryConversationId === undefined || typeof value.deliveryConversationId === "string")
    && typeof value.name === "string"
    && typeof value.mediaType === "string"
    && typeof value.sizeBytes === "number"
    && Number.isSafeInteger(value.sizeBytes)
    && value.sizeBytes >= 0
    && typeof value.integrityId === "string"
    && /^sha256:[0-9a-f]{64}$/u.test(value.integrityId)
    && typeof value.createdAt === "string"
    && Number.isFinite(Date.parse(value.createdAt))
    && typeof value.expiresAt === "string"
    && Number.isFinite(Date.parse(value.expiresAt));
}

function serializeBoundedJsonLine(value: unknown, maxBytes: number): string {
  const serialized = `${JSON.stringify(value) ?? "null"}\n`;
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new RangeError("Reply artifact metadata exceeded its byte limit.");
  }
  return serialized;
}

async function hashHandle(handle: Awaited<ReturnType<typeof openFile>>, size: number): Promise<string> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.byteLength, size - offset), offset);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (offset !== size) throw new CodedError("artifact_integrity_failed", "The generated file could not be read completely.");
  return `sha256:${hash.digest("hex")}`;
}

async function* streamHandle(
  handle: Awaited<ReturnType<typeof openFile>>,
  size: number,
  releaseProtection: () => Promise<void>,
): AsyncGenerator<Uint8Array> {
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let offset = 0;
  try {
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.byteLength, size - offset), offset);
      if (bytesRead === 0) throw new CodedError("artifact_interrupted", "The generated file stream ended early.");
      offset += bytesRead;
      yield Uint8Array.from(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close().catch(() => undefined);
    await releaseProtection().catch(() => undefined);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

function isMissingSource(error: unknown): boolean {
  const code = errnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

const CALLER_ERRNO_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

/** Policy rejections and caller path mistakes are answered, not logged as host faults. */
function isExpectedPublishFailure(error: unknown): boolean {
  if (error instanceof CodedError || error instanceof ReplyArtifactStorageFullError) return true;
  const code = errnoCode(error);
  return code !== undefined && CALLER_ERRNO_CODES.has(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function storageProtectionKey(namespace: ReplyArtifactStorageNamespace, id: string): string {
  return `${namespace}:${id}`;
}

async function runStorageExclusive<T>(
  state: ReplyArtifactStorageState,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = state.gate;
  let release!: () => void;
  state.gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function inventoryReplyArtifactBytes(artifactDir: string): Promise<number> {
  let total = 0;
  for (const namespace of REPLY_ARTIFACT_STORAGE_NAMESPACES) {
    total = addStorageBytes(total, await inventoryTreeBytes(join(artifactDir, namespace)));
  }
  return total;
}

async function inventoryTreeBytes(root: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let total = 0;
  for (const entry of entries) {
    const path = join(root, entry.name);
    let entryStat: Stats;
    try {
      entryStat = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    total = entryStat.isDirectory() && !entryStat.isSymbolicLink()
      ? addStorageBytes(total, await inventoryTreeBytes(path))
      : addStorageBytes(total, entryStat.size);
  }
  return total;
}

function addStorageBytes(left: number, right: number): number {
  return left > Number.MAX_SAFE_INTEGER - right ? Number.MAX_SAFE_INTEGER : left + right;
}

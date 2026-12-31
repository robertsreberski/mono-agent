import { verifyBrowserJson } from "./browser-admission.js";
import { type ProcessJobWakeRecovery, validProcessJobWakeRecovery } from "./process-job-wake-recovery.js";
import {
  CONSOLE_TOOL_NAMES,
  type ConsoleToolName,
  type ConsoleToolScope,
  type ExternalConsoleToolScope,
  type WebConsoleToolScope,
} from "./console-tools.js";
import {
  parseExternalChannel,
  parseExternalKey,
  parseExternalObservation,
  parseExternalObservations,
} from "./external-conversations.js";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { createServer } from "node:http";

import {
  bearerTokensEqual,
  close,
  listen,
  MAX_AGENT_REPLY_PARTS,
  parseProcessJobProjection,
  readAuthorizationBearer,
  type AgentReplyPart,
  type ProcessJobProjection,
} from "@mono-agent/contracts";
import express, { type NextFunction, type Request, type Response } from "express";

import { WEB_MAX_TURN_TEXT_CHARACTERS, type WebThreadNotificationTriggerKind } from "./contracts.js";
import { readAgentLogoBody } from "./agent-logo.js";
import { resolveWebErrorResponse, WebConsoleError } from "./errors.js";
import { collectKnownWebSecrets, createSecretSafeWebLogger, redactWebErrorMessage } from "./log-redaction.js";
import type { WebService, WebServiceLogger } from "./service.js";
import type { BrowserRelay } from "./browser-relay/relay.js";
import { createAgentUpgradeHandler } from "./browser-relay/upgrade.js";

const INGRESS_SCHEMA = 1;
const INGRESS_HOST = "127.0.0.1";
const INGRESS_PATH = "/internal/v1/notifications";
const MAX_INGRESS_BODY_BYTES = 8 * 1024 * 1024;
const MAX_INGRESS_RECORD_BYTES = 64 * 1024;
/** Upper bound on one channel turn's capability, independent of its revocation at settlement. */
const EXTERNAL_CAPABILITY_TTL_MS = 6 * 60 * 60 * 1_000;

export interface WebNotificationIngressRecord {
  readonly schema: typeof INGRESS_SCHEMA;
  readonly pid: number;
  readonly instanceId: string;
  readonly url: string;
  readonly token: string;
  readonly updatedAt: string;
}

export interface WebNotificationIngressHandle {
  readonly url: string;
  stop(): Promise<void>;
}

export async function startWebNotificationIngress(
  service: WebService,
  logger?: WebServiceLogger,
  env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>,
  options: { readonly browserRelay?: BrowserRelay } = {},
): Promise<WebNotificationIngressHandle> {
  const knownSecrets = collectKnownWebSecrets(env ?? process.env);
  const safeLogger = createSecretSafeWebLogger(logger, knownSecrets);
  const token = randomBytes(32).toString("base64url");
  const instanceId = randomUUID();
  const app = express();
  const server = createServer(app);
  const active = new Set<Promise<unknown>>();
  let stopPromise: Promise<void> | undefined;

  server.headersTimeout = 10_000;
  // A process-job wake may run a genuine provider turn. Keep the
  // owner-authenticated ingress bounded, but do not cut it off at the ordinary
  // five-second lifecycle-update deadline.
  server.requestTimeout = 10 * 60 * 1_000;
  server.keepAliveTimeout = 1_000;
  app.disable("x-powered-by");

  app.post(INGRESS_PATH, (req, res, next) => {
    const presented = readAuthorizationBearer(req.header("authorization"));
    if (presented === undefined || !bearerTokensEqual(presented, token)) {
      res.status(401).json({ error: { code: "unauthorized", message: "Unauthorized." } });
      return;
    }
    next();
  }, express.json({ limit: MAX_INGRESS_BODY_BYTES, strict: true }), (req, res, next) => {
    let input: ReturnType<typeof parseNotificationRequest>;
    try {
      input = parseNotificationRequest(req.body);
    } catch (error) {
      next(error);
      return;
    }
    const delivery = service.deliverNotification(input);
    active.add(delivery);
    void delivery.finally(() => active.delete(delivery)).catch(() => undefined);
    void delivery.then((result) => {
      res.status(result.duplicate ? 200 : 201).json({
        threadId: result.thread?.id ?? null,
        duplicate: result.duplicate,
        ...(result.tombstoned === true ? { tombstoned: true } : {}),
        ...(result.delivery === undefined ? {} : { delivery: result.delivery }),
      });
    }).catch(next);
  });

  // Owner discovery authorizes issuance; subsequent calls use only a turn-bound capability.
  const capabilities = new Map<string, { readonly scope: ConsoleToolScope; readonly expiresAt?: number }>();
  /** Loopback-only, same-host, no browser origin: shared by every internal callback below. */
  const localOnly = (req: Request, res: Response): boolean => {
    const bound = server.address();
    if (stopPromise !== undefined || req.header("origin") !== undefined
      || req.socket.remoteAddress !== "127.0.0.1" || bound === null || typeof bound === "string"
      || req.header("host") !== `127.0.0.1:${bound.port}`) {
      res.status(403).json({ error: { code: "forbidden", message: "Forbidden." } });
      return false;
    }
    return true;
  };
  const ownerOnly = (req: Request, res: Response, next: NextFunction): void => {
    if (!localOnly(req, res)) return;
    const presented = readAuthorizationBearer(req.header("authorization"));
    if (presented === undefined || !bearerTokensEqual(presented, token)) {
      res.status(401).json({ error: { code: "unauthorized", message: "Unauthorized." } }); return;
    }
    next();
  };
  const pruneCapabilities = (): void => {
    const now = Date.now();
    for (const [key, entry] of capabilities) {
      try {
        if (entry.expiresAt !== undefined && entry.expiresAt <= now) throw new Error("expired");
        service.assertConsoleToolTurn(entry.scope);
      } catch { capabilities.delete(key); }
    }
  };
  const mint = (scope: ConsoleToolScope, expiresAt?: number): string => {
    if (capabilities.size >= 256) throw new WebConsoleError("console_tool_busy", "Too many active console capabilities.", 409);
    const capability = randomBytes(32).toString("base64url");
    capabilities.set(capability, { scope, ...(expiresAt === undefined ? {} : { expiresAt }) });
    return capability;
  };
  app.post("/internal/v1/console-tools", (req, res, next) => {
    if (!localOnly(req, res)) return;
    const presented = readAuthorizationBearer(req.header("authorization"));
    const capability = presented === undefined ? undefined : capabilities.get(presented);
    if (presented === undefined || (!bearerTokensEqual(presented, token) && capability === undefined)) {
      res.status(401).json({ error: { code: "unauthorized", message: "Unauthorized." } }); return;
    }
    if (capability?.scope.kind !== "external" && capability?.scope.agentLogo === true) {
      res.status(403).json({ error: { code: "console_tool_forbidden", message: "This capability only sets an agent logo." } }); return;
    }
    res.locals.consoleScope = capability?.scope;
    next();
  // Allow the branch brief (up to 4 KiB, before JSON escaping) alongside
  // 4,000 three-byte task characters. Individual tool limits still apply.
  }, express.json({ limit: 24 * 1024, strict: true }), (req, res, next) => {
    try {
      const body = asRecord(req.body);
      if (body === undefined) throw new WebConsoleError("invalid_console_tool", "Invalid request.", 400);
      pruneCapabilities();
      if (res.locals.consoleScope === undefined) {
        if (Object.keys(body).some((key) => !["sourceId", "threadId", "turnId", "datedSnippets", "readConversation", "agentLogo"].includes(key))
          || (body.agentLogo !== undefined && (body.agentLogo !== true || body.datedSnippets !== undefined || body.readConversation !== undefined))
          || (body.datedSnippets !== undefined && body.datedSnippets !== true)
          || (body.readConversation !== undefined && body.readConversation !== true)
          || [body.sourceId, body.threadId, body.turnId].some((item) => typeof item !== "string" || item.length === 0 || item.length > 128)) {
          throw new WebConsoleError("invalid_console_tool", "Invalid turn scope.", 400);
        }
        const scope = body as unknown as WebConsoleToolScope;
        service.assertConsoleToolTurn(scope);
        const existing = [...capabilities].find(([, { scope: item }]) => item.kind !== "external"
          && item.sourceId === scope.sourceId && item.threadId === scope.threadId && item.turnId === scope.turnId
          && item.datedSnippets === scope.datedSnippets && item.readConversation === scope.readConversation
          && item.agentLogo === scope.agentLogo);
        if (existing !== undefined) { res.json({ capability: existing[0] }); return; }
        res.json({ capability: mint(scope) }); return;
      }
      // A capability revoked or expired by the prune above no longer authorizes.
      const presented = readAuthorizationBearer(req.header("authorization"));
      if (presented === undefined || !capabilities.has(presented)) {
        throw new WebConsoleError("console_tool_revoked", "The originating turn is no longer writable.", 403);
      }
      if (Object.keys(body).some((key) => !["operationId", "tool", "args"].includes(key))
        || typeof body.operationId !== "string" || typeof body.tool !== "string"
        || !CONSOLE_TOOL_NAMES.includes(body.tool as ConsoleToolName) || asRecord(body.args) === undefined) {
        throw new WebConsoleError("invalid_console_tool", "Invalid operation.", 400);
      }
      const result = service.consoleToolOperation(res.locals.consoleScope as ConsoleToolScope, {
        operationId: body.operationId, tool: body.tool as ConsoleToolName, args: body.args as Record<string, unknown>,
      });
      res.json({ result });
    } catch (error) { next(error); }
  });

  function requireLogoGrant(req: Request): WebConsoleToolScope {
    const presented = readAuthorizationBearer(req.header("authorization"));
    const scope = presented === undefined ? undefined : capabilities.get(presented)?.scope;
    if (stopPromise !== undefined || scope === undefined || scope.kind === "external" || scope.agentLogo !== true) {
      throw new WebConsoleError("console_tool_revoked", "A current agent logo grant is required.", 403);
    }
    service.assertConsoleToolTurn(scope);
    return scope;
  }
  app.put("/internal/v1/console-tools/agent-logo", (req, res, next) => {
    if (!localOnly(req, res)) return;
    requireLogoGrant(req);
    next();
  }, readAgentLogoBody(true), (req, res) => {
    const scope = requireLogoGrant(req);
    // No target, path or MIME hint comes from the caller. Recheck after the
    // asynchronous upload and again after validation, immediately before commit.
    const agent = service.putAgentLogo(scope.sourceId, req.body, undefined, () => { requireLogoGrant(req); });
    res.json({ logoUrl: agent.logoUrl });
  });

  // The capability itself authorizes its own revocation; revoking twice is a no-op.
  app.post("/internal/v1/console-tools/revoke", (req, res) => {
    if (!localOnly(req, res)) return;
    const presented = readAuthorizationBearer(req.header("authorization"));
    if (presented !== undefined && !bearerTokensEqual(presented, token)) capabilities.delete(presented);
    res.json({ revoked: true });
  });

  // Shared Chrome: owner discovery mints a capability for one live web turn;
  // the agent's CDP client then connects to its own WebSocket path below.
  const browserRelay = options.browserRelay;
  // Legacy minting is retired, even when the caller holds the owner bearer.
  app.post("/internal/v1/browser/turns", ownerOnly, (_req, res) => {
    res.status(403).json({ error: { code: "console_tool_revoked", message: "Browser dispatch required." } });
  });
  const browserBody = express.json({ limit: 16 * 1024, strict: true, inflate: false, verify: verifyBrowserJson });
  app.post("/internal/v1/uploads", ownerOnly, browserBody, (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "no-store, no-transform");
    const body = asRecord(req.body);
    if (!body || req.originalUrl !== "/internal/v1/uploads") { res.status(400).end(); return; }
    const transfer = service.serveUploads(body, res);
    active.add(transfer);
    void transfer.finally(() => active.delete(transfer)).catch(next);
  }, (_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) res.destroy(); else res.status(403).end();
  });
  const browserRequest = (operation: "admission" | "turns" | "entry/grant") => (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const body = asRecord(req.body);
    if (!body || req.originalUrl !== `/internal/v2/browser/${operation}`) {
      res.status(400).json({ error: { code: "invalid_browser_request", message: "Invalid browser request." } }); return;
    }
    if (operation === "admission") {
      res.json(service.browserDispatch(body).confirm(body)); return;
    }
    const bound = server.address();
    if (bound === null || typeof bound === "string") throw new WebConsoleError("shared_browser_unavailable", "The ingress has no address.", 503);
    const result = operation === "entry/grant" ? service.mintAgentEntry(body) : service.browserDispatch(body).mint(body);
    res.json({ ...result, endpoint: `ws://${INGRESS_HOST}:${bound.port}/internal/v1/browser/${result.capability}/cdp` });
  };
  const browserError = (_error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(403).json({ error: { code: "browser_turn_refused", message: "Browser dispatch unavailable." } });
  };
  app.post("/internal/v2/browser/admission", ownerOnly, browserBody, browserRequest("admission"), browserError);
  app.post("/internal/v2/browser/entry/grant", ownerOnly, browserBody, browserRequest("entry/grant"), browserError);
  // Agent-started access (browser, desktop): owner-authenticated
  // steps against the live turn. Issues no grant, endpoint or tab.
  app.post("/internal/v2/browser/entry", ownerOnly, browserBody, (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const body = asRecord(req.body);
    if (!body || req.originalUrl !== "/internal/v2/browser/entry") {
      res.status(400).json({ error: { code: "invalid_browser_request", message: "Invalid browser request." } }); return;
    }
    res.json(service.agentEntryRequest(body));
  }, browserError);
  app.post("/internal/v2/browser/turns", ownerOnly, browserBody, browserRequest("turns"), browserError);
  app.post("/internal/v1/browser/revoke", (req, res) => {
    if (!localOnly(req, res)) return;
    const presented = readAuthorizationBearer(req.header("authorization"));
    if (presented !== undefined && !bearerTokensEqual(presented, token)) browserRelay?.revoke(presented);
    res.json({ revoked: true });
  });

  // The agent's BrowserStatus and BrowserHandoff tools, authorized by the
  // turn's capability alone (never the owner token).
  const browserCapability = (req: Request): string => {
    if (browserRelay === undefined) throw new WebConsoleError("shared_browser_unavailable", "Shared Chrome is not available in this console.", 404);
    const presented = readAuthorizationBearer(req.header("authorization"));
    if (presented === undefined || bearerTokensEqual(presented, token)) {
      throw new WebConsoleError("shared_browser_revoked", "The turn that opened shared Chrome has ended.", 403);
    }
    return presented;
  };
  app.post("/internal/v1/browser/status", (req, res, next) => {
    if (!localOnly(req, res)) return;
    try {
      void browserRelay!.describe(browserCapability(req)).then((description) => res.json(description), next);
    } catch (error) { next(error); }
  });
  // Blocks until the user answers, the request times out, or its turn ends; a
  // caller that goes away (its tool call was cancelled) ends it.
  app.post("/internal/v1/browser/handoff", (req, res, next) => {
    if (!localOnly(req, res)) return;
    next();
  }, express.json({ limit: 16 * 1024, strict: true }), (req, res, next) => {
    try {
      const capability = browserCapability(req);
      const body = asRecord(req.body);
      if (body === undefined || Object.keys(body).some((key) => !["reason", "targetId"].includes(key))
        || typeof body.reason !== "string" || (body.targetId !== undefined && (typeof body.targetId !== "string" || body.targetId.length === 0 || body.targetId.length > 128))) {
        throw new WebConsoleError("invalid_browser_handoff", "Invalid handoff request.", 400);
      }
      const caller = new AbortController();
      res.once("close", () => { if (!res.writableFinished) caller.abort(); });
      void browserRelay!.handoff(capability, {
        reason: body.reason, ...(typeof body.targetId === "string" ? { targetId: body.targetId } : {}),
      }, { signal: caller.signal }).then((outcome) => {
        if (!res.writableEnded) res.json({ outcome });
      }, next);
    } catch (error) { next(error); }
  });

  const agentUpgrade = browserRelay === undefined ? undefined : createAgentUpgradeHandler(browserRelay, () => {
    const bound = server.address();
    return stopPromise !== undefined || bound === null || typeof bound === "string" ? undefined : bound.port;
  });
  if (agentUpgrade !== undefined) {
    server.on("upgrade", (req, socket, head) => {
      if (!agentUpgrade.handle(req, socket, head as Buffer)) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        socket.destroy();
      }
    });
  }

  // A single owner read, never a turn capability (including existing web or channel grants).
  app.post("/internal/v1/harness-conversations", ownerOnly, express.json({ limit: 24 * 1024, strict: true, inflate: false }), (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const body = requireFields(req.body, ["sourceId", "pid", "tool", "args"]);
    const args = asRecord(body.args);
    if (typeof body.pid !== "number" || !Number.isSafeInteger(body.pid) || body.pid <= 0
      || typeof body.tool !== "string" || args === undefined) {
      throw new WebConsoleError("invalid_console_tool", "Invalid conversation request.", 400);
    }
    res.json({ result: service.harnessConversations(sourceField(body.sourceId), body.pid, body.tool, args) });
  });

  // One-way mirror of what an owning agent process observed on a channel.
  app.post("/internal/v1/external-conversations", ownerOnly, express.json({ limit: 256 * 1024, strict: true }), (req, res, next) => {
    try {
      const body = requireFields(req.body, ["sourceId", "channel", "observations"]);
      const result = service.observeExternalConversations(sourceField(body.sourceId), parseExternalChannel(body.channel), parseExternalObservations(body.observations));
      res.json({ truncated: result.truncated });
    } catch (error) { next(error); }
  });

  // A send proved a channel conversation gone.
  app.post("/internal/v1/external-conversations/gone", ownerOnly, express.json({ limit: 16 * 1024, strict: true }), (req, res, next) => {
    try {
      const body = requireFields(req.body, ["sourceId", "channel", "key"]);
      service.markExternalConversationGone(sourceField(body.sourceId), parseExternalChannel(body.channel), parseExternalKey(body.key));
      res.json({ recorded: true });
    } catch (error) { next(error); }
  });

  // Resolve a project to its bound channel conversation for a send by the owning process.
  app.post("/internal/v1/external-destinations", ownerOnly, express.json({ limit: 16 * 1024, strict: true }), (req, res, next) => {
    try {
      const body = requireFields(req.body, ["sourceId", "channel", "projectId"]);
      if (typeof body.projectId !== "string" || body.projectId.length === 0 || body.projectId.length > 128) {
        throw new WebConsoleError("invalid_external_conversation", "Invalid projectId.", 400);
      }
      res.json(service.resolveExternalProjectDestination(sourceField(body.sourceId), parseExternalChannel(body.channel), body.projectId));
    } catch (error) { next(error); }
  });

  // Begin one channel turn: its project context, and optionally a capability
  // bound to the discovered process generation and revoked at settlement.
  app.post("/internal/v1/external-turns", ownerOnly, express.json({ limit: 16 * 1024, strict: true }), (req, res, next) => {
    try {
      const body = requireFields(req.body, ["sourceId", "channel", "pid", "turnKey", "key", "observation", "tools"]);
      const sourceId = sourceField(body.sourceId);
      const channel = parseExternalChannel(body.channel);
      const key = body.key === undefined ? undefined : parseExternalKey(body.key);
      if (!Number.isSafeInteger(body.pid) || (body.pid as number) <= 0 || typeof body.tools !== "boolean"
        || typeof body.turnKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/u.test(body.turnKey)) {
        throw new WebConsoleError("invalid_external_conversation", "Invalid channel turn.", 400);
      }
      if (body.observation !== undefined) {
        const observation = parseExternalObservation(body.observation);
        if (observation.key !== key) throw new WebConsoleError("invalid_external_conversation", "Observation key mismatch.", 400);
        service.observeExternalConversations(sourceId, channel, [observation]);
      }
      const context = key === undefined ? {} : service.externalTurnContext(sourceId, channel, key);
      // Context never depends on tool admission: a refused capability still
      // returns the project context, with the refusal code alone.
      let capability: string | undefined, capabilityError: string | undefined;
      if (body.tools === true) {
        const scope: ExternalConsoleToolScope = { kind: "external", sourceId, channel, ...(key === undefined ? {} : { key }), turnKey: body.turnKey, pid: body.pid as number };
        try {
          service.assertExternalToolScope(scope);
          pruneCapabilities();
          capability = mint(scope, Date.now() + EXTERNAL_CAPABILITY_TTL_MS);
        } catch (error) {
          capabilityError = error instanceof WebConsoleError ? error.code : "console_tool_unavailable";
        }
      }
      res.json({
        conversation: context.conversation === undefined ? null
          : { id: context.conversation.id, label: context.conversation.label, state: context.conversation.state },
        project: context.project ?? null,
        ...(capability === undefined ? {} : { capability }),
        ...(capabilityError === undefined ? {} : { capabilityError }),
      });
    } catch (error) { next(error); }
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // Never fall through to Express's default raw-error logging.
      }
      return;
    }
    const resolved = resolveWebErrorResponse(error);
    if (resolved.status === 429 && resolved.retryAfterSeconds !== undefined) {
      res.setHeader("Retry-After", String(resolved.retryAfterSeconds));
    }
    if (resolved.status >= 500) {
      safeLogger?.error?.("Web notification ingress failed.", {
        error: redactWebErrorMessage(error, knownSecrets),
        errorCode: resolved.code,
        status: resolved.status,
      });
    }
    res.status(resolved.status).json({
      error: {
        code: resolved.code,
        message: resolved.message,
        ...(resolved.details === undefined ? {} : { details: resolved.details }),
      },
    });
  });

  const address = await listen(server, 0, INGRESS_HOST, {
    listenFailed: (reason) => new WebConsoleError(
      "notification_ingress_start_failed",
      `Web notification ingress failed to listen: ${reason}`,
      500,
    ),
    noAddress: () => new WebConsoleError(
      "notification_ingress_start_failed",
      "Web notification ingress did not receive a TCP address.",
      500,
    ),
  });
  const url = `http://${INGRESS_HOST}:${address.port}${INGRESS_PATH}`;
  const record: WebNotificationIngressRecord = {
    schema: INGRESS_SCHEMA,
    pid: process.pid,
    instanceId,
    url,
    token,
    updatedAt: new Date().toISOString(),
  };
  try {
    await publishIngressRecord(service.store.paths.notificationIngress, record);
  } catch (error) {
    await close(server);
    throw error;
  }

  return {
    url,
    stop() {
      stopPromise ??= (async () => {
        try {
          capabilities.clear();
          service.stopUploadDispatch();
          // Upgraded sockets keep the server open; agents reconnect elsewhere or fail explicitly.
          browserRelay?.closeAgents();
          agentUpgrade?.close();
          await close(server);
          await Promise.allSettled([...active]);
        } finally {
          await removeOwnIngressRecord(service.store.paths.notificationIngress, instanceId);
        }
      })();
      return stopPromise;
    },
  };
}

type ParsedNotificationRequest = {
  readonly sourceId: string;
  readonly triggerKind: WebThreadNotificationTriggerKind;
  readonly deliveryKey: string;
  readonly text: string;
  readonly jobId?: string;
  readonly runId?: string;
} | {
  readonly sourceId: string;
  readonly triggerKind: "job";
  readonly deliveryKey: string;
  readonly threadId: string;
  readonly processJob: ProcessJobProjection;
  readonly wakePrompt?: string;
  readonly wakeRecovery?: ProcessJobWakeRecovery;
  readonly text?: string;
  readonly parts?: readonly AgentReplyPart[];

};

export function parseNotificationRequest(body: unknown): ParsedNotificationRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new WebConsoleError("invalid_notification", "Notification body must be a JSON object.", 400);
  }
  const record = body as Record<string, unknown>;
  const allowed = record.triggerKind === "job"
    ? new Set(["sourceId", "triggerKind", "deliveryKey", "threadId", "processJob", "wakePrompt", "wakeRecovery", "text", "parts"])
    : new Set(["sourceId", "triggerKind", "deliveryKey", "text", "jobId", "runId"]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    throw new WebConsoleError("invalid_notification", "Notification body contains unsupported fields.", 400);
  }
  const sourceId = normalizedField(record.sourceId, "sourceId", 512);
  const deliveryKey = normalizedField(record.deliveryKey, "deliveryKey", 1_024);
  if (record.triggerKind === "job") {
    const threadId = normalizedField(record.threadId, "threadId", 512);
    let processJob: ProcessJobProjection;
    try {
      processJob = parseProcessJobProjection(record.processJob);
    } catch {
      throw new WebConsoleError("invalid_notification", "processJob must be a strict process-job projection.", 400);
    }
    if (record.text !== undefined && (typeof record.text !== "string" || record.text.trim().length === 0)) {
      throw new WebConsoleError("invalid_notification", "text must be a non-empty string when provided.", 400);
    }
    if (typeof record.text === "string" && record.text.length > 8_000) {
      throw new WebConsoleError("invalid_notification", "Process-job response text exceeds its limit.", 413);
    }
    if (record.wakeRecovery !== undefined && (!validProcessJobWakeRecovery(record.wakeRecovery) || record.wakePrompt === undefined)) {
      throw new WebConsoleError("invalid_notification", "Invalid process-job wake recovery proof.", 400);
    }
    if (record.wakePrompt !== undefined
      && (typeof record.wakePrompt !== "string"
        || record.wakePrompt.trim().length === 0
        || record.wakePrompt.length > WEB_MAX_TURN_TEXT_CHARACTERS)) {
      throw new WebConsoleError("invalid_notification", "wakePrompt must contain a bounded process-job wake prompt.", 413);
    }
    const parts = parseReplyParts(record.parts);
    return {
      sourceId,
      triggerKind: "job",
      deliveryKey,
      threadId,
      processJob,
      ...(typeof record.wakePrompt === "string" ? { wakePrompt: record.wakePrompt } : {}),
      ...(record.wakeRecovery === undefined ? {} : { wakeRecovery: record.wakeRecovery as ProcessJobWakeRecovery }),
      ...(typeof record.text === "string" ? { text: record.text } : {}),
      ...(parts === undefined ? {} : { parts }),
    };
  }
  if (record.triggerKind !== "cron" && record.triggerKind !== "webhook") {
    throw new WebConsoleError("invalid_notification", "triggerKind must be 'cron', 'webhook', or 'job'.", 400);
  }
  const jobId = record.jobId === undefined ? undefined : normalizedField(record.jobId, "jobId", 512);
  const runId = record.runId === undefined ? undefined : normalizedField(record.runId, "runId", 1_024);
  if ((jobId === undefined) !== (runId === undefined) || (jobId !== undefined && record.triggerKind !== "cron")) {
    throw new WebConsoleError(
      "invalid_notification",
      "jobId and runId must be supplied together for cron notifications only.",
      400,
    );
  }
  if (typeof record.text !== "string" || record.text.trim().length === 0) {
    throw new WebConsoleError("invalid_notification", "text is required.", 400);
  }
  if (record.text.length > WEB_MAX_TURN_TEXT_CHARACTERS) {
    throw new WebConsoleError("invalid_notification", "Notification text exceeds the web text limit.", 413);
  }
  return {
    sourceId,
    triggerKind: record.triggerKind,
    deliveryKey,
    text: record.text,
    ...(jobId === undefined ? {} : { jobId, runId: runId! }),
  };
}

function parseReplyParts(value: unknown): readonly AgentReplyPart[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new WebConsoleError("invalid_notification", "parts must be an array when provided.", 400);
  }
  if (value.length > MAX_AGENT_REPLY_PARTS) {
    throw new WebConsoleError("invalid_notification", "Process-job reply parts exceed their limit.", 413);
  }
  if (!value.every((part) => {
    if (typeof part !== "object" || part === null || Array.isArray(part)) return false;
    const record = part as Record<string, unknown>;
    return typeof record.type === "string"
      && record.type.length > 0
      && typeof record.id === "string"
      && record.id.length > 0;
  })) {
    throw new WebConsoleError("invalid_notification", "parts must contain reply-part records.", 400);
  }
  return value as readonly AgentReplyPart[];
}

function normalizedField(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new WebConsoleError("invalid_notification", `${name} is required.`, 400);
  }
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maxLength) {
    throw new WebConsoleError(
      "invalid_notification",
      `${name} must contain 1 to ${String(maxLength)} characters.`,
      400,
    );
  }
  return normalized;
}

async function publishIngressRecord(path: string, record: WebNotificationIngressRecord): Promise<void> {
  const temporary = `${path}.${record.instanceId}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
    await chmod(path, 0o600);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function removeOwnIngressRecord(path: string, instanceId: string): Promise<void> {
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || !info.isFile() || info.isSymbolicLink() || info.size > MAX_INGRESS_RECORD_BYTES) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return;
  }
  const record = typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : undefined;
  if (record?.instanceId === instanceId) await unlink(path).catch(() => undefined);
}

/** A JSON object whose keys are all allowed; optional fields may be absent. */
function requireFields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  const record = asRecord(value);
  if (record === undefined || Object.keys(record).some((key) => !allowed.includes(key))) {
    throw new WebConsoleError("invalid_external_conversation", "Invalid request.", 400);
  }
  return record;
}

function sourceField(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    throw new WebConsoleError("invalid_external_conversation", "Invalid sourceId.", 400);
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

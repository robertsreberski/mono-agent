import { verifyBrowserJson } from "./browser-admission.js";
import { registerAgentSettingsRoutes } from "./agent-settings-routes.js";
import { parseConsoleTimeActivity, parseConsoleTimeDeviceRequest } from "./console-time.js";
import { isVisualMediaType, isWholeDocument, replyVisualHeaders, replyVisualPreamble, VISUAL_SNIFF_BYTES } from "./reply-visual-kit.js";
import { applyConsoleAppearancePatch, parseConsoleAppearance, resolveWebConsoleName, resolveWebMonogram, resolveWebTheme, selectStartupAppearance, type WebConsoleStartupMode } from "./console-appearance.js";
import { consoleIconVersion, createConsoleIcons, ICON_TYPES, type ConsoleIcon } from "./console-icons.js";
import { registerCredentialRoutes } from "./credential-routes.js";
import { registerCapabilityActionRoutes } from "./capability-action-routes.js";
import { voiceFormat, WEB_VOICE_LIMITS } from "./transcription.js";
import { readVoiceUpload } from "./voice-upload.js";
import { browserCostWire } from "./cost-wire.js";
import { type BuildIdentity, parseBuildIdentity, isProviderUsageId, parseProviderUsageHistoryQuery, parseUsageHistoryRange } from "@mono-agent/contracts";
import { isHostUpdateApplyRequest } from "./host-update-request.js";
import type {
  CreateWebTagInput, PatchWebTagInput, WebBrowserExtensionPackage, WebHostUpdateAdapter, WebHostUpdateCheckResult, WebHostUpdateOperationView, WebHostUpdateView,
} from "./contracts.js";
import { parseTagColor, parseTagName } from "./tag-color.js";
import { parseProjectColor } from "./project-color.js";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, open, readFile, rename, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { hostname as systemHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants } from "node:zlib";

import {
  AGENT_LIVE_INPUT_MAX_CHARACTERS,
  closeServerBounded,
  hostForUrl,
  listen,
  MAX_PROVIDER_AUTH_BODY_BYTES,
  normalizeHostForBind,
  parseProviderAuthSessionInput,
  parseProviderAuthSessionStartInput,
  parseProviderAuthCheckStartInput,
  type ChannelAskAnswer,
} from "@mono-agent/contracts";
import compression from "compression";
import express, { type NextFunction, type Request, type Response } from "express";

import { readAgentLogoBody } from "./agent-logo.js";
import {
  WEB_API_VERSION,
  WEB_INBOX_INDEX_MAX_PAGE_LIMIT,
  WEB_INBOX_INDEX_PAGE_LIMIT,
  WEB_INBOX_MAX_PAGE_LIMIT,
  WEB_INBOX_PAGE_LIMIT,
  WEB_MAX_PROJECT_CONTEXT_CHARACTERS,
  WEB_MAX_PROJECT_NAME_CHARACTERS,
  WEB_MAX_TURN_TEXT_CHARACTERS,
  type CreateWebProjectInput,
  type CreateWebThreadInput,
  type CreateWebUploadInput,
  type PatchWebAgentInput,
  type PatchWebProjectInput,
  type PatchWebThreadInput,
  type PutWebAgentRunSettingsInput,
  type PatchWebAgentRunPresetsInput,
  type StartWebLiveInputInput,
  type StartWebTurnInput,
  type StartWebSubmissionInput,
  type WebAgentEntryRequest,
  type WebEvent,
  type WebConsoleAppearance,
  type WebConsoleTimeAction,
  type WebConsoleIdentity,
  type WebMessageChangedPayload,
  type WebMessageDelta,
  type WebMessagePart,
  type WebTheme,
  type WebThreadListScope,
  type WebRunPreset,
} from "./contracts.js";
import { runPresetProblem } from "./run-presets.js";
import { errorCode, resolveWebErrorResponse, WebConsoleError } from "./errors.js";
import {
  collectKnownWebSecrets,
  createSecretSafeWebLogger,
  redactWebErrorMessage,
} from "./log-redaction.js";
import { branchBody, branchMode, parseCreateBranch } from "./branches.js";
import { parseWakeDefinition } from "./wake-schedule.js";
import {
  WEB_MESSAGE_PAGE_DEFAULT,
  WEB_MESSAGE_PAGE_MAX,
  WEB_THREAD_PAGE_DEFAULT,
  WEB_THREAD_PAGE_MAX,
  WEB_THREAD_SEARCH_MAX,
} from "./store.js";
import {
  MCP_APP_PROXY_DOCUMENT,
  MCP_APP_PROXY_PATH,
  mcpAppProxyContentSecurityPolicy,
} from "./mcp-app-proxy.js";
import { browserExtensionOrigins, resolveBrowserExtensionIds } from "./browser-extension.js";
import { defaultExtensionDir, describeExtensionPackage, extensionPackageForViewer, extensionPackageZip } from "./browser-extension-package.js";
import { createStableFolderPublication, type WebStableExtensionHost } from "./browser-extension-stable-folder.js";
import { BrowserRelay } from "./browser-relay/relay.js";
import { createExtensionUpgradeHandler, isLoopbackRequest } from "./browser-relay/upgrade.js";
import {
  startWebNotificationIngress,
  type WebNotificationIngressHandle,
} from "./notification-ingress.js";
import { REPLY_AUDIO_MEDIA_TYPES, WebService, type CreateWebServiceOptions, type WebServiceLogger, type WebTranscriptShape } from "./service.js";

export const DEFAULT_WEB_HOST = "0.0.0.0";
export const DEFAULT_WEB_PORT = 5050;
const HEARTBEAT_INTERVAL_MS = 15_000;
const BROWSER_RELAY_SWEEP_MS = 2_000;
const MAX_SSE_CLIENTS = 64;
const MAX_SSE_QUEUED_FRAMES = 256;
const MAX_SSE_QUEUED_BYTES = 1024 * 1024;
const SSE_DRAIN_TIMEOUT_MS = 30_000;
/**
 * How often one connection may be told that one conversation's message moved,
 * when it is not subscribed to that conversation's content.
 *
 * A hint costs its reader a re-read, and a streaming turn produces one write
 * every 50 ms. A console that is not looking at the conversation has no reason
 * to follow it at that rate -- it needs the sidebar row to be right, which the
 * conversation events already carry.
 */
const DELTA_HINT_INTERVAL_MS = 1_000;
/** Bound on `?thread=`, matching the other bounded query strings. */
const MAX_SUBSCRIPTION_LENGTH = 512;
/**
 * How many conversations one connection remembers having hinted about.
 *
 * A hard bound, evicting the least recently hinted: a burst wider than this
 * inside one second would otherwise grow the map faster than the window can
 * retire it. Evicting an entry that is still inside its window costs one extra
 * hint for that conversation; an unbounded map on a server that runs for weeks
 * costs the server.
 */
const MAX_THROTTLED_CONVERSATIONS = 256;
const MAX_MCP_APP_BRIDGE_REQUEST_BYTES = 64 * 1024;
/**
 * How long stopping waits for a running stable-folder publication to end
 * before releasing the lease. It cannot pass another authority answer once
 * stopping begins, so only an answer already in flight is waited for.
 */
const STABLE_FOLDER_DRAIN_MS = 15_000;
/**
 * Content-addressed build output and write-once upload bytes never change under
 * their URL, so the browser may hold them for a year and skip the request.
 */
const IMMUTABLE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const WEB_THEME_MANIFEST_COLORS: Readonly<
  Record<WebTheme, { readonly themeColor: string; readonly backgroundColor: string }>
> = {
  evergreen: { themeColor: "#141715", backgroundColor: "#0f1110" },
  ocean: { themeColor: "#13191e", backgroundColor: "#0d1115" },
  plum: { themeColor: "#18141a", backgroundColor: "#120f14" },
  terracotta: { themeColor: "#191411", backgroundColor: "#130f0d" },
};

export interface StartWebServerOptions extends CreateWebServiceOptions {
  readonly build?: BuildIdentity;
  /** Host update view, injected by the managed console host. Absent: `unsupported`. */
  readonly hostUpdate?: WebHostUpdateAdapter;
  readonly host?: string;
  readonly port?: number;
  readonly theme?: WebTheme;
  /** Operator-chosen console label for the PWA manifest, tab title, and rail brand. Defaults to the machine hostname. */
  readonly name?: string | null;
  /** Managed launch definitions seed legacy values; a request can override once. */
  readonly appearanceStartupMode?: WebConsoleStartupMode;
  readonly appearanceSeed?: Pick<WebConsoleAppearance, "theme" | "name">;
  readonly staticDir?: string;
  /** The unpacked "mono-agent for Chrome" build to offer; defaults to this package's `extension/dist`. */
  readonly extensionDir?: string;
  /**
   * The stable Chrome extension folder's host adapter, supplied only by the
   * managed macOS console host. The console asks it once, after it listens
   * and its ingress is up, outside any request; absent, Settings shows the
   * folder as `unsupported` and offers the build as before.
   */
  readonly stableExtension?: WebStableExtensionHost;
  /** Exact additional DNS hostnames accepted at the browser boundary (for example this node's Tailscale DNSName). */
  readonly allowedHosts?: readonly string[];
  /**
   * Additional Chrome extension ids (development builds) whose side panel may
   * frame the console, beside the pinned "mono-agent for Chrome" id. Merged
   * with `MONO_AGENT_WEB_EXTENSION_IDS`.
   */
  readonly extensionIds?: readonly string[];
}

export interface WebServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly boundAddress: string;
  readonly stateDir: string;
  stop(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Log an SSE failure through the redacted logger. Shared by both stream
 * failure callbacks so the failure path is covered by one testable unit.
 */
export function logSseFailure(
  logger: WebServiceLogger | undefined,
  knownSecrets: readonly string[],
  error: unknown,
): void {
  logger?.error?.("Web console event stream failed.", {
    error: redactWebErrorMessage(error, knownSecrets),
    errorCode: errorCode(error) ?? "unknown",
  });
}

/**
 * Shared Express error middleware: fixed secret-free bodies, `Retry-After`
 * from sanitized details only, redacted 5xx diagnostics, and a destroyed
 * connection when headers are already sent (never Express's default
 * raw-error logging). Exported for direct headers-sent coverage.
 */
export function createWebErrorMiddleware(
  logger: WebServiceLogger | undefined,
  knownSecrets: readonly string[],
) {
  return (error: unknown, _req: Request, res: Response, _next: NextFunction): void => {
    // Headers already sent (for example an SSE stream that failed mid-write):
    // there is no JSON body left to send. Destroy the connection, matching the
    // reply-attachment route and Express's default handler, and log the
    // redacted failure for operators.
    if (res.headersSent) {
      const resolved = resolveWebErrorResponse(error);
      if (resolved.status >= 500) {
        logger?.error?.("Web console response failed after headers were sent.", {
          error: redactWebErrorMessage(error, knownSecrets),
          errorCode: resolved.code,
          status: resolved.status,
        });
      }
      try {
        res.destroy();
      } catch {
        // Logging is diagnostic and must never break teardown.
      }
      return;
    }
    const resolved = resolveWebErrorResponse(error);
    if (resolved.status === 429 && resolved.retryAfterSeconds !== undefined) {
      res.setHeader("Retry-After", String(resolved.retryAfterSeconds));
    }
    if (resolved.status >= 500) {
      logger?.error?.("Web console request failed.", {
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
  };
}

export async function startWebServer(options: StartWebServerOptions = {}): Promise<WebServerHandle> {
  const host = normalizeHostForBind(options.host ?? DEFAULT_WEB_HOST);
  const port = normalizePort(options.port ?? DEFAULT_WEB_PORT);
  const staticDir = options.staticDir ?? defaultStaticDir();
  const extensionDir = options.extensionDir ?? defaultExtensionDir();
  const theme = options.theme === undefined ? undefined : resolveWebTheme(options.theme);
  const name = options.name === null ? null : resolveWebConsoleName(options.name);
  const hostName = systemHostname().trim() || "localhost";
  const build = parseBuildIdentity(options.build);
  const webManifest = await loadWebManifest(staticDir);
  const icons = createConsoleIcons(staticDir);
  // Wrap every diagnostic sink through the redacting logger. Known environment
  // credential values are supplied where available; request, header and body
  // objects are never logged.
  const knownSecrets = collectKnownWebSecrets(options.env ?? process.env);
  const logger = createSecretSafeWebLogger(options.logger, knownSecrets);
  // Validate all synchronous startup inputs before acquiring the persistent
  // service lease so an embedding typo cannot strand SQLite ownership.
  const allowedHosts = resolveAllowedHosts(options.allowedHosts, options.env ?? process.env);
  const extensionIds = resolveBrowserExtensionIds(options.extensionIds, options.env ?? process.env);
  const extensionOrigins = browserExtensionOrigins(extensionIds);
  const mcpAppProxyPolicy = mcpAppProxyContentSecurityPolicy(extensionOrigins);
  const service = await WebService.create({ ...options, ...(options.logger === undefined ? {} : { logger }) });
  // Shared Chrome: the extension connects to this server, agents to the
  // loopback ingress with a capability bound to one live web turn.
  const browserRelay = new BrowserRelay({
    assertTurn: (scope) => service.assertSharedBrowserTurn(scope),
    assertBound: (scope) => service.assertSharedBrowserTurn(scope, true),
    onGenerationChanged: () => service.revalidateBrowserTurns(),
    assertShare: (threadId, sourceId) => service.assertSharedBrowserShare(threadId, sourceId),
    group: (threadId) => service.sharedBrowserGroup(threadId),
    onStatus: (status) => service.emitBrowserChanged(status),
  });
  service.setBrowserRelay(browserRelay);
  const unsubscribeBrowserRelay = service.subscribe((event) => {
    if (event.threadId === undefined || (event.type !== "turn.changed" && event.type !== "thread.changed")) return;
    browserRelay.revalidate(event.threadId);
    if (event.type !== "thread.changed") return;
    // D2: an archived or deleted conversation's tab group turns grey and keeps its tabs.
    const ended = sharedBrowserThreadEnd(event.payload);
    if (ended === undefined) return;
    if (ended === "live") browserRelay.threadResumed(event.threadId);
    else browserRelay.threadEnded(event.threadId, ended);
  });
  // The events above revoke promptly; the sweep catches a turn that ended without one.
  const browserRelaySweep = setInterval(() => browserRelay.revalidate(), BROWSER_RELAY_SWEEP_MS);
  browserRelaySweep.unref();
  const extensionUpgrade = createExtensionUpgradeHandler(browserRelay, extensionOrigins);
  const stopBrowserRelay = (): void => {
    clearInterval(browserRelaySweep);
    unsubscribeBrowserRelay();
    browserRelay.stop();
    extensionUpgrade.close();
  };
  let stored: ReturnType<typeof selectStartupAppearance>;
  let iconVersion: string;
  const consoleIdentity = (): WebConsoleIdentity => ({
    ...(build === undefined ? {} : { build }),
    hostName,
    displayName: stored.appearance.name ?? hostName,
    theme: stored.appearance.theme,
    appearance: stored.appearance,
    iconVersion,
  });
  const app = express();
  app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body: unknown) => json(browserCostWire(body));
    next();
  });
  const server = createServer(app);
  server.on("upgrade", (req, socket, head: Buffer) => {
    if (extensionUpgrade.handle(req, socket, head)) return;
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 5 * 60_000;
  server.keepAliveTimeout = 5_000;
  const activeStreams = new Set<() => void>();
  const activeOperations = new Set<Promise<unknown>>();
  let notificationIngress: WebNotificationIngressHandle | undefined;
  let stopPromise: Promise<void> | undefined;
  // The stable Chrome folder: published once, after listen and ingress, never on a request path.
  // The host's authority is only ever as live as this console: listening, holding its lease, not stopping.
  let consoleReady = false;
  let consoleStopping = false;
  // Aborted the moment this console starts stopping: the host ends any wait at once.
  const consoleStop = new AbortController();
  const stableFolder = createStableFolderPublication(options.stableExtension, {
    held: () => consoleReady && !consoleStopping && server.listening && service.leaseHeld(),
    signal: consoleStop.signal,
  }, logger);

  app.disable("x-powered-by");
  // Mounted first so every response body, error JSON included, is negotiated.
  // Brotli quality 4 keeps a phone-sized payload under a few milliseconds of
  // CPU; the default filter already declines anything the response marked
  // `no-transform` (SSE, attachment bytes) or that is not compressible.
  app.use(compression({
    threshold: 1024,
    level: 6,
    brotli: { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } },
  }));
  app.use(securityHeaders(extensionOrigins));
  // Before Host/Origin checks and parsing, so no update response is cached.
  app.use("/api/v1/host/update", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });
  app.use(validateLocalRequest(host, allowedHosts));
  // Console state is private to this operator but not secret from their own
  // browser: `no-cache` still forces revalidation on every read, and lets
  // Express answer an unchanged payload with a 304 instead of resending it.
  app.use("/api", (_req, res, next) => {
    if (!res.hasHeader("Cache-Control")) res.setHeader("Cache-Control", "private, no-cache");
    next();
  });
  app.use(["/api/v1/threads/:id/submissions", "/api/v1/threads/:id/composer-submissions"], (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });
  app.use("/api/v1/agents/:id/cron/jobs/:jobId/runs/:runId/reply-threads", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });
  app.use("/api/v1/agents/:id/provider-usage", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });
  app.use("/api/v1/console/time", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });
  // Raw audio admission precedes body middleware, including JSON parsing.
  app.post("/api/v1/threads/:id/transcriptions", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      if (!req.headers.origin) throw new WebConsoleError("origin_required", "Voice messages require an exact same-origin request.", 403);
      exactRequestOrigin(req);
      if (req.headers["content-encoding"] !== undefined && req.headers["content-encoding"] !== "identity") {
        throw new WebConsoleError("voice_encoding_unsupported", "Send uncompressed recording bytes.", 415);
      }
      const format = voiceFormat(req.headers["content-type"]);
      const length = Number(req.headers["content-length"] ?? 0);
      if (length > WEB_VOICE_LIMITS.maxBytes) throw new WebConsoleError("voice_too_large", "The recording exceeds 10 MiB. Record a shorter message.", 413);
      const operation = service.reserveTranscription(pathParam(req.params.id));
      const abort = (): void => operation.abort();
      req.once("aborted", abort);
      res.once("close", abort);
      void trackOperation((async () => {
        try {
          const audio = await readVoiceUpload(req, operation.signal);
          const result = await operation.transcribe(audio, format);
          if (!operation.signal.aborted && !res.destroyed) res.status(200).json(result);
        } finally {
          req.off("aborted", abort);
          res.off("close", abort);
          operation.release();
        }
      })(), activeOperations).catch(next);
    } catch (error) { next(error); }
  });

  app.put("/api/v1/agents/:id/logo", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    exactRequestOrigin(req);
    if (service.store.getAgent(req.params.id) === undefined) {
      throw new WebConsoleError("agent_not_found", "Agent not found.", 404);
    }
    next();
  }, readAgentLogoBody<{ id: string }>(), (req, res) => {
    res.json({ agent: service.putAgentLogo(req.params.id, req.body, req.header("content-type")) });
  });
  app.delete("/api/v1/agents/:id/logo", (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    exactRequestOrigin(req);
    res.json({ agent: service.clearAgentLogo(req.params.id) });
  });
  // Express also dispatches HEAD to GET. Never fall through to the SPA on a miss.
  app.get("/api/v1/agents/:id/logo/:digest", (req, res) => {
    const digest = req.params.digest;
    res.setHeader("Cache-Control", "private, no-store");
    const asset = /^[a-f0-9]{64}$/u.test(digest) ? service.store.getAgentLogo(req.params.id, digest) : undefined;
    if (asset === undefined) throw new WebConsoleError("agent_logo_not_found", "Agent logo not found.", 404);
    res.set({
      "Content-Type": asset.mime,
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, no-cache, no-transform",
      ETag: `"${asset.digest}"`,
    });
    if (req.fresh) { res.status(304).end(); return; }
    res.setHeader("Content-Length", asset.bytes.byteLength);
    res.end(req.method === "HEAD" ? undefined : asset.bytes);
  });

  // Before the general JSON parser: require an actual empty object on the
  // wire, not an empty body that body-parser has normalized to one.
  app.post("/api/v1/agents/:id/browser/check", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    exactRequestOrigin(req);
    if (!isLoopbackRequest(req)) throw new WebConsoleError("local_only", "Check from the console computer.", 403);
    next();
  }, express.raw({ type: "application/json", limit: 32, inflate: false }), (req, res, next) => {
    const instance = req.header("X-Mono-Browser-Instance");
    if (!instance || req.originalUrl.includes("?") || !Buffer.isBuffer(req.body) || !/^[ \n\t\r]*\{[ \n\t\r]*\}[ \n\t\r]*$/u.test(req.body.toString("utf8"))) {
      throw new WebConsoleError("invalid_request", "Check requires the current agent and an empty JSON object.", 400);
    }
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    void trackOperation(service.browserReadiness(pathParam(req.params.id), instance, controller.signal), activeOperations)
      .then(result => res.json(result), next);
  });

  registerCredentialRoutes(app, service, activeOperations, exactRequestOrigin);
  registerAgentSettingsRoutes(app, service, activeOperations, exactRequestOrigin);
  // The update subtree reads every body (any content type) and records the
  // decoded byte count, so strictness is decided on actual bytes, not framing.
  const hostUpdateBodyBytes = new WeakMap<Request, number>();
  app.use("/api/v1/host/update", express.json({
    limit: "8kb",
    strict: true,
    type: () => true,
    verify: (req, _res, body) => { hostUpdateBodyBytes.set(req as Request, body.length); },
  }));
  app.use(["/api/v1/threads/:id/composer-submissions", "/api/v1/threads/:id/agent-access/stop"], express.json({
    limit: "256kb", strict: true, inflate: false, verify: verifyBrowserJson,
  }));
  // Console time activity is a small bounded batch; refuse anything larger before parsing.
  app.use("/api/v1/console/time", express.json({ limit: "64kb", strict: true }));
  app.use("/api/v1", express.json({ limit: "256kb", strict: true }));

  app.get("/healthz", (_req, res) => {
    res.status(200).json({
      status: "ok",
      version: WEB_API_VERSION,
      push: service.webPushDegraded() ? "degraded" : "ok",
    });
  });

  app.get("/api/v1/browser/status", (_req, res) => {
    res.status(200).json(browserRelay.status());
  });

  // D1: the unpacked extension this console was built with, for "Load unpacked".
  app.get("/api/v1/browser/extension-package", async (req, res, next) => {
    try {
      const bound = server.address();
      const local = isLoopbackRequest(req);
      res.status(200).setHeader("Cache-Control", "no-store").json({
        ...extensionPackageForViewer(await describeExtensionPackage(extensionDir), {
          local,
          bound: bound === null || typeof bound === "string" ? undefined : { address: bound.address, port: bound.port },
          platform: process.platform,
        }),
        // Read from memory only: asking never starts, waits for or repeats a publication.
        stableFolder: stableFolder.view(local),
      } satisfies WebBrowserExtensionPackage);
    } catch (error) {
      next(error);
    }
  });
  // The user's connection test: one round trip to the extension, no tab, no debugger.
  app.post("/api/v1/browser/test", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      void browserRelay.probe().then((result) => {
        res.status(200).setHeader("Cache-Control", "no-store").json(result);
      }, next);
    } catch (error) {
      next(error);
    }
  });
  app.get("/api/v1/browser/extension-package/download", async (_req, res, next) => {
    try {
      const built = await extensionPackageZip(extensionDir);
      if (built === undefined) throw new WebConsoleError("browser_extension_unavailable", "This console has no mono-agent for Chrome build.", 404);
      res.status(200)
        .setHeader("Content-Type", "application/zip")
        .setHeader("Content-Disposition", `attachment; filename="mono-agent-for-chrome-${built.version.replace(/[^0-9A-Za-z.-]/gu, "")}.zip"`)
        .setHeader("Cache-Control", "no-store")
        .send(built.zip);
    } catch (error) {
      next(error);
    }
  });

  // The user answers an agent's BrowserHandoff from the console instead of the page banner.
  app.post("/api/v1/browser/handoffs/:handoffId", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const body = req.body as Record<string, unknown> | undefined;
      if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((key) => key !== "outcome")
        || (body.outcome !== "done" && body.outcome !== "cancelled")) {
        throw new WebConsoleError("invalid_browser_handoff", "Answer with outcome done or cancelled.", 400);
      }
      if (!browserRelay.resolveHandoff(String(req.params.handoffId), body.outcome)) {
        throw new WebConsoleError("browser_handoff_not_found", "That request is no longer waiting.", 404);
      }
      res.status(200).json(browserRelay.status());
    } catch (error) {
      next(error);
    }
  });

  // One conversation's tab group, its exact-tab focus and an on-demand JPEG of
  // one tab. POST with the exact Origin even for reads: tab titles are private
  // and a GET carries no Origin to check. Nothing here is stored or broadcast.
  const browserTabRequest = (req: Request): { readonly threadId: string; readonly targetId: string } => {
    const threadId = String(req.params.threadId);
    service.assertSharedBrowserThread(threadId);
    const body = req.body as Record<string, unknown> | undefined;
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((key) => key !== "targetId")
      || typeof body.targetId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(body.targetId)) {
      throw new WebConsoleError("invalid_browser_target", "Name the tab with its targetId.", 400);
    }
    return { threadId, targetId: body.targetId };
  };
  app.post("/api/v1/browser/threads/:threadId", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const threadId = String(req.params.threadId);
      service.assertSharedBrowserThread(threadId);
      void browserRelay.threadDetail(threadId).then((detail) => { res.status(200).setHeader("Cache-Control", "no-store").json(detail); }, next);
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/v1/browser/threads/:threadId/focus", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const { threadId, targetId } = browserTabRequest(req);
      void browserRelay.focus(threadId, targetId).then((result) => { res.status(200).setHeader("Cache-Control", "no-store").json(result); }, next);
    } catch (error) {
      next(error);
    }
  });
  app.post("/api/v1/browser/threads/:threadId/screenshot", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const { threadId, targetId } = browserTabRequest(req);
      void browserRelay.capture(threadId, targetId).then((image) => {
        res.status(200)
          .setHeader("Content-Type", "image/jpeg")
          .setHeader("Cache-Control", "no-store")
          .setHeader("X-Content-Type-Options", "nosniff")
          .setHeader("Content-Disposition", "inline")
          .end(image);
      }, next);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/bootstrap", (req, res, next) => {
    try {
      // One bucket, not every agent's conversations. An unknown or absent
      // `sourceId` falls back inside the service rather than failing: the
      // first request a fresh console makes has no selection to name yet.
      // An empty `sourceId` is a console that has not resolved an agent yet,
      // which is the same thing as omitting it -- not a malformed request.
      const requested = req.query.sourceId === "" ? undefined : req.query.sourceId;
      const sourceId = optionalQueryString(requested, 512);
      void service.bootstrap({
        ...(sourceId === undefined ? {} : { sourceId }),
        archived: optionalArchivedQuery(req.query.archived) ?? false,
        limit: boundedQueryLimit(req.query.limit, WEB_THREAD_PAGE_MAX, WEB_THREAD_PAGE_DEFAULT),
        scope: optionalThreadListScope(req.query.scope),
      })
        .then((bootstrap) => res.status(200).json({
          ...bootstrap,
          console: consoleIdentity(),
          browserExtension: { ids: extensionIds, agentCheckVersion: 1, composerSubmissionVersion: 1, agentEntryVersion: 1, chromeEntryVersion: 1 },
        }))
        .catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get(MCP_APP_PROXY_PATH, (_req, res) => {
    setMcpAppProxyHeaders(res, mcpAppProxyPolicy);
    res.status(200).type("html").send(MCP_APP_PROXY_DOCUMENT);
  });

  app.get("/api/v1/console/appearance", (_req, res) => {
    res.json(consoleIdentity());
  });
  const saveConsoleAppearance = (appearance: WebConsoleAppearance): WebConsoleIdentity => {
    const nextVersion = consoleIconVersion(appearance);
    if (nextVersion !== iconVersion) {
      const next = { ...stored, appearance };
      service.updateConsoleAppearance(next);
      stored = next;
      iconVersion = nextVersion;
    }
    return consoleIdentity();
  };
  app.put("/api/v1/console/appearance", (req, res) => {
    exactRequestOrigin(req);
    res.json(saveConsoleAppearance(parseConsoleAppearance(req.body)));
  });
  app.patch("/api/v1/console/appearance", (req, res) => {
    exactRequestOrigin(req);
    res.json(saveConsoleAppearance(applyConsoleAppearancePatch(stored.appearance, req.body)));
  });

  // Opt-in console time tracking. Console-wide personal data: every route
  // requires the exact console origin, and nothing here is cached or broadcast.
  app.get("/api/v1/console/time/tracking", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.json({ tracking: service.consoleTimeTracking() });
    } catch (error) { next(error); }
  });
  app.post("/api/v1/console/time/tracking", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const body = req.body as Record<string, unknown> | undefined;
      if (typeof body !== "object" || body === null || Array.isArray(body)
        || Object.keys(body).some((key) => key !== "action" && key !== "confirmed")
        || !["enable", "pause", "resume", "clear", "disable"].includes(body.action as string)
        || (body.confirmed !== undefined && body.confirmed !== true)) {
        throw new WebConsoleError("invalid_time_tracking_action", "Choose enable, pause, resume, clear or disable.", 400);
      }
      res.json({ tracking: service.changeConsoleTimeTracking(body.action as WebConsoleTimeAction, body.confirmed === true) });
    } catch (error) { next(error); }
  });
  app.post("/api/v1/console/time/activity", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.json({ tracking: service.recordConsoleTime(parseConsoleTimeActivity(req.body)) });
    } catch (error) { next(error); }
  });
  // This browser profile's device: the key travels only in this body, never a URL.
  app.post("/api/v1/console/time/device", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.json(service.consoleTimeDevice(parseConsoleTimeDeviceRequest(req.body)));
    } catch (error) { next(error); }
  });
  app.get("/api/v1/console/time/report", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.json(service.consoleTimeReport(req.query));
    } catch (error) { next(error); }
  });

  if (webManifest !== undefined) {
    app.get("/manifest.webmanifest", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.type("application/manifest+json").send(JSON.stringify(renderWebManifest(webManifest, consoleIdentity())));
    });
  }
  app.use(async (req, res, next) => {
    const file = req.path.slice(1) as ConsoleIcon;
    if ((req.method !== "GET" && req.method !== "HEAD") || !Object.hasOwn(ICON_TYPES, file)) {
      next();
      return;
    }
    const body = await icons.get(file, stored.appearance);
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.type(ICON_TYPES[file]).send(body);
  });
  app.get("/console-icon-preview.png", async (req, res) => {
    const theme = resolveWebTheme(req.query.theme);
    const monogram = resolveWebMonogram(req.query.monogram);
    res.setHeader("Cache-Control", "private, no-cache");
    res.type("image/png").send(await icons.preview(theme, monogram));
  });

  app.patch("/api/v1/agents/:id", (req, res, next) => {
    try {
      const input = parsePatchAgent(req.body);
      res.status(200).json({ agent: service.patchAgent(pathParam(req.params.id), input) });
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/v1/agents/:id/run-defaults", (req, res, next) => {
    try {
      const input = parsePutAgentRunSettings(req.body);
      res.status(200).json({ agent: service.setAgentRunDefaults(pathParam(req.params.id), input) });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/v1/agents/:id/run-presets", (req, res, next) => {
    try {
      const input = parsePatchAgentRunPresets(req.body);
      res.status(200).json({ agent: service.patchAgentRunPresets(pathParam(req.params.id), input) });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/agents/:id/run-defaults", (req, res, next) => {
    try {
      res.status(200).json({ agent: service.clearAgentRunDefaults(pathParam(req.params.id)) });
    } catch (error) {
      next(error);
    }
  });

  const sendProviderAuth = (res: Response, status: number, body?: unknown) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (status === 204) res.status(status).end();
    else res.status(status).json(body);
  };

  app.post("/api/v1/agents/:id/provider-usage/refresh", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      exactRequestOrigin(req);
      const provider = req.query.provider;
      if (Object.keys(req.query).some((key) => key !== "provider") || (provider !== undefined && !isProviderUsageId(provider))
        || req.body === null || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length !== 0) {
        res.status(400).json({ error: "invalid_provider_usage_refresh" }); return;
      }
      void trackOperation(service.providerUsage(pathParam(req.params.id), provider, true), activeOperations)
        .then((snapshot) => res.json(snapshot)).catch(next);
    } catch (error) { next(error); }
  });

  registerCapabilityActionRoutes(app, service, activeOperations, exactRequestOrigin);

  app.get("/api/v1/agents/:id/capabilities", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      exactRequestOrigin(req);
      if (Object.keys(req.query).length !== 0) {
        res.status(400).json({ error: "invalid_capabilities_query" }); return;
      }
      void trackOperation(service.capabilitySetup(pathParam(req.params.id)), activeOperations)
        .then((snapshot) => res.json(snapshot)).catch(next);
    } catch (error) { next(error); }
  });

  app.get("/api/v1/agents/:id/provider-usage/history", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      exactRequestOrigin(req);
      let query;
      try { query = parseProviderUsageHistoryQuery(req.query); }
      catch { throw new WebConsoleError("invalid_usage_range", "Choose a valid quota history range and time zone.", 400); }
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      void trackOperation(service.providerUsageHistory(pathParam(req.params.id), query, controller.signal), activeOperations).then(value => res.json(value)).catch(next);
    } catch (error) { next(error); }
  });
  app.delete("/api/v1/agents/:id/provider-usage/history", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      exactRequestOrigin(req);
      const provider = req.query.provider;
      if (Object.keys(req.query).some(key => key !== "provider") || provider !== undefined && !isProviderUsageId(provider)
        || !req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length) throw new WebConsoleError("invalid_history_clear", "Invalid history clear request.", 400);
      void trackOperation(service.clearProviderUsageHistory(pathParam(req.params.id), provider), activeOperations).then(() => res.json({})).catch(next);
    } catch (error) { next(error); }
  });
  app.get("/api/v1/agents/:id/usage-analytics", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      exactRequestOrigin(req);
      let query;
      try { query = parseUsageHistoryRange(req.query); }
      catch { throw new WebConsoleError("invalid_usage_range", "Choose a valid usage range and time zone.", 400); }
      const controller = new AbortController();
      res.once("close", () => controller.abort());
      void trackOperation(service.usageAnalytics(pathParam(req.params.id), query, controller.signal), activeOperations).then(value => {
        if (Buffer.byteLength(JSON.stringify(browserCostWire(value))) > 2 * 1024 * 1024) throw new WebConsoleError("usage_range_too_large", "This usage range is too large. Choose a shorter range.", 413);
        res.json(value);
      }).catch(next);
    } catch (error) { next(error); }
  });

  app.get("/api/v1/agents/:id/provider-usage", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      exactRequestOrigin(req);
      const provider = req.query.provider;
      if (Object.keys(req.query).some((key) => key !== "provider") || (provider !== undefined && !isProviderUsageId(provider))) {
        res.status(400).json({ error: "invalid_provider" }); return;
      }
      void trackOperation(service.providerUsage(pathParam(req.params.id), provider), activeOperations)
        .then((snapshot) => res.json(snapshot)).catch(next);
    } catch (error) { next(error); }
  });

  // Host update view. Reads are cached host state (no network, no git fetch);
  // only the explicit POST refreshes. Same exact-origin rules as restart.
  const hostUpdate = options.hostUpdate;
  const strictHostUpdateRequest = (req: Request, body: "none" | "check" | "apply"): void => {
    if (req.originalUrl.includes("?")) {
      throw new WebConsoleError("invalid_request", "The host update routes take no query parameters.", 400);
    }
    const bytes = hostUpdateBodyBytes.get(req) ?? 0;
    if (body === "none") {
      if (bytes > 0) throw new WebConsoleError("invalid_request", "A host update read takes no body.", 400);
      return;
    }
    if (bytes === 0 || req.is("application/json") !== "application/json" || req.body === null || typeof req.body !== "object"
      || Array.isArray(req.body) || (body === "check" && (bytes > 1_024 || Object.keys(req.body as object).length !== 0))) {
      throw new WebConsoleError("invalid_request", body === "check" ? "An update check requires an empty JSON object." : "Apply requires a JSON object.", 400);
    }
  };
  app.get("/api/v1/host/update", (req, res, next) => {
    try {
      strictHostUpdateRequest(req, "none");
      sameOriginRead(req);
      if (hostUpdate === undefined) {
        res.json({ update: { state: "unsupported", reason: "not_managed" }, checking: false } satisfies WebHostUpdateView);
        return;
      }
      // Inside the promise boundary: a synchronous adapter throw maps to the fixed 503 too.
      void trackOperation(Promise.resolve().then(async () => await hostUpdate.status()), activeOperations)
        .then((update) => res.json({ update, checking: hostUpdate.checking() } satisfies WebHostUpdateView))
        .catch(() => next(new WebConsoleError("host_update_unavailable", "The host update status is unavailable.", 503)));
    } catch (error) { next(error); }
  });
  app.post("/api/v1/host/update/check", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      strictHostUpdateRequest(req, "check");
      if (hostUpdate === undefined) {
        res.json({ update: { state: "unsupported", reason: "not_managed" }, checking: false, checkError: null } satisfies WebHostUpdateCheckResult);
        return;
      }
      void trackOperation(Promise.resolve().then(async () => await hostUpdate.check()), activeOperations)
        // Another (for example scheduled) check may still be running after this one finished.
        .then((outcome) => res.json({ update: outcome.update, checking: hostUpdate.checking(), checkError: outcome.checkError } satisfies WebHostUpdateCheckResult))
        .catch(() => next(new WebConsoleError("host_update_unavailable", "The host update check could not run.", 503)));
    } catch (error) { next(error); }
  });

  app.get("/api/v1/host/update/operation", (req, res, next) => {
    try {
      strictHostUpdateRequest(req, "none");
      sameOriginRead(req);
      void trackOperation(Promise.resolve().then(async () => await hostUpdate?.operation?.() ?? null), activeOperations)
        .then((operation) => {
          if (operation === "unreadable") return next(new WebConsoleError("update_progress_unreadable", "The host could not read update progress.", 503));
          res.json({ operation } satisfies WebHostUpdateOperationView);
        }, () => next(new WebConsoleError("host_update_unavailable", "Update progress is temporarily unavailable.", 503)))
        .catch(next);
    } catch (error) { next(error); }
  });

  app.post("/api/v1/host/update/apply", (req, res, next) => {
    try {
      if (req.headers.origin === undefined) throw new WebConsoleError("origin_required", "Apply requires the browser's exact Origin header.", 403);
      exactRequestOrigin(req);
      strictHostUpdateRequest(req, "apply");
      const input: unknown = req.body;
      if (!isHostUpdateApplyRequest(input)) throw new WebConsoleError("invalid_request", "Confirm a current target and a valid service selection.", 400);
      if (hostUpdate?.apply === undefined) throw new WebConsoleError("console_apply_unsupported", "This console is not managed by an updateable install.", 403);
      const apply = hostUpdate.apply;
      const logApplyError = (error: unknown): void => {
        logger?.error?.("Host update apply diagnostic.", { error: redactWebErrorMessage(error, knownSecrets) });
      };
      const notStarted = "The update did not start. Try again, or check update status on the host.";
      void trackOperation(Promise.resolve().then(async () => await apply.call(hostUpdate, input)), activeOperations)
        .then((decision) => {
          if (decision.diagnostic !== undefined) logApplyError(decision.diagnostic);
          switch (decision.result) {
            case "accepted":
              res.status(202).json({ result: "accepted", operationId: decision.operationId });
              break;
            case "nothing-to-do":
              res.status(200).json({ result: "nothing-to-do" });
              break;
            case "uncertain":
              next(new WebConsoleError("update_admission_unknown", "The host could not confirm whether the updater started. Checking progress before trying again.", 503));
              break;
            case "refused": {
              const forbidden = decision.code === "console_apply_disabled" || decision.code === "console_apply_unsupported";
              next(new WebConsoleError(decision.code, decision.message, forbidden ? 403 : decision.code === "update_not_started" ? 503 : 409));
              break;
            }
          }
        }, (error: unknown) => {
          logApplyError(error);
          next(new WebConsoleError("update_not_started", notStarted, 503));
        })
        .catch(next);
    } catch (error) { next(error); }
  });

  app.use("/api/v1/agents/:id/restart", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });

  app.post("/api/v1/agents/:id/restart", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body)
        || Object.keys(req.body as object).length !== 0) {
        throw new WebConsoleError("invalid_request", "Restart requires an empty JSON object.", 400);
      }
      void trackOperation(service.requestAgentRestart(pathParam(req.params.id)), activeOperations)
        .then((operation) => res.status(200).json(operation)).catch(next);
    } catch (error) { next(error); }
  });

  app.get("/api/v1/agents/:id/restart", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.json({ operation: service.latestAgentRestart(pathParam(req.params.id)) });
    } catch (error) { next(error); }
  });

  app.get("/api/v1/agents/:id/restart/:operationId", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const sourceId = pathParam(req.params.id);
      const operation = service.restartStatus(pathParam(req.params.operationId));
      if (operation.sourceId !== sourceId) throw new WebConsoleError("restart_not_found", "Restart request not found.", 404);
      res.json(operation);
    } catch (error) { next(error); }
  });

  app.use("/api/v1/agents/:id/provider-auth", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    next();
  });

  app.get("/api/v1/agents/:id/provider-auth", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      void trackOperation(service.providerAuthStatus(pathParam(req.params.id)), activeOperations)
        .then((snapshot) => sendProviderAuth(res, 200, snapshot)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/agents/:id/provider-auth/sessions", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      assertProviderAuthBody(req.body);
      const input = parseProviderAuthSessionStartInput(req.body);
      void trackOperation(service.startProviderAuth(pathParam(req.params.id), input), activeOperations)
        .then((snapshot) => sendProviderAuth(res, 201, snapshot)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/agents/:id/provider-auth/sessions/:sessionId", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      void trackOperation(service.providerAuthSession(
        pathParam(req.params.id),
        pathParam(req.params.sessionId),
      ), activeOperations).then((snapshot) => sendProviderAuth(res, 200, snapshot)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/agents/:id/provider-auth/sessions/:sessionId/input", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      assertProviderAuthBody(req.body);
      const input = parseProviderAuthSessionInput(req.body);
      void trackOperation(service.submitProviderAuth(
        pathParam(req.params.id),
        pathParam(req.params.sessionId),
        input,
      ), activeOperations).then((snapshot) => sendProviderAuth(res, 200, snapshot)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/agents/:id/provider-auth/sessions/:sessionId", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      void trackOperation(service.cancelProviderAuth(
        pathParam(req.params.id),
        pathParam(req.params.sessionId),
      ), activeOperations).then(() => sendProviderAuth(res, 204)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/agents/:id/provider-auth/checks", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      assertProviderAuthBody(req.body);
      const input = parseProviderAuthCheckStartInput(req.body);
      void trackOperation(service.startProviderAuthCheck(pathParam(req.params.id), input), activeOperations)
        .then((snapshot) => sendProviderAuth(res, 201, snapshot)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/agents/:id/provider-auth/checks/:checkId", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      void trackOperation(service.providerAuthCheck(
        pathParam(req.params.id),
        pathParam(req.params.checkId),
      ), activeOperations).then((snapshot) => sendProviderAuth(res, 200, snapshot)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/agents/:id/provider-auth/checks/:checkId", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      void trackOperation(service.cancelProviderAuthCheck(
        pathParam(req.params.id),
        pathParam(req.params.checkId),
      ), activeOperations).then(() => sendProviderAuth(res, 204)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/agents/:id/skills", (req, res, next) => {
    try {
      res.status(200).json(service.agentSkills(pathParam(req.params.id)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/agents/:id/cron", (req, res, next) => {
    void trackOperation(service.cronOverview(pathParam(req.params.id)), activeOperations)
      .then((overview) => res.status(200).json(overview))
      .catch(next);
  });

  app.get("/api/v1/agents/:id/cron/config-view", (req, res, next) => {
    void trackOperation(service.cronConfigView(pathParam(req.params.id)), activeOperations)
      .then((configView) => res.status(200).json({ configView }))
      .catch(next);
  });

  app.get("/api/v1/agents/:id/cron/jobs/:jobId/runs", (req, res, next) => {
    try {
      const limit = boundedQueryLimit(req.query.limit, 100, 50);
      const before = optionalQueryString(req.query.before, 4_096);
      void trackOperation(service.cronRuns(
        pathParam(req.params.id),
        pathParam(req.params.jobId),
        { limit, ...(before === undefined ? {} : { before }) },
      ), activeOperations).then((page) => res.status(200).json(page)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/agents/:id/models", (req, res, next) => {
    try {
      // The operator clamps to the same 200-model page ceiling; mirror it
      // server-side rather than trusting the client's requested size.
      const limit = boundedQueryLimit(req.query.limit, 200, 50);
      const provider = optionalSearchQuery(req.query.provider, 256);
      const q = optionalSearchQuery(req.query.q, 512);
      // The agent's `/v1/models` contract treats the two modes as mutually
      // exclusive: a supplier services `provider` and ignores the query, so a
      // request carrying both comes back looking like an answered search. The
      // agent rejects it, but the operator client re-reports any agent 4xx as
      // a 502 `agent_http_error` -- which blames the agent for the caller's
      // mistake. Keep this one local and legible.
      if (provider.length > 0 && q.length > 0) {
        throw new WebConsoleError(
          "invalid_page",
          "provider and q are mutually exclusive for the model catalog.",
          400,
        );
      }
      const cursor = optionalQueryString(req.query.cursor, 4_096);
      void trackOperation(service.agentModels(
        pathParam(req.params.id),
        {
          limit,
          ...(provider.length === 0 ? {} : { provider }),
          ...(q.length === 0 ? {} : { q }),
          ...(cursor === undefined ? {} : { cursor }),
        },
      ), activeOperations).then((page) => res.status(200).json(page)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/agents/:id/cron/jobs/:jobId/runs/:runId", (req, res, next) => {
    void trackOperation(service.cronRun(
      pathParam(req.params.id),
      pathParam(req.params.jobId),
      pathParam(req.params.runId),
    ), activeOperations).then((message) => res.status(200).json({ message })).catch(next);
  });

  app.post("/api/v1/agents/:id/cron/jobs/:jobId/runs/:runId/reply-threads", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const input = parseCronReply(req.body);
      void trackOperation(service.createCronReplyThread(
        pathParam(req.params.id),
        pathParam(req.params.jobId),
        pathParam(req.params.runId),
        input,
      ), activeOperations).then((receipt) => {
        res.status(receipt.duplicate ? 200 : 201).json(receipt);
      }).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/agents/:id/cron/jobs/:jobId/run", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const action = parseCronAction(req.body);
      void trackOperation(service.cronRunNow(
        pathParam(req.params.id),
        pathParam(req.params.jobId),
        action,
      ), activeOperations).then((result) => res.status(result.kind === "confirmation_required" ? 428 : 200).json(result)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/agents/:id/cron/jobs/:jobId/effective-enabled", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const body = requireRecord(req.body);
      if (typeof body.enabled !== "boolean") {
        throw new WebConsoleError("invalid_cron_action", "enabled must be a boolean.", 400);
      }
      const action = parseCronAction(body);
      void trackOperation(service.cronSetEffectiveEnabled(
        pathParam(req.params.id),
        pathParam(req.params.jobId),
        body.enabled,
        action,
      ), activeOperations).then((result) => res.status(result.kind === "confirmation_required" ? 428 : 200).json(result)).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/threads", (req, res, next) => {
    try {
      const input = parseCreateThread(req.body);
      res.status(201).json({ thread: service.createThread(input.sourceId, {
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        // Parsed above and honoured by the service; a draft's window choice
        // (1M or explicit Standard) must survive creation, null included.
        ...(input.context1M === undefined ? {} : { context1M: input.context1M }),
      }) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/tags", (req, res, next) => {
    try {
      const sourceId = requiredQueryString(req.query.sourceId, "sourceId", 512);
      res.status(200).json({ tags: service.tags(sourceId) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/tags", (req, res, next) => {
    try {
      const input = parseCreateTag(req.body);
      res.status(201).json({ tag: service.createTag(input) });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/v1/tags/:id", (req, res, next) => {
    try {
      const input = parsePatchTag(req.body);
      res.status(200).json({ tag: service.patchTag(pathParam(req.params.id), input) });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/tags/:id", (req, res, next) => {
    try {
      service.deleteTag(pathParam(req.params.id));
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/projects", (req, res, next) => {
    try {
      const sourceId = requiredQueryString(req.query.sourceId, "sourceId", 512);
      res.status(200).json({ projects: service.projects(sourceId) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/projects", (req, res, next) => {
    try {
      const input = parseCreateProject(req.body);
      res.status(201).json({ project: service.createProject(input) });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/v1/projects/:id", (req, res, next) => {
    try {
      const input = parsePatchProject(req.body);
      res.status(200).json({ project: service.patchProject(pathParam(req.params.id), input) });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/projects/:id", (req, res, next) => {
    try {
      service.deleteProject(pathParam(req.params.id));
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/threads", (req, res, next) => {
    try {
      const sourceId = requiredQueryString(req.query.sourceId, "sourceId", 512);
      const archived = optionalArchivedQuery(req.query.archived);
      if (archived === undefined) {
        throw new WebConsoleError("invalid_page", "archived must be true or false.", 400);
      }
      const before = optionalQueryString(req.query.before, 4_096);
      const tagId = optionalQueryString(req.query.tagId, 512);
      const projectId = optionalQueryString(req.query.projectId, 512);
      if (req.query.tree !== undefined && req.query.tree !== "1") throw new WebConsoleError("invalid_page", "tree must be 1.", 400);
      res.status(200).json(service.threadsPage({
        ...(req.query.tree === "1" ? { tree: true } : {}),
        sourceId,
        archived,
        scope: optionalThreadListScope(req.query.scope),
        // A sidebar shows a handful of rows and pages from there. This used to
        // answer with the whole per-bucket cap by default.
        limit: boundedQueryLimit(req.query.limit, WEB_THREAD_PAGE_MAX, WEB_THREAD_PAGE_DEFAULT),
        ...(before === undefined ? {} : { before }),
        ...(projectId === undefined ? {} : { projectId }),
        ...(tagId === undefined ? {} : { tagId }),
      }));
    } catch (error) {
      next(error);
    }
  });

  // Registered above `/threads/:id` so Express matches the literal segment
  // rather than treating "search" as a conversation id.
  app.get("/api/v1/threads/search", (req, res, next) => {
    try {
      const sourceId = requiredQueryString(req.query.sourceId, "sourceId", 512);
      res.status(200).json(service.searchThreads({
        sourceId,
        query: optionalSearchQuery(req.query.q, 512),
        limit: boundedQueryLimit(req.query.limit, WEB_THREAD_SEARCH_MAX, WEB_THREAD_SEARCH_MAX),
        scope: optionalThreadListScope(req.query.scope),
      }));
    } catch (error) {
      next(error);
    }
  });

  // The Inbox: logical notifications across every discovered agent, newest
  // first, in bounded keyset pages. Read-only; read state stays on the device.
  // Registered before `/inbox` only for readability; both are literal paths.
  // Lean unread metadata for the same rows, so a console counts beyond the
  // page it draws without fetching previews.
  app.get("/api/v1/inbox/index", (req, res, next) => {
    try {
      const before = optionalQueryString(req.query.before, 512);
      res.status(200).json(service.inboxIndex({
        limit: boundedQueryLimit(req.query.limit, WEB_INBOX_INDEX_MAX_PAGE_LIMIT, WEB_INBOX_INDEX_PAGE_LIMIT),
        ...(before === undefined ? {} : { before }),
      }));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/inbox", (req, res, next) => {
    try {
      const before = optionalQueryString(req.query.before, 512);
      res.status(200).json(service.inbox({
        limit: boundedQueryLimit(req.query.limit, WEB_INBOX_MAX_PAGE_LIMIT, WEB_INBOX_PAGE_LIMIT),
        ...(before === undefined ? {} : { before }),
      }));
    } catch (error) {
      next(error);
    }
  });

  // Registered above `/threads/:id`, for the same reason `search` is: Express
  // would otherwise take "active" for a conversation id and answer 404.
  //
  // No query at all -- not a scope, not a cursor, not a limit. The projection
  // is fixed and bounded by contract, and a console re-reads it after any event
  // that could have changed what is running.
  app.get("/api/v1/threads/active", (_req, res, next) => {
    try {
      res.status(200).json(service.activeThreads());
    } catch (error) {
      next(error);
    }
  });

  // Registered above `/threads/:id` so the conversation reads and the read that
  // repairs one of their truncated tool calls stay together.
  app.get("/api/v1/threads/:threadId/messages/:messageId/tool-calls/:toolCallId", (req, res, next) => {
    try {
      res.status(200).json({
        part: service.toolCallPart(
          pathParam(req.params.threadId),
          pathParam(req.params.messageId),
          pathParam(req.params.toolCallId),
        ),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/threads/:threadId/messages/:messageId/parts/:partId/restart", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    try {
      exactRequestOrigin(req);
      if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body)
        || Object.keys(req.body as object).length !== 0) {
        throw new WebConsoleError("invalid_request", "Restart proposal action requires an empty JSON object.", 400);
      }
      void trackOperation(service.restartFromProposal(
        pathParam(req.params.threadId), pathParam(req.params.messageId), pathParam(req.params.partId),
      ), activeOperations).then((operation) => res.status(200).json(operation)).catch(next);
    } catch (error) { next(error); }
  });

  // Registered above `/threads/:id` and above the message page for the same
  // reason the tool-call read is: this is how a console whose delta stream
  // skipped a version repairs ONE message instead of re-reading the whole
  // conversation around it.
  app.get("/api/v1/threads/:threadId/messages/:messageId", (req, res, next) => {
    try {
      res.status(200).json({
        message: service.message(
          pathParam(req.params.threadId),
          pathParam(req.params.messageId),
          fullTranscriptQuery(req.query.full),
        ),
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/threads/:id/export/pdf", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.setHeader("Cache-Control", "private, no-store, max-age=0, no-transform");
      const controller = new AbortController();
      res.once("close", () => { if (!res.writableEnded) controller.abort(new Error("PDF download disconnected.")); });
      void trackOperation(service.exportPdf(pathParam(req.params.id), controller.signal,
        { theme: consoleIdentity().theme, staticDir }).then(({ bytes, filename }) => {
        if (controller.signal.aborted) return;
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", contentDisposition(filename, "attachment"));
        res.setHeader("Content-Length", String(bytes.length));
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.status(200).end(bytes);
      }), activeOperations).catch(next);
    } catch (error) { next(error); }
  });

  app.get("/api/v1/threads/:id/usage", (req, res, next) => {
    void service.threadUsage(pathParam(req.params.id))
      .then((usage) => res.status(200).json({ usage })).catch(next);
  });

  app.get("/api/v1/threads/:id", (req, res, next) => {
    try {
      res.status(200).json(service.thread(pathParam(req.params.id), fullTranscriptQuery(req.query.full)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/threads/:id/messages", (req, res, next) => {
    try {
      const before = optionalQueryString(req.query.before, 4_096);
      res.status(200).json(service.messagePage(pathParam(req.params.id), {
        // A screenful, not the ceiling: the console renders the tail and pages
        // backwards from the cursor.
        limit: boundedQueryLimit(req.query.limit, WEB_MESSAGE_PAGE_MAX, WEB_MESSAGE_PAGE_DEFAULT),
        ...(before === undefined ? {} : { before }),
        ...fullTranscriptQuery(req.query.full),
      }));
    } catch (error) {
      next(error);
    }
  });

  app.post(
    "/api/v1/threads/:threadId/messages/:messageId/reply-attachments/:partId/access",
    (req, res, next) => {
      try {
        exactRequestOrigin(req);
        const part = service.replyPartAccess(
          pathParam(req.params.threadId),
          pathParam(req.params.messageId),
          pathParam(req.params.partId),
          "attachment",
        );
        res.status(200).json({ part });
      } catch (error) {
        next(error);
      }
    },
  );

  app.get(
    "/api/v1/threads/:threadId/messages/:messageId/reply-attachments/:partId/content",
    (req, res, next) => {
      const access = replyAccessQuery(req);
      const controller = new AbortController();
      res.once("close", () => {
        if (!res.writableEnded) controller.abort(new Error("Reply attachment client disconnected."));
      });
      void trackOperation(service.replyAttachment(
        pathParam(req.params.threadId),
        pathParam(req.params.messageId),
        pathParam(req.params.partId),
        access.expires,
        access.token,
        controller.signal,
      ).then(async ({ part, response, remainingSeconds }) => {
        if (response.body === null) throw new WebConsoleError("reply_attachment_unavailable", "Attachment stream is unavailable.", 502);
        setReplyDownloadHeaders(res, part, remainingSeconds);
        await pipeline(Readable.fromWeb(response.body as never), res);
      }), activeOperations).catch((error: unknown) => {
        if (res.headersSent) {
          res.destroy(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        next(error);
      });
    },
  );

  // The same file as a live page, for the console's sandboxed frame. The
  // capability is the one minted for `/content`; only the suffix differs.
  app.get(
    "/api/v1/threads/:threadId/messages/:messageId/reply-attachments/:partId/visual",
    (req, res, next) => {
      const access = replyAccessQuery(req);
      const controller = new AbortController();
      res.once("close", () => {
        if (!res.writableEnded) controller.abort(new Error("Reply visual client disconnected."));
      });
      void trackOperation(service.replyAttachment(
        pathParam(req.params.threadId),
        pathParam(req.params.messageId),
        pathParam(req.params.partId),
        access.expires,
        access.token,
        controller.signal,
      ).then(async ({ part, response }) => {
        if (!isVisualMediaType(part.mediaType)) {
          await response.body?.cancel().catch(() => undefined);
          throw notAVisual();
        }
        if (response.body === null) throw new WebConsoleError("reply_attachment_unavailable", "Attachment stream is unavailable.", 502);
        await sendReplyVisual(res, Readable.fromWeb(response.body as never), consoleIdentity().theme, extensionOrigins);
      }), activeOperations).catch((error: unknown) => {
        if (res.headersSent) {
          res.destroy(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        next(error);
      });
    },
  );

  app.post("/api/v1/threads/:threadId/messages/:messageId/mcp-apps/:partId/access", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const part = service.replyPartAccess(
        pathParam(req.params.threadId),
        pathParam(req.params.messageId),
        pathParam(req.params.partId),
        "mcp_app",
      );
      res.status(200).json({ part });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/threads/:threadId/messages/:messageId/mcp-apps/:partId", (req, res, next) => {
    const access = replyAccessQuery(req);
    void trackOperation(service.mcpAppResource(
      pathParam(req.params.threadId),
      pathParam(req.params.messageId),
      pathParam(req.params.partId),
      access.expires,
      access.token,
      AbortSignal.timeout(10_000),
    ), activeOperations).then((resource) => {
      setPrivateAppHeaders(res);
      res.status(200).json(resource);
    }).catch(next);
  });

  app.post("/api/v1/threads/:threadId/messages/:messageId/mcp-apps/:partId/requests", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const serializedBytes = Buffer.byteLength(JSON.stringify(req.body) ?? "null", "utf8");
      if (serializedBytes > MAX_MCP_APP_BRIDGE_REQUEST_BYTES) {
        throw new WebConsoleError("mcp_app_request_too_large", "The MCP App bridge request is too large.", 413);
      }
      const body = requireRecord(req.body);
      const method = body.method;
      if (method !== "resources/read"
        && method !== "tools/call"
        && method !== "ui/open-link"
        && method !== "ui/update-model-context") {
        throw invalidBody("MCP App method is invalid.");
      }
      if (body.confirmed !== undefined && typeof body.confirmed !== "boolean") {
        throw invalidBody("MCP App confirmation must be boolean.");
      }
      const access = replyAccessQuery(req);
      void trackOperation(service.mcpAppRequest(
        pathParam(req.params.threadId),
        pathParam(req.params.messageId),
        pathParam(req.params.partId),
        access.expires,
        access.token,
        {
          method,
          ...(body.params === undefined ? {} : { params: body.params }),
          ...(body.confirmed === undefined ? {} : { confirmed: body.confirmed }),
        },
        AbortSignal.timeout(120_000),
      ), activeOperations).then((result) => {
        setPrivateAppHeaders(res);
        res.status(200).json({ result });
      }).catch(next);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/threads/:id/jobs/:jobId", (req, res, next) => {
    void trackOperation(
      service.threadJob(pathParam(req.params.id), pathParam(req.params.jobId)),
      activeOperations,
    )
      .then((job) => res.status(200).json({ job }))
      .catch(next);
  });

  app.get("/api/v1/threads/:id/branches", (req, res, next) => {
    try { res.status(200).json({ threads: service.listBranches(pathParam(req.params.id)) }); }
    catch (error) { next(error); }
  });
  app.post("/api/v1/threads/:id/branches", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.status(201).json({ thread: service.createBranch(pathParam(req.params.id), parseCreateBranch(req.body)) });
    } catch (error) { next(error); }
  });
  app.get("/api/v1/threads/:id/branch/context", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const context = service.branchContext(pathParam(req.params.id));
      if (!context) res.status(404).json({ error: "branch_context_unavailable" });
      else res.status(200).json(context);
    } catch (error) { next(error); }
  });
  app.post("/api/v1/threads/:id/branch/retry", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const { mode } = branchBody(req.body, ["mode"]);
      res.status(200).json({ thread: service.retryBranch(pathParam(req.params.id), branchMode(mode)) });
    } catch (error) { next(error); }
  });
  app.post("/api/v1/threads/:id/branch/task", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const { action } = branchBody(req.body, ["action"]);
      if (action !== "start" && action !== "cancel") throw new WebConsoleError("invalid_branch", "Expected start or cancel.", 400);
      res.status(200).json({ thread: service.branchTaskAction(pathParam(req.params.id), action) });
    } catch (error) { next(error); }
  });

  app.get("/api/v1/threads/:id/wake-schedule", (req, res, next) => {
    try { res.status(200).json({ schedule: service.wakeSchedule(pathParam(req.params.id)) }); }
    catch (error) { next(error); }
  });
  app.post("/api/v1/threads/:id/wake-schedule", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.status(201).json({ schedule: service.createWakeSchedule(pathParam(req.params.id), parseWakeDefinition(req.body)) });
    } catch (error) { next(error); }
  });
  app.put("/api/v1/threads/:id/wake-schedule", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const body = wakeMutationBody(req.body);
      res.status(200).json({ schedule: service.changeWakeSchedule(pathParam(req.params.id), body.expectedRevision,
        { definition: parseWakeDefinition(body.fields) }) });
    } catch (error) { next(error); }
  });
  app.patch("/api/v1/threads/:id/wake-schedule", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const { expectedRevision, fields } = wakeMutationBody(req.body);
      if (Object.keys(fields).length !== 1 || (fields.state !== "paused" && fields.state !== "active")) {
        throw new WebConsoleError("invalid_wake_schedule", "state: Choose active or paused.", 400);
      }
      res.status(200).json({ schedule: service.changeWakeSchedule(pathParam(req.params.id), expectedRevision,
        { state: fields.state }) });
    } catch (error) { next(error); }
  });
  app.delete("/api/v1/threads/:id/wake-schedule", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const { expectedRevision, fields } = wakeMutationBody(req.body);
      if (Object.keys(fields).length !== 0) throw new WebConsoleError("invalid_wake_schedule", "Unknown deletion field.", 400);
      service.changeWakeSchedule(pathParam(req.params.id), expectedRevision, { delete: true });
      res.status(204).end();
    } catch (error) { next(error); }
  });

  app.patch("/api/v1/threads/:id", (req, res, next) => {
    try {
      const input = parsePatchThread(req.body);
      res.status(200).json({ thread: service.patchThread(pathParam(req.params.id), input) });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/threads/:id", (req, res, next) => {
    try {
      const emptyOnly = optionalEmptyOnlyQuery(req.query.emptyOnly);
      void trackOperation(service.deleteThread(pathParam(req.params.id), { emptyOnly }), activeOperations)
        .then(count => res.setHeader("X-Mono-Agent-Deleted-Branches", String(count)).status(204).end())
        .catch(next);
    } catch (error) {
      next(error);
    }
  });

  // POST makes this explicit, non-prefetchable and subject to the console's
  // existing same-origin checks. Neither the body nor query selects evidence.
  app.post("/api/v1/threads/:id/compactions/:markerId/preview", (req, res, next) => {
    setPrivateAppHeaders(res);
    res.setHeader("Cache-Control", "private, no-store, max-age=0, no-transform");
    try { exactRequestOrigin(req); } catch (error) { next(error); return; }
    if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body)
      || Object.keys(req.body as object).length !== 0 || Object.keys(req.query).length !== 0) {
      next(new WebConsoleError("invalid_compaction_preview_request", "Preview requires an empty JSON object.", 400));
      return;
    }
    void trackOperation(service.getCompactionPreview(pathParam(req.params.id), pathParam(req.params.markerId)), activeOperations)
      .then((preview) => res.status(200).type("application/json").end(JSON.stringify(preview)))
      .catch(next);
  });

  app.post("/api/v1/threads/:id/compact", (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (req.body === null || typeof req.body !== "object" || Array.isArray(req.body)
      || Object.keys(req.body as object).length !== 0) {
      next(new WebConsoleError("invalid_compaction_request", "Compaction requires an empty JSON object.", 400));
      return;
    }
    void trackOperation(service.compactThread(pathParam(req.params.id)), activeOperations)
      .then((result) => res.status(200).json(result))
      .catch(next);
  });

  app.post("/api/v1/threads/:id/turns", (req, res, next) => {
    let input: StartWebTurnInput;
    let threadId: string;
    try {
      input = parseTurn(req.body);
      threadId = pathParam(req.params.id);
    } catch (error) {
      next(error);
      return;
    }
    void trackOperation(service.startTurn(threadId, input), activeOperations)
      .then((started) => res.status(202).json(started))
      .catch(next);
  });

  app.post("/api/v1/threads/:id/composer-submissions", (req, res, next) => {
    try {
      if (!req.headers.origin) throw new WebConsoleError("origin_required", "An exact console Origin is required.", 403);
      exactRequestOrigin(req);
      const { browserMode, computerUse, agentEntry, ...body } = requireRecord(req.body);
      if (req.originalUrl.includes("?") || (browserMode !== "off" && browserMode !== "shared" && browserMode !== "isolated")
        || (computerUse !== undefined && computerUse !== true)
        || Object.keys(body).some(key => !["submissionId", "text", "quote", "attachmentIds", "model", "effort", "context1M", "inheritRunSettings"].includes(key))) {
        throw invalidBody("A composer submission requires one explicit browser mode and at most computerUse: true.");
      }
      const entry = agentEntry === undefined ? undefined : parseAgentEntryRequest(agentEntry);
      const receipt = service.submit(pathParam(req.params.id), { ...parseSubmission(body), browserMode, ...(computerUse ? { computerUse } : {}),
        ...(entry === undefined ? {} : { agentEntry: entry }) }, req.header("X-Mono-Browser-Instance"));
      res.status(receipt.outcome === "rejected" ? 409 : 202).json(receipt);
    } catch (error) { next(error); }
  });

  app.post("/api/v1/threads/:id/submissions", (req, res, next) => {
    try {
      const input = parseSubmission(req.body);
      const receipt = service.submit(pathParam(req.params.id), input);
      res.status(receipt.outcome === "rejected" ? 409 : 202).json(receipt);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/threads/:id/submissions/:submissionId/close-unsent", (req, res, next) => {
    try {
      if (!req.headers.origin) throw new WebConsoleError("origin_required", "An exact console Origin is required.", 403);
      exactRequestOrigin(req);
      if (req.originalUrl.includes("?") || Object.keys(requireRecord(req.body)).length !== 0) throw invalidBody("Expected an empty object.");
      res.status(200).json(service.closeUnsentSubmission(pathParam(req.params.id), parseSubmissionId(pathParam(req.params.submissionId))));
    } catch (error) { next(error); }
  });

  app.get("/api/v1/threads/:id/submissions/:submissionId", (req, res, next) => {
    try {
      const receipt = service.submission(
        pathParam(req.params.id),
        parseSubmissionId(pathParam(req.params.submissionId)),
      );
      res.status(200).json(receipt);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/threads/:id/live-input", (req, res, next) => {
    try {
      const input = parseLiveInput(req.body);
      res.status(202).json(service.submitLiveInput(pathParam(req.params.id), input.text));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/threads/:id/cancel", (req, res, next) => {
    const threadId = pathParam(req.params.id);
    const origin = req.body?.origin ?? "api";
    if (!["user-stop", "client-disconnect", "client-reconnect", "service-shutdown", "api"].includes(origin)) {
      next(new WebConsoleError("invalid_cancel_origin", "Unknown cancellation origin.", 400));
      return;
    }
    void trackOperation(service.cancelTurn(threadId, origin), activeOperations)
      .then((thread) => res.status(202).json({ cancelled: true, thread }))
      .catch(next);
  });

  // Stop targets an exact turn. Browser Off targets all prior acceptances in this chat.
  app.post("/api/v1/threads/:id/agent-access/stop", (req, res, next) => {
    try {
      if (!req.headers.origin) throw new WebConsoleError("origin_required", "An exact console Origin is required.", 403);
      exactRequestOrigin(req);
      const body = requireRecord(req.body);
      if (req.originalUrl.includes("?")) throw invalidBody("Access requests do not accept query parameters.");
      const threadId = pathParam(req.params.id);
      if (Object.keys(body).length === 2 && body.capability === "browser" && body.off === true) {
        res.status(200).json(service.browserOff(threadId));
        return;
      }
      if (Object.keys(body).length !== 2 || typeof body.turnId !== "string" || body.turnId.length === 0 || body.turnId.length > 256
        || (body.capability !== "browser" && body.capability !== "computer")) {
        throw invalidBody("Expected turnId and capability for Stop, or capability browser and off: true for Browser Off.");
      }
      res.status(200).json(service.stopAgentAccess(threadId, body.turnId, body.capability));
    } catch (error) { next(error); }
  });

  app.get("/api/v1/threads/:id/ask", (req, res, next) => {
    void trackOperation(service.pendingAsk(pathParam(req.params.id)), activeOperations)
      .then((ask) => res.status(200).json({ ask: ask ?? null }))
      .catch(next);
  });

  app.get("/api/v1/threads/:id/ask/:interactionId", (req, res, next) => {
    void trackOperation(service.ask(
      pathParam(req.params.id),
      pathParam(req.params.interactionId),
    ), activeOperations).then((ask) => res.status(200).json({ ask: ask ?? null })).catch(next);
  });

  app.post("/api/v1/threads/:id/ask", (req, res, next) => {
    const body = typeof req.body === "object" && req.body !== null ? req.body as Record<string, unknown> : {};
    if (typeof body.interactionId !== "string" || !Array.isArray(body.answers)) {
      next(new WebConsoleError("invalid_ask_answer", "interactionId and answers are required.", 400));
      return;
    }
    void trackOperation(
      service.submitAsk(
        pathParam(req.params.id),
        body.interactionId,
        body.answers as readonly ChannelAskAnswer[],
      ),
      activeOperations,
    ).then((result) => res.status(200).json(result)).catch(next);
  });

  app.put("/api/v1/push/subscriptions", (req, res, next) => {
    let input: ReturnType<typeof parsePushSubscription>;
    let siteOrigin: string;
    try {
      input = parsePushSubscription(req.body);
      siteOrigin = exactRequestOrigin(req);
    } catch (error) {
      next(error);
      return;
    }
    void trackOperation(service.registerWebPushSubscription({ ...input, siteOrigin }), activeOperations)
      .then((subscription) => res.status(201).json({ subscription }))
      .catch(next);
  });

  app.get("/api/v1/push/subscriptions/:id", (req, res, next) => {
    try {
      sameOriginRead(req);
      res.status(200).json({ subscription: service.webPushSubscription(pathParam(req.params.id)) });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/push/subscriptions/:id", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      service.disableWebPushSubscription(pathParam(req.params.id));
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/push/subscriptions/:id/test", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      res.status(202).json({ subscription: service.testWebPushSubscription(pathParam(req.params.id)) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/push/events/:eventId/ack", (req, res, next) => {
    try {
      exactRequestOrigin(req);
      const body = requireRecord(req.body);
      service.acknowledgeWebPushEvent(
        pathParam(req.params.eventId),
        requireString(body.subscriptionId, "subscriptionId", 256),
        requireString(body.ackToken, "ackToken", 128),
      );
      // Deliberately idempotent and non-enumerating: invalid, late, repeated,
      // and successful acknowledgements are indistinguishable to callers.
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/uploads", (req, res, next) => {
    try {
      const input = parseCreateUpload(req.body);
      res.status(201).json({ attachment: service.createUpload(input) });
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/v1/uploads/:id/content", (req, res, next) => {
    void trackOperation(handleUploadContent(req, res, service, consoleStop.signal), activeOperations).catch(next);
  });

  app.delete("/api/v1/uploads/:id", (req, res, next) => {
    void trackOperation(service.removeUpload(pathParam(req.params.id)), activeOperations)
      .then(() => res.status(204).end())
      .catch(next);
  });

  app.get("/api/v1/uploads/:id/content", (req, res, next) => {
    void trackOperation(handleDownloadContent(pathParam(req.params.id), res, service), activeOperations).catch(next);
  });

  app.get("/api/v1/uploads/:id/visual", (req, res, next) => {
    void trackOperation(
      handleVisualContent(pathParam(req.params.id), res, service, consoleIdentity().theme, extensionOrigins),
      activeOperations,
    ).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      next(error);
    });
  });

  /**
   * The console's live channel. {@link createWebEventDispatch} decides what each
   * connection is served; this owns the socket, the capacity cap and the
   * heartbeat.
   */
  app.get("/api/v1/events", (req, res, next) => {
    let named: string | undefined;
    try {
      named = optionalThreadSubscription(req.query.thread);
    } catch (error) {
      next(error);
      return;
    }
    if (activeStreams.size >= MAX_SSE_CLIENTS) {
      res.status(503).json({ error: { code: "sse_capacity", message: "Too many event streams are connected." } });
      return;
    }
    let subscribed: string | undefined;
    try {
      // The CANONICAL id, because that is what every event carries. A console
      // restores a selection it stored before a cron-channel adoption merged
      // that conversation away, or opens a push link minted against the old id;
      // matched by string equality, both subscribed to nothing and were served
      // throttled hints for the conversation they had open.
      //
      // AFTER the capacity check: this reads the database, and a console the
      // server is about to refuse must not be able to make it work.
      subscribed = named === undefined ? undefined : service.resolveThreadId(named);
    } catch (error) {
      next(error);
      return;
    }
    let closed = false;
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    let writer: BoundedSseWriter | undefined;
    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      writer?.close();
      activeStreams.delete(closeStream);
      res.end();
    };
    writer = createBoundedSseWriter({
      target: res,
      onTerminal: closeStream,
      onFailure: (error) => {
        logSseFailure(logger, knownSecrets, error);
      },
    });
    const send = createWebEventDispatch({
      ...(subscribed === undefined ? {} : { subscribed }),
      write: (event) => writer!.write(formatSse(event)),
      close: closeStream,
      onFailure: (error) => {
        logSseFailure(logger, knownSecrets, error);
      },
    });
    const unsubscribe = service.subscribe(send);
    const heartbeat = setInterval(() => {
      writer?.writeHeartbeat(`: heartbeat ${Date.now()}\n\n`);
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    activeStreams.add(closeStream);
    res.once("close", closeStream);
    send(service.readyEvent(iconVersion));
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "Not found." } });
  });

  // Vite fingerprints everything under assets/, so those URLs are immutable and
  // must be mounted ahead of the revalidating root. The root then covers the
  // service workers, icons, and the shell, which keep their names across builds
  // and so have to be revalidated (cheaply, against their ETag) every load.
  app.use("/assets", express.static(join(staticDir, "assets"), {
    fallthrough: true,
    index: false,
    redirect: false,
    immutable: true,
    maxAge: IMMUTABLE_MAX_AGE_SECONDS * 1000,
  }));
  // A missing hashed file is missing, not the shell: answered with index.html
  // and 200, a cache-first service worker rule would keep it as the script.
  app.use("/assets", (_req, res) => {
    res.status(404).setHeader("Cache-Control", "no-store");
    res.type("text/plain").send("Not found.");
  });
  app.use(express.static(staticDir, {
    fallthrough: true,
    index: false,
    redirect: false,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
  }));
  app.get("/{*splat}", (_req, res, next) => {
    // Keep the managed runtime's hidden ~/.mono-agent parent out of the
    // request-relative path. Express otherwise applies its dotfile policy to
    // the absolute path and rejects an existing index.html as Not Found.
    res.sendFile("index.html", { root: staticDir, headers: { "Cache-Control": "no-cache" } }, (error) => {
      if (error !== undefined && error !== null) next(error);
    });
  });

  app.use(createWebErrorMiddleware(logger, knownSecrets));

  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      // From here the stable folder's authority answers no more, and its host waits for nothing.
      consoleStopping = true;
      consoleStop.abort();
      let ingressFailure: unknown;
      try {
        await notificationIngress?.stop();
      } catch (error) {
        ingressFailure = error;
      }
      for (const closeStream of [...activeStreams]) closeStream();
      stopBrowserRelay();
      try {
        await closeServerBounded(server, 500);
        await Promise.allSettled([...activeOperations]);
        // A running publication ends at its next authority answer; it ends before the lease is released.
        await stableFolder.drain(STABLE_FOLDER_DRAIN_MS);
      } finally {
        await service.stop();
      }
      if (ingressFailure !== undefined) throw ingressFailure;
    })();
    return stopPromise;
  };

  try {
    const previous = service.store.consoleAppearance(() => {
      const message = "Saved console appearance is invalid; restoring startup defaults.";
      if (logger?.warn !== undefined) logger.warn(message);
      else process.emitWarning(message, { code: "MONO_WEB_APPEARANCE_REPAIR" });
    });
    stored = selectStartupAppearance(previous, theme, name, options.appearanceStartupMode, options.appearanceSeed);
    iconVersion = consoleIconVersion(stored.appearance);
    const address = await listen(server, port, host, {
      listenFailed: (reason) => new WebConsoleError("listen_failed", `Web console failed to listen: ${reason}`, 500),
      noAddress: () => new WebConsoleError("listen_failed", "Web console did not receive a TCP address.", 500),
    });
    // A competing listener must not consume this one-shot launch request.
    if (JSON.stringify(previous) !== JSON.stringify(stored)) service.store.writeConsoleAppearance(stored);
    notificationIngress = await startWebNotificationIngress(service, logger, options.env ?? process.env, { browserRelay });
    // Bound and ingress up: publish in the background; startup never waits for it.
    consoleReady = true;
    stableFolder.start();
    const url = `http://${hostForUrl(host)}:${address.port}/`;
    return {
      url,
      host,
      port: address.port,
      boundAddress: address.address,
      stateDir: service.store.paths.root,
      stop,
      close: stop,
    };
  } catch (error) {
    consoleStopping = true;
    consoleStop.abort();
    await notificationIngress?.stop().catch(() => undefined);
    stopBrowserRelay();
    if (server.listening) await closeServerBounded(server, 500).catch(() => undefined);
    await service.stop();
    throw error;
  }
}

async function loadWebManifest(
  staticDir: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  let contents: string;
  try {
    contents = await readFile(resolve(staticDir, "manifest.webmanifest"), "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  let template: unknown;
  try {
    template = JSON.parse(contents) as unknown;
  } catch {
    throw new WebConsoleError("invalid_static_manifest", "The web console manifest is invalid JSON.", 500);
  }
  if (template === null || typeof template !== "object" || Array.isArray(template)) {
    throw new WebConsoleError("invalid_static_manifest", "The web console manifest must be a JSON object.", 500);
  }
  return template as Readonly<Record<string, unknown>>;
}

function renderWebManifest(template: Readonly<Record<string, unknown>>, identity: WebConsoleIdentity) {
  const colors = WEB_THEME_MANIFEST_COLORS[identity.theme];
  return {
    ...template,
    ...(Array.isArray(template.icons) ? { icons: template.icons.map((icon: { readonly src?: string }) => ({
      ...icon,
      ...(typeof icon?.src === "string" && Object.hasOwn(ICON_TYPES, icon.src)
        ? { src: `/${icon.src}?v=${identity.iconVersion}` } : {}),
    })) } : {}),
    name: `${identity.displayName} · mono-agent Console`,
    short_name: identity.displayName,
    theme_color: colors.themeColor,
    background_color: colors.backgroundColor,
  };
}

function trackOperation<T>(operation: Promise<T>, active: Set<Promise<unknown>>): Promise<T> {
  active.add(operation);
  void operation.finally(() => active.delete(operation)).catch(() => undefined);
  return operation;
}

async function handleUploadContent(req: Request, res: Response, service: WebService, stop: AbortSignal): Promise<void> {
  const contentEncoding = req.headers["content-encoding"]?.trim().toLowerCase();
  if (contentEncoding !== undefined && contentEncoding !== "identity") {
    throw new WebConsoleError("unsupported_content_encoding", "Compressed upload bodies are not accepted.", 415);
  }
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
    throw new WebConsoleError("invalid_upload_content_type", "Upload bytes with Content-Type: application/octet-stream.", 415);
  }
  const declaredLength = parseContentLength(req.headers["content-length"]);
  const reservation = service.reserveUpload(pathParam(req.params.id), declaredLength);
  const abort = () => { req.destroy(); };
  const idle = setTimeout(abort, 30_000);
  stop.addEventListener("abort", abort, { once: true });
  const destination = service.store.attachmentPath(reservation.attachment);
  const temporary = `${destination}.partial-${randomUUID()}`;
  let moved = false;
  try {
    stop.throwIfAborted();
    const sizeBytes = await writeBoundedRequest(req, temporary, reservation.maxBytes, idle);
    if (sizeBytes !== (reservation.attachment.sizeBytes || (declaredLength ?? sizeBytes))) {
      throw new WebConsoleError("attachment_size_mismatch", "Upload size does not match the declared file size.", 400);
    }
    await rename(temporary, destination);
    moved = true;
    await chmod(destination, 0o600);
    stop.throwIfAborted();
    if (res.destroyed) throw new Error("Upload disconnected.");
    const attachment = service.completeUpload(reservation.attachment.id, sizeBytes);
    res.status(200).json({ attachment });
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    if (moved) await unlink(destination).catch(() => undefined);
    if (!req.complete) res.setHeader("Connection", "close");
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOSPC" || code === "EDQUOT") {
      throw new WebConsoleError("upload_storage_full", "Not enough disk space on the console to save this file.", 507);
    }
    throw error;
  } finally {
    clearTimeout(idle);
    stop.removeEventListener("abort", abort);
    reservation.release();
  }
}

async function writeBoundedRequest(req: Request, path: string, maxBytes: number, idle: NodeJS.Timeout): Promise<number> {
  const handle = await open(path, "wx", 0o600);
  let total = 0;
  try {
    // Keep the response socket available for a bounded 413/507 error even
    // when a chunked request exceeds its reservation before end-of-body.
    for await (const raw of req.iterator({ destroyOnReturn: false })) {
      idle.refresh();
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
      total += chunk.byteLength;
      if (total > maxBytes) {
        throw new WebConsoleError("attachment_too_large", "Attachment exceeds the reserved byte limit.", 413);
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) throw new WebConsoleError("upload_write_failed", "Upload storage made no write progress.", 500);
        offset += bytesWritten;
      }
    }
    await handle.sync();
    const info = await handle.stat();
    if (!info.isFile() || info.size !== total) {
      throw new WebConsoleError("upload_write_failed", "Stored upload size did not match the received bytes.", 500);
    }
    return total;
  } finally {
    await handle.close();
  }
}

async function handleDownloadContent(id: string, res: Response, service: WebService): Promise<void> {
  const attachment = service.storedAttachment(id);
  if (!attachment.uploaded) throw new WebConsoleError("attachment_not_ready", "Attachment upload is incomplete.", 409);
  const path = service.store.attachmentPath(attachment);
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new WebConsoleError("attachment_integrity", "Attachment content is unavailable.", 409);
  }
  const info = await handle.stat();
  if (!info.isFile() || info.nlink !== 1 || info.size !== attachment.sizeBytes) {
    await handle.close();
    throw new WebConsoleError("attachment_integrity", "Attachment content is unavailable.", 409);
  }
  const image = attachment.kind === "image" && ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(attachment.contentType);
  // A reply's audio keeps its own type so a player can be pointed at it. It
  // stays a download when opened as a page, and no type served here can run as
  // one. Audio a person sent is read by the console as bytes, as before.
  const typed = image || (attachment.origin === "reply" && REPLY_AUDIO_MEDIA_TYPES.has(attachment.contentType));
  const range = requestedRange(res.req, info.size);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  if (range === "unsatisfiable") {
    await handle.close();
    res.status(416).setHeader("Content-Range", `bytes */${info.size}`).end();
    return;
  }
  res.status(range === undefined ? 200 : 206);
  res.setHeader("Content-Type", typed ? attachment.contentType : "application/octet-stream");
  res.setHeader("Content-Length", String(range === undefined ? info.size : range.end - range.start + 1));
  if (range !== undefined) res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${info.size}`);
  // An upload id is a fresh UUID whose bytes are written exactly once, so this
  // URL can never change meaning. `no-transform` keeps the declared length
  // honest for the client that streams these bytes back into a Blob.
  res.setHeader("Cache-Control", `private, max-age=${IMMUTABLE_MAX_AGE_SECONDS}, immutable, no-transform`);
  res.setHeader("Content-Disposition", contentDisposition(attachment.name, image ? "inline" : "attachment"));
  if (res.req.method === "HEAD") { await handle.close(); res.end(); return; }
  const stream = handle.createReadStream({ autoClose: false, ...(range === undefined ? {} : range) });
  await pipeline(stream, res).catch((error: unknown) => {
    // A player leaves a request as soon as it has what it asked for: that is not a failure.
    if ((error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
  }).finally(async () => handle.close());
}

/**
 * The one range of bytes a GET asks for, as a media element asks: `first-last`,
 * `first-` or the last `-n`. Everything else gets the whole file, which a
 * server may always answer with: HEAD, another unit, several ranges, a header
 * that is not a range, an empty file, and any `If-Range`, because these files
 * carry no validator it could be compared with. A well-formed range that
 * starts past the end cannot be satisfied.
 */
function requestedRange(req: Request, size: number): { readonly start: number; readonly end: number } | "unsatisfiable" | undefined {
  if (req.method !== "GET" || size === 0 || req.headers["if-range"] !== undefined) return undefined;
  const asked = /^bytes=(\d*)-(\d*)$/iu.exec(req.headers.range?.trim() ?? "");
  if (asked === null || (asked[1] === "" && asked[2] === "")) return undefined;
  if (asked[1] === "") {
    // The last n bytes; all of a file that is shorter than that.
    const suffix = Number(asked[2]);
    return suffix === 0 ? "unsatisfiable" : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(asked[1]);
  const last = asked[2] === "" ? Number.POSITIVE_INFINITY : Number(asked[2]);
  if (last < start) return undefined;
  return start >= size ? "unsatisfiable" : { start, end: Math.min(last, size - 1) };
}

const notAVisual = (): WebConsoleError =>
  new WebConsoleError("reply_visual_unsupported", "This file is not an HTML visual.", 415);

/**
 * The console's durable copy of an HTML visual, as a page. Only this route
 * serves it as one; `/content` keeps serving the same bytes as a download.
 */
async function handleVisualContent(
  id: string,
  res: Response,
  service: WebService,
  theme: WebTheme,
  extensionOrigins: readonly string[],
): Promise<void> {
  const attachment = service.storedAttachment(id);
  if (!attachment.uploaded) throw new WebConsoleError("attachment_not_ready", "Attachment upload is incomplete.", 409);
  if (!isVisualMediaType(attachment.contentType)) throw notAVisual();
  let handle;
  try {
    handle = await open(service.store.attachmentPath(attachment), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new WebConsoleError("attachment_integrity", "Attachment content is unavailable.", 409);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size !== attachment.sizeBytes) {
      throw new WebConsoleError("attachment_integrity", "Attachment content is unavailable.", 409);
    }
    await sendReplyVisual(res, handle.createReadStream({ autoClose: false }), theme, extensionOrigins);
  } finally {
    await handle.close();
  }
}

/**
 * Sends a visual: the headers every visual carries, the preamble
 * picked from the file's first bytes, then the file itself, unparsed.
 */
async function sendReplyVisual(
  res: Response,
  source: AsyncIterable<Uint8Array>,
  theme: WebTheme,
  extensionOrigins: readonly string[],
): Promise<void> {
  const iterator = source[Symbol.asyncIterator]();
  const head: Buffer[] = [];
  let size = 0;
  let ended = false;
  while (size < VISUAL_SNIFF_BYTES) {
    const next = await iterator.next();
    if (next.done === true) {
      ended = true;
      break;
    }
    const chunk = Buffer.from(next.value);
    head.push(chunk);
    size += chunk.byteLength;
  }
  const start = Buffer.concat(head);
  const preamble = replyVisualPreamble(theme, isWholeDocument(start.subarray(0, VISUAL_SNIFF_BYTES).toString("utf8")));
  res.status(200);
  for (const [name, value] of Object.entries(replyVisualHeaders(extensionOrigins))) res.setHeader(name, value);
  async function* body(): AsyncGenerator<Buffer> {
    yield Buffer.from(preamble, "utf8");
    yield start;
    if (ended) return;
    for (;;) {
      const next = await iterator.next();
      if (next.done === true) return;
      yield Buffer.from(next.value);
    }
  }
  await pipeline(Readable.from(body()), res);
}

function replyAccessQuery(req: Request): { readonly expires: string; readonly token: string } {
  const expires = req.query.expires;
  const token = req.query.token;
  if (
    typeof expires !== "string"
    || !/^\d{10,13}$/u.test(expires)
    || typeof token !== "string"
    || !/^[A-Za-z0-9_-]{43}$/u.test(token)
  ) {
    throw new WebConsoleError("reply_part_not_found", "The reply part is unavailable.", 404);
  }
  return { expires, token };
}

function setReplyDownloadHeaders(
  res: Response,
  part: Extract<WebMessagePart, { type: "attachment" }>,
  /** Seconds this response's own capability is still good for. */
  maxAgeSeconds: number,
): void {
  const risky = /^(?:text\/(?:html|javascript|xml)|application\/(?:javascript|xhtml\+xml|xml)|image\/svg\+xml)$/iu
    .test(part.mediaType);
  res.status(200);
  res.setHeader("Content-Type", risky ? "application/octet-stream" : part.mediaType);
  if (risky) res.setHeader("X-Original-Content-Type", part.mediaType);
  res.setHeader("Content-Length", String(part.sizeBytes));
  res.setHeader("Accept-Ranges", "none");
  res.setHeader("Content-Disposition", contentDisposition(part.name, "attachment"));
  // The client refuses a part whose Content-Length disagrees with the declared
  // size, so this response must reach it byte-for-byte -- hence `no-transform`.
  //
  // Cacheable for exactly as long as the signed key in the URL is: the mint
  // quantises its expiry to a five-minute bucket, so the same picture asked for
  // twice inside one bucket is the same URL and the browser answers the second
  // read itself. `private`, because the URL is a capability and no shared cache
  // may keep it; never past the key, because the response is only servable while
  // the key is.
  res.setHeader("Cache-Control", `private, max-age=${String(maxAgeSeconds)}, no-transform`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Mono-Agent-Integrity-Id", part.integrityId);
}

function setPrivateAppHeaders(res: Response): void {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

/**
 * The proxy is framed by the console, which may itself be framed by the Chrome
 * extension's side panel. `frame-ancestors` is checked against every ancestor,
 * so it names the extension origins too; `X-Frame-Options: SAMEORIGIN` cannot
 * express that and is therefore not sent (`frame-ancestors` supersedes it).
 */
function setMcpAppProxyHeaders(res: Response, contentSecurityPolicy: string): void {
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("Content-Security-Policy", contentSecurityPolicy);
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}

function validateLocalRequest(
  configuredHost: string,
  additionalHosts: readonly string[],
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, _res, next): void => {
    try {
      const host = normalizedAuthority(req.headers.host);
      if (!isAllowedWebHostname(host.hostname, configuredHost, systemHostname(), additionalHosts)) {
        throw new WebConsoleError("untrusted_host", "This Host is not allowed for the local web console.", 421);
      }
      if (isMutation(req.method)) {
        if (req.headers["sec-fetch-site"] === "cross-site") {
          throw new WebConsoleError("cross_site_request", "Cross-site mutations are not allowed.", 403);
        }
        const rawOrigin = req.headers.origin;
        if (rawOrigin !== undefined) {
          let origin: URL;
          try {
            origin = new URL(rawOrigin);
          } catch {
            throw new WebConsoleError("invalid_origin", "Request Origin is invalid.", 403);
          }
          if ((origin.protocol !== "http:" && origin.protocol !== "https:") || origin.host.toLowerCase() !== host.authority) {
            throw new WebConsoleError("origin_mismatch", "Cross-origin mutations are not allowed.", 403);
          }
        }
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function isAllowedWebHostname(
  hostname: string,
  configuredHost: string,
  machineHostname = systemHostname(),
  additionalHosts: readonly string[] = [],
): boolean {
  const normalizedMachine = normalizeAllowedHostname(machineHostname);
  const allowedConfiguredNames = new Set<string>([
    normalizedMachine,
    `${normalizedMachine}.local`,
    ...additionalHosts.map(normalizeAllowedHostname),
  ]);
  const normalizedConfigured = configuredHost.toLowerCase().replace(/^\[|\]$/gu, "");
  if (isIP(normalizedConfigured) === 0 && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/iu.test(normalizedConfigured)) {
    allowedConfiguredNames.add(normalizedConfigured);
  }
  return isAllowedLocalHostname(hostname, allowedConfiguredNames);
}

function normalizedAuthority(value: string | undefined): { readonly authority: string; readonly hostname: string } {
  if (value === undefined || value.trim().length === 0 || /[\s/@\\]/u.test(value)) {
    throw new WebConsoleError("invalid_host", "Request Host is invalid.", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${value}`);
  } catch {
    throw new WebConsoleError("invalid_host", "Request Host is invalid.", 400);
  }
  return {
    authority: parsed.host.toLowerCase(),
    hostname: parsed.hostname.toLowerCase().replace(/\.$/u, ""),
  };
}

function isAllowedLocalHostname(hostname: string, allowedConfiguredNames: ReadonlySet<string>): boolean {
  const unwrapped = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const ipKind = isIP(unwrapped);
  if (ipKind === 4) return isPrivateIpv4(unwrapped);
  if (ipKind === 6) {
    const normalized = unwrapped.toLowerCase();
    return normalized === "::1" || normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd");
  }
  return unwrapped === "localhost"
    || unwrapped.endsWith(".localhost")
    || allowedConfiguredNames.has(unwrapped);
}

function resolveAllowedHosts(
  configured: readonly string[] | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const fromEnv = env?.MONO_AGENT_WEB_ALLOWED_HOSTS?.split(",") ?? [];
  return [...new Set([...(configured ?? []), ...fromEnv]
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map(normalizeAllowedHostname))];
}

function normalizeAllowedHostname(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (normalized.length === 0
    || normalized.includes(":")
    || !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.test(normalized)) {
    throw new WebConsoleError("invalid_allowed_host", `Invalid allowed web hostname: ${value}`, 400);
  }
  return normalized;
}

function isPrivateIpv4(value: string): boolean {
  const [first = -1, second = -1] = value.split(".").map(Number);
  return first === 0
    || first === 10
    || first === 127
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 100 && second >= 64 && second <= 127);
}

/**
 * Only the "mono-agent for Chrome" side panel may frame the console: its
 * `chrome-extension://` origins are the whole `frame-ancestors` list (no
 * `'self'`, no web origin). `X-Frame-Options` cannot allow a single origin, so
 * it is not sent; `frame-ancestors` is the framing policy.
 */
function consoleContentSecurityPolicy(frameAncestors: readonly string[]): string {
  const ancestors = frameAncestors.length === 0 ? "'none'" : frameAncestors.join(" ");
  return `default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors ${ancestors}`;
}

function securityHeaders(frameAncestors: readonly string[]): (req: Request, res: Response, next: NextFunction) => void {
  const contentSecurityPolicy = consoleContentSecurityPolicy(frameAncestors);
  return (_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", contentSecurityPolicy);
    next();
  };
}

function parseCreateThread(value: unknown): CreateWebThreadInput {
  const body = requireRecord(value);
  const context1M = optionalNullableBoolean(body.context1M, "context1M");
  const model = optionalNullableString(body.model, "model", 120);
  const effort = optionalNullableString(body.effort, "effort", 120);
  const projectId = optionalProjectId(body.projectId);
  return {
    ...(context1M === undefined ? {} : { context1M }),
    sourceId: requireString(body.sourceId, "sourceId", 256),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(projectId === undefined ? {} : { projectId }),
  };
}

/** A project name: trimmed, one line, 1-120 characters. */
function parseProjectName(value: unknown): string {
  const name = requireString(value, "name", WEB_MAX_PROJECT_NAME_CHARACTERS).trim();
  if (name.length === 0) throw invalidBody("name must be a non-empty string.");
  if (/[\r\n]/u.test(name)) throw invalidBody("name must not contain line breaks.");
  return name;
}

/** Optional project context: absent defaults to empty, present is bounded. */
function parseProjectContext(value: unknown): string {
  if (value === undefined) return "";
  return requireString(value, "context", WEB_MAX_PROJECT_CONTEXT_CHARACTERS, true);
}

function optionalProjectId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, "projectId", 512);
}

function optionalNullableProjectId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return requireString(value, "projectId", 512);
}

function parseCreateTag(value: unknown): CreateWebTagInput {
  const body = requireRecord(value);
  if (Object.keys(body).some((key) => !["sourceId", "name", "color"].includes(key))) throw invalidBody("Unknown tag field.");
  return { sourceId: requireString(body.sourceId, "sourceId", 512), name: parseTagName(body.name),
    ...(body.color === undefined ? {} : { color: parseTagColor(body.color) }) };
}

function parsePatchTag(value: unknown): PatchWebTagInput {
  const body = requireRecord(value);
  if (Object.keys(body).some((key) => !["name", "color"].includes(key))) throw invalidBody("Unknown tag field.");
  if (body.name === undefined && body.color === undefined) throw invalidBody("Provide name or color.");
  return { ...(body.name === undefined ? {} : { name: parseTagName(body.name) }),
    ...(body.color === undefined ? {} : { color: parseTagColor(body.color) }) };
}

function parseCreateProject(value: unknown): CreateWebProjectInput {
  const body = requireRecord(value);
  const unknown = Object.keys(body).filter((key) => key !== "sourceId" && key !== "name" && key !== "context" && key !== "color");
  if (unknown.length > 0) throw invalidBody(`Unknown project field: ${unknown[0]}.`);
  if (!("sourceId" in body) || !("name" in body)) {
    throw invalidBody("sourceId and name are required.");
  }
  return {
    sourceId: requireString(body.sourceId, "sourceId", 512),
    name: parseProjectName(body.name),
    ...(body.color === undefined ? {} : { color: parseProjectColor(body.color) }),
    ...(body.context === undefined ? {} : { context: parseProjectContext(body.context) }),
  };
}

function parsePatchProject(value: unknown): PatchWebProjectInput {
  const body = requireRecord(value);
  const unknown = Object.keys(body).filter((key) => key !== "name" && key !== "context" && key !== "color" && key !== "archived");
  if (unknown.length > 0) throw invalidBody(`Unknown project field: ${unknown[0]}.`);
  const archived = body.archived;
  if (archived !== undefined && typeof archived !== "boolean") throw invalidBody("archived must be boolean.");
  const name = body.name === undefined ? undefined : parseProjectName(body.name);
  const context = body.context === undefined ? undefined : parseProjectContext(body.context);
  const color = body.color === undefined ? undefined : parseProjectColor(body.color);
  if (name === undefined && context === undefined && archived === undefined && color === undefined) {
    throw invalidBody("Provide name, context, or archived.");
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(context === undefined ? {} : { context }),
    ...(color === undefined ? {} : { color }),
    ...(archived === undefined ? {} : { archived }),
  };
}

function parsePutAgentRunSettings(value: unknown): PutWebAgentRunSettingsInput {
  const body = requireRecord(value);
  if (!("model" in body) || !("effort" in body)) {
    throw invalidBody("model and effort are required and must be strings or null.");
  }
  const unknown = Object.keys(body).filter((key) => key !== "model" && key !== "effort" && key !== "context1M");
  if (unknown.length > 0) throw invalidBody(`Unknown run-defaults field: ${unknown[0]}.`);
  const context1M = optionalNullableBoolean(body.context1M, "context1M");
  const model = optionalNullableString(body.model, "model", 120);
  const effort = optionalNullableString(body.effort, "effort", 120);
  if (model === undefined || effort === undefined) {
    throw invalidBody("model and effort are required and must be strings or null.");
  }
  if (model === null && effort === null && context1M == null) {
    throw invalidBody("Choose a model or effort override, or use Revert to config.");
  }
  return { model, effort, ...(context1M === undefined ? {} : { context1M }) };
}

function parsePatchAgentRunPresets(value: unknown): PatchWebAgentRunPresetsInput {
  const body = requireRecord(value);
  const unknown = Object.keys(body).filter((key) => key !== "action" && key !== "preset");
  if (unknown.length > 0) throw invalidBody(`Unknown run-presets field: ${unknown[0]}.`);
  if (body.action !== "star" && body.action !== "unstar") throw invalidBody("action must be star or unstar.");
  const problem = runPresetProblem(body.preset);
  if (problem !== undefined) throw invalidBody(problem);
  const preset = body.preset as WebRunPreset;
  return { action: body.action, preset: { model: preset.model, effort: preset.effort, context1M: preset.context1M } };
}

function parsePatchAgent(value: unknown): PatchWebAgentInput {
  const body = requireRecord(value);
  if (typeof body.pinned !== "boolean") throw invalidBody("pinned must be boolean.");
  return { pinned: body.pinned };
}

function parseTagIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidBody("tagIds must be an array.");
  return value.map((id: unknown) => requireString(id, "tagId", 128));
}

function wakeMutationBody(value: unknown): { expectedRevision: number; fields: Record<string, unknown> } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new WebConsoleError("invalid_wake_schedule", "Expected a schedule mutation object.", 400);
  }
  const { expectedRevision, ...fields } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) {
    throw new WebConsoleError("invalid_wake_schedule", "expectedRevision: Enter the current schedule revision.", 400);
  }
  return { expectedRevision: expectedRevision as number, fields };
}

function parsePatchThread(value: unknown): PatchWebThreadInput {
  const body = requireRecord(value);
  const context1M = optionalNullableBoolean(body.context1M, "context1M");
  const title = optionalString(body.title, "title", 120);
  const model = optionalNullableString(body.model, "model", 120);
  const effort = optionalNullableString(body.effort, "effort", 120);
  const archived = body.archived;
  if (archived !== undefined && typeof archived !== "boolean") throw invalidBody("archived must be boolean.");
  const ifRunConfigUnset = body.ifRunConfigUnset;
  if (ifRunConfigUnset !== undefined && typeof ifRunConfigUnset !== "boolean") {
    throw invalidBody("ifRunConfigUnset must be boolean.");
  }
  const tagIds = body.tagIds === undefined ? undefined : parseTagIds(body.tagIds);
  const projectId = optionalNullableProjectId(body.projectId);
  if ((projectId !== undefined || tagIds !== undefined) && ifRunConfigUnset === true) {
    throw invalidBody("projectId and tagIds cannot be combined with ifRunConfigUnset.");
  }
  if (title === undefined && archived === undefined && model === undefined && effort === undefined && context1M === undefined
    && projectId === undefined && tagIds === undefined) {
    throw invalidBody("Provide title, archived, model, or effort.");
  }
  return {
    ...(context1M === undefined ? {} : { context1M }),
    ...(title === undefined ? {} : { title }),
    ...(archived === undefined ? {} : { archived }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(tagIds === undefined ? {} : { tagIds }),
    ...(ifRunConfigUnset === undefined ? {} : { ifRunConfigUnset }),
  };
}

/** Exact: at least one capability, each `auto` or `off`. */
function parseAgentEntryRequest(value: unknown): WebAgentEntryRequest {
  const body = requireRecord(value);
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some(key => key !== "browser" && key !== "computer")
    || keys.some(key => body[key] !== "auto" && body[key] !== "off" && !(key === "browser" && body[key] === "auto-with-chrome"))) {
    throw invalidBody("Expected auto or off for browser and/or computer, or auto-with-chrome for browser.");
  }
  return { ...(body.browser === undefined ? {} : { browser: body.browser as "auto" | "auto-with-chrome" | "off" }),
    ...(body.computer === undefined ? {} : { computer: body.computer as "auto" | "off" }) };
}

function rejectBrowserFields(body: Record<string, unknown>): void {
  if (["browser", "browserMode", "browserIntent", "sharedBrowser", "dispatchId", "computerUse", "agentEntry"].some(key => Object.hasOwn(body, key))) {
    throw invalidBody("Browser mode and Use Computer require a composer submission.");
  }
}

function parseTurn(value: unknown): StartWebTurnInput {
  const body = requireRecord(value);
  rejectBrowserFields(body);
  if (body.inheritRunSettings !== undefined && typeof body.inheritRunSettings !== "boolean") throw invalidBody("inheritRunSettings must be boolean.");
  const context1M = optionalNullableBoolean(body.context1M, "context1M");
  const text = body.text === undefined
    ? undefined
    : requireString(body.text, "text", WEB_MAX_TURN_TEXT_CHARACTERS, true);
  const quoteBody = body.quote === undefined ? undefined : requireRecord(body.quote);
  const quote = quoteBody === undefined
    ? undefined
    : {
        text: requireString(
          quoteBody.text,
          "quote.text",
          WEB_MAX_TURN_TEXT_CHARACTERS,
        ),
        messageId: requireString(quoteBody.messageId, "quote.messageId", 256),
      };
  const attachmentIds = body.attachmentIds;
  if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || !attachmentIds.every((id) => typeof id === "string" && id.length > 0))) {
    throw invalidBody("attachmentIds must be an array of ids.");
  }
  const model = optionalString(body.model, "model", 512);
  const effort = optionalString(body.effort, "effort", 128);
  return {
    ...(body.inheritRunSettings === undefined ? {} : { inheritRunSettings: body.inheritRunSettings as boolean }),
    ...(context1M === undefined ? {} : { context1M }),
    ...(text === undefined ? {} : { text }),
    ...(quote === undefined ? {} : { quote }),
    ...(attachmentIds === undefined ? {} : { attachmentIds }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
  };
}

function parseSubmission(value: unknown): StartWebSubmissionInput {
  const body = requireRecord(value);
  const submissionId = parseSubmissionId(body.submissionId);
  return { ...parseTurn(body), submissionId };
}

function parseSubmissionId(value: unknown): string {
  const submissionId = requireString(value, "submissionId", 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(submissionId)) {
    throw invalidBody("submissionId must be a canonical UUID.");
  }
  return submissionId.toLowerCase();
}

function parseCronReply(value: unknown): { readonly operationId: string; readonly snapshotKind: "summary" | "detail" } {
  const body = requireRecord(value);
  if (Object.keys(body).sort().join("\0") !== ["operationId", "snapshotKind"].join("\0")) {
    throw invalidBody("Cron Reply requires only operationId and snapshotKind.");
  }
  const operationId = parseSubmissionId(body.operationId);
  if (body.snapshotKind !== "summary" && body.snapshotKind !== "detail") {
    throw invalidBody("snapshotKind must be summary or detail.");
  }
  return { operationId, snapshotKind: body.snapshotKind };
}

function parseLiveInput(value: unknown): StartWebLiveInputInput {
  const body = requireRecord(value);
  rejectBrowserFields(body);
  return {
    text: requireString(body.text, "text", AGENT_LIVE_INPUT_MAX_CHARACTERS),
  };
}

function parseCreateUpload(value: unknown): CreateWebUploadInput {
  const body = requireRecord(value);
  const sizeBytes = body.sizeBytes;
  if (sizeBytes !== undefined && (!Number.isSafeInteger(sizeBytes) || (sizeBytes as number) < 0)) {
    throw invalidBody("sizeBytes must be a non-negative integer.");
  }
  return {
    name: requireString(body.name, "name", 1_024),
    contentType: body.contentType == null || (typeof body.contentType === "string" && !body.contentType.trim())
      ? "application/octet-stream" : requireString(body.contentType, "contentType", 256),
    ...(sizeBytes === undefined ? {} : { sizeBytes: sizeBytes as number }),
  };
}

function parsePushSubscription(value: unknown): {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly expirationTime?: number;
  readonly previousSubscriptionId?: string;
  readonly previousEndpoint?: string;
} {
  const body = requireRecord(value);
  const keys = requireRecord(body.keys);
  const expirationTime = body.expirationTime;
  if (expirationTime !== undefined && expirationTime !== null && !Number.isSafeInteger(expirationTime)) {
    throw invalidBody("expirationTime must be an integer timestamp or null.");
  }
  if (body.previousSubscriptionId !== undefined && body.previousEndpoint !== undefined) {
    throw invalidBody("previousSubscriptionId and previousEndpoint are mutually exclusive.");
  }
  return {
    endpoint: requireString(body.endpoint, "endpoint", 2_048),
    p256dh: requireString(keys.p256dh, "keys.p256dh", 256),
    auth: requireString(keys.auth, "keys.auth", 256),
    ...(expirationTime === undefined || expirationTime === null ? {} : { expirationTime: expirationTime as number }),
    ...(body.previousSubscriptionId === undefined
      ? {}
      : { previousSubscriptionId: requireString(body.previousSubscriptionId, "previousSubscriptionId", 256) }),
    ...(body.previousEndpoint === undefined
      ? {}
      : { previousEndpoint: requireString(body.previousEndpoint, "previousEndpoint", 2_048) }),
  };
}

function exactRequestOrigin(req: Request): string {
  const claimedOrigin = req.headers["x-mono-agent-web-origin"];
  if (claimedOrigin !== undefined && typeof claimedOrigin !== "string") {
    throw new WebConsoleError("invalid_origin", "Request Origin is invalid.", 403);
  }
  const rawOrigin = req.headers.origin ?? claimedOrigin;
  if (rawOrigin === undefined) {
    throw new WebConsoleError("origin_required", "This request requires an exact console origin.", 403);
  }
  const origin = validateExactOrigin(req, rawOrigin);
  if (req.headers.origin !== undefined && claimedOrigin !== undefined
    && validateExactOrigin(req, claimedOrigin) !== origin) {
    throw new WebConsoleError("origin_mismatch", "The request must come from this exact console origin.", 403);
  }
  return origin;
}

function validateExactOrigin(req: Request, rawOrigin: string): string {
  let origin: URL;
  try {
    origin = new URL(rawOrigin);
  } catch {
    throw new WebConsoleError("invalid_origin", "Request Origin is invalid.", 403);
  }
  const host = normalizedAuthority(req.headers.host);
  if ((origin.protocol !== "http:" && origin.protocol !== "https:") || origin.host.toLowerCase() !== host.authority
    || origin.username !== "" || origin.password !== "" || origin.pathname !== "/" || origin.search !== "" || origin.hash !== "") {
    throw new WebConsoleError("origin_mismatch", "The request must come from this exact console origin.", 403);
  }
  return origin.origin;
}

function sameOriginRead(req: Request): void {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site" || site === "same-site") {
    throw new WebConsoleError("cross_site_request", "Cross-origin push subscription reads are not allowed.", 403);
  }
  const claimedOrigin = req.headers["x-mono-agent-web-origin"];
  if (typeof claimedOrigin !== "string") {
    throw new WebConsoleError("origin_required", "Push subscription reads require the exact console origin.", 403);
  }
  validateExactOrigin(req, claimedOrigin);
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidBody("JSON body must be an object.");
  return value as Record<string, unknown>;
}

function assertProviderAuthBody(value: unknown): void {
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  } catch {
    throw invalidBody("Provider authentication body must be JSON.");
  }
  if (bytes > MAX_PROVIDER_AUTH_BODY_BYTES) {
    throw new WebConsoleError(
      "provider_auth_too_large",
      "Provider authentication body is too large.",
      413,
    );
  }
}

interface SseWritableTarget {
  readonly writableEnded: boolean;
  write(frame: string): boolean;
  once(event: "drain", listener: () => void): unknown;
  removeListener(event: "drain", listener: () => void): unknown;
}

export interface BoundedSseWriter {
  /** False means the stream was closed and its subscriber must be removed. */
  write(frame: string): boolean;
  /** Heartbeats carry no state and may be skipped while real frames are queued. */
  writeHeartbeat(frame: string): boolean;
  close(): void;
}

/**
 * Preserve event order across ordinary Node writable backpressure.
 *
 * `write() === false` means the frame WAS accepted but the writable crossed its
 * high-water mark. Ending there unnecessarily tore down a healthy console after
 * any single large frame. Queue later
 * frames behind `drain` instead. The queue is strictly bounded; crossing either
 * bound or the drain deadline closes the stream, which makes EventSource
 * reconnect and perform the normal gap repair rather than looking live while a
 * delta was silently dropped.
 */
export function createBoundedSseWriter(options: {
  readonly target: SseWritableTarget;
  readonly onTerminal: () => void;
  readonly onFailure?: (error: unknown) => void;
  readonly maxQueuedFrames?: number;
  readonly maxQueuedBytes?: number;
  readonly drainTimeoutMs?: number;
}): BoundedSseWriter {
  const maxQueuedFrames = options.maxQueuedFrames ?? MAX_SSE_QUEUED_FRAMES;
  const maxQueuedBytes = options.maxQueuedBytes ?? MAX_SSE_QUEUED_BYTES;
  const drainTimeoutMs = options.drainTimeoutMs ?? SSE_DRAIN_TIMEOUT_MS;
  const queued: string[] = [];
  let queuedBytes = 0;
  let backpressured = false;
  let drainListening = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const disarmDrain = (): void => {
    if (drainListening) options.target.removeListener("drain", onDrain);
    drainListening = false;
    if (drainTimer !== undefined) clearTimeout(drainTimer);
    drainTimer = undefined;
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    disarmDrain();
    queued.length = 0;
    queuedBytes = 0;
  };
  const terminate = (error: unknown): false => {
    if (closed) return false;
    options.onFailure?.(error);
    close();
    options.onTerminal();
    return false;
  };
  const armDrain = (): void => {
    backpressured = true;
    if (!drainListening) {
      drainListening = true;
      options.target.once("drain", onDrain);
    }
    if (drainTimer === undefined) {
      drainTimer = setTimeout(() => {
        terminate(new Error("Web console event stream backpressure did not drain in time."));
      }, drainTimeoutMs);
      drainTimer.unref();
    }
  };
  const writeTarget = (frame: string): boolean => {
    try {
      if (!options.target.write(frame)) armDrain();
      return true;
    } catch (error) {
      return terminate(error);
    }
  };
  function onDrain(): void {
    drainListening = false;
    if (drainTimer !== undefined) clearTimeout(drainTimer);
    drainTimer = undefined;
    if (closed) return;
    backpressured = false;
    while (queued.length > 0) {
      const frame = queued.shift()!;
      queuedBytes -= Buffer.byteLength(frame, "utf8");
      if (!writeTarget(frame) || backpressured) return;
    }
  }
  const write = (frame: string): boolean => {
    if (closed) return false;
    if (options.target.writableEnded) {
      return terminate(new Error("Web console event stream ended before its queued frame was written."));
    }
    if (!backpressured) return writeTarget(frame);
    const bytes = Buffer.byteLength(frame, "utf8");
    if (queued.length >= maxQueuedFrames || queuedBytes + bytes > maxQueuedBytes) {
      return terminate(new Error("Web console event stream exceeded its bounded backpressure queue."));
    }
    queued.push(frame);
    queuedBytes += bytes;
    return true;
  };

  return {
    write,
    writeHeartbeat: (frame) => backpressured ? !closed : write(frame),
    close,
  };
}

/**
 * One connection's view of the event stream: which frames it is served, and in
 * what form.
 *
 * A console names the conversation it is looking at with `?thread=`. It is
 * served EVERYTHING about that conversation unthrottled -- `message.delta`
 * frames carrying what each write changed, and the `message.changed` hints the
 * delta path emits when it declines (a delta bigger than the message, a
 * reconciliation that describes nothing), because both are things it must act
 * on. Anything about any OTHER conversation is reduced to a
 * `message.changed { messageId, updatedAt }` and rate-limited to one per
 * conversation per {@link DELTA_HINT_INTERVAL_MS}, dropped rather than queued:
 * a console is not rendering it.
 *
 * A console that named NO conversation is not telling this stream which
 * conversation it is looking at, so it keeps every reconciliation hint and is
 * rate-limited only on what the delta path produces -- downgraded deltas and
 * the declines above -- which is the write-rate traffic the limit exists for. A
 * turn's `thread.changed` still follows every finish unthrottled, so a dropped
 * frame never leaves a settled conversation stale.
 *
 * Every other event type passes through untouched. `Last-Event-ID` is ignored
 * and nothing is replayed: this is state invalidation, not a log. A
 * reconnecting console bootstraps, and `ready` means resync the conversation it
 * has open.
 *
 * Lives outside the route because neither of the two things that matter is
 * observable through an HTTP fixture: the rate limit is a clock decision, and a
 * frame this connection cannot serialize or write must CLOSE it rather than
 * leave a socket that reads live and receives nothing.
 */
export function createWebEventDispatch(options: {
  /** The conversation this connection named, if it named one. */
  readonly subscribed?: string;
  readonly write: (event: WebEvent) => boolean;
  readonly close: () => void;
  readonly onFailure?: (error: unknown) => void;
  readonly now?: () => number;
}): (event: WebEvent) => boolean {
  const { subscribed, write, close, onFailure } = options;
  const now = options.now ?? ((): number => Date.now());
  // Per connection, and cleared with it: what one console has already been told
  // about is no reason to keep another quiet.
  const hintedAt = new Map<string, number>();
  /** How many frames this connection has minted an id for. */
  let downgrades = 0;

  const hint = (event: WebEvent, payload: WebMessageChangedPayload): boolean => {
    const downgraded = event.type !== "message.changed" || payload.deltaDeclined === true;
    if (downgraded) downgrades += 1;
    return write({
      ...event,
      // A frame this layer rewrote is a DIFFERENT frame -- another type, another
      // payload -- and `id:` is what names one on the wire. Sending it under the
      // source event's id had one id naming two frames, which a console that
      // deduplicates by id would read as one. Derived from the source so it
      // stays traceable, and unique per connection because that is the scope the
      // id is read in.
      ...(downgraded ? { id: `${event.id}#${String(downgrades)}` } : {}),
      type: "message.changed",
      // `deltaDeclined` is this layer's own signal and stops here.
      payload: { messageId: payload.messageId, updatedAt: payload.updatedAt },
    });
  };

  const rateLimited = (event: WebEvent, payload: WebMessageChangedPayload): boolean => {
    const key = event.threadId ?? "";
    const at = now();
    const last = hintedAt.get(key);
    // Dropped, not queued: a hint says only that the message moved, so the one
    // that was suppressed is answered by the one that follows it.
    if (last !== undefined && at - last < DELTA_HINT_INTERVAL_MS) return true;
    // Delete before set, so insertion order IS recency order and the eviction
    // below drops the conversation this connection heard about longest ago.
    hintedAt.delete(key);
    hintedAt.set(key, at);
    while (hintedAt.size > MAX_THROTTLED_CONVERSATIONS) {
      const oldest = hintedAt.keys().next();
      if (oldest.done === true) break;
      hintedAt.delete(oldest.value);
    }
    return hint(event, payload);
  };

  return (event: WebEvent): boolean => {
    try {
      if (event.type !== "message.delta" && event.type !== "message.changed") return write(event);
      const own = event.threadId !== undefined && event.threadId === subscribed;
      if (event.type === "message.delta") {
        const delta = requireMessageDelta(event.payload);
        return own ? write(event) : rateLimited(event, delta);
      }
      const payload = requireMessageChanged(event.payload);
      if (own) return hint(event, payload);
      if (subscribed === undefined && payload.deltaDeclined !== true) return hint(event, payload);
      return rateLimited(event, payload);
    } catch (error) {
      // A frame this connection cannot make sense of is a server bug, and the
      // honest answer is to end the stream so the console reconnects and
      // bootstraps -- never to drop the frame and keep a live-looking socket.
      onFailure?.(error);
      close();
      return false;
    }
  };
}

function requireMessageDelta(payload: unknown): WebMessageDelta {
  const delta = payload as Partial<WebMessageDelta> | null | undefined;
  if (delta === null || delta === undefined || typeof delta !== "object"
    || typeof delta.messageId !== "string"
    || typeof delta.updatedAt !== "string"
    || typeof delta.baseSeq !== "number"
    || typeof delta.seq !== "number"
    || !Array.isArray(delta.ops)) {
    throw new TypeError("A message.delta event carried no delta.");
  }
  return delta as WebMessageDelta;
}

function requireMessageChanged(payload: unknown): WebMessageChangedPayload {
  const changed = payload as Partial<WebMessageChangedPayload> | null | undefined;
  if (changed === null || changed === undefined || typeof changed !== "object"
    || typeof changed.messageId !== "string"
    || typeof changed.updatedAt !== "string") {
    throw new TypeError("A message.changed event named no message.");
  }
  return changed as WebMessageChangedPayload;
}

function requiredQueryString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new WebConsoleError("invalid_page", `${field} is required.`, 400);
  }
  return value;
}

/**
 * A search box is typed into and cleared, so an empty or absent `q` is an
 * ordinary state answered with an empty page — not the invalid cursor that
 * `optionalQueryString` would report it as.
 */
function optionalSearchQuery(value: unknown, max: number): string {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > max) {
    throw new WebConsoleError(
      "invalid_page",
      `q must be a string of at most ${String(max)} characters.`,
      400,
    );
  }
  return value;
}

/**
 * The conversation a console subscribes its event stream to.
 *
 * Its own code, not the pagination one: an invalid `?thread=` is a bad
 * subscription, and answering it with "Pagination cursor is invalid." sent a
 * console looking for a cursor it never sent.
 */
function optionalThreadSubscription(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw invalidSubscription();
  }
  // The TRIMMED id is the subject of every rule here: it is what the dispatch
  // compares against `event.threadId`, so it is what the length must bound and
  // what is returned. Returning the padded string matched nothing and served
  // hints for the conversation on screen.
  const named = value.trim();
  // Blank is refused rather than read as "no subscription": `?thread=` and
  // `?thread=%20` are a console asking for a conversation and getting one it
  // never named, which would look like the delta stream had simply stopped.
  if (named.length === 0 || named.length > MAX_SUBSCRIPTION_LENGTH) throw invalidSubscription();
  return named;
}

function invalidSubscription(): WebConsoleError {
  return new WebConsoleError(
    "invalid_subscription",
    `thread must name one conversation, in at most ${String(MAX_SUBSCRIPTION_LENGTH)} characters.`,
    400,
  );
}

function optionalQueryString(value: unknown, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new WebConsoleError("invalid_page", "Pagination cursor is invalid.", 400);
  }
  return value;
}

/** `true`/`false`, or `undefined` for a query that said neither. */
function optionalArchivedQuery(value: unknown): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === undefined) return undefined;
  throw new WebConsoleError("invalid_page", "archived must be true or false.", 400);
}

/** Absent preserves the mixed listing older clients requested. */
function optionalThreadListScope(value: unknown): WebThreadListScope {
  if (value === undefined || value === "all") return "all";
  if (value === "chats") return "chats";
  throw new WebConsoleError("invalid_page", "scope must be all or chats.", 400);
}

function optionalEmptyOnlyQuery(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === "true") return true;
  throw new WebConsoleError("invalid_delete", "emptyOnly must be true when provided.", 400);
}

/**
 * `?full=1` (or `full=true`) turns the transcript diet off for one read: no
 * truncated tool payloads, no stripped telemetry. Anything else, including an
 * absent parameter, keeps the shaped transcript.
 *
 * It changes the SHAPE of the messages a read answers with, never how many: a
 * full conversation read still answers with one page and the rest still comes
 * from `messagesNextCursor` (or an explicit `limit`).
 */
function fullTranscriptQuery(value: unknown): WebTranscriptShape {
  return value === "1" || value === "true" ? { full: true } : {};
}

function boundedQueryLimit(value: unknown, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/u.test(value)) {
    throw new WebConsoleError("invalid_page", "Pagination limit is invalid.", 400);
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new WebConsoleError("invalid_page", `Pagination limit must be 1-${String(maximum)}.`, 400);
  }
  return limit;
}

function parseCronAction(value: unknown): {
  readonly idempotencyKey: string;
  readonly confirmationToken?: string;
} {
  const body = requireRecord(value);
  const idempotencyKey = requireString(body.idempotencyKey, "idempotencyKey", 256);
  const confirmationToken = optionalString(body.confirmationToken, "confirmationToken", 1_024);
  return { idempotencyKey, ...(confirmationToken === undefined ? {} : { confirmationToken }) };
}

function requireString(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && value.trim().length === 0)) {
    throw invalidBody(`${field} must be a${allowEmpty ? "" : " non-empty"} string of at most ${max} characters.`);
  }
  return value;
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  return value === undefined ? undefined : requireString(value, field, max);
}

/** Optional override field: absent (`undefined`), cleared (`null`), or a bounded string. */
function optionalNullableString(value: unknown, field: string, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return requireString(value, field, max);
}

function invalidBody(message: string): WebConsoleError {
  return new WebConsoleError("invalid_request", message, 400);
}

function pathParam(value: string | readonly string[] | undefined): string {
  const id = Array.isArray(value) ? value[0] : value;
  if (typeof id !== "string" || id.length === 0 || id.length > 512) throw invalidBody("Path id is invalid.");
  return id;
}

function parseContentLength(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value)) throw invalidBody("Content-Length is invalid.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw invalidBody("Content-Length is invalid.");
  return parsed;
}

function contentDisposition(name: string, disposition: "inline" | "attachment"): string {
  const ascii = name.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_").slice(0, 150) || "attachment";
  const encoded = encodeURIComponent(name).replace(/[!'()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function formatSse(event: WebEvent): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(browserCostWire(event))}\n\n`;
}

function isMutation(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function normalizePort(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 65_535) throw new WebConsoleError("invalid_port", "Web port must be an integer from 0 to 65535.", 400);
  return value;
}

/** Whether a `thread.changed` payload ends the conversation for shared Chrome, or shows it live again. */
function sharedBrowserThreadEnd(payload: unknown): "archived" | "deleted" | "live" | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  if ((payload as { removed?: unknown }).removed === true) return "deleted";
  const thread = (payload as { thread?: { archivedAt?: unknown } }).thread;
  if (thread === undefined) return undefined;
  return typeof thread.archivedAt === "string" ? "archived" : thread.archivedAt === null ? "live" : undefined;
}

function defaultStaticDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../webapp/dist");
}

function optionalNullableBoolean(value: unknown, name: string): boolean | null | undefined {
  if (value === undefined || value === null || typeof value === "boolean") return value;
  throw invalidBody(`${name} must be boolean or null.`);
}

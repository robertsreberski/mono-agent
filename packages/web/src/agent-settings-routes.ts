import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import {
  AgentSettingsError, SETTINGS_V2_REQUEST_BYTES, SETTINGS_V2_RESPONSE_BYTES, parseSettingsV2Group, parseSettingsV2Groups, parseSettingsV2PreviewInput, parseSettingsV2SaveInput,
  AGENT_SETTINGS_ERRORS, AGENT_SETTINGS_REQUEST_BYTES, AGENT_SETTINGS_RESPONSE_BYTES,
  SETTINGS_V2_CRON_HEADER, settingsV2CronNegotiated, SETTINGS_V2_FIELDS, SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER, settingsV2WatchdogView, type SettingsV2Group,
  SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER, settingsV2SubagentAllModelsNegotiated,
  SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER, settingsV2SubagentAgentDefaultNegotiated,
  SETTINGS_V2_TRIGGER_FOLDERS_HEADER, SETTINGS_V2_ENDPOINTS_HEADER, settingsV2EndpointsNegotiated, SETTINGS_V2_HELPERS_HEADER, settingsV2HelpersNegotiated, SETTINGS_V2_ANTIGRAVITY_HEADER, settingsV2AntigravityNegotiated, parseSettingsV2AntigravityModelsInput,
  isAgentSettingsOperationId, parseAgentSettingsPreviewInput, parseAgentSettingsSaveInput, type AgentSettingsErrorCode,
} from "@mono-agent/channel-operator/client";
import type { WebService } from "./service.js";
import { WebConsoleError } from "./errors.js";

/** This isolated exact-origin registrar must run before general body parsing. */
export function registerAgentSettingsRoutes(app: Express, service: WebService, active: Set<Promise<unknown>>, exactRequestOrigin: (req: Request) => unknown): void {
  const path = "/api/v1/agents/:id/agent-settings";
  const fail = (res: Response, code: AgentSettingsErrorCode, status: number = AGENT_SETTINGS_ERRORS[code][0]): void => {
    res.status(status).json({ error: { code, message: AGENT_SETTINGS_ERRORS[code][1] } });
  };
  app.use(path, (req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (Object.keys(req.query).length || typeof req.params.id !== "string" || req.params.id.length === 0 || req.params.id.length > 512) fail(res, "agent_settings_invalid");
    else next();
  });
  const read = (operation: "read" | "preview" | "save") => (req: Request, res: Response): void => {
    let input;
    try { input = operation === "read" ? undefined : operation === "preview" ? parseAgentSettingsPreviewInput(req.body) : parseAgentSettingsSaveInput(req.body); }
    catch { fail(res, "agent_settings_invalid"); return; }
    finally { req.body = undefined; }
    const work = service.agentSettings(req.params.id as string, operation, input);
    active.add(work);
    void work.then((result) => {
      const body = JSON.stringify(result);
      if (Buffer.byteLength(body) > AGENT_SETTINGS_RESPONSE_BYTES) throw new Error("Response exceeds limit");
      res.type("application/json").send(body);
    }).catch((error: unknown) => {
      if (error instanceof WebConsoleError && error.code === "agent_not_found") { fail(res, "agent_settings_unavailable", 404); return; }
      if (error instanceof WebConsoleError && Object.hasOwn(AGENT_SETTINGS_ERRORS, error.code)) {
        fail(res, error.code as AgentSettingsErrorCode, error.status); return;
      }
      fail(res, operation === "save" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable");
    }).finally(() => active.delete(work));
  };
  const encoding = (req: Request, res: Response, next: NextFunction) => {
    if (!req.is("application/json") || ![undefined, "identity"].includes(req.headers["content-encoding"])) fail(res, "agent_settings_invalid", 415);
    else next();
  };
  const parseBody = (limit: number) => express.json({ limit, inflate: false, strict: true,
    verify: (_req, _res, bytes, encoding) => {
      const text = bytes.toString("utf8");
      if (encoding !== "utf-8" || !Buffer.from(text).equals(bytes)) throw new Error("Invalid request");
      JSON.parse(text);
      if (findDuplicateJsonKeyPaths(text).length) throw new Error("Invalid request");
    },
  });
  const parser = parseBody(AGENT_SETTINGS_REQUEST_BYTES);
  const parserV2 = parseBody(SETTINGS_V2_REQUEST_BYTES);
  const parserError = (error: unknown, req: Request, res: Response, _next: NextFunction) => {
    req.body = undefined;
    fail(res, "agent_settings_invalid", (error as { status?: number })?.status === 413 ? 413 : 400);
  };
  app.get("/api/v1/agents/:id/agent-settings", (req, res) => {
    try { exactRequestOrigin(req); } catch { fail(res, "agent_settings_invalid", 403); return; }
    read("read")(req, res);
  });
  app.post("/api/v1/agents/:id/agent-settings/preview", (req: Request, res: Response, next: NextFunction) => {
    try { exactRequestOrigin(req); } catch { fail(res, "agent_settings_invalid", 403); return; }
    next();
  }, encoding, parser, read("preview"), parserError);
  app.post("/api/v1/agents/:id/agent-settings/save", (req: Request, res: Response, next: NextFunction) => {
    try { exactRequestOrigin(req); } catch { fail(res, "agent_settings_invalid", 403); return; }
    next();
  }, encoding, parser, read("save"), parserError);
  const exact = (check: (req: Request) => unknown) => (req: Request, res: Response, next: NextFunction) => {
    try { check(req); } catch { fail(res, "agent_settings_invalid", 403); return; }
    next();
  };
  const compound = (run: (source: string, req: Request) => Promise<unknown>, v2 = false) => (req: Request, res: Response) => {
    const work = Promise.resolve().then(() => run(req.params.id as string, req));
    active.add(work);
    void work.then((result) => {
      const body = JSON.stringify(result);
      if (Buffer.byteLength(body) > (v2 ? SETTINGS_V2_RESPONSE_BYTES : AGENT_SETTINGS_RESPONSE_BYTES)) {
        if (v2) throw new AgentSettingsError("agent_settings_response_too_large");
        throw new Error("Response exceeds limit");
      }
      if (!res.destroyed) res.type("application/json").send(body);
    }).catch((error: unknown) => {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof AgentSettingsError) fail(res, error.code);
      else if (error instanceof WebConsoleError && Object.hasOwn(AGENT_SETTINGS_ERRORS, error.code)) fail(res, error.code as AgentSettingsErrorCode, error.status);
      else fail(res, req.method === "POST" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable");
    }).finally(() => { req.body = undefined; active.delete(work); });
  };
  const invalid = () => { throw new WebConsoleError("agent_settings_invalid", "Invalid agent settings request.", 400); };
  const requireId = (id: unknown) => isAgentSettingsOperationId(id) ? id : invalid();
  const strictBody = (body: unknown, keys: readonly string[]) => {
    if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !keys.includes(key))) return invalid();
    return body as Record<string, unknown>;
  };
  app.get("/api/v1/agents/:id/agent-settings/local-providers", exact((req) => exactRequestOrigin(req)), compound((source) => service.detectLocalProviders(source)));
  app.get("/api/v1/agents/:id/agent-settings/eligibility", exact((req) => exactRequestOrigin(req)), compound((source) => service.managedSettingsEligibility(source)));
  app.get("/api/v1/agents/:id/agent-settings/operations", exact((req) => exactRequestOrigin(req)), compound((source) => service.managedSettingsStatus(source)));
  app.get("/api/v1/agents/:id/agent-settings/operations/:operationId", exact((req) => exactRequestOrigin(req)), compound((source, req) => service.managedSettingsStatus(source, requireId(req.params.operationId))));
  app.post("/api/v1/agents/:id/agent-settings/save-and-restart", exact((req) => exactRequestOrigin(req)), encoding, parser, compound(async (source, req) => {
    const { revision, expiresAt, ...save } = strictBody(req.body, ["version", "process", "confirmed", "receipt", "revision", "expiresAt"]);
    if (typeof revision !== "string" || !/^[a-f0-9]{64}$/u.test(revision) || typeof expiresAt !== "string" || expiresAt.length !== 24
      || !Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt) return invalid();
    let input;
    try { input = parseAgentSettingsSaveInput(save); } catch { return invalid(); }
    req.body = undefined;
    return await service.managedSettingsSave(source, { ...input, revision, expiresAt });
  }), parserError);
  app.post("/api/v1/agents/:id/agent-settings/operations/:operationId/restore-preview", exact((req) => exactRequestOrigin(req)), encoding, parser, compound(async (source, req) => {
    strictBody(req.body, []);
    return await service.managedSettingsRestoreReview(source, requireId(req.params.operationId));
  }), parserError);
  app.post("/api/v1/agents/:id/agent-settings/operations/:operationId/restore", exact((req) => exactRequestOrigin(req)), encoding, parser, compound(async (source, req) => {
    const { receipt, confirmed } = strictBody(req.body, ["receipt", "confirmed"]);
    if (confirmed !== true || typeof receipt !== "string" || !/^\d{13}\.[a-f0-9]{64}$/u.test(receipt)) return invalid();
    req.body = undefined;
    return await service.managedSettingsRestore(source, requireId(req.params.operationId), receipt);
  }), parserError);
  const parseErrorV2 = (error: unknown, req: Request, res: Response, _next: NextFunction) => {
    req.body = undefined;
    fail(res, (error as { status?: number })?.status === 413 ? "agent_settings_request_too_large" : "agent_settings_invalid");
  };
  const watchdogClaim = (req: Request, res: Response, next: NextFunction) => {
    res.vary(SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER); res.vary(SETTINGS_V2_CRON_HEADER); res.vary(SETTINGS_V2_ENDPOINTS_HEADER); res.vary(SETTINGS_V2_TRIGGER_FOLDERS_HEADER); res.vary(SETTINGS_V2_HELPERS_HEADER); res.vary(SETTINGS_V2_ANTIGRAVITY_HEADER); res.vary(SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER); res.vary(SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER); next();
  };
  const wantsWatchdog = (req: Request) => req.get(SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER) === "1";
  // Scheduled jobs reach only consoles that opted in. Older consoles keep the
  // earlier groups and get the generic disclosure for Cron changes in Undo.
  const wantsCron = (req: Request) => settingsV2CronNegotiated(req.get(SETTINGS_V2_CRON_HEADER));
  const unsupported = () => { throw new WebConsoleError("agent_settings_unsupported", AGENT_SETTINGS_ERRORS.agent_settings_unsupported[1], AGENT_SETTINGS_ERRORS.agent_settings_unsupported[0]); };
  // Webhook endpoints likewise, under their own header.
  const wantsEndpoints = (req: Request) => settingsV2EndpointsNegotiated(req.get(SETTINGS_V2_ENDPOINTS_HEADER));
  const wantsFolders = (req: Request) => req.get(SETTINGS_V2_TRIGGER_FOLDERS_HEADER) === "1";
  // Helpers is negotiated per browser request: a cached earlier bundle must not see it.
  const wantsHelpers = (req: Request) => settingsV2HelpersNegotiated(req.get(SETTINGS_V2_HELPERS_HEADER));
  // Antigravity CLI profile cells likewise: an earlier bundle sees such profiles as opaque.
  const wantsAntigravity = (req: Request) => settingsV2AntigravityNegotiated(req.get(SETTINGS_V2_ANTIGRAVITY_HEADER));
  const wantsAllModels = (req: Request) => settingsV2SubagentAllModelsNegotiated(req.get(SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER), wantsHelpers(req), wantsAntigravity(req));
  const wantsAgentDefault = (req: Request) => settingsV2SubagentAgentDefaultNegotiated(req.get(SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER), wantsAllModels(req));
  const hidden = (req: Request, group: SettingsV2Group) => group === "cron" && !wantsCron(req) || group === "webhook-endpoints" && !wantsEndpoints(req) || group === "trigger-folders" && !wantsFolders(req)
    || group === "helpers" && !wantsHelpers(req);
  const scope = (req: Request, groups: readonly SettingsV2Group[]) => groups.filter((group) => !hidden(req, group));
  app.get("/api/v1/agents/:id/agent-settings/v2/:group", exact((req) => exactRequestOrigin(req)), watchdogClaim, compound(async (source, req) => {
    const group = parseSettingsV2Group(req.params.group);
    if (hidden(req, group)) return unsupported();
    const view = await (wantsAgentDefault(req) ? service.settingsV2(source, "read", group, wantsFolders(req), true, true, true, true)
      : wantsAllModels(req) ? service.settingsV2(source, "read", group, wantsFolders(req), true, true, true)
      : wantsAntigravity(req) ? service.settingsV2(source, "read", group, wantsFolders(req), wantsHelpers(req), true)
      : wantsHelpers(req) ? service.settingsV2(source, "read", group, wantsFolders(req), true)
      : wantsFolders(req) ? service.settingsV2(source, "read", group, true) : service.settingsV2(source, "read", group));
    return "group" in view ? settingsV2WatchdogView(view, wantsWatchdog(req)) : view;
  }, true));
  app.post("/api/v1/agents/:id/agent-settings/v2/preview", exact((req) => exactRequestOrigin(req)), encoding, parserV2, watchdogClaim, compound(async (source, req) => {
    const parsed = parseSettingsV2PreviewInput(req.body, { subagentAllModels: wantsAllModels(req), subagentAgentDefault: wantsAgentDefault(req) });
    req.body = undefined;
    if (parsed.intent.kind === "edit" && parsed.intent.edits.some(({ field }) => hidden(req, SETTINGS_V2_FIELDS[field][0]))) return unsupported();
    const input = parsed.groups === undefined ? parsed : { ...parsed, groups: scope(req, parsed.groups) };
    const view = await (wantsAgentDefault(req) ? service.settingsV2(source, "preview", input, wantsFolders(req), true, true, true, true)
      : wantsAllModels(req) ? service.settingsV2(source, "preview", input, wantsFolders(req), true, true, true)
      : wantsAntigravity(req) ? service.settingsV2(source, "preview", input, wantsFolders(req), wantsHelpers(req), true)
      : wantsHelpers(req) ? service.settingsV2(source, "preview", input, wantsFolders(req), true)
      : wantsFolders(req) ? service.settingsV2(source, "preview", input, true) : service.settingsV2(source, "preview", input));
    return "effects" in view ? settingsV2WatchdogView(view, wantsWatchdog(req)) : view;
  }, true), parseErrorV2);
  // An explicit operator action, never a read: lists the agent's own agy models; adding one is a separate reviewed save.
  app.post("/api/v1/agents/:id/agent-settings/v2/antigravity-models", exact((req) => exactRequestOrigin(req)), encoding, parserV2, compound(async (source, req) => {
    if (!wantsAntigravity(req)) return unsupported();
    const input = parseSettingsV2AntigravityModelsInput(req.body);
    req.body = undefined;
    return await service.antigravityModelsV2(source, input);
  }, true), parseErrorV2);
  app.post("/api/v1/agents/:id/agent-settings/v2/save", exact((req) => exactRequestOrigin(req)), encoding, parserV2, compound(async (source, req) => {
    const input = parseSettingsV2SaveInput(req.body);
    req.body = undefined;
    return await service.settingsV2(source, "save", input);
  }, true), parseErrorV2);
  app.post("/api/v1/agents/:id/agent-settings/v2/save-and-restart", exact((req) => exactRequestOrigin(req)), encoding, parserV2, compound(async (source, req) => {
    const { revision, expiresAt, ...save } = strictBody(req.body, ["version", "process", "confirmed", "receipt", "revision", "expiresAt"]);
    if (typeof revision !== "string" || !/^[a-f0-9]{64}$/u.test(revision) || typeof expiresAt !== "string" || expiresAt.length !== 24
      || !Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt) return invalid();
    req.body = undefined;
    return await service.managedSettingsSave(source, { ...parseSettingsV2SaveInput(save), revision, expiresAt });
  }, true), parseErrorV2);
  app.post("/api/v1/agents/:id/agent-settings/v2/operations/:operationId/restore-preview", exact((req) => exactRequestOrigin(req)), encoding, parserV2, watchdogClaim, compound(async (source, req) => {
    const { groups } = strictBody(req.body, ["groups"]);
    const view = await service.managedSettingsRestoreReviewV2(source, requireId(req.params.operationId), groups === undefined ? undefined : scope(req, parseSettingsV2Groups(groups)));
    return view.status === "ready" ? settingsV2WatchdogView(view, wantsWatchdog(req)) : view;
  }, true), parseErrorV2);
  app.post("/api/v1/agents/:id/agent-settings/v2/operations/:operationId/restore", exact((req) => exactRequestOrigin(req)), encoding, parserV2, compound(async (source, req) => {
    const { receipt, confirmed, groups } = strictBody(req.body, ["receipt", "confirmed", "groups"]);
    if (confirmed !== true || typeof receipt !== "string" || !/^\d{13}\.[a-f0-9]{64}$/u.test(receipt)) return invalid();
    req.body = undefined;
    return await service.managedSettingsRestore(source, requireId(req.params.operationId), receipt, 2, groups === undefined ? undefined : scope(req, parseSettingsV2Groups(groups)));
  }, true), parseErrorV2);
  app.use(path, (_req, res) => fail(res, "agent_settings_invalid", 404));
}

import { scheduleRestartStop } from "./restart-response.js";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import {
  AGENT_SETTINGS_REQUEST_BYTES, AGENT_SETTINGS_RESPONSE_BYTES, AGENT_SETTINGS_SAVE_AND_RESTART_CLAIM, AgentSettingsError,
  parseAgentSettingsPreviewInput, parseAgentSettingsSaveInput, parseAgentSettingsPreview,
  parseAgentSettingsSaveAndRestartInput, parseAgentSettingsSaveAndRestartResult, parseAgentSettingsSaved, parseAgentSettingsSnapshot, type AgentSettingsService,
} from "../agent-settings.js";

import { parseSettingsV2Group, parseSettingsV2PreviewInput, parseSettingsV2Preview, parseSettingsV2SaveInput, parseSettingsV2Saved,
  parseSettingsV2RestartInput, parseSettingsV2RestartResult, parseSettingsV2Snapshot, SETTINGS_V2_REQUEST_BYTES, SETTINGS_V2_RESPONSE_BYTES,
  SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER, settingsV2SubagentAllModelsNegotiated,
  SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER, settingsV2SubagentAgentDefaultNegotiated,
  SETTINGS_V2_TRIGGER_FOLDERS_HEADER, SETTINGS_V2_HELPERS_HEADER, settingsV2HelpersNegotiated, SETTINGS_V2_ANTIGRAVITY_HEADER, settingsV2AntigravityNegotiated, parseSettingsV2AntigravityModelsInput, parseSettingsV2AntigravityModels, SETTINGS_V2_CRON_HEADER, settingsV2CronNegotiated, SETTINGS_V2_ENDPOINTS_HEADER, settingsV2EndpointsNegotiated, settingsV2EndpointsScope, SETTINGS_V2_FIELDS, SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER, settingsV2CronScope, settingsV2WatchdogView, type SettingsV2Service,
} from "../agent-settings-v2.js";

export function registerAgentSettingsRoutes(app: Express, basePath: string, service?: AgentSettingsService): void {
  registerV2(app, `${basePath}/v2/agent-settings`, service?.v2);
  const path = `${basePath}/v1/agent-settings`;
  const fail = (res: Response, error: AgentSettingsError, status: number = error.status): void => {
    res.status(status).json({ error: { code: error.code, message: error.message } });
  };
  app.use(path, (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (Object.keys(req.query).length || (req.headers.origin !== undefined && req.headers.origin !== `${req.protocol}://${req.get("host")}`)) {
      fail(res, new AgentSettingsError("agent_settings_invalid"));
    } else next();
  });
  const handle = (operation: "read" | "preview" | "save" | "save-and-restart") => async (req: Request, res: Response) => {
    if (service === undefined) { fail(res, new AgentSettingsError("agent_settings_unsupported")); return; }
    const abort = new AbortController();
    const closed = () => abort.abort();
    let work;
    try {
      work = operation === "read" ? () => service.read().then(parseAgentSettingsSnapshot)
        : operation === "preview" ? bindPreview(service, req.body) : operation === "save" ? bindSave(service, req.body)
        : bindSaveAndRestart(service, req.body, res, abort.signal);
    } catch { fail(res, new AgentSettingsError("agent_settings_invalid")); return; }
    finally { req.body = undefined; }
    if (operation === "save-and-restart") {
      res.once("close", closed);
      if (res.destroyed || res.closed) closed();
    }
    try {
      const body = JSON.stringify(await work());
      if (Buffer.byteLength(body) > AGENT_SETTINGS_RESPONSE_BYTES) throw new Error("Response exceeds limit");
      if (!res.destroyed) res.type("application/json").send(body);
    } catch (error) {
      const sanitized = error instanceof AgentSettingsError && error.code !== "agent_settings_invalid" ? error
        : new AgentSettingsError(operation === "save" || operation === "save-and-restart" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable");
      if (!res.destroyed && !res.headersSent) fail(res, sanitized);
    } finally { res.off("close", closed); }
  };
  app.get(path, handle("read"));
  // No route or capability negotiation unless an owner explicitly supplies this port.
  if (service?.saveAndRestart !== undefined) {
    app.get(`${path}/save-and-restart`, (_req, res) => { res.json(AGENT_SETTINGS_SAVE_AND_RESTART_CLAIM); });
  }
  const operations = service?.saveAndRestart === undefined ? ["preview", "save"] as const : ["preview", "save", "save-and-restart"] as const;
  for (const operation of operations) app.post(`${path}/${operation}`, (req: Request, res: Response, next: NextFunction) => {
    if (!req.is("application/json") || ![undefined, "identity"].includes(req.headers["content-encoding"])) {
      fail(res, new AgentSettingsError("agent_settings_invalid"), 415);
    } else next();
  }, express.json({ limit: AGENT_SETTINGS_REQUEST_BYTES, inflate: false, strict: true, verify: (_req, _res, bytes, encoding) => {
    const text = bytes.toString("utf8");
    if (encoding !== "utf-8" || !Buffer.from(text).equals(bytes)) throw new Error("Invalid request");
    JSON.parse(text);
    if (findDuplicateJsonKeyPaths(text).length) throw new Error("Invalid request");
  } }), handle(operation), (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    fail(res, new AgentSettingsError("agent_settings_invalid"), (error as { status?: number })?.status === 413 ? 413 : 400);
  });
  app.use(path, (_req, res) => fail(res, new AgentSettingsError("agent_settings_invalid"), 404));
}
function bindPreview(service: AgentSettingsService, raw: unknown) {
  const input = parseAgentSettingsPreviewInput(raw);
  return () => service.preview(input).then(parseAgentSettingsPreview);
}
function bindSave(service: AgentSettingsService, raw: unknown) {
  const input = parseAgentSettingsSaveInput(raw);
  return () => service.save(input).then(parseAgentSettingsSaved);
}

function bindSaveAndRestart(service: AgentSettingsService, raw: unknown, res: Response, signal: AbortSignal) {
  const input = parseAgentSettingsSaveAndRestartInput(raw);
  return () => service.saveAndRestart!(input, { signal, onAccepted: (beginStop) => scheduleRestartStop(res, beginStop) })
    .then(parseAgentSettingsSaveAndRestartResult);
}

function registerV2(app: Express, path: string, service: SettingsV2Service | undefined) {
  const fail = (res: Response, error: AgentSettingsError, status: number = error.status) => {
    res.status(status).json({ error: { code: error.code, message: error.message } });
  };
  app.use(path, (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    if (Object.keys(req.query).length || (req.headers.origin !== undefined && req.headers.origin !== `${req.protocol}://${req.get("host")}`)) {
      fail(res, new AgentSettingsError("agent_settings_invalid"));
    } else next();
  });
  const handle = (operation: "read" | "preview" | "save" | "save-and-restart" | "antigravity-models") => async (req: Request, res: Response) => {
    if (service === undefined || !service.groups.length || (operation === "save-and-restart" && !service.saveAndRestart)
      || (operation === "antigravity-models" && (!service.antigravityModels || !settingsV2AntigravityNegotiated(req.get(SETTINGS_V2_ANTIGRAVITY_HEADER))))) {
      fail(res, new AgentSettingsError("agent_settings_unsupported")); return;
    }
    const reportWatchdog = req.get(SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER) === "1";
    // Scheduled jobs reach only callers that opted in; others keep the earlier groups and codes.
    const cron = settingsV2CronNegotiated(req.get(SETTINGS_V2_CRON_HEADER));
    // Webhook endpoints likewise.
    const endpoints = settingsV2EndpointsNegotiated(req.get(SETTINGS_V2_ENDPOINTS_HEADER));
    const folders = req.get(SETTINGS_V2_TRIGGER_FOLDERS_HEADER) === "1";
    // Helpers also changes what an earlier reader may see of profiles, so it is passed to reads.
    const helpers = settingsV2HelpersNegotiated(req.get(SETTINGS_V2_HELPERS_HEADER));
    // Antigravity CLI profile cells likewise reach only callers that negotiated them.
    const antigravity = settingsV2AntigravityNegotiated(req.get(SETTINGS_V2_ANTIGRAVITY_HEADER));
    const subagentAllModels = service.groups.includes("helpers") && settingsV2SubagentAllModelsNegotiated(req.get(SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER), helpers, antigravity);
    const subagentAgentDefault = settingsV2SubagentAgentDefaultNegotiated(req.get(SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER), subagentAllModels);
    const allModelScope = { ...(subagentAllModels ? { subagentAllModels } : {}), ...(subagentAgentDefault ? { subagentAgentDefault } : {}) };
    const hidden = (group: string) => group === "cron" && !cron || group === "webhook-endpoints" && !endpoints || group === "trigger-folders" && !folders || group === "helpers" && !helpers;
    if (operation === "read" || operation === "preview") { res.vary(SETTINGS_V2_TELEGRAM_WATCHDOG_HEADER); res.vary(SETTINGS_V2_CRON_HEADER); res.vary(SETTINGS_V2_ENDPOINTS_HEADER); res.vary(SETTINGS_V2_TRIGGER_FOLDERS_HEADER); res.vary(SETTINGS_V2_HELPERS_HEADER); res.vary(SETTINGS_V2_ANTIGRAVITY_HEADER); res.vary(SETTINGS_V2_SUBAGENT_ALL_MODELS_HEADER); res.vary(SETTINGS_V2_SUBAGENT_AGENT_DEFAULT_HEADER); }
    const abort = new AbortController();
    const closed = () => abort.abort();
    let run;
    try {
      if (operation === "read") {
        const group = parseSettingsV2Group(req.params.group);
        if (!service.groups.includes(group) || hidden(group)) { fail(res, new AgentSettingsError("agent_settings_unsupported")); return; }
        run = async () => {
          const view = parseSettingsV2Snapshot(await service.read(group, { helpers, ...(antigravity ? { antigravity } : {}), ...allModelScope }));
          if (view.subagentAgentDefault && !subagentAgentDefault) throw new AgentSettingsError("agent_settings_invalid");
          return settingsV2WatchdogView(view, reportWatchdog);
        };
      } else if (operation === "preview") {
        const parsed = parseSettingsV2PreviewInput(req.body, allModelScope);
        const input = parsed.groups === undefined ? parsed : { ...parsed, groups: settingsV2EndpointsScope(settingsV2CronScope(parsed.groups, cron), endpoints).filter((group) => (folders || group !== "trigger-folders") && (helpers || group !== "helpers")) };
        const intent = input.intent;
        if (intent.kind === "edit" && intent.edits.some(({ field }) => !service.groups.includes(SETTINGS_V2_FIELDS[field][0]) || hidden(SETTINGS_V2_FIELDS[field][0]))
            || intent.kind === "credential-reconcile" && !service.groups.includes(intent.card)
            || intent.kind === "subagents-enable" && !(service.groups.includes("delegation") && service.groups.includes("tools"))) {
          fail(res, new AgentSettingsError("agent_settings_unsupported")); return;
        }
        run = () => (antigravity ? service.preview(input, { antigravity, ...allModelScope }) : service.preview(input)).then(parseSettingsV2Preview).then((view) => settingsV2WatchdogView(view, reportWatchdog));
      } else if (operation === "antigravity-models") {
        // Explicit operator action: the agent runs its own trusted agy with a fixed argument, never a caller-chosen one.
        const input = parseSettingsV2AntigravityModelsInput(req.body);
        run = () => service.antigravityModels!(input).then(parseSettingsV2AntigravityModels);
      } else if (operation === "save") {
        const input = parseSettingsV2SaveInput(req.body);
        run = () => service.save(input).then(parseSettingsV2Saved);
      } else {
        const input = parseSettingsV2RestartInput(req.body);
        run = () => service.saveAndRestart!(input, { signal: abort.signal, onAccepted: (stop) => scheduleRestartStop(res, stop) }).then(parseSettingsV2RestartResult);
        res.once("close", closed);
        if (res.destroyed || res.closed) closed();
      }
    } catch (error) {
      fail(res, error instanceof AgentSettingsError ? error : new AgentSettingsError("agent_settings_invalid")); return;
    } finally { req.body = undefined; }
    try {
      const body = JSON.stringify(await run());
      if (Buffer.byteLength(body) > SETTINGS_V2_RESPONSE_BYTES) throw new AgentSettingsError("agent_settings_response_too_large");
      if (!res.destroyed) res.type("application/json").send(body);
    } catch (error) {
      if (!res.destroyed && !res.headersSent) fail(res, error instanceof AgentSettingsError && error.code !== "agent_settings_invalid" ? error
        : new AgentSettingsError(operation.startsWith("save") ? "agent_settings_outcome_unknown" : "agent_settings_unavailable"));
    } finally { res.off("close", closed); }
  };
  app.get(`${path}/save-and-restart`, (_req, res) => {
    if (!service?.groups.length || !service.saveAndRestart) { fail(res, new AgentSettingsError("agent_settings_unsupported")); return; }
    res.json({ version: 2, saveAndRestart: true });
  });
  app.get(`${path}/:group`, handle("read"));
  for (const operation of ["preview", "save", "save-and-restart", "antigravity-models"] as const) app.post(`${path}/${operation}`, (req: Request, res: Response, next: NextFunction) => {
    if (!req.is("application/json") || ![undefined, "identity"].includes(req.headers["content-encoding"])) fail(res, new AgentSettingsError("agent_settings_invalid"), 415);
    else next();
  }, express.json({ limit: SETTINGS_V2_REQUEST_BYTES, inflate: false, strict: true, verify: (_req, _res, bytes, encoding) => {
    const text = bytes.toString("utf8");
    if (encoding !== "utf-8" || !Buffer.from(text).equals(bytes) || findDuplicateJsonKeyPaths(text).length) throw new Error("Invalid request");
  } }), handle(operation), (error: unknown, req: Request, res: Response, _next: NextFunction) => {
    req.body = undefined;
    fail(res, new AgentSettingsError((error as { status?: number })?.status === 413 ? "agent_settings_request_too_large" : "agent_settings_invalid"));
  });
  app.use(path, (_req, res) => fail(res, new AgentSettingsError("agent_settings_invalid"), 404));
}

import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import {
  AGENT_SETTINGS_REQUEST_BYTES, AGENT_SETTINGS_RESPONSE_BYTES, AgentSettingsError,
  parseAgentSettingsPreviewInput, parseAgentSettingsSaveInput, parseAgentSettingsPreview,
  parseAgentSettingsSaved, parseAgentSettingsSnapshot, type AgentSettingsService,
} from "../agent-settings.js";

export function registerAgentSettingsRoutes(app: Express, basePath: string, service?: AgentSettingsService): void {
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
  const handle = (operation: "read" | "preview" | "save") => async (req: Request, res: Response) => {
    if (service === undefined) { fail(res, new AgentSettingsError("agent_settings_unsupported")); return; }
    let work;
    try {
      work = operation === "read" ? () => service.read().then(parseAgentSettingsSnapshot)
        : operation === "preview" ? bindPreview(service, req.body) : bindSave(service, req.body);
    } catch { fail(res, new AgentSettingsError("agent_settings_invalid")); return; }
    finally { req.body = undefined; }
    try {
      const body = JSON.stringify(await work());
      if (Buffer.byteLength(body) > AGENT_SETTINGS_RESPONSE_BYTES) throw new Error("Response exceeds limit");
      res.type("application/json").send(body);
    } catch (error) {
      const sanitized = error instanceof AgentSettingsError && error.code !== "agent_settings_invalid" ? error
        : new AgentSettingsError(operation === "save" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable");
      fail(res, sanitized);
    }
  };
  app.get(path, handle("read"));
  for (const operation of ["preview", "save"] as const) app.post(`${path}/${operation}`, (req: Request, res: Response, next: NextFunction) => {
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

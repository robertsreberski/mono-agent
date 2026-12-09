import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import {
  AGENT_SETTINGS_ERRORS, AGENT_SETTINGS_REQUEST_BYTES, AGENT_SETTINGS_RESPONSE_BYTES,
  parseAgentSettingsPreviewInput, parseAgentSettingsSaveInput, type AgentSettingsErrorCode,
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
  const parser = express.json({ limit: AGENT_SETTINGS_REQUEST_BYTES, inflate: false, strict: true,
    verify: (_req, _res, bytes, encoding) => {
      const text = bytes.toString("utf8");
      if (encoding !== "utf-8" || !Buffer.from(text).equals(bytes)) throw new Error("Invalid request");
      JSON.parse(text);
      if (findDuplicateJsonKeyPaths(text).length) throw new Error("Invalid request");
    },
  });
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
  app.use(path, (_req, res) => fail(res, "agent_settings_invalid", 404));
}

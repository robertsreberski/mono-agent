import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import {
  AGENT_SETTINGS_ERRORS, AGENT_SETTINGS_REQUEST_BYTES, AGENT_SETTINGS_RESPONSE_BYTES,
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
  const exact = (check: (req: Request) => unknown) => (req: Request, res: Response, next: NextFunction) => {
    try { check(req); } catch { fail(res, "agent_settings_invalid", 403); return; }
    next();
  };
  const compound = (run: (source: string, req: Request) => Promise<unknown>) => (req: Request, res: Response) => {
    const work = Promise.resolve().then(() => run(req.params.id as string, req));
    active.add(work);
    void work.then((result) => {
      const body = JSON.stringify(result);
      if (Buffer.byteLength(body) > AGENT_SETTINGS_RESPONSE_BYTES) throw new Error("Response exceeds limit");
      if (!res.destroyed) res.type("application/json").send(body);
    }).catch((error: unknown) => {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof WebConsoleError && Object.hasOwn(AGENT_SETTINGS_ERRORS, error.code)) fail(res, error.code as AgentSettingsErrorCode, error.status);
      else fail(res, req.method === "POST" ? "agent_settings_outcome_unknown" : "agent_settings_unavailable");
    }).finally(() => { req.body = undefined; active.delete(work); });
  };
  const invalid = () => { throw new WebConsoleError("agent_settings_invalid", "Invalid agent settings request.", 400); };
  const requireId = (id: unknown) => isAgentSettingsOperationId(id) ? id : invalid();
  const strictBody = (body: unknown, keys: readonly string[]) => {
    if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !keys.includes(key))) return invalid();
    return body as Record<string, unknown>;
  };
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
  app.use(path, (_req, res) => fail(res, "agent_settings_invalid", 404));
}

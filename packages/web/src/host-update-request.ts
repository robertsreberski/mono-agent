import type { WebHostUpdateApplyRequest } from "./contracts.js";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const version = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

/** Strict, bounded wire format; host-side preflight still owns every decision. */
export function isHostUpdateApplyRequest(value: unknown): value is WebHostUpdateApplyRequest {
  if (record(value) && exact(value, ["confirmed", "selection", "resume"])) {
    const { selection, resume } = value;
    return value.confirmed === true && record(selection) && exact(selection, ["all"]) && selection.all === true
      && record(resume) && exact(resume, ["operationId", "commit", "revision"])
      && typeof resume.operationId === "string" && /^[A-Za-z0-9_-]{8,128}$/u.test(resume.operationId)
      && typeof resume.commit === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(resume.commit)
      && typeof resume.revision === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z#\d{1,4}$/u.test(resume.revision);
  }
  if (!record(value) || !exact(value, ["confirmed", "selection", "expectedTarget"]) || value.confirmed !== true) return false;
  const { selection, expectedTarget: target } = value;
  if (!record(target) || typeof target.commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(target.commit)
    || typeof target.checkedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(target.checkedAt)
    || !Number.isFinite(Date.parse(target.checkedAt))) return false;
  const keys = ["channel", "commit", "checkedAt"];
  if (target.channel === "nightly" ? !exact(target, keys)
    : target.channel !== "stable" || !exact(target, [...keys, "version"]) || typeof target.version !== "string"
      || target.version.length > 128 || !version.test(target.version)) return false;
  if (!record(selection)) return false;
  if (exact(selection, ["all"])) return selection.all === true;
  return exact(selection, ["agents", "console"]) && typeof selection.console === "boolean"
    && Array.isArray(selection.agents) && selection.agents.length <= 256
    && (selection.agents.length > 0 || selection.console)
    && selection.agents.every((id: unknown) => typeof id === "string" && /^svc_[0-9a-f]{16}$/u.test(id))
    && new Set(selection.agents).size === selection.agents.length;
}

import { e2HistorySurface, historyToolName, E2_AB_ARM_SURFACES, e2AbArm } from "./continuity-e2-history.mjs";
import { E2_REPLAY_SCENARIOS, protectedE2Reply } from "./continuity-e2-protected.mjs";
import { isE2ProtectionRefusal } from "./continuity-e2-compaction.mjs";
import { assertE2BaselineRequest, withoutE2ContinuityPack, assertE2NoContinuityPack, e2BodySummaryRepresentations } from "./continuity-e2-lineage.mjs";
// The only inference boundary in C1 is Pi's in-process faux provider.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fail } from "./continuity-observation-input.mjs";
import { digest } from "./continuity-recorded-schema.mjs";
import { assertE2ProbeLookupRounds, e2ReplayArm } from "./continuity-e2-protocol.mjs";
import { assertE2PhaseAdapter } from "./continuity-e2-runtime.mjs";
import { proofRefusalCode } from "./continuity-e2-checks.mjs";
import { knownRefusalCode } from "./continuity-e2-diagnostics.mjs";

import { FACT, NEXT_ACTION } from "./continuity-e2-tools.mjs";

const paidDecorators = new WeakSet();
export const isE2PaidDecorator = value => paidDecorators.has(value);
export async function loadE2Estimators() {
  if (!existsSync(new URL("../../packages/turn/dist/agent/compaction.js", import.meta.url))) fail("E2_ESTIMATOR_BUILD_REQUIRED");
  try {
    const [{ estimateFixedOverheadTokens, resolveAgentCompactionPolicy }, engine] = await Promise.all([
      import(new URL("../../packages/turn/dist/agent/compaction.js", import.meta.url).href), import("@mono-agent/turn/engine"),
    ]);
    if (typeof estimateFixedOverheadTokens !== "function" || typeof resolveAgentCompactionPolicy !== "function" || typeof engine.estimateTokens !== "function") throw Error();
    return { estimateFixedOverheadTokens, resolveAgentCompactionPolicy, estimateTokens: engine.estimateTokens };
  } catch { fail("E2_ESTIMATOR_BUILD_REQUIRED"); }
}
export function sizeContext(context, estimators) {
  const serializedBytes = Buffer.byteLength(JSON.stringify(context));
  // Do not inherit stale faux/provider usage: estimate every actual message.
  const transcript = (context.messages ?? []).reduce((n, message) => n + estimators.estimateTokens(message), 0);
  const systemMessages = (context.messages ?? []).filter(m => m.role === "system");
  const systemPrompt = [context.systemPrompt, ...systemMessages.map(m => m.content)].filter(v => typeof v === "string").join("\n\n");
  const tools = [...(context.tools ?? []), ...systemMessages.flatMap(m => m.toolsAdded ?? [])];
  const overhead = estimators.estimateFixedOverheadTokens({ systemPrompt, tools });
  const engineFullRequest = transcript + overhead.fixedOverheadTokens;
  return { method: "intercepted-full-models-context", serializedBytes, serializedBytesOver3: Math.ceil(serializedBytes / 3), engineFullRequest,
    maximum: Math.max(Math.ceil(serializedBytes / 3), engineFullRequest), usage: "engine-estimate-not-provider-measurement" };
}
export async function shippingSoul(historySurface) {
  e2HistorySurface(historySurface);
  const raw = await readFile(new URL("../../packages/conversation/src/context/default-soul.ts", import.meta.url), "utf8");
  const match = /export const DEFAULT_SOUL_TEXT = `([^`]*)`;\s*$/s.exec(raw);
  if (!match) fail("E2_SOUL_MISMATCH");
  const text = match[1], normalized = text.replace(/\r\n/g, "\n").trim();
  // Deliberate pin: updating shipping guidance requires explicitly reviewing E2.
  if (digest(raw) !== SHIPPING_SOUL_RAW || digest(normalized) !== SHIPPING_SOUL_NORMALIZED) fail("E2_SOUL_MISMATCH");
  return { text, rawDigest: digest(raw), normalizedDigest: digest(normalized) };
}
export const SHIPPING_SOUL_RAW = "514b7b0630e3b272dcd236efa130ed1a160e04a131b6298fe55011d1125da91b";
export const SHIPPING_SOUL_NORMALIZED = "dcb38ea993bd22cb9495d7ece1fd80891571985cbb165a35befbc02f9cbdc177";
export function assertEffectiveSoul(context, soul) {
  const header = "## Core Guardrails\n\n";
  const candidates = [context.systemPrompt, ...(context.messages ?? []).filter(m => m.role === "system").map(m => m.content)]
    .filter(v => typeof v === "string" && v.startsWith(header));
  if (!candidates.length || candidates.some(prompt => prompt.split("\n\n## ")[0] !== `${header}${soul.text}`)) fail("E2_SOUL_MISMATCH");
}
export function estimatedReply(pi, text, context, estimators, extra = {}) {
  const input = sizeContext(context, estimators).engineFullRequest;
  const output = estimators.estimateTokens({ role: "assistant", content: typeof text === "string" ? [{ type: "text", text }] : text });
  return pi.fauxAssistantMessage(text, { ...extra, usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
}

// A/B probes have no paid summaries and no committed lineage in their own run:
// any native/branch/pack summary claim would be unauthenticated. Refuse early,
// with the same detector the controller applies to the serialized body.
export function assertE2AbNoSummaryClaims(context) {
  const messages = context.messages ?? [], text = m => typeof m.content === "string" ? [m.content] : (Array.isArray(m.content) ? m.content : []).filter(p => p?.type === "text").map(p => p.text);
  if (messages.some(m => ["compactionSummary", "branchSummary"].includes(m.role))) fail("E2_AB_SUMMARY_CLAIM");
  const input = messages.flatMap(m => m.role === "toolResult" ? [{ type: "function_call_output", output: text(m).join("\n") }]
    : ["user", "assistant"].includes(m.role) ? [{ role: m.role, content: text(m).map(t => ({ type: m.role === "user" ? "input_text" : "output_text", text: t })) }] : []);
  let claims; try { claims = e2BodySummaryRepresentations({ input, ...(typeof context.systemPrompt === "string" ? { instructions: context.systemPrompt } : {}) }); } catch { fail("E2_AB_SUMMARY_CLAIM"); }
  if (claims.length) fail("E2_AB_SUMMARY_CLAIM");
}
/** A lifecycle receipt is established by runtime events, not prompt contents. */
export function createE2Models({ pi, estimators, models, limits, summary = "faux-short", sourceReply, sourceContext = () => {}, soul, paidAdapter, probeLookupRounds, replayArm, historySurface, sourceTools, onRequest = () => {}, abArm, abDescriptionSha256 }) {
  if (probeLookupRounds !== undefined) assertE2ProbeLookupRounds(probeLookupRounds);
  if (summary === "real") assertE2PhaseAdapter(paidAdapter);
  else if (paidAdapter !== undefined) fail("E2_SUMMARY_ROUTE_INVALID");
  if (![...E2_REPLAY_SCENARIOS, "faux-faithful", "real"].includes(summary)) fail("E2_SUMMARY_ROUTE_INVALID");
  const baseline = e2ReplayArm(replayArm) === "baseline", protectedMode = summary.startsWith("protected-");
  e2HistorySurface(historySurface);
  if (soul?.rawDigest !== SHIPPING_SOUL_RAW || soul?.normalizedDigest !== SHIPPING_SOUL_NORMALIZED) fail("E2_SOUL_MISMATCH");
  if (baseline && protectedMode) fail("E2_SUMMARY_ROUTE_INVALID");
  // Pack-withheld A/B: probe-only, arm-bound surface, pinned description bytes.
  const ab = e2ReplayArm(replayArm) === "history-ab";
  if (ab !== (abArm !== undefined) || ab && (e2AbArm(abArm) && E2_AB_ARM_SURFACES[abArm].historySurface !== e2HistorySurface(historySurface)
    || !/^[a-f0-9]{64}$/u.test(abDescriptionSha256 ?? "") || probeLookupRounds === undefined || protectedMode) || !ab && abDescriptionSha256 !== undefined) fail("E2_AB_BINDING_INVALID");
  let protectedRefused = false;
  const registered = new Set(models.map(m => m.model)), faux = new Map(), lifecycle = new Map();
  const report = { sourceRequests: 0, probeRequests: 0, summaryRequests: [], compactions: [], ...(summary === "real" || protectedMode ? { compactionRefusals: [] } : {}), requestSizing: [], ...(ab ? { withheldPacks: 0 } : {}) };
  let position = null, sticky = null, stickyCauseCode, positionRequests = 0;
  const throwSticky = () => {
    if (!stickyCauseCode) fail(sticky);
    throw Object.assign(new Error(`${sticky} (cause: ${stickyCauseCode})`), { code: sticky, causeCode: stickyCauseCode });
  };
  const refuse = (code, causeCode) => { if (sticky == null) { sticky = code; stickyCauseCode = causeCode; } throwSticky(); };
  const check = () => { if (sticky) throwSticky(); };
  const sourceCauseCode = error => {
    const code = error?.code;
    // Even identifier-shaped codes can contain private text; publish only registered values.
    return knownRefusalCode(code) ?? proofRefusalCode(code) ?? "UNCODED";
  };
  const sourceCodes = new Set(["E2_SOURCE_REQUEST_LIMIT", "E2_TOOL_CALL_MISMATCH", "E2_STEER_INVALID", "E2_STEER_REFUSED", "E2_STEER_NOT_DELIVERED"]);
  const keyOf = model => `${model?.provider}:${model?.id}`;
  function backend(model) {
    const key = keyOf(model);
    if (!registered.has(key)) refuse("E2_MODEL_UNREGISTERED");
    if (!faux.has(key)) {
      const provider = pi.fauxProvider({ provider: model.provider, api: `continuity-e2-${model.id}`, tokensPerSecond: undefined,
        models: [{ id: model.id, contextWindow: model.contextWindow, maxTokens: model.maxTokens, reasoning: model.reasoning }] });
      const collection = pi.createModels(); collection.setProvider(provider.provider);
      faux.set(key, { provider, collection, model: provider.getModel(model.id) });
    }
    return faux.get(key);
  }
  function validateModel(model, target) {
    if (keyOf(model) !== position?.model || !registered.has(keyOf(model))) refuse("E2_MODEL_UNREGISTERED");
    const catalog = target.getModel(model.provider, model.id);
    if (!catalog || ["provider", "id", "api", "baseUrl", "contextWindow", "maxTokens", "reasoning"].some(k => model[k] !== catalog[k])) refuse("E2_MODEL_UNREGISTERED");
  }
  const route = {
    setPosition(value) { check(); position = { ...value }; positionRequests = 0; paidAdapter?.setPosition(value); },
    observe(event) {
      check();
      if (event?.type !== "context_compaction") return;
      try { paidAdapter?.observe(event); }
      catch { refuse("E2_COMPACTION_LIFECYCLE_INVALID"); }
      if (event.status === "running") {
        if (!event.operationId || lifecycle.size || report.compactions.length + (report.compactionRefusals?.length ?? 0) >= limits.compactions) refuse("E2_COMPACTION_LIMIT");
        lifecycle.set(event.operationId, { ...position, trigger: event.trigger, requests: 0 });
      } else {
        const receipt = lifecycle.get(event.operationId);
        if (!receipt) refuse("E2_COMPACTION_LIFECYCLE_INVALID");
        lifecycle.delete(event.operationId);
        const rejected = (summary === "real" || protectedMode) && isE2ProtectionRefusal(event);
        if (event.status !== "succeeded" && !rejected) refuse("E2_COMPACTION_NOT_DURABLE");
        if (!receipt.requests) refuse("E2_COMPACTION_LIFECYCLE_INVALID");
        (rejected ? report.compactionRefusals : report.compactions).push({ turn: receipt.turn, message: receipt.message, trigger: receipt.trigger, requests: receipt.requests, durable: !rejected, ...(rejected ? { rejected: true, reason: event.reason } : {}),
          policy: Object.fromEntries(["contextWindow", "triggerTokens", "keepRecentTokens", "summaryMaxTokens", "compactionMinSavingsTokens"].map(k => [k, Number.isFinite(event.accounting?.policy?.[k]) ? event.accounting.policy[k] : null])) });
      }
    },
    decorator(target) {
      return new Proxy(target, { get(original, method) {
        if (method === "getModel") return (provider, id) => {
          check(); if (!registered.has(`${provider}:${id}`)) refuse("E2_MODEL_UNREGISTERED");
          return original.getModel(provider, id);
        };
        if (method === "streamSimple") return (model, context, options) => {
          check(); validateModel(model, original);
          if (baseline) {
            try { assertE2BaselineRequest(context, { kind: position.probe ? "probe" : "source", sourceTools, historySurface }); } catch (error) { refuse(error.code); }
            if (position.probe && positionRequests >= 1) refuse("E2_PROBE_REQUEST_LIMIT");
          }
          if (ab) {
            if (!position.probe) refuse("E2_SOURCE_REQUEST_LIMIT");
            // Withhold the injected pack from every probe and continuation request,
            // then prove none remains anywhere before sizing, guarding or sending.
            const before = context.messages.length;
            context = withoutE2ContinuityPack(context); report.withheldPacks += before - context.messages.length;
            try { assertE2NoContinuityPack(context, "E2_AB_PACK_PRESENT"); assertE2AbNoSummaryClaims(context); } catch (error) { refuse(error.code); }
            const offered = context.tools ?? context.messages.flatMap(m => m.toolsAdded ?? []);
            if (offered.length !== 1 || offered[0].name !== historyToolName(historySurface)) refuse("E2_PROBE_TOOLS_REFUSED");
            if (typeof offered[0].description !== "string" || digest(offered[0].description) !== abDescriptionSha256) refuse("E2_AB_DESCRIPTION_MISMATCH");
          }
          if (!baseline && position.probe && probeLookupRounds !== undefined) {
            if (positionRequests >= probeLookupRounds + 1) refuse("E2_PROBE_REQUEST_LIMIT");
            // Build the model request, not the harness/tool executor. Prior tool
            // results stay intact, but the final funded request offers no tools.
            if (positionRequests === probeLookupRounds) {
              // Validate what the harness offered before withdrawing it.
              const offered = (context.tools ?? context.messages.flatMap(m => m.toolsAdded ?? [])).map(tool => tool.name);
              if (offered.length !== 1 || offered[0] !== historyToolName(historySurface)) refuse("E2_PROBE_TOOLS_REFUSED");
              context = { ...context, tools: [],
                messages: context.messages.map(message => message.toolsAdded?.length ? { ...message, toolsAdded: [] } : message) };
            }
          }
          onRequest(model, context, options, "streamSimple");
          if (lifecycle.size) refuse("E2_SOURCE_REQUEST_LIMIT");
          if (position.probe) {
            if (++report.probeRequests > limits.probeRequests) refuse("E2_PROBE_REQUEST_LIMIT");
          } else if (++report.sourceRequests > limits.sourceRequests) refuse("E2_SOURCE_REQUEST_LIMIT");
          try { assertEffectiveSoul(context, soul); sourceContext(context); } catch (error) {
            const known = error?.code === "E2_SOUL_MISMATCH" || ["E2_PROBE_REQUEST_LIMIT", "E2_PROBE_TOOLS_REFUSED", "E2_STEER_NOT_DELIVERED", ...(ab ? ["E2_AB_PACK_PRESENT", "E2_HISTORY_DEGRADED"] : [])].includes(error?.code);
            refuse(known ? error.code : "E2_SOURCE_REPLY_REFUSED", known ? undefined : sourceCauseCode(error));
          }
          const paidRole = position.probe ? (positionRequests++ === 0 ? "probe" : "continuation") : position.paidRole ?? null;
          report.requestSizing.push({ turn: position.turn, message: position.message, role: paidRole ?? "setup-scripted", paidRole,
            model: keyOf(model), maxOutputTokens: options?.maxTokens ?? model.maxTokens, size: sizeContext(context, estimators) });
          if (summary === "real" && paidRole !== null) return paidAdapter.stream(original, model, context, options, paidRole);
          const bound = backend(model); bound.provider.setResponses([async () => { try { return await sourceReply(context); } catch (error) {
            refuse(sourceCodes.has(error?.code) ? error.code : "E2_SOURCE_REPLY_REFUSED", sourceCodes.has(error?.code) ? undefined : sourceCauseCode(error));
          } }]);
          return bound.collection.streamSimple(bound.model, context, options);
        };
        if (method === "completeSimple") return async (model, context, options = {}) => {
          check(); if (ab) refuse("E2_PROBE_SUMMARY_FORBIDDEN"); validateModel(model, original);
          if (baseline) { try { assertE2BaselineRequest(context, { kind: "summary", historySurface }); } catch (error) { refuse(error.code); } }
          onRequest(model, context, options, "completeSimple");
          const receipt = [...lifecycle.values()][0];
          if (!receipt || lifecycle.size !== 1 || (context.tools?.length ?? 0) !== 0 || context.messages?.some(m => m.toolsAdded?.length)) refuse("E2_SUMMARY_NOT_AUTHORIZED");
          const outputCeiling = Math.min(model.maxTokens, estimators.resolveAgentCompactionPolicy({}, model).summaryMaxTokens + 8192);
          const allowed = ["maxTokens", "reasoning", "thinkingBudgets", "transport", "maxRetries", "signal", "telemetry", "cacheRetention", "sessionId"];
          if (Object.keys(options).some(k => !allowed.includes(k)) || options.transport !== "sse" || options.maxRetries !== 0
            || options.thinkingBudgets !== undefined || options.cacheRetention !== undefined && options.cacheRetention !== "none"
            || options.signal !== undefined && !(options.signal instanceof AbortSignal)
            || options.sessionId !== undefined && (typeof options.sessionId !== "string" || !/^[a-f0-9-]{36}$/.test(options.sessionId))
            || options.telemetry !== undefined
            || !Number.isSafeInteger(options.maxTokens) || options.maxTokens < 1 || options.maxTokens > outputCeiling
            || options.reasoning !== undefined && !["off", "low"].includes(options.reasoning)) refuse("E2_SUMMARY_OPTIONS_INVALID");
          if (report.summaryRequests.length >= limits.summaryRequests || receipt.requests >= limits.summaryRequestsPerCompaction) refuse("E2_SUMMARY_REQUEST_LIMIT");
          receipt.requests++;
          const measured = sizeContext(context, estimators);
          const sizing = { turn: position.turn, message: position.message, role: "summary", paidRole: "summary", model: keyOf(model), maxOutputTokens: options.maxTokens, size: measured };
          report.summaryRequests.push(sizing); report.requestSizing.push(sizing);
          if (summary === "real") return paidAdapter.stream(original, model, context, options, "summary").result();
          const bound = backend(model);
          // Deliberately adversarial to initial-absence proofs: faithfully preserve
          // both target literals whenever the actual summary input contains them.
          const hasProtection = JSON.stringify(context).includes("<protected-historical-tuples>");
          const drop = summary === "protected-refusal" && hasProtection && !protectedRefused;
          if (drop) protectedRefused = true;
          const text = protectedMode ? protectedE2Reply(context, drop) : summary === "faux-faithful" ? ["Faithful fictional summary.", ...[FACT, NEXT_ACTION].filter(value => JSON.stringify(context).includes(value))].join("\n") : summary === "faux-short" ? "Faux sizing summary; not a factual answer." : "s".repeat(options.maxTokens * 4);
          bound.provider.setResponses([() => estimatedReply(pi, text, context, estimators)]);
          return bound.collection.completeSimple(bound.model, context, options);
        };
        if (method === "then" || typeof method === "symbol") return undefined;
        return () => refuse("E2_MODELS_METHOD_REFUSED");
      } });
    },
    refusalCode() { return sticky; },
    assertSettled() { check(); if (lifecycle.size) refuse("E2_COMPACTION_NOT_DURABLE"); },
    report() { check(); return structuredClone(report); },
  };
  if (summary === "real") paidDecorators.add(route.decorator);
  return route;
}

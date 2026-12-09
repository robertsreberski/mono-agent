import type { WebCapabilitySetupSnapshot, WebCapabilityActionsSnapshot } from "../types";
import actionsFixture from "./capability-actions.fixture.json";
import displayFixture from "./capability-snapshot.fixture.json";

/** Synthetic statuses; exact production recipe copy, not a parallel catalog.
 * Regenerate: pnpm --filter @mono-agent/app run generate:capability-display-fixture (builds app first)
 * capability-status.test.ts fails if this drifts from the app's real projection.
 */
export const capabilitySnapshot = displayFixture as WebCapabilitySetupSnapshot;

export const capabilityActions = actionsFixture as WebCapabilityActionsSnapshot;

/** Separate flow: an existing valid enabled job, but operator controls are not saved yet. */
export const eligibleCronSnapshot: WebCapabilitySetupSnapshot = {
  ...capabilitySnapshot,
  cards: capabilitySnapshot.cards.map((card) => card.id === "channel:cron" ? { ...card, status: "ok", evidence: card.evidence.map((item) => ({ ...item, status: "ok" })) } : card),
};
export const eligibleCronActions: WebCapabilityActionsSnapshot = {
  ...capabilityActions,
  actions: capabilityActions.actions.map((action) => action.id === "cron-controls" ? { ...action, available: true, reason: "eligible" } : action),
};

/** Presence-only synthetic credential setup for the isolated settings story. */
export const credentialSnapshot: import("../types").WebCredentialSnapshot = {
  version: 1, process: capabilitySnapshot.process, fence: "12345678-1234-1234-1234-123456789012",
  cards: [
    { id: "telegram", available: true, reason: "ready", fields: [{ id: "bot", state: "not-set" }], configReady: false, configPending: false },
    { id: "slack", available: true, reason: "ready", fields: [{ id: "bot", state: "not-set" }, { id: "app", state: "not-set" }], configReady: false, configPending: false },
    { id: "openai-api", available: true, reason: "ready", fields: [{ id: "bearer", state: "not-set" }], configReady: false, configPending: false },
    { id: "a2a", available: true, reason: "ready", fields: [{ id: "bearer", state: "not-set" }], configReady: false, configPending: false },
    ...(["embeddings", "parallel-search", "parallel-fetch", "ollama-search"] as const).map((id) => ({ id, available: true, reason: "ready" as const, fields: [{ id: "credential" as const, state: "not-set" as const }], configReady: false, configPending: false })),
  ],
};

/** Review the real tree with one attention group and an eligible Memory Lite action. */
export const treeReviewSnapshot: WebCapabilitySetupSnapshot = {
  ...capabilitySnapshot,
  cards: capabilitySnapshot.cards.map(card => {
    if (card.id === "channel:telegram") return { ...card, status: "error", evidence: [{ id: card.id, status: "error" }] };
    if (card.id === "tools") return { ...card, status: "ok", evidence: card.evidence.map(check => check.id === "mcp" ? { ...check, status: "ok" } : check) };
    if (card.id !== "memory") return card;
    const { selectedVariant: _selectedVariant, ...unconfigured } = card;
    return { ...unconfigured, status: "disabled", evidence: [{ id: "memory", status: "disabled" }] };
  }),
};

export const treeReviewActions: WebCapabilityActionsSnapshot = {
  ...capabilityActions,
  actions: capabilityActions.actions.map(action => action.id === "memory-lite"
    ? { ...action, active: false, available: true, reason: "eligible" }
    : action),
};

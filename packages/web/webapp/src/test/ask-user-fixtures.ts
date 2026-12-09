import type { AskSnapshot } from "../types";

export const cacheAskMessage = [
  "The **trail map** cache is ready to switch to `maps:v2`.",
  "- Existing maps stay readable.\n- New renders use the versioned key.",
  "Choose how to roll it out.",
].join("\n\n");

export const cacheAskLongMessage = [
  cacheAskMessage,
  "### What changes",
  "Each trail map is stored under a versioned key. Readers prefer the new key, but can fall back to the old copy if a map hasn't been rebuilt yet.",
  "1. Enable the versioned key on the preview site.\n2. Compare the rendered maps with the existing copies.\n3. Keep the old entries until the preview has been reviewed.",
  "```text\nmaps:v1:river-loop → maps:v2:river-loop\nmaps:v1:pines-loop → maps:v2:pines-loop\n```",
  "### How to roll back",
  "Switch the reader back to the original key. The preview does not delete or rewrite the existing entries, so no restoration job is needed.",
  "**After review:** expire the old entries on their normal schedule and add a note to the fictional trail map handbook.",
].join("\n\n");

export const singleCacheAsk: AskSnapshot = {
  interactionId: "fictional-map-rollout",
  message: cacheAskMessage,
  questions: [{
    id: "rollout",
    header: "Rollout",
    question: "Where should I enable the new cache key?",
    options: [
      { id: "preview", label: "Preview first", description: "Check the rendered maps before switching the public site." },
      { id: "all", label: "Everywhere", description: "Enable it on both sites at once." },
    ],
    multiSelect: false,
  }],
  answers: [],
  status: "pending",
  activeQuestionIndex: 0,
  createdAt: "2000-01-01T00:00:00Z",
  expiresAt: null,
};

export const multiCacheAsk: AskSnapshot = {
  ...singleCacheAsk,
  questions: [...singleCacheAsk.questions, {
    id: "checks",
    header: "Verification",
    question: "Which checks should I run after the switch?",
    options: [
      { id: "render", label: "Compare map renders", description: "Check the preview against the last published set." },
      { id: "measure", label: "Measure cache hits", description: "Report how many renders use the new key." },
    ],
    multiSelect: true,
  }],
};

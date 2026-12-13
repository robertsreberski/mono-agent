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

// Mirrors a real long ask: several paragraphs with inline code, a short list,
// then one question whose choices carry long descriptions.
export const galleryExportMessage = [
  "The gallery export stopped before upload. The archive `trails-autumn.zip` is still only in the local outbox.",
  "The storage gateway's quiet-hours check (`check-quiet-hours`) says uploads are paused until 07:00. It asks for an override code, and this session can't read one, so the upload is refused. The archive itself is fine; its checksum matched on the last run.",
  "The caption fix is ready locally:",
  "- the photo credit is now a translatable `%1$s · %2$s` string;\n- Welsh captions get `%1$s – %2$s`, the other languages keep the dot.",
  "It can't be published until this export goes through, because `gallery-publish` waits for an empty outbox.",
].join("\n\n");

export const galleryExportAsk: AskSnapshot = {
  interactionId: "fictional-gallery-export",
  message: galleryExportMessage,
  questions: [{
    id: "upload",
    header: "Upload",
    question: "How should I get past the quiet-hours check?",
    options: [
      { id: "wait", label: "Wait for the window (Recommended)", description: "Leave the archive in the outbox, retry automatically at 07:00, then rerun the caption checks. Nothing in the archive changes, and publishing follows as soon as the upload lands." },
      { id: "override", label: "Use an override code", description: "Paste a one-time code in your reply; I'll retry the upload straight away and note the override in the gallery log." },
      { id: "manual", label: "I'll upload it myself", description: "You upload from your own machine; I'll carry on with the caption fix once the archive appears in storage." },
    ],
    multiSelect: false,
  }],
  answers: [],
  status: "pending",
  activeQuestionIndex: 0,
  createdAt: "2000-01-01T00:00:00Z",
  expiresAt: null,
};

/** Three questions, the first already answered through another destination. */
export const galleryPlanAsk: AskSnapshot = {
  ...galleryExportAsk,
  interactionId: "fictional-gallery-plan",
  message: "Before the autumn gallery goes live, I need three decisions.",
  questions: [
    galleryExportAsk.questions[0]!,
    {
      id: "captions",
      header: "Captions",
      question: "Which caption languages should ship with this release?",
      options: [
        { id: "en", label: "English", description: "Already reviewed." },
        { id: "cy", label: "Welsh", description: "Uses the new credit separator; one string still needs a second read." },
        { id: "ga", label: "Irish", description: "Machine draft only." },
      ],
      multiSelect: true,
    },
    {
      id: "notify",
      header: "Announce",
      question: "Should I tell the photo club when it's live?",
      options: [
        { id: "post", label: "Post in the club channel", description: "A short note with the gallery link." },
        { id: "quiet", label: "Publish quietly", description: "No announcement; you can share it later." },
      ],
      multiSelect: false,
    },
  ],
  answers: [{ questionId: "upload", selectedOptionIds: ["wait"] }],
  activeQuestionIndex: 1,
};

/** A fictional custom reply that answers the upload question in place of its options. */
export const galleryCustomReply = "Retry at 06:30 instead, but skip the caption checks if nothing changed overnight.";

/** The three decisions from the first question on, so a custom reply can be written before any option. */
export const galleryPlanFreshAsk: AskSnapshot = {
  ...galleryPlanAsk,
  interactionId: "fictional-gallery-plan-fresh",
  message: galleryExportMessage,
  answers: [],
  activeQuestionIndex: 0,
};

/** The first question was already answered with a custom reply instead of an option. */
export const galleryPlanPriorCustomAsk: AskSnapshot = {
  ...galleryPlanAsk,
  interactionId: "fictional-gallery-plan-custom",
  answers: [{ questionId: "upload", selectedOptionIds: [], customReply: galleryCustomReply }],
};

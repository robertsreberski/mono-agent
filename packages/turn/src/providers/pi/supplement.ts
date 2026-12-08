// Temporary OpenCode Go catalog backfill. Remove each row once the pinned Pi
// ships its native provider+id, and remove this module and the hooks when both do.
import type { Model } from "@earendil-works/pi-ai";

export const OPENCODE_GO_PROVIDER = "opencode-go";
const baseUrl = "https://opencode.ai/inference/go/openai/v1";
// Match Pi's Go image preprocessing. Pi 1.8 chat inputs only model text/images.
const inputLimits = {
  images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } },
};

// Model data from https://opencode.ai/inference/go/v1/models. Use the same
// Chat Completions compatibility as Pi's MiniMax M3.1 Flash, except M4 does
// not advertise strict structured outputs. Pi reads reasoning_content natively.
const minimaxM4: Model<"openai-completions"> = {
  id: "minimax-m4",
  name: "MiniMax M4",
  provider: OPENCODE_GO_PROVIDER,
  api: "openai-completions",
  type: "chat",
  baseUrl,
  reasoning: true,
  input: ["text", "image"],
  inputLimits,
  cost: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 262_144,
  compat: { supportsStore: false, supportsStrictMode: false, maxTokensField: "max_tokens" },
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
};

const subqSavant: Model<"openai-responses"> = {
  id: "subq-savant-1.4-free",
  name: "SubQ Savant 1.4 Free",
  provider: OPENCODE_GO_PROVIDER,
  api: "openai-responses",
  type: "chat",
  baseUrl,
  reasoning: true,
  input: ["text", "image"],
  inputLimits,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 4_194_304,
  // As with Go's Grok 4.7, keep the advertised cap even though it equals the
  // window. Pi fits the request's output allowance to its remaining context.
  maxTokens: 4_194_304,
  // Match Grok's Go Responses session headers. Only implicit caching is
  // advertised; don't opt into OpenAI's client cache key or 24h retention.
  compat: { sessionAffinityFormat: "openai-nosession", promptCacheKeyMode: "disabled", supportsLongCacheRetention: false },
  thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
};

export const OPENCODE_GO_SUPPLEMENT = [minimaxM4, subqSavant] as const;

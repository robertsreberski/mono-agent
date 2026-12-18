// @ts-check

export const ASK_PARENT_PARAMETERS = {
  type: "object", additionalProperties: false, required: ["question"],
  properties: {
    question: { type: "string", minLength: 1, maxLength: 2000 },
    options: { type: "array", minItems: 2, maxItems: 5, items: { type: "string", minLength: 1, maxLength: 200 } },
  },
};

export function normalizeAskParentQuestion(input: unknown): { question: string; options?: string[] } {
  const params = input as { question?: unknown; options?: unknown } | null;
  if (!params || Object.keys(params).some((key) => !["question", "options"].includes(key))
    || typeof params.question !== "string" || !params.question.trim() || params.question.length > 2000) throw new Error("AskParent question must be non-empty and at most 2000 characters.");
  const question = params.question.trim();
  if (params.options === undefined) return { question };
  if (!Array.isArray(params.options) || params.options.length < 2 || params.options.length > 5
    || params.options.some((option) => typeof option !== "string" || !option.trim() || option.length > 200)) throw new Error("AskParent options must contain 2–5 non-empty strings of at most 200 characters.");
  const options = [...new Set(params.options.map((option: string) => option.trim()))];
  if (options.length < 2) throw new Error("AskParent requires at least two distinct options.");
  return { question, options };
}

export function createAskParentTool(controller: { submit(question: { question: string; options?: string[] }): Promise<void> } | null = null, exposed: boolean = Boolean(controller)): { name: string; label: string; executionMode: string; description: string; parameters: typeof ASK_PARENT_PARAMETERS; execute(_id: string, params: { question: string; options?: string[] }, signal?: AbortSignal): Promise<{ content: { type: string; text: string }[]; details: { tool: string; question: { options?: string[]; question: string } }; terminate: boolean }> } | null {
  if (!exposed) return null;
  let submitted = false;
  return {
    name: "AskParent", label: "AskParent", executionMode: "sequential",
    description: "Ask your parent agent a question and end this turn. Your parent can reply through AgentManage into this same session. This does not contact the user.",
    parameters: ASK_PARENT_PARAMETERS,
    async execute(_id: string, params: { question: string; options?: string[]; }, signal?: AbortSignal) {
      if (!controller) throw new Error("AskParent is unavailable this turn.");
      if (signal?.aborted) throw new Error("tool execution aborted");
      const question = normalizeAskParentQuestion(params);
      if (submitted) throw new Error("AskParent already submitted a question this turn.");
      submitted = true;
      try { await controller.submit(question); } catch (error: any) {
        submitted = false; // Publication failed: allow another attempt in this turn.
        throw error;
      }
      return { content: [{ type: "text", text: `Awaiting parent reply: ${JSON.stringify(question)}` }], details: { tool: "AskParent", question }, terminate: true };
    },
  };
}

---
title: "Multi-Agent Orchestration (AskCollaborator)"
description: "Build an orchestrator that delegates to named specialist responders through a bounded MCP tool that defaults to loopback."
sidebar:
  order: 8
---

This playbook shows how one orchestrator agent delegates subtasks to named specialist responders (a researcher and a writer) through the loopback-by-default `AskCollaborator` MCP tool. The wiring is code-only: you build collaborator responders, create a runtime extension, and attach it to the orchestrator per request.

For in-process helpers, the built-in [Agent tool](/runtime/tools-and-guards/#subagents-agent)
provides a config-first option. Name each approved model in `subagents.models`
and select its alias in `subagents.definitions.profiles[].models`. Calls can
request a selected alias with `model` and a compatible `effort`. New helpers
use the profile's `default` or follow the parent if it is omitted. Continuations
keep their current route unless you change it. For shared approvals and
fresh-session handoffs between native and Antigravity CLI turns, see
[Explicit model choices](/runtime/tools-and-guards/#one-role-with-explicit-model-choices).
For continued work in one conversation, create a
helper with `persist: true` and resume or close it using `AgentManage`; configure
`subagents.instances` for its idle TTL and caps. The collaborator setup below remains useful for
separately composed responders.

## Who this is for

Workflow designers composing specialist agents — you want a single orchestrator that decides when to hand a subtask to a researcher, a writer, or any other named collaborator, rather than doing everything in one prompt.

## Goal

One orchestrator agent delegates subtasks to named collaborator responders (researcher, writer) via the loopback-by-default `AskCollaborator` MCP tool.

## Features used

- [`orchestrator.ask-collaborator`](/programmatic/multi-agent/) — loopback-by-default MCP tool delegating to named collaborator responders, with guarded non-loopback opt-in, call caps, and per-collaborator timeout (coverage: code).
- [`harness.request-runtime-options`](/programmatic/composition/) — per-request runtime option extensions via `createConfiguredAgentResponder({ runtimeOptionsForRequest })` (coverage: code).
- [`runtime.custom`](/runtime/backends/) — custom runtime composition that drives the orchestrator (coverage: code).

## Configuration

This capability is **code-only** — there is no `mono-agent.config.json` key for it. You construct the collaborator extension programmatically and pass its run options to the orchestrator's responder. See [programmatic composition](/programmatic/composition/) and [multi-agent](/programmatic/multi-agent/).

After importing `createConfiguredAgentResponder` and
`createCollaboratorToolRuntimeExtension`, build the config and both collaborator
responders, then attach the request-scoped extension:

```ts
// Assume config and both collaborator responders have already been created.
const orchestrator = await createConfiguredAgentResponder({
  config,
  runtimeOptionsForRequest: async (input) => {
    const extension = await createCollaboratorToolRuntimeExtension({
      collaborators: [
        { id: "researcher", label: "Researcher", responder: researcherResponder },
        { id: "writer", label: "Writer", responder: writerResponder },
      ],
      conversationId: input.request.conversationId,
      originalUserMessage: input.request.userMessage,
      abortSignal: input.request.abortSignal,
      maxCalls: 10,
    });
    return {
      runtimeOptions: extension.runtimeOptions,
      cleanup: extension.cleanup,
    };
  },
});
```

## Steps

1. Build collaborator responders (one `createConfiguredAgentResponder` per specialist, or A2A consumers).
2. Inside `runtimeOptionsForRequest`, call `createCollaboratorToolRuntimeExtension` with the required `collaborators`, `conversationId`, `originalUserMessage`, and `abortSignal` fields (plus optional `maxCalls`).
3. Return `{ runtimeOptions: extension.runtimeOptions, cleanup: extension.cleanup }` from the callback so the host attaches the loopback tool and closes the ephemeral MCP server when the turn ends.
4. Run the orchestrator with a task that requires delegation.
5. Inspect the run artifact for `AskCollaborator` calls.

## Smoke test

For command-based workers, use [background process jobs](/tools/background-process-jobs/)
to hand off Exec/Bash stages and resume from their completion turns.
`processJobs.maxChainDepth` defaults to 4 and accepts at most 64; choose a
budget for the workflow without resetting lineage. A depth-32 exhausted wake
cannot start another background stage when the configured budget is 32.
Use `wake_on_completion: false` explicitly for helpers whose terminal card
is sufficient, and treat an unknown wake receipt as non-replayable.

:::tip
Give the orchestrator a compound task ("research X then write a summary"); confirm the run artifact shows `AskCollaborator` delegating to both researcher and writer, and that the returned `cleanup` closes the MCP port at turn end.
:::

## Related

- [Programmatic: multi-agent](/programmatic/multi-agent/)
- [Programmatic: composition](/programmatic/composition/)
- [Programmatic: A2A consumer](/programmatic/a2a-consumer/)
- [Runtime backends](/runtime/backends/)
- [Observability: artifacts and traces](/observability/artifacts-and-traces/)
- Composer skill: `mono-agent-composer` (run `/mono-agent-composer` to scaffold and validate an agent from one config).

## Let a persistent child ask for direction

Start a child with `Agent({persist: true, prompt: "Review the design"})`.
A native child can call `AskParent({question: "Which scope?", options: ["API", "UI"]})`
to save its question and end its turn. Eligible Antigravity children use
`ask_parent` with the same inputs, then end their turn. The parent-facing result has
status `awaiting_reply`, an instance id, and the structured question. Answer with
`AgentManage({id, message: "Focus on the API"})`; the child resumes its own durable
context. Global or profile `AskParent` denies disable this dialogue. The child
cannot contact the user: the parent decides whether to answer or ask the user.
Failed replies leave the question pending. Close-only retires the instance.
For a detached child the question arrives in the completion wake.

## Detached persistent work

Use `Agent` with `persist:true, background:true` when the current reply need not
wait for the child. Continue it with `AgentManage` and `background:true` plus a
message. The started receipt is durable, and the exact originating conversation
wakes on completion, failure, interruption or AskParent. Answer an awaiting
child with AgentManage. Do not poll or replay. A terminal `childStillBusy:true` job
means another send must wait for ownership resolution. Late settlement is not
proof that a failed transcript was retained: lost/unknown continuity requires
explicit close/create, and unavailable owners cannot be bypassed. See
[background child lifecycle](/tools/background-process-jobs/#detached-persistent-children).

For long verification inside a child, use foreground Bash/Exec with
`timeout_ms`. Its ceiling is `min(remaining budget, subagents.commandTimeoutMs)`
at child-run setup (command default: 30 minutes): detached children use remaining
job runtime; foreground children use remaining turn time minus a settlement
reserve (10% for short turns, at most 15 seconds). The child timer, parent abort,
and detached job deadline still apply throughout execution. The child turn
budget defaults to four hours; set `subagents.timeoutMs` or override it with
`subagents.definitions.profiles[].timeoutMs` (1,000–14,400,000 ms). Omit `processJobs.maxRuntimeMs`
to give a detached child job its requested turn budget plus settlement. An
explicit limit still caps the job, and the effective child timer can be shorter
because setup and the settlement reserve take time. A settled native-certified
timeout is inspectable as `resumable:true`
and continues on the same transcript through an ordinary `AgentManage` message,
foreground or `background:true`, without ack. Unknown/lost or still-owned turns
remain fenced. Child-owned background commands remain unsupported; interactive
parent turns and NodeRepl keep their existing 120-second caps.

Children see their own effective deadline, remaining time, turn allowance and
command ceiling in their turn envelope. On long Pi-native runs, sparse as-of
refreshes ride on tool results in the model's requests only. Ask them to pace the work and leave a
checkpoint before the deadline. See
[budget visibility](/runtime/tools-and-guards/).


## Tolerate provider outages in native children

Native `Agent` children default to a two-minute recovery window per assistant
request on Anthropic, OpenAI Responses and Codex. Configure
`subagents.providerRetryBudgetMs` (0–180000 ms); zero restores legacy policy.
Parent conversations independently use `providers.piNative.requestRetryBudgetMs`
with the same default/range, without replaying completed tools or live input.
Set `providers.piNative.piMaxRetries: 0` to disable both request policies.
Leave enough whole-child/job time for recovery: the window is not a hard request
timeout, tools are not replayed, and unknown-outcome resends may duplicate billing.
Ordinary throttling keeps short header-aware retries; Bedrock retains AWS retry
ownership. On exhaustion inspect the bounded phase/attempt/elapsed/cause
suffix before deciding how to continue certified retained context. See
[provider outage timing and diagnostics](/runtime/fallback/#provider-outage-window).

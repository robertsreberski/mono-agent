---
name: pi-upstream-recon
description: Investigate the vendored pi packages' real API surface (pi-ai and pi-agent-core) before hand-rolling anything, and run pi version bumps safely. Use before implementing runtime/provider/session behavior, when pi behavior is surprising, or when asked to "bump pi".
---

# pi upstream recon

Standing rule: **prefer native upstream implementations.** Before hand-rolling
runtime/provider/session/compaction machinery, check whether pi already
ships it — and check the LATEST version's API, never memory of an old one.

This rule is not pi-specific — it applies to **any** provider adapter. Before
hand-rolling output-shape recovery (JSON repair, retry-on-malformed,
`parseJsonLoose`/`parseJsonExact`-style scanners) for a provider, check that
provider's native structured-output / JSON mode first. The memory package
hand-rolled `parseJsonLoose`/`parseJsonExact` in `packages/memory/src/bujo/json.ts`
instead of setting Ollama's `format: "json"` on the `/api/generate` request in
`ollama-llm.ts` — the native flag constrains the model to valid JSON at the
source, which is strictly better than repairing malformed output after the fact.

## Locate the vendored source

```bash
cd "$(git rev-parse --show-toplevel)"
PIAI=$(ls -d node_modules/.pnpm/@earendil-works+pi-ai@*/node_modules/@earendil-works/pi-ai | head -1)
grep -m1 version "$PIAI/package.json"
sed -n '1,60p' "$PIAI/dist/types.d.ts"

D=$(dirname $(find node_modules/.pnpm -name "agent-harness.d.ts" -path "*pi-agent-core*" | head -1))
grep -rn "<symbol>" "$D"
# packages also nest their own copy:
grep -rn "<symbol>" packages/turn/node_modules/@earendil-works/pi-agent-core
```

Check what upstream has published:

```bash
npm view @earendil-works/pi-agent-core versions --json --registry https://registry.npmjs.org/ | tail -8
npm view @earendil-works/pi-ai@latest version exports --registry https://registry.npmjs.org/
```

## Version pins (keep them exact)

- `packages/turn`: `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core`
  at `1.12.0`.
  Pi 1.x removed the experimental upstream harness and session repository.
  The mono-agent engine owns admission, steering and storage over the installed
  `runAgentLoop`; the runtime adapter owns provider and tool integration.
  Future updates require exact-pin and packed-consumer resolution checks, plus
  the real-loop contract in `packages/turn/src/engine/__tests__/loop-contract.test.ts`.
  Pi 0.86 folds request prompts and tool declarations into the transcript's
  leading system message: provider-facing code (including faux response
  factories in tests) sees a `TranscriptContext` and must replay tools/prompt
  with `getCurrentTools()`/`getCurrentSystemPrompt()`, never `context.tools` /
  `context.systemPrompt`. Pi 0.86.1 also ships `opencode-go:deepseek-v4.1-flash`
  natively (the mono-agent catalog backfill is removed) and adds static `meta`
  and `radius` provider catalogs (41 static ids). Pi 0.87.0 removes
  `shouldStopAfterTurn` from the low-level `AgentLoopConfig`, replaced by
  `finishTurn`. The mono-agent driver does not expose that hook to the runtime,
  so the pi-native adapter keeps enforcing the maxTurns ceiling locally in
  `stream-subscriber.js`. Pi 0.87.0 also stops
  sending strict tool schemas to unknown OpenAI-compatible Chat Completions
  endpoints (`supportsStrictMode` defaults false; capable built-ins keep strict
  tools via catalog `compat`): mono-agent's custom-provider `compat` never
  advertised strict support, so no bridge change. The new catalog
  `inputLimits.images` resize metadata is unread by mono-agent (vision still
  keys off `input` including `"image"`; attachment resizing stays Sharp-owned).
- Pi 0.87.1 ships `anthropic:claude-opus-5-5` and `gpt-6-sol`/`gpt-6-luna`
  on both `openai` and `openai-codex` natively, so no runtime supplement or
  OAuth identity patch is needed for those rows. Sol/Luna have a 272,000-token
  context window and priced tier above 272,000 input tokens; Opus 5.5 exposes
  low through max efforts. Anthropic OAuth sends Claude Code 2.1.280 upstream.
  Pi 0.99.1 ships `anthropic:claude-sonnet-5-5` natively with the same
  1M context, 128K output, $2/$10 base pricing, and low-through-max
  adaptive effort as the retired supplement. `off`/`minimal` remain unavailable;
  Pi does not emit a `between_tools` replacement for disabled thinking.
  Its generated v6 catalog has chat, image and classifier entries; unqualified
  `getBuiltinModel(s)` and `Models.getModel(s)` still return chat only.
  `gpt-6.1-sol` appears on `openai`, `openai-codex` and
  `azure-openai-responses`; do not change the default route to adopt it.
  Pi also retires chat rows such as `opencode-go:kimi-k2.6`, `glm-5.1`,
  `qwen3.6-plus` and `qwen3.7-max`; existing routes must switch to listed
  models or doctor reports a catalog miss. `openai-codex` keeps its id while
  its display name becomes "OpenAI Codex (legacy)". The new `openai` ChatGPT
  OAuth flow needs a stable installation device ID; mono-agent's app-owned
  Pi-auth-directory identity supplies it to the runtime auth facade and onboarding.
  API keys and Codex OAuth retain their separate paths. Agent Core supports
  optional provider stream events and assistant `thinkingLevel` metadata.
- Pi 1.2.0 renames the Azure provider to `azure` (the Responses API id
  remains `azure-openai-responses`) and adds Foundry Chat Completions. Existing
  Azure routes must adopt the new provider id; do not invent a catalog alias.
  Claude Haiku 5.5, effort maps and prompt-length pricing come from the catalog.
  Pi's 3.5-character input estimator now clamps provider output more conservatively;
  the attributed engine compaction estimator remains unchanged for session parity.
  Pi 1.1 adds assistant/tool `durationMs`; `run-driver.js` removes only the
  top-level message field before hooks and storage, preserving frozen session and
  projection bytes. Tool-owned content/details and usage are untouched.
  Pi 1.2's Anthropic preferred-strict fallback ignores `maxRetries: 0` but only
  follows a definite HTTP 400 `invalid_request_error` for specific schema limits;
  it never wraps stream consumption. Do not replace that safe native fallback.
  New assistant-error retry patterns must not enable response-level retries in
  the runtime: checks, compaction and handoffs keep SSE and `maxRetries: 0`.
- Pi 1.5.2 no longer exports TypeBox builders. Forward plain JSON Schema for
  tools; pi-schema now coerces every schema, including MCP schemas. Preserve
  runtime guards and test `argumentsError` rejection before execution. Snapshot
  catalog data types from upstream rather than copying its optional-map shape.
  Codex GPT-6.1 Sol/Terra now default to 500K; Haiku 5.5 admits `off`.
  Native OpenCode headers derive from request `sessionId`, so keep compaction
  attribution aligned without overriding explicit auth/request headers.
- Pi 1.8.0 natively sends Gemini 4 Neon/Hydrogen `XHIGH`; do not suppress it in
  the facade. Codex uses the initial effort at the request level and only sends
  transcript updates on changes. Check guarded wire validation and derived
  summary input against the real serializer; keep admission and cost ceilings
  unchanged. Pi can report non-2xx responses through `onResponse`, but that is
  not proof that streamed output began. Keep the existing response-phase
  observation and single-shot SSE policy for provider checks and summaries.
- Pi 1.9.0 ships native OpenCode Go MiniMax M4 (Anthropic Messages) and SubQ
  Savant 1.4 Free (Responses); retire both synthetic rows. Keep SubQ Savant
  on implicit caching: do not send a prompt cache key or 24h retention.
  Google AI Ultra appears in the generated chat catalog but not in
  `builtinProviders()`; omit it from mono-agent's built-in catalog until
  an app owns its OAuth client. Model `rank` and `label` stay outside session
  messages. Bedrock rejects unsupported custom fetch instead of ignoring it.
- Pi 1.10.0 ships native `gpt-6.3-astra` on `openai`, `openai-codex` and
  `azure` (not `github-copilot`); the 0.31.0 mono-agent backfill is retired.
  No runtime supplement module remains: add one only for a real upstream gap,
  with a gap-precondition test, and delete it when Pi ships the row. Agent
  Core 1.10.0 has no loop changes. Pi's new `claudeCodeToolNames` option keeps
  Claude Code tool names by default; mono-agent does not set it.
- Pi 1.11.0 adds native Anthropic `claude-opus-5-6` and `claude-sonnet-5-6`
  (adaptive `low` through `max` only) and GitHub Copilot's own `gpt-6.3-astra`
  (1,050,000 context, no OpenAI opt-in). Agent Core adds optional
  `missingToolError` and a client identity token for Pi services; neither
  changes admission or event order. Optional login redirect handling, provider
  API lists and account defaults need no bridge overrides.
  Anthropic preferred-strict fallback now also covers a definite HTTP 400
  `invalid_request_error` for unsupported JSON Schema keywords. In contrast,
  a streamed `schema_enforcement_failed` is a paid failure: Pi remembers
  the rejection for later preferred tools and its assistant retry classifier
  matches it. Keep the runtime's own retry predicate and single-shot limits;
  never use the classifier to replay checks, compaction or handoffs.
- Pi 1.12.0 removes `subq-savant-1.4-free` on `opencode-go` and `opencode`.
  Never alias it to paid `subq-savant-1.4` or `subq-savant-1.5`. Keep the
  OpenCode Go cache policy scoped to those two native Responses rows. Copilot
  Claude 5.6 uses dotted versions and admits `minimal` unlike Anthropic.
  The loop and request identity are unchanged. Keep provider order independent
  of Pi's optional preferred list and use the plain device verification URI
  and user code, not Radius's optional prefilled URL.
- Pi's standalone OAuth registry remains unavailable at runtime.
  `packages/turn/src/providers/pi/oauth-compat.ts` owns the compatibility
  surface over `provider.auth.oauth`; do not bypass it with private upstream
  imports.
- Importing projects should not add their own Pi dependency merely to read
  built-in models, reasoning levels, or OAuth helpers. Use the
  runtime-owned façade exported from `@mono-agent/turn/ai`:
  `listPiBuiltinModels`, `getPiBuiltinModel`, `reasoningLevelsForPiModel`,
  `resolvePiOAuthApiKey`, and `loginPiOAuth`. The model APIs return cloned
  snapshots, and the OAuth APIs do not expose Pi provider instances.
  A consumer test that still imports Pi's faux helpers must use an isolated
  fixture or the runtime/harness exact Pi AI `1.12.0` and Pi Agent Core `1.12.0`
  compatibility pins as development-only pins; a floating
  host range can otherwise resolve a different Pi copy for its fixture.
- Pi Core 1.0 removes AgentHarness and SessionRepo. The Pi-native adapter now
  uses the mono-agent engine over the pinned `runAgentLoop`, not a fork of that loop.
  Compaction helpers retain the attributed old cut/estimator for parity.
  The mono-agent engine in `@mono-agent/turn/engine` uses `journals`: import
  idle legacy v3/v4 main context with source-bound restartable staging, fsync the
  new transcript/publication before archiving the source, and cold-replay legacy files
  with open operations. Never test migration against real session directories.
- A packed consumer should resolve Pi AI `1.12.0` from the runtime and from
  Pi Agent Core itself. Core 1.12.0 also declares an exact Pi AI pin; the
  release guard still checks both actual resolution paths.

Pi AI's transitive provider SDK versions are upstream-owned. Do not force
deduplication across independently published consumers or override the lockfile
by hand.

## Bump procedure

1. Edit the pins in the package manifests → `pnpm install`.
2. Read the new `.d.ts` diff for the surfaces we bridge (`runAgentLoop`, tool
   hooks, steering, events, auth, provider registration) — pi minor bumps HAVE
   shipped behavior changes: 0.79.1 had no built-in compaction (bridge drives
   `harness.compact()`); 0.80 changed Models-auth and reports provider failures
   as a terse "Connection error." during failover.
3. Targeted tests first:

```bash
pnpm --filter @mono-agent/turn test -- src/__tests__/ai/engine-turn.test.js \
  src/__tests__/pi-auth.test.js src/__tests__/ai/failure.test.js \
  src/__tests__/ai/router.test.js --runInBand
```

4. Full gate (`verify-green` skill), then live smoke (`live-smoke` skill) with a
   real pi model — pi regressions are exactly the class unit tests miss.

## Vendoring & pin guards

- **License consistency across the vendoring boundary.** `turn` is
  designed to be vendored-as-source into a second host (worklab). Mono-agent's
  root and all publishable workspace packages are deliberately aligned on
  `GPL-3.0-only`; keep that alignment explicit when auditing or porting across
  the boundary. Run the repository guard, then compare the target host's
  metadata before treating a copied kernel as license-compatible:

```bash
pnpm run check:licenses
grep -H '"license"' packages/turn/package.json packages/app/package.json
# both => GPL-3.0-only
```

- **A release-age policy must be explicit across supported pnpm majors.** pnpm 10
  defaults `minimumReleaseAge` to 0 while pnpm 11 defaults it to 1440. The workspace
  therefore requires pnpm 10.16 or newer and commits `minimumReleaseAge: 0` to
  disable the cooldown consistently. It carries no `minimumReleaseAgeExclude`.
  Never infer the effective default from an
  `undefined` config read. If a future change enables a positive cooldown, commit any
  narrowly justified exclusions beside it and enforce the selector's pnpm floor:
  bare package names require 10.16, `*`/leading-`!` patterns require 10.17, and
  version-specific or disjunction selectors require 10.19. Either an exact
  `packageManager` pin or an
  adequate `engines.pnpm` lower bound can enforce that floor for local installs.
  Run the repository preflight rather than trusting raw config output:

```bash
node scripts/pnpm-release-age-policy.mjs
pnpm config get minimumReleaseAge          # explicit `0` while cooldown is disabled
pnpm config get minimumReleaseAgeExclude   # `undefined` while no exclusions are claimed
```

## Reading discipline

- Trust `dist/*.d.ts` + shipped JS in `node_modules/.pnpm`, not blog-level memory.
- When behavior differs from types, read the shipped implementation:

```bash
sed -n '1,200p' packages/turn/node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js
```

- Record any new gotcha in a memory note; pi surprises recur.

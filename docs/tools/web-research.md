---
title: "Local-first web research"
description: "Configure explicit WebSearch and WebFetch provider chains, Parallel MCP, local extraction, and isolated browser rendering."
sidebar:
  order: 5
---

Mono-agent's Pi runtime exposes two complementary public-web tools:

- `WebSearch` discovers and ranks candidate URLs.
- `WebFetch` retrieves one URL and converts its content into compact,
  model-readable text.

Both tools return a compact JSON envelope with `status`
(`ok`/`partial`/`blocked`/`error`), a host-written `summary`, untrusted
`content` or `results`, source and `coverage` metadata, and typed
`next_actions` with schema-valid tool arguments. `partial` means usable but
incomplete output, `blocked` means policy/access/budget prevents progress, and
`error` means execution failure. Untrusted provider and page text is listed in
`untrusted_fields`; host-written summaries, coverage, and next actions never
quote page bodies, headers, or credentials.

Both tools run inside one ephemeral controller per model run. Identical calls
share in-flight work and a bounded in-memory cache; the controller and any
browser namespace close at the end of the run. Successful searches also share
a bounded process cache for 15 minutes. Host coordination persists operational
limits only; it creates no durable search history, cookie jar, or browser profile.

## Recommended configuration

Use **Settings → Agent → Advanced → Capabilities → Web search / Web fetch**
to order providers and review new data destinations. For hosted Ollama, save
`https://ollama.com` and select Ollama before opening its masked credential
card. Review and doctor note that hosted Ollama stays unavailable until a key
is bound. If hosted Ollama is the only backend, web search is unavailable until
then. An ordered chain can use its other backends; an unselected hosted
origin does not affect the active backends. No credential reference is
inferred. Parallel search and fetch have separate
masked actions. Their keys never participate in config Review or Undo.

The framework defaults to `["parallel", "ollama"]` search (Parallel, then local
Ollama) and `"local"` static fetch extraction. Keyless engines are opt-in. For several
agents running under the same OS user, opt into host coordination:

```json
{
  "tools": {
    "web": {
      "coordination": "host",
      "search": {
        "backend": ["parallel", "ollama"],
        "maxRequestsPerRun": 4,
        "ollama": { "baseUrl": "http://127.0.0.1:11434" }
      },
      "fetch": {
        "provider": "local",
        "render": "never"
      }
    }
  }
}
```

If the host already has a ChatGPT sign-in in Codex, prefer
`"backend": ["parallel", "codex"]` so anonymous Parallel has a subscription
fallback, including on country-targeted searches. This is an opt-in order; the
framework default remains Parallel → local Ollama.

No provider block is required for anonymous Parallel or local Ollama, including
when Ollama appears in a chain. To opt into SearXNG, select it explicitly, for
example `["searxng", "parallel"]`, and configure `searxng.endpoint`.
The legacy
`tools.web.search.endpoint` spelling remains a migration alias. When present, it must be
an unauthenticated loopback `http://` URL; remote endpoints, URL credentials,
queries, and fragments are rejected during config loading. The companion
service is deliberately operator-owned—mono-agent probes it but never starts,
stops, or upgrades it.

Set `tools.web.fetch.render` to `auto` only when this agent regularly needs
JavaScript-heavy pages. You need a usable `agent-browser` CLI (at least
0.33.1) and a compatible browser on the agent computer. You don't need a
global CLI when the app can use its own copy. Static extraction remains the
default; see [browser rendering](#browser-rendering).

Core web configuration is JSON-only:

| Config key | Environment variable | Default |
| --- | --- | --- |
| `tools.web.coordination` | — | `process` |
| `tools.web.search.backend` | — | `parallel,ollama` |
| `tools.web.search.maxRequestsPerRun` | — | `4` |
| `tools.web.search.searxng.endpoint` | — | unset |
| legacy `tools.web.search.endpoint` | — | unset |
| `tools.web.search.ollama.baseUrl` | — | `http://127.0.0.1:11434` when Ollama is selected |
| `tools.web.search.ollama.apiKeyEnv` | — | unset |
| `tools.web.search.ollama.trustPublicUrl` | — | `false` |
| `tools.web.search.codex.model` | — | `gpt-5.6-luna` |
| `tools.web.search.parallel.apiKeyEnv` | — | unset (anonymous) |
| `tools.web.fetch.provider` | — | `local` |
| `tools.web.fetch.parallel.apiKeyEnv` | — | unset (anonymous) |
| `tools.web.fetch.render` | — | `never` |
| `tools.web.fetch.browserCommand` | — | omitted: service `PATH` first, then the app’s verified copy if available |

## WebSearch

A provider name is strict; a non-empty array is an ordered fallback chain.
Duplicate or unknown names are config errors. Ordinary provider failures and
answers with no usable results advance the chain, as do local
access/robots refusals: a refused local attempt stops further local attempts,
but the chain still advances to the next configured backend and alternate
queries still run against it. Cooldowns and
deferrals skip work. Budget exhaustion or unsafe host coordination stops the
whole call. SearXNG requires an endpoint at load time; Ollama needs no block.

| Provider name | Behavior |
| --- | --- |
| `parallel` | Anonymous Parallel Search MCP, with optional named API-key variable. |
| `searxng` | Configured loopback JSON endpoint. |
| `ollama` | Local Ollama by default; explicitly configured hosted search is also supported. |
| `codex` | ChatGPT-authenticated `codex` app-server with the configured model and web-search capability. |
| `keyless` | Virtual opt-in group: DuckDuckGo HTML, then Startpage. |
| `duckduckgo`, `startpage` | Select either HTML engine individually. |
| `local` | Built-in native Node search: fixed DuckDuckGo HTML engine. No service endpoint. |

### Migrating from auto

Search `auto` was removed from `tools.web.search.backend`.
Config loading prints the equivalent previous chain for that configuration:
explicit Ollama block first, then a configured SearXNG endpoint, then Codex and
keyless. For example, an old SearXNG configuration reports:

```text
tools.web.search.backend "auto" was removed; use ["searxng","codex","keyless"] (the previous auto order for this configuration)
```

Use that array to preserve old behavior, or omit `backend` to adopt the new
Parallel → local Ollama default. Environment arrays use comma-separated names,
for example `["searxng", "codex", "keyless"]`.

### Parallel Search MCP

The fixed streamable HTTP endpoint is `https://search.parallel.ai/mcp`.
Anonymous access has provider-controlled limits. A rate-limit lockout can last
roughly an hour and can affect requests from the same host, not just one agent.
Use an eligible configured fallback rather than sleeping, retrying, or spawning
workers to wait it out.
Queries, advisory objectives, and fetched URLs go to **parallel.ai**. A local
fallback does not make the first Parallel request private. Select strict local
Ollama/SearXNG instead when remote query disclosure is inappropriate.

Parallel receives a natural-language objective and a single batch of keyword
queries, costing one answered search. It uses `objective` when provided; on
older calls the adapter derives the goal from the primary query. Language,
country, time range and domain preferences also inform the objective. Country
support is advisory, not a geographic filter.

Send short keyword variants (ideally two or three distinct queries of three to
six words, if useful). The adapter unwraps quotes, turns `OR` alternatives into
separate keyword queries, and keeps terms intact, including accents, punctuation
in names, and double-hyphen flags. Negated words, phrases, and groups do not
become positive keywords. A batch has one to five non-empty queries of at most
200 characters each; if no keyword or site query fits, Parallel does not dispatch.
Domain preferences are sent as bare `site:` terms, one per keyword query when there
are multiple domains. A `site:` path goes into the objective as a preference;
inline `-site:` exclusions go into the objective and are enforced client-side,
not sent as keyword terms. Published dates are shown when supplied. Excerpts
are bounded snippets, not fetched evidence.

Optional `search.parallel.apiKeyEnv` and `fetch.parallel.apiKeyEnv` name an
environment variable. Omit them for anonymous access. A named missing/empty
variable is an error, not anonymous downgrade. Credentials are read at call
time, never logged, and only their digest affects cache identity. No OAuth or
paid REST API integration is involved.

A session id hashes the runtime run id (`mono-` plus SHA-256); without a run id,
a random identity is memoized on the shared run state. Search and fetch share
it only within that run. It is never persisted, logged, or added to shared
result-cache keys. Each attempt closes its MCP client/transport, propagates
abort, rejects redirects, and bounds streamed responses to 2 MiB for search or
20 MiB for fetch. Both the endpoint and fetch target must pass sandbox policy.
Remote extraction cannot attest redirects that Parallel performs internally;
use `local` when policy requires enforcement at every source redirect hop.

HTTP 429 or MCP rate-limit errors open a cooldown; malformed/protocol/auth
responses are `backend_unavailable`, never a fabricated `No results`. Strict
Parallel doctor/validate liveness uses only `tools/list`, without a query or
extraction, and reports anonymous versus configured `apiKeyEnv` access.

### Native local provider (opt-in)

Local search runs in-process in Node: no Python, external service, runtime
download, MCP transport, browser impersonation, proxies, archive fallback, or
key rotation. It ports the selected Hound 13.2.0/ddgs DuckDuckGo engine parser,
snippet merging, canonical deduplication and host diversity, not full upstream
feature parity. The package ships their licenses and precise source
attribution (see `THIRD_PARTY_NOTICES.md` in `@mono-agent/turn`).

```json
{
  "tools": { "web": {
    "search": { "backend": "local" },
    "fetch": { "provider": "local", "render": "never" }
  } }
}
```

The fixed search engine discloses the query to DuckDuckGo. (Brave and Mojeek
were removed from the pool: their only search paths are robots-disallowed for
every user agent, so they could never return a result.) Every actual
engine/robots URL is policy-gated before host admission and shares ordinary
process pacing/cooldowns. There is one engine task, at most 30 candidates, a
2 MiB response bound, and a 15-second aggregate deadline. There is no automatic
engine retry or extra-engine fallback. Bounded `engineOutcomes` report the
engine's actual coverage independently of fatal provider failures. A refused local attempt advances the
chain to the next configured backend instead of stopping the call; exhaustion
without results, cancellation, and coordinator failure are terminal.

A query reserves one answered-search request on its first actual send. Every
robots/engine send counts against the existing non-refundable dispatch ceiling
(`maxRequestsPerRun * 4`); only the answered reservation is refunded on overall
failure. A cold full-pool query normally sends two HTTP requests. Domain and
relevance gates remain local. Language is advisory. Day/month/year use native
DuckDuckGo parameters. When `country` is requested, DuckDuckGo applies its
documented region field; a country without a reviewed region is rejected before
robots, admission, or budget as `unsupported_country_filter`.

Local search and fetch proactively honor robots rules, with a five-second,
64 KiB robots bound and at most two robots redirects. Missing robots (404/410)
permit access; unavailable, malformed, denied, or challenged rules fail closed.
Only completed rules are cached (up to 64 origins for one hour per owner/policy/
user agent); no cross-owner in-flight coalescing or shielded requests are used.
Positive Crawl-delay is conservatively deferred: fixed host pacing is not an
attestation for arbitrary site-specific delays. A refused local search attempt
advances fallback and alternate-query attempts against the remaining backends.

Fetch is HTTP-only common local acquisition/extraction, including raw format,
allowed request headers, focus, pagination and static page links. Source
redirects are policy-checked at every hop. **Default local fetch performs no
robots.txt preflight**; it gains no new proactive robots prerequisite. Fetch
never invokes browser rendering unless the call and `fetch.render` permit it.
Observed access refusals remain terminal for
all fetch providers. Doctor and `inspectLocalWeb()` report native capability only,
not public engine availability or a successful extraction probe.

#### Migrating the retired endpoint settings and the `hound` name

Remove `tools.web.search.hound.endpoint`, `tools.web.fetch.hound.endpoint`,
and the former Hound endpoint environment names. The JSON endpoint fields are
rejected even if local is unselected or an answer is cached; stale core
`MONO_AGENT_*` variables are silently ignored. Errors never echo endpoint values.

The provider value `hound` was renamed to `local`. For search this is a pure
rename: selecting `local` without endpoint settings is now sufficient.
Existing search defaults and `keyless` expansion are unchanged.

For fetch it is not equivalent: the former `hound` fetch path (proactive
robots checks, no retries, forced document-only/render-never) was removed, and
`local` keeps the classic behavior (standard retry policy, no robots
preflight, configured render mode honored). The migration error says so; update
a `hound` fetch selection to `local` only if that posture is acceptable.

### Ollama Web Search

Local and signed-in self-hosted Ollama default to `http://127.0.0.1:11434`:

```json
{ "tools": { "web": { "search": { "backend": "ollama" } } } }
```

Hosted search is bound to the exact official origin and an explicitly named
environment variable:

```json
{
  "tools": { "web": { "search": {
    "backend": "ollama",
    "ollama": { "baseUrl": "https://ollama.com", "apiKeyEnv": "OLLAMA_API_KEY" }
  } } }
}
```

Mono-agent posts to `/api/experimental/web_search` locally and retries
`/api/web_search` at the same origin only for `404` or `405`. Hosted search uses
only `https://ollama.com/api/web_search` with bearer auth. The credential is
never sent to local, private, or custom origins; `apiKeyEnv` is rejected for
those origins. A custom public origin requires HTTPS and
`trustPublicUrl: true`, remains unauthenticated, and never receives an Ollama
hosted key. Redirects are rejected. Language and time range are advisory for
Ollama, and strict Ollama never falls back to another provider. Both Ollama
endpoint variants receive the caller's effective 1–10 result limit as
`max_results`; a compatibility retry does not reset it.

Send one short keyword `query` and, for Parallel, an optional natural-language
`objective` (1–500 characters) explaining the evidence you need. Use up to three
`alternate_queries` for distinct keyword variants, not to repeat the objective.
For example:

```json
{
  "objective": "Find the festival timetable and confirm which lantern workshops accept walk-ins.",
  "query": "lantern festival workshop timetable",
  "alternate_queries": ["lantern festival drop-in activities"],
  "domains": ["museum.example"]
}
```

The tool also accepts a `limit` of 1–10 (default 5), `exclude_domains`,
`language`, `country`, and a `time_range` of `day`, `month`, or `year`. `country`
is a case-insensitive ISO 3166-1 alpha-2 code such as `PL`, `GB`, or `US`. Output
and cache identity use uppercase country codes; the objective also participates
in cache identity. Invalid goals and unassigned country codes fail before
network, admission, or search budget.

Sequential providers receive the caller's operators unchanged and try the
primary query first. Alternates run in order only until the chain finds a
usable result; a transport failure, quota skip or block ends further attempts
against that provider. Codex receives only the primary query, in one turn.
Parallel batches keyword variants. `coverage.actualQueries` records the
bounded query strings dispatched by the host, including Parallel's shaped
keywords and not Codex's model-generated rewrites. A cache hit dispatched none.

Results are normalized and deduplicated. Ranked providers (Parallel, Codex,
Ollama, SearXNG) keep their ranking without a lexical veto: a quoted phrase missing
from an excerpt does not disqualify a source. Keyword providers keep a
protective relevance gate that matches the actual query variant, accepts
`OR` alternatives, and rejects unrelated HTML results. Domain restrictions
apply to every provider.

### Domain constraints (`site:`)

There is no structured domain filter on the transports in use: Parallel's
`source_policy`/`include_domains` shape exists only on the keyed REST Search
API, whose connection-level MCP overrides are ignored for anonymous free-tier
requests, so the `site:` query operator stays the mechanism everywhere. What
each provider does with it is declared in its `filterSupport.domains` and
reported in `coverage.filterSupport.domains`. Coverage includes the requested
include domains; `actualQueries` can include restrictions supplied in the
original query. Excluded sites cannot appear as result URLs:

| Provider | Domain behavior |
| --- | --- |
| `parallel` | Uses bare-domain `site:` terms in `search_queries` (verified live previously); site paths and excluded domains also inform the objective. `filterSupport.domains` is `operator`. |
| `duckduckgo`, `startpage`, `local` | Receive the operator text verbatim; these keyword backends honour `site:` as documented query syntax. The `local` provider searches DuckDuckGo's HTML endpoint, so it inherits that engine's operator support. `filterSupport.domains` is `operator`. |
| `codex` | The query text (including `site:`) is passed through verbatim, but the subscription search is model-mediated through the Codex app-server's unpublished server-side search tool, so server-side support is unverified: only the client-side domain filter can be relied on. `filterSupport.domains` is `unverified`. |
| `searxng` | The operator text is forwarded verbatim, but the endpoint is operator-owned and `site:` support is a property of its configured upstream engines, not of this adapter. `filterSupport.domains` is `unverified`. |
| `ollama` | Ollama's `web_search` API documents only a raw query string with no operator syntax, so support is unverified: the text is still sent, but only the client-side domain filter can be relied on. `filterSupport.domains` is `unverified`. |

Every provider enforces include/exclude restrictions client-side after URL
normalization. `domains` and positive `site:` on the primary query both
restrict the host; a positive `site:` on an alternate can narrow it further.
An `exclude_domains` entry or a standalone `-site:` overrides any inclusion.
Exact host matches and subdomains count; a substring match does not.
A `site:example.com/path` restriction matches the host only, not the path.
`domains` and `exclude_domains` accept up to ten entries each, as bare domains
or HTTP(S) URLs (using only the host). A malformed entry or inline `site:`
restriction returns `invalid_domains` before any provider dispatch.
`site:.gov` covers every host under that suffix, and `-(site:a.example OR
site:b.example)` excludes both hosts.

### Country localization

`country` is a search-region/localization preference, separate from `language`.
It does not guarantee that every result is hosted in or geographically located
in that country. Provider ranking may still reflect the request's source IP.
Omitting `country` sends no country preference to advisory providers and selects
DuckDuckGo's documented `wt-wt` **No region** mode; it does not promise that
provider-side or IP-based localization disappears.

Per-call support is explicit:

| Provider | Country behavior |
| --- | --- |
| `parallel` | Adds the normalized country to the natural-language objective; `filterSupport.country` is `advisory`. |
| `codex` | Passes the country as a preference for its one search turn; `filterSupport.country` is `advisory`. |
| `duckduckgo` | Sends DuckDuckGo's documented `kl` region value; `wt-wt` is used when omitted. |
| `local` | Sends the reviewed DuckDuckGo `l` region field. |
| `keyless` | Can continue to country-capable DuckDuckGo; Startpage is skipped rather than queried without the requested filter. |
| `searxng`, `ollama`, `startpage` | This adapter has no reviewed per-call country transport, so it skips before dispatch/budget. A strict selection returns actionable `unsupported_country_filter`. |

DuckDuckGo country support is bounded by its
[documented region values](https://duckduckgo.com/duckduckgo-help-pages/settings/params):
`AR`, `AU`, `AT`, `BE`, `BR`, `BG`, `CA`, `CL`, `CN`, `CO`, `HR`, `CZ`,
`DK`, `EE`, `FI`, `FR`, `DE`, `GR`, `HK`, `HU`, `IN`, `ID`, `IE`, `IL`,
`IT`, `JP`, `KR`, `LV`, `LT`, `MY`, `MX`, `NL`, `NZ`, `NO`, `PE`, `PH`,
`PL`, `PT`, `RO`, `RU`, `SG`, `SK`, `SI`, `ZA`, `ES`, `SE`, `CH`, `TW`,
`TH`, `TR`, `UA`, `GB`, `US`, `VE`, and `VN`. Valid ISO countries outside
that list are unsupported for DuckDuckGo/local search and never fall back to global or
US results. Where DuckDuckGo documents several locales (`BE`, `CA`, `ID`, `MY`,
`PH`, `CH`, and `US`), a matching `language` selects that locale; otherwise the
listed primary locale is used. `GB` maps to DuckDuckGo's `uk-en` token, while
country remains `GB` in public metadata.

Startpage documents a saved
[region preference](https://support.startpage.com/hc/en-us/articles/4521469334036-How-to-get-search-results-tailored-for-your-region),
but this stateless adapter does not invent an undocumented POST field or mutate
persistent settings. [SearXNG's documented Search API](https://docs.searxng.org/dev/search_api.html)
exposes `language` and `time_range`, not a country field; [Ollama's documented
Web Search request](https://docs.ollama.com/capabilities/web-search) exposes
`query` and `max_results`. Codex subscription search uses the app-server path,
not the separate OpenAI Responses API `user_location` contract.

Every backend shares the same model-facing output bounds. A result title is at
most 500 characters and its snippet is at most 4,000 characters, including the
visible marker `[snippet truncated; use WebFetch for full source]`. The ranked
result entries reuse the 64 KiB UTF-8 body allocation; envelope framing
(summary, coverage, and next actions) stays outside it. Under pressure,
lower-ranked snippets are shortened before a whole result is omitted, and
lossy truncation is reported as `partial`. Result entries carry the source
citations (`title`/`url`/`published`); snippets are untrusted discovery leads.
Use `WebFetch` on a result URL when the marker says the snippet is incomplete.
Successful searches offer up to three typed `WebFetch` next actions for the
strongest returned URLs. Suggestions are filtered against the resolved network
policy at creation and again at delivery (including shared-cache hits), and
`WebFetch` suggestions are only delivered when `WebFetch` is exposed to the
run. A denied URL stays visible as a discovery lead but never becomes an
action. No next action is offered for genuine no-results,
rate limits, budgets, or other terminal failures, and next actions never
repeat page prose or suggest bypasses, cooldown waits, or provider changes to
evade access gates.

Put the decision and evidence constraints in the objective; start with one
concise keyword query. Treat snippets as leads and use `WebFetch` on the
strongest returned URLs before searching again. Add alternate keyword queries
only when they cover a material gap.

`maxRequestsPerRun` is a hard integer limit from 1 through 20 on answered
provider searches in one logical runtime run. It defaults to 4 and is shared by
runtime route retries. Each child agent and later run receives a fresh budget.
A successful provider response costs one request, including a well-formed empty
answer. Failed attempts are refunded; cache hits, in-flight followers, provider
cooldown skips, sandbox denials, and Codex quota skips consume zero requests.
Reservations are synchronous, so concurrent searches cannot oversubscribe the
budget while responses are pending.

A separate, non-refundable ceiling of `maxRequestsPerRun * 4` provider dispatches
(16 by default) bounds network work even when every attempt fails. A local Ollama
compatibility probe across both supported paths costs one answered search if it
succeeds, but two dispatches. Outcomes expose `dispatchesUsed`, `maxDispatches`,
and `dispatchesRemaining` alongside the existing request counters.

When either limit refuses a dispatch, WebSearch returns `search_budget_exhausted`,
`requestsUsed`, `requestsRemaining`, `retryInRun: false`, and
`nextAction: "use_available_evidence"` without sending that request. The message
includes a bounded, deduplicated summary of actual provider failures in the run
and known retry timing, not provider URLs or raw error bodies. If the dispatch
ceiling was reached, it explicitly says the run spent its dispatches on failing
providers; `requestsRemaining` may still be positive in that case.

A provider that returns a rate limit is deferred for the rest of that run.
An ordered chain advances immediately to the next eligible provider; single names stay
strict. `coverage.providerAttempts` distinguishes a deferred or failed provider from
one that answered without usable results. Retry timing is attached to the
provider that was deferred when known. If one provider answered and none
returned usable results, the headline is `no_results`, even if another provider
was blocked. Coverage can suggest `refine_query` when an answering provider
and budget remain; it never tells you to wait out a cooldown. Fetch existing
URLs or state the limitation when you cannot proceed.

### ChatGPT-subscription Codex search

Codex search uses the installed `codex app-server` and the operator's existing
ChatGPT sign-in. It does not read, export, log, or persist OAuth tokens, and it
does not use an OpenAI API key or API-billed Responses request. Readiness
requires all three of:

- `account/read` reports ChatGPT authentication;
- `modelProvider/capabilities/read` reports `webSearch: true`;
- `model/list` includes `tools.web.search.codex.model`.

Each fallback executes one ephemeral, low-effort search turn in a private
scratch working directory. MCP servers, environments, dynamic tools, project
instructions, and capability roots are empty. Mono-agent consumes only the one
completed structured `webSearch.results` item; assistant prose and any URLs it
contains are ignored. A server interaction, a second search item, or any
non-search tool item interrupts and rejects the fallback. Concurrent
subscription searches are serialized process-wide (and across opted-in host
processes), while the ordinary
successful-result cache still prevents repeated calls for the same request.

Search reads `account/rateLimits/read` or its update notification and caches the
snapshot for at most 60 seconds. It preserves a 10% allowance reserve: if either
reported Codex window is at least 90% used, it skips the turn until quota is
available. Missing, invalid, or stale/unrefreshable quota also skips Codex.
This uses subscription allowance, not unlimited free search. No automatic credit
purchase or account rotation is involved. Language, country, and time range
are sent as advisory preferences alongside the unchanged query. Codex may
reformulate internally; mono-agent accepts a well-formed structured response
from that one search and still enforces the requested domains client-side.
SearXNG supports both filters, DuckDuckGo receives its date parameter and a
language hint, and Startpage receives an advisory date parameter. These HTML
endpoints do not guarantee freshness.
`outcome.filterSupport` reports these limitations; verify dates in fetched sources.

An empty `no_results` response means at least one provider answered, not that
no relevant page exists on the web. It distinguishes a genuinely empty answer,
results discarded by host restrictions, and a keyword provider with no relevant
match. All-provider failures, exhausted budgets, and unsafe coordination are
reported separately, including when a backend's access gate returns HTTP 200.

### SearXNG engine health

A SearXNG instance whose engines are all rate-limited or captcha'd still answers
`HTTP 200` with an empty `results` array. The response's `unresponsive_engines`
field is the only thing that separates that from a query nothing matched:

| SearXNG response | Treated as |
| --- | --- |
| results present | success |
| empty results, no unresponsive engines | genuine `No results.` |
| empty results, one or more unresponsive engines | `rate_limited` or `backend_unavailable`, naming each engine and its reason |

The error text names every failed engine (`duckduckgo: CAPTCHA; brave: too many
requests`), so a blocked instance is diagnosable from the tool output without
reading container logs. An explicitly configured chain can continue to its next provider after it.

The stock SearXNG engine set may not be usable from an ordinary residential IP:
engines can answer with a CAPTCHA or require an API key. Configure at least one
engine that works from the operator network and use the copyable loopback,
JSON-shape, and engine-health checks in the
[local-first web research playbook](/playbooks/local-web-research/#1-provision-an-optional-searxng-instance).

### Keyless rate limiting

The keyless engines are free HTML endpoints that throttle by source IP, and they
announce it in ways that look like success or like a network fault:

| Signal | Engine | Treated as |
| --- | --- | --- |
| `HTTP 202`, `403`, or `429` | DuckDuckGo | `rate_limited` |
| `3xx` to a captcha or block page | Startpage | `rate_limited` |
| `2xx` that parses to nothing but carries challenge markers | either | `rate_limited` |
| `2xx` proof-of-work interstitial (Anubis, "Verifying your request…") | Startpage | `rate_limited` |
| `2xx` that parses to nothing | either | genuine `No results.` |

No credentials are ever sent to these endpoints, so a `403` can only mean
"blocked", never "unauthorized".

Redirects are never followed for search: on these engines a redirect *is* the
block, so following it only costs a round trip and still yields no results.

The default `process` mode retains the process-wide keyless bounds: three
requests in flight, 1.5 seconds between starts to the same engine, and a
five-minute throttle cooldown. `host` adds admission shared by every opted-in
agent and subagent under the same OS user:

| Backend scope | Concurrent requests | Minimum start spacing |
| --- | --- | --- |
| SearXNG endpoint | 1 | 2 seconds |
| Ollama origin | 1 | 2 seconds |
| Parallel MCP (search and fetch) | 2 | 2 seconds |
| Other registered provider kinds | 1 | 2 seconds |
| DuckDuckGo / Startpage, separately | 1 each | 3 seconds |
| Codex subscription | 1 | serialized |
| Fetch origin (HTTP and renderer admission) | 2 | 500 ms |

Host mode honors `Retry-After`; without it, throttled searches cool down for five
minutes and fetch origins for one minute. Repeated throttling doubles that delay
up to an hour. Two infrastructure failures open a one-minute cooldown. Only one
probe is admitted when a cooldown expires. A later successful probe resets the
failure streak. Cooldown skips make no provider request.

A search has a 60-second deadline including admission, startup and I/O. SearXNG
admission and execution get a three-second stage budget when it is not the only
provider in the chain.
Strict SearXNG retains its 15-second per-request timeout within the total budget.
Cancellation closes active Codex transport before releasing admission; process
shutdown may add its bounded cleanup time.

Successful searches are cached process-wide for **15 minutes**, keyed by the
query parameters *and* the backend configuration, so sibling subagents and later
turns reuse a result instead of re-querying. Failures are never cached.

`outcome.rateLimited` and `outcome.cooldownBackends` report throttling even when
a fallback backend rescued the query, so a silent degradation stays visible.

### Host state and recovery

`~/.mono-agent/web-control/state.json` stores hashed backend keys, cooldowns,
PID/incarnation leases, and quota counters. Owner-private locking and atomic
replacement coordinate processes without a daemon. The directory is `0700`,
state is `0600`, capped at 256 KiB and 512 buckets. Query text, fetched content,
headers and credentials are never written there. Expired leases and proven-dead
owners are reclaimed during admission. Unsafe or corrupt state fails closed;
there is no uncoordinated network fallback.

```bash
mono-agent web-control status --json
mono-agent web-control reset --json
```

The permanent, empty `.mutation-gate.sqlite` file in the same directory
serializes stale-lock recovery between processes. Admission can wait through
brief contention for up to six seconds, bounded by the request deadline and
cancellation. Persistent contention or unsafe state still fails closed, never
bypassing coordination. Parallel allows two in-flight requests per host bucket,
keeps two seconds between starts, and admits only one recovery probe after a
cooldown. This overlaps slow requests without increasing the sustained start rate.

Status reports only operational metadata. Reset clears validated state only when
there are no active requests. It does not repair unsafe permissions or corrupt
JSON; stop opted-in consumers and inspect the private directory before manual
recovery. Ordinary session reset and restart do not clear host cooldowns.

SearXNG remains dependent on upstream engine limits. A VPN changes the network
path, but does not expand account quota or provide a reliable search budget;
shared exits can themselves be blocked. Prefer fewer queries, cached results,
working operator-selected engines and respected cooldowns. The framework does
not rotate accounts, proxies or VPN exits.

## WebFetch

`tools.web.fetch.provider` defaults to `"local"`. Select `"parallel"` for strict
remote extraction or an ordered array such as `["local", "parallel"]` for
explicit fallback. The local provider performs HTTP-only native extraction
with no robots preflight (see Native local provider above). No remote fetch
fallback is enabled by default.

Parallel calls `web_fetch` for one URL with `full_content: true`, preferring
full content. If only excerpts are returned, document metadata explicitly says
`[excerpts only]`; continuation ranges refer only to the available extracted
text. It supports Markdown/plain text and the usual line/output bounds.

Parallel-only calls reject `format: "raw"`, any custom request headers, and
explicit `render: "auto"` or `"always"` with `unsupported_parameter`, naming
the option, before any connection. Config `fetch.render: "auto"` requires a
local provider. In a chain, incompatible options skip Parallel and are handled
by local extraction; they are never silently discarded or sent remotely.

Fetch advances to the next selected provider only for ordinary `unusable_content`
(no readable evidence, including total HTML parser failure),
`backend_unavailable`, non-refusal HTTP errors, or
retryable `request_failed`/`timeout`. Ordinary local transient retries complete
first. Access challenges, 401/403/407/429, robots refusal,
sandbox, invalid parameters, unsupported content, byte limits, cancellation,
and unsafe coordination are terminal. Successful local extraction never triggers
Parallel. Source failures in
Parallel's `errors[]` preserve their HTTP status. Rendering and alternate
providers do not grant permission to bypass site policy or access controls.


`WebFetch` accepts `http://` and `https://` URLs and returns one of:

| `format` | Result |
| --- | --- |
| `markdown` | Default. Article-shaped Markdown for HTML/RSS, pretty JSON, PDF text, or decoded plain text. |
| `text` | Readable plain text with Markdown decoration removed. |
| `raw` | Decoded response body; requires `render: "never"`. |

Static extraction is local and content-aware. Its HTML fallback and link
classification algorithms adapt Hound's MIT-licensed code (see
`THIRD_PARTY_NOTICES.md` in `@mono-agent/turn`) using native Node
parsers, without a Python runtime or external service for the `local` provider.
This does not add a robots.txt preflight to existing `local` or browser calls:

1. Follow at most five redirects, re-checking sandbox network policy at every
   hop.
2. Bound transport at 20 MiB and structured parsing at 8 MiB.
3. Decode by BOM, HTTP charset, HTML meta/XML declaration, then UTF-8, reporting replacement characters and rejecting unsupported declared charsets.
4. Parse HTML with Defuddle, then Readability plus Turndown, then main-content
   or cleaned-body Turndown fallback. The native local pipeline retains
   title metadata, rejects tiny candidates when a substantially larger article
   exists, and preserves links and code in fallback Markdown tables. Relative
   links become safe absolute HTTP(S) links.
5. Strictly parse declared JSON/XML, extract RSS/Atom entries and PDF text, or decode
   ordinary text.
6. Apply the normal tool-output cap and return the result inside the JSON
   envelope's untrusted `content` field.

HTTP 429 is terminal for the current fetch; its Retry-After metadata is not
shortened into an automatic retry. Observed access/authentication challenges
(including challenge pages served as HTTP 503) and HTTP 403 also stop provider
fallback. An explicit provider chain does not authorize bypassing a refusal.
Ordinary transient transport/service outages retain bounded retry behavior.

Request headers are limited to `Accept`, `Accept-Language`, `Range`, and
`User-Agent`. Cookie, authorization, proxy, forwarding, and arbitrary custom
headers are rejected, as are credentials embedded in a URL.

Transient transport failures and ordinary HTTP 408/425/5xx responses receive up to
two bounded retries. HTTP 429 never retries; its `Retry-After` is reported without
shortening it. Other retry waits honor `Retry-After` up to five seconds. Non-success
HTTP responses, unsupported content, and policy denials are returned as
structured tool failures; browser rendering never runs for those responses.

### Read a bounded page slice

Use `start_line` (one-based) and `max_lines` (1–10000, default 200 when slicing).
Omitting both preserves the normal capped document output. `max_output_chars`
bounds the returned page content to exactly that many page characters; the
truncation notice and any saved-artifact path appear in the summary, never
inside the content. Envelope framing (summary, coverage,
and next actions) always sits outside that budget and is never cut to fit it.
A view that starts after line 1 omits earlier lines and is `partial`, even the
final page; a `start_line` beyond the total reports no content as `partial`
rather than success. The result reports `startLine`, `endLine`,
`totalLines` and `nextLine` in `coverage`, plus a typed `WebFetch`
continuation next action that preserves the call's format, focus, and link
options. Any returned view that omits lines or truncates to the character
budget is `partial`, even when the requested slice itself was satisfied;
`coverage` (`truncated`, line coordinates, focus block counts, link
availability) distinguishes the cause. A line too large for the
budget requires a larger character cap or reading the saved output artifact;
it is never silently skipped.

```json
{ "url": "https://example.com/guide", "start_line": 201, "max_lines": 100 }
```

### Focused views and page links

`WebFetch` accepts an optional `focus` string (at most 500 characters) and an
optional `include_links` boolean. Both are deterministic post-extraction views
over the cached document: they never change transport or cache identity and
add no requests.

- `focus` keeps the blank-line-separated blocks relevant to the focus terms,
  preserving document order and provenance. Filtering happens before
  pagination, so continuations stay in focused coordinates while the focus
  string is preserved. A focused subset is reported as `partial`; a focus with
  no matching blocks reports `focus_no_match` with no content rather than
  pretending full success.
- `include_links` lists up to 20 deduplicated absolute HTTP(S) links from the
  already-downloaded static HTML, labeled `main-content` or `page`. Content
  citations take priority over navigation/header/footer links before the cap;
  duplicate fragment targets collapse to one URL. Rendered,
  remote, raw, and non-HTML documents report the capability as unavailable
  with an explicit reason instead of empty success. Parallel remote extraction
  rejects `include_links` as `unsupported_parameter` before any connection.

The run caches at most 64 extracted documents and 32 MiB of document text.
Changing the slice reuses extraction without refetching or rerendering. Cache
keys retain headers, extraction/render settings and resolved network policy.
Cache eviction or run completion requires a fresh fetch. One 45-second deadline
covers admission, redirects, retry waits and rendering, plus bounded cleanup.
In host mode a throttle starts an origin cooldown, so a retry cannot bypass it.

### Browser rendering

The tool call may request `render: "never"`, `"auto"`, or `"always"`, but the
agent config is the authority:

- Config `never` is a capability ceiling: every call stays static, even if
  model input requests `always`.
- Config `auto` lets individual calls request or automatically trigger browser
  rendering.
- Call `always` is browser-first and strict: Node static fetch is not attempted, and a rendering failure is a tool error.
- Call `auto` escalates only after a successful HTML response is classified as
  a sparse application shell, or after every HTML parser fails. If rendering then
  fails without usable static evidence, the result is `unusable_content`, not
  `extraction_failed` or success; cancellation never returns static success.

Automatic rendering is attempted only for successful HTML whose extracted text
is sparse and whose markup looks like a client-rendered application, or whose
static HTML parsers all fail. With `render: "never"`, total HTML parser failure
also reports `unusable_content` with parser-failure metadata and may advance to
the next selected provider. Decoding, size-limit and non-HTML parser failures
retain their specific failure codes. JSON,
PDFs, feeds, plain text, and HTTP errors never launch a browser.

**Choosing the executable.** Leave `tools.web.fetch.browserCommand` out to
use `agent-browser` on the agent service's `PATH` first. Only a complete
search finding **no entry** allows Mono Agent to select its own verified
0.45.0 CLI on macOS or glibc Linux (arm64 and x64). It's an optional package,
not a Chrome download. See [CLI setup and install limitations](../observability/chrome-extension.md#which-command-does-the-agent-use).

- A configured name or path is exclusive, including `"agent-browser"` and
  legacy blank strings (read as that name). Remove the key to opt back in.
  The setting also affects interactive `Browser` tools independently of `render`.
- Unlike `Browser`, WebFetch launches ordinary names through the operating
  system. Any entry (even a broken one), an unset `PATH`, or an incomplete
  search keeps the by-name launch. The OS may skip an unusable entry. This
  is not the first-entry trust check used by **Check agent**. If the optional
  package is missing or unsupported, WebFetch also keeps the name, so it
  normally fails without an external CLI.
- The bundled copy is selected once per render by absolute path. Mono Agent
  verifies its installation and pinned bytes and rechecks the selection
  against each launch's environment, including close. A refused or changed
  copy stops that launch; no other executable is tried.

Each render uses one 20-second budget, a random `agent-browser` namespace and session, an empty locked
config file, origin-scoped `--allowed-domains`, untrusted-content boundaries,
and no profile, restore state, remote CDP attachment, auto-connect, or state autosave. It opens the
requested URL, waits for `DOMContentLoaded`, validates the browser's final URL against the sandbox and domain policy, reads its title and agent-oriented page content, then
closes the browser and removes its temporary config. The executable is invoked
directly—`browserCommand` is not evaluated by a shell.

Every successful HTML, rendered, or remote Markdown document must contain
readable evidence before it can return `ok`. After HTML-entity decoding and
removal of normalized URL/title echoes (including combined echoes), fewer than
two letters or numbers returns `unusable_content` (eligible for provider advance).
This rejects empty/punctuation-only text while preserving genuinely short HTML
such as `OK`; plain text, locally served Markdown, JSON, XML and PDF are not
subject to it. Sparse static application shells remain unusable even if
they contain a loading label. The check precedes output slicing and focus filters.

Challenge classification preserves the original conclusive access-gate signals
regardless of document length and combines them with mitigation or challenge
page-id headers. Broader new human-check phrasing applies only to pages with at
most 500 visible characters, excluding script/style/noscript/template contents.
Vocabulary
requires a tiny body (at most 256 characters) on HTTP 202/403/429/503; it alone
never classifies ordinary successful responses. Status and size alone do not
turn a normal quota response or service outage into a challenge. Explanatory
articles mentioning captcha/bot/human vocabulary remain readable evidence.
A challenge-header 429 reports `access_challenge`, but remains terminal: no
retry, browser escalation, or provider advance.

Clear authentication pages and CAPTCHA/access challenges return
`authentication_required` or `access_challenge`. The renderer does not click,
type, solve challenges, reuse a profile, defeat Cloudflare, or bypass robots,
access controls, authentication, or site policy.

## Sandbox and validation

Tool policy controls whether `WebSearch` / `WebFetch` exist. The native sandbox
separately controls which network destinations they may contact:

- `network.mode: "none"` blocks every web request.
- `localhost` admits local SearXNG or Ollama but blocks public keyless
  search and public fetches.
- an allowlist must include the local endpoint, `chatgpt.com` for Codex search,
  plus every public destination
  the agent is authorized to search or fetch.
- `all` permits public egress while retaining filesystem enforcement.

`mono-agent validate` adds a **Web search & fetch** section. With liveness
enabled it sends a bounded JSON query to the selected SearXNG or Ollama endpoint. Strict
`codex` mode also verifies ChatGPT login, web-search capability, and model
availability; `auto` checks that fallback lazily only if a search reaches it.
With rendering and liveness enabled, `validate` (also `doctor`) checks the
WebFetch command with `--version` in the validator's environment: at least
0.33.1 for an external CLI, exactly 0.45.0 for the app's copy. It does not
open Chrome or verify interactive `Browser` access in a running agent. Use
**Check agent** for that agent's CLI and policy. `liveness: false` skips
external probes without changing structural validation.

## Security and observability

Search results and fetched pages are labelled untrusted through
`untrusted_fields`. WebSearch coverage includes only bounded, host-dispatched
query text, not model-generated rewrites or provider snippets. Sanitized
attempt metadata identifies the backend, its disposition, and a stable category. Fetch failures
carry a stable code and a `blocked` (`network_denied`, `access_challenge`,
`authentication_required`, rate limits including local `http_429`, exhausted
search budget, unavailable
coordination) versus `error` (execution/provider failure) status. Timing events retain only bounded operational
fields such as status, error code, backend, attempt count, request budget and
remaining count, absolute retry time, next action, byte count,
HTTP/exit status, timeout, rendered, cache-hit, truncation flags, queue wait,
backend time, cooldown skips and quota skips; request
headers and command arguments stay out of them. WebFetch additionally reports
bounded content-kind, charset, extraction-stage, parser-failure, rendering-reason,
and browser-recommendation metadata without source URLs or page content.

The tools are public-web readers, not an authenticated browsing surface. Codex
uses an existing ChatGPT subscription only as the search transport; neither
search results nor model-visible output receives account data. The tools do not
expose browser profiles, cookies, login state, file downloads, arbitrary
headers, or remote SearXNG credentials. Browser rendering is a retrieval mode,
not an anti-bot or authenticated browsing feature.

## Adding a provider

Providers are source-level modules, not dynamically loaded config plugins:

1. Add one module under
   `packages/turn/src/tools/web/search-providers/` implementing
   the `SearchProvider` type in `contract.ts`.
2. Register it once in `registry.ts`. Declare its `name`, `configure`,
   `eligibility`/requirements, `admission` kind/key/process policy,
   `networkTargets`, `filterSupport`, `relevance` (`ranked` or `lexical`),
   `batchesQueries`, and `search` function.
   Optional `primaryOnly` and `chainDeadlineMs` cover restricted providers.
3. Add its name/config validation, config-view/reference, docs, and tests.
   Do not add branches to the search chain body. Unknown coordination kinds
   receive the generic one-request/two-second host limit.

The chain owns admission, deferrals, refund settlement, local relevance/domain
gates, reciprocal-rank fusion, and bounded untrusted output. An adapter claims
its request before dispatch using `web-search-state.js` and reports the
host-sent query through `recordQueries`; failed
answers are refunded, while dispatches remain counted. Every actual network
destination must be sandbox-gated. Never put queries, targets, credentials, or
response bodies into timing/coordination metadata. The registry tests demonstrate
both a fake standalone provider and `["fake-fail", "keyless"]` fallback without
orchestrator edits.

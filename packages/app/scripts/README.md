# App manual smoke index

These eight standalone, by-path proof programs use real built app/runtime seams.
They are registered as non-production Knip entries, not dead fixtures. They do
not launch an interactive console, call a paid model, or install a supervisor.
Registration is not passing smoke evidence; choose and run a scenario explicitly.

Run from the repository root after:

```bash
pnpm install --frozen-lockfile
pnpm --filter '@mono-agent/app...' run build
```

| Program (relative to `packages/app/`) | Purpose | Run from repository root | Opt-in / prerequisites |
| --- | --- | --- | --- |
| `scripts/smoke-continuity-pack.mjs` | Configured B1 owner/tool capture past 64 messages, cold model change and actual provider pack inspection. | `node packages/app/scripts/smoke-continuity-pack.mjs` | Fresh built app closure; scripted provider and loopback fictional-mail MCP only; no paid call. |
| `scripts/smoke-subagent-stop.mjs` | Real retained native stop/resume/close, provider-failure → retained → inspect/ack → same-child continuation (failed drafts excluded, paired tool evidence), private full-answer artifacts and wake references, and bounded stop of an uncooperative child without prematurely releasing capacity. | `node packages/app/scripts/smoke-subagent-stop.mjs` | Explicit local invocation; controlled transport. |
| `scripts/smoke-subagent-steer.mjs` | Steer a running managed subagent through the real Pi live-input path and verify the pending receipt joins to an applied job projection. | `node packages/app/scripts/smoke-subagent-steer.mjs` | Explicit local invocation; controlled transport. |
| `scripts/smoke-subagent-antigravity.mjs` | Antigravity CLI profile through the real built registry, process jobs with owned processes and Agent/AgentManage, every step asserted: one-shot success, a persistent follow-up that recalls the first turn's code word over the exact bound conversation, a detached follow-up with the Antigravity CLI label, usage and (when catalog rates are known) a positive estimated cost, else an unknown one, and close retiring the binding. It lists models once with a no-prompt ACP session and, for a verified effort variant such as `gemini-4-hydrogen-low`, approves that family as one model at only that effort and its listed sibling, and switches the follow-up's effort (a separate field) in the same conversation (the detached follow-up must keep it). `--fake` also checks an explicit native → ACP → fresh native handoff using a synthetic provider, checks original versus fresh all-model grants, configured-default native and managed turns with no backup on failure, and transcript canaries, exercises a newer compatible major version, verifies filtered foreground and detached tool previews stay out of parent results, cancels an active tool and checks session close and usage, and proves an older build, missing `turnUsage` on a newer build, settings drift, a different model, wrong mode and another session are each stopped before the task is sent. Exits non-zero on any failed check. | `node packages/app/scripts/smoke-subagent-antigravity.mjs` | Default `--fake`: a scripted `agy` (fictional data), loopback operator only. **Opt-in `--real`** is operator-only; see [Antigravity CLI real smoke](#antigravity-cli-real-smoke). |
| `scripts/fixture-update-apply-harness.mjs` | End-to-end `mono-agent update` on real launchd inside a fixture account home: a source checkout of this worktree's HEAD with a local bare upstream (offline install from an APFS clone of the pnpm store), a fixture console and a credential-free fixture agent (harness-owned loopback provider, `scripts/fixture-harness-loopback.mjs`) started from that checkout; the agent is made busy with a held provider stream, then a candidate commit is applied with the real CLI (busy agent interrupted and restarted before the console), a second update must have nothing to do, and `--agent` must restart only the agent. Both candidates record which pnpm their builds ran, top-level and nested: update #1 must use the compatible host pnpm, and candidate #2 pins a fixture pnpm (re-packed from the host's pnpm package above every host version, written as a fixture-local tarball) so update #3 must install and use the updater's private copy without any registry (`scripts/fixture-harness-pnpm.mjs`). Prints the exact five labels and paths, the scoped loopback-port allowlist (the console and agent API ports are chosen by `--execute`; `--plan` opens no listener and prints placeholders) and every command; the bare upstream fetches this worktree's `HEAD` (a detached worktree too) as `main`, and the fixture checkout is cloned on `main`; compares before/after snapshots of state outside it (limited evidence); records console downtime, phase timings and the runner's step log (pure evidence helpers: `scripts/fixture-harness-evidence.mjs`). `--scenario managed-clone` instead hand-makes the managed clone at the fixed fixture path `~/.mono-agent/updates/source/repo`, starts it detached at a local release tag, enrolls it with its own CLI, proves another CLI's `stop` and `web stop` are refused on its services, then that update #1 reattaches it to nightly `main` and update #3 is an ordinary in-place nightly. `--scenario npm-handoff` starts the services from a real fixture npm layout (`pnpm deploy` of the built release, offline from the fixture store, under `<fixture>/npm-global/lib/node_modules/@mono-agent/app` with its `bin/mono-agent` shim; the build checkout’s own CLI is refused enrollment with policy bytes unchanged, then the checkout is removed) on nightly, with a second agent installed and stopped; the npm CLI's status must offer the first move and its `mono-agent update` must move the running agent and the console to the managed clone it creates at the fixed path (pins, phase order, controllers, skipped stopped agent, unchanged npm package and shim, policy bound keeping opt-outs), after which the npm CLI's `stop` and `web stop` are refused on the moved services and the clone's own CLI has nothing to do, then updates in place. `--scenario npm-handoff-console` runs the same move through the console's HTTP API instead (same-Origin check, confirm, then progress polls of the same operation across the console's replacement); before Move is offered it orphans the stopped agent's controller and occupies the clone location, requires the console to list both typed, path-free readiness reasons with Move withheld, then fixes both, checks again and waits for the offer. | `node packages/app/scripts/fixture-update-apply-harness.mjs --plan [--scenario managed-clone\|npm-handoff\|npm-handoff-console]` | macOS only. `--plan` is read-only. `--execute --transcript <file> [--scenario managed-clone\|npm-handoff\|npm-handoff-console] [--deadline-minutes <n>]` (default 40; without `--scenario` it runs the default scenario) mutates real launchd inside a private fixture account home under `/private/tmp` (children get no `TMPDIR`); it only reads the owner's pnpm store and this repository. Expect ~5–10 min. Run only deliberately, after a root build. |
| `src/__tests__/fixtures/managed-subagent-proof.mjs` | Built ownership/job-store/process seam round-trip using controlled model transport. | `node packages/app/src/__tests__/fixtures/managed-subagent-proof.mjs 250` | Optional duration argument: integer milliseconds, 1–180000 (default 250). |
| `src/__tests__/fixtures/subagent-observer-srt.mjs` | Real sandboxed observation, including Git/submodule/include denial; refuses an unsandboxed fallback. | See scoped SRT invocation below. | **Opt-in real managed SRT**, functional on the host; checkout-scoped cwd, HOME, cache, TMPDIR, and Git required. |
| `src/__tests__/fixtures/worker-maintenance-smoke.mjs` | Built worker activity producer/helper round-trip; a busy ProcessJobs service prevents unattended maintenance stop. | `node packages/app/src/__tests__/fixtures/worker-maintenance-smoke.mjs` | Local child processes and `/bin/sleep`; no supervisor installation or model call. |

The CLI `npm-handoff` scenario kills the fixture updater before cutover and
lets production reconciliation prove it ended, without a harness bootout. It
then injects a failed build, whose runner also prunes the earlier discard.
Both attempts must preserve the services' incarnations and the policy and
free the checkout location. The fixture then retries without filesystem cleanup.

## Antigravity CLI real smoke

Only the operator runs this, after separately installing and signing into the
official `agy` 1.5.32 or newer (stable, with ACP v1, `turnUsage`, resume
and close). The same [Antigravity CLI policy](../../../docs/runtime/tools-and-guards.md#antigravity-cli-profiles)
applies to the default smoke: the saved settings must already cover the read-only
denies and have AI credit overages off. It never edits settings, skips
permissions or substitutes another mode. It uses telemetry-disabled ACP for
one no-prompt listing and four quota-consuming synthetic turns in an empty
absolute scratch folder. Only the required model and its verified, listed
sibling may be selected. No separate login probe runs. A known catalog rate
requires positive estimated cost evidence; unknown or incomplete metering is
not a passing price check for that model. Never run this mode in CI.

```bash
node packages/app/scripts/smoke-subagent-antigravity.mjs --real \
  --command /absolute/path/to/agy --model <exact Antigravity model ID> \
  --workdir /absolute/empty/scratch --yes
```

It prints JSON evidence (statuses, whether the follow-up recalled the
fictional code word, instance usage totals, the detached job's label, usage
and cost, and that close retired the binding) and exits non-zero unless every
check passed. It prints no prompts, answers, conversation IDs or raw events.

**Parent questions (operator only):** add `--ask-parent` to the `--real`
command above **instead** of testing read-only access. This spends quota on
four edit turns and one **unrestricted** (`--dangerously-skip-permissions`)
turn. Use an isolated test account and empty scratch directory only. Saved
settings must allow these modes, with no MCP deny or pre-approved MCP calls.
The smoke checks the question, a reply in the same conversation, a detached
question and reply, and an unrestricted question without a permission RPC.
It checks that settings bytes stay unchanged. The CLI may cache the tool
schema in its service HOME.

The offline `--fake` Antigravity smoke also checks those question flows. It uses synthetic retained job state inside
`.mono-agent/` and an explicitly validated unsafe-off configuration. It checks
explicit and inherited folders through the built Pi tools, direct store
refusal and a 9 MiB tool result clipped for web and absent from parent output.
The fake lane uses an ephemeral loopback operator and private SQLite scratch
store to check native and CLI thoughts, live job reads, reopened detail and a
clean wake. It starts no console server. It does **not** prove confinement. With a working local SRT (see
below), run `node packages/app/scripts/smoke-subagent-antigravity.mjs --fake --srt`
under the same isolated environment. This also runs a network-disabled fake ACP
server and child process with a native policy, checking a protected file and
its alias against ordinary sibling reads and writes. Unavailable SRT fails the
check; no operator account or real CLI is used.

## Real-SRT opt-in

Only run this when intentionally exercising the real sandbox. Setup may download
managed SRT. Keep runtime state inside this checkout, not the operator's HOME:

```bash
mkdir -p .mono-agent/verification/srt-local/home .mono-agent/verification/srt-local/cache .mono-agent/t
HOME="$PWD/.mono-agent/verification/srt-local/home" \
XDG_CACHE_HOME="$PWD/.mono-agent/verification/srt-local/cache" \
TMPDIR="$PWD/.mono-agent/t" \
node packages/app/dist/cli.js sandbox setup

HOME="$PWD/.mono-agent/verification/srt-local/home" \
XDG_CACHE_HOME="$PWD/.mono-agent/verification/srt-local/cache" \
TMPDIR="$PWD/.mono-agent/t" \
node packages/app/src/__tests__/fixtures/subagent-observer-srt.mjs
```

The proof asserts the exact root cwd, HOME, and TMPDIR. On Darwin, use a checkout
path short enough for SRT's Unix socket limit; the `.mono-agent/t` component is
intentionally short. An unavailable sandbox is a failed/unverified proof, not a
reason to substitute an unsandboxed run.

Stop/steer and worker-maintenance use temporary roots below `node_modules/`.
Managed-subagent and SRT proofs use `.mono-agent/verification/` and normally
clean up their own scratch on success or failure. Set
`MONO_AGENT_KEEP_VERIFICATION_SCRATCH=1` only for deliberate post-mortem retention;
never commit retained scratch. The SRT installation/cache is intentionally
reusable across invocations.

See the [core source scan policy](../../../scripts/core-scans/README.md) for
pinned scan commands, scope, and the exact exception register. The manual proofs
are not run automatically by those scans or ordinary test commands.

The subagent stop/steer and managed built-seam proofs require a fresh turn and
app dependency-closure build. They load turn factories, execution and context on
one emitted graph, including transitive source-path imports.

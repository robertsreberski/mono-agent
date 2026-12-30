# Contributing to mono-agent

## Before changing code

1. Read the root `AGENTS.md`, the affected package README, and any package-local instructions.
2. Use an isolated worktree and a feature branch. Never develop directly in the live `main` checkout.
3. Find the owning package in [`ARCHITECTURE.md`](./ARCHITECTURE.md) and [`PACKAGES.md`](./PACKAGES.md).
4. Keep the change typed, focused, and covered by behavior tests.

The workspace uses pnpm and requires Node.js 24.15.0 or newer:

```bash
npm install --global pnpm
pnpm install --frozen-lockfile
```

The exact pnpm the repository builds and publishes with is pinned in the root `packageManager`
field, and CI installs that version explicitly. pnpm 11 cannot switch versions for you, so a
different local pnpm only warns — run `node -p "require('./package.json').packageManager"` and
install that version if you need to match CI byte for byte.

## Common commands

Run focused package commands while iterating:

```bash
pnpm --filter @mono-agent/app run typecheck
pnpm --filter @mono-agent/app run test
pnpm --filter @mono-agent/app run build
```

Replace the filter with the package that owns the change. Before opening a PR, run the risk-based lane documented in `skills/verify-green/SKILL.md`; `pnpm run verify:all` is the repository-wide verdict.

Useful repository checks:

```bash
pnpm run check:architecture
pnpm run check:docs
pnpm run check:consumer-docs-consistency
pnpm run check:codex-discoverability
```

`dist/` is gitignored and no build step clears it, so a long-lived checkout keeps compiled
output for sources that were deleted. Run `pnpm run clean` before a release build so nothing
stale is packed; `release:pack` fails closed and names the offending files when it was skipped.
It is deliberately not part of `pnpm run build` because it discards each package's
`.tsbuildinfo` and forces a full rebuild of the graph.

## Repository-wide verification

Use the combined repository and golden-consumer gate when you need one final verdict:

```bash
pnpm install --frozen-lockfile
pnpm run verify:all
```

`pnpm run verify:all` runs the repository gate, then validates the committed
golden consumer fixtures for `local-agent-alpha` and `local-agent-beta`. The consumer
checks use redacted fixtures, `liveness:false`, no network probes, and no
secrets by default.

Hosted CI uses the Node.js support floor from `.nvmrc`. `Verify` runs three
independent test groups: installer/release/repository scripts, app and its CLI
scaffolder, and all other workspace packages. Each group builds on its own
runner; the scripts group reuses that build. `Checks and packaging` runs the
remaining checks, typecheck, and tarball/packed-consumer validation (including
`--require-minimum`). A PR's release dry run builds and packs independently,
and `Required verdict` requires every group alongside the site/browser jobs.
The macOS job checks reproducible native launcher bytes and the real launchd
bundle's signing and launch behavior. It runs when inputs to that proof change
or CI cannot compare the tested tree safely. Main pushes do not cancel another
commit's CI.
A skipped launcher job means that change left the proof inputs alone, not that
an earlier commit's proof passed. The npm release gate requires the actual
macOS proof on the tagged commit's main run, not a skipped job or a PR run.

The separate installer workflow always runs the Linux fixtures and shellcheck.
It requests a macOS runner only when installer inputs change or when it cannot
compare revisions safely.

To run only the consumer fixture contracts:

```bash
pnpm run verify:consumers
```

To add a deeper read-only audit of a downstream checkout's run artifacts:

```bash
pnpm run verify:consumers -- --consumer /path/to/downstream-agent
```

Focused checks remain useful while debugging a specific failure:

```bash
pnpm install --frozen-lockfile
pnpm run check:architecture
pnpm run build
pnpm run typecheck
pnpm test
git diff --check
```

For package-level work:

```bash
pnpm --filter @mono-agent/turn run build
pnpm --filter @mono-agent/turn run typecheck
pnpm --filter @mono-agent/turn run test
```

Replace `@mono-agent/turn` with the package under test.

## Generated documentation

Run only the generator for the surface you changed:

```bash
pnpm run generate:package-docs
pnpm run generate:public-api-docs
pnpm run generate:config-reference
```

Generated regions are marked in their files. Edit the catalog, exports, or config metadata that owns the content; do not patch the generated inventory by hand.

## Pull requests

- All tracked changes land through a PR.
- File an `Unreleased` entry in `CHANGELOG.md` for every user-visible change, or opt out with a `Changelog: none` line when there is none (`skills/changelog/SKILL.md`).
- Explain the behavior change, package boundary, verification, and any accepted risk.
- Give every review finding a disposition: fixed, follow-up issue, or rejected with a reason.
- Do not release, publish, deploy, or restart consumers unless the request explicitly includes that step.
- Never commit `.env` files, provider credentials, tokens, generated auth stores, or local `.mono-agent` state.

Security reports and the local-secret cleanup checklist are in [`SECURITY.md`](./SECURITY.md).

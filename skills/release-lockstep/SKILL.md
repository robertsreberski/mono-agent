---
name: release-lockstep
description: Cut and registry-verify a lockstep npm release of all @mono-agent packages. Use when asked to release, publish to npm, cut vX.Y.Z, or bump the version. A release never implies consumer deployment.
---

# Lockstep npm release

This workflow ends when the tag is published and the public registry is
verified. Restarting the primary instance, other mono-agent instances, separate-product agents, or
the web console is separate work and happens only when explicitly requested.

All catalog-publishable packages release in lockstep.
`scripts/release/validate-release.mjs` requires every publishable package
version to equal the tag and every internal dependency to use the exact matching
workspace range.

**Lockstep set:** all **20 `publishable: true` packages** in
`scripts/package-catalog.mjs` release together: 14 core packages (entries without
a `tier`), 1 `tier: "alias"` package (`create-mono-agent` under `packages/*`), and
5 `tier: "plugin"` extras under `extras/*` (channel-a2a, orchestrator,
docs-mcp, channel-messenger, and channel-whatsapp). Plugin
extras are version-bumped and published alongside core.

## 1. File the release notes

Cut the accumulated `## Unreleased` entries into the new version section
before bumping anything (see `skills/changelog/SKILL.md`):

```bash
node scripts/release/cut-changelog.mjs --version X.Y.Z --title "Short theme" --check
node scripts/release/cut-changelog.mjs --version X.Y.Z --title "Short theme"
pnpm run check:changelog
```

The script refuses an empty `Unreleased`, a duplicate or non-greater
version, and a malformed file. The release PR then carries the notes, and
`release:validate` requires the matching `## X.Y.Z` section before the tag
can be cut.

## 2. Bump in a worktree

Set the version in every catalog-publishable manifest, exact internal workspace
range, and consumer manifest, then refresh the lockfile:

```bash
pnpm install
```

Grep hand-authored package-version constants once. Update only constants that
mirror their own package version:

```bash
grep -rnE "_VERSION\s*[:=]\s*[\"'][0-9]" packages/*/src extras/*/src --include="*.ts" | grep -v __tests__
```

## 3. Let hosted CI be the preflight

Do not run release checks locally. Commit the cut and the bump, push the
branch, and open the version PR. Its `ci.yml` run is the release gate.
Before it reaches **Required verdict**, it runs `release:validate`,
`check:architecture`, a fresh build, `release:pack`, the minimum-Node
`release:consumer`, typecheck, the changelog check, whitespace and the test
suites, all for the release tag. A fresh runner checkout has no stale `dist/`
output, so the tarballs match the sources. The tag workflow then repeats the
graph validation and tarball verification on the exact tagged commit before it
publishes.

Run a focused command locally only to diagnose a failed CI job. Do not run
`pnpm run verify:all` or the mechanical release checks as a precondition.
They duplicate the hosted gates, and on a developer machine they are slower
and prone to load-related flakes that do not reflect the release diff. If you
do build locally, run `pnpm run clean` first. `dist/` is gitignored and
never cleared, so a reused checkout can still pack compiled output for deleted
sources. That is how `@mono-agent/telegram-adapter@0.15.3` shipped
`dist/ask.js` two releases after `src/ask.ts` was removed. `release:pack`
fails closed and names the offending files.

Never merge the version PR before its required CI is green for its current
head. That run tests GitHub's merge of the head into `main`, not the branch
commit on its own. The release commit is proven only by step 4's exact `main`
push CI, which the tag workflow also enforces.

## 4. Merge, tag, and watch once

Merge the version PR and confirm the clean current `main` is at the intended
release commit. Before tagging, wait for the **Required verdict** and
**Rebuild macOS worker launcher** jobs and their `ci.yml` run to succeed on the
exact `main` push SHA. The version bump runs the macOS job. If a later commit
skipped it and you must tag that commit, choose **Re-run all jobs** on its
`main` run; a skipped macOS job blocks the release. A green release PR is
not a substitute (it can have tested a different commit). Identify the run
with `gh run list --workflow ci.yml --branch main --event push --commit "$(git rev-parse HEAD)"`
and check that run's jobs. Reconfirm `main` is still at the release commit,
then:

```bash
git tag vX.Y.Z
git push origin vX.Y.Z
gh run list --workflow "npm release" --limit 1
gh run watch <run-id>
```

The tag workflow refuses to publish unless the latest `ci.yml` push run on
`main` for the tag SHA, its **Required verdict** and its macOS launcher job are
all green. If the tag
arrived too early, rerun the tag workflow only after that exact push CI is
successful and the tag still points at current `main`. Keep `main` on the
release commit through verification: before staging, the publish job rechecks
the exact tag against current `main` and its latest CI verdict, even when a
publish-only retry reuses frozen artifacts. Credential-free verification builds
once and runs the packed-consumer check at the minimum Node version. The publish
job accepts only that verified artifact and rechecks its digests; it does not
install workspace dependencies, rebuild, or repack.

Use one watcher. If the run fails immediately for an account or billing
condition, inspect it once, stop polling, and report the external failure.
After npm publication, a read-only job verifies public metadata and runs the
published CLI smoke tests without npm credentials or OIDC permission. Only
after those checks pass does a fresh job create the GitHub Release, using the
filed `## X.Y.Z` section as the body. `main` may advance after npm publication,
but the remote version tag must still point at that same release commit.

The supported publisher is the tag workflow. A local fallback is allowed only
when the user supplied or explicitly authorized `NPM_DEV_TOKEN`, the tag points
at the clean current `main` commit, and the release build marker is valid.
First prepare the artifacts on the minimum Node version, before loading any npm
publish credential into the shell:

```bash
FROZEN_DIR="$(mktemp -d)/frozen-release"
node scripts/release/publish-release.mjs --tag vX.Y.Z --prepare-frozen "$FROZEN_DIR"
FROZEN_MANIFEST_SHA256="$(shasum -a 256 "$FROZEN_DIR/manifest.json" | cut -d ' ' -f1)"
```

Only after successful preparation, load the authorized token and publish the
same directory and digest without another build or install:

```bash
test -n "${NPM_DEV_TOKEN:-}"
NPM_CONFIG_USERCONFIG=/dev/null \
  NODE_AUTH_TOKEN="$NPM_DEV_TOKEN" \
  FROZEN_MANIFEST_SHA256="$FROZEN_MANIFEST_SHA256" \
  node scripts/release/publish-release.mjs --tag vX.Y.Z --from-verified "$FROZEN_DIR"
```

Never print the token, persist it in the repository, or retry publishing with a
different package set. The publisher freezes all tarballs, stages them, verifies
integrity, then promotes the complete set.

## 5. Verify the public registry once

The local proxy npm configuration can break npmjs reads. Use the pinned registry
or blank user config:

```bash
NPM_CONFIG_USERCONFIG=/dev/null pnpm run release:verify -- --tag vX.Y.Z
npm view @mono-agent/app version --registry https://registry.npmjs.org/
```

The release verifier covers the whole lockstep set; the single `npm view` is a
human-readable spot check. Fresh publication may take about a minute to become
visible, so let the verifier's bounded retry finish instead of starting parallel
poll loops.

## 6. Closeout

Report the release commit, tag, publish path (CI or authorized local fallback),
and registry verification. Confirm the tag workflow created the GitHub Release
from the filed `## X.Y.Z` section. Then stop. If consumer adoption was also requested,
start a separate exact-target workflow with `fleet-deploy` or that consumer's
own runbook.

When a release retires or renames a published package, add the old name and its
replacement to `scripts/release/deprecate-retired.mjs`. After the replacement is
verified on npm, dispatch the **npm deprecate retired** workflow once with
`dry_run` enabled, review the list, then once with it disabled. It uses the
release `NPM_TOKEN` and skips names that already carry the same message.

Package deprecations must retain an explicit removal version/date or permanent
retention decision in `docs/reference/deprecations.md`; remove due code, tests,
and documentation together during the target release.

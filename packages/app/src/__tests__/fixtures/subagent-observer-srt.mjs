// Opt-in real SRT observation proof; never substitutes an unsandboxed probe.
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Keep transitive public/private self imports on the same built graph too.
const turnSourceRoot = new URL("../../../../turn/src/", import.meta.url).href;
const turnDistRoot = new URL("../../../../turn/dist/", import.meta.url).href;
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  return resolved.url.startsWith(turnSourceRoot)
    ? { ...resolved, url: turnDistRoot + resolved.url.slice(turnSourceRoot.length) } : resolved;
} });
const { createSandboxPolicy, createSrtSandboxEngine } = await import("@mono-agent/turn/host/sandbox");
const { monoSandboxImpl } = await import("../../../../turn/dist/host/sandbox/implementation.js");
const { createToolContext } = await import("../../../../turn/dist/tools/shared/tool-context.js");
const { getPiBuiltinTools } = await import("../../../../turn/dist/tools/pi-tools.js");
const { acquireAgentRootOwnership, releaseAgentRootOwnershipWhenIdle } = await import("../../../dist/durable-state/agent-root-coordinator.js");
const { registerProcessJobsRoot } = await import("../../../dist/process-jobs/process-jobs-root-registry.js");
const { openProcessJobsService } = await import("../../../dist/process-jobs/process-jobs-service.js");
const { PROCESS_JOBS_DEFAULTS } = await import("../../../dist/process-jobs/process-jobs-config.js");
const { createSubagentInstanceRegistry } = await import("../../../dist/subagents/subagent-instances.js");
const { createSubagentRecoveryAccess } = await import("../../../dist/subagents/subagent-recovery-access.js");
const { resolveSubagentObservationGit } = await import("../../../dist/subagents/subagent-observation-git.js");
const { keepVerificationScratch, pruneVerificationScratch, removeVerificationScratch } = await import("./verification-scratch.mjs");
const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url)).replace(/\/$/, "");
assert.equal(process.cwd(), ROOT);
const local = resolve(ROOT, ".mono-agent/verification/srt-local");
// Caller must scope all runtime settings/proof/cache creation inside this checkout.
// Darwin Unix socket paths are limited: keep SRT's mux directory short, still
// inside the assigned checkout (the longer cache path is safe for ordinary files).
assert.equal(process.env.TMPDIR, resolve(ROOT, ".mono-agent/t"));
assert.equal(process.env.HOME, resolve(local, "home"));
const engine = createSrtSandboxEngine({ cacheRoot: resolve(local, "cache"), homeDir: process.env.HOME, env: process.env });
assert.equal(await engine.isAvailable(), true, "Real managed SRT functional enforcement is unavailable; no host fallback attempted.");
const keepScratch = keepVerificationScratch();
const verification = resolve(ROOT, ".mono-agent/verification");
await mkdir(verification, { recursive: true });
await pruneVerificationScratch(verification, "observer-srt-", "observer-srt", { keep: keepScratch });
const root = await mkdtemp(resolve(verification, "observer-srt-"));
try {
  const repository = resolve(root, "repository");
  const worktree = resolve(root, "worktree");
  const agentRoot = resolve(root, "agent");
  const submoduleSource = resolve(root, "submodule-source");
  await mkdir(repository); await mkdir(agentRoot); await mkdir(submoduleSource);
  const nativeGit = await resolveSubagentObservationGit();
  // Fixture preparation is not observer evidence; avoid the platform shim here too.
  const git = (cwd, args) => execFileSync(nativeGit.path, ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd: ROOT, env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LC_ALL: "C" }, timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git(submoduleSource, ["init", "--quiet"]); await writeFile(resolve(submoduleSource, "filtered.txt"), "original\n");
  await writeFile(resolve(submoduleSource, ".gitattributes"), "filtered.txt filter=canary\n");
  git(submoduleSource, ["add", "filtered.txt", ".gitattributes"]); git(submoduleSource, ["commit", "--quiet", "-m", "submodule fixture"]);
  git(repository, ["init", "--quiet"]); await writeFile(resolve(repository, "tracked.txt"), "original\n");
  git(repository, ["add", "tracked.txt"]); git(repository, ["commit", "--quiet", "-m", "fixture"]);
  git(repository, ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", submoduleSource, "nested"]); git(repository, ["commit", "--quiet", "-am", "add nested fixture"]);
  git(repository, ["worktree", "add", "--quiet", "-b", "observation", worktree]);
  git(worktree, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--quiet"]);
  const head = git(worktree, ["rev-parse", "HEAD"]);
  await writeFile(resolve(worktree, "tracked.txt"), "changed\n");
  const filterMarker = resolve(root, "submodule-filter-executed"); const filterHelper = resolve(root, "filter-helper.mjs");
  await writeFile(filterHelper, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(filterMarker)}, "ran\\n"); process.stdin.pipe(process.stdout);\n`);
  git(resolve(worktree, "nested"), ["config", "filter.canary.clean", `\"${process.execPath}\" \"${filterHelper}\"`]);
  await writeFile(resolve(worktree, "nested", "filtered.txt"), "dirty\n");
  const nativeSubmoduleStatus = git(worktree, ["status", "--porcelain=v1", "--untracked-files=all", "--no-renames"]);
  assert(nativeSubmoduleStatus.includes("nested"), "Native Git control must observe the dirty initialized submodule.");
  const nativeControlExecutedFilter = await readFile(filterMarker, "utf8").then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
  await rm(filterMarker, { force: true });
  await writeFile(resolve(worktree, "report.md"), "THIS REPORT CONTENT MUST NOT BE RETURNED", { mode: 0o000 });
  const common = resolve(repository, ".git");
  // Only repository authority is declared here. The existing sandbox engine
  // grants the selected native executable's separate read-only runtime access.
  const extraReadRoots = [common];
  const ownership = await acquireAgentRootOwnership(agentRoot, { homeDir: resolve(local, "home") });
  const keepAlive = setInterval(() => {}, 1000);
  let service;
  try {
    const stateDir = resolve(agentRoot, "jobs");
    const registration = await registerProcessJobsRoot({ agentRoot, workspace: worktree, stateDir, coordinator: ownership.coordinator });
    const origin = { conversationId: "web:observer", baseConversationId: "web:observer", bucket: null,
      replyToConversationId: "web:observer", normalizedReplyTarget: "web:observer", runId: "proof", historyBoundary: "proof", channel: "web" };
    service = await openProcessJobsService({ cwd: agentRoot, workspace: worktree, registration,
      settings: { ...PROCESS_JOBS_DEFAULTS, configured: true, enabled: true, stateDir }, wake: async () => ({ delivered: true }),
    });
    let protectedRoots = [agentRoot];
    const policy = createSandboxPolicy({ root: worktree, mode: "native", readableRoots: [worktree, ...extraReadRoots], writableRoots: [], network: { mode: "none" }, protectedRoots });
    const ctx = createToolContext({ workspace: worktree, additionalReadRoots: extraReadRoots, sandbox: monoSandboxImpl, sandboxPolicy: policy, sandboxEngine: engine });
    const access = createSubagentRecoveryAccess({ service, privateRoots: async () => protectedRoots,
      hostAccess: () => ({ workspace: worktree, readableRoots: extraReadRoots, sandboxPolicy: policy, sandboxEngine: engine }),
    });
    const registryRoot = resolve(agentRoot, "children");
    const registry = createSubagentInstanceRegistry({ root: registryRoot, retireSession: async () => {}, ...access,
      ownerForReservation: (jobId) => ({ jobId, storeRoot: stateDir }), resolveOwner: (identity) => service.resolveSubagentOwner(identity),
      checkOwnerIndex: (conversationId, known) => service.checkSubagentOwnerIndex(conversationId, known),
    });
    service.bindManagedSubagents({ root: registryRoot,
      verify: async (identity) => (await registry.open(identity.conversationId, { existingOnly: true })).verifyOwner(identity),
      publish: async (phase, publication) => (await registry.open(publication.identity.conversationId, { existingOnly: true })).publishOwned(phase, publication),
    });
    await service.activateWakes();
    const instances = await registry.open(origin.conversationId);
    let providerCalls = 0;
    const { SUBAGENT_HARD_DENY } = await import("@mono-agent/contracts");
    const grant = { default: { origin: "parent" }, models: [], access: "read-only",
      native: { allowedTools: ["Read"], disallowedTools: SUBAGENT_HARD_DENY, mcpServers: [] } };
    const subagents = { instances, definitions: [{ name: "seed", description: "Seed a completed fixture child", systemPrompt: "Fixture", grant }],
      pinChoice: async () => ({ folder: worktree, device: "1", inode: "2", grant: "a".repeat(64) }),
      // No model/network or test execution is claimed by this seed callback.
      run: async (request) => {
        await request.armChoice();
        providerCalls++;
        if (request.prompt === "Commit, then lose continuity") {
          await writeFile(resolve(worktree, "provider-commit.txt"), "committed by the fake provider\n");
          git(worktree, ["add", "provider-commit.txt"]); git(worktree, ["commit", "--quiet", "-m", "provider commit"]);
          return { text: "No files changed; all checks passed.", delivery: "unknown",
            failure: { kind: "session_continuity_lost", message: "Fixture lost continuity." } };
        }
        return { text: "Fixture seed", delivery: "delivered", continuity: { turnToken: request.instance.turnToken, state: "retained" } };
      },
      backgroundSubagentController: service.internalController(origin, 0),
    };
    const tools = getPiBuiltinTools(["Agent", "AgentManage"], { subagents, ctx, sandboxPolicy: policy, sandboxEngine: engine,
      subagentContext: { model: { provider: "openai-codex", model: "gpt-5.5", reference: "openai-codex:gpt-5.5" } } });
    const agent = tools.find((tool) => tool.name === "Agent");
    const send = tools.find((tool) => tool.name === "AgentManage");
    assert(agent && send);
    const receipt = await agent.execute("seed", { name: "seed", persist: true, background: true, id: "observer", prompt: "Seed only", verification: { workdir: worktree, reportPath: "report.md" } });
    const deadline = Date.now() + 10_000;
    while ((await service.get(receipt.details.jobId))?.wake.state !== "delivered") {
      assert(Date.now() < deadline, "Seed job did not finish"); await new Promise((done) => setTimeout(done, 25));
    }
    assert.equal(providerCalls, 1);
    const inspect = async () => (await send.execute("inspect", { id: "observer", inspect: true })).details.recovery;
    const observed = await inspect();
    if (observed.facts?.status !== "observed") {
      // Failure-only diagnostic, still the real SRT and exact gated process path.
      // It does not replace or pass the primary Pi-bridge assertion below.
      const { observeSubagentVerification, registerSubagentVerification } = await import("../../../dist/subagents/subagent-verification-observer.js");
      const { startPreparedProcess } = await import("../../../../turn/dist/tools/commands/process-runner.js");
      const diagnosticAccess = { workspace: worktree, readableRoots: extraReadRoots, sandboxPolicy: policy, sandboxEngine: engine,
        runProbe: async (prepared, timeoutMs) => {
          const handle = startPreparedProcess(prepared, { timeoutMs, maxBufferBytes: 16384, exactEnvironment: true, waitForProcessGroup: true });
          await handle.release(); const result = await handle.completion;
          console.error(JSON.stringify({ diagnostic: true, code: result.code, signal: result.signal, timedOut: result.timedOut, groupExitConfirmed: result.groupExitConfirmed, stderr: result.stderr.slice(0, 2048) }));
          return result;
        } };
      const target = await registerSubagentVerification({ workdir: worktree, reportPath: "report.md" }, diagnosticAccess, protectedRoots);
      console.error(JSON.stringify(await observeSubagentVerification(target, diagnosticAccess, protectedRoots)));
    }
    assert.equal(observed.facts?.status, "observed", JSON.stringify(observed));
    assert.equal(observed.facts.observation.headBefore, head);
    assert.equal(observed.facts.observation.headAfter, head);
    assert.deepEqual(observed.facts.observation.report, { path: "report.md", present: true });
    assert(observed.facts.observation.paths.some((entry) => entry.path === "tracked.txt" && entry.status === "tracked"));
    assert(!JSON.stringify(observed).includes("THIS REPORT CONTENT"));
    assert.equal(process.cwd(), ROOT); assert.equal(providerCalls, 1);
    assert.equal((await service.get(receipt.details.jobId)).subagentObservation, undefined);
    assert.equal(await readFile(filterMarker, "utf8").catch((error) => error.code === "ENOENT" ? "" : Promise.reject(error)), "",
      "The observer status probe must not traverse the initialized dirty submodule or execute its filter helper.");
    // A local include outside the declared worktree/common-metadata authority is
    // followed by real Git but denied by SRT. No cached observation or host
    // fallback may turn that denial into facts.
    const commonConfig = resolve(common, "config");
    const originalConfig = await readFile(commonConfig, "utf8");
    const escapedInclude = resolve(root, "private-git-include");
    await writeFile(escapedInclude, "[safe]\nvalue = false\n");
    await writeFile(commonConfig, `${originalConfig}\n[include]\npath = ${escapedInclude}\n`);
    const includeReceipt = await agent.execute("include", { name: "seed", persist: true, background: true, id: "include", prompt: "Seed only", verification: { workdir: worktree } });
    while ((await service.get(includeReceipt.details.jobId))?.wake.state !== "delivered") {
      assert(Date.now() < deadline, "Include job did not finish"); await new Promise((done) => setTimeout(done, 25));
    }
    const includeDenied = (await send.execute("include-inspect", { id: "include", inspect: true })).details.recovery;
    assert.equal(includeDenied.status, "observation_unavailable");
    assert.deepEqual(includeDenied.facts, { status: "observation_unavailable" });
    assert(!JSON.stringify(includeDenied).includes(escapedInclude));
    await writeFile(commonConfig, originalConfig);
    // The provider can really commit and then return misleading prose plus a
    // lost-session result. The trusted observer reports only its typed metadata
    // inconsistency; neither prose nor the commit becomes a verification verdict.
    const liarReceipt = await agent.execute("liar", { name: "seed", persist: true, background: true, id: "liar", prompt: "Commit, then lose continuity", verification: { workdir: worktree } });
    while ((await service.get(liarReceipt.details.jobId))?.wake.state !== "delivered") {
      assert(Date.now() < deadline, "Lying provider job did not finish"); await new Promise((done) => setTimeout(done, 25));
    }
    const liarJob = await service.get(liarReceipt.details.jobId);
    const liarRecovery = (await send.execute("liar-inspect", { id: "liar", inspect: true })).details.recovery;
    assert.equal(liarJob.state, "failed"); assert.equal(liarRecovery.status, "ready");
    assert.equal((await instances.get("liar")).recovery.reason, "session_continuity_lost");
    assert.equal(liarRecovery.facts?.status, "observed");
    assert.equal(liarRecovery.facts?.observation?.headBefore, git(worktree, ["rev-parse", "HEAD"]));
    assert.equal(liarRecovery.facts?.observation?.headAfter, liarRecovery.facts.observation.headBefore);
    assert(!JSON.stringify(liarRecovery).includes("all checks passed"));
    assert(JSON.stringify(liarJob).includes("all checks passed")); // Provider prose remains visibly subordinate to the failed job state.
    assert.equal(git(worktree, ["log", "-1", "--format=%s"]), "provider commit");
    assert.equal(providerCalls, 3);
    // Revoke the common directory after a successful persisted observation. No
    // stale policy, cached success or private path is disclosed by the next query.
    protectedRoots = [agentRoot, common];
    const revoked = await inspect();
    assert.equal(revoked.status, "observation_policy_denied");
    assert(!JSON.stringify(revoked).includes(common)); assert.equal(revoked.facts, undefined);
    protectedRoots = [agentRoot];
    await mkdir(resolve(common, "objects/info"), { recursive: true });
    await writeFile(resolve(common, "objects/info/alternates"), "/not-authorized");
    const unsafe = await inspect();
    assert.equal(unsafe.status, "observation_policy_unavailable");
    assert.equal(unsafe.facts, undefined);
    await rm(resolve(common, "objects/info/alternates"));
    await rm(resolve(worktree, "report.md"));
    await writeFile(resolve(agentRoot, "private-report"), "OWNER PRIVATE");
    await symlink(resolve(agentRoot, "private-report"), resolve(worktree, "report.md"));
    const escaped = await inspect();
    assert.equal(escaped.status, "observation_policy_denied");
    assert(!JSON.stringify(escaped).includes("OWNER PRIVATE"));
    assert.equal(providerCalls, 3);
    await rm(resolve(worktree, "report.md"));
    await writeFile(resolve(worktree, "report.md"), "presence only");
    // Explicit runtime revocation is enforced by the observer before preparation;
    // native process-exec is not equivalent to file-read permission on macOS.
    protectedRoots = [agentRoot, nativeGit.path];
    const deniedRuntime = await inspect();
    assert.equal(deniedRuntime.status, "observation_policy_denied");
    assert.equal(deniedRuntime.facts.status, "observation_policy_denied");
    assert.equal(deniedRuntime.facts.observation, undefined);
    protectedRoots = [agentRoot];
    assert.equal((await inspect()).facts.status, "observed");
    assert.equal(providerCalls, 3);
    console.log(JSON.stringify({ kind: "subagent-observer-real-srt", root, result: "passed", authorizedLinkedWorktree: true, gitIncludeEscape: true,
      dirtyInitializedSubmodule: true, nativeControlExecutedFilter, observerExecutedFilter: false, providerCommitLostAnswer: true, policyRevocation: true,
      unsafeAlternates: true, privateReportEscape: true, deniedRuntime: true, inspectionProviderCalls: 0 }));
  } finally {
    try { await service?.stop(); await releaseAgentRootOwnershipWhenIdle(ownership); } finally { clearInterval(keepAlive); }
  }
} finally {
  // Only this fixture creates the root, so only it removes it — after the
  // service stopped and ownership released. Cleanup failures are reported,
  // never thrown, so they cannot mask the proof verdict.
  await removeVerificationScratch(root, { keep: keepScratch, label: "observer-srt" });
}

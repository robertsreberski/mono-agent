#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MINIMUM_NODE_VERSION } from "./node-version.mjs";
import { runVerifyConsumers } from "./verify-consumers.mjs";

export const CI_RELEASE_TAG_EXPRESSION = "${{ steps.release-smoke.outputs.tag }}";

/**
 * Intentional semantic differences from the combined CI verification lanes.
 *
 * scripts/__tests__/verify-all.test.mjs checks the complete ordered action,
 * environment, and gate sequence across Verify and Checks and packaging.
 * The separate site/browser jobs, pinned macOS native rebuild and Release
 * dry run are hosted lanes, not portable local repo gates.
 */
export const VERIFY_GATE_DELTA = Object.freeze({
  ciSetup: Object.freeze([
    Object.freeze({
      key: "checkout",
      after: null,
      reason: "CI checks out the source tree; local verify:all runs in the caller's existing checkout.",
    }),
    Object.freeze({
      key: "Node setup",
      after: "checkout",
      reason: "CI selects the Node support floor from .nvmrc; local verify:all uses the active supported runtime.",
    }),
    Object.freeze({
      key: "pnpm setup",
      after: "Node setup",
      reason: "CI installs the pinned pnpm in its clean runner; local verify:all assumes the pinned pnpm is already available.",
    }),
    Object.freeze({
      key: "dependency install",
      after: "check:node",
      reason: "CI installs the frozen workspace after proving the Node floor; local verify:all uses the caller's installed workspace.",
    }),
    Object.freeze({
      key: "release-tag derivation",
      after: "check:consumer-docs-consistency",
      reason: "CI exports the manifest-derived smoke tag for later steps; local verify:all reads that manifest value in-process.",
    }),
  ]),
  commandDifferences: Object.freeze([
    Object.freeze({
      label: "check:secrets",
      ci: Object.freeze({
        label: "check:secrets",
        command: "docker",
        args: Object.freeze([
          "run",
          "--rm",
          "-v",
          "$PWD:/repo",
          "ghcr.io/gitleaks/gitleaks:v8.30.1",
          "dir",
          "--redact",
          "--no-banner",
          "--config",
          "/repo/.gitleaks.toml",
          "/repo",
        ]),
      }),
      verifyAll: Object.freeze({
        label: "check:secrets",
        command: "pnpm",
        args: Object.freeze(["run", "check:secrets"]),
      }),
      reason: "CI runs the pinned gitleaks container; the local gate uses the host-aware check:secrets wrapper.",
    }),
    Object.freeze({
      label: "check:node",
      ci: Object.freeze({
        label: "check:node",
        command: "node",
        args: Object.freeze(["scripts/node-version.mjs"]),
      }),
      verifyAll: Object.freeze({
        label: "check:node",
        command: "pnpm",
        args: Object.freeze(["run", "check:node"]),
      }),
      reason: "CI invokes the same check directly to prove the floor before pnpm can auto-install the workspace.",
    }),
    Object.freeze({
      label: "test",
      ci: Object.freeze({
        label: "test",
        command: "pnpm",
        args: Object.freeze(["run", "test:ci:${{ matrix.suite }}"]),
      }),
      verifyAll: Object.freeze({
        label: "test",
        command: "pnpm",
        args: Object.freeze(["run", "test"]),
      }),
      reason: "CI partitions the same coverage over script, app and remaining workspace test groups.",
    }),
  ]),
  relocatedCommandDifferences: Object.freeze([
    Object.freeze({
      label: "check:pnpm-policy",
      ci: Object.freeze({
        label: "check:pnpm-policy",
        command: "node",
        args: Object.freeze(["scripts/pnpm-release-age-policy.mjs"]),
      }),
      ciAfter: "pnpm setup",
      verifyAll: Object.freeze({
        label: "check:pnpm-policy",
        command: "pnpm",
        args: Object.freeze(["run", "check:pnpm-policy"]),
      }),
      verifyAllAfter: "check:node",
      reason: "CI runs the policy script directly before invoking pnpm; local verify:all proves the Node floor first, then uses the package-script wrapper.",
    }),
    Object.freeze({
      label: "check:dependency-vulnerabilities",
      ci: Object.freeze({
        label: "check:dependency-vulnerabilities",
        command: "pnpm",
        args: Object.freeze(["run", "check:dependency-vulnerabilities"]),
      }),
      ciAfter: "dependency install",
      verifyAll: Object.freeze({
        label: "check:dependency-vulnerabilities",
        command: "pnpm",
        args: Object.freeze(["run", "check:dependency-vulnerabilities"]),
      }),
      verifyAllAfter: "check:licenses",
      reason: "CI runs the production advisory gate immediately after its frozen install; local verify:all runs it after license policy.",
    }),
  ]),
});

export function createRepoGate({ releaseTag, nodeVersion = process.versions.node }) {
  const packedConsumerArgs = ["run", "release:consumer", "--", "--tag", releaseTag];
  if (nodeVersion === MINIMUM_NODE_VERSION) {
    packedConsumerArgs.push("--require-minimum");
  }

  return [
    { label: "check:node", command: "pnpm", args: ["run", "check:node"] },
    { label: "check:pnpm-policy", command: "pnpm", args: ["run", "check:pnpm-policy"] },
    { label: "check:secrets", command: "pnpm", args: ["run", "check:secrets"] },
    { label: "check:oss-hygiene", command: "pnpm", args: ["run", "check:oss-hygiene"] },
    { label: "check:licenses", command: "pnpm", args: ["run", "check:licenses"] },
    {
      label: "check:dependency-vulnerabilities",
      command: "pnpm",
      args: ["run", "check:dependency-vulnerabilities"],
    },
    { label: "check:codex-discoverability", command: "pnpm", args: ["run", "check:codex-discoverability"] },
    {
      label: "check:consumer-docs-consistency",
      command: "pnpm",
      args: ["run", "check:consumer-docs-consistency"],
    },
    {
      label: "check:getting-started-version-pins",
      command: "pnpm",
      args: ["run", "check:getting-started-version-pins"],
    },
    { label: "check:docs", command: "pnpm", args: ["run", "check:docs"] },
    { label: "check:changelog", command: "pnpm", args: ["run", "check:changelog"] },
    { label: "release:validate", command: "pnpm", args: ["run", "release:validate", "--", "--tag", releaseTag] },
    { label: "check:architecture", command: "pnpm", args: ["run", "check:architecture"] },
    { label: "build", command: "pnpm", args: ["run", "build"] },
    { label: "check:doc-snippets", command: "pnpm", args: ["run", "check:doc-snippets"] },
    { label: "check:deep-imports", command: "pnpm", args: ["run", "check:deep-imports"] },
    {
      label: "verify:consumers",
      command: "pnpm",
      args: ["run", "verify:consumers", "--skip-build"],
      runner: "verifyConsumers",
    },
    { label: "scan:dead-code", command: "pnpm", args: ["run", "scan:dead-code"] },
    { label: "release:pack", command: "pnpm", args: ["run", "release:pack", "--", "--tag", releaseTag] },
    { label: "release:consumer", command: "pnpm", args: packedConsumerArgs },
    { label: "typecheck", command: "pnpm", args: ["run", "typecheck"] },
    { label: "test", command: "pnpm", args: ["run", "test"] },
    { label: "Whitespace against merge base", command: "node", args: ["scripts/check-committed-whitespace.mjs"] },
  ];
}

export function readReleaseSmokeTag(cwd, readFile = readFileSync) {
  const manifest = JSON.parse(readFile(resolve(cwd, "packages/app/package.json"), "utf8"));
  if (typeof manifest.version !== "string" || manifest.version.length === 0) {
    throw new Error("packages/app/package.json must contain a version for release smoke checks.");
  }
  return `v${manifest.version}`;
}

export function parseVerifyAllArgs(argv) {
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      return { help: true };
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { help: false };
}

export async function runVerifyAll(options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const cwd = options.cwd ?? process.cwd();
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const runCommand = options.runCommand ?? runCommandStdio;
  const verifyConsumers = options.verifyConsumers ?? runVerifyConsumers;

  let parsed;
  try {
    parsed = parseVerifyAllArgs(argv);
  } catch (error) {
    stderr.write(`${reasonOf(error)}\n\n${usage()}\n`);
    stdout.write(renderFinalSummary({ repoOk: false, alphaOk: false, betaOk: false }));
    return { exitCode: 1 };
  }

  if (parsed.help) {
    stdout.write(`${usage()}\n`);
    return { exitCode: 0 };
  }

  const releaseTag = options.releaseTag ?? readReleaseSmokeTag(cwd);
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  let repoOk = true;
  let consumersAttempted = false;
  let consumersOk = false;
  let alphaOk = false;
  let betaOk = false;
  for (const command of createRepoGate({ releaseTag, nodeVersion })) {
    if (command.runner === "verifyConsumers") {
      consumersAttempted = true;
      const consumerResult = await verifyConsumers({
        argv: command.args.slice(2),
        cwd,
        stdout,
        stderr,
        runCommand,
        writeOutput: true,
      });
      alphaOk = consumerResult.statusByLabel.get("local-agent-alpha contract") === true;
      betaOk = consumerResult.statusByLabel.get("local-agent-beta contract") === true;
      consumersOk = consumerResult.exitCode === 0 && alphaOk && betaOk;
      if (!consumersOk) {
        repoOk = false;
        stderr.write("Consumer gate failed at verify:consumers; later repo gates skipped.\n");
        break;
      }
      continue;
    }

    const result = await runCommand(command.command, command.args, { cwd, label: command.label });
    if (result !== 0) {
      repoOk = false;
      stderr.write(`Repo gate failed at ${command.label}.\n`);
      break;
    }
  }

  if (!consumersAttempted) {
    stderr.write("Consumer verification skipped because the repo gate is not green.\n");
  }

  stdout.write(renderFinalSummary({ repoOk, alphaOk, betaOk }));
  return {
    exitCode: repoOk && consumersOk ? 0 : 1,
  };
}

export function renderFinalSummary(input) {
  const verificationOk = input.repoOk && input.alphaOk && input.betaOk;
  return [
    "final summary",
    `repo ${input.repoOk ? "ok" : "fail"}`,
    `local-agent-alpha contract ${input.alphaOk ? "ok" : "fail"}`,
    `local-agent-beta contract ${input.betaOk ? "ok" : "fail"}`,
    `verification ${verificationOk ? "green" : "failed"}`,
  ].join("\n") + "\n";
}

async function runCommandStdio(command, args, options) {
  return await new Promise((resolveExit) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: "inherit",
    });
    child.on("error", () => resolveExit(1));
    child.on("close", (code) => resolveExit(code ?? 1));
  });
}

function usage() {
  return [
    "Usage:",
    "  pnpm run verify:all",
    "",
    "Runs the CI-aligned repo gate, including consumer/docs consistency, pnpm and dependency-vulnerability policy checks, consumer contracts immediately after build, release validation, package packing, and a packed-consumer smoke test.",
  ].join("\n");
}

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}

const isCli = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isCli) {
  const result = await runVerifyAll();
  process.exitCode = result.exitCode;
}

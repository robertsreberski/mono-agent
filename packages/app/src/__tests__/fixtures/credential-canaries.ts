import { expect } from "vitest";

import { scrubRunnerLogMessage } from "../../service/update/apply-runner-log.js";

/**
 * Fictional credentials as npm and pnpm can print them (an auth setting, a
 * registry URL with userinfo, a token, a tail cut inside a URL, an unlabeled
 * hex token). None may
 * reach any updater-owned sink: the runner log, the journal, CLI text or JSON.
 */
/** An unlabeled 40-character lowercase hex credential (looks like a commit SHA); low-entropy so secret scanners do not flag the fixture. */
const HEX_CANARY = "cafe".repeat(10);

export const CANARIES = ["AUTHCANARY1", "PASSCANARY2", "s3cretCANARY4", HEX_CANARY, "TOKENCANARY3"] as const;

export const CANARY_OUTPUT = {
  stdout: [
    "npm notice //registry.example.invalid/:_authToken=AUTHCANARY1",
    "Progress: resolved 12, reused 12, downloaded 0, added 0",
    "GET https://morgan:PASSCANARY2@registry.example.invalid/@example/pkg/-/pkg-1.0.0.tgz",
    // A long scoped package name: ordinary text no heuristic may mistake for (or hide behind) a credential.
    "ERR_PNPM_FETCH_404 GET https://registry.example.invalid/@example-organization/build-tooling-configuration-presets-for-workspaces: Not Found - 404",
  ].join("\n"),
  stderr: [
    "ERR_PNPM_FETCH_401 with npm_TOKENCANARY3aaaaaaaaaaaaaaaaaaaaaaaaaa",
    "ser:s3cretCANARY4@registry.example.invalid/pnpm",
    // An unlabeled 40-character lowercase hex credential (looks like a commit SHA).
    "npm error code E401",
    `npm error Unable to authenticate, your authentication token seems to be invalid: ${HEX_CANARY}`,
  ].join("\n"),
};

/** No canary in any sink; runner-log lines are checked as the log writes them too. */
export function expectNoCanary(sinks: Readonly<Record<string, unknown>>, logNotes: readonly string[] = []): void {
  const rendered = { ...sinks, runnerLog: logNotes.map(scrubRunnerLogMessage), notes: logNotes };
  for (const [name, value] of Object.entries(rendered)) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const canary of CANARIES) expect(text, `${name} leaked ${canary}`).not.toContain(canary);
  }
}

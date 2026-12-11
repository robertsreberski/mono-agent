import { describe, expect, it } from "vitest";

import { noteChildResult } from "../service/update/apply-build.js";
import { scrubRunnerLogMessage } from "../service/update/apply-runner-log.js";
import { childErrorCodes, scrubCredentials } from "../service/update/diagnostic-scrub.js";
import { CANARIES, CANARY_OUTPUT } from "./fixtures/credential-canaries.js";

// Fictional credentials only.
describe("update diagnostic scrubbing", () => {
  it("drops userinfo whose password holds a slash or an at sign, keeping only scheme and host", () => {
    const slash = scrubCredentials("fatal: could not read https://oauth2:abcSECRET/defSECRET@gitlab.example.invalid/group/repo.git");
    expect(slash).toBe("fatal: could not read https://gitlab.example.invalid/…");
    const at = scrubCredentials("GET https://morgan:p@ssSECRET@host.example.invalid/ failed");
    expect(at).toBe("GET https://host.example.invalid/… failed");
    for (const text of [slash, at]) expect(text).not.toMatch(/SECRET|oauth2|morgan|ss/u);
  });

  it("keeps the real host of a scoped-package URL and drops a bare token userinfo", () => {
    expect(scrubCredentials("404 https://registry.example.invalid/@example/pkg/-/pkg-1.0.0.tgz?sig=abc")).toBe("404 https://registry.example.invalid/…");
    expect(scrubCredentials("https://tokenSECRET@git.example.invalid:8443/repo")).toBe("https://git.example.invalid:8443/…");
    expect(scrubCredentials("https://morgan@git.example.invalid")).toBe("https://git.example.invalid");
  });
});

describe("update diagnostic scrubbing — review hardening", () => {
  it("normalizes terminal escapes and control characters BEFORE matching, so they cannot split a field", () => {
    for (const text of ["token\u001b[31m=escSECRET1", "password\u0000=nulSECRET2", "api_key\u001b]0;title\u0007=oscSECRET3"]) {
      expect(scrubCredentials(text)).not.toMatch(/SECRET/u);
    }
  });

  it("redacts underscore-delimited variable names such as NPM_TOKEN and AWS_ACCESS_KEY_ID", () => {
    const text = scrubCredentials("NPM_TOKEN=npmSECRET4 AWS_ACCESS_KEY_ID=awsSECRET5 GITHUB_TOKEN: ghSECRET6 npm_config__authToken=cfgSECRET7");
    expect(text).not.toMatch(/SECRET/u);
    expect(text).toContain("NPM_TOKEN=<redacted>");
    expect(text).toContain("AWS_ACCESS_KEY_ID=<redacted>");
  });

  it("consumes a quoted Authorization value whole", () => {
    for (const text of [
      "authorization: \"Bearer quotedSECRET8\"",
      "{\"authorization\":\"Basic quotedSECRET9\"}",
      "Authorization='Token quotedSECRET10'",
    ]) expect(scrubCredentials(text)).not.toMatch(/SECRET/u);
  });
});

describe("update diagnostic scrubbing — npm and pnpm output canaries", () => {
  // Fictional credentials: none of these may survive any updater-owned sink.
  const OUTPUT = [
    "npm notice //registry.example.invalid/:_authToken=AUTHCANARY1",
    "npm error 401 GET https://morgan:PASSCANARY2@registry.example.invalid/pnpm/-/pnpm-11.20.0.tgz",
    "ERR_PNPM_FETCH_401 using token npm_TOKENCANARY3aaaaaaaaaaaaaaaaaaaaaaaaaa",
    "ser:s3cretCANARY4@registry.example.invalid/@example/pkg",
  ];

  it("scrubs scheme-less userinfo, auth settings and well-known token formats", () => {
    const scrubbed = OUTPUT.map(scrubCredentials).join("\n");
    for (const canary of CANARIES.filter((canary) => canary.includes("CANARY"))) expect(scrubbed).not.toContain(canary);
    expect(scrubCredentials("ser:s3cretCANARY4@registry.example.invalid/x")).toBe("<credentials>@registry.example.invalid/x");
    // Ordinary output stays readable.
    expect(scrubCredentials("Progress: resolved 120, reused 118, downloaded 2, added 0")).toBe("Progress: resolved 120, reused 118, downloaded 2, added 0");
    expect(scrubCredentials("Done in 3.8s using pnpm v11.18.0")).toBe("Done in 3.8s using pnpm v11.18.0");
  });

  it("keeps only pnpm's ERR_PNPM_* and npm's error code from tool output", () => {
    expect(childErrorCodes(`${CANARY_OUTPUT.stdout}\n${CANARY_OUTPUT.stderr}`)).toEqual(["ERR_PNPM_FETCH_404", "ERR_PNPM_FETCH_401", "E401"]);
    expect(childErrorCodes("npm ERR! code ENOTFOUND\nnpm ERR! code ENOTFOUND")).toEqual(["ENOTFOUND"]);
    // Lowercase or mixed text after the prefix is not a code; nothing else is extracted.
    expect(childErrorCodes("xERR_PNPM_X ERR_PNPM_abc npm error code e401 code E401")).toEqual([]);
    expect(childErrorCodes("Lockfile is up to date, resolution step is skipped")).toEqual([]);
  });

  it("the runner log gets the step, exit and error codes, never tool output — an unlabeled hex token and a long scoped package name included", () => {
    const notes: string[] = [];
    noteChildResult((message) => { notes.push(message); }, "install", {
      code: 1, timedOut: false, truncated: true,
      // The tail was cut inside a URL, after its scheme and user name.
      stdout: `ord:PASSCANARY2@registry.example.invalid/pnpm\n${CANARY_OUTPUT.stdout}\n${OUTPUT.join("\n")}`, stderr: `ken=TOKENCANARY3\n${CANARY_OUTPUT.stderr}`,
    });
    expect(notes).toEqual([
      "step=install exit=1 timedOut=false truncated=true",
      "step=install codes=ERR_PNPM_FETCH_404,ERR_PNPM_FETCH_401,E401",
    ]);
    const logged = notes.map(scrubRunnerLogMessage).join("\n");
    for (const canary of CANARIES) {
      expect(notes.join("\n")).not.toContain(canary);
      expect(logged).not.toContain(canary);
    }
    expect(logged).not.toContain("@example-organization");
  });
});

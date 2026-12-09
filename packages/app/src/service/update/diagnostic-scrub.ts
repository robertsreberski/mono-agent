/**
 * Credential scrubbing for every sink of update-apply diagnostics: the
 * private runner log, journal details and the CLI/JSON output that shows
 * them. Child processes (git, pnpm) can print a signed tarball URL, a remote
 * with userinfo or an npm auth setting; none of it may persist. Complete URLs
 * (any scheme) keep only their scheme and host: userinfo, path, query string
 * and fragment are dropped. scp-style remotes are replaced whole, and
 * credential-bearing fields keep only their name.
 */
import { ANSI_ESCAPES, BIDI_CONTROLS, CONTROL_CHARACTERS } from "./untrusted-text.js";

// The field name may carry delimited prefixes (NPM_TOKEN, AWS_ACCESS_KEY_ID, npm_config__authToken).
const CREDENTIAL_FIELD = new RegExp(
  "([\"']?)\\b((?:[A-Za-z0-9]+[_-]+)*_?(?:auth(?:[_-]?token)?|_password|(?:access|refresh|id)[_-]?token|token|secret|client[_-]?secret|password|passwd"
  + "|api[_-]?key|private[_-]?key|access[_-]?key(?:[_-]?id)?|signature|sig|credentials?|cookie|set-cookie|session(?:[_-]?id)?"
  + "|x-amz-[a-z-]+|x-goog-[a-z-]+))\\1\\s*[=:]\\s*(\"[^\"]*\"|'[^']*'|[^\\s,;&]+)",
  "giu",
);

/**
 * Normalize first, then scrub: terminal escapes and control characters are
 * removed BEFORE matching, so an escape inside a field (`token\u001b[31m=…`)
 * can never hide it from the scrubber and be reassembled by a later sanitizer.
 */
export function scrubCredentials(text: string): string {
  return text
    .replace(ANSI_ESCAPES, "")
    .replace(BIDI_CONTROLS, "")
    .replace(/[\t\n\r]+/gu, " ")
    .replace(CONTROL_CHARACTERS, "")
    // Whole URLs: userinfo, path, query string and fragment can all carry credentials;
    // only the scheme and host survive.
    // Userinfo `user:password@` runs to the LAST "@" before whitespace or a quote (a
    // password may hold "/" or "@"); a bare `token@` has neither.
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/(?:[^\s"'<>`/@:]*:[^\s"'<>`]*@|[^\s"'<>`/@]*@)?([^\s"'<>`/?#@]*)([^\s"'<>`]*)/giu,
      (_match, scheme: string, host: string, rest: string) => `${scheme}://${host}${rest.length > 0 ? "/…" : ""}`)
    // scp-style remotes (user@host:path).
    .replace(/\b[\w.+-]+@[\w.-]+:[^\s"'<>`]+/gu, "<remote>")
    // An authorization value may carry a scheme word before the credential.
    // A quoted value (JSON, header dumps) is consumed whole, scheme word and all.
    .replace(/(["']?)\b(proxy-)?(authorization)\1\s*[=:]\s*(?:"[^"]*"|'[^']*'|(?:(?:Bearer|Basic|Token|Digest)\s+)?[^\s"',;]+)/giu, "$2$3=<redacted>")
    .replace(CREDENTIAL_FIELD, "$2=<redacted>")
    .replace(/\b(Bearer|Basic|Token)\s+(?!<redacted>)[A-Za-z0-9._~+/=-]{8,}/gu, "$1 <redacted>")
    // A remaining query string (a scheme-less URL or path).
    .replace(/\?[^\s"'<>`]*=[^\s"'<>`]*/gu, "?<redacted>");
}

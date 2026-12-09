/**
 * Credential scrubbing for every sink of update-apply diagnostics: the
 * private runner log, journal details and the CLI/JSON output that shows
 * them. Child processes (git, pnpm) can print a signed tarball URL, a remote
 * with userinfo or an npm auth setting; none of it may persist. Complete URLs
 * (any scheme) keep only their scheme and host: userinfo, path, query string
 * and fragment are dropped. scp-style remotes are replaced whole, and
 * credential-bearing fields keep only their name.
 */
const CREDENTIAL_FIELD = new RegExp(
  "([\"']?)\\b(_?auth(?:[_-]?token)?|_password|(?:access|refresh|id)[_-]?token|token|secret|client[_-]?secret|password|passwd"
  + "|api[_-]?key|private[_-]?key|access[_-]?key(?:[_-]?id)?|signature|sig|credentials?|cookie|set-cookie|session(?:[_-]?id)?"
  + "|x-amz-[a-z-]+|x-goog-[a-z-]+)\\1\\s*[=:]\\s*(\"[^\"]*\"|'[^']*'|[^\\s,;&]+)",
  "giu",
);

export function scrubCredentials(text: string): string {
  return text
    // Whole URLs: userinfo, path, query string and fragment can all carry credentials;
    // only the scheme and host survive.
    // Userinfo `user:password@` runs to the LAST "@" before whitespace or a quote (a
    // password may hold "/" or "@"); a bare `token@` has neither.
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/(?:[^\s"'<>`/@:]*:[^\s"'<>`]*@|[^\s"'<>`/@]*@)?([^\s"'<>`/?#@]*)([^\s"'<>`]*)/giu,
      (_match, scheme: string, host: string, rest: string) => `${scheme}://${host}${rest.length > 0 ? "/…" : ""}`)
    // scp-style remotes (user@host:path).
    .replace(/\b[\w.+-]+@[\w.-]+:[^\s"'<>`]+/gu, "<remote>")
    // An authorization value may carry a scheme word before the credential.
    .replace(/\b(proxy-)?(authorization)\s*[=:]\s*(?:(?:Bearer|Basic|Token|Digest)\s+)?\S+/giu, "$1$2=<redacted>")
    .replace(CREDENTIAL_FIELD, "$2=<redacted>")
    .replace(/\b(Bearer|Basic|Token)\s+(?!<redacted>)[A-Za-z0-9._~+/=-]{8,}/gu, "$1 <redacted>")
    // A remaining query string (a scheme-less URL or path).
    .replace(/\?[^\s"'<>`]*=[^\s"'<>`]*/gu, "?<redacted>");
}

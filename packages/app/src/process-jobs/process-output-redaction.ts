import { isSensitiveEnvironmentName } from "../diagnostics/redact-secrets.js";

// Digest is an auth-parameter list, never an arbitrary line of prose.
const AUTH_PARAMETER = String.raw`[A-Za-z][\w-]*[ \t]*=[ \t]*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;{}\[\]"']+)`;
const DIGEST_CREDENTIAL = new RegExp(String.raw`\bDigest\s+${AUTH_PARAMETER}(?:\s*,\s*${AUTH_PARAMETER})*`, "gu");

const PROCESS_LABEL = /\b([A-Za-z0-9_.-]*(?:api[ _-]?key|secret[ _-]?access[ _-]?key|access[ _-]?key[ _-]?id|(?:access|auth|refresh|session|id|bearer)[ _-]?token|authorization|credential|private[ _-]?key|client[ _-]?secret|passphrase|password|passwd|secret|token|cookie|session[ _-]?id)[A-Za-z0-9_.-]*)(["']?\s*[=:]\s*)(?!\[REDACTED\])("[^"]*"|'[^']*'|[^\s,;}\]]+)/giu;
// A long dashed identifier has thousands of word boundaries. On the display
// path start once per identifier and inspect the captured label only once.
const DISPLAY_LABEL = /(?<![\w.-])([\w.-]+(?:[ ]+[\w.-]+){0,3})(["']?\s*[=:]\s*)/giu;
const SENSITIVE_LABEL = /api[ _-]?key|(?:^|[ _.-])auth$|authorization|credential|private[ _-]?key|passphrase|password|passwd|secret|token|cookie|session[ _-]?id|access[ _-]?key[ _-]?id|[_.-](?:pass|pwd)$/iu;

export function isSensitiveDisplayLabel(label: string): boolean {
  return SENSITIVE_LABEL.test(label);
}

function redactDisplayLabels(text: string): string {
  const value = /"(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|[^\s,;}\]]+/uy;
  let cursor = 0, output = "";
  for (const match of text.matchAll(DISPLAY_LABEL)) {
    if (match.index < cursor || !isSensitiveDisplayLabel(match[1]!)) continue;
    const offset = match.index + match[0].length;
    if (text.startsWith("[REDACTED]", offset)) continue;
    value.lastIndex = offset;
    if (!value.test(text)) continue;
    output += text.slice(cursor, offset) + "[REDACTED]";
    cursor = value.lastIndex;
  }
  return output + text.slice(cursor);
}

/** Shared output boundary for model-authored background process jobs. */
export function redactProcessOutput(
  text: string,
  secrets: readonly string[],
  truncatedAtEnd = false,
  preview = false,
): string {
  const orderedSecrets = [...new Set(secrets)]
    .filter((secret) => secret.length > 0)
    .sort((left, right) => right.length - left.length);
  // If the ordinary marker itself contains a secret, omission is the only
  // literal representation that cannot reproduce that value.
  const literalMarker = orderedSecrets.some((secret) => "[REDACTED]".includes(secret))
    ? ""
    : "[REDACTED]";
  // KNOWN literals go first. The label rule below stops at the first separator,
  // so on `password="correct horse battery staple"` it would replace only
  // `correct` and leave the rest of a multi-word secret in place. Matching the
  // whole literal before any rule can bisect it removes that bypass; the label
  // rule then simply sees an already-redacted value and skips it.
  let redacted = replaceSecretLiterals(text, orderedSecrets, literalMarker);
  // Header names and schemes are case-insensitive only in credential position.
  redacted = redacted.replace(new RegExp(
    String.raw`(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*)(?:Digest\s+${AUTH_PARAMETER}(?:\s*,\s*${AUTH_PARAMETER})*|(?:Bearer|Basic|Token)\s+[^\s,;]+)`, "giu"),
  "$1[REDACTED]");
  redacted = redacted
    // Consume a whole PEM block when the caller has the whole output.
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu,
      "[REDACTED]")
    // Every common HTTP auth scheme, not just Bearer: matching only the scheme
    // word leaves the credential that follows it in place.
    .replace(DIGEST_CREDENTIAL, "Digest [REDACTED]")
    .replace(/\b(Bearer|Basic|Token)\s+[^\s,;]+/gu, "$1 [REDACTED]")
    .replace(/(^|\s)((?:--(?:password|passwd|pass|token|secret|api[-_]?key|auth)|-p)(?:=|\s+))(?!\[REDACTED\])("[^"]*"|'[^']*'|\S+)/giu,
      (_match, prefix: string, flag: string) => `${prefix}${flag}[REDACTED]`);
  redacted = preview ? redactDisplayLabels(redacted) : redacted.replace(PROCESS_LABEL,
    (_match, label: string, separator: string) => `${label}${separator}[REDACTED]`);
  redacted = redacted
    .replace(/\b([a-z][a-z0-9+.-]{0,63}:\/\/)([^/\s]+)@/giu, "$1[REDACTED]@");
  if (truncatedAtEnd) {
    for (const secret of orderedSecrets) {
      const maximumPrefix = Math.min(secret.length - 1, redacted.length);
      for (let length = maximumPrefix; length > 0; length -= 1) {
        if (redacted.endsWith(secret.slice(0, length))) {
          redacted = `${redacted.slice(0, -length)}${literalMarker}`;
          break;
        }
      }
    }
  }
  return redacted;
}

function replaceSecretLiterals(text: string, secrets: readonly string[], marker: string): string {
  if (secrets.length === 0) return text;
  // Reserve one UTF-16 code unit absent from both source text and every secret.
  // Sequential native literal replacements can then use that sentinel without
  // letting later rules rescan or amplify earlier redaction markers.
  const used = new Uint8Array(65_536);
  for (let index = 0; index < text.length; index += 1) used[text.charCodeAt(index)] = 1;
  for (const secret of secrets) {
    for (let index = 0; index < secret.length; index += 1) used[secret.charCodeAt(index)] = 1;
  }
  const sentinelCode = used.indexOf(0);
  if (sentinelCode < 0) return marker;
  const sentinel = String.fromCharCode(sentinelCode);
  let redacted = text;
  for (const secret of secrets) redacted = redacted.replaceAll(secret, sentinel);
  return redacted.replaceAll(sentinel, marker);
}

/**
 * Credential SHAPES that identify themselves without any surrounding label.
 *
 * Literal matching against known environment values cannot help when output is
 * consumed a line at a time: a multi-line PEM or a wrapped service-account key
 * has no single line containing the whole value. These rules do not depend on
 * seeing the value whole.
 */
const COMMON_SHAPES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/gu, "[REDACTED]"],
  [/-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, "[REDACTED]"],
  [
    /\b(gh[pousr]_[A-Za-z0-9]{16,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/gu,
    "[REDACTED]",
  ],
];

// Generic process output continues to redact opaque runs, including digests.
const CREDENTIAL_SHAPES: typeof COMMON_SHAPES = [
  ...COMMON_SHAPES,
  [/(^|\s)(?!\[REDACTED\])([A-Za-z0-9+/=_-]{40,})(?=\s|$)/gu, "$1[REDACTED]"],
];

/** Avoid holding ordinary lines for one-character coincidences with ambient secrets. */
const MIN_CROSS_LINE_SECRET_PREFIX = 4;

interface StreamingProcessOutputLine<T> {
  readonly text: string;
  readonly value: T;
}

interface QueuedProcessOutputLine<T> extends StreamingProcessOutputLine<T> {
  redact: boolean;
}

interface CredentialContinuation {
  readonly quote?: "\"" | "'";
}

const CREDENTIAL_LABEL_CONTINUATION = /\b[A-Za-z0-9_.-]*(?:api[ _-]?key|secret[ _-]?access[ _-]?key|access[ _-]?key[ _-]?id|(?:access|auth|refresh|session|id|bearer)[ _-]?token|authorization|credential|private[ _-]?key|client[ _-]?secret|passphrase|password|passwd|secret|token|cookie|session[ _-]?id)[A-Za-z0-9_.-]*(?:["']?\s*[=:]\s*)(["']?)\s*$/iu;
const CREDENTIAL_FLAG_CONTINUATION = /(?:^|\s)(?:--(?:password|passwd|pass|token|secret|api[-_]?key|auth)|-p)(?:=)?\s*(["']?)\s*$/iu;
const HTTP_AUTH_HEADER_CONTINUATION = /\b(?:Proxy-)?Authorization[ \t]*:[ \t]*(?:Digest|Bearer|Basic|Token)[ \t]*(["']?)[ \t]*$/iu;
const DIGEST_PARAMETER_CONTINUATION = new RegExp(
  String.raw`(?:\bDigest[ \t]+|^[ \t]*)${AUTH_PARAMETER}(?:[ \t]*,[ \t]*${AUTH_PARAMETER})*,[ \t]*$`, "iu");
const DIGEST_QUOTED_CONTINUATION = /\bDigest[ \t]+[A-Za-z][\w-]*[ \t]*=[ \t]*(["'])[^"']*$/u;
const HTTP_AUTH_CONTINUATION = /\b(?:Digest|Bearer|Basic|Token)[ \t]*(["']?)[ \t]*$/u;

/**
 * Stateful line redaction for output whose secrets may cross physical lines.
 *
 * The queue retains only the suffix that could still become a known secret.
 * Callers may clone it for a non-mutating, fail-closed partial snapshot.
 */
export class StreamingProcessOutputRedactor<T> {
  private readonly queue: Array<QueuedProcessOutputLine<T>> = [];
  private privateKeyOpen = false;
  private credentialContinuation: CredentialContinuation | undefined;

  constructor(
    private readonly secrets: readonly string[],
    private readonly minimumSecretPrefix = MIN_CROSS_LINE_SECRET_PREFIX,
    private readonly holdCredentialPrefixes = false,
  ) {}

  get pendingCount(): number {
    return this.queue.length;
  }

  push(line: string, value: T, truncatedAtEnd = false): readonly StreamingProcessOutputLine<T>[] {
    let redactWholeLine = false;
    if (this.credentialContinuation !== undefined) {
      if (line.trim().length > 0) {
        redactWholeLine = true;
        const quote = this.credentialContinuation.quote;
        if (quote === undefined || line.includes(quote)) {
          this.credentialContinuation = credentialContinuationForLine(line);
        }
      }
    } else {
      this.credentialContinuation = credentialContinuationForLine(line);
    }
    const redacted = this.privateKeyOpen || isPrivateKeyBegin(line) || isPrivateKeyEnd(line)
      ? line
      : redactProcessOutputLine(line, this.secrets, truncatedAtEnd);
    this.queue.push({ text: redacted, value, redact: redactWholeLine });
    return this.drain(false);
  }

  finalize(redactIncompletePrefixes = true): readonly StreamingProcessOutputLine<T>[] {
    return this.drain(true, redactIncompletePrefixes);
  }

  clear(): void {
    this.queue.length = 0;
    this.privateKeyOpen = false;
    this.credentialContinuation = undefined;
  }

  clone(): StreamingProcessOutputRedactor<T> {
    const clone = new StreamingProcessOutputRedactor<T>(
      this.secrets,
      this.minimumSecretPrefix,
      this.holdCredentialPrefixes,
    );
    clone.privateKeyOpen = this.privateKeyOpen;
    clone.credentialContinuation = this.credentialContinuation === undefined
      ? undefined
      : { ...this.credentialContinuation };
    clone.queue.push(...this.queue.map((entry) => ({ ...entry })));
    return clone;
  }

  private drain(final: boolean, redactIncompletePrefixes = true): readonly StreamingProcessOutputLine<T>[] {
    if (this.queue.length === 0) return [];
    let joined = "";
    const spans = this.queue.map((entry) => {
      const start = joined.length;
      joined += entry.text;
      return { start, end: joined.length };
    });
    const markRange = (start: number, end: number): void => {
      spans.forEach((span, index) => {
        if (span.start < end && span.end > start) this.queue[index]!.redact = true;
      });
    };

    for (const secret of this.secrets) {
      if (secret.length === 0) continue;
      let at = joined.indexOf(secret);
      while (at >= 0) {
        markRange(at, at + secret.length);
        at = joined.indexOf(secret, at + Math.max(1, secret.length));
      }
    }
    for (const [pattern] of CREDENTIAL_SHAPES) {
      for (const match of joined.matchAll(new RegExp(pattern.source, pattern.flags))) {
        const start = match.index;
        markRange(start, start + match[0].length);
      }
    }

    let holdStart = joined.length;
    for (const secret of this.secrets) {
      const maximumPrefix = Math.min(secret.length - 1, joined.length);
      for (let length = maximumPrefix; length >= this.minimumSecretPrefix; length -= 1) {
        if (!joined.endsWith(secret.slice(0, length))) continue;
        const start = joined.length - length;
        if (final) {
          if (redactIncompletePrefixes) markRange(start, joined.length);
        } else holdStart = Math.min(holdStart, start);
        break;
      }
    }
    if (this.holdCredentialPrefixes) {
      const credentialPrefix = /(?:^|\s)(?:gh[pousr]_|sk-(?:(?:ant|proj)-)?|xox[baprs]-|A(?:KIA|SIA)|eyJ)[A-Za-z0-9_+./=-]*$/u.exec(joined);
      if (credentialPrefix !== null) {
        const leadingWhitespace = /^\s/u.test(credentialPrefix[0]) ? 1 : 0;
        const start = credentialPrefix.index + leadingWhitespace;
        if (final) {
          if (redactIncompletePrefixes) markRange(start, joined.length);
        } else holdStart = Math.min(holdStart, start);
      }
    }

    const flushCount = final
      ? this.queue.length
      : spans.findIndex((span) => span.end > holdStart);
    const count = flushCount < 0 ? this.queue.length : flushCount;
    return this.queue.splice(0, count).map((entry) => {
      const beginsPrivateKey = isPrivateKeyBegin(entry.text);
      const endsPrivateKey = isPrivateKeyEnd(entry.text);
      const redactWholeLine = entry.redact || this.privateKeyOpen || beginsPrivateKey || endsPrivateKey;
      if (beginsPrivateKey) this.privateKeyOpen = true;
      if (endsPrivateKey) this.privateKeyOpen = false;
      return {
        text: redactWholeLine ? "[REDACTED]" : redactProcessOutputLine(entry.text, this.secrets),
        value: entry.value,
      };
    });
  }
}

/**
 * A physical newline is a valid separator in the whole-output credential
 * rules. Remember only that a value is expected (and an optional quote), then
 * redact complete continuation lines as they arrive. This keeps streaming at
 * least as safe without retaining an attacker-controlled number of blank or
 * quoted lines in memory.
 */
function credentialContinuationForLine(line: string): CredentialContinuation | undefined {
  for (const pattern of [
    CREDENTIAL_LABEL_CONTINUATION,
    CREDENTIAL_FLAG_CONTINUATION,
    DIGEST_PARAMETER_CONTINUATION,
    DIGEST_QUOTED_CONTINUATION,
    HTTP_AUTH_HEADER_CONTINUATION,
    HTTP_AUTH_CONTINUATION,
  ]) {
    const match = pattern.exec(line);
    if (match === null) continue;
    const quote = match[1];
    return quote === "\"" || quote === "'" ? { quote } : {};
  }
  return undefined;
}

/**
 * Redaction for output consumed LINE BY LINE, where whole-literal matching
 * against known environment values cannot fire because no single line contains
 * the complete secret.
 */
export function redactProcessOutputLine(
  line: string,
  secrets: readonly string[],
  truncatedAtEnd = false,
  preview = false,
): string {
  let redacted = redactProcessOutput(line, secrets, truncatedAtEnd, preview);
  for (const [pattern, replacement] of preview ? COMMON_SHAPES : CREDENTIAL_SHAPES) {
    redacted = redacted.replace(pattern, replacement);
  }
  if (!preview) return redacted;
  return redactDisplayShapes(redacted);
}

export function redactPreviewTokens(text: string): string {
  return text
    .replace(/https:\/\/hooks\.slack(?:-gov)?\.com\/services\/[\w/-]+/giu, "[REDACTED]")
    .replace(/(?:\bbot|\b)\d{6,12}:[\w-]{30,}/gu, "[REDACTED]")
    .replace(/\b[MNO][\w-]{22,27}\.[\w-]{6}\.[\w-]{25,}/gu, "[REDACTED]")
    .replace(/(?:AIza|npm_|glpat-|github_pat_|[sr]k_(?:live|test)_|whsec_|ya29\.)[\w-]{12,}/gu, "[REDACTED]")
    .replace(/(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/gu, "[REDACTED]");
}

function redactDisplayShapes(text: string): string {
  return redactPreviewTokens(text)
    .replace(/(?<![\w./+-])[a-zA-Z0-9+/]{38,}={0,2}(?![\w/+-])/gu, (run) => {
      if (/=$/u.test(run) || /^[a-f0-9]{40,}$/iu.test(run)) return "[REDACTED]";
      if (run.length < 40 || !/[A-Z]/u.test(run) || !/[a-z]/u.test(run) || !/\d/u.test(run)) return run;
      // A readable path component or a sequence of camel-case words with
      // a version number is commonplace in code, unlike mixed opaque data.
      if (run.includes("/") && run.split("/").some(part => /^[A-Za-z]*$/u.test(part))) return run;
      if (/[a-z]{4}/u.test(run) && /^[A-Z]?[a-z]+(?:[A-Z][a-z]+){2,}$/u.test(run.replace(/\d+/gu, ""))) return run;
      return "[REDACTED]";
    });
}

function isPrivateKeyBegin(line: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(line);
}

function isPrivateKeyEnd(line: string): boolean {
  return /-----END [A-Z0-9 ]*PRIVATE KEY-----/u.test(line);
}

/**
 * Every environment value the spawned command can actually observe that is
 * worth treating as a secret in its own output: values the host explicitly
 * injected, anything long enough to be a credential, and anything under a
 * sensitive name.
 */
export function processOutputSecrets(
  overrides: Readonly<Record<string, string | undefined>> | undefined,
): readonly string[] {
  return environmentSecrets(overrides, (name, value) =>
    value.length >= 4 || isSensitiveEnvironmentName(name));
}

/** Display only: never treat ordinary ambient words as secret literals.
 * Explicit overrides, sensitive names and credential shapes still win. */
export function displaySecrets(env: Readonly<Record<string, string | undefined>> = process.env): readonly string[] {
  const overrides = Object.fromEntries(Object.entries(env).filter(([name, value]) => value !== process.env[name]));
  return environmentSecrets(overrides, (name, value) => isSensitiveEnvironmentName(name) || isSensitiveDisplayLabel(name)
    || value.length >= 4 && !/^(?:OLD)?PWD$/iu.test(name) && /(?:^|_)(?:PASS|PWD|PIN|KEY|PAT|DSN)(?:_|$)/iu.test(name)
    || COMMON_SHAPES.some(([pattern]) => value.search(pattern) >= 0)
    || redactDisplayShapes(value) !== value);
}

/**
 * The narrower set used for model-authored free text such as a description: an
 * arbitrary four-character environment value is far more likely to be an
 * ordinary word there than a leaked credential.
 */
export function processDescriptionSecrets(
  overrides: Readonly<Record<string, string | undefined>> | undefined,
): readonly string[] {
  return environmentSecrets(overrides, (name) => isSensitiveEnvironmentName(name));
}

function environmentSecrets(
  overrides: Readonly<Record<string, string | undefined>> | undefined,
  include: (name: string, value: string) => boolean,
): readonly string[] {
  const effective = new Map(Object.entries(process.env));
  const explicitNames = new Set(Object.keys(overrides ?? {}));
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) effective.delete(name);
    else effective.set(name, value);
  }
  const values: string[] = [];
  for (const [name, value] of effective) {
    if (typeof value === "string"
      && value.length > 0
      && (explicitNames.has(name) || include(name, value))) {
      values.push(value);
    }
  }
  return [...new Set(values)].sort((left, right) => right.length - left.length);
}

/** Preserve JSON syntax: output redaction must never scan serialized delimiters. */
export function redactStructuredProcessOutput(
  text: string,
  secrets: readonly string[],
  truncatedAtEnd = false,
  // Only framework-authored root artifact metadata uses this narrower set.
  // Ambient HOME/PWD/USER values are locations here, not leaked process output.
  artifactSecrets: readonly string[] = secrets,
): string {
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch { return redactProcessOutput(text, secrets, truncatedAtEnd); }
  const visit = (value: unknown, literals = secrets, root = false): unknown => {
    if (typeof value === "string") return redactProcessOutput(value, literals);
    if (Array.isArray(value)) return value.map((entry) => visit(entry, literals));
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
        redactProcessOutput(key, literals),
        /api[ _-]?key|credential|password|passwd|passphrase|secret|token|authorization|cookie|private[ _-]?key|session[ _-]?id/iu.test(key)
          ? "[REDACTED]" : visit(entry, root && (key === "resultReference" || key === "artifacts") ? artifactSecrets : literals),
      ]));
    }
    return value;
  };
  return JSON.stringify(visit(parsed, secrets, true));
}

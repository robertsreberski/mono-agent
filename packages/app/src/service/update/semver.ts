/** Exact SemVer 2.0.0 grammar (no `v` prefix, no build metadata, no ranges). */
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/u;
const MAX_VERSION_LENGTH = 64;

interface ParsedSemver {
  readonly core: readonly [bigint, bigint, bigint];
  readonly prerelease: readonly string[];
}

export function isExactSemver(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_VERSION_LENGTH && SEMVER_PATTERN.test(value);
}

function parseSemver(value: string): ParsedSemver {
  const match = SEMVER_PATTERN.exec(value);
  if (match === null || value.length > MAX_VERSION_LENGTH) throw new Error("Not an exact SemVer version.");
  return {
    core: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)],
    prerelease: match[4] === undefined ? [] : match[4].split("."),
  };
}

/** SemVer precedence: negative when `left` is older than `right`. */
export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index]! !== b.core[index]!) return a.core[index]! < b.core[index]! ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/u.test(x);
    const yNumeric = /^\d+$/u.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

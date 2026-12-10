const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
const SENSITIVE_FILE_EXTENSIONS = [
  ".cer",
  ".crt",
  ".csr",
  ".db",
  ".db-journal",
  ".db-shm",
  ".db-wal",
  ".der",
  ".dirty.json",
  ".env",
  ".history.json",
  ".jks",
  ".kdb",
  ".kdbx",
  ".key",
  ".keystore",
  ".mobileprovision",
  ".ovpn",
  ".p12",
  ".p8",
  ".pem",
  ".pfx",
  ".pkcs12",
  ".pkcs8",
  ".ppk",
  ".sqlite",
  ".sqlite-journal",
  ".sqlite-shm",
  ".sqlite-wal",
  ".sqlite3",
  ".sqlite3-journal",
  ".sqlite3-shm",
  ".sqlite3-wal",
] as const;
const SENSITIVE_NAME_SEGMENTS = new Set([
  "apikey",
  "auth",
  "authorization",
  "cert",
  "certificate",
  "certificates",
  "credential",
  "credentials",
  "keystore",
  "keyring",
  "oauth",
  "oauth1",
  "oauth2",
  "secret",
  "secrets",
  "token",
  "tokens",
  "truststore",
]);
// Darwin's O_NOFOLLOW_ANY rejects symlinks in every path component. Node does
// not currently expose the constant, so use the stable fcntl.h value only on
// Darwin and retain post-open identity verification everywhere else.
export const DARWIN_O_NOFOLLOW_ANY = 0x20000000;

export function isSensitivePublicationComponent(component: string): boolean {
  const skeleton = wellFormed(component)
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .replace(DEFAULT_IGNORABLE, "")
    .toLowerCase();
  if (skeleton.startsWith(".")) return true;
  if (/^id_[a-z0-9]/u.test(skeleton)) return true;
  if (SENSITIVE_FILE_EXTENSIONS.some((extension) => skeleton.endsWith(extension))) return true;
  if (/^(?:authorized_keys|cacerts|kubeconfig|known_hosts|netrc|npmrc)$/u.test(skeleton)) return true;
  if (/^mono-agent(?:[._-][a-z0-9-]+)*[._-]config(?:[._-]|$)/u.test(skeleton)) return true;
  if (/^mcp(?:[._-](?:config|servers?|auth|credentials?))?\.(?:json|jsonc|ya?ml|toml)$/u.test(skeleton)) {
    return true;
  }
  const segments = skeleton.split(/[^a-z0-9]+/u).filter((value) => value.length > 0);
  if (segments.some((segment) => SENSITIVE_NAME_SEGMENTS.has(segment))) return true;
  const joined = segments.join("");
  return joined.includes("apikey")
    || joined.includes("clientsecret")
    || joined.includes("keystore")
    || joined.includes("keyring")
    || joined.includes("privatekey")
    || joined.includes("serviceaccount")
    || joined.includes("applicationdefaultcredentials")
    || joined.includes("truststore");
}

export function wellFormed(input: string): string {
  let output = "";
  for (const codePoint of input) {
    const unit = codePoint.charCodeAt(0);
    output += codePoint.length === 1 && unit >= 0xd800 && unit <= 0xdfff ? "\ufffd" : codePoint;
  }
  return output;
}

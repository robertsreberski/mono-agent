// Frozen compatibility fixture extracted from git 9971742aa: packages/app/src/service/background/background-snapshot.ts
export const BACKGROUND_SNAPSHOT_SCHEMA = "mono-agent.background-snapshot.v1";
export interface BackgroundSnapshot {
  readonly schema: typeof BACKGROUND_SNAPSHOT_SCHEMA;
  readonly configPath: string;
  readonly configFingerprint: string;
  readonly dotenvPath: string;
  readonly dotenvFingerprint: string;
  readonly identityPath: string;
  readonly identityFingerprint: string;
  readonly soulPath?: string;
  readonly soulFingerprint?: string;
  readonly mcpConfigPath?: string;
  readonly mcpConfigFingerprint?: string;
  readonly operationalEnvironmentFingerprint: string;
}

export function backgroundSnapshotFromMetadata(metadata: Record<string, unknown> | undefined): BackgroundSnapshot | undefined {
  const value = metadata?.backgroundSnapshot;
  if (!isRecord(value) || value.schema !== BACKGROUND_SNAPSHOT_SCHEMA) return undefined;
  const allowedFields = new Set([
    "schema",
    "configPath",
    "configFingerprint",
    "dotenvPath",
    "dotenvFingerprint",
    "identityPath",
    "identityFingerprint",
    "soulPath",
    "soulFingerprint",
    "mcpConfigPath",
    "mcpConfigFingerprint",
    "operationalEnvironmentFingerprint",
  ]);
  if (Object.keys(value).some((field) => !allowedFields.has(field))) return undefined;
  const fields = [
    "configPath",
    "configFingerprint",
    "dotenvPath",
    "dotenvFingerprint",
    "identityPath",
    "identityFingerprint",
    "operationalEnvironmentFingerprint",
  ] as const;
  if (fields.some((field) => typeof value[field] !== "string" || value[field].length === 0)) return undefined;
  if (
    (value.soulPath === undefined) !== (value.soulFingerprint === undefined)
    || (value.soulPath !== undefined && (typeof value.soulPath !== "string" || value.soulPath.length === 0))
    || (value.soulFingerprint !== undefined
      && (typeof value.soulFingerprint !== "string" || value.soulFingerprint.length === 0))
  ) return undefined;
  if (
    (value.mcpConfigPath === undefined) !== (value.mcpConfigFingerprint === undefined)
    || (value.mcpConfigPath !== undefined
      && (typeof value.mcpConfigPath !== "string" || value.mcpConfigPath.length === 0))
    || (value.mcpConfigFingerprint !== undefined
      && (typeof value.mcpConfigFingerprint !== "string" || value.mcpConfigFingerprint.length === 0))
  ) return undefined;
  return {
    schema: BACKGROUND_SNAPSHOT_SCHEMA,
    configPath: value.configPath as string,
    configFingerprint: value.configFingerprint as string,
    dotenvPath: value.dotenvPath as string,
    dotenvFingerprint: value.dotenvFingerprint as string,
    identityPath: value.identityPath as string,
    identityFingerprint: value.identityFingerprint as string,
    ...(value.soulPath === undefined
      ? {}
      : { soulPath: value.soulPath as string, soulFingerprint: value.soulFingerprint as string }),
    ...(value.mcpConfigPath === undefined
      ? {}
      : {
          mcpConfigPath: value.mcpConfigPath as string,
          mcpConfigFingerprint: value.mcpConfigFingerprint as string,
        }),
    operationalEnvironmentFingerprint: value.operationalEnvironmentFingerprint as string,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

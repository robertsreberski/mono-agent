type Env = Readonly<Record<string, string | undefined>>;
/** Which environment names define a trigger list's sources for a start. */
export type StartKeys = (name: string) => boolean;

/** Scheduled jobs: every `MONO_AGENT_CRON_*` value. */
export const CRON_START_KEYS: StartKeys = (name) => /^MONO_AGENT_CRON_/u.test(name);
/**
 * Webhook endpoints: the environment list, the folder binding and the older
 * single-endpoint values. Listener values (address, port, bearer, default
 * answer) belong to the listener's own settings.
 */
export const ENDPOINT_START_ENV = ["MONO_AGENT_WEBHOOK_ENDPOINTS_JSON", "MONO_AGENT_WEBHOOK_DIR", "MONO_AGENT_WEBHOOK_PATH", "MONO_AGENT_WEBHOOK_PROMPT",
  "MONO_AGENT_WEBHOOK_NOTIFY", "MONO_AGENT_WEBHOOK_NOTIFY_CONVERSATION_ID", "MONO_AGENT_WEBHOOK_MODEL", "MONO_AGENT_WEBHOOK_EFFORT"] as const;
const endpointNames = new Set<string>(ENDPOINT_START_ENV);
export const ENDPOINT_START_KEYS: StartKeys = (name) => endpointNames.has(name);

/** A folder can change acceptance as well as row identity, including in a shell whose listener is off. */
export const WEBHOOK_FOLDER_START_KEYS: StartKeys = (name) => /^MONO_AGENT_WEBHOOK_/u.test(name);

/**
 * The environment the next managed start reads: the saved dotenv and the
 * operational allowlist (the durable environment), never values this process
 * inherited. Without a verified durable environment, this process's own.
 */
export function managedStartEnvironment(durable: Env | null | undefined, live: Env): Env {
  return durable == null ? live : durable;
}
const only = (env: Env, keys: StartKeys): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => keys(entry[0]) && entry[1] !== undefined));
/** A start from this shell: this process's own values for these keys win over the dotenv's, as the CLI loads them. */
export function shellStartEnvironment<T extends Env>(base: T, live: Env, keys: StartKeys): T {
  return { ...base, ...only(live, keys) };
}
/** A stable fingerprint of one start's values for these keys. */
export const startInputs = (env: Env, keys: StartKeys) => JSON.stringify(Object.entries(only(env, keys)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
/**
 * The two starts an edit must survive: the next managed start and, when its
 * values for these keys differ, a start from this shell.
 */
export function startEnvironments(durable: Env | null | undefined, live: Env, keys: StartKeys): readonly [Env] | readonly [Env, Env] {
  const managed = managedStartEnvironment(durable, live);
  if (durable == null) return [managed];
  const shell = shellStartEnvironment(managed, live, keys);
  return startInputs(shell, keys) === startInputs(managed, keys) ? [managed] : [managed, shell];
}

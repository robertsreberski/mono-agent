// Runtime-owned interoperability facade for Pi's built-in model and OAuth
// surfaces. Consumers should use these functions instead of importing pi-ai
// directly so the runtime's known-good Pi version remains authoritative.

import {
  builtinModels,
  builtinProviders,
  getBuiltinModels,
  getBuiltinProviders,
  type BuiltinProvider,
} from "@earendil-works/pi-ai/providers/all";
import { getPiOAuthAuth, resolveOAuthApiKey, toAuthInteraction } from "./oauth-compat.js";
import { reasoningLevelsForPiModel as resolveReasoningLevels } from "./models.js";
import { getNativePiModel, withGoogleAdapterThinkingLevels } from "./builtin-models.js";

// Derive all catalog data fields from the pinned upstream model, including
// optional thinking-map entries and new input/cache metadata. The facade has
// an arbitrary API string, so use Pi's merged compat shape instead of Model's
// API-conditional compat (which narrows to never for Model<string>).
export type PiBuiltinModelSnapshot = Omit<import("@earendil-works/pi-ai").Model<string>, "compat"> & {
  compat?: import("@earendil-works/pi-ai/providers/compat-schema").ProviderCompat;
};

export type PiReasoningLevel = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PiBuiltinProviderSnapshot = {
  id: string;
  label: string;
};

export type PiOAuthCredentialsSnapshot = {
  refresh: string;
  access: string;
  expires: number;
  [key: string]: any;
};

/**
 * The provider's own manual-code prompt. `signal` aborts when the prompt is
 * superseded (for example, a localhost callback won the race), so a terminal
 * question can be withdrawn.
 */
export type PiOAuthManualCodePrompt = {
  message: string;
  placeholder?: string;
  signal?: AbortSignal;
};

export type PiOAuthLoginCallbacks = {
  onAuth: (info: {
    url: string;
    instructions?: string;
  }) => void;
  onDeviceCode: (info: {
    userCode: string;
    verificationUri: string;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  }) => void;
  onPrompt: (prompt: {
    message: string;
    placeholder?: string;
    allowEmpty?: boolean;
  }) => Promise<string>;
  onProgress?: (message: string) => void;
  onManualCodeInput?: (prompt?: PiOAuthManualCodePrompt) => Promise<string>;
  onSelect: (prompt: {
    message: string;
    options: Array<{
      id: string;
      label: string;
    }>;
  }) => Promise<string | undefined>;
  signal?: AbortSignal;
};

export type PiProviderAuthDescription = {
  providerId: string;
  label: string;
  methods: Array<{
    type: "oauth" | "api_key";
    label: string;
    interactive: boolean;
  }>;
};

export type PiProviderAuthCheck = {
  source: "stored" | "environment" | "ambient";
  type: "oauth" | "api_key";
};

export type PiProviderAuthPrompt = {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  allowEmpty?: boolean;
  options?: ReadonlyArray<{
    id: string;
    label: string;
    description?: string;
  }>;
  signal?: AbortSignal;
};

export type PiProviderAuthInteraction = {
  signal?: AbortSignal;
  prompt: (prompt: PiProviderAuthPrompt) => Promise<string>;
  notify: (event: any) => void;
};

/**
 * Clone provider-owned data before it crosses the public runtime boundary.
 * Pi's built-in models and OAuth credentials are structured data on the
 * supported version, and the package requires a Node release with
 * `structuredClone`.
 */
function cloneInteropValue<T>(value: T): T {
  return structuredClone(value);
}

/**
 * List defensive snapshots of Pi's built-in chat models for one provider.
 * Callers cannot mutate the upstream catalog's shared state.
 */
export function listPiBuiltinModels(providerId: string): PiBuiltinModelSnapshot[] {
  return cloneInteropValue(getBuiltinModels(providerId as BuiltinProvider).map(withGoogleAdapterThinkingLevels));
}

/**
 * Read a defensive snapshot of one Pi built-in chat model.
 */
export function getPiBuiltinModel(providerId: string, modelId: string): PiBuiltinModelSnapshot | undefined {
  const model = getNativePiModel(providerId, modelId);
  return model === undefined ? undefined : cloneInteropValue(withGoogleAdapterThinkingLevels(model));
}

let builtinProviderLabels: Map<string, string> | undefined;
function builtinProviderLabelMap(): Map<string, string> {
  // `getBuiltinProviders()` is the authoritative static catalog set (41 ids in
  // pi-ai 0.87.0), but it returns bare ids — the human display label lives on
  // the constructed `Provider.name`, which only `builtinProviders()` exposes.
  // Build the name lookup once from the constructed providers and gate what we
  // ADVERTISE on the static id set below, so providers without a generated
  // catalog entry never enter the advertised catalog. A throwing construction
  // degrades to id-as-label.
  builtinProviderLabels ??= (() => {
    try {
      return new Map(builtinProviders().map((provider) => [provider.id, provider.name]));
    } catch {
      return new Map();
    }
  })();
  return builtinProviderLabels;
}

/**
 * List defensive snapshots of Pi's static built-in providers (id + display
 * label), gated on the generated catalog set above.
 */
export function listPiBuiltinProviders(): PiBuiltinProviderSnapshot[] {
  const labels = builtinProviderLabelMap();
  return getBuiltinProviders().map((id) => ({
    id,
    label: labels.get(id) ?? id,
  }));
}

/**
 * Pi 0.99's OpenAI ChatGPT sign-in requires a stable installation device ID.
 * App owners supply a stable installation ID when initiating OpenAI OAuth.
 * The built-in method remains visible to callers choosing their auth type.
 */
export function isPiOAuthLoginEnabled(providerId: string): boolean {
  return true;
}

/**
 * Describe one provider's supported authentication methods without exposing
 * Pi provider objects across the runtime boundary.
 */
export function describePiProviderAuth(providerId: string): PiProviderAuthDescription | undefined {
  let provider;
  try {
    provider = builtinProviders().find((candidate) => candidate.id === providerId);
  } catch {
    return undefined;
  }
  if (provider === undefined) return undefined;
  const methods: PiProviderAuthDescription["methods"] = [];
  if (isPiOAuthLoginEnabled(provider.id) && provider.auth.oauth !== undefined) {
    methods.push({
      type: ("oauth"),
      label: provider.auth.oauth.loginLabel ?? provider.auth.oauth.name,
      interactive: true,
    });
  }
  if (provider.auth.apiKey !== undefined) {
    methods.push({
      type: ("api_key"),
      label: provider.auth.apiKey.name,
      interactive: typeof provider.auth.apiKey.login === "function",
    });
  }
  return cloneInteropValue({ providerId: provider.id, label: provider.name, methods });
}

/**
 * Run Pi's side-effect-free `Models.checkAuth()` against a caller-provided
 * credential/environment snapshot. OAuth refresh and live provider requests do
 * not occur. Only the non-secret source/type result crosses this facade.
 */
export async function checkPiProviderAuth(providerId: string, credential: any, environment: Readonly<Record<string, string | undefined>> = {}, signal?: AbortSignal): Promise<PiProviderAuthCheck | undefined> {
  const credentials = memoryCredentialStore(credential === undefined ? {} : { [providerId]: credential });
  const models = builtinModels({
    credentials,
    authContext: {
      async env(name) { return environment[name]; },
      async fileExists(path) {
        try {
          const fs = await import("node:fs/promises");
          let resolved = path;
          if (resolved.startsWith("~")) {
            const os = await import("node:os");
            resolved = os.homedir() + resolved.slice(1);
          }
          await fs.access(resolved);
          return true;
        } catch {
          return false;
        }
      },
    },
  });
  const result = await models.checkAuth(providerId, signal === undefined ? undefined : { signal });
  if (result === undefined) return undefined;
  const source = result.type === "oauth" || result.source === "stored credential"
    ? "stored"
    : typeof result.source === "string"
      && typeof environment[result.source] === "string"
      && environment[result.source]!.trim().length > 0
      ? "environment"
      : "ambient";
  return cloneInteropValue({ source, type: result.type });
}

/**
 * Run a provider-owned Pi login into a process-local store. The returned
 * credential is a defensive snapshot; the caller remains responsible for its
 * hardened durable transaction.
 */
export async function loginPiProviderAuth(providerId: string, type: "oauth" | "api_key", interaction: PiProviderAuthInteraction, options?: {
    getDeviceId?: () => string;
}): Promise<any> {
  if (type !== "oauth" && type !== "api_key") {
    throw new TypeError("Pi provider auth type must be oauth or api_key");
  }
  if (type === "oauth" && providerId === "openai" && typeof options?.getDeviceId !== "function") {
    throw new TypeError("OpenAI ChatGPT login requires a stable installation device ID callback");
  }
  if (typeof interaction?.prompt !== "function" || typeof interaction?.notify !== "function") {
    throw new TypeError("Pi provider auth interaction requires prompt() and notify()");
  }
  const models = builtinModels({ credentials: memoryCredentialStore({}) });
  const credential = await models.login(providerId, type, {
    signal: interaction.signal!,
    prompt: async (prompt) => await interaction.prompt(prompt),
    notify: (event) => interaction.notify(cloneInteropValue(event)),
  }, providerId === "openai" && type === "oauth" ? { getDeviceId: options!.getDeviceId! } : undefined);
  return cloneInteropValue(credential);
}

function memoryCredentialStore(initial: Record<string, any>): import("@earendil-works/pi-ai").CredentialStore {
  const held = new Map(Object.entries(initial));
  return {
    async read(providerId) { return held.get(providerId); },
    async list() {
      return [...held.entries()].flatMap(([providerId, credential]) =>
        credential?.type === "oauth" || credential?.type === "api_key"
          ? [{ providerId, type: credential.type }]
          : []);
    },
    async modify(providerId, fn) {
      const next = await fn(held.get(providerId));
      if (next !== undefined) held.set(providerId, next);
      return held.get(providerId);
    },
    async delete(providerId) { held.delete(providerId); },
  };
}

/**
 * Translate Pi's model-native thinking levels to mono-agent effort spelling.
 */
export function reasoningLevelsForPiModel(model: PiBuiltinModelSnapshot): PiReasoningLevel[] {
  return (resolveReasoningLevels(model)) as PiReasoningLevel[];
}

/**
 * Resolve an OAuth-backed API key without allowing Pi to mutate the caller's
 * credential record or returning Pi-owned credential objects.
 */
export async function resolvePiOAuthApiKey(providerId: string, credentials: {
    [x: string]: PiOAuthCredentialsSnapshot;
}): Promise<{
    apiKey: string | undefined;
    newCredentials: PiOAuthCredentialsSnapshot;
} | null> {
  const result = await resolveOAuthApiKey(
    providerId,
 (cloneInteropValue(credentials)),
  );
  if (!result) return null;
  return {
    apiKey: result.apiKey,
    newCredentials: cloneInteropValue(result.newCredentials) as PiOAuthCredentialsSnapshot,
  };
}

/**
 * Run a supported Pi OAuth login flow without exposing Pi's mutable provider
 * registry or provider instances.
 */
export async function loginPiOAuth(providerId: string, callbacks: PiOAuthLoginCallbacks, options?: {
    getDeviceId?: () => string;
}): Promise<PiOAuthCredentialsSnapshot> {
  if (providerId === "openai" && typeof options?.getDeviceId !== "function") {
    throw new TypeError("OpenAI ChatGPT login requires a stable installation device ID callback");
  }
  const oauth = getPiOAuthAuth(providerId);
  if (!oauth || typeof oauth.login !== "function") {
    throw new Error(`Pi OAuth provider is unavailable: ${providerId}`);
  }
  for (const callbackName of ["onAuth", "onDeviceCode", "onPrompt", "onSelect"]) {
    if (typeof callbacks?.[callbackName as keyof PiOAuthLoginCallbacks] !== "function") {
      throw new TypeError(`loginPiOAuth requires callbacks.${callbackName}()`);
    }
  }
  const credentials = await oauth.login(
    toAuthInteraction(({ ...callbacks })),
    providerId === "openai" ? { getDeviceId: options!.getDeviceId! } : undefined,
  );
  return cloneInteropValue(credentials);
}

export { CONTEXT_1M_TOKENS, supportsPiContext1M } from "./context-1m.js";

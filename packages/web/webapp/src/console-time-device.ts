/**
 * This browser profile's console time device key.
 *
 * A random 128-bit value kept in this origin's site storage, created only
 * after time tracking is turned on and removed when it is turned off. It is
 * never derived from the hardware, the browser or request headers, it never
 * appears in a URL, and the console host keeps only a salted hash of it. Every
 * tab of this browser profile shares it; another profile, a private window or
 * cleared site data is a different device. Storage that throws (some private
 * modes, blocked site data) leaves the browser without a key: its time still
 * counts, as unattributed.
 */
export const CONSOLE_TIME_DEVICE_STORAGE_KEY = "mono-agent.web.console-time-device";
const LOCK_NAME = "mono-agent.web.console-time-device";
const KEY_PATTERN = /^[0-9a-f]{32}$/u;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function parse(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as { v?: unknown; key?: unknown };
    return value.v === 1 && typeof value.key === "string" && KEY_PATTERN.test(value.key) ? value.key : null;
  } catch {
    return null;
  }
}

/** The stored key, null when none is stored, or "unavailable" when storage cannot be read. */
export function readConsoleTimeDeviceKey(): string | null | "unavailable" {
  const store = storage();
  if (store === null) return "unavailable";
  try {
    return parse(store.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY));
  } catch {
    return "unavailable";
  }
}

function randomKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Read or create, then read back: the stored value wins, so tabs converge on
 * one key. `allowed` is asked right before writing, so a caller that stopped
 * wanting a key (tracking turned off while this waited) creates nothing.
 */
function createOnce(allowed: () => boolean): string | null {
  const store = storage();
  if (store === null) return null;
  try {
    const existing = parse(store.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY));
    if (existing !== null) return existing;
    if (!allowed()) return null;
    store.setItem(CONSOLE_TIME_DEVICE_STORAGE_KEY, JSON.stringify({ v: 1, key: randomKey() }));
    return parse(store.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY));
  } catch {
    return null;
  }
}

/**
 * This profile's key, creating it on first use. Tabs that start at the same
 * moment take a Web Lock (where the browser has one), so only one creates it;
 * the others read it. Null when this browser cannot keep a key.
 */
export async function ensureConsoleTimeDeviceKey(allowed: () => boolean = () => true): Promise<string | null> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks !== undefined && typeof locks.request === "function") {
    try {
      return await locks.request(LOCK_NAME, async () => createOnce(allowed));
    } catch {
      // A browser that refuses the lock still converges on the read-back below.
    }
  }
  return createOnce(allowed);
}

/** Forget this profile's key (tracking turned off). Storage errors leave nothing to forget. */
export function forgetConsoleTimeDeviceKey(): void {
  try {
    storage()?.removeItem(CONSOLE_TIME_DEVICE_STORAGE_KEY);
  } catch {
    // Unreadable storage holds no key we could use.
  }
}

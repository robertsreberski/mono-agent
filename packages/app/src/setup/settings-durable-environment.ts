import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { selectBackgroundOperationalEnvironment, selectSystemdBackgroundOperationalEnvironment, SYSTEMD_BACKGROUND_WORKER_ENV } from "../service/background/background-environment.js";
import { readCliDotenvSnapshot } from "../service/background/source-inputs.js";

export interface SettingsDurableEnvironment {
  readonly env: Record<string, string | undefined>;
  /** Private input evidence; never returned to the console. */
  readonly fingerprint: string;
  readonly assertCurrent?: () => void;
}

export function settingsDurableEnvironment(input: {
  readonly cwd: string;
  readonly dotenvPath?: string | undefined;
  readonly env: Record<string, string | undefined>;
}): () => Promise<SettingsDurableEnvironment> {
  const path = input.dotenvPath === undefined ? undefined : resolve(input.cwd, input.dotenvPath);
  const identity = () => {
    if (path === undefined) return "none";
    try {
      const st = lstatSync(path, { bigint: true });
      return [st.dev, st.ino, st.size, st.mode, st.mtimeNs, st.ctimeNs].join(":");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw error;
    }
  };
  return async () => {
    const before = identity();
    const dotenv = path === undefined ? undefined : await readCliDotenvSnapshot(path);
    const operational = input.env[SYSTEMD_BACKGROUND_WORKER_ENV] === "1"
      ? selectSystemdBackgroundOperationalEnvironment(input.env) : selectBackgroundOperationalEnvironment(input.env);
    const assertCurrent = () => { if (before !== identity()) throw new Error("Durable environment changed."); };
    assertCurrent();
    return {
      assertCurrent,
      env: { ...dotenv?.env, ...operational },
      fingerprint: createHash("sha256").update(JSON.stringify([path, before, dotenv?.fingerprint, operational])).digest("hex"),
    };
  };
}

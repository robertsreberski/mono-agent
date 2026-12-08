import { accountHomeDirectory } from "../../host/account-home.js";
import { MANAGED_BACKGROUND_WORKER_ENV } from "../background/background-environment.js";
import { shellQuote } from "../web/presentation.js";
import { MANAGED_WEB_WORKER_ENV } from "../web/web-service-definition.js";
import { launchdWorkerInfo } from "./launchd-worker.js";
import { deriveLaunchdLabel, makeLaunchctlRunner, type LaunchctlRunner } from "./launchd.js";
import { sharedLauncherPaths, SHARED_LAUNCHER_NAME, WEB_LAUNCHD_LABEL } from "./launcher-paths.js";

interface ManagedPrivacyHelp {
  readonly explain: string;
  readonly forFailure: (failure: string) => string;
}

export function shouldInspectLauncherPrivacy(platform = process.platform, env = process.env): boolean {
  return platform === "darwin" && (env[MANAGED_BACKGROUND_WORKER_ENV] === "1" || env[MANAGED_WEB_WORKER_ENV] === "1");
}

/** Environment markers only avoid probing ordinary foreground workers. The
 * precise cached definition and the proved current Node PID are authoritative. */
export async function resolveLauncherPrivacyHelp(configPath: string, deps: {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly uid?: number;
  readonly pid?: number;
  readonly runner?: LaunchctlRunner;
  readonly probe?: NonNullable<Parameters<typeof launchdWorkerInfo>[3]>["probe"];
} = {}): Promise<ManagedPrivacyHelp | undefined> {
  const env = deps.env ?? process.env;
  if (!shouldInspectLauncherPrivacy(deps.platform ?? process.platform, env)) return undefined;
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined) return undefined;
  try {
    const home = deps.home ?? accountHomeDirectory();
    const console = env[MANAGED_WEB_WORKER_ENV] === "1";
    const label = console ? WEB_LAUNCHD_LABEL : deriveLaunchdLabel(configPath);
    const service = await launchdWorkerInfo(deps.runner ?? makeLaunchctlRunner(), label, uid,
      { home, ...(deps.probe === undefined ? {} : { probe: deps.probe }) });
    if (service.form !== "shared" || service.workerPid !== (deps.pid ?? process.pid)) return undefined;
    if (!console && service.definition?.configPath !== configPath) return undefined;
    return privacyHelp(sharedLauncherPaths(home).bundle, console ? "mono-agent web restart" : `mono-agent restart --config ${shellQuote(configPath)}`);
  } catch { return undefined; }
}

function privacyHelp(bundle: string, restart: string): ManagedPrivacyHelp {
  const name = SHARED_LAUNCHER_NAME;
  const shared = `This permission applies to all managed agents and the console. ${name} cannot grant it itself.`;
  const fda = `For Full Disk Access, open System Settings → Privacy & Security → Full Disk Access. Drag in ${name} (${bundle}), or click +, press Cmd+Shift+G, and enter that path. Enable it and retry; if still denied, run \`${restart}\`. Full Disk Access gives broad access; grant it only if intended. ${shared}`;
  return {
    explain: `macOS privacy identity: ${name} (${bundle}). ${fda} For other permissions, check the matching Privacy & Security pane for ${name}. If there is no entry, macOS has not shown the prompt; report it as a bug if access keeps failing.`,
    forFailure: (failure) => {
      const pane = permissionPane(failure);
      if (pane === undefined) return `This may be macOS privacy, especially for protected Library or backup files. ${fda}`;
      return `Check System Settings → Privacy & Security → ${pane} for ${name} (${bundle}). A missing entry means the prompt did not appear; report it as a bug if access keeps failing. ${shared}`;
    },
  };
}

function permissionPane(text: string): string | undefined {
  if (/\/Library\/(?:Mail|Messages|Safari|Containers|Group Containers|Application Support(?:\/|\b))|\bTime Machine\b/iu.test(text)) return undefined;
  for (const [pattern, pane] of [
    [/\breminders?\b/iu, "Reminders"], [/\bcalendars?|\bEventKit\b/iu, "Calendars"],
    [/\bcontacts?|\baddress ?book\b/iu, "Contacts"], [/\bphotos?(?: library)?\b/iu, "Photos"],
    [/\bapple ?events?|\bautomation\b/iu, "Automation"], [/\bmicrophone\b/iu, "Microphone"],
    [/\bcamera\b/iu, "Camera"], [/\bspeech recognition\b/iu, "Speech Recognition"],
    [/\blocation services?\b/iu, "Location Services"], [/\blocal network\b/iu, "Local Network"],
    [/\bbluetooth\b/iu, "Bluetooth"], [/\bhomekit\b/iu, "HomeKit"],
    [/\baccessibility\b/iu, "Accessibility"], [/\bscreen (?:recording|capture)\b/iu, "Screen & System Audio Recording"],
    [/\/(?:Desktop|Documents|Downloads)(?:\/|\b)|\/Volumes\/|\bfile provider\b/iu, "Files & Folders"],
  ] as const) if (pattern.test(text)) return pane;
  return undefined;
}

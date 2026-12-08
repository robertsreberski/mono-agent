import { accountHomeDirectory } from "../../host/account-home.js";
import { MANAGED_BACKGROUND_WORKER_ENV } from "../background/background-environment.js";
import { shellQuote } from "../web/presentation.js";
import { MANAGED_WEB_WORKER_ENV } from "../web/web-service-definition.js";
import { launchdWorkerInfo } from "./launchd-worker.js";
import { deriveLaunchdLabel, makeLaunchctlRunner, type LaunchctlRunner } from "./launchd.js";
import { sharedLauncherPaths, SHARED_LAUNCHER_NAME, WEB_LAUNCHD_LABEL } from "./launcher-paths.js";

interface ManagedPrivacyHelp {
  readonly explain: string;
  readonly forFailure: (failure: string) => string | undefined;
}

export function shouldInspectLauncherPrivacy(platform = process.platform, env = process.env): boolean {
  return platform === "darwin" && (env[MANAGED_BACKGROUND_WORKER_ENV] === "1" || env[MANAGED_WEB_WORKER_ENV] === "1");
}

/** Share an in-flight attempt, retry on a subsequent turn, and keep a
 * successfully attested prompt fact stable across native and normal turns. */
export function launcherPrivacyDiscovery<T>(inspect: () => Promise<T | undefined>): () => Promise<T | undefined> {
  let value: T | undefined;
  let pending: Promise<T | undefined> | undefined;
  return async () => {
    if (value !== undefined) return value;
    return await (pending ??= inspect().then((result) => { value = result; return result; }, () => undefined)
      .finally(() => { pending = undefined; }));
  };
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
  readonly timeoutMs?: number;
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
    const timeoutMs = deps.timeoutMs ?? 1600;
    const request = launchdWorkerInfo(deps.runner ?? makeLaunchctlRunner(500), label, uid,
      { home, ...(deps.probe === undefined ? {} : { probe: deps.probe }) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const service = await Promise.race([request, new Promise<undefined>((done) => {
      timer = setTimeout(() => done(undefined), timeoutMs);
    })]).finally(() => clearTimeout(timer));
    if (service?.form !== "shared" || service.workerPid !== (deps.pid ?? process.pid)) return undefined;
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
      if (NON_TCC_OPERATION.test(failure)) return undefined;
      if (FDA_PATH.test(failure)) return fda;
      const pane = permissionPane(failure);
      if (pane === undefined) return `This may be a macOS privacy restriction. Check the relevant System Settings → Privacy & Security pane for ${name} (${bundle}). Do not grant broader access without identifying what was denied.`;
      return `Check System Settings → Privacy & Security → ${pane} for ${name} (${bundle}). A missing entry means the prompt did not appear; report it as a bug if access keeps failing. ${shared}`;
    },
  };
}

const NON_TCC_OPERATION = /(?:^|\n)\s*(?:(?:\S+\/)?(?:kill|killall|pkill|chmod|chflags|chown|setuid|setgid)(?=:|\s|$))|\b(?:kill(?:pg)?|chmod|chflags|chown|setuid|setgid|bind|listen)\s+EPERM\b|\bEPERM\b[^\n]*[,;:]\s*(?:kill|chmod|chflags|chown|setuid|setgid|bind|listen)\b|\b(?:EPERM\s+(?:kill|chmod|chflags|chown|setuid|setgid|bind|listen)|immutable(?: file| flag)|blocked by sandbox|sandbox (?:policy|denial|denied))\b|\b(?:bind(?:ing)?|listen(?:ing)?)\??(?::| on\b)[^\n]*(?:EPERM|operation not permitted)/iu;
const FDA_PATH = /(?:^|[/:\s"'\x60])Library\/(?:Mail|Messages|Safari|Containers|Group Containers|Accounts|Calendars|IdentityServices|Metadata\/CoreSpotlight)(?=$|[/\s:"'\x60])|(?:^|[/\s"'\x60])Backups\.backupdb(?:[/\s:"'\x60]|$)|\bTime Machine backup\b/iu;

function permissionPane(text: string): string | undefined {
  // Identify filesystem locations before matching API categories. A path's
  // filename or application identifier does not identify a TCC API request.
  const paths = /(?:^|[/\s"'\x60])(?:Desktop|Documents|Downloads)(?=\/|:|$)|\/Volumes\//iu;
  if (paths.test(text) || /\bfile provider\b/iu.test(text)) return "Files & Folders";
  if (/(?:^|\n)\s*(?:\S+\/)?(?:ls|cp|mv|cat|stat|touch|mkdir|rmdir|rg|open|read):|\bEPERM\b[^\n]*[,;:]\s*(?:open|read|stat|scandir|access|readdir)\b/iu.test(text)) return undefined;
  const prose = text.replace(/(?:~?\/|\.\.?\/|[A-Za-z0-9._-]+\/)[^\n:]+|\b[a-z0-9_-]+(?:\.[a-z0-9_-]+)+\b/giu, " ");
  for (const [pattern, pane] of [
    [/\breminders?\b/iu, "Reminders"], [/\bcalendars?|\bEventKit\b/iu, "Calendars"],
    [/\bcontacts?|\baddress ?book\b/iu, "Contacts"], [/\bphotos?(?: library)?\b/iu, "Photos"],
    [/\bapple ?events?|\bautomation\b/iu, "Automation"], [/\bmicrophone\b/iu, "Microphone"],
    [/\bcamera\b/iu, "Camera"], [/\bspeech recognition\b/iu, "Speech Recognition"],
    [/\blocation services?\b/iu, "Location Services"], [/\blocal network\b/iu, "Local Network"],
    [/\bbluetooth\b/iu, "Bluetooth"], [/\bhomekit\b/iu, "HomeKit"],
    [/\baccessibility\b/iu, "Accessibility"], [/\bscreen (?:recording|capture)\b/iu, "Screen & System Audio Recording"],
  ] as const) if (pattern.test(prose)) return pane;
  return undefined;
}

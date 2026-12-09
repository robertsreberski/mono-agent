import { accountHomeDirectory } from "../../host/account-home.js";
import { MANAGED_BACKGROUND_WORKER_ENV } from "../background/background-environment.js";
import { shellQuote } from "../web/presentation.js";
import { MANAGED_WEB_WORKER_ENV } from "../web/web-service-definition.js";
import { probeLaunchdLauncher } from "./launcher-process.js";
import { launchdWorkerInfo } from "./launchd-worker.js";
// WEB_LAUNCHD_LABEL: the console's service label as this process sees it (fixture-scoped under the seam).
import { deriveLaunchdLabel, makeLaunchctlRunner, WEB_LAUNCHD_LABEL, type LaunchctlRunner } from "./launchd.js";
import { sharedLauncherDisplayName, sharedLauncherPaths } from "./launcher-paths.js";

interface ManagedPrivacyHelp {
  readonly explain: string;
  readonly forFailure: (failure: string) => string | undefined;
}

export function shouldInspectLauncherPrivacy(platform = process.platform, env = process.env): boolean {
  return platform === "darwin" && (env[MANAGED_BACKGROUND_WORKER_ENV] === "1" || env[MANAGED_WEB_WORKER_ENV] === "1");
}

/** Share an in-flight attempt, retry on a subsequent turn, and keep a
 * successful fact or definitive null stable across native and normal turns. */
export function launcherPrivacyDiscovery<T>(inspect: () => Promise<T | undefined>): () => Promise<T | undefined> {
  let value: T | undefined;
  let pending: Promise<T | undefined> | undefined;
  return async () => {
    if (value !== undefined) return value;
    return await (pending ??= inspect().then((result) => { value = result; return result; }, () => undefined)
      .finally(() => { pending = undefined; }));
  };
}

const processDiscoveries = new Map<string, () => Promise<ManagedPrivacyHelp | null | undefined>>();

export function launcherPrivacyDiscoveryForProcess(configPath: string): () => Promise<ManagedPrivacyHelp | null | undefined> {
  // A managed console can build many model runtimes for different configs;
  // the responsible launchd job is always the same console process.
  const key = process.env[MANAGED_WEB_WORKER_ENV] === "1" ? WEB_LAUNCHD_LABEL : configPath;
  const existing = processDiscoveries.get(key);
  if (existing !== undefined) return existing;
  const discover = launcherPrivacyDiscovery(() => resolveLauncherPrivacyHelp(configPath));
  processDiscoveries.set(key, discover);
  return discover;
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
} = {}): Promise<ManagedPrivacyHelp | null | undefined> {
  const env = deps.env ?? process.env;
  if (!shouldInspectLauncherPrivacy(deps.platform ?? process.platform, env)) return null;
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined) return undefined;
  try {
    const home = deps.home ?? accountHomeDirectory();
    const console = env[MANAGED_WEB_WORKER_ENV] === "1";
    const label = console ? WEB_LAUNCHD_LABEL : deriveLaunchdLabel(configPath);
    const timeoutMs = deps.timeoutMs ?? 1600;
    const paths = sharedLauncherPaths(home);
    const request = launchdWorkerInfo(deps.runner ?? makeLaunchctlRunner(500), label, uid, {
      home,
      probe: async (input) => input.launcherPath === paths.executable ? await (deps.probe ?? probeLaunchdLauncher)(input) : undefined,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const service = await Promise.race([request, new Promise<undefined>((done) => {
      timer = setTimeout(() => done(undefined), timeoutMs);
    })]).finally(() => clearTimeout(timer));
    if (service?.loaded !== true) return undefined;
    if (service.form !== "shared" || (!console && service.definition !== undefined && service.definition.configPath !== configPath)) return null;
    if (service.workerPid === undefined || (!console && service.definition === undefined)) return undefined;
    if (service.workerPid !== (deps.pid ?? process.pid)) return null;
    return privacyHelp(paths.bundle, console ? "mono-agent web restart" : `mono-agent restart --config ${shellQuote(configPath)}`);
  } catch { return undefined; }
}

function privacyHelp(bundle: string, restart: string): ManagedPrivacyHelp {
  const name = sharedLauncherDisplayName();
  const shared = `This permission applies to all managed agents and the console. ${name} cannot grant it itself.`;
  const fda = `For Full Disk Access, open System Settings → Privacy & Security → Full Disk Access. Drag in ${name} (${bundle}), or click +, press Cmd+Shift+G, and enter that path. Enable it and retry; if still denied, run \`${restart}\`. Full Disk Access gives broad access; grant it only if intended. ${shared}`;
  return {
    explain: `macOS privacy identity: ${name} (${bundle}). ${fda} For other permissions, check the matching Privacy & Security pane for ${name}. If there is no entry, macOS has not shown the prompt; report it as a bug if access keeps failing.`,
    forFailure: (failure) => {
      const denials = failure.split(/\r?\n/u).filter((line) => /operation not permitted|\bEPERM\b/iu.test(line));
      // A protected filesystem denial is relevant even if another command on
      // the same stderr stream reported an unrelated errno. Metadata changes can
      // themselves be blocked by privacy enforcement on these paths.
      if (denials.some((line) => FDA_PATH.test(line) && (!NON_TCC_OPERATION.test(line) || FILE_METADATA_OPERATION.test(line)))) return fda;
      const candidates = denials.filter((line) => !NON_TCC_OPERATION.test(line));
      if (candidates.length === 0) return undefined;
      const pane = candidates.map(permissionPane).find((value) => value !== undefined);
      if (pane === undefined) return `This may be a macOS privacy restriction. Check the relevant System Settings → Privacy & Security pane for ${name} (${bundle}). Do not grant broader access without identifying what was denied.`;
      return `Check System Settings → Privacy & Security → ${pane} for ${name} (${bundle}). A missing entry means the prompt did not appear; report it as a bug if access keeps failing. ${shared}`;
    },
  };
}

const NON_TCC_OPERATION = /(?:^|\n)\s*(?:(?:\S+\/)?(?:kill|killall|pkill|chmod|chflags|chown|setuid|setgid)(?=:|\s|$))|\b(?:kill(?:pg)?|chmod|chflags|chown|setuid|setgid|bind|listen)\s+EPERM\b|\bEPERM\b[^\n]*[,;:]\s*(?:kill|chmod|chflags|chown|setuid|setgid|bind|listen)\b|\b(?:EPERM\s+(?:kill|chmod|chflags|chown|setuid|setgid|bind|listen)|immutable(?: file| flag)|blocked by sandbox|sandbox (?:policy|denial|denied))\b|\b(?:bind(?:ing)?|listen(?:ing)?)\??(?::| on\b)[^\n]*(?:EPERM|operation not permitted)/iu;
const FILE_METADATA_OPERATION = /(?:^\s*(?:\S+\/)?(?:chmod|chown|chflags)(?=:|\s))|(?:\bEPERM\b[^\n]*[,;:]\s*(?:chmod|chown|chflags)\b)|\b(?:chmod|chown|chflags)\s+EPERM\b/iu;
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

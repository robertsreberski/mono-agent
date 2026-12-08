export const WEB_LAUNCHD_LABEL: "com.mono-agent-web";
export const LAUNCHER_ABI: "1";
export function isLauncherLabel(label: string): boolean;
export function launcherPaths(home: string, label: string): { root: string; directory: string };
export function launcherConfigHash(configPath: string): string;
export function launcherIdentifier(configPath?: string): string;
export interface LauncherBundlePaths {
  readonly bundle: string;
  readonly bundleName: string;
  readonly executable: string;
}
export function launcherBundleAt(directory: string, bundleName: string): LauncherBundlePaths;
export function launcherInfoPlist(id: string, displayName: string): string;
export function readInstalledLauncher(home: string, label: string, configPath?: string, uid?: number):
  (LauncherBundlePaths & { readonly displayName: string }) | undefined;
export function matchesInstalledLauncher(program: string, home: string, label: string, configPath?: string): boolean;

export const WEB_LAUNCHD_LABEL: "com.mono-agent-web";
export const SHARED_LAUNCHER_NAME: "Mono Agent";
export const SHARED_LAUNCHER_ID: "dev.mono-agent.launcher";
export function useFixtureLauncherScope(labelSuffix: string): void;
export function sharedLauncherId(): string;
export function sharedLauncherName(): string;
export function sharedLauncherDisplayName(): string;
export const SHARED_LAUNCHER_PRIVACY: { readonly purposes: Readonly<Record<string, string>>; readonly entitlements: readonly string[] };
export type LauncherLayout = "bundled-v1" | "shared";
export function launcherAbi(layout: LauncherLayout): "1" | "2";
export function isLauncherLabel(label: string): boolean;
export function launcherPaths(home: string, label: string): { root: string; directory: string };
export function launcherConfigHash(configPath: string): string;
export function launcherIdentifier(configPath?: string): string;
export interface LauncherBundlePaths {
  readonly layout: LauncherLayout;
  readonly bundle: string;
  readonly bundleName: string;
  readonly executable: string;
}
export function launcherBundleAt(directory: string, bundleName: string, layout?: LauncherLayout): LauncherBundlePaths;
export function launcherInfoPlist(id: string, displayName: string, layout?: LauncherLayout): string;
export function sharedLauncherPaths(home: string): LauncherBundlePaths & { readonly root: string };
export function sharedLauncherEntitlementsPlist(): string;
export function readSharedLauncher(home: string, uid?: number): ReturnType<typeof sharedLauncherPaths> | undefined;
export function readPerServiceLauncher(home: string, label: string, configPath?: string, uid?: number): LauncherBundlePaths | undefined;
export function installedLauncherLayout(program: string, home: string, label: string, configPath?: string): LauncherLayout | undefined;

/** Chrome permissions the extension needs; see packages/web/BROWSER-RELAY.md. */
export declare const EXTENSION_PERMISSIONS: readonly string[];

/** Files that carry the build fingerprint, and how often (besides `build.json` itself). */
export declare const EXTENSION_STAMP_SITES: Readonly<Record<string, number>>;

/** The fingerprint functions of `src/browser-extension-build.ts` (compiled, or the source under tests). */
export interface ExtensionBuildIdentity {
  readonly EXTENSION_BUILD_PLACEHOLDER: string;
  readonly EXTENSION_BUILD_FILE: string;
  extensionBuildRecord(build: string, stamps: Readonly<Record<string, number>>): string;
  stampExtensionBuild(files: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array }>): {
    readonly build: string;
    readonly files: ReadonlyArray<{ readonly name: string; readonly data: Uint8Array }>;
  };
}

/** Build the unpacked extension into `outDir`, stamp its fingerprint, and return the manifest written. */
export declare function buildExtension(options: {
  readonly manifestKey: string;
  readonly version: string;
  readonly outDir: string;
  readonly identity: ExtensionBuildIdentity;
}): Promise<Record<string, unknown>>;

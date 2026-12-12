/** Chrome permissions the extension needs; see packages/web/BROWSER-RELAY.md. */
export declare const EXTENSION_PERMISSIONS: readonly string[];

/** Build the unpacked extension into `outDir` and return the manifest written. */
export declare function buildExtension(options: {
  readonly manifestKey: string;
  readonly version: string;
  readonly outDir: string;
}): Promise<Record<string, unknown>>;

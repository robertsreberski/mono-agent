/** Host-only, already filtered presentation text. Never put it in a provider
 * block or captured runtime event: those also feed histories and telemetry.
 * Cloning or serializing an event intentionally loses its preview. */
interface Preview { readonly argsSummary?: string; readonly resultPreview?: string }
const previews = new WeakMap<object, Preview>();

export function attachAntigravityToolPreview(event: object, preview: Preview): void {
  const { argsSummary, resultPreview } = preview;
  if ((argsSummary !== undefined && (typeof argsSummary !== "string" || !argsSummary.trim() || Buffer.byteLength(argsSummary) > 256))
    || (resultPreview !== undefined && (typeof resultPreview !== "string" || !resultPreview.trim() || Buffer.byteLength(resultPreview) > 512))) return;
  previews.set(event, Object.freeze({ ...(argsSummary ? { argsSummary } : {}), ...(resultPreview ? { resultPreview } : {}) }));
}

export function antigravityToolPreview(event: object): Preview | undefined {
  return previews.get(event);
}

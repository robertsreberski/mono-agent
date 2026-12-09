/** Bound a request even on older browsers, releasing the fallback timer on settlement. */
export async function withRequestTimeout<T>(ms: number, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (typeof AbortSignal.timeout === "function") return await read(AbortSignal.timeout(ms));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  try { return await read(abort.signal); }
  finally { clearTimeout(timer); }
}

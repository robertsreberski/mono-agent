// @ts-check

/**
 * A wrapped exit alone (including 127/ENOENT) is not evidence of a denial.
 */

export function sandboxFailureDiagnostic(sandboxed: boolean | undefined, diagnostic: string): { code: string | undefined; prefix: string } | undefined {
  if (!sandboxed) return undefined;
  const denied = /blocked by sandbox|sandbox(?:[- ](?:exec|denial))?[^\n]*\b(?:deny|denied|violation)\b/i.test(diagnostic);
  return {
    code: denied ? "sandbox_denied" : undefined,
    prefix: denied ? "Error: Sandbox denied subprocess execution. "
      : isPermissionErrno(diagnostic)
        ? "Command ran sandboxed. Permission error is commonly a sandbox denial, but may be an OS permission error. "
        : "Command ran sandboxed. ",
  };
}

/** Only tested denied operations qualify; never treat successful command stdout as a denial. */
export function permissionFailureHint(ctx: import("./tool-context.js").ToolContext | undefined, failure: unknown,
  sandboxed?: boolean, path?: string): string {
  if (ctx?.localPermissionHelp === undefined) return "";
  const text = typeof failure === "string" ? failure : failure instanceof Error
    ? `${failure.message} ${"code" in failure ? String(failure.code) : ""}` : "";
  if (!isPermissionErrno(text)
    || sandboxFailureDiagnostic(sandboxed, text)?.code === "sandbox_denied") return "";
  try {
    const hint = ctx.localPermissionHelp(path === undefined ? text : text.split(/\r?\n/u)
      .map((line) => isPermissionErrno(line) ? `${line} ${path}` : line).join("\n"));
    return hint === undefined ? "" : `\n\n${sandboxed ? "If this was not a sandbox denial: " : ""}${hint.slice(0, 2048)}`;
  } catch { return ""; }
}

export function isPermissionErrno(text: string): boolean {
  return /operation not permitted|\bEPERM\b/iu.test(text);
}

export function processFailureDiagnostic(result: { stderr?: string | undefined; spawnError?: Error | null | undefined }): string {
  return `${result.stderr ?? ""}\n${result.spawnError?.message ?? ""} ${(result.spawnError as NodeJS.ErrnoException | undefined)?.code ?? ""}`;
}

/** Keep the ordinary preview and artifact cap; the host-help section is bounded independently. */
export function appendPermissionHint<T extends { text: string }>(result: T, hint: string): T {
  return hint === "" ? result
    : { ...result, text: result.text + (isPermissionErrno(result.text) ? "" : "\n\nPermission error: EPERM.") + hint };
}

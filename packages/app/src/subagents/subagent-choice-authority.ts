import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MonoAgentConfig, MonoAgentSubagentConfig } from "@mono-agent/config";
import { resolveSubagentChoice, subagentChoiceInputForRoute, type SubagentChoicePin, type SubagentChoiceRoute } from "@mono-agent/contracts";
import { resolveAntigravityWorkdir, type ChildFolderAccess, type PrivateRoots } from "./antigravity-workdir.js";
import { AntigravityRefusal } from "./antigravity-policy.js";

const MAX_INSTRUCTIONS = 64 * 1024;
function refused(): never { throw new Error("This role's instructions, model, permissions or working folder are unavailable or changed. Check both policies; close an old instance before replacing it."); }

/** Never read an unbounded file or follow the final link. This is separate
 * from authorization to transfer these instructions, checked at each use. */
export function readChoiceInstructions(profile: MonoAgentSubagentConfig) {
  try {
    if (profile.prompt !== undefined) {
      if (!profile.prompt.trim() || profile.prompt.includes("\0") || Buffer.byteLength(profile.prompt) > MAX_INSTRUCTIONS) refused();
      return { text: profile.prompt };
    }
    const path = profile.promptPath!;
    if (realpathSync(path) !== resolve(path)) refused();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size > MAX_INSTRUCTIONS || before.size < 1n) refused();
      const bytes = Buffer.alloc(Number(before.size) + 1);
      if (readSync(fd, bytes) !== Number(before.size)) refused();
      const after = fstatSync(fd, { bigint: true });
      const current = statSync(path, { bigint: true });
      if (realpathSync(path) !== resolve(path) || current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs
        || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) refused();
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, -1));
      if (!text.trim() || text.includes("\0")) refused();
      return { text, identity: `${before.dev}:${before.ino}:${before.ctimeNs}` };
    } finally { closeSync(fd); }
  } catch { return refused(); }
}

export interface ChoicePinRequest {
  readonly name: string;
  readonly selected: SubagentChoiceRoute;
  readonly cwd?: string;
  readonly workdir?: string;
  readonly prior?: SubagentChoicePin;
  readonly access?: ChildFolderAccess;
  readonly requestedFolder?: string;
}

/** Both permission surfaces are fixed for the lifetime of the role. Choice
 * membership, separately intersected on each turn, may only narrow. */
export async function pinSubagentChoice(input: ChoicePinRequest, deps: {
  config: MonoAgentConfig;
  privateRoots: PrivateRoots;
  serverGrant: (role: MonoAgentSubagentConfig) => unknown;
  instructions: ReturnType<typeof readChoiceInstructions> | undefined;
  home: string | undefined;
}): Promise<SubagentChoicePin> {
  try {
    const { config } = deps;
    const role = config.subagents?.definitions?.find((profile) => profile.name === input.name);
    const policy = role?.choicePolicy;
    if (!role || !policy || !config.subagents?.enabled || !deps.instructions || !isDeepStrictEqual(input.selected,
      resolveSubagentChoice(policy, subagentChoiceInputForRoute(input.selected)))) refused();
    const { choices: _choices, ...authority } = policy;
    const access = input.access;
    const candidate = input.prior?.folder ?? input.workdir ?? input.cwd ?? access?.workspace ?? config.runtime.workspace;
    if (!policy.shareWithAntigravity && !isAbsolute(candidate)) refused();
    if (!access?.permitsChildFolder || input.workdir && (!policy.shareWithAntigravity || input.prior && input.prior.folder !== input.workdir)) refused();
    if (policy.shareWithAntigravity && access.sandboxPolicy?.mode === "native" && !access.sandboxEngine) {
      throw new AntigravityRefusal("The native sandbox engine is unavailable; nothing ran.");
    }
    const folder = policy.shareWithAntigravity
      ? await resolveAntigravityWorkdir(input.requestedFolder ?? candidate, access, deps)
      : await realpath(candidate);
    if (!policy.shareWithAntigravity && (!access.permitsChildFolder(candidate) || !access.permitsChildFolder(folder))) refused();
    const info = await stat(folder, { bigint: true });
    if (!info.isDirectory()) refused();
    if (role.promptPath && policy.shareWithAntigravity) {
      // A file outside the sharing roots cannot become an external prompt via a native alias.
      const parent = dirname(role.promptPath);
      if (await resolveAntigravityWorkdir(parent, access, { ...deps, instructionFile: role.promptPath }) !== parent) refused();
    }
    const prompt = readChoiceInstructions(role);
    if (!isDeepStrictEqual(prompt, deps.instructions)) refused();
    const grant = createHash("sha256").update(JSON.stringify({ role: { ...role, choicePolicy: authority }, prompt,
      servers: deps.serverGrant(role), tools: [config.tools.allowedTools, config.tools.disallowedTools, config.tools.filesystem, config.tools.computerUse],
      sandbox: access.sandboxPolicy, cli: policy.shareWithAntigravity ? config.subagents.antigravity : undefined,
      limits: [config.subagents.timeoutMs, config.subagents.commandTimeoutMs, config.subagents.maxTurns, config.subagents.instances],
      providers: config.providers?.local, context1M: config.runtime.context1MModels })).digest("hex");
    const pin = { folder, device: String(info.dev), inode: String(info.ino), grant };
    if (input.prior && !isDeepStrictEqual(input.prior, pin)) refused();
    return pin;
  } catch (error) {
    if (error instanceof AntigravityRefusal) throw error;
    return refused();
  }
}

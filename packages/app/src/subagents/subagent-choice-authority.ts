import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MonoAgentConfig, MonoAgentSubagentConfig } from "@mono-agent/config";
import { resolveSubagentChoice, type SubagentChoicePin, type SubagentChoiceRoute } from "@mono-agent/contracts";
import { resolveAntigravityWorkdir } from "./antigravity-cli.js";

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
  readonly access?: unknown;
}

/** Both permission surfaces are fixed for the lifetime of the role. Choice
 * membership, separately intersected on each turn, may only narrow. */
export async function pinSubagentChoice(input: ChoicePinRequest, deps: {
  config: MonoAgentConfig;
  privateRoots: () => Promise<readonly string[]>;
  serverGrant: (role: MonoAgentSubagentConfig) => unknown;
  instructions: ReturnType<typeof readChoiceInstructions> | undefined;
  home: string | undefined;
}): Promise<SubagentChoicePin> {
  try {
    const { config } = deps;
    const role = config.subagents?.definitions?.find((profile) => profile.name === input.name);
    const policy = role?.choicePolicy;
    if (!role || !policy || !config.subagents?.enabled || !deps.instructions || !isDeepStrictEqual(input.selected,
      resolveSubagentChoice(policy, { model: input.selected.alias, effort: input.selected.effort }))) refused();
    const { choices: _choices, ...authority } = policy;
    const access = input.access as { sandboxPolicy?: unknown; permitsChildFolder?: (folder: string) => boolean; permitsInstructionFile?: (path: string) => boolean; workspace?: string } | undefined;
    const candidate = input.prior?.folder ?? input.workdir ?? input.cwd ?? access?.workspace ?? config.runtime.workspace;
    if (!isAbsolute(candidate) || !access?.permitsChildFolder || input.workdir && (!policy.shareWithAntigravity || input.prior && input.prior.folder !== input.workdir)) refused();
    const externalFolder = async (target: string) => await resolveAntigravityWorkdir(target, { sandboxPolicy: access.sandboxPolicy }, { config,
      privateRoots: async () => [...await deps.privateRoots(), ...(deps.home ? [resolve(deps.home, ".gemini")] : [])] });
    const folder = policy.shareWithAntigravity ? await externalFolder(candidate) : await realpath(candidate);
    if (!access.permitsChildFolder(candidate) || !access.permitsChildFolder(folder)) refused();
    const info = await stat(folder, { bigint: true });
    if (!info.isDirectory()) refused();
    if (role.promptPath && policy.shareWithAntigravity) {
      // A file outside the sharing roots cannot become an external prompt via a native alias.
      const parent = dirname(role.promptPath);
      if (await externalFolder(parent) !== parent || !access.permitsChildFolder(parent) || !access.permitsInstructionFile?.(role.promptPath)) refused();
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
  } catch { return refused(); }
}

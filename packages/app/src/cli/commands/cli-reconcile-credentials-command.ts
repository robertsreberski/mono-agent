import { realpath } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { dirname, resolve } from "node:path";
import type { SettingsV2Channel } from "@mono-agent/channel-operator";
import { inspectCredentialReconciliation, reconcileChannelCredential } from "../../setup/channel-credential-reconciliation.js";

interface ReconciliationTerminal {
  readonly interactive: boolean;
  readonly print: (value: string) => void;
  readonly ask: (question: string) => Promise<string>;
}
const defaultTerminal = (): ReconciliationTerminal => ({
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  print: (value) => { process.stdout.write(value); },
  ask: async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try { return await rl.question(question); } finally { rl.close(); }
  },
});

export async function runReconcileCredentials(path: string, card: SettingsV2Channel, terminal = defaultTerminal()): Promise<number> {
  if (!terminal.interactive) { terminal.print("Credential reconciliation requires the owner terminal. Nothing was changed.\n"); return 1; }
  try {
    const configPath = await realpath(resolve(path));
    const common = { configPath, cwd: dirname(configPath), env: process.env, card };
    const retained = await inspectCredentialReconciliation({ ...common, choice: "keep-disabled" });
    terminal.print(`Unconfirmed ${card} credential change. Saved activation: ${retained.wasEnabled ? "On" : "Off"}.\n`);
    terminal.print(`Bot token: ${retained.setup.bot}${retained.setup.app === undefined ? "" : ` · App token: ${retained.setup.app}`}\n`);
    terminal.print("Presence does not identify which value was written. Verify it in the agent folder before finishing. Nothing is sent or started.\n");
    const ready = await inspectCredentialReconciliation({ ...common, choice: "finish" }).catch(() => undefined);
    const answer = (await terminal.ask(ready === undefined ? "Type keep-disabled, or press Enter to cancel: " : "Type finish to enable, keep-disabled to disable, or press Enter to cancel: ")).trim();
    if (answer !== "keep-disabled" && (answer !== "finish" || ready === undefined)) return 1;
    const evidence = answer === "finish" ? ready!.evidence : retained.evidence;
    await reconcileChannelCredential({ ...common, choice: answer }, evidence);
    terminal.print("Setup reconciled. Tokens were not rewritten and no restart was requested.\n");
    return 0;
  } catch {
    terminal.print("Credential setup could not be verified and remains blocked. Inspect the configuration and dotenv in the owner terminal.\n");
    return 1;
  }
}

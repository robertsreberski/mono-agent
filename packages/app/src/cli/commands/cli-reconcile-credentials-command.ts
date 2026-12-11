import { resolveCredentialEnvironmentName } from "../../setup/credential-names.js";
import { createInterface } from "node:readline/promises";
import { canonicalBackgroundConfigPath } from "../../service/background/target.js";
import { credentialFenceRepairInstructions, credentialReconcileCommand, readCredentialFence } from "../../setup/channel-credential-fence.js";
import { isSettingsV2Listener, type SettingsV2CredentialChannel } from "@mono-agent/channel-operator";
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

export async function runReconcileCredentials(path: string, card: SettingsV2CredentialChannel, terminal = defaultTerminal(), cwd = process.cwd()): Promise<number> {
  const listener = isSettingsV2Listener(card);
  const noun = listener ? "Bearer" : "Token";
  if (!terminal.interactive) { terminal.print(`${noun} reconciliation requires the owner terminal. Nothing was changed.\n`); return 1; }
  try {
    const configPath = await canonicalBackgroundConfigPath(cwd, path);
    const common = { configPath, cwd, env: process.env, card };
    const prefix = `MONO_AGENT_${card.toUpperCase().replace(/-/gu, "_")}`;
    const keys = listener ? resolveCredentialEnvironmentName(card === "webhook" ? "webhook-client" : "openai-client") : card === "slack" ? `${prefix}_BOT_TOKEN and ${prefix}_APP_TOKEN` : `${prefix}_BOT_TOKEN`;
    const repair = listener ? `In the selected dotenv, store the intended ${keys} to confirm the bearer, or turn the listener off in the source that owns activation. Then run: ${credentialReconcileCommand(configPath, card)}` : `In the selected dotenv, set ${prefix}_ENABLED=false to keep the channel off, or set ${prefix}_ENABLED=true and store the intended ${keys} to confirm the tokens. Then run: ${credentialReconcileCommand(configPath, card)}`;
    let fence;
    try { fence = await readCredentialFence(configPath); }
    catch { terminal.print(`${noun} setup could not be verified. ${credentialFenceRepairInstructions(configPath)}\n`); return 1; }
    if (fence?.card !== card) { terminal.print(`No unfinished ${noun.toLowerCase()} setup for this card. Nothing was changed.\n`); return 1; }
    const options = ["confirm-stored-tokens", "keep-disabled", "finish"] as const;
    const candidates = await Promise.all(options.map(async (choice) => [choice, await inspectCredentialReconciliation({ ...common, choice }).catch(() => undefined)] as const));
    const review = candidates.find(([, candidate]) => candidate !== undefined)?.[1];
    if (review === undefined) { terminal.print(`Check the selected dotenv and configuration. No reconciliation can be confirmed yet; the fence remains. ${repair}\n`); return 1; }
    terminal.print(`Unfinished ${card} ${listener ? "bearer" : "token"} setup. ${review.environmentEnabled !== undefined ? `Activation is set by the environment: ${review.environmentEnabled ? "On" : "Off"}.` : `Saved activation: ${review.wasEnabled ? "On" : "Off"}.`}\n`);
    terminal.print(`${listener ? "Client bearer" : "Bot token"}: ${review.setup.bot}${review.setup.app === undefined ? "" : ` · App token: ${review.setup.app}`}\n`);
    terminal.print("Presence does not identify which value was written. Verify it in the agent folder before finishing. Nothing is sent or started.\n");
    const available = candidates.filter(([, candidate]) => candidate !== undefined);
    if (available.some(([choice, candidate]) => choice === "keep-disabled" && candidate !== undefined && candidate.patch === undefined)) {
      terminal.print("For environment-owned activation, keep-disabled clears only the hold; it does not change activation or save tokens.\n");
      if (review.environmentEnabled === true) terminal.print(`Before starting, repair activation or tokens. ${repair}\n`);
    }
    const answer = (await terminal.ask(`Type ${available.map(([choice]) => choice).join(" or ")}, or press Enter to cancel: `)).trim();
    const match = available.find(([choice]) => choice === answer);
    if (!match?.[1]) return 1;
    await reconcileChannelCredential({ ...common, choice: match[0] }, match[1].evidence);
    terminal.print(listener ? "Setup finished. The bearer was not rewritten and no restart was requested.\n" : "Setup finished. Tokens were not rewritten and no restart was requested.\n");
    return 0;
  } catch {
    terminal.print(`${noun} setup could not be verified and remains blocked. Inspect the configuration and dotenv in the owner terminal.\n`);
    return 1;
  }
}

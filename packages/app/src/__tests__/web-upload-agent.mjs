// Isolated configured receiver for the opt-in upload proof. Built packages,
// ephemeral workspace, no extensions or provider network.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { startTuiAdapter } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { browserTurnOperator } from "../../dist/channels/browser-intent.js";
import { uploadOperator } from "../../dist/channels/upload-streams.js";
import { createConfiguredAgentResponderForApp } from "../../dist/composition/configured-agent.js";

const [root, stateDir] = process.argv.slice(2);
const workspace = join(root, "workspace"), identityPath = join(root, "IDENTITY.md");
await mkdir(workspace);
await writeFile(identityPath, "You are a fictional testing agent.");
const model = "claude-haiku-5-5";
const config = resolveJsonMonoAgentConfig({ cwd: root, json: {
  runtime: { model: `anthropic:${model}`, workspace, session: { mode: "continuous", rollover: "none" } }, context: { identityPath },
} });
const faux = fauxProvider({ provider: "anthropic", models: [{ id: model }] });
const models = createModels(); models.setProvider(faux.provider);
const runtime = createMonoRuntime({ workspace });
const responder = await createConfiguredAgentResponderForApp({ config, cwd: root, runtime, runtimeOptions: { piResolvedModels: models } }, {});
const operator = await startTuiAdapter({ host: "127.0.0.1", port: 0, responder, info: { label: "Example Agent", model: config.runtime.model.reference },
  browserIntent: { ...browserTurnOperator("example"), runUpload: uploadOperator({ stateDir }) },
});
const initial = process.memoryUsage();
const peak = { rss: initial.rss, heapUsed: initial.heapUsed, arrayBuffers: initial.arrayBuffers };
const sample = setInterval(() => {
  const now = process.memoryUsage();
  for (const key of Object.keys(peak)) peak[key] = Math.max(peak[key], now[key]);
}, 10);
faux.setResponses(["Archive received.", "Both files received.", "Text received."].map(text => ({ messages }) => {
  const current = messages.at(-1);
  process.send({ providerBytes: Buffer.byteLength(JSON.stringify(messages)),
    userText: JSON.stringify(current?.content).slice(0, 8192), bufferDelta: peak.arrayBuffers - initial.arrayBuffers, rssDelta: peak.rss - initial.rss, heapDelta: peak.heapUsed - initial.heapUsed });
  return fauxAssistantMessage([fauxText(text)]);
}));
process.on("message", async command => {
  if (command === "stall") {
    // Fault injection only after both successful round trips. Leave the actual
    // loopback response open at headers until the operator aborts the pull.
    const request = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const response = await request(url, init);
      if (String(url).endsWith("/internal/v1/uploads") && response.headers.get("content-type") === "application/octet-stream") {
        process.send("paused");
        init.signal.throwIfAborted();
        await new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      }
      return response;
    };
    process.send("ready");
    return;
  }
  clearInterval(sample);
  await operator.stop();
  await responder.dispose();
  await runtime.disposeAllSessions();
  process.disconnect();
});
process.send({ baseUrl: operator.baseUrl, artifactDir: config.artifacts.dir, startedAt: new Date(performance.timeOrigin).toISOString() });

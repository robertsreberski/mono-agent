import { fileURLToPath } from "node:url";

// The webapp is installed independently of the framework workspace. Resolve
// dependency-free browser contracts to its authoritative source, not
// to an incidental ancestor node_modules or a prebuilt contracts barrel.
export const sharedSourceAliases = [{
  find: /^@mono-agent\/contracts\/compaction-progress$/,
  replacement: fileURLToPath(new URL("../../contracts/src/compaction-progress.ts", import.meta.url)),
}, {
  find: /^@mono-agent\/contracts\/provider-usage$/,
  replacement: fileURLToPath(new URL("../../contracts/src/provider-usage.ts", import.meta.url)),
}, {
  find: /^@mono-agent\/contracts\/reply-references$/,
  replacement: fileURLToPath(new URL("../../contracts/src/reply-references.ts", import.meta.url)),
}, {
  find: /^@mono-agent\/contracts\/subagent-presentation$/,
  replacement: fileURLToPath(new URL("../../contracts/src/subagent-presentation.ts", import.meta.url)),
}, {
  find: /^@mono-agent\/contracts\/upkeep-accounting$/,
  replacement: fileURLToPath(new URL("../../contracts/src/upkeep-accounting.ts", import.meta.url)),
}, {
  find: /^@mono-agent\/channel-operator\/agent-settings$/,
  replacement: fileURLToPath(new URL("../../channel-operator/src/agent-settings.ts", import.meta.url)),
}];

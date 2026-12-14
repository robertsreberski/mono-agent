import { join } from "node:path";
import { verifyPackedAgentBrowserSelection } from "./agent-browser.mjs";

// A fresh process after the full isolated app smoke: no cached selection,
// no change to the app manifest or to other native optional dependencies.
const consumerDir = process.cwd();
await verifyPackedAgentBrowserSelection({
  appDir: join(consumerDir, "node_modules", "@mono-agent", "app"),
  consumerDir,
  expect: "omitted",
});
console.log("Packed app found no agent-browser copy in either placement; nothing fell through.");

import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Never put live test fixtures under the checkout or a world-writable root. */
export function trustedTestScratch(prefix: string): string {
  const tmp = realpathSync(tmpdir());
  // macOS per-user TMPDIR is trusted. Linux /tmp normally isn't.
  const root = (lstatSync(tmp).mode & 0o002) === 0 ? tmp : realpathSync(homedir());
  return mkdtempSync(join(root, prefix));
}

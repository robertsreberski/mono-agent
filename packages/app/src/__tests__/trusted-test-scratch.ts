import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Never put live test fixtures under the checkout or a world-writable root. */
export function trustedTestScratch(prefix: string): string {
  const tmp = realpathSync(tmpdir());
  // macOS per-user TMPDIR is trusted. Linux /tmp normally isn't.
  if ((lstatSync(tmp).mode & 0o002) === 0) return mkdtempSync(join(tmp, prefix));
  const root = join(realpathSync(homedir()), ".mono-agent-test-scratch");
  mkdirSync(root, { mode: 0o700, recursive: true });
  const details = lstatSync(root);
  if (!details.isDirectory() || (details.mode & 0o077) !== 0 || details.uid !== process.getuid?.()) {
    throw new Error("Unsafe owner-private App test scratch directory.");
  }
  return mkdtempSync(join(root, prefix));
}

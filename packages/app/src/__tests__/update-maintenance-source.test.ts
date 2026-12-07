import { chmod, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { readUpdateHold } from "../service/update/apply-hold.js";
import { inspectMaintenanceSource } from "../service/update/maintenance-source.js";
import { updateMaintenanceFixture } from "./fixtures/update-maintenance-source-fixture.js";

it("reads only owner-private, exact hold records and binds them to the canonical checkout", async () => {
  const f = await updateMaintenanceFixture();
  const read = async () => (await readUpdateHold(f.paths, f.checkout)).state;
  try {
    expect(await read()).toBe("absent");
    await f.writeHold();
    expect(await read()).toBe("present");
    const other = join(f.home, "second-checkout");
    await mkdir(other);
    await f.writeHold({ checkoutPath: other });
    expect(await read()).toBe("other-checkout");
    expect(await inspectMaintenanceSource(f.cliPath, f.home)).toMatchObject({ kind: "checkout" });
    await rm(other, { recursive: true });
    expect(await read()).toBe("other-checkout"); // ENOENT: the bound checkout was removed.
    expect(await inspectMaintenanceSource(f.cliPath, f.home)).toMatchObject({ kind: "checkout" });
    await writeFile(other, "not a directory");
    await f.writeHold({ checkoutPath: join(other, "child") });
    expect(await read()).toBe("other-checkout"); // ENOTDIR: the named checkout no longer exists.
    const dangling = join(f.home, "dangling");
    await symlink(join(f.home, "missing"), dangling);
    const alias = join(f.home, "alias");
    await symlink(f.checkout, alias);
    for (const invalid of [
      { schema: "future" }, { extra: true }, { checkoutPath: alias }, { checkoutPath: "relative" },
      { operationId: "" }, { createdAt: "2030-01-02" },
      { checkoutPath: dangling }, { checkoutPath: join(dangling, "child") }, { checkoutPath: join(alias, "missing") },
    ]) {
      await f.writeHold(invalid);
      expect(await read()).toBe("unreadable");
    }
    await f.writeHold();
    await chmod(f.paths.holdPath, 0o622);
    expect(await read()).toBe("unreadable");
    const relocated = `${f.paths.holdPath}.real`;
    await chmod(f.paths.holdPath, 0o600);
    await rename(f.paths.holdPath, relocated);
    await symlink(relocated, f.paths.holdPath);
    expect(await read()).toBe("unreadable");
    expect(await inspectMaintenanceSource(f.cliPath, f.home)).toMatchObject({ kind: "unavailable" });
    await chmod(f.paths.directory, 0o755);
    expect(await read()).toBe("unreadable");
  } finally {
    await f.cleanup();
  }
});

it("detects marker replacement with identical bytes and newly created locks or holds", async () => {
  const f = await updateMaintenanceFixture();
  try {
    const source = await inspectMaintenanceSource(f.cliPath, f.home);
    expect(source.kind).toBe("checkout");
    if (source.kind !== "checkout") throw new Error("fixture was not attested");
    expect(await source.readCheckout()).toEqual({ fingerprint: source.fingerprint });
    await f.block("build lock");
    expect(await source.readCheckout()).toEqual({ reason: "build lock present" });
    await rm(f.lockPath);
    await f.writeHold();
    expect(await source.readCheckout()).toEqual({ reason: "update hold present" });
    await rm(f.paths.holdPath);
    await rename(f.markerPath, `${f.markerPath}.previous`);
    await f.writeMarker();
    expect((await source.readCheckout()).fingerprint).not.toBe(source.fingerprint);
  } finally {
    await f.cleanup();
  }
});

it("preserves non-checkout behavior but does not bypass the guard via a CLI alias", async () => {
  const f = await updateMaintenanceFixture();
  try {
    const installed = join(f.home, "node_modules", "@mono-agent", "app", "dist", "cli.js");
    const vendored = join(f.home, "vendored", "packages", "app", "dist", "cli.js");
    for (const path of [installed, vendored]) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "// fictional non-checkout CLI");
    }
    const otherWorkspace = join(f.home, "vendored");
    await writeFile(join(otherWorkspace, "pnpm-workspace.yaml"), "packages: []\n");
    await writeFile(join(otherWorkspace, "package.json"), JSON.stringify({ name: "fictional-vendor" }));
    await f.writeHold();
    for (const path of [installed, vendored]) {
      expect(await inspectMaintenanceSource(path, f.home)).toEqual({ kind: "unguarded", cliPath: path });
    }
    const link = join(f.home, "alias.js");
    await symlink(f.cliPath, link);
    expect(await inspectMaintenanceSource(link, f.home)).toEqual({ kind: "unavailable", reason: "controller CLI unavailable" });
  } finally {
    await f.cleanup();
  }
});

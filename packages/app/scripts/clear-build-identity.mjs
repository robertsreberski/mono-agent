import { rmSync } from "node:fs";

// A package-only build has no workspace source attestation. Clear it even if
// compilation later fails, so it can never claim an earlier build's commit.
rmSync(new URL("../dist/build-identity.json", import.meta.url), { force: true });

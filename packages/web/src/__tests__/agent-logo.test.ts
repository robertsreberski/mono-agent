import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { AGENT_LOGO_FORMATS, AGENT_LOGO_MAX_BYTES, agentLogoUrl, validateAgentLogo } from "../agent-logo.js";
import type { WebAgentSummary } from "../contracts.js";
import { WebStore } from "../store.js";
import { WEB_STORAGE_SCHEMA_VERSION } from "../store-migrations.js";
import { logoJpeg, logoLosslessWebp, logoPng, logoWebp, pngChunk } from "./agent-logo-fixture.js";
import { temporaryRoot } from "./helpers.js";

const png = logoPng();
const apng = Buffer.concat([png.subarray(0, 33), pngChunk("acTL", Buffer.alloc(8)), png.subarray(33)]);
const extendedWebp = (flag: number, animationChunk = false) => {
  const ext = Buffer.from("565038580a000000000000000f00000b0000", "hex");
  ext[8] = flag;
  const bytes = Buffer.concat([logoWebp.subarray(0, 12), ext, logoWebp.subarray(12),
    ...(animationChunk ? [Buffer.from("414e494d06000000000000000000", "hex")] : [])]);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
};

const hugeJpeg = Buffer.from(logoJpeg);
hugeJpeg.writeUInt16BE(1025, hugeJpeg.indexOf(Buffer.from([0xff, 0xc2])) + 7);
const hugeLossless = Buffer.from(logoLosslessWebp);
hugeLossless.writeUInt32LE((hugeLossless.readUInt32LE(21) & ~0x3fff) | 1024, 21);
const fullPng = Buffer.concat([png.subarray(0, -12), pngChunk("tEXt", Buffer.alloc(AGENT_LOGO_MAX_BYTES - png.length - 12, 65)), png.subarray(-12)]);

it("encodes a source as one path segment and never publishes a dot-segment URL", () => {
  const digest = "a".repeat(64);
  for (const id of ["", ".", ".."]) expect(agentLogoUrl(id, digest)).toBeUndefined();
  expect(agentLogoUrl("alpha/beta #1", digest)).toBe(`/api/v1/agents/alpha%2Fbeta%20%231/logo/${digest}`);
  expect(agentLogoUrl("alpha", "not-a-digest")).toBeUndefined();
});

describe("agent logo image header admission", () => {
  it.each([["PNG", png, "image/png"], ["progressive JPEG", logoJpeg, "image/jpeg"], ["lossy WebP", logoWebp, "image/webp"], ["lossless WebP", logoLosslessWebp, "image/webp"], ["extended WebP", extendedWebp(0), "image/webp"], ["PNG at the byte cap", fullPng, "image/png"]] as const)(
    "accepts static %s bytes", (_name, bytes, mime) => {
      expect(validateAgentLogo(bytes, mime)).toMatchObject({ mime, digest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    });
  it.each([
    ["empty", Buffer.alloc(0), undefined, 400],
    ["SVG", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), "image/png", 415],
    ["GIF", Buffer.from("GIF89a"), "image/png", 415],
    ["different MIME", png, "image/jpeg", 415],
    ["APNG", apng, undefined, 415],
    ["animated WebP flag", extendedWebp(2), undefined, 415],
    ["animated WebP chunk", extendedWebp(0, true), undefined, 415],
    ["truncated PNG", png.subarray(0, -4), undefined, 400],
    ["truncated JPEG", logoJpeg.subarray(0, -9), undefined, 400],
    ["truncated WebP", logoWebp.subarray(0, -2), undefined, 400],
    ["huge PNG side", logoPng(1025), undefined, 400],
    ["huge JPEG side", hugeJpeg, undefined, 400],
    ["huge WebP side", hugeLossless, undefined, 400],
    ["huge body", Buffer.alloc(AGENT_LOGO_MAX_BYTES + 1), undefined, 413],
  ] as const)("rejects %s with actionable limits", (_name, bytes, mime, status) => {
    expect(() => validateAgentLogo(bytes, mime)).toThrow(expect.objectContaining({ status, message: expect.stringContaining(AGENT_LOGO_FORMATS) }));
  });
});

it("migrates schema 45 and retains source-owned logos across reopen and rediscovery", async () => {
  const root = await temporaryRoot();
  const stateDir = join(root, "state");
  const alpha: WebAgentSummary = { sourceId: "alpha", label: "Alpha Agent", status: "offline", pinned: false, supportsAttachments: false,
    runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } }, updatedAt: "2030-01-02T12:00:00.000Z" };
  const beta = { ...alpha, sourceId: "beta", label: "Beta Agent" };
  let store: WebStore | undefined;
  try {
    store = await WebStore.open({ stateDir });
    store.replaceAgents([alpha, beta]);
    const path = store.paths.database;
    store.close();
    const db = new DatabaseSync(path);
    try { db.exec("DROP TABLE agent_logos; PRAGMA user_version=45"); } finally { db.close(); }
    store = await WebStore.open({ stateDir });
    const upgraded = new DatabaseSync(path);
    try { expect(upgraded.prepare("PRAGMA user_version").get()).toEqual({ user_version: WEB_STORAGE_SCHEMA_VERSION }); } finally { upgraded.close(); }
    expect(store.getAgent("alpha")).not.toHaveProperty("logoUrl");
    const logo = validateAgentLogo(png);
    const { agent, changed } = store.setAgentLogo("alpha", logo);
    expect(changed).toBe(true);
    expect(store.setAgentLogo("alpha", logo).changed).toBe(false);
    expect(store.getAgentLogo("beta", logo.digest)).toBeUndefined();
    expect(store.replaceAgents([alpha, beta])).toBe(false);
    expect(store.replaceAgents([beta])).toBe(true);
    expect(store.getAgentLogo("alpha", logo.digest)).toBeUndefined();
    store.close();
    store = await WebStore.open({ stateDir });
    expect(store.replaceAgents([alpha, beta])).toBe(true);
    expect(store.getAgent("alpha")?.logoUrl).toBe(agent.logoUrl);
    expect(store.getAgent("beta")).not.toHaveProperty("logoUrl");
    expect(Buffer.from(store.getAgentLogo("alpha", logo.digest)!.bytes)).toEqual(png);
    expect(store.setAgentLogo("alpha", null).changed).toBe(true);
    expect(store.setAgentLogo("alpha", null).changed).toBe(false);
  } finally { store?.close(); await rm(root, { recursive: true, force: true }); }
});

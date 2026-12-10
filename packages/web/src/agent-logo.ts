import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import express, { type RequestHandler } from "express";
import { WebConsoleError } from "./errors.js";

export const AGENT_LOGO_MAX_BYTES = 512 * 1024;
const MAX_SIDE = 1024;
export const AGENT_LOGO_FORMATS = "Use a static PNG, JPEG or WebP up to 512 KiB (524288 bytes) and 1024×1024 pixels.";
const PNG = "image/png";
const JPEG = "image/jpeg";
const WEBP = "image/webp";
const MIME_TYPES = [PNG, JPEG, WEBP] as const;
type LogoMime = typeof MIME_TYPES[number];

export interface AgentLogo {
  readonly mime: LogoMime;
  readonly digest: string;
  readonly bytes: Uint8Array;
}

export function agentLogoUrl(sourceId: string, digest: string): string | undefined {
  // Dot segments would be normalized by the browser instead of reaching the
  // selected agent's route. Never advertise an unusable asset URL.
  if (!sourceId || sourceId === "." || sourceId === ".." || !/^[a-f0-9]{64}$/u.test(digest)) return undefined;
  return `/api/v1/agents/${encodeURIComponent(sourceId)}/logo/${digest}`;
}

function invalid(reason: string, status = 400): never {
  throw new WebConsoleError("invalid_agent_logo", `${reason} ${AGENT_LOGO_FORMATS}`, status);
}

/** Shares framing limits between both ingress routes; never decompress uploads. */
export function readAgentLogoBody<Params extends Record<string, string> = Record<string, string>>(binaryGrant = false): RequestHandler<Params> {
  const raw = express.raw({ type: () => true, inflate: false, limit: AGENT_LOGO_MAX_BYTES });
  return (req, res, next) => {
    const mime = req.header("content-type")?.toLowerCase();
    const allowed = binaryGrant ? mime === "application/octet-stream" : MIME_TYPES.some((item) => item === mime);
    if (!allowed) return next(new WebConsoleError("invalid_agent_logo", AGENT_LOGO_FORMATS, 415));
    raw(req, res, (error?: { status?: number }) => {
      if (error?.status === 413 || error?.status === 415) {
        return next(new WebConsoleError("invalid_agent_logo", AGENT_LOGO_FORMATS, error.status));
      }
      if (error) return next(error);
      if (!Buffer.isBuffer(req.body)) return next(new WebConsoleError("invalid_agent_logo", AGENT_LOGO_FORMATS, 400));
      next();
    });
  };
}

export function validateAgentLogo(bytes: Buffer, declaredMime?: string): AgentLogo {
  if (bytes.length > AGENT_LOGO_MAX_BYTES) invalid("The logo is too large.", 413);
  if (bytes.length === 0) invalid("The logo is empty.");
  const mime = bytes.subarray(0, 8).equals(PNG_SIGNATURE) ? PNG
    : bytes[0] === 0xff && bytes[1] === 0xd8 ? JPEG
    : tagAt(bytes, 0) === "RIFF" && tagAt(bytes, 8) === "WEBP" ? WEBP : undefined;
  if (mime === undefined || (declaredMime !== undefined && declaredMime.toLowerCase() !== mime)) {
    invalid("Unsupported logo type or mismatched Content-Type.", 415);
  }
  if (mime === PNG) checkPng(bytes);
  else if (mime === JPEG) checkJpeg(bytes);
  else checkWebp(bytes);
  return { mime, digest: createHash("sha256").update(bytes).digest("hex"), bytes };
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_DEPTHS: Readonly<Record<number, readonly number[]>> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

function dimensions(width: number, height: number): void {
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) invalid("Invalid logo dimensions.");
}

function malformed(): never { return invalid("Malformed image headers."); }
function animated(): never { return invalid("Animated logos are not supported.", 415); }
function tagAt(bytes: Buffer, offset: number): string { return bytes.toString("latin1", offset, offset + 4); }

function checkPng(bytes: Buffer): void {
  let hasImage = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const start = offset + 8;
    const end = start + length;
    const kind = tagAt(bytes, offset + 4);
    if (end + 4 > bytes.length || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/u.test(kind)) malformed();
    if (kind === "acTL" || kind === "fcTL" || kind === "fdAT") animated();
    if (offset === 8) {
      if (kind !== "IHDR" || length !== 13) malformed();
      dimensions(bytes.readUInt32BE(start), bytes.readUInt32BE(start + 4));
      if (!PNG_DEPTHS[bytes[start + 9]!]?.includes(bytes[start + 8]!)
        || bytes[start + 10] !== 0 || bytes[start + 11] !== 0 || bytes[start + 12]! > 1) malformed();
    } else if (kind === "IHDR") malformed();
    if (crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) malformed();
    if (kind === "IDAT" && length > 0) hasImage = true;
    if (kind === "IEND") {
      if (!hasImage || length !== 0 || end + 4 !== bytes.length) malformed();
      return;
    }
    offset = end + 4;
  }
  malformed();
}

// Read JPEG marker lengths, not coefficients. Scan data is opaque except for
// stuffed FF bytes and restart markers; require a frame, a scan, and an EOI.
function checkJpeg(bytes: Buffer): void {
  let frame = false;
  let scan = false;
  let inScan = false;
  for (let offset = 2; offset < bytes.length;) {
    if (inScan) {
      offset = bytes.indexOf(0xff, offset);
      if (offset < 0) malformed();
    } else if (bytes[offset] !== 0xff) malformed();
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined) malformed();
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    inScan = false;
    if (marker === 0xd9 && frame && scan && offset === bytes.length) return;
    if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)
      || offset + 2 > bytes.length) malformed();
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) malformed();
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (frame || ![0xc0, 0xc1, 0xc2].includes(marker) || size < 11) malformed();
      const components = bytes[offset + 7]!;
      if (size !== 8 + 3 * components || components < 1 || components > 4 || bytes[offset + 2] !== 8) malformed();
      dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
      frame = true;
    } else if (marker === 0xda) {
      if (!frame || size < 8 || size !== 6 + 2 * bytes[offset + 2]!) malformed();
      scan = inScan = true;
    }
    offset += size;
  }
  malformed();
}

function checkWebp(bytes: Buffer): void {
  if (bytes.length < 20 || bytes.readUInt32LE(4) !== bytes.length - 8) malformed();
  let canvas: readonly [number, number] | undefined;
  let image = false;
  let offset = 12;
  for (; offset + 8 <= bytes.length;) {
    const kind = tagAt(bytes, offset);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size + (size % 2);
    if (end > bytes.length || (size % 2 === 1 && bytes[end - 1] !== 0)) malformed();
    if (kind === "ANIM" || kind === "ANMF") animated();
    if (kind === "VP8X") {
      if (offset !== 12 || size !== 10) malformed();
      if (bytes[start]! & 0x02) animated();
      if ((bytes[start]! & 0xc1) !== 0 || bytes.readUIntBE(start + 1, 3) !== 0) malformed();
      canvas = [1 + bytes.readUIntLE(start + 4, 3), 1 + bytes.readUIntLE(start + 7, 3)];
      dimensions(...canvas);
    } else if (kind === "VP8 " || kind === "VP8L") {
      if (image || (offset !== 12 && canvas === undefined)) malformed();
      let width: number;
      let height: number;
      if (kind === "VP8 ") {
        if (size < 10 || (bytes[start]! & 1) !== 0 || bytes.readUIntBE(start + 3, 3) !== 0x9d012a) malformed();
        width = bytes.readUInt16LE(start + 6) & 0x3fff;
        height = bytes.readUInt16LE(start + 8) & 0x3fff;
      } else {
        if (size < 5 || bytes[start] !== 0x2f) malformed();
        const bits = bytes.readUInt32LE(start + 1);
        if (bits >>> 29 !== 0) malformed();
        width = 1 + (bits & 0x3fff);
        height = 1 + ((bits >>> 14) & 0x3fff);
      }
      dimensions(width, height);
      if (canvas !== undefined && (width !== canvas[0] || height !== canvas[1])) malformed();
      image = true;
    }
    offset = end;
  }
  if (!image || offset !== bytes.length) malformed();
}

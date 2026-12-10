import { crc32, deflateSync } from "node:zlib";

export function pngChunk(type: string, data = Buffer.alloc(0)): Buffer {
  const payload = Buffer.concat([Buffer.from(type), data]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(payload));
  return Buffer.concat([header, payload, crc]);
}

/** Fictional geometric mountain illustration; no fixture assets or raster dependencies. */
export function logoPng(side = 96, alternate = false): Buffer<ArrayBuffer> {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; header[9] = 2;
  const stride = 1 + side * 3;
  const pixels = Buffer.alloc(stride * side);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const a = x / side, b = y / side;
      const sun = Math.hypot(a - 0.69, b - 0.29) < 0.12;
      const mountain = b > 0.44 + Math.abs(a - 0.35) * 0.87;
      const hill = b > 0.56 + Math.abs(a - 0.74) * 0.72;
      const rgb = sun ? [255, 207, 123] : mountain ? [15, 75, 96] : hill ? [92, 83, 142]
        : alternate ? [60, 35, 92] : [107, 182, 191];
      pixels.set(rgb, y * stride + 1 + x * 3);
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(pixels)), pngChunk("IEND")]);
}

export const logoJpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAAMABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAVAQEBAAAAAAAAAAAAAAAAAAABBf/aAAwDAQACEAMQAAABqDM//8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQABBQIf/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQAGPwIf/8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQABPyEf/9oADAMBAAIAAwAAABAP/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAIP/aAAgBAQABPxAf/9k=", "base64");

export const logoWebp = Buffer.from("UklGRjIAAABXRUJQVlA4ICYAAABwAQCdASoQAAwAAUAmJaACdAFAAAD+5yLZb/5sD/yD/5B9zQAAAA==", "base64");

export const logoLosslessWebp = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvD8ACAAfQ2GpVs/+BiOh/AAA=", "base64");

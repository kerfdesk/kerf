// A PNG reader, a pixel comparison and a diff-image writer on `node:zlib` alone (no dependency): what the visual gate test
// (tests/v123-visual.test.mjs) and the zero-change proof of the design tokens compare pictures with. Not a test file itself.
//
// The reader takes what Chrome's `Page.captureScreenshot` writes (8-bit, not interlaced, grey / grey+alpha / RGB / RGBA / palette) and
// returns RGBA bytes.

import { crc32, deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decodes a PNG to { width, height, data } with `data` a Uint8Array of width * height * 4 (RGBA). */
export function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG file");
  let at = 8;
  let header = null;
  let palette = null;
  let alpha = null;
  const parts = [];
  while (at + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(at);
    const type = buffer.toString("latin1", at + 4, at + 8);
    const body = buffer.subarray(at + 8, at + 8 + size);
    at += 12 + size;
    if (type === "IHDR") header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], color: body[9], interlace: body[12] };
    else if (type === "PLTE") palette = body;
    else if (type === "tRNS") alpha = body;
    else if (type === "IDAT") parts.push(body);
    else if (type === "IEND") break;
  }
  if (!header) throw new Error("PNG without a header");
  if (header.depth !== 8 || header.interlace !== 0) throw new Error(`PNG with depth ${header.depth} / interlace ${header.interlace} is not supported`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.color];
  if (!channels) throw new Error(`PNG colour type ${header.color} is not supported`);
  const { width, height } = header;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(parts));
  if (raw.length < (stride + 1) * height) throw new Error("PNG data is short");
  const lines = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? lines[dst + x - channels] : 0;
      const up = y > 0 ? lines[dst - stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? lines[dst - stride + x - channels] : 0;
      let value = raw[src + x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) throw new Error(`PNG filter ${filter}`);
      lines[dst + x] = value & 255;
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    if (header.color === 6) {
      data[o] = lines[i * 4];
      data[o + 1] = lines[i * 4 + 1];
      data[o + 2] = lines[i * 4 + 2];
      data[o + 3] = lines[i * 4 + 3];
    } else if (header.color === 2) {
      data[o] = lines[i * 3];
      data[o + 1] = lines[i * 3 + 1];
      data[o + 2] = lines[i * 3 + 2];
      data[o + 3] = 255;
    } else if (header.color === 0) {
      data[o] = data[o + 1] = data[o + 2] = lines[i];
      data[o + 3] = 255;
    } else if (header.color === 4) {
      data[o] = data[o + 1] = data[o + 2] = lines[i * 2];
      data[o + 3] = lines[i * 2 + 1];
    } else {
      const index = lines[i];
      data[o] = palette?.[index * 3] ?? 0;
      data[o + 1] = palette?.[index * 3 + 1] ?? 0;
      data[o + 2] = palette?.[index * 3 + 2] ?? 0;
      data[o + 3] = alpha && index < alpha.length ? alpha[index] : 255;
    }
  }
  return { width, height, data };
}

function chunk(type, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
  return Buffer.concat([head, body, tail]);
}

/** Encodes RGBA bytes as a PNG file. */
export function encodePng({ width, height, data }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * Compares two decoded pictures. `tolerance`: the largest per-channel difference that still counts as the same pixel (anti-aliasing; 0 = exact).
 * Returns { same, sizeDiffers, width, height, differing, ratio, maxDelta, box, mask } where `differing` counts the pixels over the tolerance,
 * `ratio` is that count over all pixels, `maxDelta` the largest channel difference anywhere, `box` the rectangle that holds every differing pixel and
 * `mask` the per-pixel flags (for the diff image). Pictures of different sizes are different at every pixel.
 */
export function comparePictures(a, b, { tolerance = 0 } = {}) {
  if (a.width !== b.width || a.height !== b.height) return { same: false, sizeDiffers: true, width: a.width, height: a.height, other: { width: b.width, height: b.height }, differing: a.width * a.height, ratio: 1, maxDelta: 255, box: null, mask: null };
  const total = a.width * a.height;
  const mask = new Uint8Array(total);
  let differing = 0;
  let maxDelta = 0;
  let x0 = a.width;
  let y0 = a.height;
  let x1 = -1;
  let y1 = -1;
  for (let i = 0; i < total; i += 1) {
    const o = i * 4;
    let delta = Math.abs(a.data[o] - b.data[o]);
    const g = Math.abs(a.data[o + 1] - b.data[o + 1]);
    const bl = Math.abs(a.data[o + 2] - b.data[o + 2]);
    const al = Math.abs(a.data[o + 3] - b.data[o + 3]);
    if (g > delta) delta = g;
    if (bl > delta) delta = bl;
    if (al > delta) delta = al;
    if (delta > maxDelta) maxDelta = delta;
    if (delta > tolerance) {
      mask[i] = 1;
      differing += 1;
      const x = i % a.width;
      const y = (i - x) / a.width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return { same: differing === 0, sizeDiffers: false, width: a.width, height: a.height, differing, ratio: differing / total, maxDelta, box: differing > 0 ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null, mask };
}

/** A picture of where two pictures differ: the baseline dimmed, every differing pixel red. */
export function diffPicture(baseline, result) {
  const data = new Uint8Array(baseline.width * baseline.height * 4);
  for (let i = 0; i < baseline.width * baseline.height; i += 1) {
    const o = i * 4;
    if (result.mask?.[i]) {
      data[o] = 255;
      data[o + 1] = 0;
      data[o + 2] = 60;
    } else {
      data[o] = baseline.data[o] >> 2;
      data[o + 1] = baseline.data[o + 1] >> 2;
      data[o + 2] = baseline.data[o + 2] >> 2;
    }
    data[o + 3] = 255;
  }
  return { width: baseline.width, height: baseline.height, data };
}

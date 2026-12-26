// Generates the KERF mark: the SVG used by the web UI and the multi-size .ico embedded in kerf.exe.
//
//   node scripts/make-icon.mjs
//
// The mark: two massive planes separated by a thin diagonal kerf (the cut a saw leaves). It is
// defined on a 32-unit grid; the rasterizer below supersamples it (8x8 per pixel) so every size
// from 16 px up is drawn from the same geometry, with a wider kerf at the smallest sizes so the
// cut still reads. No dependencies: PNG and ICO are written by hand.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ACCENT = [0xb8, 0xff, 0x2c];
const TILE = [0x0b, 0x0d, 0x0f];
const ROUND = 7;

/** The two planes for a kerf of `gap` units, on the 32-unit grid (7..25 square). */
function planes(gap) {
  const top = 18.5; // centre of the cut at the top edge
  const bottom = 14; // ... and at the bottom edge
  const h = gap / 2;
  return [
    [[7, 7], [top - h, 7], [bottom - h, 25], [7, 25]],
    [[top + h, 7], [25, 7], [25, 25], [bottom + h, 25]],
  ];
}

function svg() {
  const [a, b] = planes(3);
  const pts = (poly) => poly.map(([x, y]) => `${x},${y}`).join(" ");
  const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<rect width="32" height="32" rx="${ROUND}" fill="${hex(TILE)}"/>` +
    `<polygon points="${pts(a)}" fill="${hex(ACCENT)}"/>` +
    `<polygon points="${pts(b)}" fill="${hex(ACCENT)}"/>` +
    `</svg>\n`
  );
}

function inside(poly, x, y) {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function inTile(x, y) {
  const r = ROUND;
  const cx = Math.min(Math.max(x, r), 32 - r);
  const cy = Math.min(Math.max(y, r), 32 - r);
  return x >= 0 && x <= 32 && y >= 0 && y <= 32 && (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** RGBA pixels, top row first. */
function raster(size) {
  const shapes = planes(size <= 24 ? 4 : 3);
  const n = 8;
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const x = ((px + (sx + 0.5) / n) * 32) / size;
          const y = ((py + (sy + 0.5) / n) * 32) / size;
          const color = shapes.some((p) => inside(p, x, y)) ? ACCENT : inTile(x, y) ? TILE : null;
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            a += 255;
          }
        }
      }
      const samples = n * n;
      const i = (py * size + px) * 4;
      // Colour averaged over the covered samples (straight alpha), alpha = coverage.
      const covered = a / 255;
      out[i] = covered ? Math.round(r / covered) : 0;
      out[i + 1] = covered ? Math.round(g / covered) : 0;
      out[i + 2] = covered ? Math.round(b / covered) : 0;
      out[i + 3] = Math.round(a / samples);
    }
  }
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Classic 32-bit DIB entry (BITMAPINFOHEADER + bottom-up BGRA + AND mask), best compatibility. */
function dib(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR + AND masks
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const src = ((size - 1 - y) * size + x) * 4;
      const dst = (y * size + x) * 4;
      pixels[dst] = rgba[src + 2];
      pixels[dst + 1] = rgba[src + 1];
      pixels[dst + 2] = rgba[src];
      pixels[dst + 3] = rgba[src + 3];
    }
  }
  const maskRow = Math.ceil(size / 32) * 4;
  const mask = Buffer.alloc(maskRow * size); // all zero: alpha channel decides
  return Buffer.concat([header, pixels, mask]);
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map((size) => {
  const rgba = raster(size);
  return { size, data: size >= 64 ? png(size, rgba) : dib(size, rgba) };
});
const dir = Buffer.alloc(6 + 16 * images.length);
dir.writeUInt16LE(0, 0);
dir.writeUInt16LE(1, 2);
dir.writeUInt16LE(images.length, 4);
let offset = dir.length;
images.forEach(({ size, data }, i) => {
  const e = 6 + i * 16;
  dir[e] = size >= 256 ? 0 : size;
  dir[e + 1] = size >= 256 ? 0 : size;
  dir[e + 2] = 0;
  dir[e + 3] = 0;
  dir.writeUInt16LE(1, e + 4);
  dir.writeUInt16LE(32, e + 6);
  dir.writeUInt32LE(data.length, e + 8);
  dir.writeUInt32LE(offset, e + 12);
  offset += data.length;
});
const ico = Buffer.concat([dir, ...images.map((i) => i.data)]);

const write = (rel, data) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  console.log(`${rel}  ${data.length} bytes`);
};
write("crates/kerf/assets/kerf.ico", ico);
write("ui/public/favicon.svg", svg());
// README and the PDF are white pages: the mark stands on its ink tile there
write("docs/kerf-mark.svg", svg());
write("docs/kerf-icon-128.png", png(128, raster(128)));

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Colour arithmetic for themes: hex parsing, the WCAG contrast ratio, laying a translucent colour over another, mixing in a perceptual space, and
// what a colour looks like to someone with red-green colour blindness. No DOM, no React: the contrast guard (contrast.ts), the palette tests and
// the tool that derives the starter palettes (scripts/derive-palettes.mjs) all read it. Erasable TypeScript only (node runs it directly).

export type Rgb = readonly [number, number, number];

const clamp255 = (n: number) => Math.max(0, Math.min(255, Math.round(n)));

/** "#rgb", "#rrggbb" or "#rrggbbaa" (any case) as [r, g, b, a] with a in 0..1; null when it is none of them. */
export function parseHex(text: string): [number, number, number, number] | null {
  const m = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(text.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length <= 4) h = [...h].map((c) => c + c).join("");
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
}

export const toHex = ([r, g, b]: Rgb): string => `#${[r, g, b].map((v) => clamp255(v).toString(16).padStart(2, "0")).join("")}`;

/** The three numbers of a colour as a token's value ("16, 185, 129"). */
export const toChannels = ([r, g, b]: Rgb): string => `${clamp255(r)}, ${clamp255(g)}, ${clamp255(b)}`;

/** "16, 185, 129" (or with spaces) as three numbers; null when it is not a colour. */
export function parseChannels(text: string): Rgb | null {
  const parts = text.trim().split(/[\s,]+/).filter(Boolean);
  if (parts.length !== 3) return null;
  const numbers = parts.map(Number);
  return numbers.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? [numbers[0], numbers[1], numbers[2]] : null;
}

const linear = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const unlinear = (l: number) => 255 * (l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055);

/** WCAG relative luminance. */
export function luminance([r, g, b]: Rgb): number {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The WCAG contrast ratio of two colours (1 to 21). */
export function ratio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** `top` at opacity `alpha` laid over `under`, the way a browser mixes them (in sRGB). */
export function over(top: Rgb, alpha: number, under: Rgb): Rgb {
  return [0, 1, 2].map((i) => top[i] * alpha + under[i] * (1 - alpha)) as unknown as Rgb;
}

// ---- OKLab: mixing that keeps the lightness steps even ----

type Lab = [number, number, number];

function toOklab([r, g, b]: Rgb): Lab {
  const [lr, lg, lb] = [linear(r), linear(g), linear(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

function fromOklab([L, a, b]: Lab): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    clamp255(unlinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s)),
    clamp255(unlinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s)),
    clamp255(unlinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)),
  ];
}

/** `a` and `b` mixed in OKLab: t = 0 is `a`, t = 1 is `b`. */
export function mix(a: Rgb, b: Rgb, t: number): Rgb {
  const [x, y] = [toOklab(a), toOklab(b)];
  return fromOklab([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** How far apart two colours look (the distance in OKLab; about 0.02 is the least a person tells apart side by side, 0.1 is plain). */
export function distance(a: Rgb, b: Rgb): number {
  const [x, y] = [toOklab(a), toOklab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

// ---- colour-vision deficiency (Machado, Oliveira and Fernandes 2009, full severity, applied in linear light) ----

const CVD = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
} as const;

export type Vision = "normal" | "protan" | "deutan";
export const VISIONS: readonly Vision[] = ["normal", "protan", "deutan"];

/** A colour as a person with `vision` sees it. */
export function seenBy(vision: Vision, rgb: Rgb): Rgb {
  if (vision === "normal") return rgb;
  const m = CVD[vision];
  const lin = [linear(rgb[0]), linear(rgb[1]), linear(rgb[2])];
  const out = m.map((row) => Math.max(0, Math.min(1, row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2])));
  return [clamp255(unlinear(out[0])), clamp255(unlinear(out[1])), clamp255(unlinear(out[2]))];
}

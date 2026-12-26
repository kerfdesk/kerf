// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The sandbox's theme: what the real core does with kerf-theme.toml (crates/kerf/src/theme.rs, api_theme.rs), without a file. The sandbox keeps the
// theme in memory: a starter palette chosen in Setup > Appearance is the theme until the page is closed. It answers the same routes, pushes the same
// `theme` message (after the hello and when the theme changes) and refuses what the core refuses (a colour that is not one), with the same words.
// Not a validator for everything the file may say: the colours, the numbers and the names, which is what the page can send from here.

import type { ThemeData, ThemeFile, ThemeProblem } from "../types.ts";

type Json = Record<string, unknown>;

/** Where the sandbox says its "file" is: there is none. */
export const SANDBOX_THEME_FILE = "Memory only (nothing is stored)";

const COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const TOKEN_KEY = /^[a-z][a-z0-9-]{0,39}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const normal = (hex: string): string => {
  let h = hex.slice(1).toLowerCase();
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  return `#${h}`;
};

/** The keys of a theme the sandbox keeps: a name, an author, colours, chart colours, and the numbers and flags of the other sections. Anything else is dropped. */
export function checkTheme(input: unknown): { theme: ThemeFile; problems: ThemeProblem[] } {
  return check(input);
}

function check(input: unknown): { theme: ThemeFile; problems: ThemeProblem[] } {
  const theme: ThemeFile = {};
  const problems: ThemeProblem[] = [];
  const bad = (key: string, value: unknown, why: string) => problems.push({ level: "error", key, value: String(value).slice(0, 40), why });
  if (!isObject(input)) return { theme, problems: [{ level: "error", key: "", value: "", why: "a theme is a JSON object" }] };
  for (const field of ["name", "author"] as const) {
    if (typeof input[field] === "string") theme[field] = (input[field] as string).slice(0, 60);
  }
  for (const section of ["colors", "chart"] as const) {
    const map = input[section];
    if (!isObject(map)) continue;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(map)) {
      if (!TOKEN_KEY.test(key)) bad(`${section}.${key}`, key, "a name is lower case letters, digits and hyphens");
      else if (typeof value !== "string" || !COLOUR.test(value)) bad(`${section}.${key}`, value, "a colour is #rgb, #rrggbb or #rrggbbaa in quotes");
      else out[key] = normal(value);
    }
    if (Object.keys(out).length > 0) theme[section] = out;
  }
  const num = (section: string, key: string, value: unknown, lo: number, hi: number): number | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < lo || value > hi) {
      bad(`${section}.${key}`, value, `a number from ${lo} to ${hi}`);
      return undefined;
    }
    return Math.round(value * 100) / 100;
  };
  const shape = isObject(input.shape) ? input.shape : {};
  const kept: NonNullable<ThemeFile["shape"]> = {};
  const card = num("shape", "radius_card_px", shape.radius_card_px, 0, 16);
  const control = num("shape", "radius_control_px", shape.radius_control_px, 0, 16);
  const gap = num("shape", "gap_px", shape.gap_px, 0, 16);
  if (card !== undefined) kept.radius_card_px = card;
  if (control !== undefined) kept.radius_control_px = control;
  if (gap !== undefined) kept.gap_px = gap;
  if (Object.keys(kept).length > 0) theme.shape = kept;
  const effects = isObject(input.effects) ? input.effects : {};
  const flags: NonNullable<ThemeFile["effects"]> = {};
  if (typeof effects.animations === "boolean") flags.animations = effects.animations;
  if (typeof effects.price_flash === "boolean") flags.price_flash = effects.price_flash;
  if (Object.keys(flags).length > 0) theme.effects = flags;
  return { theme, problems };
}

export class SimTheme {
  private theme: ThemeFile = {};
  private source: "file" | "default" = "default";
  private rev = 1;

  handles(method: string, path: string): boolean {
    return (path === "/api/theme" && (method === "GET" || method === "POST" || method === "DELETE")) || ((path === "/api/theme/background" || path === "/api/theme/file") && method === "GET");
  }

  /** `GET /api/theme`'s data, and the push without `t`. */
  view(): ThemeData {
    return { theme: this.theme, problems: [], file: SANDBOX_THEME_FILE, source: this.source, rev: this.rev };
  }

  /** The `{"t":"theme"}` message: sent after the hello and whenever the theme changes. */
  message(): Json {
    return { t: "theme", ...this.view() };
  }

  /** What the caller sends to the pages after a change: true when there is something to send. */
  request(method: string, path: string, body: Json, refuse: (message: string, status: number, code: string, extra?: Json) => never): { data: Json; push: boolean } {
    // `GET /api/theme/background`: the image the theme names. The sandbox's theme never names one (it keeps no files), so the answer is the core's own for that case
    // `GET /api/theme/file`: the export of the theme file; the sandbox keeps no file to hand over
    if (path === "/api/theme/file") return refuse("exporting the theme: the sandbox keeps no kerf-theme.toml - not available in the sandbox - download KERF to use it on testnet or mainnet", 400, "bad_request");
    if (path === "/api/theme/background") return refuse("not_found: the theme names no background image", 404, "not_found");
    if (method === "GET") return { data: { ...this.view() }, push: false };
    if (method === "DELETE") {
      const removed = this.source === "file";
      this.theme = {};
      this.source = "default";
      this.rev += 1;
      return { data: { ...this.view(), removed }, push: true };
    }
    if (!isObject(body.theme)) refuse("bad_request: send {\"theme\": {...}}: a theme is a JSON object", 400, "bad_request");
    const { theme, problems } = check(body.theme);
    if (problems.length > 0) {
      const first = problems[0];
      refuse(`theme_invalid: ${first.key ? `${first.key}: ` : ""}${first.why}`, 400, "theme_invalid", { problems });
    }
    this.theme = theme;
    this.source = "file";
    this.rev += 1;
    return { data: { ...this.view(), saved: true, backed_up: false }, push: true };
  }
}

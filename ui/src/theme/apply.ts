// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// A theme file's way onto the page. The file is untrusted text: the core validated it, and the page does not trust that. `planTheme` reads what
// arrived as DATA (a colour is three numbers, a number is a finite number inside a bound, a font is a list of plain names) and makes the plan: the
// CSS variables to set on <html>, the attributes that switch a rule of index.css on, and the lines the person is told (what the page left out, what
// the contrast guard found). `applyPlan` sets them with `style.setProperty` and `setAttribute`, and fires `theme.changed()` so canvases and the
// chart repaint. Nothing here builds CSS text, a <style> element or a URL out of a value: a font name is quoted by the page, a colour is written
// as its channels, and the one URL (the background picture) is a fixed route with a number after it.
//
// The message of the core replaces the previous theme: keys that are absent from the new one return to the default look.

import { setGap } from "../workspaceLayout.ts";
import { luminance, toChannels } from "./colorMath.ts";
import { DEFAULTS } from "./defaults.ts";
import {
  auditLook,
  DEPTH_BAR_ALPHA,
  depthBarAlpha,
  barOf,
  ctlOf,
  framesOf,
  isKillFinding,
  VOLUME_BAR_ALPHA,
  volumeBarAlpha,
  type Look,
} from "./contrast.ts";
import { PALETTES } from "./palettes.ts";
import { coloursOf } from "./tokenKeys.ts";
import { theme } from "./theme.ts";

/** A line the page says about a theme, besides the core's: what it left out, how a value was changed, what the guard found. */
export interface PageNote {
  level: "warning";
  /** `colors.bid`, `fonts.numbers.size_px`, or "" */
  key: string;
  text: string;
}

export interface ThemePlan {
  /** CSS custom properties for <html>: `--k-bid: "16, 185, 129"`. Every name starts with `--k-`. */
  vars: Record<string, string>;
  /** attributes for <html> that switch a rule of index.css on (`data-border-width`, `data-motion`): names are fixed, values are short fixed words or numbers */
  attrs: Record<string, string>;
  notes: PageNote[];
  /** the gap between panels in px: the workspace's layout arithmetic uses it (the CSS of the classic page reads --k-gap) */
  gap: number;
  /**
   * The panel effects this plan sets: the opacity of the panels' background and the blur behind them (`panels.opacity`, `background.blur_px`).
   * Null when the file asks for none (or none that can be drawn): the effects are off unless the file sets them. They cost frames on a slow
   * machine, so the page may leave them out of a plan (`PlanOptions.effects`) and say so (src/theme/effectsGuard.ts).
   */
  effects: PanelEffects | null;
}

/** What the file asks of the panels' look, after the page's own bounds. */
export interface PanelEffects {
  /** 0.5 to 0.99: the share of the panel colour that is kept */
  opacity: number;
  /** 0 when there is no blur, else 1 to 24 px */
  blur: number;
}

export interface PlanOptions {
  /** false: the panel effects are left out of the plan (the frame-rate guard switched them off) and no note says they are not applied. Default true. */
  effects?: boolean;
}

/** `panels.opacity` below this is not drawn: the file's own bound (docs/themes.md) is 0.5 to 1. */
export const PANEL_OPACITY_RANGE = [0.5, 1] as const;
/** `background.blur_px`: 0 to 24, the file's own bound. */
export const PANEL_BLUR_RANGE = [0, 24] as const;

/** The stack the desk has when a theme says nothing, for words and for figures (tailwind.config.js has the same; tests/v123-theme-apply.test.mjs keeps them equal). */
export const DEFAULT_SANS = [
  "Inter",
  '"Segoe UI"',
  "system-ui",
  "-apple-system",
  "sans-serif",
] as const;

const GENERIC = new Set(["monospace", "sans-serif", "system-ui"]);
/** A font name: letters of any script, digits, spaces and hyphens, starting with a letter or a digit, at most 40 characters. Nothing else is ever written into a font stack. */
const FONT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} -]{0,39}$/u;
const WEIGHTS = [300, 400, 500, 600, 700, 800];

/** The sizes the desk's text is made for: a role's size is a share of its nominal one, kept between these (a 20 px size would break every row). */
const NOMINAL_PX = { numbers: 13, labels: 12 } as const;
const SCALE_RANGE = [0.8, 1.25] as const;
const HEADING_PX = [9, 18] as const;
/** The gap between panels the layout can carry (the divider lives in it). */
const GAP_PX = [2, 16] as const;
const DEFAULT_GAP_PX = 6;

const ROLES = ["numbers", "labels", "headings"] as const;

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const clamp = (value: number, [lo, hi]: readonly [number, number]) =>
  Math.min(hi, Math.max(lo, value));
/** A number as the text of a CSS value: at most 3 decimals, never an exponent. */
const px = (value: number) => `${Math.round(value * 1000) / 1000}px`;
const plain = (value: number) => String(Math.round(value * 1000) / 1000);

/** The CSS value of a font stack: the person's names quoted, then the desk's own stack so a font that is not installed falls back to it. Null when no name survives. */
export function familyValue(
  names: unknown,
  fallback: readonly string[],
): string | null {
  if (!Array.isArray(names)) return null;
  const mine: string[] = [];
  for (const name of names) {
    if (typeof name !== "string") continue;
    if (GENERIC.has(name)) mine.push(name);
    else if (FONT_NAME.test(name)) mine.push(`"${name}"`);
  }
  if (mine.length === 0) return null;
  return [...mine, ...fallback.filter((entry) => !mine.includes(entry))].join(
    ", ",
  );
}

const hexOk = (text: unknown): text is string =>
  typeof text === "string" &&
  /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(text);

/** The channels of a colour for a variable ("16, 185, 129"), from `#rrggbb(aa)`; null when it is not one. */
function channelsOf(text: unknown): string | null {
  if (!hexOk(text)) return null;
  let h = text.slice(1);
  if (h.length <= 4) h = [...h].map((c) => c + c).join("");
  return toChannels([
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ]);
}

/**
 * What the theme says, as variables, attributes and notes. `file` is whatever arrived on the wire (it is not trusted to be a ThemeFile);
 * `rev` is the core's revision, the key of the background picture's URL.
 */
/** The pairs a built-in palette makes alike on purpose, when this file is that palette (its name, and its colours for those tokens). */
function alikeOf(file: Record<string, unknown>, look: Look): readonly string[] {
  const palette = PALETTES.find((p) => p.alike && p.name === file.name);
  if (!palette?.alike) return [];
  const own = coloursOf(palette.theme).colours;
  const kept = palette.alike.filter((pair) =>
    pair
      .split("~")
      .every(
        (token) =>
          String(look[token as keyof Look]) ===
          String(own[token as keyof Look]),
      ),
  );
  // the guard names buy (the BUY button), which follows bid
  return [...kept, ...kept.map((pair) => pair.replace("bid", "buy"))];
}

export function planTheme(
  file: unknown,
  rev: number,
  options: PlanOptions = {},
): ThemePlan {
  const plan: ThemePlan = {
    vars: {},
    attrs: {},
    notes: [],
    gap: DEFAULT_GAP_PX,
    effects: null,
  };
  if (!isObject(file)) return plan;
  const note = (key: string, text: string) =>
    plan.notes.push({ level: "warning", key, text });

  // ---- colours: a token is three channels; a key that names none is left out and said
  const named = coloursOf({
    colors: isObject(file.colors)
      ? (file.colors as Record<string, string>)
      : undefined,
    chart: isObject(file.chart)
      ? (file.chart as Record<string, string>)
      : undefined,
  });
  for (const [token, rgb] of Object.entries(named.colours))
    plan.vars[`--k-${token}`] = toChannels(rgb!);
  // a file that draws the page or its lines and does not name the frame of a panel (it was written before there was one): made from its own colours
  if (
    !named.colours.frame &&
    (named.colours.canvas || named.colours["line-strong"])
  ) {
    const frames = framesOf(named.colours);
    plan.vars["--k-frame"] = toChannels(frames.frame);
    if (!named.colours["frame-focus"])
      plan.vars["--k-frame-focus"] = toChannels(frames.focus);
  }
  // the same for the surface of a button
  if (!named.colours.ctl && (named.colours["ink-750"] || named.colours["ink-700"]))
    plan.vars["--k-ctl"] = toChannels(ctlOf(named.colours));
  // and for the bar of the desk
  if (!named.colours.bar && (named.colours.panel || named.colours.elevated))
    plan.vars["--k-bar"] = toChannels(barOf(named.colours));
  // a light page (KERF Light, or a file of one's own): the browser's own parts (scroll bars, the date field, a select's list) follow it
  if (named.colours.canvas && luminance(named.colours.canvas) > 0.4)
    plan.attrs["data-scheme"] = "light";
  const unknown = named.unknown;
  for (const key of unknown.slice(0, 6))
    note(
      key,
      `${key}: this desk has no colour of that name, or the value is not a colour. It is left out.`,
    );
  if (unknown.length > 6)
    note(
      "",
      `${unknown.length - 6} more colours are left out for the same reason.`,
    );
  // the DOM ladder's bars, traded volume and depth: the file has no number for their strength, it follows from the colours; the default look (and any theme that
  // carries the released strengths, 0.45 and 0.25) sets nothing
  const volumeStrength = volumeBarAlpha(named.colours);
  if (volumeStrength < VOLUME_BAR_ALPHA)
    plan.vars["--k-vol-bar"] = plain(volumeStrength);
  const depthStrength = depthBarAlpha(named.colours);
  if (depthStrength < DEPTH_BAR_ALPHA)
    plan.vars["--k-depth-bar"] = plain(depthStrength);
  for (const token of named.translucent.slice(0, 4))
    note(
      `colors.${token}`,
      `${token} has transparency: the desk uses the colour only. Panel transparency is [panels] opacity.`,
    );

  // ---- fonts: a family (quoted by the page), a weight, a size
  const fonts = isObject(file.fonts) ? file.fonts : {};
  for (const role of ROLES) {
    const font = fonts[role];
    if (!isObject(font)) continue;
    const family = familyValue(font.family, DEFAULT_SANS);
    if (family) {
      plan.vars[`--k-font-${role}`] = family;
      plan.attrs[`data-f-${role}`] = "1";
    } else if (font.family !== undefined)
      note(
        `fonts.${role}.family`,
        `fonts.${role}.family: no font name in it is usable (letters, digits, spaces and hyphens only). The desk's own font stays.`,
      );
    if (isNumber(font.weight) && WEIGHTS.includes(font.weight)) {
      plan.vars[`--k-weight-${role}`] = String(font.weight);
      plan.attrs[`data-w-${role}`] = "1";
    }
    if (isNumber(font.size_px) && font.size_px >= 9 && font.size_px <= 20) {
      if (role === "headings") {
        const size = clamp(font.size_px, HEADING_PX);
        plan.vars["--k-size-headings"] = px(size);
        plan.attrs["data-s-headings"] = "1";
        if (size !== font.size_px)
          note(
            "fonts.headings.size_px",
            `fonts.headings.size_px ${font.size_px}: shown as ${size} (headings stay between ${HEADING_PX[0]} and ${HEADING_PX[1]} px).`,
          );
      } else {
        const wanted = font.size_px / NOMINAL_PX[role];
        const scale = clamp(wanted, SCALE_RANGE);
        plan.vars[`--k-fs-${role}`] = plain(scale);
        if (scale !== wanted)
          note(
            `fonts.${role}.size_px`,
            `fonts.${role}.size_px ${font.size_px}: shown as ${Math.round(scale * NOMINAL_PX[role] * 10) / 10} (text stays between 80% and 125% of its size, or rows would break).`,
          );
      }
    }
  }

  // ---- shape
  const shape = isObject(file.shape) ? file.shape : {};
  if (
    isNumber(shape.radius_card_px) &&
    shape.radius_card_px >= 0 &&
    shape.radius_card_px <= 16
  )
    plan.vars["--k-radius-card"] = px(shape.radius_card_px);
  if (
    isNumber(shape.radius_control_px) &&
    shape.radius_control_px >= 0 &&
    shape.radius_control_px <= 16
  )
    plan.vars["--k-radius-ctl"] = px(shape.radius_control_px);
  if (isNumber(shape.gap_px) && shape.gap_px >= 0 && shape.gap_px <= 16) {
    const gap = clamp(shape.gap_px, GAP_PX);
    plan.vars["--k-gap"] = px(gap);
    plan.gap = gap;
    if (gap !== shape.gap_px)
      note(
        "shape.gap_px",
        `shape.gap_px ${shape.gap_px}: shown as ${gap} (the dividers between panels need ${GAP_PX[0]} px).`,
      );
  }

  // ---- borders
  const borders = isObject(file.borders) ? file.borders : {};
  if (
    isNumber(borders.width_px) &&
    borders.width_px >= 0 &&
    borders.width_px <= 3
  ) {
    plan.vars["--k-border-width"] = px(borders.width_px);
    plan.attrs["data-border-width"] = "1";
  }
  const edge = channelsOf(borders.color);
  if (edge) {
    plan.vars["--k-border-color"] = edge;
    plan.attrs["data-border-color"] = "1";
  }
  if (Array.isArray(borders.gradient) && borders.gradient.length === 2) {
    const [from, to] = [
      channelsOf(borders.gradient[0]),
      channelsOf(borders.gradient[1]),
    ];
    if (from && to) {
      plan.vars["--k-border-from"] = from;
      plan.vars["--k-border-to"] = to;
      plan.attrs["data-border-gradient"] = "1";
    }
  }

  // ---- background picture: the name is never read; the picture comes from the fixed route, keyed by the revision
  const background = isObject(file.background) ? file.background : {};
  if (
    typeof background.image === "string" &&
    background.image !== "" &&
    Number.isSafeInteger(rev) &&
    rev >= 0
  ) {
    plan.vars["--k-bg-image"] = `url("/api/theme/background?v=${rev}")`;
    plan.attrs["data-bg"] = "1";
    const dim = isNumber(background.dim) ? clamp(background.dim, [0, 0.95]) : 0;
    plan.vars["--k-bg-dim"] = plain(dim);
  }
  // ---- the panels' look: a translucent panel shows the picture behind it, and may blur it. Both are off unless the file sets them, and neither
  // is drawn where it could not be seen (an opaque panel, no picture) or could not be drawn (a gradient border is an opaque layer of the panel)
  const panels = isObject(file.panels) ? file.panels : {};
  const wantsOpacity = isNumber(panels.opacity) && panels.opacity < 1;
  const wantsBlur = isNumber(background.blur_px) && background.blur_px > 0;
  if (options.effects !== false && (wantsOpacity || wantsBlur)) {
    const hasPicture = plan.attrs["data-bg"] === "1";
    const gradient = plan.attrs["data-border-gradient"] === "1";
    let opacity = 1;
    let blur = 0;
    if (wantsOpacity) {
      if (gradient)
        note(
          "panels.opacity",
          "panels.opacity is not applied together with borders.gradient: a gradient border needs an opaque panel behind it. Remove one of the two.",
        );
      else {
        opacity = clamp(panels.opacity as number, PANEL_OPACITY_RANGE);
        if (opacity !== panels.opacity)
          note(
            "panels.opacity",
            `panels.opacity ${panels.opacity}: shown as ${opacity} (panels stay between ${PANEL_OPACITY_RANGE[0]} and ${PANEL_OPACITY_RANGE[1]}).`,
          );
      }
    }
    if (wantsBlur) {
      if (opacity >= 1)
        note(
          "background.blur_px",
          "background.blur_px blurs what shows through the panels, so it does nothing while the panels are opaque: set panels.opacity below 1 (and no gradient border).",
        );
      else if (!hasPicture)
        note(
          "background.blur_px",
          "background.blur_px blurs the picture behind the panels, and this theme has no background.image: nothing is blurred.",
        );
      else blur = clamp(background.blur_px as number, PANEL_BLUR_RANGE);
    }
    if (opacity < 1) {
      plan.vars["--k-panel-opacity"] = plain(opacity);
      plan.attrs["data-panel-opacity"] = "1";
      if (blur > 0) {
        plan.vars["--k-panel-blur"] = px(blur);
        plan.attrs["data-panel-blur"] = "1";
      }
      plan.effects = { opacity, blur };
    }
  }

  // ---- effects
  const effects = isObject(file.effects) ? file.effects : {};
  if (effects.animations === false) plan.attrs["data-motion"] = "off";
  if (effects.price_flash === false) plan.attrs["data-flash"] = "off";

  // ---- the guard: the theme is applied whatever it says, and said when it would be hard to read
  const look: Look = named.colours;
  // a starter palette that makes two meanings one colour on purpose (KERF Night: its primary is its buy colour) is not warned about for it,
  // as long as the file still has the palette's colours for them
  const found = auditLook(look, "guard", alikeOf(file, look));
  // one line per colour: its worst surface, and the others it is also short on
  const byInk = new Map<string, typeof found>();
  for (const finding of found)
    if (!isKillFinding(finding))
      byInk.set(finding.fg, [...(byInk.get(finding.fg) ?? []), finding]);
  for (const [ink, list] of byInk) {
    const worst = list.reduce((a, b) => (b.ratio < a.ratio ? b : a));
    const others = list.filter((f) => f !== worst).map((f) => f.bg);
    note(
      ink,
      `${worst.text}${others.length ? `; also on ${others.join(", ")}` : ""}.`,
    );
  }
  // FLATTEN ALL's red is the red of every red button (SELL too): when its ink does not read on it, the desk's own red goes back on all of them
  const red = found.filter((f) => f.group === "sell");
  if (red.length > 0) {
    for (const token of [
      "sell",
      "sell-hover",
      "sell-press",
      "sell-ink",
    ] as const)
      plan.vars[`--k-${token}`] = DEFAULTS[token];
    note(
      "sell",
      `FLATTEN ALL and the other red buttons keep the desk's own red: ${red[0].text}.`,
    );
  }
  // CANCEL ALL's graphite is the active segment's, which a theme is free to change everywhere else: those two buttons alone keep the desk's own
  const cancel = found.filter((f) => f.group === "kill");
  if (cancel.length > 0) {
    plan.attrs["data-kill-safe"] = "1";
    note("kill", `CANCEL ALL keeps the desk's own colours, and FLATTEN ALL is solid: ${cancel[0].text}.`);
  }
  return plan;
}

// ---- applying a plan to the page ----

let appliedVars = new Set<string>();
let appliedAttrs = new Set<string>();

/** The two calls of an element that a plan uses (a page's <html>, or a stand-in in a test). */
export interface ThemeRoot {
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): unknown;
  };
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/** Sets the plan on <html> and takes back what the previous plan set and this one does not. */
export function applyPlan(
  plan: ThemePlan,
  root: ThemeRoot | null = typeof document === "undefined"
    ? null
    : document.documentElement,
): void {
  if (root) {
    for (const name of appliedVars)
      if (!(name in plan.vars)) root.style.removeProperty(name);
    for (const name of appliedAttrs)
      if (!(name in plan.attrs)) root.removeAttribute(name);
    for (const [name, value] of Object.entries(plan.vars))
      root.style.setProperty(name, value);
    for (const [name, value] of Object.entries(plan.attrs))
      root.setAttribute(name, value);
  }
  appliedVars = new Set(Object.keys(plan.vars));
  appliedAttrs = new Set(Object.keys(plan.attrs));
  // the layout arithmetic of the workspace reads the gap; what draws with a colour reads it again
  setGap(plan.gap);
  theme.changed();
}

/** Forgets what was applied (a test that swaps the document). */
export function forgetApplied(): void {
  appliedVars = new Set();
  appliedAttrs = new Set();
}

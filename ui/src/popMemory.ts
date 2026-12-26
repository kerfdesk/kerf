// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the desk remembers about the windows of its panels (v1.3.1): where each one stood and how large it was, and which panels were in
// windows when the desk was last seen, so that a start of the desk opens them where they were. Kept in this browser, as the layouts'
// own choices are. In the desk's own window (kerf.exe) the place of a window is the shell's to keep (crates/kerf/src/shell.rs,
// window-places.json: the system gives a page no say over another monitor there); the page keeps the list of what was open in both.
// No DOM and no React in here, so it is tested on its own (tests/pop-memory.test.mjs). Erasable TypeScript only.

import type { PopRequest } from "./popout.ts";

/** Where a window stood, CSS pixels of the screen it was on: its outer corner and its outer size. */
export interface PopPlace {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A panel that was in a window: the panel, what its window showed, the window's name and the panel's name for the words on screen. */
export interface PopRemembered {
  id: string;
  name: string;
  title: string;
  request: PopRequest;
}

/** The screen a window may be put on, as the browser describes the one the desk is on. */
export interface ScreenRoom {
  left: number;
  top: number;
  width: number;
  height: number;
  /** there is a second monitor: a place outside this screen may be on it */
  extended: boolean;
}

export const PLACES_KEY = "kerf.windows.places";
export const OPEN_KEY = "kerf.windows.open";
/** "Open my windows at start", a choice of the Panels menu. */
export const OPEN_AT_START_KEY = "kerf.windows.atStart";

/** No more places than this are kept: a desk has a dozen kinds of window and a few markets of each. */
export const MAX_PLACES = 120;
const MIN_W = 200;
const MIN_H = 150;
const MAX_SIDE = 16_384;
/** How much of a window's title bar has to be on the screen for its place to be used: wide enough to take it by. */
const GRAB_W = 120;
const GRAB_H = 32;

const whole = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function sanePlace(value: unknown): PopPlace | null {
  if (typeof value !== "object" || value === null) return null;
  const { x, y, w, h } = value as Record<string, unknown>;
  if (!whole(x) || !whole(y) || !whole(w) || !whole(h)) return null;
  if (w < MIN_W || h < MIN_H || w > MAX_SIDE || h > MAX_SIDE || Math.abs(x) > 1e6 || Math.abs(y) > 1e6) return null;
  return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

/** The places kept under `raw` (what the browser stored); a damaged store is an empty memory. */
export function readPlaces(raw: string | null | undefined): Record<string, PopPlace> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const out: Record<string, PopPlace> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const place = sanePlace(value);
    if (place && name.length > 0 && name.length <= 120) out[name] = place;
  }
  return out;
}

/**
 * A window of every market of a panel shares one more place, under the name without the market (`kerf-pop-dom` for `kerf-pop-dom-BTC`):
 * a book opened on another market tomorrow stands where the book stood today.
 */
export function generalName(name: string, request: PopRequest): string {
  return request.coin && name.endsWith(`-${request.coin}`) ? name.slice(0, -request.coin.length - 1) : name;
}

/** The places with the place of `name` set (and the general place of its panel); the oldest give way past MAX_PLACES. */
export function withPlace(places: Record<string, PopPlace>, name: string, general: string, place: PopPlace): Record<string, PopPlace> {
  const sane = sanePlace(place);
  if (!sane) return places;
  const next: Record<string, PopPlace> = { ...places };
  // written last: the order of the keys is the order of use
  delete next[name];
  delete next[general];
  next[general] = sane;
  next[name] = sane;
  const names = Object.keys(next);
  for (const old of names.slice(0, Math.max(0, names.length - MAX_PLACES))) delete next[old];
  return next;
}

/** The place a window of this name opens at: its own, else the one of its panel on any market; none when it never stood anywhere. */
export function placeOf(places: Record<string, PopPlace>, name: string, general: string): PopPlace | null {
  return places[name] ?? places[general] ?? null;
}

/**
 * The place as it can be used on this screen. On one monitor a corner that is off the screen (the second monitor is unplugged, the window
 * was dragged past the edge) is not used: the window keeps its size, cut to the screen, and the browser puts it on the main screen. With a
 * second monitor the corner is left to the browser, which knows where that monitor is and puts a window it cannot place on the first one.
 */
export function usablePlace(place: PopPlace, room: ScreenRoom | null): { w: number; h: number; x?: number; y?: number } {
  if (!room || room.width <= 0 || room.height <= 0) return { w: place.w, h: place.h, x: place.x, y: place.y };
  if (room.extended) return { w: place.w, h: place.h, x: place.x, y: place.y };
  const w = Math.min(place.w, room.width);
  const h = Math.min(place.h, room.height);
  const inside = place.x >= room.left && place.y >= room.top && place.x + GRAB_W <= room.left + room.width && place.y + GRAB_H <= room.top + room.height;
  return inside ? { w, h, x: place.x, y: place.y } : { w, h };
}

/**
 * The features `window.open` is given: the size the panel asks for, or the size and the corner the window had. `taken` are the corners of
 * the windows that are open now: a window that would open exactly over another one stands a step down and to the right of it.
 */
export function featuresAt(base: string, place: PopPlace | null, room: ScreenRoom | null, taken: readonly { x: number; y: number }[] = []): string {
  if (!place) return base;
  const at = usablePlace(place, room);
  const parts = base
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^(width|height|left|top)=/.test(part));
  // the features are the size of the page; the place kept is the size of the window with its frame: the frame's part is taken off by the one who measured it
  parts.push(`width=${at.w}`, `height=${at.h}`);
  if (at.x !== undefined && at.y !== undefined) {
    let { x, y } = at;
    for (let step = 0; step < 8 && taken.some((other) => Math.abs(other.x - x) < 8 && Math.abs(other.y - y) < 8); step += 1) {
      x += 32;
      y += 32;
    }
    parts.push(`left=${x}`, `top=${y}`);
  }
  return parts.join(",");
}

// which panels were in windows

function saneRequest(value: unknown): PopRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const { panel, coin, interval, kind } = value as Record<string, unknown>;
  if (typeof panel !== "string" || panel.length === 0 || panel.length > 24) return null;
  const request: Record<string, string> = { panel };
  if (typeof coin === "string" && coin.length > 0 && coin.length <= 40) request.coin = coin;
  if (typeof interval === "string" && interval.length > 0 && interval.length <= 8) request.interval = interval;
  if (typeof kind === "string" && kind.length > 0 && kind.length <= 24) request.kind = kind;
  return request as unknown as PopRequest;
}

/** The panels that were in windows, as stored; anything that does not read as one is left out. */
export function readOpen(raw: string | null | undefined): PopRemembered[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: PopRemembered[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.slice(0, 32)) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, name, title, request } = entry as Record<string, unknown>;
    const asked = saneRequest(request);
    if (typeof id !== "string" || id.length === 0 || id.length > 64 || seen.has(id)) continue;
    if (typeof name !== "string" || name.length === 0 || name.length > 120 || !asked) continue;
    seen.add(id);
    out.push({ id, name, title: typeof title === "string" && title.length > 0 ? title.slice(0, 60) : id, request: asked });
  }
  return out;
}

/**
 * What a start of the desk does with the panels that were in windows:
 * * `adopt`: their windows are still there (the desk's page was reloaded, the windows were not): the panels are in them again;
 * * `open`: the desk opens their windows itself (its own window can; it is asked to by "Open my windows at start");
 * * `offer`: a browser opens no window without a press: "3 windows were open · Open";
 * * the rest is forgotten (the choice is off, the panel is no more on the desk).
 */
export interface StartPlan {
  adopt: PopRemembered[];
  open: PopRemembered[];
  offer: PopRemembered[];
}

export function startPlan(input: { remembered: readonly PopRemembered[]; onDesk: readonly string[]; alive: readonly string[]; native: boolean; atStart: boolean; sandbox: boolean }): StartPlan {
  const plan: StartPlan = { adopt: [], open: [], offer: [] };
  if (input.sandbox) return plan;
  for (const entry of input.remembered) {
    if (!input.onDesk.includes(entry.id)) continue;
    if (input.alive.includes(entry.name)) plan.adopt.push(entry);
    else if (!input.atStart) continue;
    else if (input.native) plan.open.push(entry);
    else plan.offer.push(entry);
  }
  return plan;
}

/** "3 windows were open" */
export function offerWords(count: number): string {
  return count === 1 ? "1 window was open" : `${count} windows were open`;
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Alerts set from a drawing: what each kind of drawing asks the desk for (a line's price, a trend
// line's two points, a channel's two edges, a box's zone, the levels of a Fibonacci), the link a
// drawing keeps to the alerts it made, and what its bell says (waiting, fired). The desk's own
// refusals ("would fire at once") are shown as they come. No DOM and no React in here, so it is tested
// on its own (tests/drawing-alerts.test.mjs).

import { channelOf, fibExtLevels, fibLevels, ratioText, segPositive, type Seg } from "./drawingGeometry.ts";
import type { AlertLink, Drawing, DrawingKind } from "./drawings.ts";
import type { AlertLine, PriceAlert } from "./types";

/** One alert a drawing asks the desk for: what it stands for and the body of `POST /api/alerts`. */
export interface AlertAsk {
  what: string;
  body: Record<string, unknown>;
}

/** What the user chose before alerts are set: the levels of a Fibonacci, enter or exit for a box. */
export interface AlertChoice {
  ratios?: readonly number[];
  on?: "enter" | "exit";
}

/** The kinds of drawing an alert can be set on. */
export function canAlert(kind: DrawingKind): boolean {
  return kind === "hline" || kind === "trend" || kind === "channel" || kind === "rect" || kind === "fib" || kind === "fibext";
}

/** What a menu offers on a drawing, and in what words. */
export type AlertOffer = { action: "cross" | "enter" | "exit" | "levels"; label: string; detail: string };

export function alertOffers(kind: DrawingKind, extend: Drawing["extend"]): AlertOffer[] {
  const reach = extend === "both" ? "both ways" : extend === "right" ? "on to the right" : "between its two ends only";
  switch (kind) {
    case "hline":
      return [{ action: "cross", label: "Alert when crossed…", detail: "a price alert at the line's price" }];
    case "trend":
      return [{ action: "cross", label: "Alert when crossed…", detail: `an alert on the sloped line, ${reach}: its level moves with time` }];
    case "channel":
      return [{ action: "cross", label: "Alert when crossed…", detail: `two alerts, one on each edge of the channel, ${reach}` }];
    case "rect":
      return [
        { action: "enter", label: "Alert on enter…", detail: "raises an alert when the price comes inside the box" },
        { action: "exit", label: "Alert on exit…", detail: "raises an alert when the price leaves the box" },
      ];
    case "fib":
    case "fibext":
      return [{ action: "levels", label: "Alert at levels…", detail: "price alerts on the levels you choose" }];
    default:
      return [];
  }
}

const note = (text: string) => text.slice(0, 120);

function lineBody(coin: string, seg: Seg, extend: Drawing["extend"], text: string): Record<string, unknown> {
  const line: AlertLine = { t1: Math.round(seg.t1), p1: seg.p1, t2: Math.round(seg.t2), p2: seg.p2, extend: extend ?? "none" };
  return { coin, line, note: note(text) };
}

/**
 * The alerts a drawing asks for, or why it asks for none. A level is a price alert (the desk picks
 * its direction: up when the level is above the price now), a trend line and each edge of a channel
 * a line alert that follows the line, a box a zone alert.
 */
export function alertAsks(drawing: Drawing, coin: string, choice: AlertChoice = {}): AlertAsk[] | string {
  if (!coin) return "no market";
  switch (drawing.kind) {
    case "hline":
      return [{ what: "level", body: { coin, px: drawing.a.px, note: note("chart line") } }];
    case "trend": {
      if (!drawing.b) return "this line has no second point";
      if (drawing.a.t === drawing.b.t) return "a line needs two points at different times";
      const seg: Seg = { t1: drawing.a.t, p1: drawing.a.px, t2: drawing.b.t, p2: drawing.b.px };
      return [{ what: "line", body: lineBody(coin, seg, drawing.extend, "trend line") }];
    }
    case "channel": {
      if (!drawing.b || !drawing.c) return "this channel has no third point";
      const channel = channelOf(drawing.a, drawing.b, drawing.c);
      if (!channel) return "a channel needs two points at different times";
      if (!segPositive(channel.lower) || !segPositive(channel.upper)) return "an edge of this channel goes below zero";
      return [
        { what: "upper", body: lineBody(coin, channel.upper, drawing.extend, "channel upper edge") },
        { what: "lower", body: lineBody(coin, channel.lower, drawing.extend, "channel lower edge") },
      ];
    }
    case "rect": {
      if (!drawing.b) return "this box has no second corner";
      const on = choice.on ?? "enter";
      const lo = Math.min(drawing.a.px, drawing.b.px);
      const hi = Math.max(drawing.a.px, drawing.b.px);
      return [{ what: `zone ${on}`, body: { coin, zone: { lo, hi, on }, note: note(`box ${on}`) } }];
    }
    case "fib":
    case "fibext": {
      const levels = drawing.kind === "fib" ? (drawing.b ? fibLevels(drawing.a, drawing.b, drawing.extra === true) : []) : drawing.b && drawing.c ? fibExtLevels(drawing.a, drawing.b, drawing.c) : [];
      const wanted = choice.ratios ?? [];
      const chosen = levels.filter((line) => wanted.some((ratio) => Math.abs(ratio - line.ratio) < 1e-9));
      if (chosen.length === 0) return "choose at least one level";
      const name = drawing.kind === "fib" ? "fib" : "fib ext";
      return chosen.map((line) => ({ what: `${name} ${ratioText(line.ratio)}`, body: { coin, px: line.px, note: note(`${name} ${ratioText(line.ratio)}`) } }));
    }
    default:
      return "an alert cannot be set on this drawing";
  }
}

/** The ratios a Fibonacci dialog starts with ticked. */
export const FIB_ALERT_DEFAULT: readonly number[] = [0.5, 0.618];

// ---- the bell ----

export type BellState = "none" | "waiting" | "fired";

/** The links of a drawing whose alert is still on the desk (one removed elsewhere is no longer the drawing's). */
export function liveLinks(drawing: Pick<Drawing, "alerts">, alerts: readonly PriceAlert[] | undefined): { link: AlertLink; alert: PriceAlert }[] {
  const out: { link: AlertLink; alert: PriceAlert }[] = [];
  for (const link of drawing.alerts ?? []) {
    const alert = (alerts ?? []).find((candidate) => candidate.id === link.id);
    if (alert) out.push({ link, alert });
  }
  return out;
}

/** A bell while an alert of the drawing waits, a filled one once they have all fired, none without alerts. */
export function bellState(drawing: Pick<Drawing, "alerts">, alerts: readonly PriceAlert[] | undefined): BellState {
  const live = liveLinks(drawing, alerts);
  if (live.length === 0) return "none";
  return live.some(({ alert }) => alert.fired_ms == null) ? "waiting" : "fired";
}

/** The bells of every drawing that has one, by drawing id. */
export function bellsOf(drawings: readonly Drawing[], alerts: readonly PriceAlert[] | undefined): Record<string, BellState> {
  const out: Record<string, BellState> = {};
  for (const drawing of drawings) {
    const state = bellState(drawing, alerts);
    if (state !== "none") out[drawing.id] = state;
  }
  return out;
}

/** The drawing with the alerts just set added to its links. */
export function withLinks(drawing: Drawing, made: readonly AlertLink[]): Drawing {
  const kept = (drawing.alerts ?? []).filter((link) => !made.some((m) => m.id === link.id));
  return { ...drawing, alerts: [...kept, ...made] };
}

/** The ids of the alerts still waiting or fired on the desk that the drawing set. */
export function alertIdsOf(drawing: Pick<Drawing, "alerts">, alerts: readonly PriceAlert[] | undefined): number[] {
  return liveLinks(drawing, alerts).map(({ alert }) => alert.id);
}

/** What the dialog of a drawing about to go says of the alerts it made. */
export function removalNote(count: number): string {
  return count === 1 ? "This drawing has an alert on the desk." : `This drawing has ${count} alerts on the desk.`;
}

// ---- the alerts list ----

/** The level an alert holds the price against at `now`: a line's at that time, a zone's low edge, else its price. Null for a line that does not reach `now`. */
export function alertLevelNow(alert: Pick<PriceAlert, "px" | "line" | "zone">, now: number): number | null {
  const line = alert.line;
  if (!line) return alert.px;
  const reaches = line.extend === "both" || (line.extend === "right" ? now >= line.t1 : now >= line.t1 && now <= line.t2);
  if (!reaches || line.t2 === line.t1) return null;
  const level = line.p1 + ((line.p2 - line.p1) * (now - line.t1)) / (line.t2 - line.t1);
  return level > 0 && Number.isFinite(level) ? level : null;
}

/** What the list says of an alert's kind: "level", "line", "enter zone". */
export function alertKindText(alert: Pick<PriceAlert, "line" | "zone">): string {
  if (alert.zone) return `${alert.zone.on} zone`;
  if (alert.line) return "line";
  return "level";
}

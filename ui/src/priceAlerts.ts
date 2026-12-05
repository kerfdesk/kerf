// The price alerts list and its form: ordering, distance to the level, what the form may send. No
// DOM and no React in here, so it is tested on its own (tests/price-alerts.test.mjs).

// with its extension, so node --test loads this module as it is
import type { AlertWay, PriceAlert } from "./types";

export type WayChoice = "auto" | AlertWay;

export interface AlertForm {
  coin: string;
  px: string;
  way: WayChoice;
  note: string;
}

/** The core keeps this many characters of a note. */
export const MAX_NOTE = 120;

/** What `POST /api/alerts` takes: the direction and the note are left out when they are not set. */
export interface AlertBody {
  coin: string;
  px: number;
  way?: AlertWay;
  note?: string;
}

/**
 * The market a typed text names: its coin, or its name as the desk shows it (HYPE/USDC for the
 * spot coin @107), in any case. `null` when none matches.
 */
export function resolveMarket(text: string, markets: { coin: string; name?: string }[]): string | null {
  const wanted = text.trim().toLowerCase();
  if (!wanted) return null;
  const byCoin = markets.find((market) => market.coin.toLowerCase() === wanted);
  if (byCoin) return byCoin.coin;
  return markets.find((market) => (market.name ?? "").toLowerCase() === wanted)?.coin ?? null;
}

/** Why the form cannot be sent yet, or `null`. */
export function alertProblem(form: AlertForm): string | null {
  if (!form.coin.trim()) return "choose a market";
  const px = Number(form.px);
  if (form.px.trim() === "" || !Number.isFinite(px) || px <= 0) return "enter a price above zero";
  return null;
}

export function alertBody(form: AlertForm): AlertBody {
  const body: AlertBody = { coin: form.coin.trim(), px: Number(form.px) };
  if (form.way !== "auto") body.way = form.way;
  const note = form.note.trim().slice(0, MAX_NOTE);
  if (note) body.note = note;
  return body;
}

/** The alerts as listed: the ones still waiting first (newest on top), then the fired ones (the latest to fire on top). */
export function sortAlerts(alerts: PriceAlert[]): PriceAlert[] {
  const waiting = alerts.filter((alert) => alert.fired_ms == null).sort((a, b) => b.created_ms - a.created_ms || b.id - a.id);
  const fired = alerts.filter((alert) => alert.fired_ms != null).sort((a, b) => (b.fired_ms ?? 0) - (a.fired_ms ?? 0) || b.id - a.id);
  return [...waiting, ...fired];
}

export function wayWords(way: AlertWay): string {
  return way === "up" ? "at or above" : "at or below";
}

export function wayMark(way: AlertWay): string {
  return way === "up" ? "▲" : "▼";
}

/** How far the price has to travel to the level, in % of the price now: positive when the level is above it. */
export function distancePct(alert: Pick<PriceAlert, "px">, price: number | null | undefined): number | null {
  if (price == null || !Number.isFinite(price) || !(price > 0)) return null;
  return ((alert.px - price) / price) * 100;
}

/** A time of the list in the browser's own clock: the time of day, with the date when it is not `now`'s day. */
export function alertTime(ms: number, now: number): string {
  const at = new Date(ms);
  const today = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  const clock = `${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}`;
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  return sameDay ? clock : `${p(at.getMonth() + 1)}-${p(at.getDate())} ${clock}`;
}

export function countWaiting(alerts: PriceAlert[] | undefined): number {
  return (alerts ?? []).filter((alert) => alert.fired_ms == null).length;
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Price alerts on the sandbox's simulated core: a level that raises an alert once the price reaches
// it, with the rules and words of the desk's core (crates/kerf/src/core_alerts.rs). A level is a
// horizontal price, a sloped line between two points of the chart (its level moves with time) or a
// zone between two prices (it fires on entering or on leaving). The price is the one an exchange
// trigger follows: the mark of a perp, the book mid of a spot pair. Each alert fires once and stays
// listed as fired until it is removed. No DOM, erasable TypeScript only.

import type { AlertLine, AlertWay, AlertZone, PriceAlert } from "../types";

/** Alerts kept at once, fired ones included. */
export const MAX_ALERTS = 64;
const NOTE_CHARS = 120;

/** A market as an alert sees it. */
export interface AlertQuote {
  coin: string;
  /** what the desk shows: the pair for a spot market, the coin for a perp */
  name: string;
  /** the mark of a perp, the book mid of a spot pair */
  price: number;
}

/** What the alerts need of the simulated desk. */
export interface AlertsHost {
  now(): number;
  nextId(): number;
  /** refuses an unknown market */
  quote(coin: unknown): AlertQuote;
  refuse(message: string): never;
  alert(level: "info" | "critical", coin: string, message: string): void;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A line's price at `t`, when the line reaches that time (the core's `AlertLine::level`). */
export function lineLevel(line: AlertLine, t: number): number | null {
  const reaches = line.extend === "none" ? t >= line.t1 && t <= line.t2 : line.extend === "right" ? t >= line.t1 : true;
  if (!reaches) return null;
  const level = line.p1 + ((line.p2 - line.p1) * (t - line.t1)) / (line.t2 - line.t1);
  return Number.isFinite(level) && level > 0 ? level : null;
}

/** A level as a person reads it: 6 significant digits (the core's `round_level`). */
export function roundLevel(level: number): number {
  if (!(level > 0) || !Number.isFinite(level)) return level;
  const digits = Math.min(12, Math.max(0, 6 - Math.floor(Math.log10(level)) - 1));
  const scale = 10 ** digits;
  return Math.round(level * scale) / scale;
}

export class SimPriceAlerts {
  private host: AlertsHost;
  private alerts: PriceAlert[] = [];

  constructor(host: AlertsHost) {
    this.host = host;
  }

  /** the line of a request, left to right, or the refusal of the core */
  private lineOf(raw: unknown): AlertLine {
    if (!isObject(raw)) return this.host.refuse("a line is {t1, p1, t2, p2, extend}");
    const [t1, p1, t2, p2] = [raw.t1, raw.p1, raw.t2, raw.p2].map(Number);
    if (![t1, t2].every((t) => Number.isInteger(t) && t >= 0)) return this.host.refuse("a line's times are whole milliseconds");
    if (raw.extend != null && raw.extend !== "none" && raw.extend !== "right" && raw.extend !== "both") return this.host.refuse('extend is "none", "right" or "both"');
    const extend = (raw.extend ?? "right") as AlertLine["extend"];
    if (![p1, p2].every((p) => Number.isFinite(p) && p > 0)) return this.host.refuse("a line needs two prices above zero");
    if (t1 === t2) return this.host.refuse("a line needs two points at different times");
    return t1 < t2 ? { t1, p1, t2, p2, extend } : { t1: t2, p1: p2, t2: t1, p2: p1, extend };
  }

  private zoneOf(raw: unknown): AlertZone {
    if (!isObject(raw)) return this.host.refuse("a zone is {lo, hi, on}");
    const [a, b] = [Number(raw.lo), Number(raw.hi)];
    if (raw.on != null && raw.on !== "enter" && raw.on !== "exit") return this.host.refuse('on is "enter" or "exit"');
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (!(Number.isFinite(lo) && Number.isFinite(hi) && lo > 0 && hi > lo)) return this.host.refuse("a zone needs two different prices above zero");
    return { lo, hi, on: (raw.on ?? "enter") as AlertZone["on"] };
  }

  /** `POST /api/alerts`: a price, a line or a zone */
  add(body: Record<string, unknown>): { id: number; way: AlertWay; level: number } {
    const market = this.host.quote(body.coin);
    if (body.line != null && body.zone != null) this.host.refuse("an alert is a price, a line or a zone, not two of them");
    const now = this.host.now();
    const line = body.line != null ? this.lineOf(body.line) : null;
    const zone = body.zone != null ? this.zoneOf(body.zone) : null;
    if (line && line.extend === "none" && now > line.t2) this.host.refuse("the line ends before now: it could never fire");
    const px = Number(body.px);
    if (!line && !zone && !(Number.isFinite(px) && px > 0)) this.host.refuse("an alert needs a price above zero");
    if (this.alerts.length >= MAX_ALERTS) this.host.refuse(`${MAX_ALERTS} alerts are kept already: remove one first`);
    if (body.way != null && body.way !== "up" && body.way !== "down") this.host.refuse('way is "up" or "down"');
    const level = line ? (lineLevel(line, now) ?? line.p1) : zone ? zone.lo : px;
    if (zone) {
      const inside = market.price >= zone.lo && market.price <= zone.hi;
      if (zone.on === "enter" ? inside : !inside) this.host.refuse(`the price (${market.price}) is already ${zone.on === "enter" ? "inside" : "outside"} ${zone.lo}-${zone.hi}: the alert would fire at once`);
    }
    const way: AlertWay = body.way === "up" || body.way === "down" ? body.way : level >= market.price ? "up" : "down";
    if (!zone) {
      const here = line ? lineLevel(line, now) : px;
      if (here !== null) {
        const already = way === "up" ? market.price >= here : market.price <= here;
        if (already) this.host.refuse(`the price (${market.price}) is already ${way === "up" ? "at or above" : "at or below"} ${line ? roundLevel(here) : here}: the alert would fire at once`);
      }
    }
    const id = this.host.nextId();
    const note = typeof body.note === "string" ? Array.from(body.note).slice(0, NOTE_CHARS).join("") : "";
    this.alerts.push({ id, coin: market.coin, px: level, way, note, created_ms: now, fired_ms: null, fired_px: null, ...(line ? { line } : {}), ...(zone ? { zone } : {}) });
    return { id, way, level };
  }

  /** `POST /api/alerts/remove` */
  remove(body: Record<string, unknown>): { id: number } {
    const id = Number(body.id);
    const at = this.alerts.findIndex((alert) => alert.id === id);
    if (at < 0) this.host.refuse("no such alert");
    this.alerts.splice(at, 1);
    return { id };
  }

  /** A tick of the market: the alerts its price reaches fire. */
  step() {
    const prices = new Map<string, AlertQuote>();
    for (const alert of this.alerts) {
      if (alert.fired_ms !== null) continue;
      let market = prices.get(alert.coin);
      if (!market) {
        market = this.host.quote(alert.coin);
        prices.set(alert.coin, market);
      }
      const now = this.host.now();
      const level = alert.line ? lineLevel(alert.line, now) : alert.px;
      if (alert.zone) {
        const inside = market.price >= alert.zone.lo && market.price <= alert.zone.hi;
        if (alert.zone.on === "enter" ? !inside : inside) continue;
      } else if (level === null || (alert.way === "up" ? market.price < level : market.price > level)) continue;
      alert.fired_ms = now;
      alert.fired_px = market.price;
      const note = alert.note === "" ? "" : ` - ${alert.note}`;
      const what = alert.zone
        ? `${alert.zone.on === "enter" ? "entered" : "left"} the zone ${alert.zone.lo}-${alert.zone.hi}`
        : alert.line
          ? `crossed its line ${alert.way === "up" ? "upward" : "downward"} at ${roundLevel(level ?? alert.px)}`
          : `${alert.way === "up" ? "rose to" : "fell to"} ${alert.px}`;
      this.host.alert("critical", alert.coin, `price alert: ${market.name} ${what} (${market.price})${note}`);
    }
  }

  /** `state.price_alerts`: waiting and fired, in the order they were set */
  list(): PriceAlert[] {
    return this.alerts.map((alert) => ({ ...alert, ...(alert.line ? { line: { ...alert.line } } : {}), ...(alert.zone ? { zone: { ...alert.zone } } : {}) }));
  }
}

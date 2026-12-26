// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// One layout for everything the chart hangs on a price level: the position's ENTRY, its stop and take-profits, the working orders,
// the Live R:R Box's tags and panel, the reference venues' tags (Binance, Coinbase), the last price, alerts and the user's lines.
// Each layer says where its label wants to stand (the row of its price); this puts them all on the pane in one pass, so that no
// two labels touch, the money at risk keeps its place and the rest step aside by the smallest distance, each with a thin leader
// to its true price. The lines themselves are never moved. No DOM and no canvas in here (the width of a text is measured by the
// caller), so it is tested on its own (tests/v120-chart-overlaps.test.mjs).

/** What a label belongs to, most important first. */
export type LabelLayer = "position" | "order" | "box" | "reference" | "last" | "drawing";

/** Which column a label stands in: the plot's left edge, its right edge, or the price axis. */
export type LabelSide = "left" | "right" | "axis";

/**
 * The priority of each layer (a lower number keeps its place): the position's entry and its stop / take-profit (money at risk), the working
 * orders, the Live R:R Box (its panel with EXECUTE, then its tags), the reference tags, the last price, then the user's drawings and alerts.
 */
export const LAYER_PRIORITY: Record<LabelLayer, number> = { position: 1, order: 2, box: 3, reference: 4, last: 5, drawing: 6 };

/** The id of the one tag that stands for several reference quotes. */
export const MERGED_ID = "ref:merged";

/** The height of a one-line tag of the chart, px. */
export const LABEL_H = 14;
/** The least space between two labels, px. */
export const LABEL_GAP = 2;
/** The narrowest room (px) a merged reference tag is written in full names in; narrower, with the venues' initials. */
export const MERGE_FULL_ROOM = 180;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

/** What a reference tag says, kept apart so that a merge can write the venues' prices in one line. */
export interface ReferenceQuote {
  venue: string;
  short: string;
  price: string;
  color: string;
}

/** A label a layer wants on the pane: its box where it would stand if it were alone (x, y: the top left corner) and the row of its price. */
export interface LabelInput extends Rect {
  id: string;
  layer: LabelLayer;
  /** a lower number keeps its place; equal ones go by `rank`, then by `id` (never by price, so two prices that cross do not swap who moves) */
  priority: number;
  rank?: number;
  /** the row (y) of the price this label hangs on */
  anchorY: number;
  side: LabelSide;
  text?: string;
  /** the colour of its border and the colour of its background, as the layer draws it (for the test hook) */
  color?: string;
  fill?: string;
  /** stands where it is whatever is there (the line a hand holds): everything else steps aside */
  pinned?: boolean;
  /** never moved: when its row is taken it is left out without a word (the names of a grid's thin lines) */
  still?: boolean;
  /** never left out: when nothing is free the place that covers the least is taken (a panel with a button) */
  forced?: boolean;
  /** no leader joins the label to its price when it is shifted (a panel has none) */
  noLeader?: boolean;
  /** the columns (left x of the box) the label may stand in, the first being its own: the nearest free row of the column where it moves least (a reference tag may stand at the right of the room) */
  columns?: readonly number[];
  /** other places tried, in order, before the label is shifted along its column (the panel stands beside its box, right, then left) */
  alts?: readonly Point[];
  /** a reference tag, for the merge */
  quote?: ReferenceQuote;
  /** after this label is placed: more room no label may stand in (the way the pointer takes from the entry to EXECUTE), with the ids that may */
  keepOut?: (box: Rect) => { rects: Rect[]; except: readonly string[] };
}

export interface LabelPlaced extends LabelInput {
  /** the row of the true price (the same as `anchorY`) */
  trueY: number;
  /** the label is not where its price is */
  moved: boolean;
  /** the label is the one tag of several reference quotes */
  merged: boolean;
  /** the 1 px line from the label to its price (null: the label still touches its price row) */
  leader: Point[] | null;
}

export interface LayoutOptions {
  /** the area labels stay inside */
  bounds: Rect;
  gap?: number;
  /** places no label may stand on (the tags of other layers); the top priorities ignore them when there is no other room */
  blockers?: readonly Rect[];
  /**
   * places no label may stand on, whatever its priority: page text with a backdrop on the canvas (the chart's readout), under which a label would be drawn
   * pale. A label that must be shown (`forced`: a panel that takes its own care of them) is the one exception.
   */
  reserved?: readonly Rect[];
  /** where the labels that stood off their price were in the last frame (id -> top): they keep their side while that is not much worse */
  previous?: ReadonlyMap<string, number>;
}

export interface LayoutResult {
  placed: LabelPlaced[];
  /** left out for lack of room: what the `+N` chip counts */
  dropped: LabelInput[];
}

const EPS = 1e-6;

export const touches = (a: Rect, b: Rect, gap: number): boolean => a.x < b.x + b.w + gap - EPS && a.x + a.w + gap > b.x + EPS && a.y < b.y + b.h + gap - EPS && a.y + a.h + gap > b.y + EPS;

const clamp = (value: number, lo: number, hi: number): number => (hi < lo ? lo : Math.max(lo, Math.min(hi, value)));

interface Obstacle {
  rect: Rect;
  except?: ReadonlySet<string>;
}

/**
 * The label's leader: from the edge of the label that faces its price to the row of that price, so the eye never takes a shifted label
 * for the level. Null while the label still stands across its own price row.
 */
export function leaderOf(box: Rect, anchorY: number, side: LabelSide): Point[] | null {
  const mid = box.y + box.h / 2;
  if (anchorY > box.y + 1 && anchorY < box.y + box.h - 1) return null;
  if (side === "axis") {
    // the price axis column: a stub at the pane's edge on the price's row, then along the edge of the column to the tag
    const edge = anchorY < box.y ? box.y : box.y + box.h;
    return [
      { x: 0, y: anchorY },
      { x: 4, y: anchorY },
      { x: 4, y: edge },
    ];
  }
  if (side === "right") return [{ x: box.x, y: mid }, { x: box.x - 10, y: anchorY }];
  return [{ x: box.x + box.w, y: mid }, { x: box.x + box.w + 10, y: anchorY }];
}

/**
 * Lays the labels out. In order of priority each takes its own row if it is free; otherwise it goes to the nearest free row above or
 * below (inside `bounds`, 2 px from every other label), and a label that stood off its price in the last frame keeps its side unless the
 * other is better by more than half a label's height. A label with no room is left out (`dropped`), the lowest priorities first.
 */
export function layoutLabels(inputs: readonly LabelInput[], options: LayoutOptions): LayoutResult {
  const gap = options.gap ?? LABEL_GAP;
  const { bounds } = options;
  const blockers: Obstacle[] = (options.blockers ?? []).map((rect) => ({ rect }));
  const reserved: Obstacle[] = (options.reserved ?? []).map((rect) => ({ rect }));
  const order = [...inputs].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || a.priority - b.priority || (a.rank ?? 0) - (b.rank ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const placed: LabelPlaced[] = [];
  const dropped: LabelInput[] = [];
  const boxes: Obstacle[] = [];
  const raised: Obstacle[] = [];

  const clampBox = (item: LabelInput, x: number, y: number): Point => ({ x: clamp(x, bounds.x, bounds.x + bounds.w - item.w), y: clamp(y, bounds.y, bounds.y + bounds.h - item.h) });

  for (const item of order) {
    const home = clampBox(item, item.x, item.y);
    const rect = (x: number, y: number): Rect => ({ x, y, w: item.w, h: item.h });
    const stops = (list: readonly Obstacle[], box: Rect) => list.some((o) => !o.except?.has(item.id) && touches(box, o.rect, gap));
    // hard: the labels placed and what a placed label keeps clear; soft (given up when there is no other room): the other layers' tags
    const hard = (box: Rect) => stops(boxes, box) || stops(raised, box);
    const free = (box: Rect, useBlockers: boolean) => !hard(box) && (item.forced || !stops(reserved, box)) && (!useBlockers || !stops(blockers, box));

    let at: Point | null = null;
    if (item.pinned) at = home;
    else {
      // the position's own labels keep the row of their price whatever stands there (the other layers' tags are the ones to give way); the others try with the
      // blockers first and give them up only when there is no other room (the working orders, a panel)
      for (const useBlockers of item.priority <= LAYER_PRIORITY.position ? [false] : [true, false]) {
        if (useBlockers === false && item.priority > LAYER_PRIORITY.order && !item.forced) break;
        // the places the label itself names, then its own row, then the nearest free row along its column
        for (const alt of item.alts ?? []) {
          const spot = clampBox(item, alt.x, alt.y);
          if (free(rect(spot.x, spot.y), useBlockers)) {
            at = spot;
            break;
          }
        }
        if (at) break;
        if (free(rect(home.x, home.y), useBlockers)) {
          at = home;
          break;
        }
        if (item.still) break;
        // along its column, or (a label that may stand at either edge of the room) the column where it moves the least
        let found: { x: number; top: number; cost: number } | null = null;
        for (const [index, column] of (item.columns && item.columns.length > 0 ? item.columns : [home.x]).entries()) {
          const x = clamp(column, bounds.x, bounds.x + bounds.w - item.w);
          const near = [...boxes, ...raised, ...(item.forced ? [] : reserved), ...(useBlockers ? blockers : [])].filter((o) => !o.except?.has(item.id) && o.rect.x < x + item.w + gap - EPS && o.rect.x + o.rect.w + gap > x + EPS);
          const tops = new Set<number>([bounds.y, bounds.y + bounds.h - item.h]);
          for (const o of near) {
            tops.add(o.rect.y - gap - item.h);
            tops.add(o.rect.y + o.rect.h + gap);
          }
          const cost = (top: number) => Math.abs(top - home.y);
          const candidates = [...tops].map((top) => clamp(top, bounds.y, bounds.y + bounds.h - item.h)).filter((top) => free(rect(x, top), useBlockers));
          if (candidates.length === 0) continue;
          // the nearest; two equally near: the upper
          candidates.sort((a, b) => cost(a) - cost(b) || a - b);
          let best = candidates[0];
          const before = options.previous?.get(item.id);
          if (before !== undefined && free(rect(x, before), useBlockers) && before >= bounds.y - EPS && before <= bounds.y + bounds.h - item.h + EPS && cost(before) <= cost(best) + item.h / 2) best = before;
          // an earlier column wins a tie, and a later one is worth a label's height of moving
          const total = cost(best) + index * item.h;
          if (!found || total < found.cost - EPS) found = { x, top: best, cost: total };
        }
        if (!found) continue;
        at = { x: found.x, y: found.top };
        break;
      }
      if (!at && item.forced) {
        // nothing is free: the place that covers the least of what is already there
        const spots = [...(item.alts ?? []), { x: item.x, y: item.y }].map((p) => clampBox(item, p.x, p.y));
        const covered = (p: Point) => [...boxes, ...raised].reduce((sum, o) => sum + Math.max(0, Math.min(p.x + item.w, o.rect.x + o.rect.w) - Math.max(p.x, o.rect.x)) * Math.max(0, Math.min(p.y + item.h, o.rect.y + o.rect.h) - Math.max(p.y, o.rect.y)), 0);
        at = spots.reduce((best, p) => (covered(p) < covered(best) ? p : best), spots[0]);
      }
    }
    if (!at) {
      dropped.push(item);
      continue;
    }
    const box = rect(at.x, at.y);
    const moved = Math.abs(at.y - item.y) > 0.5 || Math.abs(at.x - item.x) > 0.5;
    placed.push({ ...item, x: at.x, y: at.y, trueY: item.anchorY, moved, merged: item.id === MERGED_ID, leader: moved && !item.noLeader ? leaderOf(box, item.anchorY, item.side) : null });
    boxes.push({ rect: box });
    if (item.keepOut) {
      const keep = item.keepOut(box);
      for (const r of keep.rects) raised.push({ rect: r, except: new Set(keep.except) });
    }
  }
  return { placed, dropped };
}

/** The reference tags of `items` merged into one where three or more labels stack within three label heights (see `mergeReferences`). */
export interface MergeOptions {
  /** the height of a label */
  h: number;
  /** the width of a text, px */
  measure: (text: string) => number;
  /** the room the merged tag has (the pane's width less its left margin): under 180 px the venues are written with their initials */
  room: number;
  /** the last frame merged them: they stay merged until the stack is clearly looser (four label heights) */
  was?: boolean;
}

/** The text a merged tag says. */
export function mergedText(quotes: readonly ReferenceQuote[], full: boolean): string {
  return quotes.map((quote) => `${full ? quote.venue : quote.short} ${quote.price}`).join(" · ");
}

/**
 * When three or more labels would stack within three label heights of each other (the Binance and Coinbase tags and the entry, a few
 * ticks apart), the reference tags among them become ONE compact tag: `Binance 39.512 · Coinbase 39.508`, or with the venues' initials
 * (`BIN 39.512 · CB 39.508`) in a room under 180 px. It stands on the mean row of the prices it names, at the place of the first of them, with the
 * priority of a reference tag. Returns the labels with the merge done, and the quotes in the merged tag (empty when nothing merged).
 */
export function mergeReferences(items: readonly LabelInput[], options: MergeOptions): { items: LabelInput[]; quotes: ReferenceQuote[]; merged: LabelInput | null } {
  const refs = items.filter((item) => item.layer === "reference" && item.quote && item.side !== "axis");
  if (refs.length < 2) return { items: [...items], quotes: [], merged: null };
  const span = (options.was ? 4 : 3) * options.h;
  const overlapsX = (a: Rect, b: Rect) => a.x < b.x + b.w && a.x + a.w > b.x;
  const joined = new Set<string>();
  for (const from of items) {
    if (from.side === "axis") continue;
    // the window of labels that stand over the same stretch of the pane as this one and whose rows are within the span below its own
    const window = items.filter((item) => item.side === from.side && overlapsX(item, from) && item.anchorY >= from.anchorY - EPS && item.anchorY <= from.anchorY + span);
    const inWindow = window.filter((item) => item.layer === "reference" && item.quote);
    if (window.length >= 3 && inWindow.length >= 2) for (const item of inWindow) joined.add(item.id);
  }
  if (joined.size < 2) return { items: [...items], quotes: [], merged: null };
  const members = refs.filter((item) => joined.has(item.id));
  const quotes = members.map((item) => item.quote as ReferenceQuote);
  const full = options.room >= MERGE_FULL_ROOM;
  const text = mergedText(quotes, full);
  const first = members[0];
  const anchorY = members.reduce((sum, item) => sum + item.anchorY, 0) / members.length;
  const w = Math.ceil(options.measure(text)) + 8;
  const top = anchorY - options.h / 2;
  // it stands at the left, or at the right of the room on its own row
  const merged: LabelInput = { id: MERGED_ID, layer: "reference", priority: LAYER_PRIORITY.reference, rank: 0, x: first.x, y: top, w, h: options.h, anchorY, side: first.side, text, columns: [first.x, Math.max(first.x, options.room + 4 - w)] };
  return { items: [...items.filter((item) => !joined.has(item.id)), merged], quotes, merged };
}

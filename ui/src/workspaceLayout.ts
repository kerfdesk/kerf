// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Where the panels of a workspace are on the screen: the tree and the size of the area give a
// rectangle for every stack and for every divider between two children of a split. The panels are
// drawn at these rectangles (one flat list, each placed by `left`, `top`, `width`, `height`), so a
// panel keeps its place in the page when the tree around it changes, and a divider that is dragged
// moves the rectangles of what it touches without rendering anything. Also: which stack and which
// side of it a pointer is over while a panel is dragged, and how far a divider may go. No DOM and no
// React in here, so it is tested on its own (tests/workspace-layout.test.mjs). Erasable TypeScript only.

import type { Dir, Edge, Node, PanelKind, PanelState, StackNode, Zone } from "./workspaceTree.ts";

/** The space between two panels: the canvas shows through, and the divider is in it. */
export const GAP = 6;
let gapNow = GAP;
/** The gap a theme asked for (src/theme/apply.ts): the layout of the next draw uses it. */
/**
 * v1.3: the boxes of the panels of the new desk are 1 px apart, whatever gap the theme asked for. v1.3.1: the air between two panels and each
 * panel's frame are drawn inside its box by src/index.css (`[data-ws-lean]`: 3 px of page, then the frame), so the arithmetic here is the same.
 */
let leanNow = false;
export function setLeanGap(on: boolean): void {
  leanNow = on;
}
const gapOf = (): number => (leanNow ? 1 : gapNow);
export function setGap(px: number): void {
  gapNow = px;
}
/** The smallest a panel is made by dragging a divider. */
export const MIN_PANEL_W = 190;
export const MIN_PANEL_H = 96;
/**
 * The room each kind of panel wants before the screen is shared out by the shares of the tree: its whole
 * frame, header included. A chart keeps a pane a trader can read under its one row of controls, the DOM a
 * ladder of a dozen rows under its header rows, the order entry the width of its ticket and fields to fill in over the
 * summary and the button that stay pinned at the bottom of it. A window too small for a saved
 * layout gives every panel this much first (taking it from the neighbours that have more than they need),
 * and a divider stops here. Where even these do not fit, the panels share the room in proportion to them.
 */
export const PANEL_MIN: Record<PanelKind, { w: number; h: number }> = {
  // 366: the header (28), the one row of controls (30), the chart's own padding and the frame's border (8) and 300 px of candles
  chart: { w: 340, h: 366 },
  footprint: { w: 340, h: 330 },
  derivs: { w: 340, h: 330 },
  dom: { w: 260, h: 420 },
  order: { w: 320, h: 400 },
  positions: { w: 300, h: 150 },
  xray: { w: 240, h: 170 },
  markets: { w: 250, h: 130 },
  pulse: { w: 240, h: 150 },
  rules: { w: 240, h: 150 },
  script: { w: 240, h: 150 },
  radar: { w: 240, h: 150 },
  pairs: { w: 240, h: 150 },
  guard: { w: 240, h: 150 },
  analytics: { w: 240, h: 150 },
};

/**
 * The height the market list wants when it has a column of its own (a panel with no tabs beside it): its header, the search row and
 * three whole rows (and no cut line of a fourth), so the open market is in the list's window without a scroll. A list that is a tab of
 * another panel takes the room of that panel (PANEL_MIN).
 */
export const MARKETS_ALONE_H = 224;

/** The least room of a stack: what the panels in it want (its tabs share one box, so the greatest of them). */
export type MinOf = (stack: StackNode) => { w: number; h: number };

/** The least rooms of the stacks of a workspace, by the kinds of their panels. */
export function panelMins(panels: Readonly<Record<string, { kind: PanelKind } | undefined>>): MinOf {
  return (stack) => {
    let w = MIN_PANEL_W;
    let h = MIN_PANEL_H;
    for (const id of stack.panels) {
      const want = PANEL_MIN[panels[id]?.kind as PanelKind];
      if (!want) continue;
      w = Math.max(w, want.w);
      h = Math.max(h, panels[id]?.kind === "markets" && stack.panels.length === 1 ? Math.max(want.h, MARKETS_ALONE_H) : want.h);
    }
    return { w, h };
  };
}

/**
 * Where a list (the markets) scrolls to so that one of its rows is whole in its window, with the least movement: the position it
 * has when the row is in already. `row` is the row's top and height in the list's content (px from the start of what scrolls).
 */
export function revealScrollTop(view: { height: number; scrollTop: number; scrollHeight: number }, row: { top: number; height: number }): number {
  const room = Math.max(0, view.scrollHeight - view.height);
  let next = view.scrollTop;
  if (row.top < next) next = row.top;
  else if (row.top + row.height > next + view.height) next = row.top + row.height - view.height;
  // a row taller than the window shows its top
  if (row.height > view.height) next = row.top;
  return Math.max(0, Math.min(room, Math.round(next)));
}

/** The share of what a panel wants under which it has nothing sensible to draw, and says so instead. */
export const TOO_SMALL_SHARE = 0.6;

/** Whether a frame of `w` x `h` has the room a panel of `kind` needs to draw at all. */
export function panelFits(kind: PanelKind, w: number, h: number): boolean {
  const want = PANEL_MIN[kind];
  if (!want) return true;
  return w >= Math.max(MIN_PANEL_W, want.w * TOO_SMALL_SHARE) - 1 && h >= Math.max(MIN_PANEL_H, want.h * TOO_SMALL_SHARE) - 1;
}

/** The room a panel added by the Add Panel button must have to be put beside another: less, and it joins a stack as a tab. */
export const ADD_MIN_W = 280;
export const ADD_MIN_H = 170;
/** The height of a panel's header: a drop on it joins the tabs. */
export const HEADER_PX = 28;
/** How near the screen's own edge a drop is on that edge. */
export const SCREEN_EDGE_PX = 14;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One split as it is drawn: the room it has, and where each child starts and ends along its direction. */
export interface SplitGeometry {
  id: string;
  dir: Dir;
  rect: Rect;
  /** the length along the direction that the children share (the rest is gaps) */
  axisTotal: number;
  starts: number[];
  ends: number[];
  /** the shares as drawn: the tree's own, or (`fitted`) what was left of them once every panel had its least room */
  sizes: number[];
  /** the shares of the tree would have left a panel under its least room: they were moved for the screen, the tree keeps its own */
  fitted: boolean;
}

export interface DividerBox {
  splitId: string;
  /** the divider between child `index` and child `index + 1` */
  index: number;
  dir: Dir;
  rect: Rect;
}

export interface Geometry {
  stacks: Record<string, Rect>;
  splits: Record<string, SplitGeometry>;
  dividers: DividerBox[];
}

const round = Math.round;

/**
 * The lengths the children of a split get along it: their shares of `total`, moved so that none is under
 * its least length while the others have more than theirs (the room is taken from those, in proportion to
 * what they have to spare). Where the least lengths do not fit together, the room is shared in proportion
 * to them. `fitted` says whether the shares were moved.
 */
export function fitExtents(sizes: readonly number[], least: readonly number[], total: number): { extents: number[]; fitted: boolean } {
  const plain = sizes.map((size) => size * total);
  if (!(total > 0) || plain.every((extent, i) => extent >= least[i] - 0.5)) return { extents: plain, fitted: false };
  const need = least.reduce((a, b) => a + b, 0);
  if (need >= total) return { extents: least.map((value) => (need > 0 ? (value / need) * total : total / least.length)), fitted: true };
  let short = 0;
  let spare = 0;
  plain.forEach((extent, i) => {
    if (extent < least[i]) short += least[i] - extent;
    else spare += extent - least[i];
  });
  return { extents: plain.map((extent, i) => (extent < least[i] ? least[i] : extent - (short * (extent - least[i])) / spare)), fitted: true };
}

/**
 * The stacks that may fold: a stack of one panel of `kind` standing in a column where no other part holds a panel of kind `keep`.
 * A fold gives the stack's room to the rest of its column. With the order ticket among them the ticket would grow and shrink as a
 * position comes and goes, and its button would move from under the pointer between two clicks: there the strip stays open.
 */
export function foldable(root: Node | null, panels: Record<string, PanelState | undefined>, kind: PanelKind, keep: PanelKind): Set<string> {
  const out = new Set<string>();
  const holds = (node: Node): boolean => (node.type === "stack" ? node.panels.some((id) => panels[id]?.kind === keep) : node.children.some(holds));
  const walk = (node: Node): void => {
    if (node.type === "stack") return;
    if (node.dir === "column") {
      node.children.forEach((child, i) => {
        if (child.type !== "stack" || child.panels.length !== 1 || panels[child.panels[0]]?.kind !== kind) return;
        if (!node.children.some((other, j) => j !== i && holds(other))) out.add(child.id);
      });
    }
    node.children.forEach(walk);
  };
  if (root) walk(root);
  return out;
}

/** A stack that takes a fixed height in a column (the folded strip of the new desk): its pixels, or null. */
export type FixedOf = (stack: StackNode) => number | null;

/**
 * The rectangles of a tree in an area of `width` x `height`; with `mins`, every stack has its least room first (see `fitExtents`).
 * With `fixed`, a stack of a column that it names has exactly that height and the others of the column share the rest in their own
 * proportions; the divider next to it is not there (there is nothing to drag), and the sizes of the tree are not touched.
 */
export function layoutOf(root: Node | null, width: number, height: number, gap = gapOf(), mins?: MinOf, fixed?: FixedOf): Geometry {
  const geometry: Geometry = { stacks: {}, splits: {}, dividers: [] };
  if (!root || !(width > 0) || !(height > 0)) return geometry;
  const place = (node: Node, rect: Rect) => {
    if (node.type === "stack") {
      geometry.stacks[node.id] = rect;
      return;
    }
    const row = node.dir === "row";
    const n = node.children.length;
    const origin = row ? rect.x : rect.y;
    const extent = row ? rect.w : rect.h;
    const total = Math.max(0, extent - (n - 1) * gap);
    const starts: number[] = [];
    const ends: number[] = [];
    const held = !row && fixed ? node.children.map((child) => (child.type === "stack" ? fixed(child) : null)) : null;
    const heldPx = held ? held.reduce<number>((sum, px) => sum + (px ?? 0), 0) : 0;
    const freeShare = held ? node.sizes.reduce((sum, size, i) => sum + (held[i] == null ? size : 0), 0) : 0;
    // a folded child has its pixels, the others the rest (only where something is folded, something is not, and the rest is room at all)
    const folded = held && heldPx > 0 && freeShare > 0 && total - heldPx > 0 ? held : null;
    const fit = folded ? null : mins ? fitExtents(node.sizes, node.children.map((child) => minExtent(child, row ? "x" : "y", gap, mins)), total) : null;
    const shares = folded ? node.sizes.map((size, i) => (folded[i] != null ? (folded[i] as number) / total : (size / freeShare) * ((total - heldPx) / total))) : fit?.fitted && total > 0 ? fit.extents.map((extent) => extent / total) : node.sizes;
    let before = 0;
    node.children.forEach((child, i) => {
      const a = origin + i * gap + total * before;
      before += shares[i];
      const e = origin + i * gap + total * before;
      starts.push(round(a));
      // the last child ends exactly where the room does
      ends.push(i === n - 1 ? round(origin + extent) : round(e));
      const childRect: Rect = row ? { x: starts[i], y: rect.y, w: ends[i] - starts[i], h: rect.h } : { x: rect.x, y: starts[i], w: rect.w, h: ends[i] - starts[i] };
      place(child, childRect);
    });
    geometry.splits[node.id] = { id: node.id, dir: node.dir, rect, axisTotal: total, starts, ends, sizes: [...shares], fitted: Boolean(fit?.fitted) };
    for (let i = 0; i < n - 1; i += 1) {
      if (folded && (folded[i] != null || folded[i + 1] != null)) continue;
      const from = ends[i];
      const length = starts[i + 1] - ends[i];
      geometry.dividers.push({ splitId: node.id, index: i, dir: node.dir, rect: row ? { x: from, y: rect.y, w: length, h: rect.h } : { x: rect.x, y: from, w: rect.w, h: length } });
    }
  };
  place(root, { x: 0, y: 0, w: width, h: height });
  return geometry;
}

/** The least room a node needs along an axis: a panel has its own minimum (that of its kind with `mins`); a split adds its children along its direction and takes the greatest across it. */
export function minExtent(node: Node, axis: "x" | "y", gap = gapOf(), mins?: MinOf): number {
  if (node.type === "stack") {
    const want = mins?.(node);
    return axis === "x" ? (want?.w ?? MIN_PANEL_W) : (want?.h ?? MIN_PANEL_H);
  }
  const along = (node.dir === "row") === (axis === "x");
  const parts = node.children.map((child) => minExtent(child, axis, gap, mins));
  return along ? parts.reduce((a, b) => a + b, 0) + (parts.length - 1) * gap : Math.max(...parts);
}

/**
 * How far the boundary after child `index` may go: the least and the most, as the position its first child ends at.
 * With `mins` the two sides keep the least room of their kinds; a pair with no room for both of those is held by the
 * plain minimum of a panel instead, so a small window can still be arranged by hand.
 */
export function boundaryRange(split: SplitGeometry, node: Node, index: number, gap = gapOf(), mins?: MinOf): { lo: number; hi: number } {
  const children = node.type === "split" ? node.children : [];
  const axis = split.dir === "row" ? "x" : "y";
  const first = children[index];
  const second = children[index + 1];
  const range = (of?: MinOf) => ({ lo: split.starts[index] + (first ? minExtent(first, axis, gap, of) : 0), hi: split.ends[index + 1] - gap - (second ? minExtent(second, axis, gap, of) : 0) });
  const wanted = range(mins);
  if (wanted.lo <= wanted.hi) return wanted;
  const { lo, hi } = mins ? range() : wanted;
  // a room too small for both minimums: the divider stays between them
  return lo <= hi ? { lo, hi } : { lo: split.starts[index], hi: split.starts[index] };
}

/** The share the first child of a divider has when its end is at `boundary` (px along the split's direction). */
export function shareAt(split: SplitGeometry, index: number, boundary: number): number {
  if (!(split.axisTotal > 0)) return split.sizes[index];
  return (boundary - split.starts[index]) / split.axisTotal;
}

// where a panel dragged over the screen would land

/** The stack under a point, if any. */
export function stackAt(geometry: Geometry, x: number, y: number): string | null {
  for (const [id, rect] of Object.entries(geometry.stacks)) {
    if (x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h) return id;
  }
  return null;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Which part of a stack's rectangle a point is over: its header and its middle join as a tab, near an edge splits on that edge. */
export function zoneOf(rect: Rect, x: number, y: number, header = HEADER_PX): Zone {
  const dx = x - rect.x;
  const dy = y - rect.y;
  if (dy < header) return "center";
  const body = Math.max(1, rect.h - header);
  const edgeX = clamp(rect.w * 0.25, 36, 170);
  const edgeY = clamp(body * 0.25, 28, 140);
  const left = dx;
  const right = rect.w - dx;
  const top = dy - header;
  const bottom = rect.h - dy;
  // the side the point is nearest to, in the share of its edge band, wins
  const nearest = Math.min(left / edgeX, right / edgeX, top / edgeY, bottom / edgeY);
  if (nearest >= 1) return "center";
  if (nearest === left / edgeX) return "left";
  if (nearest === right / edgeX) return "right";
  if (nearest === top / edgeY) return "top";
  return "bottom";
}

/** The part of the rectangle a drop on `zone` takes: the half beside the edge, or the whole for a tab. */
export function previewRect(rect: Rect, zone: Zone): Rect {
  switch (zone) {
    case "left":
      return { x: rect.x, y: rect.y, w: Math.round(rect.w / 2), h: rect.h };
    case "right":
      return { x: rect.x + Math.round(rect.w / 2), y: rect.y, w: rect.w - Math.round(rect.w / 2), h: rect.h };
    case "top":
      return { x: rect.x, y: rect.y, w: rect.w, h: Math.round(rect.h / 2) };
    case "bottom":
      return { x: rect.x, y: rect.y + Math.round(rect.h / 2), w: rect.w, h: rect.h - Math.round(rect.h / 2) };
    default:
      return rect;
  }
}

/** The edge of the whole screen a point is on, if it is within SCREEN_EDGE_PX of one. */
export function screenEdge(width: number, height: number, x: number, y: number, band = SCREEN_EDGE_PX): Edge | null {
  if (x < 0 || y < 0 || x > width || y > height) return null;
  const distances: [Edge, number][] = [
    ["left", x],
    ["right", width - x],
    ["top", y],
    ["bottom", height - y],
  ];
  const [edge, distance] = distances.reduce((best, current) => (current[1] < best[1] ? current : best));
  return distance <= band ? edge : null;
}

/** The strip along a screen edge a drop there takes (a quarter of the screen). */
export function screenPreview(width: number, height: number, edge: Edge, share = 0.25): Rect {
  if (edge === "left") return { x: 0, y: 0, w: Math.round(width * share), h: height };
  if (edge === "right") return { x: width - Math.round(width * share), y: 0, w: Math.round(width * share), h: height };
  if (edge === "top") return { x: 0, y: 0, w: width, h: Math.round(height * share) };
  return { x: 0, y: height - Math.round(height * share), w: width, h: Math.round(height * share) };
}

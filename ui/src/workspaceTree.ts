// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The workspace: the screen as a tree. A `split` node puts its children side by side (`row`) or one
// above the other (`column`) with sizes that sum to 1; a `stack` node holds one or more panels as
// tabs, one of them active. Leaves are panels, each of a kind (the chart, the DOM, the order entry...)
// with a little state of its own. `CLASSIC` is the empty tree: it stands for the fixed page the desk
// always had (four tabs, the market column, the bottom panel), which is not made of panels.
//
// Every operation here is pure: it takes a workspace and gives the next one, or the same object when
// there is nothing to do (a drop on a panel's own place, the last panel closed). The tree is kept
// valid by `normalise`: sizes sum to 1 and none is under MIN_FRACTION, no stack or split is empty,
// a split of one child is its child, a split inside a split of the same direction is merged, every
// panel is in the tree once, a kind that may be open once is open once. Reading is lenient (an
// unknown kind is dropped, a damaged size is repaired, nothing throws). No DOM and no React in here,
// so it is tested on its own (tests/workspace-tree.test.mjs). Erasable TypeScript only.

import { ADD_MIN_H, ADD_MIN_W, MIN_PANEL_H, MIN_PANEL_W } from "./workspaceLayout.ts";

export const PANEL_KINDS = ["chart", "dom", "order", "positions", "xray", "footprint", "derivs", "pulse", "rules", "script", "radar", "pairs", "guard", "analytics", "markets"] as const;
export type PanelKind = (typeof PANEL_KINDS)[number];

export const isPanelKind = (value: unknown): value is PanelKind => typeof value === "string" && (PANEL_KINDS as readonly string[]).includes(value);

/** What a panel is called in its header, the Add Panel menu and the palette. */
export const PANEL_TITLES: Record<PanelKind, string> = {
  chart: "Chart",
  dom: "Order book",
  order: "Order",
  positions: "Positions",
  xray: "X-Ray Tape",
  footprint: "Footprint / TPO",
  derivs: "Derivatives",
  pulse: "Pulse / News",
  rules: "Rules",
  script: "Script / Backtest",
  radar: "Radar",
  pairs: "Pairs",
  guard: "HIP-3 Guard",
  analytics: "Analytics",
  markets: "Markets",
};

/** One line on what a panel holds, for the Add Panel menu. */
export const PANEL_HINTS: Record<PanelKind, string> = {
  chart: "The candle chart: one, two or four charts, drawings, studies, replay",
  dom: "The order book and the DOM ladder of the market",
  order: "Smart Maker, Scaled Ladder, Passive TWAP, Iceberg and Breakout Entry",
  positions: "Positions, open orders, the execution log, basket, stress test, alerts and desks",
  xray: "X-Ray (the large takers and the wallets behind them) and the trade tape",
  footprint: "A chart with the Footprint and the TPO profile on, and the footprint table",
  derivs: "The market's stats card, funding, open interest and the derivative panes",
  pulse: "Market Pulse, the Perp Pulse card and the News tab",
  rules: "The rule matrix: triggers on the order flow, news and positions",
  script: "KERF Script: editor, backtester, strategies and Replay",
  radar: "Edge Radar: cross-deployer gaps, dislocations, funding carry, thin books",
  pairs: "Pairs / Spread and Cash & Carry",
  guard: "HIP-3 Guard: the watch over a deployer's markets",
  analytics: "The journal's results: P&L, drawdown, execution quality",
  markets: "The market list: HIP-3, crypto and spot, favorites",
};

/** How many panels of a kind may be open at once: the chart up to four, every other kind once. */
export const MAX_CHART_PANELS = 4;
export const maxOpen = (kind: PanelKind): number => (kind === "chart" ? MAX_CHART_PANELS : 1);

/** The smallest share a child of a split can have, so nothing collapses to nothing. */
export const MIN_FRACTION = 0.04;
/** The share a panel takes from the one it is split from. */
export const SPLIT_SHARE = 0.5;
/** The share of the screen a panel dropped on the screen's own edge takes. */
export const EDGE_SHARE = 0.25;

export type Dir = "row" | "column";

export interface StackNode {
  type: "stack";
  id: string;
  /** panel ids, in tab order */
  panels: string[];
  active: string;
}

export interface SplitNode {
  type: "split";
  id: string;
  dir: Dir;
  /** the share of each child, summing to 1 */
  sizes: number[];
  children: Node[];
}

export type Node = StackNode | SplitNode;

/** A panel: its kind and a few small values of its own (a view, a tab), all plain JSON. */
export interface PanelState {
  kind: PanelKind;
  [key: string]: unknown;
}

export interface Workspace {
  /** null: CLASSIC, the fixed page */
  root: Node | null;
  /** every panel of the tree by id; nothing else is in here */
  panels: Record<string, PanelState>;
  /** the panel that fills the screen, when one does */
  maximised?: string;
}

export const CLASSIC: Workspace = Object.freeze({ root: null, panels: Object.freeze({}) }) as Workspace;

export const isClassic = (ws: Workspace): boolean => ws.root === null;


// reading what is stored

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_DEPTH = 10;
const MAX_NODES = 120;
const PANEL_ID = /^[a-z][a-z0-9-]{0,23}$/;
const NODE_ID = /^[A-Za-z0-9_-]{1,24}$/;
const MAX_STATE_KEYS = 8;

/** The small values of a panel's own state: a short text, a number or a flag; anything else is left out. */
function cleanState(entry: Record<string, unknown>, kind: PanelKind): PanelState {
  const out: PanelState = { kind };
  let kept = 0;
  for (const [key, value] of Object.entries(entry)) {
    if (key === "kind" || !/^[a-zA-Z][a-zA-Z0-9_]{0,23}$/.test(key) || kept >= MAX_STATE_KEYS) continue;
    if ((typeof value === "string" && value.length <= 64) || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      out[key] = value;
      kept += 1;
    }
  }
  return out;
}

interface Counter {
  nodes: number;
}

function parseNode(raw: unknown, known: ReadonlySet<string>, depth: number, count: Counter): Node | null {
  if (!isObject(raw) || depth > MAX_DEPTH || count.nodes >= MAX_NODES) return null;
  count.nodes += 1;
  const id = typeof raw.id === "string" && NODE_ID.test(raw.id) ? raw.id : "";
  if (raw.type === "stack") {
    const panels = Array.isArray(raw.panels) ? raw.panels.filter((p): p is string => typeof p === "string" && known.has(p)) : [];
    if (panels.length === 0) return null;
    return { type: "stack", id, panels, active: typeof raw.active === "string" && panels.includes(raw.active) ? raw.active : panels[0] };
  }
  if (raw.type === "split") {
    const children: Node[] = [];
    const sizes: number[] = [];
    const rawChildren = Array.isArray(raw.children) ? raw.children : [];
    const rawSizes = Array.isArray(raw.sizes) ? raw.sizes : [];
    rawChildren.forEach((child, i) => {
      const node = parseNode(child, known, depth + 1, count);
      if (!node) return;
      children.push(node);
      sizes.push(typeof rawSizes[i] === "number" ? (rawSizes[i] as number) : Number.NaN);
    });
    if (children.length === 0) return null;
    return { type: "split", id, dir: raw.dir === "column" ? "column" : "row", sizes, children };
  }
  return null;
}

/**
 * The workspace a stored value says. Anything that is not one, an empty tree and a tree whose panels
 * are all unknown give CLASSIC; the rest is repaired (see `normalise`). Never throws.
 */
export function parseWorkspace(raw: unknown): Workspace {
  if (!isObject(raw) || !isObject(raw.panels) || raw.root === null || raw.root === undefined) return CLASSIC;
  const panels: Record<string, PanelState> = {};
  for (const [id, entry] of Object.entries(raw.panels)) {
    if (!PANEL_ID.test(id) || !isObject(entry) || !isPanelKind(entry.kind)) continue;
    panels[id] = cleanState(entry, entry.kind);
  }
  const root = parseNode(raw.root, new Set(Object.keys(panels)), 0, { nodes: 0 });
  if (!root) return CLASSIC;
  return normalise({ root, panels, ...(typeof raw.maximised === "string" ? { maximised: raw.maximised } : {}) });
}

/** The workspace as plain JSON, the form it is stored in: parsing it again gives the same workspace. */
export function captureWorkspace(ws: Workspace): Record<string, unknown> {
  if (!ws.root) return { root: null, panels: {} };
  return JSON.parse(JSON.stringify({ root: ws.root, ...(ws.maximised ? { maximised: ws.maximised } : {}), panels: ws.panels })) as Record<string, unknown>;
}

// sizes

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

function sizesOk(sizes: readonly number[], count: number): boolean {
  if (sizes.length !== count || count === 0) return false;
  let sum = 0;
  for (const size of sizes) {
    if (!Number.isFinite(size) || size < MIN_FRACTION - 1e-9) return false;
    sum += size;
  }
  return Math.abs(sum - 1) < 1e-6;
}

/** `sizes` made into `count` shares that sum to 1, none under MIN_FRACTION; good ones are left as they are. */
export function fixSizes(sizes: readonly number[], count: number): number[] {
  if (count <= 0) return [];
  if (sizesOk(sizes, count)) return [...sizes];
  const raw = Array.from({ length: count }, (_, i) => (Number.isFinite(sizes[i]) && (sizes[i] as number) > 0 ? (sizes[i] as number) : Number.NaN));
  const good = raw.filter((v) => !Number.isNaN(v));
  const fallback = good.length > 0 ? good.reduce((a, b) => a + b, 0) / good.length : 1;
  const filled = raw.map((v) => (Number.isNaN(v) ? fallback : v));
  const total = filled.reduce((a, b) => a + b, 0);
  const wanted = filled.map((v) => v / total);
  const min = Math.min(MIN_FRACTION, 1 / count);
  // the ones under the floor get the floor; the others share what is left in proportion to what they asked for, and any that fall under it in turn get it too
  const floored = new Set<number>();
  let shares = wanted;
  for (let pass = 0; pass <= count; pass += 1) {
    const free = wanted.map((v, i) => (floored.has(i) ? 0 : v));
    const freeSum = free.reduce((a, b) => a + b, 0);
    const left = 1 - floored.size * min;
    shares = wanted.map((_, i) => (floored.has(i) ? min : freeSum > 0 ? (free[i] / freeSum) * left : left / (count - floored.size)));
    const under = shares.map((v, i) => (!floored.has(i) && v < min - 1e-12 ? i : -1)).filter((i) => i >= 0);
    if (under.length === 0) break;
    for (const i of under) floored.add(i);
  }
  // rounded to six places; the rounding error goes to the largest share, which can bear it
  const rounded = shares.map(round6);
  const largest = rounded.indexOf(Math.max(...rounded));
  rounded[largest] = round6(rounded[largest] + (1 - rounded.reduce((a, b) => a + b, 0)));
  return rounded;
}

// the tree: reading it

export function forEachNode(node: Node, visit: (node: Node, parent: SplitNode | null, index: number) => void, parent: SplitNode | null = null, index = 0): void {
  visit(node, parent, index);
  if (node.type === "split") node.children.forEach((child, i) => forEachNode(child, visit, node, i));
}

/** The ids of the panels in the tree, in reading order. */
export function panelIds(ws: Workspace): string[] {
  const out: string[] = [];
  if (ws.root) forEachNode(ws.root, (node) => node.type === "stack" && out.push(...node.panels));
  return out;
}

/** The node with this id, anywhere under `root`. */
export function findNode(root: Node | null, id: string): Node | null {
  if (!root) return null;
  if (root.id === id) return root;
  if (root.type === "stack") return null;
  for (const child of root.children) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

/** The split that holds the node with this id as a child. */
export function findParent(root: Node | null, id: string): SplitNode | null {
  if (!root || root.type === "stack") return null;
  if (root.children.some((child) => child.id === id)) return root;
  for (const child of root.children) {
    const found = findParent(child, id);
    if (found) return found;
  }
  return null;
}

export function stackOf(ws: Workspace, panelId: string): StackNode | null {
  return stacks(ws).find((node) => node.panels.includes(panelId)) ?? null;
}

export function stackById(ws: Workspace, id: string): StackNode | null {
  const node = findNode(ws.root, id);
  return node?.type === "stack" ? node : null;
}

export function splitById(ws: Workspace, id: string): SplitNode | null {
  const node = findNode(ws.root, id);
  return node?.type === "split" ? node : null;
}

export function stacks(ws: Workspace): StackNode[] {
  const out: StackNode[] = [];
  if (ws.root) forEachNode(ws.root, (node) => node.type === "stack" && out.push(node));
  return out;
}

export const kindOf = (ws: Workspace, panelId: string): PanelKind | null => ws.panels[panelId]?.kind ?? null;

/** The ids of the open panels of a kind. */
export function panelsOfKind(ws: Workspace, kind: PanelKind): string[] {
  return panelIds(ws).filter((id) => ws.panels[id]?.kind === kind);
}

export function panelCount(ws: Workspace): number {
  return panelIds(ws).length;
}

/** The panel that shows: the active one of its stack. */
export const isShown = (ws: Workspace, panelId: string): boolean => stackOf(ws, panelId)?.active === panelId;

// the tree: keeping it valid

/** A workspace made valid; the same one when it is. Idempotent. */
export function normalise(input: Workspace): Workspace {
  if (!input.root) return CLASSIC;
  const taken = new Set<string>();
  const perKind = new Map<PanelKind, number>();
  const kept = new Set<string>();
  const keep = (id: string): boolean => {
    const entry = input.panels[id];
    if (!entry || !isPanelKind(entry.kind) || kept.has(id)) return false;
    const count = perKind.get(entry.kind) ?? 0;
    if (count >= maxOpen(entry.kind)) return false;
    perKind.set(entry.kind, count + 1);
    kept.add(id);
    return true;
  };
  // the ids the input uses, so a node that needs a new one never takes one that a later node holds
  const allIds = new Set<string>();
  forEachNode(input.root, (node) => node.id && allIds.add(node.id));
  let serial = 0;
  const freshId = () => {
    do serial += 1;
    while (allIds.has(`n${serial}`) || taken.has(`n${serial}`));
    taken.add(`n${serial}`);
    return `n${serial}`;
  };
  const claim = (id: string) => {
    if (id && !taken.has(id)) {
      taken.add(id);
      return id;
    }
    return freshId();
  };

  const build = (node: Node): Node | null => {
    if (node.type === "stack") {
      const panels = node.panels.filter(keep);
      if (panels.length === 0) return null;
      return { type: "stack", id: claim(node.id), panels, active: panels.includes(node.active) ? node.active : panels[0] };
    }
    // the split's own id is claimed first, so a child never takes it
    const id = claim(node.id);
    const alive: { built: Node; size: number }[] = [];
    node.children.forEach((child, i) => {
      const built = build(child);
      if (built) alive.push({ built, size: node.sizes[i] });
    });
    if (alive.length === 0) return null;
    const fixed = fixSizes(
      alive.map((part) => part.size),
      alive.length,
    );
    const children: Node[] = [];
    const sizes: number[] = [];
    alive.forEach(({ built }, i) => {
      // a split inside a split of the same direction is one split
      if (built.type === "split" && built.dir === node.dir) {
        built.children.forEach((grand, j) => {
          children.push(grand);
          sizes.push(fixed[i] * built.sizes[j]);
        });
      } else {
        children.push(built);
        sizes.push(fixed[i]);
      }
    });
    if (children.length === 1) return children[0];
    return { type: "split", id, dir: node.dir, sizes: fixSizes(sizes, children.length), children };
  };

  const root = build(input.root);
  if (!root) return CLASSIC;
  const panels: Record<string, PanelState> = {};
  forEachNode(root, (node) => {
    if (node.type !== "stack") return;
    for (const id of node.panels) panels[id] = { ...input.panels[id] };
  });
  const maximised = input.maximised && panels[input.maximised] ? input.maximised : undefined;
  return { root, panels, ...(maximised ? { maximised } : {}) };
}

// ids

/** A panel id for a new panel of `kind`: the kind itself, or `kind-2`, `kind-3`... when that is taken. */
export function newPanelId(ws: Workspace, kind: PanelKind): string {
  if (!ws.panels[kind]) return kind;
  for (let n = 2; n < 100; n += 1) if (!ws.panels[`${kind}-${n}`]) return `${kind}-${n}`;
  return `${kind}-${Date.now()}`;
}

function freshNodeId(ws: Workspace, extra: readonly string[] = []): string {
  const used = new Set<string>(extra);
  if (ws.root) forEachNode(ws.root, (node) => used.add(node.id));
  let n = 1;
  while (used.has(`n${n}`)) n += 1;
  return `n${n}`;
}

// editing

/**
 * `root` with the node `id` replaced by `next`, or (`next` null) taken out of its split: the neighbour
 * before it, or after it when it was first, takes its share. The root itself replaced by null is null.
 */
function replaceNode(root: Node, id: string, next: Node | null): Node | null {
  if (root.id === id) return next;
  if (root.type === "stack") return root;
  const at = root.children.findIndex((child) => child.id === id);
  if (at >= 0 && next === null) {
    const children = root.children.filter((_, i) => i !== at);
    const sizes = root.sizes.filter((_, i) => i !== at);
    sizes[at > 0 ? at - 1 : 0] += root.sizes[at];
    if (children.length === 1) return children[0];
    return { ...root, children, sizes };
  }
  let changed = false;
  const children = root.children.map((child) => {
    const replaced = replaceNode(child, id, next) as Node;
    if (replaced !== child) changed = true;
    return replaced;
  });
  return changed ? { ...root, children } : root;
}

/** Takes `panelId` out of its stack (and the stack out of the tree when it was the last tab). Not normalised. */
function withoutPanel(ws: Workspace, panelId: string): Workspace {
  const stack = stackOf(ws, panelId);
  if (!stack || !ws.root) return ws;
  const panels = { ...ws.panels };
  delete panels[panelId];
  const next = stack.panels.filter((id) => id !== panelId);
  let root: Node | null;
  if (next.length === 0) root = replaceNode(ws.root, stack.id, null);
  else {
    const at = stack.panels.indexOf(panelId);
    const active = stack.active === panelId ? (next[Math.min(at, next.length - 1)] as string) : stack.active;
    root = replaceNode(ws.root, stack.id, { ...stack, panels: next, active });
  }
  return { root, panels, ...(ws.maximised && ws.maximised !== panelId ? { maximised: ws.maximised } : {}) };
}

/** Closes a panel. The last panel of a workspace stays: a workspace is never empty (CLASSIC is the empty one, and it is not made of panels). */
export function closePanel(ws: Workspace, panelId: string): Workspace {
  if (!ws.panels[panelId] || panelCount(ws) <= 1) return ws;
  return normalise(withoutPanel(ws, panelId));
}

/** Makes `panelId` the shown tab of its stack. */
export function activate(ws: Workspace, panelId: string): Workspace {
  const stack = stackOf(ws, panelId);
  if (!stack || !ws.root || stack.active === panelId) return ws;
  return { ...ws, root: replaceNode(ws.root, stack.id, { ...stack, active: panelId }) as Node };
}

/** Puts a panel on the whole screen; again, or another call with no id, puts it back. Maximising a tab shows it. */
export function toggleMaximise(ws: Workspace, panelId: string | null): Workspace {
  if (!ws.root) return ws;
  if (panelId === null || ws.maximised === panelId) {
    if (!ws.maximised) return ws;
    const { maximised: _gone, ...rest } = ws;
    return rest;
  }
  if (!ws.panels[panelId]) return ws;
  return { ...activate(ws, panelId), maximised: panelId };
}

export function restoreMaximised(ws: Workspace): Workspace {
  return toggleMaximise(ws, null);
}

export type Edge = "left" | "right" | "top" | "bottom";
export type Zone = Edge | "center";

const dirOf = (edge: Edge): Dir => (edge === "left" || edge === "right" ? "row" : "column");
const startsAt = (edge: Edge): boolean => edge === "left" || edge === "top";

/** Puts the new stack `fresh` beside the stack `targetId` on the edge, taking `share` of its room. */
function insertBeside(root: Node, targetId: string, fresh: StackNode, edge: Edge, share: number, idSeed: string): Node {
  const dir = dirOf(edge);
  const before = startsAt(edge);
  const parent = findParent(root, targetId);
  if (parent && parent.dir === dir) {
    const at = parent.children.findIndex((child) => child.id === targetId);
    const own = parent.sizes[at];
    const taken = own * share;
    const children = [...parent.children];
    const sizes = [...parent.sizes];
    sizes[at] = own - taken;
    children.splice(before ? at : at + 1, 0, fresh);
    sizes.splice(before ? at : at + 1, 0, taken);
    return replaceNode(root, parent.id, { ...parent, children, sizes: fixSizes(sizes, sizes.length) }) as Node;
  }
  const target = findNode(root, targetId) as Node;
  const wrapper: SplitNode = { type: "split", id: idSeed, dir, sizes: before ? [share, 1 - share] : [1 - share, share], children: before ? [fresh, target] : [target, fresh] };
  return replaceNode(root, targetId, wrapper) as Node;
}

/** Where a drag of a panel can end: on a panel's edge or centre (`target` is a panel of the stack it lands on), or on the edge of the whole screen. */
export type Drop = { target: string; zone: Zone } | { target: "screen"; zone: Edge };

/**
 * Moves a panel: a centre drop joins the stack of `target` as its active tab, an edge drop splits
 * that stack on the edge and puts the panel alone in the new half. A drop on the panel's own place
 * (its own stack's centre, or an edge of a stack it is alone in) does nothing.
 */
export function movePanel(ws: Workspace, panelId: string, drop: Drop): Workspace {
  if (!ws.root || !ws.panels[panelId]) return ws;
  const source = stackOf(ws, panelId);
  if (!source) return ws;
  if (drop.target === "screen") {
    // the whole screen: a panel that is the only one has no screen edge to go to
    if (panelCount(ws) <= 1 || drop.zone === "center") return ws;
    const lone = withoutPanel(ws, panelId);
    if (!lone.root) return ws;
    const fresh: StackNode = { type: "stack", id: freshNodeId(lone), panels: [panelId], active: panelId };
    const dir = dirOf(drop.zone);
    const before = startsAt(drop.zone);
    const wrapper: SplitNode = { type: "split", id: freshNodeId(lone, [fresh.id]), dir, sizes: before ? [EDGE_SHARE, 1 - EDGE_SHARE] : [1 - EDGE_SHARE, EDGE_SHARE], children: before ? [fresh, lone.root] : [lone.root, fresh] };
    return normalise({ root: wrapper, panels: { ...lone.panels, [panelId]: ws.panels[panelId] } });
  }
  const targetStack = ws.panels[drop.target] ? stackOf(ws, drop.target) : null;
  if (!targetStack) return ws;
  if (targetStack.id === source.id && (drop.zone === "center" || source.panels.length === 1)) return ws;
  const lone = withoutPanel(ws, panelId);
  const landing = stackById(lone, targetStack.id);
  if (!landing || !lone.root) return ws;
  const state = ws.panels[panelId];
  let root: Node;
  if (drop.zone === "center") {
    root = replaceNode(lone.root, landing.id, { ...landing, panels: [...landing.panels, panelId], active: panelId }) as Node;
  } else {
    const fresh: StackNode = { type: "stack", id: freshNodeId(lone), panels: [panelId], active: panelId };
    root = insertBeside(lone.root, landing.id, fresh, drop.zone, SPLIT_SHARE, freshNodeId(lone, [fresh.id]));
  }
  return normalise({ root, panels: { ...lone.panels, [panelId]: state } });
}

/** Where the Add Panel button puts a panel: beside `near` (a panel id) or, with none, beside the biggest stack, on the side that makes it the squarer. */
export interface Placement {
  near?: string | null;
  /** the stacks' areas in px², from the layout; absent: every stack counts the same */
  areas?: Readonly<Record<string, { w: number; h: number }>>;
}

/** A tree for a screen that is the fixed page's content as free panels: markets and the book on the left, the chart with the order entry, positions under them. */
export function freeFromClassic(): Workspace {
  return normalise({
    root: split("row", [0.22, 0.78], [split("column", [0.45, 0.55], [stack("markets"), stack("dom")]), split("column", [0.68, 0.32], [split("row", [0.64, 0.36], [stack("chart"), stack("order")]), stack("positions")])]),
    panels: { markets: { kind: "markets" }, dom: { kind: "dom", view: "book" }, chart: { kind: "chart" }, order: { kind: "order" }, positions: { kind: "positions", tab: "positions" } },
  });
}

/**
 * Opens a panel of `kind`. One that may be open once and is open is shown and activated (and the
 * screen is un-maximised if another panel fills it). From CLASSIC the fixed page's content becomes
 * free panels first. The new panel goes beside `near`, or beside the largest stack.
 */
export function addPanel(ws: Workspace, kind: PanelKind, placement: Placement = {}): { ws: Workspace; id: string; added: boolean } {
  let base = ws;
  const fromClassic = !base.root;
  if (fromClassic) base = freeFromClassic();
  const open = panelsOfKind(base, kind);
  // from CLASSIC the chart that the page's content has is the one shown: a second one is for a screen that is already free
  if (open.length > 0 && (open.length >= maxOpen(kind) || fromClassic)) {
    const id = open[0];
    const shown = base.maximised && base.maximised !== id ? restoreMaximised(base) : base;
    return { ws: base === ws && shown === ws && isShown(ws, id) ? ws : activate(shown, id), id, added: false };
  }
  const id = newPanelId(base, kind);
  const stacksNow = stacks(base);
  const areaOf = (stackNode: StackNode) => {
    const box = placement.areas?.[stackNode.id];
    return box ? box.w * box.h : 1;
  };
  const near = placement.near ? stackOf(base, placement.near) : null;
  // beside the panel asked for, or the stack with the most room; on the side that has room for both halves, else as a tab of it
  const order = [...stacksNow].sort((a, b) => areaOf(b) - areaOf(a));
  const candidates = near ? [near, ...order.filter((s) => s.id !== near.id)] : order;
  const share = 0.4;
  let placed: { target: StackNode; edge: Edge } | null = null;
  for (const candidate of candidates) {
    const box = placement.areas?.[candidate.id];
    if (!box) {
      placed = { target: candidate, edge: "right" };
      break;
    }
    const wide = box.w * share >= ADD_MIN_W && box.w * (1 - share) >= MIN_PANEL_W;
    const tall = box.h * share >= ADD_MIN_H && box.h * (1 - share) >= MIN_PANEL_H;
    if (wide || tall) {
      placed = { target: candidate, edge: wide && (!tall || box.w >= box.h * 0.9) ? "right" : "bottom" };
      break;
    }
  }
  const panels = { ...base.panels, [id]: { kind } };
  // no stack has room for another panel: it joins the largest as a tab
  if (!placed) {
    const landing = candidates[0];
    return { ws: normalise({ root: replaceNode(base.root as Node, landing.id, { ...landing, panels: [...landing.panels, id], active: id }), panels }), id, added: true };
  }
  const fresh: StackNode = { type: "stack", id: freshNodeId(base), panels: [id], active: id };
  const next = insertBeside(base.root as Node, placed.target.id, fresh, placed.edge, share, freshNodeId(base, [fresh.id]));
  // a panel added while another fills the screen puts the screen back
  return { ws: normalise({ root: next, panels }), id, added: true };
}

/** The panel's own state with `patch` laid over it. */
export function patchPanel(ws: Workspace, panelId: string, patch: Record<string, unknown>): Workspace {
  const entry = ws.panels[panelId];
  if (!entry) return ws;
  const next = cleanState({ ...entry, ...patch }, entry.kind);
  if (JSON.stringify(next) === JSON.stringify(entry)) return ws;
  return { ...ws, panels: { ...ws.panels, [panelId]: next } };
}

/** The share of the child `index` of a split and its next one, set so that the two together keep what they had. */
export function setBoundary(ws: Workspace, splitId: string, index: number, first: number): Workspace {
  const split = splitById(ws, splitId);
  if (!split || !ws.root || index < 0 || index >= split.children.length - 1 || !Number.isFinite(first)) return ws;
  const pair = split.sizes[index] + split.sizes[index + 1];
  const low = Math.min(MIN_FRACTION, pair / 2);
  const a = Math.min(pair - low, Math.max(low, first));
  if (Math.abs(a - split.sizes[index]) < 1e-9) return ws;
  const sizes = [...split.sizes];
  sizes[index] = a;
  sizes[index + 1] = pair - a;
  return { ...ws, root: replaceNode(ws.root, split.id, { ...split, sizes: fixSizes(sizes, sizes.length) }) as Node };
}

/** Evens the two sides of a divider: the two children get half of what the pair had each. */
export function evenPair(ws: Workspace, splitId: string, index: number): Workspace {
  const split = splitById(ws, splitId);
  if (!split) return ws;
  return setBoundary(ws, splitId, index, (split.sizes[index] + (split.sizes[index + 1] ?? 0)) / 2);
}

/**
 * The shares of a split set to `sizes` (as many as it has children). A divider of a split that the screen had
 * to refit (a window too small for the shares it was saved with) is dragged from the shares on screen.
 */
export function setSizes(ws: Workspace, splitId: string, sizes: readonly number[]): Workspace {
  const split = splitById(ws, splitId);
  if (!split || !ws.root || sizes.length !== split.children.length) return ws;
  const next = fixSizes(sizes, sizes.length);
  if (next.every((size, i) => Math.abs(size - split.sizes[i]) < 1e-9)) return ws;
  return { ...ws, root: replaceNode(ws.root, split.id, { ...split, sizes: next }) as Node };
}

// the screen without the panels that are away

/**
 * What the screen draws while some panels are in windows of their own (v1.3.1): the tree without them. The boxes and the splits keep
 * their ids, a box with nothing left in it is gone, a split with one child left is that child, and the children left share the split in
 * the proportion they had. The whole tree stays as it is, so a panel that comes back is where it was, at its size.
 */
export interface ShownTree {
  ws: Workspace;
  /** for each split that is drawn, which children of the whole tree's split its children are */
  kept: Record<string, number[]>;
}

export function shownTree(ws: Workspace, away: readonly string[]): ShownTree {
  if (!ws.root || away.length === 0 || !away.some((id) => ws.panels[id])) return { ws, kept: {} };
  const gone = new Set(away);
  const kept: Record<string, number[]> = {};
  const prune = (node: Node): Node | null => {
    if (node.type === "stack") {
      const panels = node.panels.filter((id) => !gone.has(id));
      if (panels.length === 0) return null;
      if (panels.length === node.panels.length) return node;
      // the tab that shows went to a window: the tab that was next to it shows
      const at = node.panels.indexOf(node.active);
      const active = gone.has(node.active) ? (node.panels.slice(at + 1).find((id) => !gone.has(id)) ?? (panels[panels.length - 1] as string)) : node.active;
      return { ...node, panels, active };
    }
    const children: Node[] = [];
    const indices: number[] = [];
    node.children.forEach((child, index) => {
      const left = prune(child);
      if (left) {
        children.push(left);
        indices.push(index);
      }
    });
    if (children.length === 0) return null;
    if (children.length === 1) return children[0] as Node;
    kept[node.id] = indices;
    const total = indices.reduce((sum, index) => sum + (node.sizes[index] ?? 0), 0);
    const sizes = total > 0 ? indices.map((index) => (node.sizes[index] ?? 0) / total) : indices.map(() => 1 / indices.length);
    return { ...node, children, sizes: fixSizes(sizes, sizes.length) };
  };
  const root = prune(ws.root);
  const panels: Record<string, PanelState> = {};
  for (const [id, state] of Object.entries(ws.panels)) if (!gone.has(id)) panels[id] = state;
  return { ws: { root, panels, ...(ws.maximised && !gone.has(ws.maximised) ? { maximised: ws.maximised } : {}) }, kept };
}

/**
 * The shares a split of the drawn tree was given (a divider dragged while panels are away), written into the whole tree: the children that
 * are drawn share what they had together in the new proportion, the ones that are away keep theirs.
 */
export function liftSizes(whole: Workspace, shown: ShownTree, splitId: string, sizes: readonly number[]): Workspace {
  const indices = shown.kept[splitId];
  if (!indices) return setSizes(whole, splitId, sizes);
  const split = splitById(whole, splitId);
  if (!split || sizes.length !== indices.length) return whole;
  const total = indices.reduce((sum, index) => sum + (split.sizes[index] ?? 0), 0);
  const asked = sizes.reduce((sum, size) => sum + size, 0);
  if (!(total > 0) || !(asked > 0)) return whole;
  const next = [...split.sizes];
  indices.forEach((index, at) => {
    next[index] = ((sizes[at] as number) / asked) * total;
  });
  return setSizes(whole, splitId, next);
}

// the built-in workspaces

const stack = (...panels: string[]): StackNode => ({ type: "stack", id: "", panels, active: panels[0] });
const split = (dir: Dir, sizes: number[], children: Node[]): SplitNode => ({ type: "split", id: "", dir, sizes, children });

export const PRESET_IDS = ["clean", "scalper", "orderflow"] as const;
export type PresetId = (typeof PRESET_IDS)[number];

/**
 * The three cockpit modes as workspaces, with what each shows today: CLEAN has the chart large with
 * the order entry and the positions, the book with no flow strip and no reference quotes, SCALPER the DOM ladder large with the tape under it, the
 * 1-click size at hand and a small chart, ORDERFLOW the chart with the CVD, Footprint and VPVR on and
 * the DOM with X-Ray under it. The market list is a tab where it does not have a place of its own.
 * A short window (`size` compact) gives the chart a pane it can be read in and the DOM ladder a dozen rows first: what
 * would not fit beside them becomes a tab of a panel that stays.
 */
export function presetWorkspace(id: PresetId, size: ViewportClass = "large"): Workspace {
  if (id === "clean") {
    const panels: Record<string, PanelState> = { markets: { kind: "markets" }, dom: { kind: "dom", view: "book", strip: false }, chart: { kind: "chart", layout: "1", flow: "" }, positions: { kind: "positions", tab: "positions" }, order: { kind: "order" } };
    // the book wants a column of its own height to be a book: the market list is its tab (one press away) where the screen is short
    if (size === "compact") return normalise({ root: split("row", [0.22, 0.5, 0.28], [stack("dom", "markets"), split("column", [0.64, 0.36], [stack("chart"), stack("positions")]), stack("order")]), panels });
    // the chart keeps a readable pane on a lower window: it takes more of its column there
    const columns = size === "large" ? [0.22, 0.5, 0.28] : [0.2, 0.52, 0.28];
    return normalise({ root: split("row", columns, [split("column", [0.42, 0.58], [stack("markets"), stack("dom")]), split("column", size === "large" ? [0.7, 0.3] : [0.68, 0.32], [stack("chart"), stack("positions")]), stack("order")]), panels });
  }
  if (id === "scalper") {
    const panels: Record<string, PanelState> = { dom: { kind: "dom", view: "dom", quick: true }, xray: { kind: "xray", view: "tape" }, markets: { kind: "markets" }, chart: { kind: "chart", layout: "1", flow: "" }, positions: { kind: "positions", tab: "orders" }, order: { kind: "order" } };
    // a short window has no room for the tape under a ladder of a dozen rows: the ladder takes the whole column, and the tape is under the chart, with the orders a tab beside it
    if (size === "compact") return normalise({ root: split("row", [0.27, 0.41, 0.32], [stack("dom"), split("column", [0.63, 0.37], [stack("chart"), stack("xray", "positions", "markets")]), stack("order")]), panels });
    const ladder = size === "large" ? [0.6, 0.4] : [0.7, 0.3];
    return normalise({ root: split("row", [0.28, 0.4, 0.32], [split("column", ladder, [stack("dom"), stack("xray", "markets")]), split("column", size === "large" ? [0.46, 0.54] : [0.5, 0.5], [stack("chart"), stack("positions")]), stack("order")]), panels });
  }
  const panels: Record<string, PanelState> = { chart: { kind: "chart", layout: "1", flow: "cvd,footprint,vpvr" }, positions: { kind: "positions", tab: "positions" }, order: { kind: "order" }, dom: { kind: "dom", view: "dom" }, xray: { kind: "xray", view: "xray" }, markets: { kind: "markets" } };
  // the same on a short window: the DOM whole, the chart as tall as the footprint and the CVD under it need, the positions under it with X-Ray a tab beside them
  if (size === "compact") return normalise({ root: split("row", [0.46, 0.26, 0.28], [split("column", [0.66, 0.34], [stack("chart"), stack("positions", "xray", "markets")]), stack("order"), stack("dom")]), panels });
  const columns = size === "large" ? [0.4, 0.26, 0.34] : [0.45, 0.25, 0.3];
  return normalise({ root: split("row", columns, [split("column", [0.6, 0.4], [stack("chart"), stack("positions")]), stack("order"), split("column", size === "large" ? [0.55, 0.45] : [0.7, 0.3], [stack("dom"), stack("xray", "markets")])]), panels });
}

/** The layouts of TRADING on the desk of v1.3 (src/deskShell.ts): no market list (the market is the top bar's, Ctrl+K), the panels are their content alone. */
export const DESK_LAYOUT_IDS = ["standard", "clean", "scalper", "orderflow"] as const;
export type DeskLayoutId = (typeof DESK_LAYOUT_IDS)[number];
/** The name a layout of the desk is stored under: its own, so the built-in workspaces of v1.2.3 keep theirs. */
export const DESK_LAYOUT_NAMES: Record<DeskLayoutId, string> = { standard: "Desk: Standard", clean: "Desk: Clean", scalper: "Desk: Scalper", orderflow: "Desk: Orderflow" };
/** The names layouts of the desk had before (owner 21.12: "Trading" is the tab, the layout is "Standard"); a stored one is read as the new one. */
export const DESK_LAYOUT_OLD_NAMES: Readonly<Record<string, string>> = { "Desk: Trading": "Desk: Standard" };
/** A stored workspace name as the desk names it now. */
export const deskLayoutName = (name: string | null): string | null => (name !== null && DESK_LAYOUT_OLD_NAMES[name]) || name;
/** A layout id as the desk names it now: "trading", the id of 1.3's first candidates, is Standard. */
export const deskLayoutId = (id: string): DeskLayoutId | null => (id === "trading" ? "standard" : (DESK_LAYOUT_IDS as readonly string[]).includes(id) ? (id as DeskLayoutId) : null);
export const deskLayoutOfName = (name: string | null | undefined): DeskLayoutId | null => DESK_LAYOUT_IDS.find((id) => DESK_LAYOUT_NAMES[id] === deskLayoutName(name ?? null)) ?? null;

/**
 * A layout of TRADING. TRADING itself: the chart and the book in a row with the strip of positions, orders and executions under the two, and the
 * ticket in a column of its own at their right. The ticket has the height of the desk whatever the strip does (the person may fold it,
 * src/stripFold.ts), so its button is where it was when a position opens.
 * CLEAN: the chart large, the book at its left, the strip under the chart. SCALPER: the DOM ladder large with the tape under it and the 1-click size
 * at hand. ORDERFLOW: the chart with CVD, Footprint and VPVR on, the DOM with X-Ray under it. A short window gives the chart and the ticket their room first.
 */
/**
 * The chart, the book and the ticket of TRADING, as shares of the row (CLEAN gives the chart the book's share too). The book keeps about 320 px whatever the window: its DOM view has
 * five columns of figures, and a window of 1280 or 1366 px (the compact class) would leave them 260 px at the share a wide window uses.
 */
const TRADING_ROW: Record<ViewportClass, [number, number, number]> = { large: [0.56, 0.19, 0.25], regular: [0.54, 0.21, 0.25], compact: [0.49, 0.25, 0.26] };

export function deskWorkspace(id: DeskLayoutId, size: ViewportClass = "large"): Workspace {
  const short = size === "compact";
  if (id === "standard") {
    const panels: Record<string, PanelState> = { chart: { kind: "chart", layout: "1", flow: "" }, dom: { kind: "dom", view: "book", strip: false }, order: { kind: "order" }, positions: { kind: "positions", tab: "positions" } };
    const [chart, dom, order] = TRADING_ROW[size];
    const left = split("column", short ? [0.74, 0.26] : [0.72, 0.28], [split("row", [chart / (chart + dom), dom / (chart + dom)], [stack("chart"), stack("dom")]), stack("positions")]);
    return normalise({ root: split("row", [chart + dom, order], [left, stack("order")]), panels });
  }
  if (id === "clean") {
    // v1.3.1: the chart and the order form, and nothing else. It had the four panels of Standard in another order ("Clean promises a simple view and
    // sets the same four panels", a newcomer, 23.12). The book, the positions and every other panel are one press away in the Panels menu.
    const panels: Record<string, PanelState> = { chart: { kind: "chart", layout: "1", flow: "" }, order: { kind: "order" } };
    const [chart, dom, order] = TRADING_ROW[size];
    return normalise({ root: split("row", [chart + dom, order], [stack("chart"), stack("order")]), panels });
  }
  if (id === "scalper") {
    const panels: Record<string, PanelState> = { dom: { kind: "dom", view: "dom", quick: true }, xray: { kind: "xray", view: "tape" }, chart: { kind: "chart", layout: "1", flow: "" }, positions: { kind: "positions", tab: "orders" }, order: { kind: "order" } };
    if (short) return normalise({ root: split("row", [0.27, 0.46, 0.27], [stack("dom"), split("column", [0.63, 0.37], [stack("chart"), stack("xray", "positions")]), stack("order")]), panels });
    return normalise({ root: split("row", [0.26, 0.48, 0.26], [split("column", size === "large" ? [0.62, 0.38] : [0.7, 0.3], [stack("dom"), stack("xray")]), split("column", [0.6, 0.4], [stack("chart"), stack("positions")]), stack("order")]), panels });
  }
  const panels: Record<string, PanelState> = { chart: { kind: "chart", layout: "1", flow: "cvd,footprint,vpvr" }, positions: { kind: "positions", tab: "positions" }, order: { kind: "order" }, dom: { kind: "dom", view: "dom" }, xray: { kind: "xray", view: "xray" } };
  if (short) return normalise({ root: split("row", [0.48, 0.25, 0.27], [split("column", [0.68, 0.32], [stack("chart"), stack("positions", "xray")]), stack("order"), stack("dom")]), panels });
  return normalise({ root: split("row", [0.46, 0.24, 0.3], [split("column", [0.68, 0.32], [stack("chart"), stack("positions")]), stack("order"), split("column", size === "large" ? [0.55, 0.45] : [0.66, 0.34], [stack("dom"), stack("xray")])]), panels });
}

/**
 * How much room a window has for a built-in workspace, by its height: `compact` (1280x720, 1366x768 and 1536x864:
 * under 880 px), `regular` (880 to 999 px: 1440x900) or `large` (1000 px and up: 1920x1080). The three trees of a mode
 * share their panels; the short ones give the chart and the DOM ladder the room they need first (a ladder of a dozen
 * rows is about 520 px of a column).
 */
export type ViewportClass = "compact" | "regular" | "large";

export function viewportClass(windowHeight: number): ViewportClass {
  if (!(windowHeight > 0)) return "large";
  return windowHeight < 880 ? "compact" : windowHeight < 1000 ? "regular" : "large";
}

const VIEWPORT_CLASSES: readonly ViewportClass[] = ["large", "regular", "compact"];

/**
 * The built-in mode whose tree `ws` still is (no divider and no panel moved, none added or closed), and the
 * window size that tree is for; null for any other screen. The panels' own state (a view, a tab) may differ.
 */
export function presetShapeOf(ws: Workspace): { id: PresetId; size: ViewportClass } | null {
  if (!ws.root || ws.maximised) return null;
  const text = JSON.stringify(ws.root);
  for (const id of PRESET_IDS) {
    for (const size of VIEWPORT_CLASSES) if (JSON.stringify(presetWorkspace(id, size).root) === text) return { id, size };
  }
  return null;
}

/**
 * The built-in mode a screen is, by its tree alone (any window size's tree of it): the one whose dividers and panels nobody moved.
 * A screen that was stored without a name (or whose name was lost with a change of a panel's own state) is still that mode, and so is one with a
 * panel maximised for the moment: the tree under it is the mode's.
 */
export function presetOfWorkspace(ws: Workspace): PresetId | null {
  return presetShapeOf(ws.maximised ? { ...ws, maximised: undefined } : ws)?.id ?? null;
}

/**
 * A built-in mode that nobody rearranged, as it comes for a window of another size: the same panels with
 * the state they have, in that size's tree. Any other screen is given back as it is (its own shares are
 * the user's; the screen fits those by the panels' least rooms).
 */
export function refitPreset(ws: Workspace, size: ViewportClass): Workspace {
  const shape = presetShapeOf(ws);
  if (!shape || shape.size === size) return ws;
  const next = presetWorkspace(shape.id, size);
  const panels: Record<string, PanelState> = {};
  for (const id of Object.keys(next.panels)) panels[id] = ws.panels[id] ?? next.panels[id];
  return { ...next, panels };
}

/** The values a panel kind holds as its state, which the page sets from outside when a workspace is applied. */
export const STATE_KEYS: Record<PanelKind, readonly string[]> = {
  chart: ["layout", "flow", "tools"],
  dom: ["view", "quick", "strip"],
  order: [],
  positions: ["tab"],
  xray: ["view"],
  footprint: ["tools"],
  derivs: ["tools"],
  pulse: ["view"],
  rules: [],
  script: [],
  radar: [],
  pairs: [],
  guard: [],
  analytics: [],
  markets: [],
};

/**
 * A panel's name in its header and its tab: the kind's, with the number of a further chart ("Chart 2"). With the Experimental / Labs switch
 * off (`labs` false) the Script panel is the L2 Replay Lab alone and is named so (src/labs.ts).
 */
export function panelTitle(ws: Workspace, panelId: string, labs = true, modes = false): string {
  const kind = ws.panels[panelId]?.kind;
  if (!kind) return panelId;
  const number = /^chart-(\d+)$/.exec(panelId);
  return kind === "chart" && number ? `Chart ${number[1]}` : panelName(kind, labs, modes);
}

/** What two panels are called on the desk of modes (v1.3): the names their pages have in Review (src/deskShell.ts, REVIEW_PAGES). */
export const MODES_PANEL_NAMES = { analytics: "Results", replay: "Replay" } as const;

/**
 * A panel kind's name: in the Panels menu, the Add Panel list, the gallery, the search and the header of its window. With the Labs switch off the
 * Script panel is the L2 Replay Lab alone. On the desk of modes (`modes`) the same things are pages of Review and are called as there: a person
 * who read "Results" and "Replay" in Review finds the same two words in Panels.
 */
export function panelName(kind: PanelKind, labs = true, modes = false): string {
  if (kind === "script" && !labs) return modes ? MODES_PANEL_NAMES.replay : "Replay Lab";
  if (kind === "analytics" && modes) return MODES_PANEL_NAMES.analytics;
  return PANEL_TITLES[kind];
}

// what the page keeps outside the workspace and the panels show

/** The choices of the page that a panel's state mirrors: the charts' number and flow views, the DOM's view, the bottom panel's tab. */
export interface LiveValues {
  chartLayout?: string;
  chartFlow?: string;
  domView?: string;
  bottomTab?: string;
}

/** The workspace with the panels' state set from what the page holds now, for a layout that is saved. */
export function withLiveState(ws: Workspace, live: LiveValues): Workspace {
  if (!ws.root) return ws;
  let next = ws;
  for (const id of panelIds(ws)) {
    const kind = ws.panels[id].kind;
    if (kind === "chart" && id === "chart") next = patchPanel(next, id, { layout: live.chartLayout, flow: live.chartFlow });
    else if (kind === "dom") next = patchPanel(next, id, { view: live.domView });
    else if (kind === "positions") next = patchPanel(next, id, { tab: live.bottomTab });
  }
  return next;
}

/** What a workspace says of the page's choices: set when it is applied (a text that is not a choice of the page is left to the page to refuse). */
export function statesToApply(ws: Workspace): LiveValues {
  const out: LiveValues = {};
  for (const id of panelIds(ws)) {
    const entry = ws.panels[id];
    if (entry.kind === "chart" && id === "chart") {
      if (typeof entry.layout === "string") out.chartLayout = entry.layout;
      if (typeof entry.flow === "string") out.chartFlow = entry.flow;
    } else if (entry.kind === "dom" && typeof entry.view === "string") out.domView = entry.view;
    else if (entry.kind === "positions" && typeof entry.tab === "string") out.bottomTab = entry.tab;
  }
  return out;
}

/** How a built-in workspace is named on screen. */
export const PRESET_NAMES: Record<PresetId, string> = { clean: "Clean", scalper: "Scalper", orderflow: "Orderflow" };

export function presetOfName(name: string | null | undefined): PresetId | null {
  const wanted = (name ?? "").trim().toLowerCase();
  return PRESET_IDS.find((id) => id === wanted) ?? null;
}

/** The panel that shows what the bottom panel's tab shows: the page asked for that tab, the workspace opens its panel. */
export function kindForBottomTab(tab: string): PanelKind {
  switch (tab) {
    case "analytics":
      return "analytics";
    case "scripts":
      return "script";
    case "rules":
      return "rules";
    case "news":
      return "pulse";
    default:
      return "positions";
  }
}

/** The panel that is the main tab of the fixed page of that name. */
export function kindForMainTab(tab: string): PanelKind | null {
  switch (tab) {
    case "radar":
      return "radar";
    case "pairs":
      return "pairs";
    case "smart":
      return "order";
    case "guard":
      return "guard";
    default:
      return null;
  }
}

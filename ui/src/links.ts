// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Panel linking: every panel that follows a market carries a small chip, Blue, Lime, Amber, Violet or
// none. Panels with the same colour follow the same market: choosing one in a panel moves the others of
// that colour. Blue is the desk's own selection (what `POST /api/select` sets), so a page where every
// panel is Blue behaves exactly as the desk always did. A panel with no colour keeps its own market.
// This is the arithmetic and the words; the state kept in the page and the chip are in linkStore.ts and
// components/LinkChip.tsx. No DOM and no React in here, so it is tested on its own (tests/links.test.mjs).

export const LINK_COLORS = ["blue", "lime", "amber", "violet"] as const;
export type LinkColor = (typeof LINK_COLORS)[number];
export type LinkChoice = LinkColor | "none";
export const LINK_CHOICES: readonly LinkChoice[] = [...LINK_COLORS, "none"];

export const isLinkChoice = (value: unknown): value is LinkChoice => LINK_CHOICES.includes(value as LinkChoice);

export const LINK_LABEL: Record<LinkChoice, string> = { blue: "Blue", lime: "Lime", amber: "Amber", violet: "Violet", none: "No link" };

/** The panels that follow a market and carry a chip: the four charts of the dock, the order book card (its book, DOM, tape and X-Ray), the order entry and a pop-out window. */
export const LINK_PANELS = ["chart0", "chart1", "chart2", "chart3", "book", "entry", "pop"] as const;
export type LinkPanel = (typeof LINK_PANELS)[number];

export const PANEL_LABEL: Record<LinkPanel, string> = { chart0: "Chart 1", chart1: "Chart 2", chart2: "Chart 3", chart3: "Chart 4", book: "Order book", entry: "Order entry", pop: "This window" };

/**
 * What a panel is linked to until the user says otherwise: Blue for the panels that always followed the
 * selected market, none for the second to fourth chart (they always had a market of their own).
 */
export const DEFAULT_CHOICE: Record<LinkPanel, LinkChoice> = { chart0: "blue", chart1: "none", chart2: "none", chart3: "none", book: "blue", entry: "blue", pop: "blue" };

export interface LinkState {
  /** the chip of a panel; a panel that is not here has its default */
  choices: Partial<Record<LinkPanel, LinkChoice>>;
  /** the market of each colour but Blue (Blue's is the desk's selected market) */
  markets: Partial<Record<Exclude<LinkColor, "blue">, string>>;
  /** the market of a panel with no colour, where it has one of its own */
  own: Partial<Record<LinkPanel, string>>;
}

export const EMPTY_LINKS: LinkState = { choices: {}, markets: {}, own: {} };

/** The charts after the first keep the market they always had in the dock's own settings (the second chart's choice of market): a chip of none leaves it there. */
const CELL_PANELS: readonly LinkPanel[] = ["chart1", "chart2", "chart3"];
export const hasCell = (panel: LinkPanel): boolean => CELL_PANELS.includes(panel);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const MAX_COIN_CHARS = 40;
const okCoin = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= MAX_COIN_CHARS;

/** What the page stored: anything that is not understood is left out, never thrown. */
export function parseLinks(text: string): LinkState {
  try {
    const raw: unknown = JSON.parse(text || "{}");
    if (!isObject(raw)) return EMPTY_LINKS;
    const state: LinkState = { choices: {}, markets: {}, own: {} };
    if (isObject(raw.choices)) for (const panel of LINK_PANELS) if (isLinkChoice(raw.choices[panel])) state.choices[panel] = raw.choices[panel] as LinkChoice;
    if (isObject(raw.markets)) for (const color of ["lime", "amber", "violet"] as const) if (okCoin(raw.markets[color])) state.markets[color] = raw.markets[color] as string;
    if (isObject(raw.own)) for (const panel of LINK_PANELS) if (okCoin(raw.own[panel])) state.own[panel] = raw.own[panel] as string;
    return state;
  } catch {
    return EMPTY_LINKS;
  }
}

/** The state as it is stored: only what differs from the default. */
export function formatLinks(state: LinkState): string {
  const choices: LinkState["choices"] = {};
  for (const panel of LINK_PANELS) {
    const choice = state.choices[panel];
    if (choice !== undefined && choice !== DEFAULT_CHOICE[panel]) choices[panel] = choice;
  }
  const out: Partial<LinkState> = {};
  if (Object.keys(choices).length > 0) out.choices = choices;
  if (Object.keys(state.markets).length > 0) out.markets = state.markets;
  if (Object.keys(state.own).length > 0) out.own = state.own;
  return Object.keys(out).length === 0 ? "" : JSON.stringify(out);
}

export function choiceOf(state: LinkState, panel: LinkPanel): LinkChoice {
  return state.choices[panel] ?? DEFAULT_CHOICE[panel];
}

/**
 * The market a panel shows: Blue's is the desk's selection, another colour's is the market that colour
 * holds (the selection while it holds none), and a panel with no colour has its own (`null` when it
 * has none: the panel then has the way it always had, the second chart's choice of market).
 */
export function marketOf(state: LinkState, panel: LinkPanel, selected: string): string | null {
  const choice = choiceOf(state, panel);
  if (choice === "blue") return selected;
  if (choice === "none") return hasCell(panel) ? null : (state.own[panel] ?? selected);
  return state.markets[choice] ?? selected;
}

/**
 * The chip of a panel changed. Joining a colour that holds no market yet gives it the market the panel
 * showed, so nothing jumps; joining one that has a market moves the panel to it. Leaving for none keeps
 * the market the panel had as its own.
 */
export function withChoice(state: LinkState, panel: LinkPanel, choice: LinkChoice, shown: string): LinkState {
  const next: LinkState = { choices: { ...state.choices, [panel]: choice }, markets: { ...state.markets }, own: { ...state.own } };
  if (choice === "none") {
    if (!hasCell(panel) && okCoin(shown)) next.own[panel] = shown;
  } else if (choice !== "blue" && next.markets[choice] === undefined && okCoin(shown)) {
    next.markets[choice] = shown;
  }
  return next;
}

/** What choosing a market in a panel does. */
export type Chosen = { to: "desk"; coin: string; state: LinkState } | { to: "group"; color: Exclude<LinkColor, "blue">; coin: string; state: LinkState } | { to: "own"; coin: string; state: LinkState };

/**
 * A market chosen in a panel: for Blue the desk selects it (every Blue panel follows), for another colour
 * the colour's market moves (every panel of the colour follows), for a panel with no colour only that
 * panel changes.
 */
export function choose(state: LinkState, panel: LinkPanel, coin: string): Chosen {
  const choice = choiceOf(state, panel);
  if (choice === "blue") return { to: "desk", coin, state };
  if (choice === "none") return { to: "own", coin, state: hasCell(panel) ? state : { ...state, own: { ...state.own, [panel]: coin } } };
  return { to: "group", color: choice, coin, state: { ...state, markets: { ...state.markets, [choice]: coin } } };
}

// the other windows of the desk

/** The channel the windows of one desk talk on: the port is in its name, so two desks on one machine never mix. */
export function channelName(port: string): string {
  return `kerf-links-${port || "default"}`;
}

export type LinkMessage = { kind: "market"; color: Exclude<LinkColor, "blue">; coin: string } | { kind: "hello" } | { kind: "markets"; markets: LinkState["markets"] };

/** A message heard on the channel, or null when it is none of ours. */
export function readMessage(raw: unknown): LinkMessage | null {
  if (!isObject(raw)) return null;
  if (raw.kind === "hello") return { kind: "hello" };
  if (raw.kind === "market" && (raw.color === "lime" || raw.color === "amber" || raw.color === "violet") && okCoin(raw.coin)) return { kind: "market", color: raw.color, coin: raw.coin };
  if (raw.kind === "markets" && isObject(raw.markets)) {
    const markets: LinkState["markets"] = {};
    for (const color of ["lime", "amber", "violet"] as const) if (okCoin(raw.markets[color])) markets[color] = raw.markets[color] as string;
    return { kind: "markets", markets };
  }
  return null;
}

/** A market another window moved a colour to: this window's colour follows. */
export function applyMessage(state: LinkState, message: LinkMessage): LinkState {
  if (message.kind === "market") return { ...state, markets: { ...state.markets, [message.color]: message.coin } };
  if (message.kind === "markets") return { ...state, markets: { ...state.markets, ...message.markets } };
  return state;
}

/** The tooltip of a chip. */
export function chipTitle(panel: LinkPanel, choice: LinkChoice, coinName: string): string {
  const what = PANEL_LABEL[panel];
  if (choice === "none") return `${what}: no link, it keeps its own market (${coinName}). Click to link it.`;
  if (choice === "blue") return `${what}: Blue, it follows the market selected in the list and on the desk (${coinName}). Click to change.`;
  return `${what}: ${LINK_LABEL[choice]}, it follows every ${LINK_LABEL[choice]} panel (${coinName}). Click to change.`;
}

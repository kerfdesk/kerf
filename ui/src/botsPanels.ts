// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The three panels of the BOTS screen (v1.3.1): the list of the bots, the chosen bot's card and the log under the list. Each can be hidden
// and brought back, taken to the whole screen and back; the neighbours take the room of a hidden one and the last panel on the screen cannot
// be hidden. What is kept in this browser is which are hidden and the tab of the log. The log itself is made here too, from what the desk
// sends of each bot: the core keeps no journal of all bots, so the rows are the bots' own journals, events and flow, merged by time.
// Pure: tests/v131-bots-panels.test.mjs.

import { deskClock } from "./deskTime.ts";
import type { BotRow } from "./botsDesk";
import { journalLines, type Ink, type Look } from "./botsLook.ts";

export type BotsPanel = "list" | "card" | "log";
export const BOTS_PANELS: readonly BotsPanel[] = ["list", "card", "log"];

/** The name of a panel as the screen says it: in the Panels menu, in a tooltip and in "… panel hidden". */
export const PANEL_NAME: Record<BotsPanel, string> = { list: "Bots", card: "Bot card", log: "Activity" };

export type LogTab = "activity" | "flight" | "refused";
export const LOG_TABS: readonly LogTab[] = ["activity", "flight", "refused"];

export interface PanelsState {
  hidden: BotsPanel[];
  /** the panel that has the whole screen now; never kept: a new start shows the desk as it was arranged */
  full: BotsPanel | null;
  tab: LogTab;
}

export const PANELS_START: PanelsState = { hidden: [], full: null, tab: "activity" };
export const PANELS_KEY = "kerf.bots.panels";

const isPanel = (v: unknown): v is BotsPanel => BOTS_PANELS.includes(v as BotsPanel);

/** What was kept, read with care: an unknown name is dropped, and a record that hides every panel shows them all. */
export function readPanels(raw: string | null | undefined): PanelsState {
  if (!raw) return PANELS_START;
  try {
    const kept = JSON.parse(raw) as { hidden?: unknown; tab?: unknown } | null;
    const hidden = Array.isArray(kept?.hidden) ? [...new Set(kept.hidden.filter(isPanel))] : [];
    const tab = LOG_TABS.includes(kept?.tab as LogTab) ? (kept!.tab as LogTab) : "activity";
    return { hidden: hidden.length >= BOTS_PANELS.length ? [] : hidden, full: null, tab };
  } catch {
    return PANELS_START;
  }
}

export const keepPanels = (state: PanelsState): string => JSON.stringify({ hidden: state.hidden, tab: state.tab });

/** The panels on the screen, in their order. */
export const shownPanels = (state: PanelsState): BotsPanel[] => BOTS_PANELS.filter((p) => !state.hidden.includes(p));

/** Why a panel cannot be hidden now; null: it can. */
export function hideRefusal(state: PanelsState, panel: BotsPanel): string | null {
  const shown = shownPanels(state);
  return shown.length === 1 && shown[0] === panel ? "The last panel on the screen stays" : null;
}

export function hidePanel(state: PanelsState, panel: BotsPanel): PanelsState {
  if (state.hidden.includes(panel) || hideRefusal(state, panel)) return state;
  return { ...state, hidden: [...state.hidden, panel], full: state.full === panel ? null : state.full };
}

export function showPanel(state: PanelsState, panel: BotsPanel): PanelsState {
  return state.hidden.includes(panel) ? { ...state, hidden: state.hidden.filter((p) => p !== panel) } : state;
}

/** The whole screen for one panel, and back (a double click on its head, its button, Esc). */
export function toggleFull(state: PanelsState, panel: BotsPanel): PanelsState {
  return { ...state, full: state.full === panel ? null : panel };
}

/** Every panel back where it stands, none on the whole screen. */
export const resetPanels = (state: PanelsState): PanelsState => ({ ...state, hidden: [], full: null });

/** The line at the foot after a panel was hidden: "hidden", never "closed" (a position is closed, a panel is hidden). */
export const hiddenNote = (panel: BotsPanel): string => `${PANEL_NAME[panel]} panel hidden`;

// ---------------------------------------------------------------- the log

export interface ActivityRow {
  at: number;
  /** the bot it is about */
  id: number;
  bot: string;
  ink: Ink;
  what: string;
  detail: string;
  /** the price of an order or a fill as the desk wrote it; empty when the line has none */
  price: string;
  refusal: boolean;
  /** an order the bot sent, or a cancel and what became of it: a quoting bot does that every few seconds */
  sent: boolean;
  /** the line as the desk wrote it, for Copy */
  raw: string;
}

/**
 * What Activity shows (newcomer 23.12: with a quoting bot the log was "order sent" and "cancel sent" every three seconds, and the fills
 * were lost among them). "fills": what became of the orders and what was held back: fills, refusals, the exchange's rejections and the
 * desk's events. "all": the orders the bots sent and their cancels, confirmed or late, as well. The first is where a new browser starts.
 */
export type ActivityLines = "fills" | "all";
export const LINES_KEY = "kerf.bots.activity";
export const LINES_NAME: Record<ActivityLines, string> = { fills: "Fills and refusals", all: "Everything" };
export const readLines = (raw: string | null | undefined): ActivityLines => (raw === "all" ? "all" : "fills");

/** The rows of the choice, and how many the choice leaves out. */
export function shownActivity(rows: readonly ActivityRow[], lines: ActivityLines): { rows: ActivityRow[]; hidden: number } {
  if (lines === "all") return { rows: [...rows], hidden: 0 };
  const kept = rows.filter((r) => !r.sent);
  return { rows: kept, hidden: rows.length - kept.length };
}

/** "41 orders and cancels are not shown", the words of the count beside the choice. */
export const hiddenLines = (n: number): string => `${n} ${n === 1 ? "order or cancel" : "orders and cancels"} not shown`;

const priceOf = (raw: string): string => {
  if (!raw.startsWith("{")) return "";
  try {
    const px = (JSON.parse(raw) as { px?: unknown }).px;
    return typeof px === "string" || typeof px === "number" ? String(px) : "";
  } catch {
    return "";
  }
};

/**
 * What the bots did, newest first: each bot's journal in human lines (src/botsLook.ts journalLines), with the bot's name. The routine
 * requests the door ignored are left out of the common log (they stay in the bot's own journal, folded).
 */
export function activityRows(rows: readonly BotRow[], look: Look, limit = 200): ActivityRow[] {
  const out: ActivityRow[] = [];
  for (const row of rows)
    for (const line of journalLines(row, look)) {
      if (line.routine) continue;
      // what KERF did not send: the refusal of a limit, and the order Pause all held back
      const refusal = /^✕ (refused|stopped by Pause all)/.test(line.title);
      out.push({
        at: line.at,
        id: row.id,
        bot: row.name,
        ink: line.ink,
        // the price has a column of its own: "0.12 @ 3120.5" reads "0.12" here
        what: line.title,
        detail: line.sub.replace(/\s*@ \S+$/, ""),
        price: priceOf(line.raw),
        refusal,
        sent: line.sent === true,
        raw: `${row.name} ${line.raw}`,
      });
    }
  return out.sort((a, b) => b.at - a.at || a.id - b.id).slice(0, limit);
}

/** The refusals alone: what KERF did not send, with the rule and the server's words. */
export const refusedRows = (rows: readonly ActivityRow[]): ActivityRow[] => rows.filter((r) => r.refusal);

/** How many orders of the bots rest on the book now. */
export const restingOrders = (rows: readonly BotRow[]): number => rows.reduce((sum, r) => sum + (r.state?.orders?.length ?? r.state?.open_orders ?? 0), 0);

/** "01:58:41", by the desk's clock (Local or UTC, src/deskTime.ts). */
export const clock = (at: number): string => deskClock(at);

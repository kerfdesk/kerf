// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The BOTS chip's side of the page: what the core says of the tasks local programs started through the automation API
// (`{"t": "bots"}`, pushed when it changes), and the words the chip, its list and the palette use. Nothing here asks the
// desk for a number of its own: progress, fills and the engine's reason are the core's.
//
// The chip is there only while there is something to say: a task the API started (working or just finished), PAUSE BOTS
// held, or the API on in a headless engine (the desk shows nothing then, and the chip is the page's way to see what the
// bots do). A desk nobody automates never shows it.

import { pxText } from "./format.ts";
import { plainWords } from "./plainWords.ts";

export type BotState = "working" | "paused" | "done" | "canceled" | "failed";

/** One task the API started, as `bots.tasks` lists it (the same fields as `GET /api/ext/v1/intents/{id}`, without the engine's last words). */
export interface BotTask {
  task_id: number;
  /** the desk's id of an intent (`int-3`); null for a task of the older routes (`/signals`, `/tasks/*`) */
  intent_id: string | null;
  /** the bot's own id for it */
  client_id: string | null;
  intent: string;
  kind: string;
  coin: string;
  side: "buy" | "sell";
  state: BotState;
  phase: string | null;
  /** 0 to 1 */
  progress: number;
  size: string | null;
  size_usd: number | null;
  filled_sz: string | null;
  filled_usd: number;
  avg_px: number | null;
  fees: { total_usd: number; exchange_usd: number; builder_usd: number; fills: number; maker_fills: number };
  reduce_only: boolean;
  reason: string;
  label: string;
  source: string | null;
  started_ms: number;
  finished_ms: number | null;
}

/** Why PAUSE BOTS is on (v1.2.2): `requested`, `startup_check`, `kill_switch` or `agent_gone`, and the same in words. */
export interface BotsPause {
  reason: string;
  text: string;
  since_ms: number | null;
}

export interface BotsView {
  /** the automation API answers (kerf.toml, Setup, or `--api`) */
  api_on: boolean;
  /** PAUSE BOTS holds it */
  paused: boolean;
  /** why it holds it; null while the bots run, and from a core before 1.2.2 */
  pause: BotsPause | null;
  /** the desk shows nothing of its own (`--headless`): a page attached to it */
  headless: boolean;
  working: number;
  tasks: BotTask[];
}

/** What a push of the core says, as a view; a field an older core lacks is its quiet value. */
export function parseBots(message: Record<string, unknown>): BotsView {
  const tasks = Array.isArray(message.tasks) ? (message.tasks as BotTask[]) : [];
  return {
    api_on: message.api_on === true,
    paused: message.paused === true,
    pause: message.paused === true ? readPause(message.pause) : null,
    headless: message.headless === true,
    working: typeof message.working === "number" ? message.working : tasks.filter(isActive).length,
    tasks,
  };
}

/** `bots.pause` as the page reads it: the reason with its words, or null for anything else. */
function readPause(value: unknown): BotsPause | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.reason !== "string" || typeof raw.text !== "string" || raw.text === "") return null;
  return { reason: raw.reason, text: raw.text, since_ms: typeof raw.since_ms === "number" && Number.isFinite(raw.since_ms) ? raw.since_ms : null };
}

/** What switched PAUSE BOTS on, as the short name of the reason. */
const PAUSE_NAMES: Record<string, string> = {
  requested: "asked for",
  startup_check: "start-up check",
  kill_switch: "kill switch",
  agent_gone: "agent wallet refused",
};

/**
 * Why the bots are held, for the line beside RESUME BOTS: the short name of the reason and the core's own sentence. Null while they run and
 * when the core gave no reason (a core before 1.2.2): the line is not shown then.
 */
export function pauseWhy(view: Pick<BotsView, "paused" | "pause">): { name: string; text: string } | null {
  if (!view.paused || !view.pause) return null;
  return { name: PAUSE_NAMES[view.pause.reason] ?? view.pause.reason, text: plainWords(view.pause.text) };
}

/** A task that still works (it quotes, or PAUSE BOTS holds it). */
export function isActive(task: Pick<BotTask, "state">): boolean {
  return task.state === "working" || task.state === "paused";
}

/** Whether the chip is in the bar: something to say, or the API on in a desk that shows nothing. */
export function botsShown(view: BotsView | null): boolean {
  if (!view) return false;
  return view.tasks.length > 0 || view.paused || (view.api_on && view.headless);
}

/** What the command palette needs of the bots: PAUSE BOTS is listed while the chip is in the bar. */
export function botsPalette(view: BotsView | null): { paused: boolean; working: number } | null {
  if (!view || !botsShown(view)) return null;
  return { paused: view.paused, working: view.tasks.filter(isActive).length };
}

export interface BotsChipInfo {
  label: string;
  short: string;
  title: string;
  tone: "calm" | "amber";
}

/** The chip's words; `null` while it is not in the bar. */
export function botsChip(view: BotsView | null): BotsChipInfo | null {
  if (!view || !botsShown(view)) return null;
  const working = view.tasks.filter(isActive).length;
  const tasks = working === 1 ? "1 task" : `${working} tasks`;
  if (view.paused) {
    return {
      label: "BOTS PAUSED",
      short: "PAUSED",
      title: `Your bots are paused: ${tasks} stopped quoting (resting orders pulled; positions and exchange stops stay), and new intents are refused.${view.pause ? ` Why: ${plainWords(view.pause.text)}.` : ""} Click to resume or to see them.`,
      tone: "amber",
    };
  }
  const where = view.headless ? "The desk runs headless, and " : "";
  return {
    label: working > 0 ? `BOTS ${working}` : "BOTS",
    short: working > 0 ? `BOTS ${working}` : "BOTS",
    title:
      working > 0
        ? `${where}${tasks} started through the local automation API ${working === 1 ? "is" : "are"} working. Click to see them, pause them or flatten.`
        : `${where}the local automation API is on; no task of a bot is working. Click to see what they did, or to pause them.`,
    tone: "calm",
  };
}

const INTENT_NAMES: Record<string, string> = {
  smart_maker: "Smart Maker",
  chase_exit: "Chase Exit",
  scaled_ladder: "Scaled Ladder",
  twap: "TWAP",
  split: "Split",
  pair: "Pair",
};

/** An intent in the words of the page's own forms. */
export function intentName(intent: string): string {
  return INTENT_NAMES[intent] ?? intent;
}

const STATE_WORDS: Record<BotState, string> = {
  working: "working",
  paused: "held",
  done: "done",
  canceled: "canceled",
  failed: "failed",
};

export function stateWord(state: BotState): string {
  return STATE_WORDS[state] ?? state;
}

/** What a row of the list says in one line (the market, the side, how far it got) and the title that gives the rest. */
export function taskRow(task: BotTask): { name: string; market: string; progress: string; filled: string; title: string; client: string } {
  const percent = `${Math.round(Math.max(0, Math.min(1, task.progress)) * 100)}%`;
  const filled = task.filled_usd > 0 ? `$${task.filled_usd.toFixed(task.filled_usd < 100 ? 2 : 0)}` : "-";
  const lines = [task.label, `state: ${stateWord(task.state)}${task.phase ? ` (${task.phase})` : ""}`];
  if (task.avg_px !== null) lines.push(`average price ${pxText(task.avg_px)}`);
  if (task.fees.fills > 0) lines.push(`fees $${task.fees.total_usd.toFixed(4)} in ${task.fees.fills} fill${task.fees.fills === 1 ? "" : "s"}`);
  if (task.reason) lines.push(task.reason);
  return {
    name: intentName(task.intent),
    market: `${task.coin} ${task.side === "buy" ? "BUY" : "SELL"}`,
    progress: percent,
    filled,
    title: lines.join("\n"),
    client: task.client_id ?? task.source ?? `#${task.task_id}`,
  };
}

/** The panel's top line: what the bots are doing, or why they are not. */
export function botsSummary(view: BotsView): string {
  const working = view.tasks.filter(isActive).length;
  if (view.paused) return "PAUSED: new intents are refused and the working tasks hold their quotes. Positions and exchange stops stay.";
  if (working > 0) return `${working === 1 ? "1 task is" : `${working} tasks are`} working. Intents of a bot take the same path as your own clicks: the fee, the rate guard, the stale-data guard, the HIP-3 Guard and the order cap all apply.`;
  return view.api_on ? "The automation API is on. No task of a bot is working." : "No task of a bot is listed.";
}

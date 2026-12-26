// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What toasts and mode notes say where they name a market or the execution mode: a spot pair by
// its name (HYPE/USDC), never by its coin (@107), and PAPER or LIVE only once the engine has said
// which. No DOM and no React in here, so it is tested on its own (tests/notices.test.mjs).

// with its extension, so node --test loads this module as it is
import { rankOfAlert } from "./topTraders.ts";
import { nameOf } from "./carry.ts";
import { explain } from "./errors.ts";
import { alertCode } from "./plainWords.ts";
import { fmtClock, fmtSizeUsd, fmtTime, pxText } from "./format.ts";
import type { ToastTone } from "./toast";
import type { Alert, ExecMode, Hello, Market, Network } from "./types";

type Markets = ReadonlyMap<string, Pick<Market, "name">>;

/**
 * An engine alert as a toast: its text, its tone, and a caption with the level, the market and the
 * time. An alert that quotes a refusal of the exchange gets the hint for it, like every error.
 */
export function alertToast(alert: Pick<Alert, "level" | "coin" | "message" | "t_ms" | "sound">, markets: Markets): { text: string; tone: ToastTone; title: string } {
  const tone: ToastTone = alert.level === "critical" ? "error" : alert.sound === "signal" ? "signal" : "info";
  // the signal sound is an extension radar rule's, and an X-Ray account whose "Alert on Next Trade" fired ("0xab..cd (label) just traded: BUY ...")
  // a change of position of a top trader ("#3 BobbyBigSize opened LONG BTC 12.4 at 47,100", src/topTraders.ts `rankOfAlert`) is an X-Ray alert too, with or without the signal
  const level = alert.level === "critical" ? "Alert" : rankOfAlert(alert.message) !== null ? "Top traders" : alert.sound === "signal" ? (/ just traded: /.test(alert.message) ? "X-Ray" : "Extension rule") : "Notice";
  const market = alert.coin ? ` · ${nameOf(alert.coin, markets)}` : "";
  // the core's code of the alarm stays in the caption: the words are for the person, the code for a report of the trouble
  const code = alertCode(alert.message);
  return { text: explain(alert.message), tone, title: `${level}${market} · ${fmtTime(alert.t_ms).slice(0, 8)}${code ? ` · ${code}` : ""}` };
}

/** The caption of a hotkey's toast: the key, and whether the order it sends is real. */
export function hotkeyTitle(keys: string, mode: ExecMode | null | undefined): string {
  return `Hotkey · ${keys}${mode === "live" ? " · Live" : mode === "paper" ? " · paper" : ""}`;
}

/** What Shift+X and the Cancel-orders-on-this-market key say when they fire on a market. */
export function hotkeyNotice(action: "close_half" | "cancel_market", coin: string, markets: Markets, at: string): string {
  const name = nameOf(coin, markets);
  return action === "close_half" ? `${name}: closing 50% as a maker, reduce-only · ${at}` : `${name}: canceling KERF's working orders · ${at}`;
}

/** What "Cancel yours" at a price did; an order that belonged to a task ended the task, and the task is named. */
export function canceledAt(done: { canceled: number; stopped?: string[] }, px: string): string {
  return [`canceled ${done.canceled} at ${pxText(px)}`, ...new Set(done.stopped ?? [])].join(" · ");
}

/** What the Cancel-orders-on-this-market key did on a market. */
export function cancelMarketDone(coin: string, markets: Markets, done: { engines: number; orders: number }): string {
  return `${nameOf(coin, markets)}: ${done.engines} engine${done.engines === 1 ? "" : "s"} stopped, ${done.orders} order${done.orders === 1 ? "" : "s"} canceled · exchange stops stay`;
}

/** The Paper Demo's start, on the market it runs on. */
export function demoStarted(started: { id: number; coin: string; usd: number }, markets: Markets): string {
  return `Paper Demo started: Smart Maker #${started.id} Buy ${fmtSizeUsd(started.usd)} ${nameOf(started.coin, markets)}, one tick inside the spread - watch the book, the savings and the +5 s / +30 s markouts`;
}

/** A 1-click order placed from the book. */
export function oneClickPlaced(isBuy: boolean, usd: number, coin: string, markets: Markets, px: string): string {
  return `1-click: ${isBuy ? "Buy" : "Sell"} ${fmtSizeUsd(usd)} ${nameOf(coin, markets)} post-only @ ${px} placed`;
}

/**
 * The line under an order button. `sandbox`: the website's sandbox, where the market is simulated
 * too, and which says so once, in the bar's chip (header/ConnectionStatus.tsx; in a pop-out, PopLiveChip):
 * no line under a button repeats it. The PAPER line never holds the word "live": the two must not read
 * alike at a glance. LIVE has no line: the header's LIVE chip is the one calm, permanent statement of it,
 * and a caption under every button of every form would only repeat it (and nag).
 */
export function execNote(paper: boolean, sandbox = false, _network?: Network | null): string {
  if (sandbox) return "";
  if (paper) return "Paper: fills on real market data";
  return "";
}

/**
 * The line under the ticket's button until the session has its first order: what pressing it does. Only a PAPER desk says it (a LIVE desk's
 * first order is real: nothing here would be true of it, so it has no such line), and the sandbox has its own chip. `orders` is the number of
 * rows of the desk's execution log (null until the desk has said); a log with anything in it is a desk that has been used.
 */
export function firstOrderHint(paper: boolean, sandbox: boolean, orders: number | null): string {
  if (!paper || sandbox || orders !== 0) return "";
  return "Press the button: a Paper order, nothing is sent.";
}

/**
 * What the sandbox's chip says on hover: the one place a sandbox screen says it is one. It sits in the bar of the desk
 * (header/ConnectionStatus.tsx) and, where a window has no bar, in the pop-out's header (DeskChrome.tsx PopLiveChip).
 */
export const SANDBOX_CHIP_TITLE = "Sandbox: the market, the order book, the fills and the feed are simulated in this page. No exchange stream is connected, so there is no network and no ping to show.";

/** The line under the paper demo button. */
export function demoNote(sandbox = false): string {
  return sandbox ? "simulated market, simulated fills · nothing is sent" : "simulated on real market data · nothing is sent";
}

/**
 * The strip under the header that says where simulated orders go; `null` until the engine has
 * said, and `null` in LIVE: a LIVE desk has no strip (the header's LIVE chip says it, calmly, all
 * the time), only the useful PAPER one. The sandbox has none either: its chip in the bar (in a
 * pop-out, PopLiveChip) says it once on every screen, and a strip under it said it again. The strip
 * is drawn in capitals, so the PAPER text holds neither "live" nor "orders".
 */
export function modeBanner(hello: Pick<Hello, "exec_mode" | "network" | "sandbox"> | null | undefined): { kind: "paper"; text: string } | null {
  if (!hello) return null;
  if (hello.sandbox) return null;
  if (hello.exec_mode === "live") return null;
  return { kind: "paper", text: `Paper on ${hello.network} market data - simulated fills, nothing is sent to the exchange` };
}

/**
 * What the header's network and mode switches show. Until the engine has said which network and
 * mode it runs (it may have been started LIVE), no segment is lit and neither switch can be used.
 */
export function sessionSwitches(hello: Pick<Hello, "network" | "exec_mode"> | null | undefined): { network: Network | null; mode: ExecMode | null; ready: boolean } {
  return hello ? { network: hello.network, mode: hello.exec_mode, ready: true } : { network: null, mode: null, ready: false };
}

/**
 * The one over-fill a live Smart Maker can still make: an order that fills in the instant before
 * a `batchModify` re-price lands (the exchange gives the moved order the size the request named).
 * KERF re-prices with cancel + replace wherever a fill could be on its way, so what is left is
 * bounded by one order.
 */
export const REPRICE_OVERFILL_NOTE =
  "Live, an order that fills in the instant before a re-price lands can over-fill the task by less than one order: at most one iceberg slice, or the whole remaining size without one. KERF moves an order in place (batchModify) only while it chases a market moving away from it; at the touch, when the book moves toward it or after an unexplained trade at its price it cancels and places again. Strict Zero-Overfill (below) removes this.";

/** What the Strict Zero-Overfill switch does, for its tooltip. */
export const STRICT_OVERFILL_NOTE =
  "Strict Zero-Overfill: an order is moved in place (batchModify) only when even a full fill of it could not over-fill the task (an iceberg slice with room behind it). Every other re-price cancels, waits for the exchange's final status of the order and places the rest, sized on what it filled. A final status that is late keeps what the order had left counted as filled until it arrives. Slower to follow a moving market: two requests and a wait per re-price.";

/** What the order's Anti-Snipe Shield switch does, for its tooltip. */
export const SHIELD_NOTE =
  "Anti-Snipe Shield: pulls the resting order back when the flow turns against it - the depth on its side of the book drops, the book tilts against it or the oracle price moves through it - and quotes again once that has passed. A retreat costs queue position, never a taker fee. Off: the order stays at the touch through such bursts.";

/** What Reduce only does, for the tooltip of its switch. */
export const REDUCE_ONLY_NOTE =
  "Reduce only: the order can only shrink the position on this market. It never opens a position and never flips one; the exchange refuses it when there is nothing to reduce. No exchange stop and no split go with it.";

/** What each close mode of a pair does, for the tooltips of the switch. */
export const CLOSE_MODE_NOTE = {
  maker: "Maker close: the passive leg is worked out with post-only orders (Anti-Snipe on) and the hedge leg follows every fill with IOC orders. What is left after 20 s is closed as a taker. Cheaper, slower.",
  taker: "Taker close: both legs are closed at once with IOC orders. Pays the taker fee and the spread on both legs; a stop loss always closes this way.",
} as const;

/** What the Funding Guard of a pair does, for the tooltip of its switch. */
export const FUNDING_GUARD_NOTE =
  "Funding Guard: when the pair's net funding stays below Min net APR for the whole Sustain time, the pair closes by itself (maker close, taker fallback). A shorter dip closes nothing: once the funding is back above the threshold the count starts again.";

/** What 1-CLICK does, for the tooltip of its switch while it is locked. */
export const ONE_CLICK_NOTE =
  "1-click trading is locked. Unlocked, a left click on a price in the book posts a post-only order of the size next to this switch at that price, with no confirmation, and a right click cancels yours at that price. It locks again at every start of KERF.";

/** How a Smart Maker moves its orders, as its card shows it. */
export function repriceLabel(chase: { reprice_mode: "modify" | "cancel_replace"; zero_overfill?: boolean }): string {
  if (chase.zero_overfill) return "strict";
  return chase.reprice_mode === "modify" ? "modify" : "cxl+new";
}

/**
 * The dead man's switch chip: the user's choice first (`DMS OFF` whatever the exchange said
 * earlier in the session), then what the exchange made of it.
 */
export function dmsLabel(dms: { enabled?: boolean; armed: boolean; error: string | null; unavailable: string | null; held_for_stop: boolean }): string {
  const enabled = dms.enabled ?? true;
  if (!enabled) return "DMS off";
  if (dms.unavailable) return "DMS: >=$1M vol";
  if (dms.error) return "DMS error";
  if (dms.held_for_stop) return "DMS: held for SL";
  return dms.armed ? "DMS armed" : "DMS on";
}

/** The label on a crowded bar: the state that is fine ("ARMED", "ON") is the dot and "DMS" alone; one that says something is wrong keeps its words. */
export function dmsShortLabel(dms: { enabled?: boolean; armed: boolean; error: string | null; unavailable: string | null; held_for_stop: boolean }): string {
  const label = dmsLabel(dms);
  return label === "DMS armed" || label === "DMS on" ? "DMS" : label;
}

/** What Hyperliquid asks of an account before it accepts the exchange-side switch. */
export const DMS_REQUIREMENT = "requires >= $1M cumulative volume on exchange";

/**
 * The sentence every dead man's switch text carries. The core sends its own wording in
 * `state.dms.requirement` (the phrase above, or a sentence of its own); it wins when present.
 */
export function dmsRequirementText(requirement?: string | null): string {
  const text = (requirement ?? "").trim().replace(/\.+$/, "") || DMS_REQUIREMENT;
  return /^requires\b/i.test(text) ? `The exchange-side switch (scheduleCancel) ${text}.` : `${text}.`;
}

/** The last paragraph of the switch's confirmation: when it stays off, and Hyperliquid's own condition. */
export function dmsConfirmNote(requirement?: string | null): string {
  return `The switch stays off while an exchange stop is managed. ${dmsRequirementText(requirement)}`;
}

/**
 * The Iceberg slice field's hint: the minimum it is shown as, or on a live desk what a slice caps
 * (nothing in Strict Zero-Overfill, which leaves no re-price over-fill to cap).
 */
export function sliceHint(slice: string, live: boolean, minUsd: number, strict = false): string | undefined {
  const usd = Number(slice);
  if (usd > 0 && usd < minUsd) return `shown as $${minUsd} (min)`;
  if (!(usd > 0) && live && !strict) return "caps a re-price over-fill";
  return undefined;
}

/** What a script's alert says when its condition held on the bar that just closed: the alert, the script, the market and the bar. */
export function scriptAlertText(alertName: string, script: string, market: string, interval: string, barMs: number): string {
  return `${script}: ${alertName} · ${market} ${interval} · bar ${fmtClock(barMs).slice(0, 5)}`;
}

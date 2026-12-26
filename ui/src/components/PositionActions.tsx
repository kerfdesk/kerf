// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the positions table adds to a close: Reverse (a button on the row, a switch for the stop, the
// confirmation and the result toast), and the bulk actions (Close losers, Close winners, Trim) with
// their confirmation and the core's answer. The command palette and the Reverse Position hotkey (no default key since v1.2.0) ask for both
// from outside, through `requestReverse` and `requestBulk`.

import { headTool } from "./trading/headKit";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { nameOf } from "../carry";
import { bulkBody, bulkLabel, bulkNothing, bulkPreview, bulkSentence, bulkSummary, BULK_CHOICES, type BulkChoice } from "../bulk";
import { CHASE_EXIT_NOTE, chaseCloseAsk, chaseCloseBody, chaseCloseToast, chaseExitAsk, chaseExitBody, chaseExitProblem, chaseExitToast, chaseExitWorking, chaseFallbackNote, closeAsk, closeBody, closeShare, closeShares, closeToast, DEFAULT_ESCALATE_BPS, escalationProblem, MAX_ESCALATE_BPS, MIN_ESCALATE_BPS, parseShare, sharePercent } from "../closing";
import { cx, fmtFixed, fmtPnlUsd, pnlTone } from "../format";
import { hideAmount } from "../shareMode";
import { createCell, createPref } from "../prefs";
import { percentOf, quickClosePref, quickCloseRequest, quickWayLabel, quickWayTitle, type QuickWay } from "../quickClose";
import { REVERSE_NOTE, newlyFinished, reverseBody, reverseNeedsConfirm, reverseProgress, reverseToast, reverseWorking } from "../reverse";
import { getSnapshot, post, useStore } from "../store";
import { repeatedOrder, slippedClose } from "../pressGuard";
import { orderToast, toast, toastError } from "../toast";
import type { BulkAnswer, ChaseCloseAnswer, Position } from "../types";
import { Check } from "./Check";
import { ConfirmDialog, ExecNote, Modal, Segmented } from "./ui";

// close a position by a share

export const ESCALATE_KEY = "kerf.chaseEscalateBps";

/**
 * The fallback of Chase Exit, off at every start of the page's first run: on, the Chase Exit button starts a passive close that
 * escalates (the core's chase close) instead of one that never goes to market. Its threshold, in bps, is kept with it.
 */
const fallbackPref = createPref<"on" | "off">("kerf.chaseFallback", "off", (value): value is "on" | "off" => value === "on" || value === "off");
const escalatePref = createPref<string>(ESCALATE_KEY, String(DEFAULT_ESCALATE_BPS), (value): value is string => value.length <= 12);

// the share buttons: 25 / 50 / 75 / 100 % at market, the passive Chase Exit and its fallback

/** The share chosen last: Chase Exit starts with it (the whole position until one is chosen). */
const lastShare = createCell<number>(1);

/** A close that asks first (1-click is locked): which one, and the button that asked, so only that button shows the dialog. */
interface CloseRequest {
  coin: string;
  fraction: number;
  /** `chase`: Chase Exit, never at market; `chase_ioc`: its fallback on, a passive close that escalates to a reduce-only IOC */
  kind: "close" | "chase" | "chase_ioc";
  owner: string;
}
export const closeAsked = createCell<CloseRequest | null>(null);

/** A share of the position at market: a reduce-only IOC. Rejects with the core's refusal. */
async function sendClose(coin: string, fraction: number): Promise<void> {
  const answer = await post<{ size?: string; id?: number }>("/api/positions/close", closeBody(coin, fraction));
  orderToast(closeToast(nameOf(coin, getSnapshot().marketByCoin), sharePercent(fraction), answer.size ?? ""));
}

/** A share of the position closed by a reduce-only Smart Maker that follows the touch and never goes to market. Rejects with the core's refusal. */
async function sendChaseExit(coin: string, fraction: number): Promise<void> {
  const answer = await post<{ id: number; size: string; side: string }>("/api/positions/chase-exit", chaseExitBody(coin, fraction));
  orderToast(chaseExitToast(nameOf(coin, getSnapshot().marketByCoin), sharePercent(fraction), answer));
}

/** A share closed passively with the fallback: a reduce-only Smart Maker that follows the touch, and a reduce-only IOC for what is left once the book has run `escalate` bps against the position. Rejects with the core's refusal. */
async function sendChaseClose(coin: string, fraction: number, escalate: string): Promise<void> {
  const answer = await post<ChaseCloseAnswer>("/api/positions/chase-close", chaseCloseBody(coin, fraction, escalate));
  orderToast(chaseCloseToast(nameOf(coin, getSnapshot().marketByCoin), sharePercent(fraction), answer));
}

/**
 * A quick 25% or 50% close (the chart's position buttons): a Chase Exit or a market reduce-only IOC, as the switch next to +IOC says.
 * It asks first, as every close does, unless 1-click is unlocked; `owner` is the component that shows the dialog.
 */
export function startQuickClose(coin: string, fraction: number, way: QuickWay, owner: string, oneClick: boolean, setSending: (sending: boolean) => void): void {
  // the chart went to another market between the two clicks: the button under the pointer is another position's
  if (slippedClose(coin)) return;
  lastShare.set(parseShare(fraction));
  const kind = way === "chase" ? "chase" : "close";
  if (!oneClick) {
    closeAsked.set({ coin, fraction, kind, owner });
    return;
  }
  // the second click of a double would close the same share of what is left
  if (repeatedOrder(`close|${coin}|${fraction}|${kind}`)) return;
  const name = nameOf(coin, getSnapshot().marketByCoin);
  setSending(true);
  (way === "chase" ? sendChaseExit(coin, fraction) : sendClose(coin, fraction))
    .catch((error) => toastError(`${name}: ${way === "chase" ? "Chase Exit not started" : `${percentOf(fraction)}% not closed`}`, error))
    .finally(() => setSending(false));
}

/** What a quick close sends, as the hotkeys and the palette send it: no dialog (the key is the ask). */
export async function sendQuickClose(coin: string, fraction: number, way: QuickWay): Promise<{ id?: number; size?: string; side?: string }> {
  const { path, body } = quickCloseRequest(way, coin, fraction);
  const answer = await post<{ id?: number; size?: string; side?: string }>(path, body);
  return answer;
}

export function CloseDialog(props: { request: CloseRequest }) {
  const { coin, fraction, kind } = props.request;
  const position = useStore((s) => s.state?.positions.find((p) => p.coin === coin && Number(p.szi) !== 0));
  const market = useStore((s) => s.marketByCoin.get(coin));
  const name = useStore((s) => nameOf(coin, s.marketByCoin));
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const szd = market?.sz_decimals ?? 2;
  const szi = position ? Number(position.szi) : 0;
  const share = closeShare(Math.abs(szi), position?.mark_px ?? market?.mark ?? null, szd, fraction);
  const sizeText = hideAmount(fmtFixed(share.size, szd));
  const escalate = escalatePref.use();
  const ask = kind === "chase" ? chaseExitAsk({ name, szi, sizeText, share }) : kind === "chase_ioc" ? chaseCloseAsk({ name, szi, sizeText, share, escalateText: escalate }) : closeAsk({ name, szi, upnl: position?.upnl ?? null, sizeText, share });
  const problem = !position ? "There is no position on this market any more: the order would be refused." : kind === "close" ? share.reason : chaseExitProblem(share) ?? (kind === "chase_ioc" ? escalationProblem(escalate) : null);
  return (
    <ConfirmDialog
      order
      title={ask.title}
      confirmLabel={kind === "chase" ? `Chase Exit ${share.percent}%` : kind === "chase_ioc" ? `Chase + IOC ${share.percent}%` : `Close ${share.percent}%`}
      danger={kind === "close"}
      onClose={() => closeAsked.set(null)}
      onConfirm={() => (kind === "chase" ? sendChaseExit(coin, fraction) : kind === "chase_ioc" ? sendChaseClose(coin, fraction, escalate) : sendClose(coin, fraction))}
    >
      <p data-close-ask>{ask.sentence}</p>
      <p className="text-fg-faint">{ask.estimate}</p>
      {problem && <p className="text-amber">{problem}</p>}
      <ExecNote paper={paper} />
    </ConfirmDialog>
  );
}

/**
 * What the close controls of one position share, wherever they are drawn (the row's bar, its "More" popover, the order book card's one button):
 * the state they read, the four shares as the core would accept them, why Chase Exit is off, and the click that asks first or sends at once
 * (1-click unlocked). The component that calls it draws `dialog`: the confirmation belongs to the control that asked, and a popover that closes
 * on the click must not take it along.
 *
 * A share the core would refuse (a partial close, or what it leaves, under $10) is off, with the reason as its tooltip. While a Chase Exit
 * works on the market the button says so and cancels it. Closing is never held back by the Tilt Guard.
 */
export function useCloseControls(position: Position) {
  const coin = position.coin;
  const owner = useId();
  const market = useStore((s) => s.marketByCoin.get(coin));
  const name = useStore((s) => nameOf(coin, s.marketByCoin));
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const working = useStore((s) => chaseExitWorking(s.state?.chases, s.state?.chase_exits, coin));
  const reversing = useStore((s) => reverseWorking(s.state?.reverses, coin) !== undefined);
  const chosen = lastShare.use();
  const fallback = fallbackPref.use() === "on";
  const escalate = escalatePref.use();
  const asked = closeAsked.use();
  const [sending, setSending] = useState(false);
  const szd = market?.sz_decimals ?? 2;
  const szi = Number(position.szi);
  const mark = position.mark_px ?? market?.mark ?? null;
  const shares = closeShares(Math.abs(szi), mark, szd);
  const exitShare = closeShare(Math.abs(szi), mark, szd, parseShare(chosen));
  const exitProblem = chaseExitProblem(exitShare);
  const spot = market?.kind === "spot";
  const fallbackProblem = fallback ? escalationProblem(escalate) : null;
  // why the Chase Exit / Chase + IOC button is off (null: it is on): in its tooltip, and as words next to it where there is room
  const chaseReason = spot ? "CHASE EXIT closes a perp position" : reversing ? "A reverse is working on this market" : (exitProblem ?? fallbackProblem);
  const go = (fraction: number, kind: "close" | "chase" | "chase_ioc") => {
    // the row under the pointer is not the one the click before was on: the table moved between the two clicks
    if (slippedClose(coin)) return;
    lastShare.set(parseShare(fraction));
    if (!oneClick) {
      closeAsked.set({ coin, fraction, kind, owner });
      return;
    }
    if (repeatedOrder(`close|${coin}|${fraction}|${kind}`)) return;
    setSending(true);
    (kind === "chase" ? sendChaseExit(coin, fraction) : kind === "chase_ioc" ? sendChaseClose(coin, fraction, escalate) : sendClose(coin, fraction))
      .catch((error) => toastError(`${name}: ${kind === "chase" ? "Chase Exit not started" : kind === "chase_ioc" ? "Chase + IOC not started" : `${sharePercent(fraction)}% not closed`}`, error))
      .finally(() => setSending(false));
  };
  const how = oneClick ? "1-click is unlocked: it goes at once." : "It asks first.";
  const dialog = asked && asked.owner === owner ? <CloseDialog request={asked} /> : null;
  return { coin, name, szd, shares, exitShare, exitProblem, fallbackProblem, fallback, escalate, working, reversing, spot, sending, chaseReason, how, go, dialog };
}
export type CloseControls = ReturnType<typeof useCloseControls>;

/**
 * One share button of a position: 25, 50, 75 or 100 % at market (a reduce-only IOC). The 100 % one is the close of the position: it is the one
 * button of the order book card, and the first of the row's bar. A click asks first with the size and the estimated proceeds, unless 1-click
 * trading is unlocked: then it goes at once.
 */
export function ShareButton(props: { controls: CloseControls; fraction: number; label?: ReactNode; className?: string }) {
  const { controls: c } = props;
  const share = c.shares.find((entry) => entry.fraction === props.fraction);
  if (!share) return null;
  return (
    <button
      type="button"
      disabled={!share.ok || c.sending}
      data-close-share={share.fraction}
      data-act={share.fraction === 1 ? "close" : `close-${share.percent}`}
      onClick={() => c.go(share.fraction, "close")}
      className={cx("btn relative px-1.5 py-0 text-read", share.fraction === 1 && "border-ask/50 text-ask-soft", props.className)}
      aria-label={`Close ${share.percent}% at market`}
      title={share.ok ? `Close ${share.percent}% at market: a reduce-only IOC for ${fmtFixed(share.size, c.szd)} ${c.name}, about $${Math.round(share.usd).toLocaleString("en-US")}. ${c.how}` : (share.reason ?? undefined)}
    >
      {props.label ?? `${share.percent}%`}
    </button>
  );
}

/** Chase Exit of the share chosen last (a reduce-only Smart Maker that follows the touch, never at market), or, while one works, its cancel. */
export function ChaseExitButton(props: { controls: CloseControls; className?: string; /** the short words of a bar with little room */ short?: boolean }) {
  const { controls: c } = props;
  if (c.working) {
    return (
      <button
        type="button"
        className={cx("btn border-amber/60 px-1.5 py-0 text-read text-amber", props.className)}
        data-chase-exit-cancel={c.working.id}
        data-act="chase-cancel"
        onClick={() => post("/api/chase/cancel", { id: c.working?.id }).catch((error) => toastError(`${c.name}: Chase Exit not canceled`, error))}
        title={`Chase Exit #${c.working.id} is working on ${c.name}: ${CHASE_EXIT_NOTE}. Click to cancel it.`}
      >
        {props.short ? "Cancel chase" : "Chase Exit working - cancel"}
      </button>
    );
  }
  return (
    <button
      type="button"
      className={cx("btn px-1.5 py-0 text-read", props.className)}
      disabled={c.exitProblem !== null || c.fallbackProblem !== null || c.spot || c.reversing || c.sending}
      data-chase-exit={c.fallback ? "ioc" : ""}
      data-act="chase-exit"
      onClick={() => c.go(c.exitShare.fraction, c.fallback ? "chase_ioc" : "chase")}
      title={c.chaseReason ?? (c.fallback ? `Chase + IOC ${c.exitShare.percent}% (the share chosen last): ${chaseFallbackNote(c.escalate)}. ${c.how}` : `Chase Exit ${c.exitShare.percent}% (the share chosen last): ${CHASE_EXIT_NOTE}. ${c.how}`)}
    >
      {c.fallback ? "Chase + IOC" : "Chase Exit"} <span className="num font-normal opacity-70">{c.exitShare.percent}%</span>
    </button>
  );
}

/** The +IOC switch of Chase Exit and, while it is on, the field of its escalation in bps. */
export function ChaseFallback(props: { controls: CloseControls }) {
  const { controls: c } = props;
  return (
    <>
      <button
        type="button"
        aria-pressed={c.fallback}
        data-chase-fallback={c.fallback ? "on" : "off"}
        data-act="chase-fallback"
        className={cx("btn px-1.5 py-0 text-read", c.fallback && "border-amber/60 text-amber")}
        onClick={() => fallbackPref.set(c.fallback ? "off" : "on")}
        title={c.fallback ? `The fallback is on: Chase Exit is ${chaseFallbackNote(c.escalate)}. Click to turn it off: Chase Exit then never goes to market.` : "Off: Chase Exit never goes to market (no taker fee, no promise of a fill). On: once the book has run the set bps against the position, what is left goes as a reduce-only IOC at market. Click to turn it on."}
      >
        +IOC
      </button>
      {c.fallback && (
        <span className="inline-flex items-center gap-1 text-read text-fg-faint">
          <input
            className={cx("field w-12 py-0 text-read", c.fallbackProblem && "field-bad")}
            type="number"
            inputMode="decimal"
            step="any"
            min={MIN_ESCALATE_BPS}
            max={MAX_ESCALATE_BPS}
            value={c.escalate}
            aria-label="Escalate to an IOC after this many bps against the position"
            title={c.fallbackProblem ?? `Once the book has run this many bps against the position (${MIN_ESCALATE_BPS} to ${MAX_ESCALATE_BPS}), the passive close stops and the rest goes as a reduce-only IOC`}
            onChange={(event) => escalatePref.set(event.target.value)}
          />
          bps
        </span>
      )}
    </>
  );
}

/**
 * The close of the position on the order book card, one button: all the shares, Chase Exit, Reverse and the stops are on the position's row in the
 * Positions tab (one owner for each action). While a Chase Exit works the button that cancels it stands beside it, so a passive close is never out
 * of sight.
 */
export function CloseOne(props: { position: Position }) {
  const c = useCloseControls(props.position);
  return (
    <span className="flex flex-wrap items-center gap-1" data-close-shares={c.coin} data-pos-controls>
      <ShareButton controls={c} fraction={1} label="Close 100%" className="h-6" />
      {c.working && <ChaseExitButton controls={c} short className="h-6" />}
      {c.dialog}
    </span>
  );
}

/** The same button while there is no position on the market: off, in its place, so the book under it never moves when one opens or closes. */
export function CloseOneIdle(props: { name: string }) {
  return (
    <span className="flex flex-wrap items-center gap-1" data-close-shares-idle data-pos-controls>
      <button type="button" disabled className="btn h-6 border-ask/50 px-1.5 py-0 text-read text-ask-soft" aria-label="Close 100% at market" title={`No position on ${props.name}: there is nothing to close`}>
        Close 100%
      </button>
    </span>
  );
}

/** The switch that says how the quick 25% and 50% close (the chart's position buttons, their hotkeys and palette rows): passively with a Chase Exit, or at market. */
export function QuickWaySwitch() {
  const way = quickClosePref.use();
  return (
    <button type="button" aria-pressed={way === "market"} data-quick-way={way} data-act="quick-way" className={cx("btn px-1.5 py-0 text-read", way === "market" && "border-amber/60 text-amber")} onClick={() => quickClosePref.set(way === "chase" ? "market" : "chase")} title={quickWayTitle(way)}>
      {quickWayLabel(way)}
    </button>
  );
}

// Reverse

const keepStopPref = createPref<"on" | "off">("kerf.reverseKeepStop", "on", (value): value is "on" | "off" => value === "on" || value === "off");

/** The reverse the confirmation is open for: a market's coin. */
const reverseAsk = createCell<string | null>(null);
const reversing = new Set<string>();

async function sendReverse(coin: string, onSent?: () => void): Promise<void> {
  if (reversing.has(coin)) return;
  reversing.add(coin);
  try {
    const keep = keepStopPref.get() === "on";
    const answer = await post<{ id: number; stop_carried: boolean }>("/api/positions/reverse", reverseBody(coin, keep), onSent);
    const name = nameOf(coin, getSnapshot().marketByCoin);
    const stop = keep ? (answer.stop_carried ? " · the exchange stop moves to the new side" : " · there is no exchange stop to move") : " · no stop on the new side";
    toast(`${name}: reverse #${answer.id} started${stop}`, "info");
  } finally {
    reversing.delete(coin);
  }
}

/**
 * A reverse of the position on `coin`. `confirm` says whether it asks first (see
 * `reverseNeedsConfirm`); without it the request goes out at once and a refusal is a toast.
 */
export function requestReverse(coin: string, confirm: boolean, onSent?: () => void) {
  if (confirm) {
    reverseAsk.set(coin);
    return;
  }
  // a second reverse would turn the position back
  if (repeatedOrder(`reverse|${coin}`)) return;
  sendReverse(coin, onSent).catch((error) => toastError(`${nameOf(coin, getSnapshot().marketByCoin)}: reverse not started`, error));
}

/** The result of every reverse, as a toast when it finishes. A reverse finished before this page opened is not announced. */
export function useReverseToasts() {
  const reverses = useStore((s) => s.state?.reverses);
  const seen = useRef<Map<number, string> | null>(null);
  useEffect(() => {
    if (!reverses) return;
    const next = newlyFinished(seen.current, reverses);
    seen.current = next.seen;
    for (const reverse of next.finished) {
      const shown = reverseToast(reverse, nameOf(reverse.coin, getSnapshot().marketByCoin));
      toast(shown.text, shown.tone, `Reverse #${reverse.id}`);
    }
  }, [reverses]);
}

/** The switch next to a row's Reverse button: whether the exchange stop moves to the new side. */
export function KeepStopToggle() {
  const on = keepStopPref.use() === "on";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => keepStopPref.set(on ? "off" : "on")}
      className={cx("target-sm flex items-center gap-1 font-sans text-read", on ? "text-fg" : "text-fg-faint hover:text-fg")}
      title={on ? "A reverse moves the exchange stop and take-profit to the new side, at the same distances from the entry. Click to reverse without a stop." : "A reverse leaves the new position without a stop. Click to move the exchange stop with it."}
    >
      <span className={cx("flex h-3 w-3 items-center justify-center rounded-[2px] border text-read leading-none", on ? "border-ink-600 bg-ink-700 text-fg-strong" : "inset")}>{on ? "✓" : ""}</span>
      Keep stop
    </button>
  );
}

/** What the reverse working on a market is doing, in words (null: none works): it is said on the row itself, with the popover that holds the button closed. */
export function ReverseStatus(props: { coin: string }) {
  const stage = useStore((s) => reverseWorking(s.state?.reverses, props.coin)?.state ?? null);
  if (!stage) return null;
  return (
    <span className="pulse num text-read text-fg-dim" data-reverse-status title="A reverse is working on this market: the close first, then the opposite order">
      {reverseProgress({ state: stage })}
    </span>
  );
}

/** The Reverse button of a position's row (in the row's popover): the button, or what the reverse working on it is doing. */
export function ReverseCell(props: { position: Position }) {
  const coin = props.position.coin;
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const stage = useStore((s) => reverseWorking(s.state?.reverses, coin)?.state ?? null);
  if (stage) return <ReverseStatus coin={coin} />;
  return (
    <button
      type="button"
      className="btn px-1.5 py-0 text-read"
      data-reverse={coin}
      data-act="reverse"
      title={`Reverse the ${Number(props.position.szi) > 0 ? "long" : "short"}: close it and open the other side for the size closed. ${oneClick ? "1-click is unlocked: it goes at once." : "It asks first."}`}
      onClick={() => requestReverse(coin, reverseNeedsConfirm(oneClick))}
    >
      Reverse
    </button>
  );
}

export function ReverseDialog(props: { coin: string; /** closes it (the dialog of the table's own cell by default) */ onClose?: () => void }) {
  const position = useStore((s) => s.state?.positions.find((p) => p.coin === props.coin && Number(p.szi) !== 0));
  const name = useStore((s) => nameOf(props.coin, s.marketByCoin));
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const keep = keepStopPref.use() === "on";
  const long = position ? Number(position.szi) > 0 : null;
  return (
    <ConfirmDialog order title={`Reverse ${name}`} confirmLabel="Reverse" danger onClose={props.onClose ?? (() => reverseAsk.set(null))} onConfirm={() => sendReverse(props.coin)}>
      <p>
        {position && long !== null ? (
          <>
            Close the <span className={long ? "font-semibold text-bid" : "font-semibold text-ask"}>{long ? "long" : "short"}</span> <span className="num text-fg">{hideAmount(position.szi.replace("-", ""))}</span> and open a{" "}
            <span className={long ? "font-semibold text-ask" : "font-semibold text-bid"}>{long ? "short" : "long"}</span> for the size the close fills.
          </>
        ) : (
          "There is no position on this market any more: the order would be refused."
        )}
      </p>
      <p className="text-fg-faint">{REVERSE_NOTE}</p>
      <Check top className="rounded-ctl inset px-2 py-1.5 text-fg" checked={keep} onChange={(on) => keepStopPref.set(on ? "on" : "off")}>
        Keep the stop
        <span className="block text-read text-fg-faint">{keep ? "The exchange stop and take-profit move to the new side at the same distances from the entry." : "The new position has no stop."}</span>
      </Check>
      <ExecNote paper={paper} />
    </ConfirmDialog>
  );
}

// bulk actions

const bulkAsk = createCell<BulkChoice | null>(null);
/** How a bulk action closes, as chosen in its confirmation last: a reduce-only Smart Maker or a reduce-only IOC. */
const bulkPref = createPref<"maker" | "market">("kerf.bulkClose", "maker", (value): value is "maker" | "market" => value === "maker" || value === "market");
/** What a bulk action did, under the words of the button that was pressed (the core's own name of it is "trim 50%"). */
const bulkResult = createCell<{ name: string; answer: BulkAnswer } | null>(null);

/** Opens the confirmation of a bulk action, or says there is nothing for it to act on. */
export function requestBulk(choice: BulkChoice) {
  const snapshot = getSnapshot();
  const state = snapshot.state;
  const preview = bulkPreview(choice, state?.positions ?? [], { name: (coin) => nameOf(coin, snapshot.marketByCoin), pairs: state?.pairs, reverses: state?.reverses });
  if (preview.rows.length === 0) {
    toast(bulkNothing(choice), "info");
    return;
  }
  bulkAsk.set(choice);
}

/** The bulk buttons of the positions tab's header. */
export function BulkBar(props: { positions: number; /** the head of the new desk: words, whole */ lean?: boolean; /** a line of its own (a narrow bottom panel): the buttons keep their whole names */ line?: boolean }) {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 pr-1" data-bulk-bar data-pos-controls>
      {/* the narrow row of the classic desk drops the verb of every button (below): it is said once, before them */}
      {!props.lean && !props.line && <span className="label hidden max-[1400px]:inline">Close</span>}
      {BULK_CHOICES.map(({ choice, label }) => (
        <button
          key={label}
          type="button"
          disabled={props.positions === 0}
          className={props.lean ? headTool(false, false) : "btn shrink-0 whitespace-nowrap px-1.5 py-0 text-read"}
          title={props.positions === 0 ? "No open positions." : `${label}: asks first, with the list of what it would close.`}
          onClick={() => requestBulk(choice)}
        >
          {/* a narrow window drops the verb: eleven tabs share the row with these. The two parts are one piece of text: as two children of the
              button its gap stood between them, and the name read "Close  losers" with two spaces (23.12, 855 px) */}
          {!props.lean && !props.line && label.startsWith("Close ") ? (
            <span className="whitespace-pre">
              <span className="max-[1400px]:hidden">Close </span>
              {label.slice(6)}
            </span>
          ) : (
            label
          )}
        </button>
      ))}
    </div>
  );
}

function BulkDialog(props: { choice: BulkChoice }) {
  const { choice } = props;
  const state = useStore((s) => s.state);
  const markets = useStore((s) => s.marketByCoin);
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  // the choice made last is where it starts
  const maker = bulkPref.use() === "maker";
  const setMaker = (next: boolean) => bulkPref.set(next ? "maker" : "market");
  const preview = bulkPreview(choice, state?.positions ?? [], { name: (coin) => nameOf(coin, markets), pairs: state?.pairs, reverses: state?.reverses });
  const label = bulkLabel(choice);
  return (
    <ConfirmDialog
      title={label}
      confirmLabel={label}
      danger
      onClose={() => bulkAsk.set(null)}
      onConfirm={async () => {
        const answer = await post<BulkAnswer>("/api/positions/bulk", bulkBody(choice, maker));
        toast(bulkSummary(answer, label), answer.closed.length > 0 ? "ok" : "warn");
        bulkResult.set({ name: label, answer });
      }}
    >
      <p>{bulkSentence(choice, maker)}</p>
      <Segmented
        small
        value={maker ? "maker" : "market"}
        onChange={(value) => setMaker(value === "maker")}
        options={[
          { value: "maker", label: "Maker", title: "reduce-only Smart Maker: post-only, saves the taker fee, may not fill at once" },
          { value: "market", label: "Market", title: "reduce-only IOC within the flatten slippage cap: closes now" },
        ]}
      />
      <div className="max-h-44 overflow-y-auto rounded-ctl inset" data-bulk-list>
        {preview.rows.map((row) => (
          <div key={row.coin} className={cx("flex items-baseline gap-2 border-t border-line/50 px-2 py-1 first:border-t-0", row.leftAlone && "opacity-60")} title={row.leftAlone ?? undefined}>
            <span className="num w-24 shrink-0 truncate font-semibold text-fg">{row.name}</span>
            <span className={cx("w-12 shrink-0 text-caption font-bold uppercase", row.long ? "text-bid" : "text-ask")}>{row.long ? "long" : "short"}</span>
            <span className="num min-w-0 flex-1 truncate text-fg-dim">{row.size}</span>
            <span className={cx("num shrink-0", pnlTone(row.upnl))}>{row.upnl == null ? "—" : fmtPnlUsd(row.upnl)}</span>
          </div>
        ))}
      </div>
      <p className="num text-fg">
        {preview.affected} position{preview.affected === 1 ? "" : "s"} to close · unrealized {fmtPnlUsd(preview.upnl)}
        {preview.leftAlone > 0 && <span className="text-fg-faint"> · {preview.leftAlone} left alone (greyed: the reason is in its tooltip)</span>}
      </p>
      <p className="text-fg-faint">Markets that are already being closed or reversed are left alone.</p>
      <ExecNote paper={paper} />
    </ConfirmDialog>
  );
}

/** What a bulk action did: each position closing, and each one left alone with the reason. */
function BulkResultDialog(props: { name: string; answer: BulkAnswer }) {
  const close = () => bulkResult.set(null);
  const { name, answer } = props;
  return (
    <Modal
      title={name}
      label={`Result: ${name}`}
      width={480}
      onClose={close}
      footer={
        <button type="button" className="btn btn-strong" onClick={close}>
          Done
        </button>
      }
    >
      <div className="space-y-3" data-bulk-result>
        <div>
          <div className="label mb-1">Closing · {answer.closed.length}</div>
          {answer.closed.length === 0 ? (
            <div className="text-fg-faint">Nothing was closed.</div>
          ) : (
            answer.closed.map((row) => (
              <div key={row.coin} className="flex items-baseline gap-2 border-t border-line/50 py-1 first:border-t-0">
                <span className="num w-24 shrink-0 truncate font-semibold text-fg-strong">{row.name}</span>
                <span className="num min-w-0 flex-1 truncate">{row.result?.size ? `${row.result.size} closing` : "closing"}</span>
                <span className={cx("num shrink-0", pnlTone(row.upnl))}>{row.upnl == null ? "—" : fmtPnlUsd(row.upnl)}</span>
              </div>
            ))
          )}
        </div>
        <div>
          <div className="label mb-1">Left alone · {answer.skipped.length}</div>
          {answer.skipped.length === 0 ? (
            <div className="text-fg-faint">No position that matched was left alone.</div>
          ) : (
            answer.skipped.map((row) => (
              <div key={row.coin} className="border-t border-line/50 py-1 first:border-t-0">
                <span className="num font-semibold text-fg-strong">{row.name}</span>
                <span className="block break-words text-fg-dim">{row.why}</span>
              </div>
            ))
          )}
        </div>
        {answer.closed.length > 0 && (
          <p className="text-read text-fg-dim" data-bulk-waits>
            The closing orders are sent. A maker one rests on the book until it is filled: the position stays until then, and the order is in Orders.
          </p>
        )}
        <div className="text-read text-fg-faint">{answer.closed.length > 0 ? `Unrealized P&L of what is closing: ${fmtPnlUsd(answer.closed.reduce((sum, row) => sum + (row.upnl ?? 0), 0))}.` : ""}</div>
      </div>
    </Modal>
  );
}

/** The dialogs of Reverse and the bulk actions: mounted once, opened from the table, the palette and the hotkey. */
export function PositionDialogs() {
  const coin = reverseAsk.use();
  const choice = bulkAsk.use();
  const result = bulkResult.use();
  return (
    <>
      {coin && <ReverseDialog coin={coin} />}
      {choice && <BulkDialog choice={choice} />}
      {result && <BulkResultDialog {...result} />}
    </>
  );
}

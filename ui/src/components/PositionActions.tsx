// What the positions table adds to a close: Reverse (a button on the row, a switch for the stop, the
// confirmation and the result toast), and the bulk actions (Close losers, Close winners, Trim) with
// their confirmation and the core's answer. The command palette and the Reverse Position hotkey (no default key since v1.2.0) ask for both
// from outside, through `requestReverse` and `requestBulk`.

import { useEffect, useId, useRef, useState } from "react";
import { nameOf } from "../carry";
import { bulkBody, bulkLabel, bulkNothing, bulkPreview, bulkSentence, bulkSummary, BULK_CHOICES, type BulkChoice } from "../bulk";
import { CHASE_EXIT_NOTE, chaseCloseAsk, chaseCloseBody, chaseCloseToast, chaseExitAsk, chaseExitBody, chaseExitProblem, chaseExitToast, chaseExitWorking, chaseFallbackNote, closeAsk, closeBody, closeShare, closeShares, closeToast, DEFAULT_ESCALATE_BPS, escalationProblem, MAX_ESCALATE_BPS, MIN_ESCALATE_BPS, parseShare, sharePercent } from "../closing";
import { cx, fmtFixed, fmtPnlUsd, pnlTone } from "../format";
import { createCell, createPref } from "../prefs";
import { percentOf, quickClosePref, quickCloseRequest, quickWayLabel, quickWayTitle, type QuickWay } from "../quickClose";
import { REVERSE_NOTE, newlyFinished, reverseBody, reverseNeedsConfirm, reverseProgress, reverseToast, reverseWorking } from "../reverse";
import { getSnapshot, post, useStore } from "../store";
import { toast, toastError } from "../toast";
import type { BulkAnswer, ChaseCloseAnswer, Position } from "../types";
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
  toast(closeToast(nameOf(coin, getSnapshot().marketByCoin), sharePercent(fraction), answer.size ?? ""), "ok");
}

/** A share of the position closed by a reduce-only Smart Maker that follows the touch and never goes to market. Rejects with the core's refusal. */
async function sendChaseExit(coin: string, fraction: number): Promise<void> {
  const answer = await post<{ id: number; size: string; side: string }>("/api/positions/chase-exit", chaseExitBody(coin, fraction));
  toast(chaseExitToast(nameOf(coin, getSnapshot().marketByCoin), sharePercent(fraction), answer), "ok");
}

/** A share closed passively with the fallback: a reduce-only Smart Maker that follows the touch, and a reduce-only IOC for what is left once the book has run `escalate` bps against the position. Rejects with the core's refusal. */
async function sendChaseClose(coin: string, fraction: number, escalate: string): Promise<void> {
  const answer = await post<ChaseCloseAnswer>("/api/positions/chase-close", chaseCloseBody(coin, fraction, escalate));
  toast(chaseCloseToast(nameOf(coin, getSnapshot().marketByCoin), sharePercent(fraction), answer), "ok");
}

/**
 * A quick 25% or 50% close (the chart's position buttons): a Chase Exit or a market reduce-only IOC, as the switch next to +IOC says.
 * It asks first, as every close does, unless 1-click is unlocked; `owner` is the component that shows the dialog.
 */
export function startQuickClose(coin: string, fraction: number, way: QuickWay, owner: string, oneClick: boolean, setSending: (sending: boolean) => void): void {
  lastShare.set(parseShare(fraction));
  const kind = way === "chase" ? "chase" : "close";
  if (!oneClick) {
    closeAsked.set({ coin, fraction, kind, owner });
    return;
  }
  const name = nameOf(coin, getSnapshot().marketByCoin);
  setSending(true);
  (way === "chase" ? sendChaseExit(coin, fraction) : sendClose(coin, fraction))
    .catch((error) => toastError(`${name}: ${way === "chase" ? "Chase Exit not started" : `${percentOf(fraction)}% not closed`}`, error))
    .finally(() => setSending(false));
}

/** What a quick close sends, as the hotkeys and the palette send it: no dialog (the key is the ask). */
export async function sendQuickClose(coin: string, fraction: number, way: QuickWay): Promise<{ id?: number; size?: string; side?: string }> {
  const { path, body } = quickCloseRequest(way, coin, fraction);
  return post<{ id?: number; size?: string; side?: string }>(path, body);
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
  const sizeText = fmtFixed(share.size, szd);
  const escalate = escalatePref.use();
  const ask = kind === "chase" ? chaseExitAsk({ name, szi, sizeText, share }) : kind === "chase_ioc" ? chaseCloseAsk({ name, szi, sizeText, share, escalateText: escalate }) : closeAsk({ name, szi, upnl: position?.upnl ?? null, sizeText, share });
  const problem = !position ? "There is no position on this market any more: the core will refuse." : kind === "close" ? share.reason : chaseExitProblem(share) ?? (kind === "chase_ioc" ? escalationProblem(escalate) : null);
  return (
    <ConfirmDialog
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
 * Five one-click buttons for an open position: 25, 50, 75 and 100 % at market (a reduce-only IOC) and Chase Exit (a
 * reduce-only Smart Maker that follows the best bid or ask, never at market, for the share chosen last; its switch +IOC lets what is
 * left go as a reduce-only IOC once the book has run the set bps against the position). A click asks first
 * with the size and the estimated proceeds, unless 1-click trading is unlocked: then it goes at once. A share the core would
 * refuse (a partial close, or what it leaves, under $10) is off, with the reason as its tooltip. While a Chase Exit works on
 * the market the button says so and cancels it. Closing is never held back by the Tilt Guard.
 * `dense`: one line that never wraps, for the row of the order book card (the escalation field loses its unit word).
 */
export function CloseShares(props: { position: Position; className?: string; dense?: boolean }) {
  const coin = props.position.coin;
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
  const szi = Number(props.position.szi);
  const mark = props.position.mark_px ?? market?.mark ?? null;
  const shares = closeShares(Math.abs(szi), mark, szd);
  const exitShare = closeShare(Math.abs(szi), mark, szd, parseShare(chosen));
  const exitProblem = chaseExitProblem(exitShare);
  const spot = market?.kind === "spot";
  const fallbackProblem = fallback ? escalationProblem(escalate) : null;
  // why the Chase Exit / Chase + IOC button is off (null: it is on): in its tooltip, and (v1.2.0) as words next to it, where the table has the room
  const chaseReason = spot ? "CHASE EXIT closes a perp position" : reversing ? "A reverse is working on this market" : (exitProblem ?? fallbackProblem);
  const go = (fraction: number, kind: "close" | "chase" | "chase_ioc") => {
    lastShare.set(parseShare(fraction));
    if (!oneClick) {
      closeAsked.set({ coin, fraction, kind, owner });
      return;
    }
    setSending(true);
    (kind === "chase" ? sendChaseExit(coin, fraction) : kind === "chase_ioc" ? sendChaseClose(coin, fraction, escalate) : sendClose(coin, fraction))
      .catch((error) => toastError(`${name}: ${kind === "chase" ? "Chase Exit not started" : kind === "chase_ioc" ? "Chase + IOC not started" : `${sharePercent(fraction)}% not closed`}`, error))
      .finally(() => setSending(false));
  };
  const how = oneClick ? "1-click is unlocked: it goes at once." : "It asks first.";
  return (
    <span className={cx(props.dense ? "flex" : "inline-flex", "flex-wrap items-center", props.dense ? "gap-[3px] [&_button]:whitespace-nowrap [&_button]:px-1" : "gap-1", props.className)} data-close-shares={coin}>
      {shares.map((share) => (
        <button
          key={share.fraction}
          type="button"
          disabled={!share.ok || sending}
          data-close-share={share.fraction}
          onClick={() => go(share.fraction, "close")}
          className={cx("btn relative px-1.5 py-0 text-2xs", share.fraction === 1 && "border-ask/50 text-ask")}
          aria-label={`Close ${share.percent}% at market`}
          title={share.ok ? `Close ${share.percent}% at market: a reduce-only IOC for ${fmtFixed(share.size, szd)} ${name}, about $${Math.round(share.usd).toLocaleString("en-US")}. ${how}` : (share.reason ?? undefined)}
        >
          {share.percent}%
        </button>
      ))}
      {working ? (
        <button
          type="button"
          className="btn border-amber/60 px-1.5 py-0 text-2xs text-amber"
          data-chase-exit-cancel={working.id}
          onClick={() => post("/api/chase/cancel", { id: working.id }).catch((error) => toastError(`${name}: Chase Exit not canceled`, error))}
          title={`Chase Exit #${working.id} is working on ${name}: ${CHASE_EXIT_NOTE}. Click to cancel it.`}
        >
          {props.dense ? "Cancel chase" : "Chase Exit working - cancel"}
        </button>
      ) : (
        <button
          type="button"
          className="btn px-1.5 py-0 text-2xs"
          disabled={exitProblem !== null || fallbackProblem !== null || spot || reversing || sending}
          data-chase-exit={fallback ? "ioc" : ""}
          onClick={() => go(exitShare.fraction, fallback ? "chase_ioc" : "chase")}
          title={chaseReason ?? (fallback ? `Chase + IOC ${exitShare.percent}% (the share chosen last): ${chaseFallbackNote(escalate)}. ${how}` : `Chase Exit ${exitShare.percent}% (the share chosen last): ${CHASE_EXIT_NOTE}. ${how}`)}
        >
          {fallback ? <>Chase<span className="close-long"> + IOC</span></> : <>Chase<span className="close-long"> Exit</span></>} <span className="num font-normal opacity-70">{exitShare.percent}%</span>
        </button>
      )}
      <button
        type="button"
        aria-pressed={fallback}
        data-chase-fallback={fallback ? "on" : "off"}
        className={cx("btn px-1.5 py-0 text-2xs", fallback && "border-amber/60 text-amber")}
        onClick={() => fallbackPref.set(fallback ? "off" : "on")}
        title={fallback ? `The fallback is on: Chase Exit is ${chaseFallbackNote(escalate)}. Click to turn it off: Chase Exit then never goes to market.` : "Off: Chase Exit never goes to market (no taker fee, no promise of a fill). On: once the book has run the set bps against the position, what is left goes as a reduce-only IOC at market. Click to turn it on."}
      >
        +IOC
      </button>
      {!props.dense && <QuickWaySwitch />}
      {fallback && (
        <span className="inline-flex items-center gap-1 text-2xs text-fg-faint">
          <input
            className={cx("field py-0 text-2xs", props.dense ? "w-10 px-1" : "w-12", fallbackProblem && "field-bad")}
            type="number"
            inputMode="decimal"
            step="any"
            min={MIN_ESCALATE_BPS}
            max={MAX_ESCALATE_BPS}
            value={escalate}
            aria-label="Escalate to an IOC after this many bps against the position"
            title={fallbackProblem ?? `Once the book has run this many bps against the position (${MIN_ESCALATE_BPS} to ${MAX_ESCALATE_BPS}), the passive close stops and the rest goes as a reduce-only IOC`}
            onChange={(event) => escalatePref.set(event.target.value)}
          />
          {!props.dense && "bps"}
        </span>
      )}
      {/* a button that is off says why in words next to it, not only in a tooltip a disabled button may not show (the book card's one-line row has no room: its tooltip stays) */}
      {!props.dense && !working && chaseReason && (
        <span data-chase-reason className="w-0 min-w-full basis-full whitespace-normal text-left text-2xs leading-tight text-amber">
          {fallback ? "Chase + IOC" : "Chase Exit"} is off: {chaseReason}
        </span>
      )}
      {asked && asked.owner === owner && <CloseDialog request={asked} />}
    </span>
  );
}

/** The switch that says how the quick 25% and 50% close (the chart's position buttons, their hotkeys and palette rows): passively with a Chase Exit, or at market. */
export function QuickWaySwitch() {
  const way = quickClosePref.use();
  return (
    <button type="button" aria-pressed={way === "market"} data-quick-way={way} className={cx("btn px-1.5 py-0 text-2xs", way === "market" && "border-amber/60 text-amber")} onClick={() => quickClosePref.set(way === "chase" ? "market" : "chase")} title={quickWayTitle(way)}>
      {quickWayLabel(way)}
    </button>
  );
}

/**
 * The row of the card's close buttons while there is no position on the market: the same buttons, in the
 * same places, off. The row exists with and without a position, so the book under it never moves when
 * one opens or closes. The +IOC switch is a setting of the desk, not of a position: it still works.
 */
export function CloseSharesIdle(props: { name: string }) {
  const chosen = lastShare.use();
  const fallback = fallbackPref.use() === "on";
  const escalate = escalatePref.use();
  const none = `No position on ${props.name}: there is nothing to close`;
  return (
    <span className="flex flex-wrap items-center gap-[3px] [&_button]:whitespace-nowrap [&_button]:px-1" data-close-shares-idle>
      {[25, 50, 75, 100].map((percent) => (
        <button key={percent} type="button" disabled className={cx("btn px-1.5 py-0 text-2xs", percent === 100 && "border-ask/50 text-ask")} aria-label={`Close ${percent}% at market`} title={none}>
          {percent}%
        </button>
      ))}
      <button type="button" disabled className="btn px-1.5 py-0 text-2xs" title={none}>
        {fallback ? <>Chase<span className="close-long"> + IOC</span></> : <>Chase<span className="close-long"> Exit</span></>} <span className="num font-normal opacity-70">{sharePercent(chosen)}%</span>
      </button>
      <button
        type="button"
        aria-pressed={fallback}
        data-chase-fallback={fallback ? "on" : "off"}
        className={cx("btn px-1.5 py-0 text-2xs", fallback && "border-amber/60 text-amber")}
        onClick={() => fallbackPref.set(fallback ? "off" : "on")}
        title={fallback ? `The fallback is on: Chase Exit is ${chaseFallbackNote(escalate)}. Click to turn it off: Chase Exit then never goes to market.` : "Off: Chase Exit never goes to market (no taker fee, no promise of a fill). On: once the book has run the set bps against the position, what is left goes as a reduce-only IOC at market. Click to turn it on."}
      >
        +IOC
      </button>
      {fallback && <input className="field w-10 px-1 py-0 text-2xs" value={escalate} readOnly disabled aria-label="Escalate to an IOC after this many bps against the position" title={none} />}
    </span>
  );
}

// Reverse

const keepStopPref = createPref<"on" | "off">("kerf.reverseKeepStop", "on", (value): value is "on" | "off" => value === "on" || value === "off");

/** The reverse the confirmation is open for: a market's coin. */
const reverseAsk = createCell<string | null>(null);
const reversing = new Set<string>();

async function sendReverse(coin: string): Promise<void> {
  if (reversing.has(coin)) return;
  reversing.add(coin);
  try {
    const keep = keepStopPref.get() === "on";
    const answer = await post<{ id: number; stop_carried: boolean }>("/api/positions/reverse", reverseBody(coin, keep));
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
export function requestReverse(coin: string, confirm: boolean) {
  if (confirm) {
    reverseAsk.set(coin);
    return;
  }
  sendReverse(coin).catch((error) => toastError(`${nameOf(coin, getSnapshot().marketByCoin)}: reverse not started`, error));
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
      className={cx("flex items-center gap-1 font-sans text-2xs", on ? "text-fg" : "text-fg-faint hover:text-fg")}
      title={on ? "A reverse moves the exchange stop and take-profit to the new side, at the same distances from the entry. Click to reverse without a stop." : "A reverse leaves the new position without a stop. Click to move the exchange stop with it."}
    >
      <span className={cx("flex h-3 w-3 items-center justify-center rounded-[2px] border text-[9px] leading-none", on ? "border-ink-600 bg-ink-700 text-fg-strong" : "border-line bg-ink-900")}>{on ? "✓" : ""}</span>
      Keep stop
    </button>
  );
}

/** The Reverse cell of a position's row: the button, or what the reverse working on it is doing. */
export function ReverseCell(props: { position: Position }) {
  const coin = props.position.coin;
  const oneClick = useStore((s) => s.state?.one_click ?? false);
  const stage = useStore((s) => reverseWorking(s.state?.reverses, coin)?.state ?? null);
  if (stage) {
    return (
      <span className="pulse num text-2xs text-fg-dim" title="A reverse is working on this market: the close first, then the opposite order">
        {reverseProgress({ state: stage })}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="btn px-1.5 py-0 text-2xs"
      data-reverse={coin}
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
    <ConfirmDialog title={`Reverse ${name}`} confirmLabel="Reverse" danger onClose={props.onClose ?? (() => reverseAsk.set(null))} onConfirm={() => sendReverse(props.coin)}>
      <p>
        {position && long !== null ? (
          <>
            Close the <span className={long ? "font-semibold text-bid" : "font-semibold text-ask"}>{long ? "long" : "short"}</span> <span className="num text-fg">{position.szi.replace("-", "")}</span> and open a{" "}
            <span className={long ? "font-semibold text-ask" : "font-semibold text-bid"}>{long ? "short" : "long"}</span> for the size the close fills.
          </>
        ) : (
          "There is no position on this market any more: the core will refuse."
        )}
      </p>
      <p className="text-fg-faint">{REVERSE_NOTE}</p>
      <label className="flex cursor-pointer items-start gap-2 rounded-ctl border border-line bg-ink-900 px-2 py-1.5 text-fg">
        <input type="checkbox" className="mt-0.5 accent-slate-300" checked={keep} onChange={(event) => keepStopPref.set(event.target.checked ? "on" : "off")} />
        <span>
          Keep the stop
          <span className="block text-2xs text-fg-faint">{keep ? "The exchange stop and take-profit move to the new side at the same distances from the entry." : "The new position has no stop."}</span>
        </span>
      </label>
      <ExecNote paper={paper} />
    </ConfirmDialog>
  );
}

// bulk actions

const bulkAsk = createCell<BulkChoice | null>(null);
/** How a bulk action closes, as chosen in its confirmation last: a reduce-only Smart Maker or a reduce-only IOC. */
const bulkPref = createPref<"maker" | "market">("kerf.bulkClose", "maker", (value): value is "maker" | "market" => value === "maker" || value === "market");
const bulkResult = createCell<BulkAnswer | null>(null);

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
export function BulkBar(props: { positions: number; /** a line of its own (a narrow bottom panel): the buttons keep their whole names */ line?: boolean }) {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-1 pr-1" data-bulk-bar>
      {BULK_CHOICES.map(({ choice, label }) => (
        <button
          key={label}
          type="button"
          disabled={props.positions === 0}
          className="btn shrink-0 whitespace-nowrap px-1.5 py-0 text-2xs"
          title={props.positions === 0 ? "No open positions." : `${label}: asks first, with the list of what it would close.`}
          onClick={() => requestBulk(choice)}
        >
          {/* a narrow window drops the verb: eleven tabs share the row with these */}
          {label.startsWith("Close ") ? (
            <>
              <span className={cx(!props.line && "max-[1400px]:hidden")}>Close </span>
              {label.slice(6)}
            </>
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
        toast(bulkSummary(answer), answer.closed.length > 0 ? "ok" : "warn");
        bulkResult.set(answer);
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
      <div className="max-h-44 overflow-y-auto rounded-ctl border border-line bg-ink-900" data-bulk-list>
        {preview.rows.map((row) => (
          <div key={row.coin} className={cx("flex items-baseline gap-2 border-t border-line/50 px-2 py-1 first:border-t-0", row.leftAlone && "opacity-60")} title={row.leftAlone ?? undefined}>
            <span className="num w-24 shrink-0 truncate font-semibold text-fg">{row.name}</span>
            <span className={cx("w-12 shrink-0 text-2xs font-bold uppercase", row.long ? "text-bid" : "text-ask")}>{row.long ? "long" : "short"}</span>
            <span className="num min-w-0 flex-1 truncate text-fg-dim">{row.size}</span>
            <span className={cx("num shrink-0", pnlTone(row.upnl))}>{row.upnl == null ? "—" : fmtPnlUsd(row.upnl)}</span>
          </div>
        ))}
      </div>
      <p className="num text-fg">
        {preview.affected} position{preview.affected === 1 ? "" : "s"} to close · unrealized {fmtPnlUsd(preview.upnl)}
        {preview.leftAlone > 0 && <span className="text-fg-faint"> · {preview.leftAlone} left alone (greyed: the reason is in its tooltip)</span>}
      </p>
      <p className="text-fg-faint">The core also leaves alone a market with a passive close or a reverse working on it, and says why.</p>
      <ExecNote paper={paper} />
    </ConfirmDialog>
  );
}

/** What a bulk action did: each position closing, and each one left alone with the reason. */
function BulkResultDialog(props: { answer: BulkAnswer }) {
  const close = () => bulkResult.set(null);
  const { answer } = props;
  return (
    <Modal
      title={answer.action}
      label={`Result: ${answer.action}`}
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
            <div className="text-fg-faint">Every position that matched was closed.</div>
          ) : (
            answer.skipped.map((row) => (
              <div key={row.coin} className="border-t border-line/50 py-1 first:border-t-0">
                <span className="num font-semibold text-fg-strong">{row.name}</span>
                <span className="block break-words text-fg-dim">{row.why}</span>
              </div>
            ))
          )}
        </div>
        <div className="text-2xs text-fg-faint">{answer.closed.length > 0 ? `Unrealized P&L of what is closing: ${fmtPnlUsd(answer.closed.reduce((sum, row) => sum + (row.upnl ?? 0), 0))}.` : ""}</div>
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
      {result && <BulkResultDialog answer={result} />}
    </>
  );
}

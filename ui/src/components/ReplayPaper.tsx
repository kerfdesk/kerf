// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Replay Paper of a chart in replay: an account of its own that trades the replayed bars (not
// the journal, not the analytics, not the desk's paper mode, and nothing of it reaches the
// exchange). The order form, the stop and the take-profit ladder, the R:R tool, the position, the
// resting orders and the trades. The fills themselves are decided in src/replayPaper.ts.

import { useEffect, useState, type ReactNode } from "react";
import { cx, fmtAvgPx, fmtSignedUsd, fmtTickPx, fmtUsd, pxText } from "../format";
import { atEnd, barTradesUrl, fmtUtcStamp, paperMarketOf, recordedShare } from "../replay";
import { fillName, riskPlan, summarize, type PaperAccount } from "../replayPaper";
import {
  applyTicketExits,
  armPick,
  cancelPaperOrder,
  cancelPaperOrders,
  clearPositionExits,
  closePosition,
  closeRisk,
  openRisk,
  placeFromTicket,
  placeRiskTool,
  resetPaper,
  riskInputOf,
  setBalanceText,
  setRisk,
  setRungText,
  setTicket,
  type PriceField,
  type ReplaySession,
} from "../replaySession";
import { get } from "../store";
import type { RecordTrades } from "../types";
import { Check } from "./Check";
import { Choice } from "./ReplayBar";
import { ErrorLine, useAmountField } from "./ui";

const fieldClass = "field field-sm px-1.5 text-read";
const smallButton = "btn btn-sm px-1.5";

function Stat(props: { label: string; value: string; tone?: number; title?: string }) {
  const tone = props.tone == null || Math.round(props.tone * 100) === 0 ? "text-fg" : props.tone > 0 ? "text-bid" : "text-ask";
  return (
    <span className="whitespace-nowrap" title={props.title}>
      <span className="label mr-1">{props.label}</span>
      <span className={cx("num", tone)}>{props.value}</span>
    </span>
  );
}

function Section(props: { title: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <div className={cx("min-w-[240px] flex-1 space-y-1", props.className)}>
      <div className="flex items-baseline gap-2">
        <span className="label">{props.title}</span>
        {props.hint && <span className="text-fg-faint">{props.hint}</span>}
      </div>
      {props.children}
    </div>
  );
}

/** A price typed as text while it has the focus (so "2." stays), the number otherwise. */
function PxField(props: { value: number; onValue: (value: number) => void; label: string; invalid?: boolean }) {
  const [text, setText] = useState<string | null>(null);
  // the price of an order of the replay's account: dots in share mode while the field is not being typed in
  const hide = useAmountField(text ?? String(props.value));
  return (
    <input
      className={cx(fieldClass, "w-[88px]", props.invalid && "field-bad")}
      inputMode="decimal"
      aria-label={props.label}
      value={text ?? String(props.value)}
      {...hide}
      onFocus={(event) => {
        hide.onFocus?.(event);
        setText(String(props.value));
      }}
      onBlur={(event) => {
        hide.onBlur?.(event);
        setText(null);
      }}
      onChange={(event) => {
        setText(event.target.value);
        const value = Number(event.target.value);
        if (event.target.value.trim() !== "" && value > 0) props.onValue(value);
      }}
    />
  );
}

function PickButton(props: { session: ReplaySession; field: PriceField; what: string }) {
  const on = props.session.pick?.kind === "price" && props.session.pick.field === props.field;
  return (
    <button type="button" aria-pressed={on} className={cx(smallButton, on && "btn-strong")} title={`Then click the chart at the ${props.what}`} onClick={() => armPick(props.session.slot, { kind: "price", field: props.field })}>
      Pick
    </button>
  );
}

const sideTone = (buy: boolean) => (buy ? "text-bid" : "text-ask");

/** Resting orders, the position's exits and the trades, as lines. */
function Book(props: { session: ReplaySession; account: PaperAccount }) {
  const { session, account } = props;
  const fmt = (px: number) => fmtTickPx(px, session.szDecimals, session.pxMaxDecimals);
  const fills = account.fills.slice(-6).reverse();
  const position = account.position;
  const exits = account.exits;
  return (
    <div className="space-y-1" data-replay-book>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="label">Position</span>
        {position ? (
          <>
            <span className="num" data-replay-position>
              <span className={sideTone(position.long)}>{position.long ? "Long" : "Short"}</span> {position.size} {session.name} at {fmtAvgPx(position.entry, session.szDecimals, session.pxMaxDecimals)}
            </span>
            <span className="num text-fg-dim">
              {exits.stop != null ? `SL ${fmt(exits.stop)}` : "no stop"}
              {exits.rungs.map((rung, i) => ` · TP${i + 1} ${fmt(rung.px)} ${rung.share}%${rung.done ? " done" : ""}`).join("")}
            </span>
            <button type="button" className={smallButton} onClick={() => closePosition(session.slot)} title="A market order for the whole position: it fills at the open of the next bar">
              Close position
            </button>
          </>
        ) : (
          <span className="text-fg-faint" data-replay-position="flat">
            flat
          </span>
        )}
      </div>
      {account.orders.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-replay-orders>
          <span className="label">Orders</span>
          {account.orders.map((order) => (
            <span key={order.id} className="num inline-flex items-center gap-1">
              <span className={sideTone(order.side === "buy")}>{order.side.toUpperCase()}</span>
              {order.kind === "limit" && order.px != null ? ` limit ${order.size} at ${fmt(order.px)}` : ` market ${order.size}`}
              {order.reduceOnly ? " reduce only" : ""}
              {order.exits ? ` · SL ${order.exits.stop != null ? fmt(order.exits.stop) : "none"} · ${order.exits.rungs.length} TP` : ""}
              <button type="button" className="btn btn-sm btn-ghost px-1" aria-label={`Cancel the ${order.side} order`} title="Cancel the order" onClick={() => cancelPaperOrder(session.slot, order.id)}>
                x
              </button>
            </span>
          ))}
          {account.orders.length > 1 && (
            <button type="button" className={smallButton} onClick={() => cancelPaperOrders(session.slot)}>
              Cancel all
            </button>
          )}
        </div>
      )}
      <div className="overflow-x-auto" data-replay-trades>
        {fills.length === 0 ? (
          <span className="text-fg-faint">No trades yet. A market order fills at the open of the next bar, a limit order when a bar trades through it.</span>
        ) : (
          <table className="text-read">
            <thead>
              <tr className="text-left text-fg-faint">
                <th className="pr-5 font-medium">Bar (UTC)</th>
                <th className="pr-5 font-medium">Fill</th>
                <th className="pr-5 font-medium">Size</th>
                <th className="pr-5 font-medium">Price</th>
                <th className="pr-5 font-medium">Fee</th>
                <th className="font-medium">PnL</th>
              </tr>
            </thead>
            <tbody>
              {fills.map((fill) => (
                <tr key={fill.id} className="num">
                  <td className="pr-5 text-fg-dim">{fmtUtcStamp(fill.t).slice(5)}</td>
                  <td className="pr-5">
                    <span className={sideTone(fill.side === "buy")}>{fill.side.toUpperCase()}</span> {fillName(fill)}
                  </td>
                  <td className="pr-5">{fill.size}</td>
                  <td className="pr-5">{fmt(fill.px)}</td>
                  <td className="pr-5 text-fg-dim">{fmtUsd(fill.fee)}</td>
                  <td className={fill.pnl == null ? "text-fg-faint" : fill.pnl >= 0 ? "text-bid" : "text-ask"}>{fill.pnl == null ? "—" : fmtSignedUsd(fill.pnl)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {account.fills.length > fills.length && <div className="text-fg-faint">{account.fills.length - fills.length} earlier fills</div>}
    </div>
  );
}

const TAPE_PRINTS = 8;

type BarTapeRead = { t: number; trades: RecordTrades["trades"]; more: boolean } | { t: number; error: string };

/**
 * The prints the desk recorded in the bar at the cursor, where its recording covers that time (the
 * tape of that moment, read from `/api/record/trades` like the chart's order flow). Nothing where it
 * did not record: the replay works the same without it.
 */
function BarTape(props: { session: ReplaySession }) {
  const { data, run } = props.session;
  const bar = data && run ? data.bars[run.cursor] : null;
  const share = data && bar ? recordedShare(data, bar.t) : 0;
  const covered = share > 0;
  const coin = data?.coin ?? "";
  const barMs = data?.barMs ?? 0;
  const barT = bar?.t ?? 0;
  const [read, setRead] = useState<BarTapeRead | null>(null);
  useEffect(() => {
    if (!covered) {
      setRead(null);
      return;
    }
    let current = true;
    // a play moves the cursor faster than the recording is worth reading: the bar it rests on is read
    const timer = setTimeout(() => {
      get<RecordTrades>(barTradesUrl(coin, barT, barMs, 200)).then(
        (answer) => current && setRead({ t: barT, trades: answer.trades, more: answer.truncated }),
        (error: Error) => current && setRead({ t: barT, error: error.message }),
      );
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [coin, barT, barMs, covered]);
  if (!covered) return null;
  const mine = read && read.t === barT ? read : null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5" data-replay-tape>
      <span className="label" title="The trades the desk recorded in the bar at the cursor, from the recording only">
        Tape of this bar
      </span>
      {share < 1 && <span className="text-amber">recorded for {Math.round(share * 100)}% of the bar</span>}
      {!mine ? (
        <span className="text-fg-faint">Reading the recording…</span>
      ) : "error" in mine ? (
        <span className="text-ask">{mine.error}</span>
      ) : mine.trades.length === 0 ? (
        <span className="text-fg-faint">No trade recorded in this bar.</span>
      ) : (
        <>
          {mine.trades.slice(0, TAPE_PRINTS).map(([t, px, sz, side], i) => (
            <span key={`${i}:${t}`} className="num" data-replay-print>
              {new Date(t).toISOString().slice(11, 19)} <span className={side === "B" ? "text-bid" : "text-ask"}>{side === "B" ? "B" : "S"}</span> {sz} at {pxText(px)}
            </span>
          ))}
          {(mine.trades.length > TAPE_PRINTS || mine.more) && <span className="text-fg-faint">and more</span>}
        </>
      )}
    </div>
  );
}

export function ReplayPaper(props: { session: ReplaySession }) {
  const { session } = props;
  // the balance and the order size are amounts of the person's: dots in share mode while the field is not being typed in
  const balanceField = useAmountField(session.balanceText ?? "");
  const sizeField = useAmountField(session.ticket?.size ?? "");
  const riskField = useAmountField(session.risk?.amount ?? "");
  const { slot, data, run } = session;
  if (session.status !== "ready" || !data || !run) return null;
  const bar = data.bars[run.cursor];
  const account = run.account;
  const sum = summarize(account, bar.c);
  const flat = !account.position && account.orders.length === 0;
  const ticket = session.ticket;
  const market = paperMarketOf(data, session.szDecimals, session.pxMaxDecimals);
  const riskInput = riskInputOf(session);
  const plan = riskInput ? riskPlan(riskInput, market) : null;
  const end = atEnd(data, run);
  const balance = Number(session.balanceText);
  const balanceBad = !Number.isFinite(balance) || balance < 10;
  const fmt = (px: number) => fmtTickPx(px, session.szDecimals, session.pxMaxDecimals);
  const unitHint = ticket.unit === "usd" ? "1000" : "0.5";
  return (
    <div className="mt-1 space-y-2 rounded-ctl border border-line bg-ink-900/60 p-2 text-read" data-replay-paper={slot}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1" data-replay-account>
        <span className="label" title="An account of its own for this replay: not the journal, not the analytics, not the desk's paper mode. Fees are the market's taker and maker rates (a manual order pays no KERF fee); leverage is capped at 20x of the equity.">
          Replay Paper
        </span>
        <label className="flex items-center gap-1" title={flat ? "The balance the account starts with (changes only while it is flat)" : "The balance changes only while the account is flat: nothing open, nothing resting"}>
          <span className="label">Balance $</span>
          <input className={cx(fieldClass, "w-[84px]", balanceBad && "field-bad")} inputMode="decimal" aria-label="Replay Paper starting balance" value={session.balanceText} disabled={!flat} onChange={(event) => setBalanceText(slot, event.target.value)} {...balanceField} />
        </label>
        <Stat label="Equity" value={fmtUsd(sum.equity)} title="Balance plus the open position's PnL at the close of the cursor's bar" />
        <Stat label="uPnL" value={fmtSignedUsd(sum.unrealized)} tone={sum.unrealized} title="The open position at the close of the cursor's bar, before fees" />
        <Stat label="Realized" value={fmtSignedUsd(sum.realized)} tone={sum.realized} title="The PnL of what was closed, before fees" />
        <Stat label="Fees" value={fmtUsd(sum.fees)} title="Taker and maker fees of every fill" />
        <Stat label="Return" value={`${sum.returnPct >= 0 ? "+" : ""}${sum.returnPct.toFixed(2)}%`} tone={sum.returnPct} />
        <button type="button" className={cx(smallButton, "ml-auto")} onClick={() => resetPaper(slot)} title="The account starts over with its balance: no position, no orders, no trades. The cursor stays.">
          Reset
        </button>
      </div>

      <div className="flex flex-wrap gap-x-5 gap-y-2">
        <Section title="Order" hint={end ? "last bar: nothing can fill" : undefined}>
          <div className="flex flex-wrap items-center gap-1.5">
            <input className={cx(fieldClass, "w-[88px]")} inputMode="decimal" aria-label="Order size" placeholder={unitHint} value={ticket.size} onChange={(event) => setTicket(slot, { size: event.target.value })} {...sizeField} />
            <Choice label="Size unit" value={ticket.unit} onChange={(unit) => setTicket(slot, { unit })} options={[{ value: "usd", label: "$", title: "the size in dollars" }, { value: "coin", label: session.name, title: "the size in coins" }]} />
            <Check className="gap-1 text-fg-dim" title="The order only reduces the position, and is dropped once there is nothing left to reduce" checked={ticket.reduceOnly} onChange={(reduceOnly) => setTicket(slot, { reduceOnly })}>
              Reduce only
            </Check>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" className={cx(smallButton, "btn-bid")} disabled={end} onClick={() => placeFromTicket(slot, "market", "buy")} title="Fills at the open of the next bar, taker fee">
              Market buy
            </button>
            <button type="button" className={cx(smallButton, "btn-ask")} disabled={end} onClick={() => placeFromTicket(slot, "market", "sell")} title="Fills at the open of the next bar, taker fee">
              Market sell
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <input className={cx(fieldClass, "w-[88px]")} inputMode="decimal" aria-label="Limit price" placeholder="price" value={ticket.limit} onChange={(event) => setTicket(slot, { limit: event.target.value })} />
            <PickButton session={session} field="limit" what="price of the limit order" />
            <button type="button" className={cx(smallButton, "btn-bid")} disabled={end} onClick={() => placeFromTicket(slot, "limit", "buy")} title="Fills when a later bar's low reaches the price (a bar that opens below it fills at its open), maker fee">
              Limit buy
            </button>
            <button type="button" className={cx(smallButton, "btn-ask")} disabled={end} onClick={() => placeFromTicket(slot, "limit", "sell")} title="Fills when a later bar's high reaches the price (a bar that opens above it fills at its open), maker fee">
              Limit sell
            </button>
          </div>
        </Section>

        <Section title="Stop and take-profits" hint="up to 4 rungs, shares add up to 100% at most">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="w-[26px] text-fg-dim">Stop</span>
            <input className={cx(fieldClass, "w-[88px]")} inputMode="decimal" aria-label="Stop price" placeholder="price" value={ticket.stop} onChange={(event) => setTicket(slot, { stop: event.target.value })} />
            <PickButton session={session} field="stop" what="price of the stop" />
          </div>
          {ticket.rungs.map((row, i) => (
            <div key={i} className="flex flex-wrap items-center gap-1.5">
              <span className="w-[26px] text-fg-dim">TP{i + 1}</span>
              <input className={cx(fieldClass, "w-[88px]")} inputMode="decimal" aria-label={`Take-profit ${i + 1} price`} placeholder="price" value={row.px} onChange={(event) => setRungText(slot, i, { px: event.target.value })} />
              <PickButton session={session} field={`rung${i}` as PriceField} what={`price of take-profit ${i + 1}`} />
              <input className={cx(fieldClass, "w-[52px]")} inputMode="decimal" aria-label={`Take-profit ${i + 1} share`} placeholder="%" value={row.share} onChange={(event) => setRungText(slot, i, { share: event.target.value })} />
              <span className="text-fg-faint">% of the position</span>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-1.5">
            <Check className="gap-1 text-fg-dim" title="The stop and the take-profits typed here go with the next market or limit order" checked={ticket.attach} onChange={(attach) => setTicket(slot, { attach })}>
              Go with the next order
            </Check>
            <button type="button" className={smallButton} disabled={!account.position} onClick={() => applyTicketExits(slot)} title={account.position ? "Put the stop and the take-profits typed here on the open position" : "There is no position: they go with the next order"}>
              Set on position
            </button>
            <button type="button" className={smallButton} disabled={!account.position} onClick={() => clearPositionExits(slot)} title="Take the stop and the take-profits off the position">
              Clear
            </button>
          </div>
        </Section>

        <Section title="Risk : reward" hint="drag the three lines on the chart">
          {!session.risk.on ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" className={cx(smallButton, "btn-bid")} onClick={() => openRisk(slot, true)} title="A stop 1% below the price and a target 2% above it, to drag where you want them">
                R:R long
              </button>
              <button type="button" className={cx(smallButton, "btn-ask")} onClick={() => openRisk(slot, false)} title="A stop 1% above the price and a target 2% below it, to drag where you want them">
                R:R short
              </button>
            </div>
          ) : (
            <div className="space-y-1" data-replay-rr>
              {(
                [
                  ["Entry", "rrEntry", session.risk.entry, "entry"],
                  ["Stop", "rrStop", session.risk.stop, "stop"],
                  ["Target", "rrTarget", session.risk.target, "target"],
                ] as const
              ).map(([label, field, value, key]) => (
                <div key={field} className="flex flex-wrap items-center gap-1.5">
                  <span className="w-[40px] text-fg-dim">{label}</span>
                  <PxField label={`R:R ${key} price`} value={value} onValue={(next) => setRisk(slot, { [key]: next })} />
                  <PickButton session={session} field={field} what={`${key} price`} />
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-[40px] text-fg-dim">Risk</span>
                <input className={cx(fieldClass, "w-[64px]")} inputMode="decimal" aria-label="Risk amount" value={session.risk.amount} onChange={(event) => setRisk(slot, { amount: event.target.value })} {...riskField} />
                <Choice label="Risk unit" value={session.risk.mode} onChange={(mode) => setRisk(slot, { mode })} options={[{ value: "usd", label: "$", title: "dollars" }, { value: "pct", label: "% bal", title: "percent of the account's equity" }]} />
                <Choice label="Entry order" value={session.risk.entryKind} onChange={(entryKind) => setRisk(slot, { entryKind })} options={[{ value: "limit", label: "Limit", title: "a limit order at the entry line, maker fee" }, { value: "market", label: "Market", title: "a market order: fills at the open of the next bar, the entry line only sizes it" }]} />
              </div>
              <div className="num text-fg-dim" data-replay-rr-plan>
                {typeof plan === "string" ? (
                  <span className="text-fg-faint">{plan}</span>
                ) : plan ? (
                  <>
                    <span className={sideTone(plan.buy)}>{plan.buy ? "Long" : "Short"}</span> {plan.size} {session.name} · {fmtUsd(plan.notional, 0)} · risk <span className="text-ask">{fmtUsd(plan.riskUsd)}</span> · reward <span className="text-bid">{fmtUsd(plan.rewardUsd)}</span> · <span className="text-fg">{plan.r.toFixed(2)}R</span> · fees about {fmtUsd(plan.feesUsd)}
                  </>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" className={cx(smallButton, "btn-strong")} disabled={end || typeof plan === "string"} onClick={() => placeRiskTool(slot)} title="Turns the lines into an order with this stop and this target">
                  Place
                </button>
                <button type="button" className={smallButton} onClick={() => closeRisk(slot)}>
                  Close tool
                </button>
              </div>
            </div>
          )}
        </Section>
      </div>

      <Book session={session} account={account} />
      <BarTape session={session} />
      {session.note &&
        (session.note.error ? (
          <ErrorLine message={session.note.text} />
        ) : (
          <div className="text-fg-dim" data-replay-note>
            {session.note.text}
          </div>
        ))}
      <div className="text-fg-faint">
        {fmt(bar.c)} at the close of the cursor's bar · fills come from the replayed bars only · nothing here is sent to the exchange
      </div>
    </div>
  );
}

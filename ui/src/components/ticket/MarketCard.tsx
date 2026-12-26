// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The card of the ticket's market on the new desk (v1.3), under the Stop row: the position there (size, entry, unrealised P&L, how far
// the liquidation is, its stop and take-profit), the orders resting on this market with their Cancel, and how hard a Smart Maker
// presses for its fill (the urgency of the desk). A flat market with nothing resting is the urgency row alone.

import { cx, fmtPct, fmtPnlUsd, fmtTickPx, fmtUsd, pnlTone, pxAlone } from "../../format";
import { saveDesk, useDesk, type Urgency } from "../../deskShell";
import type { TicketMethod } from "../../leanTicket";
import { post, useStore } from "../../store";
import { toast } from "../../toast";
import type { ExchangeStop, Order, Position } from "../../types";
import { coverBody, coverDone, partStop, partStopText, partStopTitle } from "../../stopCover";
import { share } from "../../shareMode";
import { MAKER_URGENCIES, URGENCY_LABEL, URGENCY_WHAT, makerUrgency } from "../../urgency";
import { ActionButton } from "../ui";

/** How far the liquidation price is from the mark, in percent of the mark: "-12.4%" for a long. Null without both prices. */
export function liquidationAway(position: Pick<Position, "liquidation_px" | "mark_px">): number | null {
  const { liquidation_px: liq, mark_px: mark } = position;
  if (liq == null || mark == null || !(liq > 0) || !(mark > 0)) return null;
  return ((liq - mark) / mark) * 100;
}

function PositionLines(props: { position: Position; orders: Order[]; stops: ExchangeStop[]; paper: boolean; szd: number; pxMax?: number; token: string }) {
  const { position, szd, pxMax } = props;
  const size = Number(position.szi);
  const stop = props.orders.find((order) => order.tpsl === "sl");
  // the stop closes less than the position: said beside its price, with the one action that makes it the position's (src/stopCover.ts)
  const part = stop ? partStop(position, props.orders, props.stops) : null;
  const takes = props.orders.filter((order) => order.tpsl === "tp");
  const away = liquidationAway(position);
  return (
    <div className="space-y-0.5" data-market-card-position>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className={cx("font-semibold", size > 0 ? "text-bid" : "text-ask")}>{size > 0 ? "Long" : "Short"}</span>
        <span className="num text-fg-strong" title={`${share.amount(position.szi)} ${props.token}`}>
          {share.amount(String(Math.abs(size)))}
        </span>
        <span className="num text-fg-dim" title="The average entry price">
          @ {pxAlone(fmtTickPx(position.entry_px, szd, pxMax))}
        </span>
        <span className={cx("num ml-auto font-semibold", pnlTone(position.upnl))} title="Unrealised P&L at the mark" data-market-card-upnl>
          {fmtPnlUsd(position.upnl)}
        </span>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 text-fg-dim">
        {/* no liquidation price (paper, or a position the whole balance backs): no part for it, never a dash */}
        {position.liquidation_px != null && position.liquidation_px > 0 && (
          <span className="num" title={away == null ? "The liquidation price: none on paper, and none for a position the account's whole balance backs" : "The exchange's liquidation price, and how far it is from the mark"} data-market-card-liq>
            liq {position.liquidation_px != null && position.liquidation_px > 0 ? pxAlone(fmtTickPx(position.liquidation_px, szd, pxMax)) : null}
            {away != null && ` (${fmtPct(away, 1)}, ${fmtUsd(Math.abs(position.liquidation_px! - position.mark_px!))})`}
          </span>
          )}
        <span className={cx("num", stop && !part ? "text-ask" : "text-amber")} title={part ? partStopTitle(part, szd, props.token) : stop ? "The exchange stop of the position" : "No exchange stop on this position"} data-market-card-stop data-stop-part={part ? position.coin : undefined}>
          {stop ? `Stop ${pxAlone(fmtTickPx(Number(stop.trigger_px), szd, pxMax))}` : "no stop"}
          {part && ` · ${partStopText(part, szd, share.amount)}`}
        </span>
        {part && (
          <ActionButton
            className="px-1.5 py-0 text-read"
            data={{ act: "stop-cover" }}
            title="The stop closes the whole position from now on, at the same price, and follows its size"
            onError={(message) => message && toast(`${props.token}: the stop still closes a part: ${message}`, "error")}
            onClick={async () => {
              const answer = await post<{ covered?: boolean }>("/api/positions/stop", coverBody(position.coin));
              toast(coverDone(props.token, answer.covered === true, props.paper), "ok");
            }}
          >
            Cover all
          </ActionButton>
        )}
        {takes.length > 0 && (
          <span className="num text-bid" title={takes.length > 1 ? `A take-profit ladder of ${takes.length} rungs` : "The take-profit of the position"}>
            <span className="text-fg-faint">· </span>
            Target {pxAlone(fmtTickPx(Number(takes[0].trigger_px), szd, pxMax))}{takes.length > 1 ? ` +${takes.length - 1}` : ""}
          </span>
        )}
      </div>
    </div>
  );
}

function OrderRows(props: { orders: Order[]; name: string; szd: number; pxMax?: number }) {
  return (
    <div className="space-y-px" data-market-card-orders>
      {props.orders.map((order) => (
        <div key={order.oid} className="flex items-center gap-2" data-market-card-order={order.oid} title={`Order #${order.oid} · ${order.owner}`}>
          <span className={cx("font-semibold", order.is_buy ? "text-bid" : "text-ask")}>{order.is_buy ? "Buy" : "Sell"}</span>
          <span className="num min-w-0 truncate text-fg">
            {share.amount(order.sz)} @ {pxAlone(fmtTickPx(Number(order.px), props.szd, props.pxMax))}
          </span>
          {order.reduce_only && (
            <span className="text-caption text-fg-faint" title="Reduce-only: it can only shrink a position.">
              RO
            </span>
          )}
          <ActionButton
            className="ml-auto px-1.5 py-0 text-read hover:text-ask"
            title="Cancel this order (an order a task works stops that task)"
            onError={(message) => message && toast(`${props.name} order #${order.oid} not canceled: ${message}`, "error")}
            onClick={() => post("/api/orders/cancel", { coin: order.coin, oid: order.oid })}
          >
            Cancel
          </ActionButton>
        </div>
      ))}
    </div>
  );
}

/** How hard a Smart Maker of this desk presses: the three a Maker can have; under Taker the row says what a market order is. */
export function UrgencyRow(props: { method: TicketMethod }) {
  const pref = useDesk().urgency;
  const chosen = makerUrgency(pref);
  if (props.method === "taker") {
    return (
      <div className="flex min-h-7 items-center justify-between gap-2 text-fg-dim" data-ticket-urgency="now" title={URGENCY_WHAT.now}>
        Urgency
        <span className="text-fg">Now</span>
      </div>
    );
  }
  return (
    <div data-ticket-urgency={chosen}>
      {/* the choice is the desk's: every Maker order uses it, the hotkeys included (each segment's hint says how it presses) */}
      <div className="seg-group seg-even w-full" role="group" aria-label="Urgency of the Smart Maker: how hard it presses for its fill">
        {MAKER_URGENCIES.map((value: Urgency) => (
          <button key={value} type="button" aria-pressed={chosen === value} data-urgency-option={value} className={cx("seg", chosen === value && "seg-on")} title={URGENCY_WHAT[value]} onClick={() => saveDesk({ urgency: value })}>
            {URGENCY_LABEL[value]}
          </button>
        ))}
      </div>
    </div>
  );
}

/** What there is on the market of the ticket: its position and its resting orders, under the button. Nothing there: no card. */
export function MarketCard(props: { coin: string; /** there is no room to draw it whole: it is not drawn (ticket/wholeCard.ts) */ hidden?: boolean }) {
  const market = useStore((s) => s.marketByCoin.get(props.coin));
  const position = useStore((s) => s.state?.positions.find((p) => p.coin === props.coin && Number(p.szi) !== 0));
  const all = useStore((s) => s.state?.orders);
  const stops = useStore((s) => s.state?.stops) ?? [];
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const orders = (all ?? []).filter((order) => order.coin === props.coin);
  // the levels of a ladder are listed on the ladder's own card (trading/LadderCard.tsx), with their Cancel
  const resting = orders.filter((order) => !order.tpsl && !order.owner.startsWith("ladder#"));
  const szd = market?.sz_decimals ?? 2;
  const name = market?.name || props.coin;
  if (!position && resting.length === 0) return null;
  return (
    <div className="shrink-0 text-read" data-market-card={props.coin} hidden={props.hidden}>
      <div className="space-y-1.5 rounded-ctl bg-ink-800 px-3 py-2" data-market-card-state>
        {position && <PositionLines position={position} orders={orders} stops={stops} paper={paper} szd={szd} pxMax={market?.px_max_decimals} token={name} />}
        {resting.length > 0 && <OrderRows orders={resting} name={name} szd={szd} pxMax={market?.px_max_decimals} />}
      </div>
    </div>
  );
}

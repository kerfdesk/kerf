// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// What the trading hotkeys do when they fire: each key of the catalogue that sends an order, cancels one or changes the
// form's size. The rules of when a key may fire are src/hotkeys.ts; the keys themselves are src/hotkeyCatalog.ts. The same
// functions answer the palette's rows, so a key and its row send the same request.

import { stopWord } from "./stopWord.ts";
import { isSpot, nameOf } from "./carry";
import { makerSplits, makerStop, planFormOf, startMaker } from "./components/ChasePanel";
import { requestReverse, sendQuickClose } from "./components/PositionActions";
import { cancelAll, flattenNow, requestFlatten } from "./components/RiskControls";
import { fmtTime } from "./format";
import { scaledSize } from "./formSize";
import { keyText } from "./hotkeyBindings";
import { CLOSE_KEYS, breakevenNotice, cancelLastNotice, capProblem, chaseExitNotice, closeNotice, marketBody, marketNotice } from "./hotkeyOrders";
import { cancelMarketDone, hotkeyNotice, hotkeyTitle } from "./notices";
import { isRiskMode, orderSize, planRequest, sizeText, sizeUsdOf } from "./plan";
import { playKey } from "./sound";
import { percentOf, quickClosePref, quickCloseNotice, quickCloseProblem } from "./quickClose";
import { currentTrading } from "./tradingDefaults";
import { getSnapshot, post, pressOnDesk, priceOf, setMakerForm } from "./store";
import { ticketStopServed } from "./stopServed";
import { sizeServed } from "./components/ticket/ticketSize";
import { orderToast, toast, toastError } from "./toast";
import { takeTarget } from "./urgency";
import { ticketCost, type MarketEstimate, type ShownOrder } from "./leanTicket";
import { sendOneClick } from "./oneClick";
import { armOneClick } from "./oneClickArm";
import { sizeForUsd } from "./order";
import { RepeatedPress, STILL_ON_ITS_WAY } from "./errors";
import { claimKey, type Press } from "./pressGuard";
import { ticketRates } from "./ticket";
import type { Impact, OrderPlan } from "./types";

/**
 * An entry of a key, sent for the press that is on now, however long the core takes to say its size (a size by risk). The same key pressed again meanwhile
 * sends nothing.
 */
export async function onThisPress(enter: (by: Press) => Promise<unknown>): Promise<void> {
  const by = pressOnDesk();
  const done = claimKey(by);
  if (done === null) throw new RepeatedPress();
  if (done === "waiting") throw new Error(STILL_ON_ITS_WAY);
  try {
    await enter(by);
  } finally {
    done();
  }
}

/** The size the form's order would be worth in dollars, and what the core is told of it (a risk mode asks the plan for its own side first). */
async function sizedOrder(coin: string, isBuy: boolean, maker = true): Promise<{ size: { usd: number | null; size: number | null }; notional: number; plan: OrderPlan | null }> {
  const snapshot = getSnapshot();
  const spot = isSpot(snapshot.marketByCoin.get(coin));
  const asked = planFormOf(snapshot.makerForm, spot);
  let plan: OrderPlan | null = null;
  if (isRiskMode(asked.sizing)) {
    const request = planRequest(coin, isBuy, asked, maker);
    if (!request) throw new Error("Risk sizing needs the risk and a stop-loss price");
    plan = await post<OrderPlan>("/api/order/plan", request);
  }
  const size = orderSize(asked, plan);
  if (!((size.usd ?? size.size ?? 0) > 0)) throw new Error("Enter a size first");
  const notional = plan ? plan.notional_usd : (size.usd ?? (size.size ?? 0) * (priceOf(coin) ?? 0));
  const problem = capProblem(notional, currentTrading().max_notional_usd);
  if (problem) throw new Error(problem);
  return { size, notional, plan };
}

/**
 * v1.3: what Buy Market / Sell Market would send now, for the confirmation the palette shows while the execution hotkeys are off: the form's
 * size, and the cost of a taker fill of it by the cost module. Throws for what the order itself would be refused for (no size).
 */
export async function marketEstimate(coin: string, isBuy: boolean): Promise<MarketEstimate> {
  const snapshot = getSnapshot();
  const market = snapshot.marketByCoin.get(coin);
  const spot = isSpot(market);
  const { size, notional, plan } = await sizedOrder(coin, isBuy, false);
  const price = priceOf(coin) ?? 0;
  const szDecimals = market?.sz_decimals ?? 2;
  const coins = size.size ?? (price > 0 ? sizeForUsd(notional, price, szDecimals) : null);
  const book = await post<Impact | { pending: string }>("/api/impact", { coin, is_buy: isBuy, usd: Math.round(notional * 100) / 100 }).then(
    (answer) => ("pending" in answer ? null : answer),
    () => null,
  );
  const cost = coins != null && coins > 0 ? ticketCost({ method: "taker", isBuy, size: coins, usd: notional, rates: ticketRates(market, snapshot.hello, isBuy), book }) : null;
  // what is shown is what goes, whatever the form or the price has come to by then: the coins as counted here, with the form as it stands
  const form = plan === null && coins != null && coins > 0 ? { ...snapshot.makerForm, sizing: "size" as const, coins: String(coins) } : snapshot.makerForm;
  const order: ShownOrder = { coin, form, size: orderSize(planFormOf(form, spot), plan), plan };
  return { name: nameOf(coin, snapshot.marketByCoin), isBuy, size: coins, szDecimals, usd: notional, cost, reduceOnly: !spot && snapshot.makerForm.reduceOnly, live: snapshot.hello?.exec_mode === "live", order };
}

/** Buy Market and Sell Market: an IOC through the touch within the slippage cap, with the form's size, or as the palette has shown it. */
export async function sendMarket(coin: string, isBuy: boolean, shown?: ShownOrder, onSent?: () => void, by?: Press): Promise<void> {
  const snapshot = getSnapshot();
  const spot = isSpot(snapshot.marketByCoin.get(coin));
  if (shown && shown.coin !== coin) throw new Error("the market has changed: nothing was sent");
  const form = shown?.form ?? snapshot.makerForm;
  by ??= pressOnDesk();
  // the size, and the cap on a hotkey's order, are asked first: they hold with a stop as without one
  const { size, plan } = shown ?? (await sizedOrder(coin, isBuy, false));
  const over = shown?.plan ? capProblem(shown.plan.notional_usd, currentTrading().max_notional_usd) : null;
  if (over) throw new Error(over);
  // v1.3: a market order with the form's exchange stop is a Smart Maker of urgency Now - it takes at once, as one task, and the task's
  // stop and take-profit are placed for what it fills (a plain market order carries none)
  if (makerStop(form, isBuy, spot)) {
    await startMaker(coin, isBuy, form, plan, "now", onSent, by);
    orderToast(`${nameOf(coin, snapshot.marketByCoin)}: ${isBuy ? "buy" : "sell"} ${sizeText(form, nameOf(coin, snapshot.marketByCoin))} at market, with the form's exchange stop`);
    return;
  }
  const done = await post<{ side: string; size: string; limit_px: string; slippage_bps: number; reduce_only: boolean }>("/api/order/market", marketBody(coin, isBuy, size, !spot && form.reduceOnly), onSent, by);
  ticketStopServed(form);
  sizeServed();
  orderToast(marketNotice(nameOf(coin, snapshot.marketByCoin), done));
}

/** Join Best Bid and Join Best Ask: a post-only order at the touch, with the form's size, through the 1-click route. */
async function sendJoin(coin: string, isBuy: boolean, by: Press): Promise<void> {
  const snapshot = getSnapshot();
  const book = snapshot.book && snapshot.book.coin === coin ? snapshot.book : null;
  const level = isBuy ? book?.bids[0] : book?.asks[0];
  const px = level ? Number(level[0]) : NaN;
  if (!(px > 0)) throw new Error("no order book for this market yet");
  const { notional } = await sizedOrder(coin, isBuy);
  const note = await sendOneClick(coin, isBuy, px, notional, by);
  orderToast(`${nameOf(coin, snapshot.marketByCoin)}: ${isBuy ? "buy" : "sell"} ${sizeText(snapshot.makerForm, nameOf(coin, snapshot.marketByCoin))} post-only @ ${px} - joined the best ${isBuy ? "bid" : "ask"}${note}`);
}

/**
 * Runs a trading action of the catalogue on `coin`. `confirm` is a reverse that asks first. The caller has already
 * decided that the key may fire (src/hotkeys.ts); a failure is a toast. What an entry's key did is said once the order has left: a press that repeats another one sends
 * nothing and says nothing (pressGuard.ts). `shown`: a market order the palette has shown goes as it was shown. Never throws.
 */
export function fireTrading(id: string, coin: string, confirm = false, shown?: ShownOrder): void {
  playKey();
  // the time keeps two firings apart: an identical toast still on screen would not be shown again
  const at = fmtTime(Date.now());
  const snapshot = getSnapshot();
  const markets = snapshot.marketByCoin;
  // a spot pair by its name (HYPE/USDC), never its coin (@107); the caption says PAPER or LIVE
  const name = nameOf(coin, markets);
  const mode = snapshot.hello?.exec_mode;
  const caption = hotkeyTitle(keyText(id), mode);
  const failed = (what: string) => (error: unknown) => toastError(`${name}: ${what}`, error);
  switch (id) {
    case "cancel_market":
      toast(hotkeyNotice("cancel_market", coin, markets, at), "info", caption);
      post<{ engines: number; orders: number }>("/api/cancel-market", { coin })
        .then((r) => toast(cancelMarketDone(coin, markets, r), "ok"))
        .catch(failed("orders not canceled"));
      return;
    case "cancel_all":
      void cancelAll();
      return;
    case "cancel_last":
      post<{ name: string; side: string; px: string; routed?: string }>("/api/orders/cancel-last", { coin })
        .then((done) => toast(cancelLastNotice(done), "ok", caption))
        .catch(failed("no order canceled"));
      return;
    case "take_now": {
      const target = takeTarget(snapshot.state?.chases, coin);
      if (!target) {
        toast(`${name}: no working Smart Maker order to take`, "info", caption);
        return;
      }
      post("/api/chase/take", { id: target.id })
        .then(() => toast(`${name}: taking what is left of Smart Maker #${target.id} at market - its stop and take-profit stay`, "ok", caption))
        .catch(failed("order not taken"));
      return;
    }
    case "flatten_all":
      // by default the key only asks: nothing is closed until the dialog is confirmed with a click. Instant Flatten (Setup, off by default) flattens at once, for a crash
      if (currentTrading().instant_flatten) flattenNow();
      else requestFlatten();
      return;
    case "reverse":
      // asking first is its own notice: the confirmation; unlocked 1-click sends at once and says so
      requestReverse(coin, confirm, () => toast(`${name}: reversing the position, sent at once because 1-click is unlocked · ${at}`, "info", caption));
      return;
    case "stop_to_be":
      post<{ stop_px: number; buffer_bps: number }>("/api/positions/breakeven", { coin })
        .then((done) => toast(breakevenNotice(name, done), "ok", caption))
        .catch(failed("stop not moved to breakeven"));
      return;
    case "close_25":
    case "close_50":
    case "close_75":
    case "close_100": {
      const { fraction, maker } = CLOSE_KEYS[id];
      // the 50% key keeps the words it always had
      toast(id === "close_50" ? hotkeyNotice("close_half", coin, markets, at) : closeNotice(name, fraction, maker, at), "info", caption);
      post("/api/positions/close", { coin, fraction, maker }).catch(failed(`${Math.round(fraction * 100)}% not closed`));
      return;
    }
    case "quick_close_25":
    case "quick_close_50": {
      const fraction = id === "quick_close_25" ? 0.25 : 0.5;
      const way = quickClosePref.get();
      const problem = quickCloseProblem(way, isSpot(markets.get(coin)));
      if (problem) {
        toast(`${name}: ${percentOf(fraction)}% not closed: ${problem}`, "warn", caption);
        return;
      }
      toast(quickCloseNotice(name, fraction, way, at), "info", caption);
      sendQuickClose(coin, fraction, way).catch(failed(`${percentOf(fraction)}% not closed`));
      return;
    }
    case "chase_exit":
      post<{ id: number; size: string; side: string }>("/api/positions/chase-exit", { coin, fraction: 1 })
        .then((done) => toast(chaseExitNotice(name, done), "ok", caption))
        .catch(failed("chase exit not started"));
      return;
    case "toggle_one_click": {
      const on = !(snapshot.state?.one_click ?? false);
      armOneClick(on)
        .then((now) => now === on && toast(on ? "1-click trading unlocked: a click in the book now places an order" : "1-click trading locked", on ? "warn" : "info", caption))
        .catch((error) => toastError(`1-click not ${on ? "unlocked" : "locked"}`, error));
      return;
    }
    case "size_half":
    case "size_double": {
      const scaled = scaledSize(snapshot.makerForm, id === "size_half" ? 0.5 : 2);
      if (!scaled) {
        toast(`Smart Maker size not ${id === "size_half" ? "halved" : "doubled"}: the form holds no size to scale, or the result would be out of range`, "warn");
        return;
      }
      setMakerForm({ [scaled.field]: scaled.value });
      toast(`Smart Maker size ${scaled.text}`, "info", caption);
      return;
    }
    case "buy_market":
    case "sell_market": {
      const isBuy = id === "buy_market";
      const said = `${name}: ${isBuy ? "BUY" : "SELL"} market, ${sizeText(shown?.form ?? snapshot.makerForm, name)} · ${at}`;
      onThisPress((by) => sendMarket(coin, isBuy, shown, () => toast(said, "info", caption), by)).catch(failed(`${isBuy ? "BUY" : "SELL"} market not sent`));
      return;
    }
    case "join_bid":
    case "join_ask": {
      const isBuy = id === "join_bid";
      onThisPress((by) => sendJoin(coin, isBuy, by)).catch(failed(`${isBuy ? "BUY" : "SELL"} at the best ${isBuy ? "bid" : "ask"} not sent`));
      return;
    }
    case "buy_maker":
    case "sell_maker": {
      const isBuy = id === "buy_maker";
      const form = snapshot.makerForm;
      const market = markets.get(coin);
      // a spot order goes without reduce-only, exchange stop and split (startMaker drops them)
      const spot = market?.kind === "spot";
      const order = `Smart Maker ${isBuy ? "BUY" : "SELL"} ${sizeText(form, name)} ${name}`;
      // the form may be on another tab: say what it adds to the order
      const extras = spot ? "" : `${form.reduceOnly ? " · reduce only" : form.stopDraft.on ? ` · ${stopWord().exchange} attached` : ""}${makerSplits(form) ? " · split across deployers" : ""}`;
      const said = () => toast(`${order} at the best ${isBuy ? "bid" : "ask"}${extras} · ${at}`, "info", caption);
      // a hotkey always joins the best price, whatever offset the form holds
      onThisPress(async (by) => {
        const { plan } = await sizedOrder(coin, isBuy);
        await startMaker(coin, isBuy, { ...form, offset: 0 }, plan, undefined, said, by);
      }).catch((error) => toastError(`${order} not started`, error));
      return;
    }
  }
}

/**
 * The dollars a size by risk is worth at a clicked price (Shift+Click on the chart): the core works it out from the form's risk and stop-loss with that
 * price as the entry, as it does for the ticket's button. Throws the core's own words, or the cap of one order.
 */
export async function riskNotionalAt(coin: string, isBuy: boolean, px: number, maker: boolean): Promise<number> {
  const snapshot = getSnapshot();
  const asked = { ...planFormOf(snapshot.makerForm, isSpot(snapshot.marketByCoin.get(coin))), entryPx: String(px) };
  const request = planRequest(coin, isBuy, asked);
  if (!request) throw new Error("Risk sizing needs the risk and a stop-loss price");
  const plan = await post<OrderPlan>("/api/order/plan", { ...request, maker });
  const problem = capProblem(plan.notional_usd, currentTrading().max_notional_usd);
  if (problem) throw new Error(problem);
  return plan.notional_usd;
}

/** The dollar size the form's order is worth now, for the rules: a risk mode stands in with its risk once a stop-loss is set. */
export function formSizeUsd(coin: string): number {
  const snapshot = getSnapshot();
  return sizeUsdOf(snapshot.makerForm, snapshot.mids[coin]);
}

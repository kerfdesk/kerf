// What the trading hotkeys do when they fire: each key of the catalogue that sends an order, cancels one or changes the
// form's size. The rules of when a key may fire are src/hotkeys.ts; the keys themselves are src/hotkeyCatalog.ts. The same
// functions answer the palette's rows, so a key and its row send the same request.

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
import { getSnapshot, post, priceOf, setMakerForm } from "./store";
import { toast, toastError } from "./toast";
import type { OrderPlan } from "./types";

/** The size the form's order would be worth in dollars, and what the core is told of it (a risk mode asks the plan for its own side first). */
async function sizedOrder(coin: string, isBuy: boolean): Promise<{ size: { usd: number | null; size: number | null }; notional: number; plan: OrderPlan | null }> {
  const snapshot = getSnapshot();
  const spot = isSpot(snapshot.marketByCoin.get(coin));
  const asked = planFormOf(snapshot.makerForm, spot);
  let plan: OrderPlan | null = null;
  if (isRiskMode(asked.sizing)) {
    const request = planRequest(coin, isBuy, asked);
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

/** Buy Market and Sell Market: an IOC through the touch within the slippage cap, with the form's size. */
async function sendMarket(coin: string, isBuy: boolean): Promise<void> {
  const snapshot = getSnapshot();
  const spot = isSpot(snapshot.marketByCoin.get(coin));
  const form = snapshot.makerForm;
  // a market order carries no exchange stop: one the form holds would silently not be placed
  if (makerStop(form, isBuy, spot)) throw new Error("the form's Exchange SL cannot ride on a market order: switch it off, or use Smart Maker");
  const { size } = await sizedOrder(coin, isBuy);
  const done = await post<{ side: string; size: string; limit_px: string; slippage_bps: number; reduce_only: boolean }>("/api/order/market", marketBody(coin, isBuy, size, !spot && form.reduceOnly));
  toast(marketNotice(nameOf(coin, snapshot.marketByCoin), done), "ok");
}

/** Join Best Bid and Join Best Ask: a post-only order at the touch, with the form's size, through the 1-click route. */
async function sendJoin(coin: string, isBuy: boolean): Promise<void> {
  const snapshot = getSnapshot();
  const book = snapshot.book && snapshot.book.coin === coin ? snapshot.book : null;
  const level = isBuy ? book?.bids[0] : book?.asks[0];
  const px = level ? Number(level[0]) : NaN;
  if (!(px > 0)) throw new Error("no order book for this market yet");
  const { notional } = await sizedOrder(coin, isBuy);
  await post("/api/oneclick/order", { coin, is_buy: isBuy, px, usd: notional });
  toast(`${nameOf(coin, snapshot.marketByCoin)}: ${isBuy ? "BUY" : "SELL"} ${sizeText(snapshot.makerForm, nameOf(coin, snapshot.marketByCoin))} post-only @ ${px} - joined the best ${isBuy ? "bid" : "ask"}`, "ok");
}

/**
 * Runs a trading action of the catalogue on `coin`. `confirm` is a reverse that asks first. The caller has already
 * decided that the key may fire (src/hotkeys.ts); a failure is a toast. Never throws.
 */
export function fireTrading(id: string, coin: string, confirm = false): void {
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
    case "flatten_all":
      // by default the key only asks: nothing is closed until the dialog is confirmed with a click. Instant Flatten (Setup, off by default) flattens at once, for a crash
      if (currentTrading().instant_flatten) flattenNow();
      else requestFlatten();
      return;
    case "reverse":
      // asking first is its own notice: the confirmation; unlocked 1-click sends at once and says so
      if (!confirm) toast(`${name}: reversing the position, sent at once because 1-click is unlocked · ${at}`, "info", caption);
      requestReverse(coin, confirm);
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
      post("/api/oneclick/arm", { on })
        .then(() => toast(on ? "1-click trading unlocked: a click in the book now places an order" : "1-click trading locked", on ? "warn" : "info", caption))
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
      toast(`${name}: ${isBuy ? "BUY" : "SELL"} market, ${sizeText(snapshot.makerForm, name)} · ${at}`, "info", caption);
      sendMarket(coin, isBuy).catch(failed(`${isBuy ? "BUY" : "SELL"} market not sent`));
      return;
    }
    case "join_bid":
    case "join_ask": {
      const isBuy = id === "join_bid";
      sendJoin(coin, isBuy).catch(failed(`${isBuy ? "BUY" : "SELL"} at the best ${isBuy ? "bid" : "ask"} not sent`));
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
      const extras = spot ? "" : `${form.reduceOnly ? " · reduce only" : form.stopDraft.on ? " · Exchange SL attached" : ""}${makerSplits(form) ? " · split across deployers" : ""}`;
      toast(`${order} at the best ${isBuy ? "bid" : "ask"}${extras} · ${at}`, "info", caption);
      // a hotkey always joins the best price, whatever offset the form holds
      sizedOrder(coin, isBuy)
        .then(({ plan }) => startMaker(coin, isBuy, { ...form, offset: 0 }, plan))
        .catch((error) => toastError(`${order} not started`, error));
      return;
    }
  }
}

/** The dollar size the form's order is worth now, for the rules: a risk mode stands in with its risk once a stop-loss is set. */
export function formSizeUsd(coin: string): number {
  const snapshot = getSnapshot();
  return sizeUsdOf(snapshot.makerForm, snapshot.mids[coin]);
}

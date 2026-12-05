// What the X-Ray panels do on the desk: Mirror and Fade of a row of the tape (a Smart Maker the
// form fills in or, with 1-click unlocked, starts), Mirror and Fade of a position in a dossier (the
// Order Entry form is filled in with the user's own size and nothing is sent), copying an address,
// the watch list and the settings. The sizing and the exchange stop are the Smart Maker form's own
// (plan.ts, ChasePanel's startMaker); this file only decides which way the order takes and says
// what happened.

import { fmtTickPx } from "./format";
import { MIN_ORDER_USD } from "./order";
import { planRequest } from "./plan";
import { startMaker, makerStop, MAKER_START_ID } from "./components/ChasePanel";
import { parsePop } from "./popout";
import { flash, getSnapshot, openMaker, post, priceOf, replaceMakerForm, setMakerForm } from "./store";
import { toast, toastError } from "./toast";
import { currentTrading } from "./tradingDefaults";
import { xrayRiskPref, xrayStopPref } from "./deskPrefs";
import { followOrder, followPrefill, followToast, type FollowMode, type Prefill } from "./xray";
import type { OrderPlan, XrayConfig, XrayRow, XrayWatchKind } from "./types";

/** Waits until the core has made `coin` the selected market (the Smart Maker form follows the selection). */
async function whenSelected(coin: string): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    if (getSnapshot().state?.selected.coin === coin) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** Puts the focus on the Smart Maker form's START once the form is on screen. */
async function focusStart(): Promise<boolean> {
  for (let i = 0; i < 30; i += 1) {
    const button = typeof document === "undefined" ? null : document.getElementById(MAKER_START_ID);
    if (button) {
      button.focus();
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/**
 * Mirror (the Smart Maker goes the way the order went) or Fade (the other way) for a row of the
 * tape. Without 1-click it selects the market, fills the Smart Maker form in (side, risk sizing,
 * stop price, the exchange stop switched on) and puts the focus on START; with 1-click unlocked it
 * starts the Smart Maker at once. A refusal is a toast that says why and sends nothing.
 */
export async function followRow(row: Pick<XrayRow, "coin" | "buy">, mode: FollowMode): Promise<void> {
  const snapshot = getSnapshot();
  const what = mode === "mirror" ? "Mirror" : "Fade";
  const order = followOrder({
    row,
    mode,
    riskText: xrayRiskPref.get(),
    stopPctText: xrayStopPref.get(),
    price: priceOf(row.coin),
    market: snapshot.marketByCoin.get(row.coin),
    base: snapshot.makerForm,
    stale: snapshot.link !== "open" ? "no connection to the local KERF engine" : snapshot.state?.stale?.[row.coin],
  });
  if (!order.ok) {
    toast(order.reason, "warn");
    return;
  }
  const market = snapshot.marketByCoin.get(order.coin);
  const name = market?.name || order.coin;
  const fmtPx = (px: number) => fmtTickPx(px, market?.sz_decimals ?? 2, market?.px_max_decimals ?? 6);
  const side = order.isBuy ? "BUY" : "SELL";
  if (snapshot.state?.one_click) {
    try {
      const request = planRequest(order.coin, order.isBuy, order.form);
      if (!request) throw new Error("the risk sizing needs the risk and a stop-loss price");
      const plan = await post<OrderPlan>("/api/order/plan", request);
      if (plan.notional_usd < MIN_ORDER_USD) {
        toast(`${what}: a risk of $${order.riskUsd} at a stop ${order.stopPct}% away sizes $${plan.notional_usd.toFixed(2)}, under Hyperliquid's $${MIN_ORDER_USD} minimum: raise the risk or tighten the stop`, "warn");
        return;
      }
      const started = await startMaker(order.coin, order.isBuy, order.form, plan);
      const stop = makerStop(order.form, order.isBuy, false);
      toast(followToast(mode, order.isBuy, name, started.id, plan.notional_usd, order.riskUsd, stop?.stop_px ?? order.stopPx, fmtPx), "ok");
    } catch (error) {
      toastError(`${what} ${side} ${name} not started`, error);
    }
    return;
  }
  openMaker(order.coin, order.isBuy, "maker");
  if (!(await whenSelected(order.coin))) {
    toast(`${what}: the desk did not switch to ${name}: try again`, "warn");
    return;
  }
  replaceMakerForm(order.form);
  const focused = await focusStart();
  toast(`${what} ${side} ${name}: Smart Maker form filled in (risk $${order.riskUsd}, stop ${fmtPx(order.stopPx)})${focused ? ": check it and press START" : ""}`, "info");
}

/** Whether this window is a pop-out of the desk: the Order Entry form lives in the desk's own window. */
const inPopout = () => typeof location !== "undefined" && parsePop(location.search) !== null;

/**
 * What Mirror or Fade of a position in a dossier would put into the Order Entry form now, or why it cannot
 * (the buttons show the reason). The size is the form's own, see `followPrefill`.
 */
export function prefillPlan(target: { coin: string; long: boolean }, mode: FollowMode): Prefill {
  const snapshot = getSnapshot();
  return followPrefill({
    coin: target.coin,
    long: target.long,
    mode,
    market: snapshot.marketByCoin.get(target.coin),
    marketsLoaded: snapshot.markets.length > 0,
    network: snapshot.hello?.network ?? "this network",
    selectedCoin: snapshot.state?.selected.coin ?? null,
    form: snapshot.makerForm,
    defaults: currentTrading(),
    popout: inPopout(),
  });
}

/** Brings the Order Entry form into view and flashes the side it was set to, once the form is on screen. */
async function showOrderEntry(isBuy: boolean): Promise<void> {
  const sideWord = isBuy ? /^buy\s*\//i : /^sell\s*\//i;
  let form: Element | null = null;
  for (let i = 0; i < 30; i += 1) {
    const start = typeof document === "undefined" ? null : document.getElementById(MAKER_START_ID);
    form = start?.closest("section") ?? null;
    // the side's own button, once the form shows it pressed: a form that has just come on screen takes the side a moment later, and a flash on a
    // button that is drawn again is gone
    const side = [...(form?.querySelectorAll<HTMLElement>("button[aria-pressed]") ?? [])].find((button) => sideWord.test(button.textContent?.trim() ?? ""));
    if (side && side.getAttribute("aria-pressed") === "true") {
      side.scrollIntoView({ block: "nearest", inline: "nearest" });
      flash(side);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  form?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/**
 * Mirror or Fade of a position in a dossier: the market is selected, the Order Entry form takes the side and
 * keeps a size of the user's own, the form comes into view with its side flashing once, and a toast says what
 * was set. Nothing is sent, with 1-click unlocked or not: START stays a press of its own.
 */
export async function prefillFollow(target: { coin: string; long: boolean }, mode: FollowMode): Promise<void> {
  const what = mode === "mirror" ? "Mirror" : "Fade";
  const plan = prefillPlan(target, mode);
  if (!plan.ok) {
    toast(`${what}: ${plan.reason}`, "warn");
    return;
  }
  openMaker(plan.coin, plan.isBuy, "maker");
  if (!(await whenSelected(plan.coin))) {
    toast(`${what}: the desk did not switch to ${plan.name}: try again`, "warn");
    return;
  }
  setMakerForm(plan.patch);
  await showOrderEntry(plan.isBuy);
  toast(plan.toast, "info");
}

/** Copies an address to the clipboard and says so. */
export function copyAddress(address: string): void {
  const done = () => toast(`Address copied: ${address}`, "ok");
  const failed = () => toast(`The browser would not copy: ${address}`, "warn");
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    failed();
    return;
  }
  navigator.clipboard.writeText(address).then(done, failed);
}

/** The scanner's settings as the core takes them: the whole object. */
export async function saveXrayConfig(config: XrayConfig): Promise<XrayConfig> {
  const answer = await post<{ config: XrayConfig }>("/api/xray/config", config);
  return answer.config;
}

/** Adds a wallet or a vault to the watch list (or changes its label and kind), or takes it off. */
export async function watchWallet(request: { address: string; label?: string; kind?: XrayWatchKind; remove?: boolean }): Promise<XrayConfig> {
  const answer = await post<{ config: XrayConfig }>("/api/xray/watch", request);
  return answer.config;
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// Limit in the ticket of the new desk (v1.3.1): the plain order a newcomer looks for first, at a price of their own. The size is the ticket's one size,
// Reduce only is the ticket's switch; the price goes with the best one until the person types one or clicks one in the book,
// and is theirs from then on. What the price means is said beside it and under
// the button ("fills now, at market price"), and one that looks like a slip is asked about before anything leaves (src/limitOrder.ts).

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isSpot, marketName, NOT_ON_SPOT, sellableSize, spotAvailable, spotPctSize, spotSellProblem, spotTokens, type SpotFree } from "../../carry";
import { pressRow } from "../../wholeNumber";
import { errorText } from "../../errors";
import { cx, fmtFixed, fmtTickPx, inDollars } from "../../format";
import { bestPrice, crossesBook, farPriceWords, gridPrice, limitBody, limitNotice, limitSlip, priceWords, sizingPrice, slipQuestion, type LimitAnswer, type LimitMarket, type LimitOrder } from "../../limitOrder";
import { MIN_ORDER_USD, sizeForUsd } from "../../order";
import { deskMoved } from "../../askedOn";
import { isOn } from "../../formLike";
import { keepForm } from "../../kept";
import { deskNow, deskShown, getSnapshot, post, setMakerForm, useStore } from "../../store";
import { ticketMargin } from "../../ticket";
import { useSubmitLock } from "../../tiltStore";
import { orderToast } from "../../toast";
import type { LeverageView, Market } from "../../types";
import { toNumber } from "../../unifiedAccount";
import { stopSummary } from "../stops";
import { ConfirmDialog, PriceInput } from "../ui";
import { LeanSize, SwitchRow } from "./LeanParts";
import { LiqLine } from "./LiqLine";
import { makerRefusal, sentence } from "./rules";
import { TicketAction } from "./TicketAction";
import { coinsCarried, dollarsText, sizeServed, typeDollars } from "./ticketSize";
import { SideSwitch } from "./TicketControls";

interface Form {
  /** the person's own price; `pxFor`: the market and the side it was set for, "" while the price goes with the best one */
  px: string;
  pxFor: string;
  postOnly: boolean;
}
// kept while another tab is shown
let form: Form = { px: "", pxFor: "", postOnly: false };
const listeners = new Set<() => void>();
function setForm(patch: Partial<Form>) {
  form = { ...form, ...patch };
  listeners.forEach((listener) => listener());
}
// Post only is there after a reload of the tab, the price is not: it was set for the market as it stood then, and the order goes with the best one again
keepForm<Pick<Form, "postOnly">>("form.limit", {
  get: () => ({ postOnly: form.postOnly }),
  put: setForm,
  subscribe: (listener) => listeners.add(listener),
  valid: (value): value is Pick<Form, "postOnly"> => isOn((value as Partial<Form> | null)?.postOnly),
  first: () => ({ postOnly: false }),
});
const useForm = (): Form =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => form,
  );

/** The best prices of the ticket's market as the page has them: the book of the desk's market, or the mid of another one. */
function useTouch(coin: string): LimitMarket {
  const bid = useStore((s) => (s.book?.coin === coin ? Number(s.book.bids[0]?.[0] ?? 0) : 0));
  const ask = useStore((s) => (s.book?.coin === coin ? Number(s.book.asks[0]?.[0] ?? 0) : 0));
  const mid = useStore((s) => s.mids[coin] ?? s.marketByCoin.get(coin)?.mark ?? 0);
  return useMemo(() => ({ bid: bid > 0 ? bid : null, ask: ask > 0 ? ask : null, mid: bid > 0 && ask > 0 ? (bid + ask) / 2 : mid > 0 ? mid : null }), [bid, ask, mid]);
}

const num = (text: string): number => (Number(text) > 0 && Number.isFinite(Number(text)) ? Number(text) : 0);

export function LimitForm(props: { coin: string; market: Market | undefined; isBuy: boolean; setIsBuy: (isBuy: boolean) => void; paper: boolean; leverage: LeverageView | undefined }) {
  const { coin, market, isBuy } = props;
  const f = useForm();
  const coins = useStore((s) => coinsCarried(s.makerForm));
  const dollars = useStore((s) => s.makerForm.usd);
  const reduceOnlyOn = useStore((s) => s.makerForm.reduceOnly);
  const stopDraft = useStore((s) => s.makerForm.stopDraft);
  const spot = isSpot(market);
  const reduceOnly = reduceOnlyOn && !spot;
  const szd = market?.sz_decimals ?? 2;
  const words = { szDecimals: szd, pxMaxDecimals: market?.px_max_decimals, quote: market?.quote };
  const name = marketName(coin, market);
  const token = spot && market ? spotTokens(market).base : coin;
  const touch = useTouch(coin);
  // Until a person sets a price the order goes with the best one: a price left where the market was when the tab was opened would fill at once, as a taker,
  // though it was meant to wait. The first edit, or a click on the book, sets it for this market and side. While the cursor is in the field the number holds still.
  const at = `${coin}|${isBuy}`;
  // The number says which market and side it belongs to: cleared after the drawing instead, it stood for one frame on the button of the market that had
  // just come ("Buy 13,894 BTC at $0.1", LEDGER, 23.12), and a press in that frame sent it.
  const [hold, setHold] = useState<{ text: string; at: string } | null>(null);
  const held = hold !== null && hold.at === at ? hold.text : null;
  // The order's button is down under the pointer: the price it says is the price it sends. Going on with the market, it was a tick or more away from the
  // one the person pressed on by the time the button was let go.
  const [grip, setGrip] = useState<{ text: string; at: string } | null>(null);
  useEffect(() => {
    if (!grip) return;
    let timer = 0;
    // the click comes right after the release, in the same breath: the hold ends behind it
    const release = () => {
      timer = window.setTimeout(() => setGrip(null), 0);
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", release);
    };
  }, [grip]);
  const best = bestPrice(isBuy, touch);
  const bestText = best === null ? "" : fmtTickPx(best, szd, market?.px_max_decimals).replace(/,/g, "");
  const own = f.pxFor === at;
  useEffect(() => {
    // another market or side: the price set for the one before is not kept for it
    if (form.pxFor !== "" && form.pxFor !== at) setForm({ px: "", pxFor: "" });
    setHold(null);
  }, [at]);
  const follows = !own && held === null;
  const pxText = own ? f.px : (held ?? (grip !== null && grip.at === at ? grip.text : bestText));
  // the button, the question and the request say the price the order will stand at, on the grid
  const px = gridPrice(isBuy, num(pxText), szd, market?.px_max_decimals);
  const crosses = crossesBook(isBuy, px, touch);
  // the dollars are counted where the order fills: a sell under the market at the market's price
  const dollarsAt = sizingPrice(isBuy, px, touch);
  // coins typed at the Smart Maker are the order as they are; their dollars are what they come to at this price
  const inCoins = coins !== "" && px > 0;
  const size = inCoins ? sellableSize(num(coins), szd) : px > 0 ? sizeForUsd(num(dollars), dollarsAt, szd) : 0;
  const worth = size * dollarsAt;
  const usd = inCoins ? (dollarsText(worth) ?? "") : dollars;
  // and they go with the price, but not under the cursor
  const [still, setStill] = useState<string | null>(null);

  // a spot order is sized from the wallet: no leverage, and nothing sold that is not held
  const tokensFree = useStore((s) => (spot ? spotAvailable(s.state?.spot, market) : null));
  const usdcFree = useStore((s) => (spot ? (s.state?.spot?.usdc?.available ?? null) : null));
  const free = useMemo<SpotFree | null>(() => (market && tokensFree != null ? { token: spotTokens(market).base, available: tokensFree, szDecimals: szd } : null), [market, tokensFree, szd]);
  const submitLock = useSubmitLock({ coin, isBuy, reduceOnly, spot, size: size > 0 ? size : null });
  const lev = props.leverage;
  const needs = ticketMargin({ usd: worth, spot, reduceOnly, leverage: lev?.value, cross: lev?.cross, unread: lev?.source === "unread" }).usd;
  const withdrawable = toNumber(getSnapshot().state?.session.withdrawable);
  const sizeProblem = !(num(usd) > 0) ? "enter a size" : num(usd) < MIN_ORDER_USD && !reduceOnly ? `min $${MIN_ORDER_USD} (Hyperliquid)` : null;
  const touchPx = isBuy ? touch.ask : touch.bid;
  const reason =
    makerRefusal({
      hasMarket: !!coin,
      marketsError: undefined,
      sizeProblem,
      riskMode: false,
      planReady: true,
      planError: "",
      planShown: false,
      orderUsd: num(usd),
      sellProblem: spot && !isBuy ? spotSellProblem(inCoins ? size * px : num(usd), px, free) : null,
      margin: !spot && !reduceOnly && needs != null && withdrawable !== null && needs > withdrawable + 1e-9 ? { neededUsd: needs, freeUsd: withdrawable } : null,
      chaseProblem: null,
      guardProblem: null,
      stopMissing: null,
    }) ??
    (!(px > 0)
      ? "Enter a price."
      : f.postOnly && crosses && touchPx !== null
        ? sentence(`Post only: this ${isBuy ? "buy" : "sell"} would fill at once, the best ${isBuy ? "ask" : "bid"} is ${priceWords(touchPx, words)}`)
        : null);

  const [asked, setAsked] = useState<{ order: LimitOrder; why: string } | null>(null);
  // the form went to another market or side (from another window): the question about the order before is over
  useEffect(() => setAsked(null), [at]);
  const order: LimitOrder = { coin, isBuy, px, usd: num(usd), size: inCoins ? size : null, reduceOnly, postOnly: f.postOnly };
  async function send(one: LimitOrder, sure: boolean) {
    const answer = await post<LimitAnswer>("/api/order/limit", limitBody(one, sure));
    sizeServed();
    orderToast(limitNotice(token, answer, words, stopDraft.on && !spot && !reduceOnly));
  }
  async function press() {
    const desk = deskShown();
    const slip = limitSlip(isBuy, px, touch);
    if (slip) {
      setAsked({ order, why: slipQuestion(isBuy, px, slip, words) });
      return;
    }
    try {
      await send(order, false);
    } catch (error) {
      // the market has moved since the page read it: the core asks, and its question is the page's
      const why = farPriceWords(errorText(error));
      if (why === null || deskMoved(desk, deskNow()) !== null) throw error;
      setAsked({ order, why });
    }
  }
  const verb = isBuy ? "Buy" : "Sell";
  return (
    <div className="space-y-2" data-limit-form>
      <SideSwitch
        isBuy={isBuy}
        onChange={props.setIsBuy}
        buy={spot ? { label: "Buy", title: "Buy the token with spot USDC." } : { label: "Buy", title: "Buy / long" }}
        sell={spot ? { label: "Sell", title: "Sell the token for USDC: at most its free balance (no shorts on spot)." } : { label: "Sell", title: "Sell / short" }}
      />
      <div>
        <div className="field-box field-row h-10 gap-2 pl-3" data-limit-price onMouseDown={pressRow}>
          <span className="min-w-0 flex-1 truncate text-read text-fg-dim">{`Price (${inDollars(words.quote) ? "USD" : words.quote})`}</span>
          <div
            className="w-[6.5em] shrink-0 text-title"
            onFocus={() => setHold({ text: pxText, at })}
            onBlur={(event) => {
              // The press that takes the cursor out of the field may be the press of the order's own button. The button then says the price that stood
              // in the field (and whether it fills now): that is the order the person presses for, so the price is theirs from this press on. Letting it
              // go back to the best one here would send, with the same click, an order the button never showed. Any other way out: with the market again.
              const to = event.relatedTarget;
              if (held !== null && !own && to instanceof HTMLElement && to.closest("[data-ticket-action]") !== null) setForm({ px: held, pxFor: at });
              setHold(null);
            }}
          >
            <PriceInput bare id="limit-px" coin={coin} label="Limit price" value={pxText} onChange={(value) => setForm({ px: value, pxFor: at })} placeholder="price" claim />
          </div>
          <button
            type="button"
            data-limit-best
            data-plain-press="a word at the end of the price's own field, quieter than the number: a filled button drew the eye from it"
            disabled={bestText === ""}
            aria-pressed={follows}
            title={
              follows
                ? `The price goes with the best ${isBuy ? "bid" : "ask"} until you press ${isBuy ? "Buy" : "Sell"}. Type a price, or click one in the order book, to set your own.`
                : `Go with the best ${isBuy ? "bid" : "ask"} again. Now the price is the one you set.`
            }
            className={cx(
              "mr-1.5 inline-flex h-6 shrink-0 cursor-pointer items-center self-center px-1.5 text-read hover:text-fg-strong",
              follows ? "text-fg" : "text-fg-faint",
            )}
            onClick={() => setForm({ px: "", pxFor: "" })}
          >
            Best
          </button>
        </div>
        {/* under the field and not in it: with words between its name and its number the row read as a note (the owner, 25.12). Its height is kept while it is empty */}
        <div
          className={cx("mt-1 h-[calc(16px+var(--k-fs-step))] truncate pl-3 text-read leading-[calc(16px+var(--k-fs-step))]", crosses ? "text-amber" : "text-fg-faint")}
          data-limit-means={px > 0 ? (crosses ? "fills" : "waits") : ""}
          title={px > 0 ? (crosses ? `At this price the order takes from the book at once${touchPx !== null ? `: the best ${isBuy ? "ask" : "bid"} is ${priceWords(touchPx, words)}` : ""}` : "The order rests in the book at this price until somebody takes it, or you cancel it") : undefined}
        >
          {px > 0 ? (crosses ? "Fills now" : "Waits in the book") : ""}
        </div>
      </div>
      <div onFocus={(event) => event.target instanceof HTMLInputElement && setStill(usd)} onBlur={() => setStill(null)}>
      <LeanSize
        coin={coin}
        usd={inCoins && still !== null ? still : usd}
        onUsd={typeDollars}
        invalid={!!sizeProblem}
        hint={size > 0 ? `${inCoins ? "" : "~ "}${fmtFixed(size, szd)} ${token}` : undefined}
        hintTitle={size > 0 ? (inCoins ? `The ${token} you typed; the dollars are what they come to at this price` : `At this price, rounded down to the lot of ${name}`) : undefined}
        local={spot ? (pct) => spotPctSize(pct, isBuy, usdcFree, free, px > 0 ? px : undefined) : undefined}
        leverage={props.leverage && props.leverage.source !== "unread" ? props.leverage.value : undefined}
      />
      </div>
      <div>
        {!spot && (
          <SwitchRow
            label="Reduce only"
            checked={reduceOnlyOn}
            onChange={(value) => setMakerForm({ reduceOnly: value })}
            title="The order can only make a position smaller: it never opens one and never turns one over"
            data={{ "data-ticket-reduce-only": reduceOnly ? "on" : "off" }}
          />
        )}
        <SwitchRow
          label="Post only"
          checked={f.postOnly}
          onChange={(postOnly) => setForm({ postOnly })}
          title="The order only ever waits in the book, at Hyperliquid's maker fee: one that would fill at once is refused instead"
          data={{ "data-limit-post-only": f.postOnly ? "on" : "off" }}
        />
        {stopDraft.on && !reduceOnly && !spot && (
          <div className="text-read text-fg-faint" data-limit-no-stop title={`The ticket's stop (${stopSummary(stopDraft)}) goes with the Smart Maker and with a market order`}>
            No stop goes with a limit order. Set one when it fills.
          </div>
        )}
      </div>
      <TicketAction
        side={isBuy ? "buy" : "sell"}
        paper={props.paper}
        fees={{ coin, usd: worth > 0 ? worth : null, method: crosses ? "taker" : "limit", reduceOnly }}
        form={[inCoins ? coins : usd, reduceOnly, f.postOnly, pxText]}
        figures={<LiqLine row coin={coin} isBuy={isBuy} size={size} price={px > 0 ? px : null} reduceOnly={reduceOnly} leverage={lev?.source === "unread" ? null : (lev?.value ?? null)} cross={lev?.cross !== false} />}
        inlineError
        quiet
        locked={submitLock !== null}
        lockReason={submitLock?.reason}
        reason={reason}
        note={crosses ? `Fills now, at market price${touchPx !== null ? `: the best ${isBuy ? "ask" : "bid"} is ${priceWords(touchPx, words)}` : ""}` : undefined}
        title={spot && reduceOnlyOn ? NOT_ON_SPOT : undefined}
        className="h-11 px-2 py-0"
        onPressed={() => !own && pxText !== "" && setGrip({ text: pxText, at })}
        onClick={press}
      >
        {submitLock ? (
          submitLock.label
        ) : (
          <span className="flex max-w-full items-center justify-center gap-1.5 text-title font-semibold">
            <span className="min-w-0 truncate" data-action-order>
              {size > 0 ? `${verb} ${fmtFixed(size, szd)} ${token} at ${priceWords(px, words)}` : `${verb} ${token}`}
            </span>
            {reduceOnly && <span className="chip shrink-0 border-current/50 !text-current" data-action-reduce-only>reduce-only</span>}
          </span>
        )}
      </TicketAction>
      {asked && asked.order.coin === coin && asked.order.isBuy === isBuy && (
        <ConfirmDialog
          order
          title={`${asked.order.isBuy ? "Buy" : "Sell"} at ${priceWords(asked.order.px, words)}?`}
          confirmLabel={`${asked.order.isBuy ? "Buy" : "Sell"} at ${priceWords(asked.order.px, words)}`}
          onConfirm={() => send(asked.order, true)}
          onClose={() => setAsked(null)}
        >
          <p data-limit-question>{asked.why}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

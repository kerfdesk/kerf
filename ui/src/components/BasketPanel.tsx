// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The basket order: 2 to 6 markets with a side and a weight each, one total split by weight, sent now at market (an IOC
// on every leg) or as a Smart Maker on every leg. The core checks every leg before it sends the first and
// refuses the whole basket when one would be refused.

import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SLIPPAGE_BPS, FILL_WAIT_MS, MAX_LEGS, MIN_LEGS, basketBody, basketFills, legSays, marketsText, newestRow, nextKey, planBasket, type LegDraft, type LegFill } from "../basket";
import { cx, fmtSizeUsd, pxText } from "../format";
import { createCell } from "../prefs";
import { getSnapshot, onSizesAnew, post, pressOnDesk, useStore } from "../store";
import { toast } from "../toast";
import type { BasketAnswer } from "../types";
import { MoreSettings } from "./page/fold";
import { Empty, Figures, PagePanel, useOnPage } from "./page/parts";
import { ActionButton, ErrorLine, ExecNote, Field, NumberInput, Segmented } from "./ui";

interface BasketResult {
  answer: BasketAnswer;
  /** how the legs went out, in words */
  how: string;
  /** when it was sent and the newest row of the log then: the fills of its legs come after it */
  sentAt: number;
  since: number;
  /** what the legs at market got, by coin: kept here, the log on the page holds the newest rows only */
  got: Record<string, LegFill>;
  over: boolean;
}

interface BasketForm {
  legs: LegDraft[];
  total: string;
  maker: boolean;
  slippage: string;
  result: BasketResult | null;
  /** the first row has been offered the selected market once */
  prefilled: boolean;
}

// kept here, not in the panel: the form survives a switch to another tab of the bottom panel
const form = createCell<BasketForm>({
  legs: [
    { key: 1, market: "", isBuy: true, weight: "1" },
    { key: 2, market: "", isBuy: false, weight: "1" },
  ],
  total: "",
  maker: false,
  slippage: String(DEFAULT_SLIPPAGE_BPS),
  result: null,
  prefilled: false,
});

const patch = (change: Partial<BasketForm>) => form.set({ ...form.get(), ...change });
const patchLeg = (key: number, change: Partial<LegDraft>) => patch({ legs: form.get().legs.map((leg) => (leg.key === key ? { ...leg, ...change } : leg)) });

// the desk went to another mode or account: the total typed for the one before is gone, and so are its answers; the markets and their sides stay
onSizesAnew(() => patch({ total: "", result: null }));

const MARKET_LIST = "kerf-basket-markets";

/** The basket: one row of three columns in a tab or a window of the desk; on its own page the order at the left, the sum of it and what each leg answered at the right. */
export function BasketPanel() {
  const page = useOnPage();
  const f = form.use();
  const markets = useStore((s) => s.markets);
  const selected = useStore((s) => s.state?.selected.coin);
  const paper = useStore((s) => s.hello?.exec_mode !== "live");
  const [error, setError] = useState("");
  const legsBox = useRef<HTMLDivElement>(null);

  // the first row starts on the market on screen, once
  useEffect(() => {
    const current = form.get();
    if (current.prefilled || !selected) return;
    const market = markets.find((m) => m.coin === selected);
    if (!market) return;
    patch({ prefilled: true, legs: current.legs.map((leg, i) => (i === 0 && !leg.market ? { ...leg, market: market.kind === "spot" && market.name ? market.name : market.coin } : leg)) });
  }, [selected, markets]);

  const plan = useMemo(() => planBasket(f.legs, f.total, f.maker ? null : f.slippage, markets), [f.legs, f.total, f.maker, f.slippage, markets]);
  // a basket that has nothing in it yet (fewer than two markets named, no total, nothing sent) says what a basket is and offers the first thing to do
  const named = f.legs.filter((leg) => leg.market.trim() !== "").length;
  const intro = named < 2 && f.total.trim() === "" && f.result === null;
  const firstEmpty = Math.max(0, f.legs.findIndex((leg) => leg.market.trim() === ""));

  const send = async () => {
    const body = basketBody(plan, f.total, f.maker, f.slippage);
    const since = newestRow(getSnapshot().state?.exec_log);
    const answer = await post<BasketAnswer>("/api/basket", body, undefined, pressOnDesk());
    const how = f.maker ? "a Smart Maker for each market" : `each at market, within ${f.slippage} bps`;
    patch({ result: { answer, how, sentAt: Date.now(), since, got: {}, over: false } });
    toast(`Basket of ${answer.legs.length} markets, $${Number(f.total).toLocaleString("en-US", { maximumFractionDigits: 2 })}: ${how}`, "ok");
  };

  // the trades reach the log a moment after the answer; an order at market is over with them, so the reading stops after a few seconds
  const log = useStore((s) => s.state?.exec_log);
  const chases = useStore((s) => s.state?.chases);
  const result = f.result;
  useEffect(() => {
    if (!result || result.over) return;
    const got = basketFills(result.answer, log, result.since);
    const over = Date.now() - result.sentAt > FILL_WAIT_MS;
    if (over || JSON.stringify(got) !== JSON.stringify(result.got)) patch({ result: { ...result, got, over } });
  }, [log, result]);
  useEffect(() => {
    if (!result || result.over) return;
    const timer = window.setTimeout(() => form.get().result === result && patch({ result: { ...result, over: true } }), Math.max(0, result.sentAt + FILL_WAIT_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [result]);

  const names = (
      <datalist id={MARKET_LIST}>
        {markets.map((m) => (
          <option key={m.coin} value={m.kind === "spot" && m.name ? m.name : m.coin} />
        ))}
      </datalist>
  );
  const legs = (
    <>
        {intro && (
          <div className="mb-1.5 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1" data-basket-intro>
            <span className="min-w-0 flex-1 text-read text-fg-dim">{page ? "Name each market, choose its side." : "A basket buys and sells 2 to 6 markets at once: name each market, give it a weight, and one total is split between them."}</span>
            <button
              type="button"
              className="btn btn-sm shrink-0 px-3 text-read"
              data-basket-start
              title="Puts the cursor in the first empty market field"
              onClick={() => legsBox.current?.querySelectorAll<HTMLInputElement>("[data-basket-leg] input[list]")[firstEmpty]?.focus()}
            >
              {firstEmpty === 0 ? "Name the first market" : "Name the next market"}
            </button>
          </div>
        )}
        <div className="mb-1 grid shrink-0 grid-cols-[minmax(0,1fr)_92px_64px_78px_22px] items-center gap-1.5">
          <span className="label">
            Market <span className="num font-normal text-fg-faint">{f.legs.length} of {MAX_LEGS}</span>
          </span>
          <span className="label">Side</span>
          <span className="label">Weight</span>
          <span className="label text-right">Amount</span>
          <span />
        </div>
        <div ref={legsBox} className={cx("space-y-1", !page && "min-h-0 flex-1 overflow-y-auto")}>
          {f.legs.map((leg, i) => {
            const planned = plan.legs[i];
            return (
              <div key={leg.key} className="grid grid-cols-[minmax(0,1fr)_92px_64px_78px_22px] items-center gap-1.5" data-basket-leg>
                <input
                  className={cx(page ? "field" : "field field-sm text-read", planned?.field === "market" && leg.market.trim() !== "" && "field-bad")}
                  list={MARKET_LIST}
                  value={leg.market}
                  placeholder="Market"
                  aria-label={`Market ${i + 1}`}
                  title={planned?.field === "market" ? (planned.problem ?? undefined) : "A market's name or coin: ETH, xyz:NVDA, HYPE/USDC."}
                  onChange={(event) => patchLeg(leg.key, { market: event.target.value })}
                />
                <Segmented
                  small
                  className={page ? "pg-side" : "seg-group-sm"}
                  value={leg.isBuy ? "buy" : "sell"}
                  onChange={(value) => patchLeg(leg.key, { isBuy: value === "buy" })}
                  options={[
                    { value: "buy", label: "Buy", tone: page ? undefined : "bid", title: "Buy this market." },
                    { value: "sell", label: "Sell", tone: page ? undefined : "ask", title: "Sell this market (a short on a perp, on spot only what the wallet holds)." },
                  ]}
                />
                <input
                  className={cx(page ? "field" : "field field-sm text-read", planned?.field === "weight" && "field-bad")}
                  type="number"
                  inputMode="decimal"
                  step="any"
                  min={0}
                  value={leg.weight}
                  aria-label={`Weight of market ${i + 1}`}
                  title={planned?.field === "weight" ? (planned.problem ?? undefined) : "Share of the total relative to the other markets: 1, 1 and 2 give 25%, 25% and 50%."}
                  onChange={(event) => patchLeg(leg.key, { weight: event.target.value })}
                />
                <span className={cx("num text-right text-read", planned?.field === "usd" ? "text-ask" : "text-fg-strong")} title={planned?.field === "usd" ? (planned.problem ?? undefined) : "This market's part of the total."}>
                  {planned?.usd != null ? fmtSizeUsd(planned.usd) : page ? "" : "—"}
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost px-0 text-read"
                  disabled={f.legs.length <= MIN_LEGS}
                  title={f.legs.length <= MIN_LEGS ? `A basket has at least ${MIN_LEGS} markets.` : `Remove market ${i + 1}.`}
                  aria-label={`Remove market ${i + 1}`}
                  onClick={() => patch({ legs: f.legs.filter((candidate) => candidate.key !== leg.key) })}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        <div className="mt-1.5 flex shrink-0 items-center gap-2">
          <button
            type="button"
            className="btn btn-sm px-2 text-read"
            disabled={f.legs.length >= MAX_LEGS}
            title={f.legs.length >= MAX_LEGS ? `A basket has at most ${MAX_LEGS} markets.` : "Add one more market to the basket."}
            onClick={() => patch({ legs: [...f.legs, { key: nextKey(f.legs), market: "", isBuy: true, weight: "1" }] })}
          >
            + Market
          </button>
          <span className="min-w-0 truncate text-read text-fg-faint" title="Every market is checked before the first order is sent, and the whole basket is refused when one would be refused.">
            If one market is refused, nothing is sent.
          </span>
        </div>
    </>
  );
  const total = (
    <Field label="Total">
      <NumberInput value={f.total} onChange={(value) => patch({ total: value })} suffix="USD" invalid={f.total.trim() !== "" && !(Number(f.total) > 0)} />
    </Field>
  );
  const slippage = (
    <Field label="Slippage" hint={f.maker ? "at market only" : undefined}>
      <NumberInput value={f.slippage} onChange={(value) => patch({ slippage: value })} suffix="bps" invalid={!f.maker && plan.problem?.startsWith("the slippage") === true} />
    </Field>
  );
  const order = (
    <>
        {page ? total : <div className="grid grid-cols-2 gap-2">{total}{slippage}</div>}
        <Segmented
          small
          value={f.maker ? "maker" : "ioc"}
          onChange={(value) => patch({ maker: value === "maker" })}
          options={[
            { value: "ioc", label: "Now, at market", title: "An IOC order for every market, within the slippage cap: it fills now or not at all." },
            { value: "maker", label: "Smart Maker", title: "A Smart Maker for every market: limit orders that wait for the price and pay the lower fee." },
          ]}
        />
        {page && (
          <MoreSettings id="basket-more" now={[f.maker ? "Slippage is for orders at market" : `Slippage ${f.slippage.trim() || "0"} bps`]}>
            <div className="max-w-[180px]">{slippage}</div>
          </MoreSettings>
        )}
        {page && !intro && plan.blocked && (
          <div className="text-read text-fg-dim" role="status" data-basket-blocked>
            {plan.blocked}
          </div>
        )}
        <ActionButton className={page ? "btn-lime w-full" : "btn-strong w-full px-2"} blocked={plan.blocked} form={[f.legs, f.total, f.maker, f.slippage]} onError={setError} onClick={send}>
          Send basket
        </ActionButton>
        <ErrorLine message={error} />
        <ExecNote paper={paper} />
    </>
  );
  const answers = f.result && (
    <>
          {f.result.answer.legs.map((leg) => (
            <div key={leg.coin} className={page ? "border-b border-line px-3 py-2" : "border-t border-line/50 py-1 first:border-t-0"}>
              <div className="flex items-baseline gap-2 text-read">
                <span className="num min-w-0 flex-1 truncate font-semibold text-fg" title={leg.name}>
                  {leg.name}
                </span>
                <span className={cx("text-read font-semibold", leg.is_buy ? "text-bid" : "text-ask")}>{leg.is_buy ? "Buy" : "Sell"}</span>
                <span className="num text-fg-dim">{fmtSizeUsd(leg.usd)}</span>
              </div>
              <div className={cx("num text-read", leg.error ? "text-ask" : "text-fg-faint")} data-basket-got={leg.coin}>
                {legSays(leg, result?.got[leg.coin], chases?.find((chase) => chase.id === leg.id), result?.over === true, pxText)}
              </div>
            </div>
          ))}
          <div className={cx("text-read text-fg-faint", page ? "px-3 py-2" : "pt-1")}>Every fill and its fee is in the Execution log.</div>
    </>
  );
  const side = (buy: boolean) => plan.legs.reduce((sum, leg) => (leg.isBuy === buy ? sum + (leg.usd ?? 0) : sum), 0);
  const split = plan.legs.some((leg) => leg.usd != null);
  const usd = (value: number) => (split ? fmtSizeUsd(value) : "—");
  if (page)
    return (
      <>
        <div className="shrink-0 px-1.5 text-read text-fg-dim">
          Buy and sell several markets in one order.
          <span className="text-fg-faint"> One total, split between 2 to 6 markets by weight.</span>
        </div>
        {split && (
          <Figures
            label="The sum of the basket"
            data={{ "data-basket-sum": "" }}
            items={[
              { id: "basket-legs", label: "Markets", value: `${named}`, note: `of ${f.legs.length} rows` },
              { id: "basket-buy", label: "You buy", value: usd(side(true)), note: marketsText(plan.legs.filter((leg) => leg.isBuy).length) },
              { id: "basket-sell", label: "You sell", value: usd(side(false)), note: marketsText(plan.legs.filter((leg) => !leg.isBuy).length) },
              { id: "basket-net", label: "Difference", value: usd(side(true) - side(false)), note: "near zero: hedged", title: "Buys less sells: what the basket adds to the account's exposure. Near zero is a basket that hedges itself" },
            ]}
          />
        )}
        <div className="grid min-h-0 flex-1 grid-cols-[440px_minmax(0,1fr)] gap-1.5 max-[1000px]:grid-cols-1" data-basket>
          {names}
          <PagePanel title="Your basket" bodyClass="overflow-y-auto">
            {legs}
            <div className="mt-3 space-y-2 border-t border-line pt-3">{order}</div>
          </PagePanel>
          <PagePanel
            title="Result"
            sub={f.result ? `sent · ${f.result.how}` : undefined}
            flush
            bodyClass="overflow-y-auto"
            data={f.result ? { "data-basket-result": "" } : undefined}
            right={
              f.result && (
                <button type="button" className="btn btn-sm" onClick={() => patch({ result: null })}>
                  Clear
                </button>
              )
            }
          >
            {answers || <Empty title="Nothing sent yet">What became of each market, its size and its price, comes here after Send basket.</Empty>}
          </PagePanel>
        </div>
      </>
    );
  return (
    <div className="flex h-full min-h-0 gap-3 p-2" data-basket>
      {names}
      <div className="flex min-w-0 flex-1 flex-col">{legs}</div>
      <div className="w-[248px] shrink-0 space-y-1.5 overflow-y-auto">{order}</div>
      {f.result && (
        <div className="w-[300px] shrink-0 overflow-y-auto border-l border-line pl-3" data-basket-result>
          <div className="mb-1 flex items-center justify-between">
            <span className="label">Sent · {f.result.how}</span>
            <button type="button" className="btn btn-sm btn-ghost px-1.5 text-read" onClick={() => patch({ result: null })}>
              Clear
            </button>
          </div>
          {answers}
        </div>
      )}
    </div>
  );
}

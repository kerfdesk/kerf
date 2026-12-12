// The basket order: 2 to 6 markets with a side and a weight each, one total split by weight, an IOC
// on every leg or a Smart Maker on every leg. The core checks every leg before it sends the first and
// refuses the whole basket when one would be refused.

import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SLIPPAGE_BPS, MAX_LEGS, MIN_LEGS, basketBody, nextKey, planBasket, type LegDraft } from "../basket";
import { cx, fmtSizeUsd } from "../format";
import { createCell } from "../prefs";
import { post, useStore } from "../store";
import { toast } from "../toast";
import type { BasketAnswer } from "../types";
import { ActionButton, ErrorLine, ExecNote, Field, NumberInput, Segmented } from "./ui";

interface BasketResult {
  answer: BasketAnswer;
  /** how the legs went out, in words */
  how: string;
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

const MARKET_LIST = "kerf-basket-markets";

export function BasketPanel() {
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
    const answer = await post<BasketAnswer>("/api/basket", body);
    const how = f.maker ? "a Smart Maker on each leg" : `an IOC on each leg within ${f.slippage} bps`;
    patch({ result: { answer, how } });
    toast(`Basket of ${answer.legs.length} legs, $${Number(f.total).toLocaleString("en-US", { maximumFractionDigits: 2 })}: ${how}`, "ok");
  };

  return (
    <div className="flex h-full min-h-0 gap-3 p-2" data-basket>
      <datalist id={MARKET_LIST}>
        {markets.map((m) => (
          <option key={m.coin} value={m.kind === "spot" && m.name ? m.name : m.coin} />
        ))}
      </datalist>
      <div className="flex min-w-0 flex-1 flex-col">
        {intro && (
          <div className="mb-1.5 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1" data-basket-intro>
            <span className="min-w-0 flex-1 text-read text-fg-dim">A basket buys and sells 2 to 6 markets at once: name each market, give it a weight, and one total is split between them.</span>
            <button
              type="button"
              className="btn btn-sm shrink-0 px-3 text-read"
              data-basket-start
              title="Puts the cursor in the market field of the first leg that has none"
              onClick={() => legsBox.current?.querySelectorAll<HTMLInputElement>("[data-basket-leg] input[list]")[firstEmpty]?.focus()}
            >
              {firstEmpty === 0 ? "Name the first market" : "Name the next market"}
            </button>
          </div>
        )}
        <div className="mb-1 grid shrink-0 grid-cols-[minmax(0,1fr)_92px_64px_78px_22px] items-center gap-1.5">
          <span className="label">
            Legs <span className="num font-normal text-fg-faint">{f.legs.length}/{MAX_LEGS}</span>
          </span>
          <span className="label">Side</span>
          <span className="label">Weight</span>
          <span className="label text-right">Leg $</span>
          <span />
        </div>
        <div ref={legsBox} className="min-h-0 flex-1 space-y-1 overflow-y-auto">
          {f.legs.map((leg, i) => {
            const planned = plan.legs[i];
            return (
              <div key={leg.key} className="grid grid-cols-[minmax(0,1fr)_92px_64px_78px_22px] items-center gap-1.5" data-basket-leg>
                <input
                  className={cx("field field-sm text-read", planned?.field === "market" && leg.market.trim() !== "" && "field-bad")}
                  list={MARKET_LIST}
                  value={leg.market}
                  placeholder="Market"
                  aria-label={`Leg ${i + 1} market`}
                  title={planned?.field === "market" ? (planned.problem ?? undefined) : "A market's name or coin: ETH, xyz:NVDA, HYPE/USDC."}
                  onChange={(event) => patchLeg(leg.key, { market: event.target.value })}
                />
                <Segmented
                  small
                  className="seg-group-sm"
                  value={leg.isBuy ? "buy" : "sell"}
                  onChange={(value) => patchLeg(leg.key, { isBuy: value === "buy" })}
                  options={[
                    { value: "buy", label: "Buy", tone: "bid", title: "Buy this market." },
                    { value: "sell", label: "Sell", tone: "ask", title: "Sell this market (a short on a perp, on spot only what the wallet holds)." },
                  ]}
                />
                <input
                  className={cx("field field-sm text-read", planned?.field === "weight" && "field-bad")}
                  type="number"
                  inputMode="decimal"
                  step="any"
                  min={0}
                  value={leg.weight}
                  aria-label={`Leg ${i + 1} weight`}
                  title={planned?.field === "weight" ? (planned.problem ?? undefined) : "Share of the total relative to the other legs: 1, 1 and 2 give 25%, 25% and 50%."}
                  onChange={(event) => patchLeg(leg.key, { weight: event.target.value })}
                />
                <span className={cx("num text-right text-read", planned?.field === "usd" ? "text-ask" : "text-fg-strong")} title={planned?.field === "usd" ? (planned.problem ?? undefined) : "This leg's part of the total."}>
                  {planned?.usd != null ? fmtSizeUsd(planned.usd) : "—"}
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost px-0 text-read"
                  disabled={f.legs.length <= MIN_LEGS}
                  title={f.legs.length <= MIN_LEGS ? `A basket has at least ${MIN_LEGS} legs.` : `Remove leg ${i + 1}.`}
                  aria-label={`Remove leg ${i + 1}`}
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
            title={f.legs.length >= MAX_LEGS ? `A basket has at most ${MAX_LEGS} legs.` : "Add a leg."}
            onClick={() => patch({ legs: [...f.legs, { key: nextKey(f.legs), market: "", isBuy: true, weight: "1" }] })}
          >
            + Leg
          </button>
          <span className="min-w-0 truncate text-read text-fg-faint" title="The core checks every leg before it sends the first one and refuses the whole basket when one would be refused.">
            One refused leg refuses the whole basket.
          </span>
        </div>
      </div>
      <div className="w-[248px] shrink-0 space-y-1.5 overflow-y-auto">
        <div className="grid grid-cols-2 gap-2">
          <Field label="Total">
            <NumberInput value={f.total} onChange={(total) => patch({ total })} suffix="usd" invalid={f.total.trim() !== "" && !(Number(f.total) > 0)} />
          </Field>
          <Field label="Slippage" hint={f.maker ? "IOC only" : undefined}>
            <NumberInput value={f.slippage} onChange={(slippage) => patch({ slippage })} suffix="bps" invalid={!f.maker && plan.problem?.startsWith("the slippage") === true} />
          </Field>
        </div>
        <Segmented
          small
          value={f.maker ? "maker" : "ioc"}
          onChange={(value) => patch({ maker: value === "maker" })}
          options={[
            { value: "ioc", label: "IOC", title: "An IOC on every leg, within the slippage cap of the touch: fills now or not at all." },
            { value: "maker", label: "Smart Maker", title: "A post-only Smart Maker on every leg: passive, one Smart Maker per leg." },
          ]}
        />
        <ActionButton className="btn-strong w-full px-2" blocked={plan.blocked} onError={setError} onClick={send}>
          Send basket
        </ActionButton>
        <ErrorLine message={error} />
        <ExecNote paper={paper} />
      </div>
      {f.result && (
        <div className="w-[300px] shrink-0 overflow-y-auto border-l border-line pl-3" data-basket-result>
          <div className="mb-1 flex items-center justify-between">
            <span className="label">Sent · {f.result.how}</span>
            <button type="button" className="btn btn-sm btn-ghost px-1.5 text-read" onClick={() => patch({ result: null })}>
              Clear
            </button>
          </div>
          {f.result.answer.legs.map((leg) => (
            <div key={leg.coin} className="border-t border-line/50 py-1 first:border-t-0">
              <div className="flex items-baseline gap-2 text-read">
                <span className="num min-w-0 flex-1 truncate font-semibold text-fg" title={leg.name}>
                  {leg.name}
                </span>
                <span className={cx("text-caption font-bold uppercase", leg.is_buy ? "text-bid" : "text-ask")}>{leg.is_buy ? "buy" : "sell"}</span>
                <span className="num text-fg-dim">{fmtSizeUsd(leg.usd)}</span>
              </div>
              <div className={cx("num text-read", leg.error ? "text-ask" : "text-fg-faint")}>
                {leg.error ? leg.error : `${leg.size} · ${leg.limit_px ? `IOC limit ${leg.limit_px}` : `Smart Maker #${leg.id}`}`}
              </div>
            </div>
          ))}
          <div className="pt-1 text-read text-fg-faint">Fills are in the Execution log.</div>
        </div>
      )}
    </div>
  );
}

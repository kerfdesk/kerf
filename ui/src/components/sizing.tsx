// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// "$ Risk Sizing": the core turns a dollar risk and a stop distance into a position size, fees
// included, so the loss at the stop never exceeds what was typed.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { deskMoved } from "../askedOn";
import { cx } from "../format";
import { floorUsd } from "../order";
import { deskNow, deskShown, post } from "../store";
import { toast, toastError } from "../toast";
import type { OrderPlan, PctSize } from "../types";
import { positiveNumber } from "../unifiedAccount";
import { sizeAsSet, sizeByShare, sizeCounting } from "./ticket/ticketSize";
import { Field, NumberInput } from "./ui";

/** Asks the core for a size whenever the inputs change (debounced) and every 2 s (price moves). */
export function useRiskSize<T>(body: Record<string, unknown> | null, path = "/api/risk"): { data: T | null; error: string } {
  // the size says which question it answers: until the effect below has run, the one of the market before is still here (LEDGER, 23.12)
  const [answer, setAnswer] = useState<{ key: string; data: T } | null>(null);
  const [error, setError] = useState("");
  const key = body ? `${path} ${JSON.stringify(body)}` : "";
  useEffect(() => {
    setAnswer(null);
    setError("");
    if (!key) return;
    let alive = true;
    const run = () =>
      post<T>(path, JSON.parse(key.slice(path.length + 1)))
        .then((result) => {
          if (alive) {
            setAnswer({ key, data: result });
            setError("");
          }
        })
        .catch((e: Error) => {
          if (alive) {
            setAnswer(null);
            setError(e.message);
          }
        });
    const first = setTimeout(run, 150);
    const timer = setInterval(run, 2000);
    return () => {
      alive = false;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [key, path]);
  return { data: answer?.key === key ? answer.data : null, error };
}

/** The order form's plan (`/api/order/plan`), asked like a risk size. */
export function usePlan(body: Record<string, unknown> | null): { data: OrderPlan | null; error: string } {
  return useRiskSize<OrderPlan>(body, "/api/order/plan");
}

export function RiskFields(props: {
  risk: string;
  setRisk: (value: string) => void;
  stop: string;
  setStop: (value: string) => void;
  leverage: string;
  setLeverage: (value: string) => void;
  maxLeverage?: number;
  stopLabel?: string;
}) {
  return (
    <div className="grid grid-cols-[1fr_1fr_72px] gap-2">
      <Field label="Max risk">
        <NumberInput value={props.risk} onChange={props.setRisk} suffix="$" />
      </Field>
      <Field label={props.stopLabel ?? "Stop distance"}>
        <NumberInput value={props.stop} onChange={props.setStop} suffix="%" />
      </Field>
      <Field label="Lev" hint={props.maxLeverage ? `<=${props.maxLeverage}x` : undefined}>
        <NumberInput value={props.leverage} onChange={props.setLeverage} suffix="x" />
      </Field>
    </div>
  );
}

const SIZE_PCTS = [10, 25, 50, 100];

/**
 * Quick size: 10 / 25 / 50 / 100 % of what the account can put on this market. The core does the
 * margin math (per leg for a pair, with `legB`); the form's size field takes the answer. A spot
 * market has no margin: `local` sizes from the spot wallet instead, on this page.
 */
export function useSizePct(props: { coin: string; legB?: string; beta?: number; onUsd: (usd: number) => void; disabled?: boolean; local?: (pct: number) => { usd: number; note: string } }): { busy: boolean; note: string; off: boolean; pick: (pct: number) => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const market = `${props.coin}|${props.legB ?? ""}`;
  const shown = useRef(market);
  shown.current = market;
  // a note is about the market it was asked for
  useEffect(() => setNote(""), [market]);
  const off = props.disabled === true || !props.coin;
  const pick = async (pct: number) => {
    if (props.local) {
      const sized = props.local(pct);
      setNote(sized.note);
      // a finite figure above zero only: a NaN or an Infinity from a balance not read must never reach the size field
      const usd = positiveNumber(sized.usd);
      if (usd !== null) sizeByShare(() => props.onUsd(floorUsd(usd)));
      else toast(sized.note || `Size ${pct}%: nothing available on ${props.coin}`, "warn");
      return;
    }
    setBusy(true);
    const desk = deskShown();
    const size = sizeAsSet();
    // the two legs of a pair are not the ticket's order
    const counted = props.legB ? null : sizeCounting();
    try {
      const sized = await post<PctSize>("/api/size-pct", { coin: props.coin, pct, leg_b: props.legB, beta: props.beta });
      // the form moved to another market while the core was answering
      if (shown.current !== market) return;
      // so did the desk: a share of the Paper account is no size for the real one
      if (deskMoved(desk, deskNow()) !== null) return;
      // the person has typed a size since: theirs stands
      if (sizeAsSet() !== size) return;
      setNote(sized.note);
      const usd = positiveNumber(sized.usd);
      if (usd !== null) sizeByShare(() => props.onUsd(floorUsd(usd)));
      else toast(sized.note || `Size ${pct}%: no free collateral for ${props.coin} (the account's balance is not read yet, or all of it is in use)`, "warn");
    } catch (e) {
      toastError(`Size ${pct}% not computed`, e);
    } finally {
      counted?.();
      setBusy(false);
    }
  };
  return { busy, note, off, pick };
}

/**
 * What the whole account can put on this market now, in dollars (the core's 100 %; the wallet's on spot): what a percent of the size is a percent of.
 * Asked while `on`, and again every 10 s and at another leverage. Null until it is known.
 */
export function useBuyingPower(props: { coin: string; on: boolean; leverage?: number; local?: (pct: number) => { usd: number; note: string } }): number | null {
  const { coin, on, leverage } = props;
  const [known, setKnown] = useState<{ of: string; usd: number | null } | null>(null);
  const spot = props.local !== undefined;
  const of = `${coin}|${leverage ?? ""}`;
  useEffect(() => {
    if (!on || !coin || spot) return;
    let live = true;
    const ask = async () => {
      const desk = deskShown();
      const answer = await post<PctSize>("/api/size-pct", { coin, pct: 100 }).catch(() => null);
      if (live) setKnown({ of, usd: answer && deskMoved(desk, deskNow()) === null ? positiveNumber(answer.usd) : null });
    };
    void ask();
    const timer = window.setInterval(() => void ask(), 10_000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [on, coin, spot, of]);
  if (!on) return null;
  if (props.local) return positiveNumber(props.local(100).usd);
  return known?.of === of ? known.usd : null;
}

export const SIZE_PCT_STEPS: readonly number[] = SIZE_PCTS;

export function SizePct(props: { coin: string; legB?: string; beta?: number; onUsd: (usd: number) => void; disabled?: boolean; local?: (pct: number) => { usd: number; note: string }; title?: string; /** next to the label */ extra?: ReactNode }) {
  const { busy, note, off, pick } = useSizePct(props);
  return (
    <div className="flex items-center justify-between gap-2" title={note || props.title || "Size from the margin available to this market at its leverage, computed by KERF"}>
      <span className="flex items-center gap-2">
        <span className="label whitespace-nowrap">Quick size</span>
        {props.extra}
      </span>
      <span className="seg-group seg-group-sm grid-flow-col">
        {SIZE_PCTS.map((pct) => (
          <button key={pct} type="button" disabled={off || busy} onClick={() => void pick(pct)} className={cx("seg num px-1.5", off && "cursor-not-allowed opacity-40")}>
            {pct}%
          </button>
        ))}
      </span>
    </div>
  );
}

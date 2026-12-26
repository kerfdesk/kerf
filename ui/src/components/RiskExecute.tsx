// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// EXECUTE on the R:R box itself. It sends what the panel under the chart sends (`placeBox`: a Smart Maker at the touch, or a
// level entry away from it, with the exchange stop and the take-profit ladder) and keeps every guard of the order forms: the
// plan route sizes the box at the moment of the press, a hard Tilt Guard lock refuses new entries, a spot pair, a replay, a
// lost link and stale data refuse it, and an order below the exchange's minimum is not sent. In PAPER nothing asks first; in
// LIVE the order is shown first unless 1-click trading is unlocked, as the panel does.

import { useCallback, useState, type MutableRefObject, type ReactNode } from "react";
import { tickAt } from "../chart";
import type { ChartView } from "../chartView";
import { fmtSizeUsd, fmtTickPx, pxAlone } from "../format";
import { boxConfirm, entryRoute, executeProblem, isRiskKind, planAsk, riskNumbers, withEffectiveRisk, type RiskKind } from "../riskBox";
import { rrRiskPref } from "../deskPrefs";
import { roundedEquity, toNumber, usableEquity } from "../unifiedAccount";
import { deskMoved } from "../askedOn";
import { deskNow, getSnapshot, post, pressOnDesk, useStore } from "../store";
import { repeatedOrder } from "../pressGuard";
import { toast, toastError } from "../toast";
import type { OrderPlan } from "../types";
import { ConfirmDialog } from "./ui";
import { answerBox, boxLock, FrozenNumbers, placeBox, touchOf, type Frozen } from "./RiskBoxPanel";

export interface BoxExecuteInput {
  coin: string;
  name: string;
  szDecimals: number;
  pxMax: number;
  /** a spot pair or a replaying chart: the box is a drawing there */
  spot: boolean;
  replay: boolean;
  view: MutableRefObject<ChartView | null>;
  /** the price of the moment */
  last: () => number;
}

/** What a box sends and in what words, for a test and for the dialog: the side, and the sentence on the confirm button. */
export function confirmLabel(kind: RiskKind, plan: Pick<OrderPlan, "notional_usd">): string {
  return `Place ${kind} · ${fmtSizeUsd(plan.notional_usd)}`;
}

export function useBoxExecute(input: BoxExecuteInput): { execute: (id: string) => Promise<void>; dialog: ReactNode } {
  const { coin, name, szDecimals, pxMax } = input;
  const [asking, setAsking] = useState<Frozen | null>(null);
  const network = useStore((s) => s.hello?.network);
  const fmt = useCallback((px: number) => pxAlone(fmtTickPx(px, szDecimals, pxMax)), [szDecimals, pxMax]);

  const execute = useCallback(
    async (id: string) => {
      const stored = input.view.current?.drawingById(id);
      if (!stored || !isRiskKind(stored.kind) || !stored.rr || !stored.b) return;
      // the second click of a double on the box is not another order
      if (repeatedOrder(`box|${coin}|${id}`)) return;
      const by = pressOnDesk();
      const kind = stored.kind as RiskKind;
      const snapshot = getSnapshot();
      const refuse = (why: string) => toast(`R:R ${kind} not placed: ${why}`, "warn");
      // the box as the panel under the chart sizes it: its own risk, or the 1 % of a small account's equity while the person has set none
      const equity = usableEquity(roundedEquity(snapshot.state?.session.account_value));
      const drawing = withEffectiveRisk(stored, { equity, byHand: rrRiskPref.get() !== "" }).drawing;
      const ask = planAsk(coin, drawing);
      if (typeof ask === "string") return refuse(ask);
      // the plan sizes the box now, with the exchange's own lot and the slippage of its stop
      let plan: OrderPlan;
      let rungs: (OrderPlan | null)[];
      try {
        [plan, ...rungs] = await Promise.all([post<OrderPlan>("/api/order/plan", ask.base), ...ask.rungs.map((rung) => post<OrderPlan>("/api/order/plan", rung).catch(() => null))]);
      } catch (error) {
        toastError(`R:R ${kind} not placed`, error);
        return;
      }
      const moved = deskMoved(by.desk ?? null, deskNow());
      if (moved) return refuse(moved);
      const now = getSnapshot();
      const withdrawable = toNumber(now.state?.session.withdrawable);
      const free = withdrawable === null ? null : Math.round(withdrawable * 100) / 100;
      // an order the exchange would refuse (under its $10 minimum, more margin than is free) is not sent: the same verdict as the button's
      const problem = executeProblem({ spot: input.spot, replay: input.replay, link: now.link === "open", stale: now.state?.stale?.[coin] ?? null, plan, planError: "", free });
      if (problem) return refuse(problem);
      // a hard Tilt Guard lock refuses new entries: nothing is sent while it runs
      const held = boxLock(kind, coin, plan, input.spot);
      if (held) return refuse(held);
      const tick = tickAt(drawing.a.px, szDecimals, pxMax);
      const numbers = riskNumbers(drawing, plan, rungs, equity, free);
      if (!numbers) return refuse("the numbers of the box could not be worked out");
      const frozen: Frozen = { drawing, plan, numbers, route: entryRoute(kind, drawing.a.px, touchOf(coin, input.last(), tick)) };
      if (boxConfirm(snapshot.hello?.exec_mode, now.state?.one_click ?? false) === "send") {
        try {
          await placeBox(frozen, coin, name, fmt, by);
        } catch (error) {
          toastError(`R:R ${kind} not placed`, error);
        }
      } else setAsking(frozen);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [coin, name, szDecimals, pxMax, input.spot, input.replay, fmt],
  );

  const dialog = asking ? (
    <ConfirmDialog order title={`${asking.drawing.kind === "long" ? "Buy" : "Sell"} ${name} · R:R box`} confirmLabel={confirmLabel(asking.drawing.kind as RiskKind, asking.plan)} network={network} onConfirm={() => answerBox(asking, touchOf(coin, input.last(), tickAt(asking.drawing.a.px, szDecimals, pxMax)), coin, name, fmt)} onClose={() => setAsking(null)}>
      <FrozenNumbers frozen={asking} name={name} fmt={fmt} />
    </ConfirmDialog>
  ) : null;
  return { execute, dialog };
}


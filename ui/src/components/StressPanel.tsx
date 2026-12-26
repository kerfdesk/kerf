// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The stress test: every perp mark moved by the same percent, scenario by scenario, with the cross
// positions sharing the account's equity and an isolated position on its own margin. The core
// answers from the account it has read; until it has, it refuses and the panel says so.

import { useEffect, useState } from "react";
import { nameOf } from "../carry";
import { cx, fmtClock, fmtUsd } from "../format";
import { createCell } from "../prefs";
import { crossLiquidationText, DEFAULT_SHOCKS_TEXT, marginSourceText, parseShocks, stressBody, stressRows } from "../stress";
import { post, useStore } from "../store";
import type { StressAnswer } from "../types";
import { ScrollFadeBox } from "./ScrollFade";
import { ActionButton, EmptyState, ErrorLine, useWidth } from "./ui";

interface StressForm {
  shocks: string;
  answer: StressAnswer | null;
  /** when this page got the answer, ms */
  at: number;
}

// kept here, not in the panel: the last answer survives a switch to another tab of the bottom panel
const form = createCell<StressForm>({ shocks: "", answer: null, at: 0 });
const patch = (change: Partial<StressForm>) => form.set({ ...form.get(), ...change });

/** A panel narrower than this (px) draws the stress table without the two figures the ratio is made of. */
const NARROW_BELOW_PX = 900;

export function StressPanel() {
  const f = form.use();
  const markets = useStore((s) => s.marketByCoin);
  const [error, setError] = useState("");
  const parsed = parseShocks(f.shocks);

  const run = async () => {
    if (parsed.problem) throw new Error(parsed.problem);
    const answer = await post<StressAnswer>("/api/positions/stress", stressBody(parsed.shocks));
    patch({ answer, at: Date.now() });
  };

  // the first look at the tab asks for the core's own scenarios; a refusal (the account's value is not known yet) is shown as it is
  useEffect(() => {
    if (form.get().answer) return;
    run().catch((e: Error) => setError(e.message));
    // once, when the tab opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const answer = f.answer;
  // a panel of a workspace is narrow (about 660 px at 1366): the table then keeps what the answer is read from (the move, the P&L, the account after
  // it, the ratio and what it liquidates) and leaves out the two figures the ratio is made of (the cross equity and maintenance, in the tooltip of Ratio)
  const [boxRef, boxWidth] = useWidth<HTMLDivElement>(1000);
  const narrow = boxWidth < NARROW_BELOW_PX;
  const rows = answer ? stressRows(answer, (coin) => nameOf(coin, markets)) : [];
  const cross = answer ? crossLiquidationText(answer) : null;
  return (
    <div ref={boxRef} className="flex h-full min-h-0 flex-col gap-1.5 p-2" data-stress={narrow ? "narrow" : ""}>
      <div className="flex shrink-0 items-center gap-2">
        <span className="label shrink-0">Moves</span>
        <input
          className={cx("field field-sm w-[230px] text-read", parsed.problem && "field-bad")}
          value={f.shocks}
          placeholder={DEFAULT_SHOCKS_TEXT}
          aria-label="Stress test moves in percent"
          title={parsed.problem ?? "Percent moves of every perp mark, separated by commas: up to 12, each above -100% and at most +1000%. Empty runs KERF's own list."}
          onChange={(event) => patch({ shocks: event.target.value })}
          onKeyDown={(event) => event.key === "Enter" && void run().then(() => setError(""), (e: Error) => setError(e.message))}
        />
        <ActionButton className="btn-sm btn-strong px-2 text-read" blocked={parsed.problem} onError={setError} onClick={run}>
          Run
        </ActionButton>
        <span className="min-w-0 flex-1 truncate text-read text-fg-faint" title="Every mark moves by the same percent. Maintenance margin is half of the initial margin at the market's maximum leverage.">
          {answer ? `Account ${fmtUsd(answer.account_value_usd)} · as of ${fmtClock(f.at)}` : "Every perp mark moves by the same percent."}
        </span>
      </div>
      {error && <ErrorLine message={error} />}
      {answer ? (
        <div className="flex min-h-0 flex-1 gap-3">
          <ScrollFadeBox className="min-w-0 flex-1 overflow-auto">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="th" title="The move of every mark.">
                    Move
                  </th>
                  <th className="th text-right" title="What the open positions gain or lose against now.">
                    P&amp;L change
                  </th>
                  <th className="th text-right" title="The whole account after the move: cross equity plus what the isolated positions keep.">
                    Account after
                  </th>
                  {!narrow && (
                    <>
                      <th className="th text-right" title="The equity the cross positions share after the move.">
                        Cross equity
                      </th>
                      <th className="th text-right" title="Maintenance margin of the cross positions after the move.">
                        Cross maint.
                      </th>
                    </>
                  )}
                  <th className="th text-right" title={narrow ? "Maintenance over equity of the cross positions after the move. 100% or more is liquidation. A wider panel also shows the two figures it is made of." : "Maintenance over equity. 100% or more is liquidation."}>
                    Ratio
                  </th>
                  <th className="th" title="What the move liquidates.">
                    Liquidated
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key} className={cx("hover:bg-ink-800/60", row.liquidated && "bg-ask/10")} data-liquidated={row.liquidated ? "yes" : "no"}>
                    <td className={cx("td font-semibold", row.liquidated ? "text-ask" : "text-fg-strong")}>{row.label}</td>
                    <td className={cx("td text-right", row.pnl > 0 ? "text-bid" : row.pnl < 0 ? "text-ask" : "text-fg-dim")}>{row.pnlText}</td>
                    <td className="td text-right">{row.accountAfter}</td>
                    {!narrow && (
                      <>
                        <td className="td text-right">{row.crossEquity}</td>
                        <td className="td text-right">{row.crossMaintenance}</td>
                      </>
                    )}
                    <td className={cx("td text-right", row.liquidated && "text-ask")}>{row.ratio}</td>
                    <td className={cx("td font-sans text-caption font-bold uppercase tracking-wider", row.liquidated ? "text-ask" : "text-fg-faint")}>{row.liquidated ? row.status : "no"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollFadeBox>
          <div className={cx("shrink-0 space-y-1.5 overflow-y-auto border-l border-line pl-3 text-read", narrow ? "w-[200px]" : "w-[250px]")}>
            <div className="flex items-baseline justify-between gap-2" title={cross?.title}>
              <span className="label">Cross liquidated at</span>
              <span className="num font-semibold text-fg">{cross?.text}</span>
            </div>
            <div className="text-read leading-snug text-fg-faint">Maintenance margin: {answer.maintenance_rule}.</div>
            {answer.positions.length === 0 ? (
              <div className="text-read text-fg-faint">No perp positions, so the moves change nothing.</div>
            ) : (
              answer.positions.map((position) => (
                <div key={position.coin} className="border-t border-line/50 pt-1 first:border-t-0" title={`${position.name}: maximum leverage ${position.max_leverage}x`}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="num min-w-0 truncate font-semibold text-fg">{position.name}</span>
                    <span className="text-caption font-bold uppercase tracking-wider text-fg-dim">{position.cross ? "cross" : "isolated"}</span>
                  </div>
                  <div className="num text-read text-fg-faint">{marginSourceText(position)}</div>
                </div>
              ))
            )}
          </div>
        </div>
      ) : (
        <EmptyState name="stress" title={error ? "No stress result yet" : "Running the stress test"} hint={error ? "Press Run to ask again." : "Running KERF's scenarios."} />
      )}
    </div>
  );
}

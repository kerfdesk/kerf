// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The Leak Audit's reading of the core (v1.3), the data of the Cost page of REVIEW (src/components/review/CostPage.tsx): where the day, the
// week or the month lost money to execution - fees, the spread, slippage, the markout of maker fills, funding, the overrun of stops,
// priority fees - for the range, by market and by hour of the day; how close the estimates came; and the card for sharing, in bps only (no
// dollars, no address, no account). Share mode shows the card whatever the button says.

import { useEffect, useState } from "react";
import { accuracyLine, accuracyTitle, accuracyUrl, type EstimateAccuracy } from "../accuracy";
import { explainError } from "../errors";
import { leakCardLines, leaksUrl, paidLeaks, type LeakRange, type Leaks } from "../leaks";
import { get, useStore } from "../store";


const POLL_MS = 20_000;
export const TONE = { cost: "text-ask", gain: "text-bid", none: "text-fg-dim" } as const;

export function useLeaks(range: LeakRange, startH: number): { leaks: Leaks | null; error: string } {
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  const [answer, setAnswer] = useState<{ key: string; leaks: Leaks } | null>(null);
  const [error, setError] = useState("");
  const key = `${range}|${startH}`;
  useEffect(() => {
    let alive = true;
    const ask = () =>
      get<Leaks>(leaksUrl(range, startH))
        .then((leaks) => {
          if (!alive) return;
          setAnswer({ key, leaks: paidLeaks(leaks) });
          setError("");
        })
        .catch((e: unknown) => alive && setError(`Cost not loaded: ${explainError(e)}`));
    ask();
    const timer = setInterval(() => !document.hidden && ask(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [key, range, startH, fills]);
  return { leaks: answer?.key === key ? answer.leaks : null, error };
}

/** How close the estimates of the range came: one line, absent until an estimated order has filled. */
export function EstimatesLine(props: { range: LeakRange; startH: number }) {
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  const [answer, setAnswer] = useState<EstimateAccuracy | null>(null);
  useEffect(() => {
    let alive = true;
    get<EstimateAccuracy>(accuracyUrl(props.range, props.startH))
      .then((data) => alive && setAnswer(data))
      .catch(() => alive && setAnswer(null));
    return () => {
      alive = false;
    };
  }, [props.range, props.startH, fills]);
  const line = answer && answer.range === props.range ? accuracyLine(answer.total) : null;
  if (!answer || !line) return null;
  return (
    <div className="num text-read text-fg-dim" title={accuracyTitle(answer)} data-leak-estimates={answer.total.compared}>
      {line}
    </div>
  );
}

/** The card for sharing: bps of the volume only. */
export function ShareCard(props: { leaks: Leaks; range: LeakRange }) {
  const card = leakCardLines(props.leaks, props.range);
  return (
    <div className="w-[360px] rounded-card border border-line bg-ink-900 p-4" data-leak-card>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-caption font-extrabold tracking-[0.24em] text-fg-strong">KERF</span>
        <span className="text-caption text-fg-faint">Cost</span>
      </div>
      <div className="mt-3 text-read text-fg-dim">{card.title}</div>
      <div className="num text-hero font-semibold text-fg-strong" data-leak-card-total>
        {card.total}
      </div>
      <div className="mt-3 space-y-1">
        {card.lines.map((line) => (
          <div key={line.label} className="num flex items-baseline justify-between gap-2 text-read">
            <span className="font-sans text-fg-dim">{line.label}</span>
            <span className={TONE[line.tone]}>{line.bps}</span>
          </div>
        ))}
      </div>
      {card.foot && <div className="mt-3 truncate text-caption text-fg-faint">{card.foot}</div>}
      <div className="mt-1 text-caption text-fg-faint">of the volume traded · a minus is a gain</div>
    </div>
  );
}

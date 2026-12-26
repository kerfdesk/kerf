// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// "Forecast vs fact" on the Review page (v1.3): what the desk's queue model said of the desk's own Smart Maker orders - the chance of
// a complete fill as a maker within 10, 30 or 60 s - against what happened, in ten buckets of the forecast. A bar is the share that
// was filled, the tick across its column is what was said: a bar that ends at its tick is a forecast that held. The model itself is
// fitted again on these orders after every one of them (`src/queueFit.ts`, `GET /api/queue/fit`).

import { useEffect, useState } from "react";
import { explainError } from "../errors";
import { cx } from "../format";
import { createPref } from "../prefs";
import { FIT_HORIZONS, fitBars, fitHeadline, fitVerdict, type QueueFit } from "../queueFit";
import { get, useStore } from "../store";

type HorizonPref = "10" | "30" | "60";
const horizonPref = createPref<HorizonPref>("kerf.fitHorizon", "30", (value): value is HorizonPref => FIT_HORIZONS.some((h) => String(h) === value));

const POLL_MS = 30_000;

export function useQueueFit(): { fit: QueueFit | null; error: string } {
  const fills = useStore((s) => s.state?.session.fills ?? 0);
  const [fit, setFit] = useState<QueueFit | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const ask = () =>
      get<QueueFit>("/api/queue/fit")
        .then((answer) => {
          if (!alive) return;
          setFit(answer);
          setError("");
        })
        .catch((e: unknown) => alive && setError(`Forecast vs fact not loaded: ${explainError(e)}`));
    ask();
    const timer = setInterval(() => !document.hidden && ask(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [fills]);
  return { fit, error };
}

const pct = (share: number) => `${Math.round(share * 100)}%`;

export function QueueFitCard() {
  const { fit, error } = useQueueFit();
  const horizon = Number(horizonPref.use());
  const bars = fitBars(fit, horizon);
  const drawn = bars.some((bar) => bar.orders > 0);
  return (
    <section className="space-y-2 px-3 py-2 text-read" data-queue-fit={fit ? fit.orders : "waiting"}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-caption uppercase tracking-wide text-fg-faint" title="What the queue model said of this desk's Smart Maker orders when each came to rest, against what happened. The model is fitted again on these orders after every one of them; the model of the recorded tapes keeps the say of 30 orders.">
          Fill forecast vs fact
        </h3>
        <span className="seg-group seg-group-sm ml-auto grid-flow-col" role="group" aria-label="Horizon of the forecast">
          {FIT_HORIZONS.map((value) => (
            <button key={value} type="button" aria-pressed={horizon === value} data-fit-horizon={value} className={cx("seg", horizon === value && "seg-on")} title={`The chance of a complete fill as a maker within ${value} s`} onClick={() => horizonPref.set(String(value) as HorizonPref)}>
              {value} s
            </button>
          ))}
        </span>
      </div>
      {error && !fit && <div className="text-amber">{error}</div>}
      {fit && <div className="text-fg-dim" data-fit-headline>{fitHeadline(fit)}</div>}
      {fit && drawn && (
        <div>
          <div className="flex items-center gap-3 text-caption text-fg-faint">
            <span className="flex items-center gap-1">
              <span className="inline-block h-2.5 w-2 rounded-sm bg-accent/70" /> Filled
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block h-0.5 w-3 bg-fg-strong" /> Forecast
            </span>
          </div>
          <div className="relative mt-1 flex h-28 gap-0.5 border-b border-l border-line" data-fit-bars role="img" aria-label={`Forecast against fact for ${horizon} s, in ten buckets of the forecast`}>
            {bars.map((bar) => (
              <div key={bar.key} className="group relative h-full min-w-0 flex-1" title={bar.title} data-fit-bar={bar.key} data-orders={bar.orders}>
                {bar.filled != null && <span className="absolute inset-x-0.5 bottom-0 rounded-t bg-accent/70 group-hover:bg-accent" style={{ height: `${Math.max(1, bar.filled * 100)}%` }} />}
                {bar.forecast != null && <span className="absolute inset-x-0 h-0.5 bg-fg-strong" style={{ bottom: `calc(${bar.forecast * 100}% - 1px)` }} />}
                {bar.filled != null && (
                  <span className="num absolute inset-x-0 text-center text-caption text-fg-dim" style={{ bottom: `calc(${Math.min(0.86, Math.max(bar.filled, bar.forecast ?? 0)) * 100}% + 3px)` }}>
                    {pct(bar.filled)}
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="num mt-1 flex gap-0.5 text-caption text-fg-faint">
            {bars.map((bar) => (
              <span key={bar.key} className="min-w-0 flex-1 truncate text-center" title={bar.title}>
                {bar.label.replace("%", "")}
              </span>
            ))}
          </div>
          <div className="mt-0.5 text-center text-caption text-fg-faint">Forecast of a complete fill within {horizon} s, % · orders per bucket: {bars.map((bar) => bar.orders).join(" · ")}</div>
        </div>
      )}
      {fit && <div className="text-caption text-fg-faint" data-fit-verdict>{fitVerdict(bars, horizon)}</div>}
    </section>
  );
}

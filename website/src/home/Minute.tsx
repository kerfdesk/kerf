// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useEffect, useRef } from "react";
import { FEES } from "../config";
import { DESCRIPTION, MARKET, ORDER_USD, SECONDS, maker, says } from "./minuteData";

const { takerBps, makerBps } = FEES.markets.standard;
const pct = (bps: number): string => `${(bps / 100).toFixed(3)}%`;
/** the minute takes this long on the page, then stands, then starts again */
const RUN_MS = 13_000;
const HOLD_MS = 5_000;
/** a part that fills is drawn in this much time */
const GROW_MS = 450;
const market = says(MARKET);
const FULL = says(maker(SECONDS));
/** slow at its end */
const ease = (x: number): number => 1 - (1 - Math.max(0, Math.min(1, x))) ** 3;

/** The same order twice, as two bars in one scale: at market, and as a Smart Maker that waits at the best bid. They grow as the orders fill, while they are on the
 *  screen; with less motion, and without scripts, they stand finished. */
export function Minute() {
  const scene = useRef<HTMLDivElement | null>(null);
  const taken = useRef<HTMLDivElement | null>(null);
  const rested = useRef<HTMLDivElement | null>(null);
  const figure = useRef<HTMLSpanElement | null>(null);
  const when = useRef<HTMLSpanElement | null>(null);
  const filling = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const el = scene.current;
    if (!el) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let started = 0;
    let seen = false;
    const write = (node: HTMLElement | null, text: string) => {
      if (node && node.textContent !== text) node.textContent = text;
    };
    const show = (ms: number) => {
      const second = Math.min(SECONDS, (ms / RUN_MS) * SECONDS);
      const order = maker(second);
      const now = says(order);
      // a filled part comes in over GROW_MS, so the bar is what was filled then on the way to what is filled now
      const before = maker(Math.max(0, second - (GROW_MS / RUN_MS) * SECONDS)).filled;
      const last = before === order.filled ? 1 : ease((ms - ((order.lastAt ?? 0) / SECONDS) * RUN_MS) / GROW_MS);
      taken.current?.style.setProperty("--part", String(ease(ms / GROW_MS)));
      rested.current?.style.setProperty("--part", String(before + (order.filled - before) * last));
      write(figure.current, now.fee);
      write(when.current, now.filled);
      write(filling.current, now.filling);
    };
    const tick = (now: number) => {
      if (!started || now - started > RUN_MS + HOLD_MS) started = now;
      show(now - started);
      frame = requestAnimationFrame(tick);
    };
    const go = () => {
      cancelAnimationFrame(frame);
      started = 0;
      if (seen && !still.matches) frame = requestAnimationFrame(tick);
      else if (still.matches) show(RUN_MS + GROW_MS);
    };
    const eye = new IntersectionObserver(
      ([entry]) => {
        if (seen === entry.isIntersecting) return;
        seen = entry.isIntersecting;
        go();
      },
      { threshold: 0.4 },
    );
    // on paper the two bars stand finished, wherever the minute was
    const print = () => {
      cancelAnimationFrame(frame);
      show(RUN_MS + GROW_MS);
    };
    eye.observe(el);
    still.addEventListener("change", go);
    window.addEventListener("beforeprint", print);
    window.addEventListener("afterprint", go);
    return () => {
      cancelAnimationFrame(frame);
      eye.disconnect();
      still.removeEventListener("change", go);
      window.removeEventListener("beforeprint", print);
      window.removeEventListener("afterprint", go);
    };
  }, []);

  return (
    <section id="smart-maker" aria-labelledby="minute-title" className="py-20 lg:pb-[110px] lg:pt-[104px]">
      <div className="page pair">
        <div>
          <h2 id="minute-title" className="h2">
            <span className="lg:block">The same order</span> <span className="lg:block">for a third</span> <span className="lg:block">of the fee</span>
          </h2>
          <p className="lead mt-[22px]">
            A market order pays Hyperliquid {pct(takerBps)}. Smart Maker rests your order at the best price, moves it when the price moves, and pays {pct(makerBps)}.
          </p>
        </div>
        <div className="lg:pt-2">
          <div ref={scene} role="img" aria-label={DESCRIPTION} data-minute>
          <div data-minute-order="market">
            <div className="flex items-baseline justify-between gap-4">
              <b className="text-[18px] font-semibold text-fg sm:text-[20px]">Market order</b>
              <span className="text-[16px] text-fg-dim sm:text-[17px]">filled at once</span>
            </div>
            <div className="mt-3 flex items-center gap-4 sm:gap-[22px]">
              <div ref={taken} className="bar w-[66%] text-bar lg:w-[74.75%]" />
              <span className="bar-figure" data-minute-fee>
                {market.fee}
              </span>
            </div>
          </div>
          <div className="mt-9 sm:mt-11" data-minute-order="maker">
            <div className="flex items-baseline justify-between gap-4">
              <b className="text-[18px] font-semibold text-fg sm:text-[20px]">Smart Maker</b>
              <span ref={when} className="text-[16px] text-fg-dim sm:text-[17px]">
                {FULL.filled}
              </span>
            </div>
            <div className="mt-3 flex items-center gap-4 sm:gap-[22px]">
              {/* a third of the bar above, as its fee is */}
              <div ref={rested} className="bar w-[22%] text-bar-maker lg:w-[24.92%]" />
              {/* the price in the end, and before it, in the same place, how much is filled */}
              <span className="bar-figure">
                <span ref={figure} data-minute-fee>
                  {FULL.fee}
                </span>
                <span ref={filling} className="bar-filling" data-minute-filling>
                  {FULL.filling}
                </span>
              </span>
            </div>
          </div>
          </div>
          <p className="note mt-9">
            A simulated ${ORDER_USD.toLocaleString("en-US")} order at Hyperliquid&rsquo;s base fees. Some orders don&rsquo;t fill in time.
          </p>
        </div>
      </div>
    </section>
  );
}

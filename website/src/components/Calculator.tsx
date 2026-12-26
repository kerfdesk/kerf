// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { estimateSavings, sliderFromVolume, volumeFromSlider } from "../calc";
import type { Baseline } from "../calc";
import { CALC, FEES, repoFile } from "../config";
import { THIRD_PARTY_BPS } from "../otherFees";
import { MAX_ORDER_USD, MEASURED } from "../measured";
import { Ext, SectionHead, cx } from "./ui";

const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** $1,234 / -$1,234; with `signed`, a plus in front of a gain. */
function usd(x: number, signed = false): string {
  const r = Math.round(x);
  const sign = r < 0 ? "−" : signed && r > 0 ? "+" : "";
  return `${sign}$${whole.format(Math.abs(r))}`;
}

/** $250K, $1.04M, $100M */
function compactUsd(v: number): string {
  const trim = (x: number) => String(Number(x.toFixed(2)));
  return v >= 1_000_000 ? `$${trim(v / 1_000_000)}M` : `$${trim(v / 1_000)}K`;
}

const bps = (x: number): string => String(Number(x.toFixed(2)));


const BASELINES: Array<{ id: Baseline; label: string; note: string }> = [
  { id: "native", label: "Native HL Web / TWAP", note: "0 bps builder, taker fills" },
  { id: "third_party", label: `A terminal that adds ${bps(THIRD_PARTY_BPS)} bps`, note: "on every order" },
];

const RATES = { standard: FEES.markets.standard, thirdPartyBuilderBps: THIRD_PARTY_BPS };
const MARKETS = `${MEASURED.slice(0, -1).join(", ")} and ${MEASURED[MEASURED.length - 1]}`;

/**
 * A range input with a filled track. The fill is an SVG rect under the input: an attribute, not an
 * inline style, so it works under `style-src 'self'`.
 */
function Range(props: { id: string; min: number; max: number; step: number; value: number; valueText: string; onChange: (v: number) => void }) {
  const pct = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <div className="relative h-6">
      <svg aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-[10px] h-1 w-full">
        <rect x="0" y="0" width="100%" height="4" rx="2" className="fill-ink-600" />
        <rect x="0" y="0" width={`${pct}%`} height="4" rx="2" className="fill-fg" />
      </svg>
      <input
        id={props.id}
        type="range"
        className="range absolute inset-0"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        aria-valuetext={props.valueText}
        onChange={(e) => props.onChange(Number(e.target.value))}
      />
    </div>
  );
}

function Line(props: { label: ReactNode; note?: ReactNode; value: string; testId: string; strong?: boolean }) {
  return (
    <div className={cx("flex items-baseline justify-between gap-4 px-4 py-3", props.strong && "bg-ink-800/60")}>
      <div className="min-w-0">
        <div className={cx("text-[14px] leading-[21px]", props.strong ? "font-semibold text-fg-strong" : "text-fg")}>{props.label}</div>
        {props.note && <div className="num mt-0.5 text-xs text-fg-dim">{props.note}</div>}
      </div>
      <div data-testid={props.testId} className="num shrink-0 text-[15px] font-semibold text-fg">
        {props.value}
      </div>
    </div>
  );
}

export function Calculator() {
  const { volumeMinUsd: lo, volumeMaxUsd: hi, volumeSliderSteps: steps } = CALC;
  const [volume, setVolume] = useState<number>(CALC.defaultVolumeUsd);
  const [pos, setPos] = useState<number>(() => sliderFromVolume(CALC.defaultVolumeUsd, steps, lo, hi));
  const [shiftPct, setShiftPct] = useState<number>(CALC.defaultShiftPct);
  const [baseline, setBaseline] = useState<Baseline>("native");

  const r = useMemo(() => estimateSavings({ monthlyVolumeUsd: volume, shiftedShare: shiftPct / 100, baseline }, RATES), [volume, shiftPct, baseline]);
  const { takerBps, makerBps } = RATES.standard;
  const wait = takerBps - makerBps - r.savedBps.realistic;
  const range = (x: { pessimistic: number; optimistic: number }) => `${usd(x.pessimistic)} to ${usd(x.optimistic)}`;

  const onSlider = (p: number) => {
    setPos(p);
    setVolume(volumeFromSlider(p, steps, lo, hi));
  };
  const onPreset = (v: number) => {
    setVolume(v);
    setPos(sliderFromVolume(v, steps, lo, hi));
  };

  return (
    <section id="calculator" aria-labelledby="calculator-title" className="screen">
      <div className="page">
        <SectionHead id="calculator-title" title="Savings calculator">
          What resting an order instead of taking is worth on {MARKETS} perps at base-tier fees. The price a resting order gives back while it waits was measured on a recorded order book and is taken off.{" "}
          <a href="/check" className="link">
            Check an account&apos;s real fees
          </a>
          .
        </SectionHead>

        <div className="mt-8 grid gap-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
          {/* inputs */}
          <div className="panel">
            <div className="panel-hd">
              <h3 className="panel-title">Your flow</h3>
            </div>
            <div className="space-y-6 px-4 py-5">
              <div>
                <div className="flex items-baseline justify-between gap-3">
                  <label htmlFor="calc-volume" className="label">
                    Monthly Volume (USD)
                  </label>
                  <output htmlFor="calc-volume" data-testid="volume" className="num text-lg font-semibold text-fg-strong">
                    {compactUsd(volume)}
                  </output>
                </div>
                <div className="mt-2">
                  <Range id="calc-volume" min={0} max={steps} step={1} value={pos} valueText={`${compactUsd(volume)} per month`} onChange={onSlider} />
                </div>
                <div className="seg-group mt-2 grid-cols-4" role="group" aria-label="Monthly volume presets">
                  {CALC.volumePresetsUsd.map((v) => (
                    <button key={v} type="button" aria-pressed={volume === v} className={cx("seg num", volume === v && "seg-on")} onClick={() => onPreset(v)}>
                      {compactUsd(v)}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="flex items-baseline justify-between gap-3">
                  <label htmlFor="calc-shift" className="label">
                    Execution Mix
                  </label>
                  <output htmlFor="calc-shift" data-testid="shift" className="num text-lg font-semibold text-fg-strong">
                    {shiftPct}%
                  </output>
                </div>
                <div className="mt-2">
                  <Range id="calc-shift" min={0} max={100} step={1} value={shiftPct} valueText={`${shiftPct}% of the volume shifted to passive fills`} onChange={setShiftPct} />
                </div>
                <p className="mt-1 text-xs leading-[18px] text-fg-faint">Share of the volume you would rest as a maker instead of taking.</p>
              </div>

              <div>
                <div className="label">Compare Against</div>
                <div className="seg-group mt-2 grid-cols-1 sm:grid-cols-2" role="group" aria-label="Compare against">
                  {BASELINES.map((x) => (
                    <button key={x.id} type="button" aria-pressed={baseline === x.id} className={cx("seg normal-case tracking-normal", baseline === x.id && "seg-on")} onClick={() => setBaseline(x.id)}>
                      <span className="block text-xs">{x.label}</span>
                      <span className="num block text-2xs font-normal text-fg-dim">({x.note})</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* outputs */}
          <div className="panel flex flex-col">
            <div className="panel-hd justify-between">
              <h3 className="panel-title">Estimate</h3>
              <span className="chip">Base-tier rates</span>
            </div>
            <div aria-live="polite" className="flex flex-1 flex-col">
              <div className="grid gap-px border-b border-line bg-line sm:grid-cols-2">
                <div className="bg-ink-850 px-4 py-5">
                  <div className="label">Estimated Monthly Net Savings</div>
                  <div data-testid="net-monthly" className="num mt-2 text-[34px] font-semibold leading-none sm:text-[40px] text-fg">
                    {usd(r.netMonthlyUsd.realistic)}
                  </div>
                  <div data-testid="net-monthly-range" className="num mt-2 text-xs text-fg-faint">
                    {range(r.netMonthlyUsd)}
                  </div>
                </div>
                <div className="bg-ink-850 px-4 py-5">
                  <div className="label">Estimated Annual Net Savings</div>
                  <div data-testid="net-annual" className="num mt-2 text-[34px] font-semibold leading-none sm:text-[40px] text-fg">
                    {usd(r.netAnnualUsd.realistic)}
                  </div>
                  <div data-testid="net-annual-range" className="num mt-2 text-xs text-fg-faint">
                    {range(r.netAnnualUsd)}
                  </div>
                </div>
              </div>

              <div className="divide-y divide-line/60">
                <Line
                  testId="line-saved"
                  label="Saved by resting instead of taking"
                  note={
                    <>
                      {compactUsd(r.shiftedVolumeUsd)} shifted &times; ({bps(takerBps - makerBps)} fee &minus; {bps(wait)} price given back) bps
                    </>
                  }
                  value={usd(r.savedUsd.realistic, true)}
                />
                {baseline === "third_party" && (
                  <Line
                    testId="line-third-party"
                    label="Third-Party Terminal Builder Fee (no longer paid)"
                    note={
                      <>
                        {compactUsd(volume)} &times; {bps(THIRD_PARTY_BPS)} bps
                      </>
                    }
                    value={usd(r.thirdPartyFeeUsd, true)}
                  />
                )}
                <Line
                  testId="line-kerf-fee"
                  label="KERF Builder Fee"
                  note="none on your own resting orders"
                  value={usd(0)}
                />
                <Line
                  testId="line-net"
                  strong
                  label="Net result"
                  note={
                    <>
                      {bps(r.savedBps.pessimistic)} to {bps(r.savedBps.optimistic)} bps of what was shifted, measured
                    </>
                  }
                  value={usd(r.netMonthlyUsd.realistic, true)}
                />
              </div>

              <details className="mt-auto border-t border-line">
                <summary className="flex items-center gap-2 px-4 py-3 text-xs font-semibold text-fg-dim hover:text-fg">
                  <span aria-hidden="true" className="caret text-fg-faint">
                    &#9656;
                  </span>
                  Assumptions &amp; Formula
                </summary>
                <div className="space-y-3 border-t border-line/60 px-4 py-4 text-[14px] leading-[21px] text-fg-dim">
                  <pre className="codeblock">
                    {`shifted = volume x execution_mix
saved   = shifted x (taker - maker - price given back) / 10,000
        = shifted x (${takerBps.toFixed(1)} - ${makerBps.toFixed(1)} - ${bps(wait)}) / 10,000
third   = volume x ${bps(THIRD_PARTY_BPS)} / 10,000   (third-party comparison only)
net     = saved + third`}
                  </pre>
                  <ul className="space-y-2">
                    <li>
                      The price given back is measured: 37,440 orders replayed on the recorded order book of 2-11 December 2025, {MARKETS}, up to <span className="num">{compactUsd(MAX_ORDER_USD)}</span> an order, the part not filled after 90 s
                      taken. The range is a <span className="num">$50K</span> order from a home connection to a <span className="num">$1K</span> order from a server near the exchange. That is a replay of history. Live orders agree with it: on 17 December 2026 resting was cheaper by 2.2 bps, give or take 0.5, over 120 orders of about $12 each way. Orders that small say nothing about large ones.
                    </li>
                    <li>Other markets and larger orders were not measured, so the estimate does not speak for them.</li>
                    <li>
                      Exchange fees are Hyperliquid&apos;s base tier (
                      <Ext href={repoFile("docs/api-spec.md")} className="link">
                        docs/api-spec.md, section 1.4
                      </Ext>
                      ). Your volume tier, staking and referral discounts change them. A Passive TWAP adds a KERF fee of at most <span className="num">{FEES.builderCapBps}</span> bps on its maker fills (
                      <a href="#fees" className="link">
                        Fees
                      </a>
                      ).
                    </li>
                    <li>
                      The third-party comparison takes the lowest rate of{" "}
                      <a href="#costs" className="link">
                        the table above
                      </a>
                      , <span className="num">{bps(THIRD_PARTY_BPS)}</span> bps, on the whole volume. Check the fee you approved for the terminal you use.
                    </li>
                  </ul>
                  <p className="rounded-ctl border border-line bg-ink-900 px-3 py-2.5 text-fg">
                    An estimate, not a promise: a resting order can miss, fill late or fill just before the price moves against it. KERF shows the real cost of each of your orders in its receipt.
                  </p>
                </div>
              </details>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

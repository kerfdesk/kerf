import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { estimateSavings, sliderFromVolume, volumeFromSlider } from "../calc";
import type { Baseline } from "../calc";
import { CALC, FEES, repoFile } from "../config";
import type { MarketMix } from "../config";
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

/** emerald for a gain, red for a cost, neutral for zero: the page's only use of the two colours */
const tone = (x: number): string => (Math.round(x) > 0 ? "text-bid" : Math.round(x) < 0 ? "text-ask" : "text-fg");

const MIXES: Array<{ id: MarketMix; label: string }> = [
  { id: "growth", label: "HIP-3 Growth Mode" },
  { id: "mixed", label: "Mixed" },
  { id: "standard", label: "Standard Perps" },
];

const BASELINES: Array<{ id: Baseline; label: string; note: string }> = [
  { id: "native", label: "Native HL Web / TWAP", note: "0 bps builder, taker fills" },
  { id: "third_party", label: "Typical Third-Party Terminal", note: `${bps(FEES.thirdPartyBuilderBps)} bps builder` },
];

/**
 * A range input with a filled track. The fill is an SVG rect under the input: an attribute, not an
 * inline style, so it works under `style-src 'self'`.
 */
function Range(props: { id: string; min: number; max: number; step: number; value: number; valueText: string; onChange: (v: number) => void }) {
  const pct = ((props.value - props.min) / (props.max - props.min)) * 100;
  return (
    <div className="relative h-6">
      <svg aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-[10px] h-1 w-full">
        <rect x="0" y="0" width="100%" height="4" rx="2" fill="#1e293b" />
        <rect x="0" y="0" width={`${pct}%`} height="4" rx="2" fill="#b6c2d1" />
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

function Line(props: { label: ReactNode; note?: ReactNode; value: string; valueClass: string; testId: string; strong?: boolean }) {
  return (
    <div className={cx("flex items-baseline justify-between gap-4 px-4 py-3", props.strong && "bg-ink-800/60")}>
      <div className="min-w-0">
        <div className={cx("text-[13px] leading-5", props.strong ? "font-semibold text-fg-strong" : "text-fg")}>{props.label}</div>
        {props.note && <div className="num mt-0.5 text-xs text-fg-faint">{props.note}</div>}
      </div>
      <div data-testid={props.testId} className={cx("num shrink-0 text-[15px] font-semibold", props.valueClass)}>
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
  const [mix, setMix] = useState<MarketMix>(CALC.defaultMarketMix);
  const [baseline, setBaseline] = useState<Baseline>("native");

  const r = useMemo(() => estimateSavings({ monthlyVolumeUsd: volume, shiftedShare: shiftPct / 100, marketMix: mix, baseline }, FEES), [volume, shiftPct, mix, baseline]);
  const m = FEES.markets[mix];
  const spreadCredit = m.assumedSpreadBps * FEES.SPREAD_CREDIT_FRACTION;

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
        <SectionHead id="calculator-title" index="04" eyebrow="Calculator" title="Savings calculator">
          What moving taker flow to passive maker fills is worth at base-tier fees, net of the KERF builder fee. An estimate of the fee-and-spread structure, with every assumption written out below.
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
                <p className="mt-1 text-xs leading-[18px] text-fg-faint">Share of the volume shifted from taker fills / native TWAP to KERF passive maker / Passive TWAP.</p>
              </div>

              <div>
                <div className="label">Market Mix</div>
                <div className="seg-group mt-2 grid-cols-1 sm:grid-cols-3" role="group" aria-label="Market mix">
                  {MIXES.map((x) => (
                    <button key={x.id} type="button" aria-pressed={mix === x.id} className={cx("seg normal-case tracking-normal", mix === x.id && "seg-on")} onClick={() => setMix(x.id)}>
                      <span className="block text-xs">{x.label}</span>
                      <span className="num block text-2xs font-normal text-fg-faint">({bps(FEES.markets[x.id].kerfBuilderBps)} bps)</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="label">Compare Against</div>
                <div className="seg-group mt-2 grid-cols-1 sm:grid-cols-2" role="group" aria-label="Compare against">
                  {BASELINES.map((x) => (
                    <button key={x.id} type="button" aria-pressed={baseline === x.id} className={cx("seg normal-case tracking-normal", baseline === x.id && "seg-on")} onClick={() => setBaseline(x.id)}>
                      <span className="block text-xs">{x.label}</span>
                      <span className="num block text-2xs font-normal text-fg-faint">({x.note})</span>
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
                  <div data-testid="net-monthly" className={cx("num mt-2 text-[34px] font-semibold leading-none sm:text-[40px]", tone(r.netMonthlyUsd))}>
                    {usd(r.netMonthlyUsd)}
                  </div>
                </div>
                <div className="bg-ink-850 px-4 py-5">
                  <div className="label">Estimated Annual Net Savings</div>
                  <div data-testid="net-annual" className={cx("num mt-2 text-[34px] font-semibold leading-none sm:text-[40px]", tone(r.netAnnualUsd))}>
                    {usd(r.netAnnualUsd)}
                  </div>
                </div>
              </div>

              <div className="divide-y divide-line/60">
                <Line
                  testId="line-saved"
                  label="Fee & Spread Saved (Maker vs Taker)"
                  note={
                    <>
                      {compactUsd(r.shiftedVolumeUsd)} shifted &times; ({bps(m.takerBps - m.makerBps)} fee + {bps(spreadCredit)} spread) bps
                    </>
                  }
                  value={usd(r.feeAndSpreadSavedUsd, true)}
                  valueClass={tone(r.feeAndSpreadSavedUsd)}
                />
                {baseline === "third_party" && (
                  <Line
                    testId="line-third-party"
                    label="Third-Party Terminal Builder Fee (no longer paid)"
                    note={
                      <>
                        {compactUsd(volume)} &times; {bps(FEES.thirdPartyBuilderBps)} bps
                      </>
                    }
                    value={usd(r.thirdPartyFeeUsd, true)}
                    valueClass={tone(r.thirdPartyFeeUsd)}
                  />
                )}
                <Line
                  testId="line-kerf-fee"
                  label="KERF Builder Fee"
                  note={
                    <>
                      {compactUsd(volume)} &times; {bps(m.kerfBuilderBps)} bps, on the whole volume
                    </>
                  }
                  value={usd(-r.kerfBuilderFeeUsd)}
                  valueClass={tone(-r.kerfBuilderFeeUsd)}
                />
                <Line
                  testId="line-net"
                  strong
                  label="Net result"
                  note={<>{bps(r.netBps)} bps of the monthly volume</>}
                  value={usd(r.netMonthlyUsd, true)}
                  valueClass={tone(r.netMonthlyUsd)}
                />
              </div>

              <details className="mt-auto border-t border-line">
                <summary className="flex items-center gap-2 px-4 py-3 text-xs font-semibold uppercase tracking-[0.08em] text-fg-dim hover:text-fg">
                  <span aria-hidden="true" className="caret text-fg-faint">
                    &#9656;
                  </span>
                  Assumptions &amp; Formula
                </summary>
                <div className="space-y-3 border-t border-line/60 px-4 py-4 text-[13px] leading-5 text-fg-dim">
                  <pre className="codeblock">
                    {`shifted = volume x execution_mix
saved   = shifted x ((taker - maker) + spread x ${FEES.SPREAD_CREDIT_FRACTION}) / 10,000
kerf    = volume x kerf_builder / 10,000
third   = volume x ${bps(FEES.thirdPartyBuilderBps)} / 10,000   (third-party comparison only)
net     = saved - kerf + third`}
                  </pre>
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse">
                      <thead>
                        <tr>
                          <th className="th pl-0">Base-tier rates, bps</th>
                          <th className="th px-1.5 text-right sm:px-3">Taker</th>
                          <th className="th px-1.5 text-right sm:px-3">Maker</th>
                          <th className="th px-1.5 text-right sm:px-3">KERF</th>
                          <th className="th pr-0 text-right">Assumed spread</th>
                        </tr>
                      </thead>
                      <tbody>
                        {MIXES.map((x) => {
                          const k = FEES.markets[x.id];
                          return (
                            <tr key={x.id} className={x.id === mix ? "text-fg-strong" : undefined}>
                              <td className="td pl-0">{x.label}</td>
                              <td className="td num px-1.5 text-right sm:px-3">{k.takerBps.toFixed(2)}</td>
                              <td className="td num px-1.5 text-right sm:px-3">{k.makerBps.toFixed(2)}</td>
                              <td className="td num px-1.5 text-right sm:px-3">{k.kerfBuilderBps.toFixed(2)}</td>
                              <td className="td num pr-0 text-right">{k.assumedSpreadBps.toFixed(2)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <ul className="space-y-2">
                    <li>
                      Exchange fees are Hyperliquid's base tier (
                      <Ext href={repoFile("docs/api-spec.md")} className="link">
                        docs/api-spec.md, section 1.4
                      </Ext>
                      ). They are tier-dependent: your volume tier, staking and referral discounts change them. &ldquo;Mixed&rdquo; is half the volume on each of the other two. HIP-3 markets without growth mode (
                      <span className="num">
                        {FEES.hip3NoGrowth.takerBps.toFixed(2)} / {FEES.hip3NoGrowth.makerBps.toFixed(2)}
                      </span>{" "}
                      bps) are not modelled.
                    </li>
                    <li>
                      Spread is an assumption, not a measurement: a quoted spread of <span className="num">{FEES.markets.growth.assumedSpreadBps.toFixed(1)}</span> bps on HIP-3 growth-mode markets and{" "}
                      <span className="num">{FEES.markets.standard.assumedSpreadBps.toFixed(1)}</span> bps on standard perps, of which the estimate credits half per shifted dollar: the half a taker pays to cross. The other half, which a
                      resting order may earn, is not credited.
                    </li>
                    <li>The KERF builder fee is charged on the whole monthly volume, shifted or not. Every dollar not shifted is assumed to fill exactly as it does today.</li>
                    <li>
                      The estimate uses KERF&rsquo;s Standard-tier fee, what an account pays below <span className="num">$25M</span> of volume in 14 days. The fee is lower above that, and <span className="num">0.0</span> bps for an account in the Pro or Desk tier that joined through KERF&rsquo;s referral code; this estimate does not model it (the table is under{" "}
                      <a href="#fees" className="link">
                        Fees
                      </a>
                      ).
                    </li>
                    <li>
                      The third-party comparison assumes a builder fee of <span className="num">{bps(FEES.thirdPartyBuilderBps)}</span> bps on the whole volume and the same taker fills as the native baseline. Check the fee you approved for the
                      terminal you use.
                    </li>
                  </ul>
                  <p className="rounded-ctl border border-line bg-ink-900 px-3 py-2.5 text-fg">
                    This estimates the fee-and-spread structure only. The realized result depends on fill behaviour and on your account tier: passive orders can miss, fill late or be adversely selected. KERF measures the real number per
                    trade in the built-in Execution Scorecard.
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

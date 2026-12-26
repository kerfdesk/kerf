// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import type { ReactNode } from "react";
import { FEES, VIP, repoFile } from "../config";
import { OTHER_FEES_CHECKED, OTHER_FEES } from "../otherFees";
import { Ext, SectionHead } from "./ui";

/** The order both tables are said for, USD. */
const ORDER_USD = 10_000;
const usd = (bps: number): string => (bps === 0 ? "$0" : `$${((bps / 10_000) * ORDER_USD).toFixed(2)}`);
const order = `$${ORDER_USD.toLocaleString("en-US")}`;
const kerfBps = FEES.markets.standard.kerfBuilderBps;

const FREE = [
  "Market and limit orders: ticket, chart, DOM, hotkeys",
  "Your Smart Maker, Ladder, Iceberg, pairs and baskets",
  "Stops, take-profits, closes, Flatten all",
  "Orders your bot sends itself, AI proposals you confirm",
  "Charts, Review, Replay, paper trading, updates",
];
const PAID: { what: string; how: string }[] = [
  { what: "Passive TWAP", how: "on what its limit orders fill" },
  { what: "A bot asks KERF to work its order", how: "Smart Maker or slices, on what the limit orders fill" },
];

function Row(props: { name: ReactNode; value: ReactNode; strong?: boolean }) {
  return (
    <tr>
      <th scope="row" className={`td text-left font-normal ${props.strong ? "text-fg-strong" : "text-fg-dim"}`}>
        {props.name}
      </th>
      <td className={`td num whitespace-nowrap text-right ${props.strong ? "text-fg-strong" : "text-fg"}`}>{props.value}</td>
    </tr>
  );
}

/** What a person pays KERF for and what they do not, and the same order in other apps. On the second screen: nobody has to look for it. */
export function Costs() {
  return (
    <section id="costs" aria-labelledby="costs-title" className="border-t border-line pb-12 pt-6 sm:pb-16 sm:pt-12">
      <div className="page">
        <SectionHead id="costs-title" title="KERF adds $0 to almost everything">
          You pay Hyperliquid its usual fee. No subscription. You pay KERF in two places only.
        </SectionHead>
        <div className="mt-6 grid items-start gap-3 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
          <div className="panel" data-costs="kerf">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className="th" scope="col">
                    What you do
                  </th>
                  <th className="th text-right" scope="col">
                    KERF&rsquo;s fee
                  </th>
                </tr>
              </thead>
              <tbody>
                {FREE.map((name) => (
                  <Row key={name} name={name} value={usd(0)} />
                ))}
                {PAID.map((row) => (
                  <Row
                    key={row.what}
                    strong
                    name={
                      <>
                        <span className="font-semibold">{row.what}</span>
                        <span className="block text-fg-dim">{row.how}</span>
                      </>
                    }
                    value={
                      <>
                        {kerfBps} bps
                        <span className="block text-fg-dim">
                          {usd(kerfBps)} on {order}
                        </span>
                      </>
                    }
                  />
                ))}
              </tbody>
            </table>
            <p className="border-t border-line px-3 py-3 text-[14px] leading-[21px] text-fg-dim">
              The rate is {FEES.markets.growth.kerfBuilderBps} bps on HIP-3 growth-mode markets and falls from $25M of 14-day volume. KERF also earns when you open Hyperliquid with the code{" "}
              <Ext href={VIP.referralUrl} className="link">
                {VIP.referralCode}
              </Ext>
              : Hyperliquid pays that from its own fee, and you pay Hyperliquid 4% less on your first $25M.{" "}
              <Ext href={repoFile("docs/fees.md")} className="link">
                Every rate
              </Ext>
            </p>
          </div>
          <div className="panel" data-costs="apps">
            <table className="w-full border-collapse">
              <thead>
                <tr>
                  <th className="th" scope="col">
                    A {order} perp order by hand
                  </th>
                  <th className="th text-right" scope="col">
                    Added fee
                  </th>
                </tr>
              </thead>
              <tbody>
                <Row name="Hyperliquid's own app" value={usd(0)} />
                <Row strong name={<span className="font-semibold">KERF</span>} value={usd(0)} />
                {OTHER_FEES.map((app) => (
                  <Row
                    key={app.name}
                    name={
                      <>
                        {app.name}{" "}
                        <Ext href={app.source} className="link" label={`${app.name}: its page about the fee`}>
                          {app.bps} bps
                        </Ext>
                      </>
                    }
                    value={
                      <>
                        {usd(app.bps)}
                        {app.before && <span className="block text-fg-dim">{app.before}</span>}
                      </>
                    }
                  />
                ))}
              </tbody>
            </table>
            <p className="border-t border-line px-3 py-3 text-[14px] leading-[21px] text-fg-dim">
              What each app adds to Hyperliquid&rsquo;s fee: published rates, checked on <span className="whitespace-nowrap">{OTHER_FEES_CHECKED}</span>. They change, so look at the app&rsquo;s own page before you decide.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

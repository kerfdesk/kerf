// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import type { ReactNode } from "react";
import { FEES, VIP, repoDir, repoFile } from "../config";
import { OTHER_FEES_CHECKED, OTHER_FEES } from "../otherFees";
import { Ext, SectionHead } from "./ui";

const growth = FEES.markets.growth;
const standard = FEES.markets.standard;
const rates = OTHER_FEES.map((app) => app.bps);
const f2 = (x: number) => x.toFixed(2);

const ROWS: Array<{ label: string; other: ReactNode; kerf: ReactNode }> = [
  {
    label: "Builder fee",
    other: (
      <>
        <span className="num">
          {Math.min(...rates).toFixed(1)} - {Math.max(...rates).toFixed(1)} bps
        </span>{" "}
        on every order
      </>
    ),
    kerf: (
      <>
        <span className="num text-fg-strong">{growth.kerfBuilderBps} bps</span> HIP-3 growth mode
        <br />
        <span className="num text-fg-strong">{standard.kerfBuilderBps} bps</span> standard
        <br />
        <span className="text-fg-faint">at the Standard tier: less from $25M of 14-day volume, see below</span>
      </>
    ),
  },
  {
    label: "Hard cap you approve",
    other: <>Set by the terminal. Check the fee you approved.</>,
    kerf: (
      <>
        <span className="num text-fg-strong">{FEES.builderCapPct}</span>, enforced by the exchange
      </>
    ),
  },
  {
    label: "Revocation",
    other: <>On Hyperliquid, at any time</>,
    kerf: <>On Hyperliquid, at any time</>,
  },
  {
    label: "Subscription",
    other: <>Varies</>,
    kerf: <span className="num text-fg-strong">${FEES.subscriptionUsd}</span>,
  },
  {
    label: "Maker fill of a Passive TWAP or a bot's Smart Maker vs taker on Hyperliquid directly, HIP-3 growth mode, base fee tier",
    other: <>Depends on the fee</>,
    kerf: (
      <span className="num">
        {f2(growth.makerBps)} + {f2(growth.kerfBuilderBps)} builder = {f2(growth.makerBps + growth.kerfBuilderBps)} vs {f2(growth.takerBps)} bps
      </span>
    ),
  },
  {
    label: "Maker fill of a Passive TWAP or a bot's Smart Maker vs taker on Hyperliquid directly, standard perps, base fee tier",
    other: <>Depends on the fee</>,
    kerf: (
      <span className="num">
        {f2(standard.makerBps)} + {f2(standard.kerfBuilderBps)} builder = {f2(standard.makerBps + standard.kerfBuilderBps)} vs {f2(standard.takerBps)} bps
      </span>
    ),
  },
];

// A valid request body for POST /api/ext/v1/signals (docs/openapi.yaml, schema Signal).
const SIGNAL_EXAMPLE = `POST http://127.0.0.1:8787/api/ext/v1/signals
Authorization: Bearer <trade token>
Content-Type: application/json

{
  "signal_id": "tv-BTC-twap-44",
  "action": "passive_twap",
  "coin": "BTC",
  "side": "buy",
  "size_usd": 2000,
  "duration_min": 30,
  "mode": "carry",
  "price_guard": 99000,
  "source": "tv-strategy"
}`;

const EXAMPLES = ["python-signal-bridge.py", "tradingview-local-adapter.py", "telegram-alert-forwarder.py", "python-passive-twap.py"];

export function Economics() {
  return (
    <section id="fees" aria-labelledby="fees-title" className="screen">
      <div className="page">
        <SectionHead id="fees-title" title="Fees, and the local API">
          What you pay KERF is one fee: a Hyperliquid builder fee on the post-only fills of a Passive TWAP and of an order your bot asks KERF to fill (your own Smart Maker, limit and market orders, ladders, stops and emergency closes pay none), which falls with your 14-day volume or, for a high-volume account that joined through KERF&rsquo;s referral code, is waived. Hyperliquid also pays KERF a part of its own fee for accounts that joined with that code. No subscription. A
          release build without a builder address does not compile, so the fee path is the same in every official binary.
        </SectionHead>

        <div className="mt-8 grid gap-3 lg:grid-cols-2">
          <div className="panel flex flex-col">
            <div className="panel-hd">
              <h3 className="panel-title">Builder fee comparison</h3>
            </div>
            <dl className="divide-y divide-line/60 sm:hidden">
              {ROWS.map((r) => (
                <div key={r.label} className="px-3 py-3">
                  <dt className="label">{r.label}</dt>
                  <dd className="mt-2 grid grid-cols-[92px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[14px] leading-[21px]">
                    <span className="text-fg-faint">Third-party</span>
                    <span className="text-fg-dim">{r.other}</span>
                    <span className="text-fg-faint">KERF</span>
                    <span className="text-fg">{r.kerf}</span>
                  </dd>
                </div>
              ))}
            </dl>
            <div className="hidden overflow-x-auto sm:block">
              <table className="w-full min-w-[480px] table-fixed border-collapse">
                <colgroup>
                  <col className="w-[30%]" />
                  <col className="w-[32%]" />
                  <col className="w-[38%]" />
                </colgroup>
                <thead>
                  <tr>
                    <th className="th" scope="col">
                      <span className="sr-only">Item</span>
                    </th>
                    <th className="th" scope="col">
                      Typical third-party terminals
                    </th>
                    <th className="th text-fg" scope="col">
                      KERF
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {ROWS.map((r) => (
                    <tr key={r.label}>
                      <th scope="row" className="td text-left font-normal text-fg-dim">
                        {r.label}
                      </th>
                      <td className="td text-fg-dim">{r.other}</td>
                      <td className="td text-fg">{r.kerf}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-auto border-t border-line px-3 py-3 text-xs leading-[18px] text-fg-faint">
              The third-party range is what {OTHER_FEES.map((app) => app.name).join(", ").replace(/, ([^,]*)$/, " and $1")} publish, read on {OTHER_FEES_CHECKED}: check the fee you approved for the terminal you use. KERF's rates are base-tier figures from{" "}
              <Ext href={repoFile("docs/api-spec.md")} className="link">
                docs/api-spec.md
              </Ext>
              ; exchange fees depend on your tier.
            </p>
          </div>

          <div id="extensions" className="panel flex scroll-mt-28 flex-col lg:scroll-mt-20">
            <div className="panel-hd justify-between">
              <h3 className="panel-title">Local Extensions API</h3>
              <span className="chip font-mono">127.0.0.1 only</span>
            </div>
            <div className="flex flex-1 flex-col gap-3 px-4 py-4">
              <p className="text-[15px] leading-6 text-fg-dim">
                Scripts on the same computer start KERF's engines through a local HTTP API. Separate read-only and trade tokens. A signal is idempotent by its <span className="code">signal_id</span>: a retried webhook never starts a second task.
              </p>
              <pre className="codeblock" aria-label="Example: a passive_twap signal">
                <code>{SIGNAL_EXAMPLE}</code>
              </pre>
              <div className="flex flex-wrap gap-2">
                <Ext href={repoFile("docs/openapi.yaml")} className="src-link" label="docs/openapi.yaml on GitHub">
                  <span className="truncate">docs/openapi.yaml</span>
                  <span className="chip border-line py-0">OpenAPI 3.1</span>
                </Ext>
                <Ext href={repoDir("examples/extensions")} className="src-link" label="examples/extensions on GitHub">
                  <span className="truncate">examples/extensions/</span>
                </Ext>
              </div>
              <p className="mt-auto text-xs leading-[18px] text-fg-faint">
                Python examples, standard library only: <span className="font-mono text-[14px]">{EXAMPLES.join(" · ")}</span>
              </p>
            </div>
          </div>
        </div>

        <div id="vip-tiers" className="panel mt-3 flex scroll-mt-28 flex-col lg:scroll-mt-20">
          <div className="panel-hd justify-between">
            <h3 className="panel-title">KERF&rsquo;s fee by your 14-day volume</h3>
            <span className="chip num">Volume-Tiered VIP</span>
          </div>
          <dl className="divide-y divide-line/60 sm:hidden">
            {VIP.tiers.map((tier) => (
              <div key={tier.id} className="px-3 py-3">
                <dt className="label">{tier.name}</dt>
                <dd className="mt-2 grid grid-cols-[92px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[14px] leading-[21px]">
                  <span className="text-fg-faint">14-day volume</span>
                  <span className="text-fg-dim">{tier.volume}</span>
                  <span className="text-fg-faint">KERF&rsquo;s fee</span>
                  <span className="num text-fg-strong">{tier.fee}</span>
                </dd>
              </div>
            ))}
          </dl>
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full min-w-[480px] table-fixed border-collapse">
              <colgroup>
                <col className="w-[38%]" />
                <col className="w-[24%]" />
                <col className="w-[38%]" />
              </colgroup>
              <thead>
                <tr>
                  <th className="th" scope="col">
                    Tier
                  </th>
                  <th className="th" scope="col">
                    14-day volume
                  </th>
                  <th className="th text-fg" scope="col">
                    KERF&rsquo;s builder fee
                  </th>
                </tr>
              </thead>
              <tbody>
                {VIP.tiers.map((tier) => (
                  <tr key={tier.id}>
                    <th scope="row" className="td text-left font-normal text-fg-dim">
                      {tier.name}
                    </th>
                    <td className="td text-fg-dim">{tier.volume}</td>
                    <td className="td num text-fg-strong">{tier.fee}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="space-y-2 border-t border-line px-3 py-3 text-xs leading-[18px] text-fg-faint">
            <p>
              For an account in the Pro or Desk tier that is bound to the code <span className="num">{VIP.referralCode}</span>, KERF waives its own fee, so the order carries no builder field, while the account&rsquo;s own cumulative traded volume is below <span className="num">$1B</span>; from there the Pro or Desk rate applies again. A Standard account pays the standard schedule with or without the code. Join with{" "}
              <Ext href={VIP.referralUrl} className="link">
                {VIP.referralUrl}
              </Ext>{" "}
              or press Apply Code in Setup&rsquo;s VIP Fee Tier card.
            </p>
            <p>
              What you approve once is unchanged: <span className="num">{FEES.builderCapPct}</span> at most covers every tier, and the exchange enforces it. The tier is read from Hyperliquid every 10 minutes; a volume that cannot be read counts as Standard. The rates are the ones in{" "}
              <Ext href={repoFile("crates/hl-core/src/builder.rs")} className="link">
                builder.rs
              </Ext>
              . The waiver has been tested against a local mock exchange, not with real orders.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import { ORDER_TYPES, dollars, orderCost } from "../calc";
import { FEES, VIP } from "../config";
import { Ext } from "../components/ui";
import { OTHER_FEES, checkedOn } from "../otherFees";
import { TICKET_SAYS } from "../pages";
import { ROSE, SECONDS, maker, says } from "./minuteData";

/** the order every sum of the two sections is for */
const USD = 10_000;
const ORDER = `$${USD.toLocaleString("en-US")}`;
const { takerBps, makerBps, kerfBuilderBps } = FEES.markets.standard;
const pct = (bps: number): string => `${(bps / 100).toFixed(3)}%`;
const off = VIP.referralOffPct;
const market = (addedBps: number, offPct = 0): string => dollars(orderCost({ usd: USD, exchangeBps: takerBps, addedBps, offPct }).totalUsd);

/** What KERF adds, as large as the page can say it, and the same order in other apps. The one ink band of the page. */
export function FeeBand() {
  return (
    <section id="fees" aria-labelledby="fees-title" className="on-ink overflow-hidden bg-ink-950 text-fg">
      <div className="page grid gap-12 py-16 lg:grid-cols-[minmax(0,0.457fr)_minmax(0,0.543fr)] lg:gap-[70px] lg:pb-[104px] lg:pt-[100px]">
        <div>
          <p className="cut -ml-[0.035em] text-[clamp(150px,20.8vw,300px)] leading-[0.8] tracking-[-0.06em] text-lime" aria-hidden="true">
            $0
          </p>
          <h2 id="fees-title" className="h2 mt-9 lg:mt-12 lg:!text-[clamp(36px,3.06vw,44px)]">
            <span className="lg:block">KERF adds nothing</span> <span className="lg:block">to almost everything</span>
          </h2>
          <p className="lead mt-5 max-w-[470px]">Market, limit, stops, closes, Smart Maker, your bot&rsquo;s own orders, charts and review: $0. You pay Hyperliquid its usual fee.</p>
        </div>
        <div>
          <table className="fee-table" data-fees="apps">
            <caption>One {ORDER} market order</caption>
            <thead>
              <tr>
                <th scope="col">App</th>
                <th scope="col">The app adds</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              <tr className="fee-ours">
                <th scope="row">KERF, with the code</th>
                <td>$0</td>
                <td>{market(0, off)}</td>
              </tr>
              <tr className="fee-ours">
                <th scope="row">KERF</th>
                <td>$0</td>
                <td>{market(0)}</td>
              </tr>
              <tr>
                <th scope="row">Hyperliquid&rsquo;s own app</th>
                <td>$0</td>
                <td>{market(0)}</td>
              </tr>
              {OTHER_FEES.map((app) => (
                <tr key={app.name}>
                  <th scope="row">
                    {app.name}
                    {app.before && <small> {app.before}</small>}
                  </th>
                  <td>{dollars((USD * app.bps) / 10_000)}</td>
                  <td>{market(app.bps)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-[22px] text-[15px] leading-[1.5] text-fg-faint">
            KERF charges in two places, {dollars((USD * kerfBuilderBps) / 10_000)} per {ORDER}: passive TWAP, and orders your bot asks KERF to fill. A passive TWAP splits an order over time and rests in the book; what is left at the end is taken at the market price, and KERF adds nothing to that part. Other apps&rsquo; published rates, checked on {checkedOn()}.
          </p>
          <p className="mt-5">
            <a href="/features#costs" className="btn btn-main">
              Every rate and source
            </a>
          </p>
        </div>
      </div>
    </section>
  );
}

/** Every kind of order with its sum, and what the referral code changes. */
export function FeeTables() {
  return (
    <section aria-labelledby="orders-title" className="py-20 lg:py-[110px]">
      <div className="page pair">
        <div>
          <h2 id="orders-title" className="h2">
            With our code Hyperliquid&rsquo;s own fee is {off}% lower
          </h2>
          <p className="lead mt-[22px]">
            The code {VIP.referralCode} takes {off}% off Hyperliquid&rsquo;s fee on your first {VIP.referralUntil}, if your account has no code yet. Hyperliquid pays us a part of its fee for it, and you still pay less.
          </p>
          <p className="mt-7">
            <Ext href={VIP.referralUrl} className="btn max-sm:w-full">
              Join Hyperliquid with the code
            </Ext>
          </p>
        </div>
        <div>
          <table className="fee-table !text-[15px] sm:!text-[17px]" data-fees="kerf">
            <caption>What a {ORDER} order costs in KERF</caption>
            <thead>
              <tr>
                <th scope="col">What you send</th>
                <th scope="col">KERF adds</th>
                <th scope="col">Total</th>
                <th scope="col">Total with the code {VIP.referralCode}</th>
              </tr>
            </thead>
            <tbody>
              {ORDER_TYPES.map((row) => {
                const plain = orderCost({ usd: USD, exchangeBps: row.exchangeBps, addedBps: row.kerfBps });
                const coded = orderCost({ usd: USD, exchangeBps: row.exchangeBps, addedBps: row.kerfBps, offPct: off });
                const from = row.atLeast ? "from " : "";
                return (
                  <tr key={row.name}>
                    <th scope="row">{row.name}</th>
                    <td className="fee-kerf">{dollars(plain.addedUsd)}</td>
                    <td>
                      {from}
                      {dollars(plain.totalUsd)}
                    </td>
                    <td>
                      {from}
                      {dollars(coded.totalUsd)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="note mt-5">
            Perps at Hyperliquid&rsquo;s base fees, {pct(takerBps)} and {pct(makerBps)}. Limit-type rows are for the part that fills as a limit order.
          </p>
          <p className="note mt-3" data-fees="spread">
            These sums are the fee alone. The order ticket also counts half the spread: a market order pays it, {TICKET_SAYS.market} in all, and Smart Maker gains it, {TICKET_SAYS.maker}. The price can move while Smart Maker waits: in the simulated minute above it went up ${ROSE}, and the order came to {says(maker(SECONDS)).total}.
          </p>
        </div>
      </div>
    </section>
  );
}

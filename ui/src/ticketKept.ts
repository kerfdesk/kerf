// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The ticket's Smart Maker, Market and Passive TWAP forms through a reload of the tab: everything but the size, which src/formKept.ts keeps. The kind and
// the side of the order, the ladder, the breakout, the iceberg and the limit order are kept where they live. The price of a limit order is not kept: it
// goes with the best one, as on another market.
import { formLike, stopChecks } from "./formLike.ts";
import { keepForm } from "./kept.ts";
import { ticketCoin } from "./linkStore";
import { forNextMarket, getSnapshot, setMakerForm, setTwapForm, sizesWereAnew, subscribeStore, type MakerForm } from "./store";
import { makerFormPatch, type TradingDefaults } from "./tradingDefaults";

const settingsOf = (form: MakerForm): Omit<MakerForm, "sizing" | "usd" | "coins" | "risk" | "riskPct"> => {
  const { sizing: _sizing, usd: _usd, coins: _coins, risk: _risk, riskPct: _riskPct, ...rest } = form;
  return rest;
};

/** Called once, when the desk page starts. Answers what the ticket is given when the defaults of Setup arrive: what was kept stands over them. */
export function keepTicket(settled: () => boolean): (defaults: TradingDefaults) => Partial<MakerForm> {
  const { makerForm, twapForm } = getSnapshot();
  const elsewhere = () => forNextMarket(getSnapshot());
  const makerKept = keepForm<MakerForm>("form.maker", {
    get: () => getSnapshot().makerForm,
    put: (form) => setMakerForm(settingsOf(form as MakerForm)),
    subscribe: subscribeStore,
    valid: formLike(makerForm, { sizing: ["usd", "size", "risk", "risk_pct"], joinBest: [true, false], ...stopChecks() }),
    market: ticketCoin,
    elsewhere: (form) => forNextMarket({ makerForm: form, twapForm: elsewhere().twapForm }).makerForm,
    settled,
  });
  keepForm("form.twap", {
    get: () => getSnapshot().twapForm,
    put: setTwapForm,
    subscribe: subscribeStore,
    valid: formLike(twapForm, { mode: ["carry", "strict_passive", "catch_up"], ...stopChecks() }),
    market: ticketCoin,
    elsewhere: (form) => forNextMarket({ makerForm: elsewhere().makerForm, twapForm: form }).twapForm,
  });
  return (defaults) => ({ ...makerFormPatch(defaults), ...(makerKept && !sizesWereAnew() ? settingsOf(getSnapshot().makerForm) : {}) });
}

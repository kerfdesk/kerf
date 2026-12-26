# Fees

## What KERF costs

**KERF adds $0 to almost every order.** You pay Hyperliquid its usual fee. No subscription.

| What you do | KERF's fee |
| --- | --- |
| Market and limit orders: ticket, chart, DOM, hotkeys | $0 |
| Your Smart Maker, Ladder, Iceberg, pairs and baskets | $0 |
| Stops, take-profits, closes, Flatten all | $0 |
| Orders your bot sends itself, AI proposals you confirm | $0 |
| Charts, Review, Replay, paper trading, updates | $0 |
| **Passive TWAP**, on what its limit orders fill | 0.5 bps, $0.50 on $10,000 |
| **A bot asks KERF to work its order** (Smart Maker, slice), on what the limit orders fill | 0.5 bps, $0.50 on $10,000 |

The last two rows are the only places where you pay KERF. The rate is 0.2 bps on HIP-3 growth-mode markets and falls
from $25M of 14-day volume. KERF also earns when you open Hyperliquid with the code `KERF`: Hyperliquid pays that from
its own fee, and you pay Hyperliquid 4% less on your first $25M. Every rate and the code behind it: below.

**The same $10,000 perp order, sent by hand.** What each app adds to Hyperliquid's fee:

| App | Added fee |
| --- | --- |
| Hyperliquid's own app | $0 |
| **KERF** | **$0** |
| Insilico Terminal | $1.00 ([1 bps](https://docs.insilicoterminal.com/documentation/setup/adding-hyperliquid)) |
| Hyperdash | $1.50 before cashback ([1.5 bps](https://hyperdash.com/learn/hyperdash-vs-insilico-terminal)) |
| Phantom | $5.00 ([5 bps](https://help.phantom.com/hc/en-us/articles/42292249388307)) |

Published rates, checked on 2026-12-26. They change, so look at the app's own page before you decide.

## Which orders carry the fee

KERF earns a Hyperliquid builder fee on one kind of order only: a post-only order of a
Passive TWAP, and of a Smart Maker or a slice that a bot asked for over the API. Since 1.3.0 everything else pays KERF
nothing. It still carries KERF's builder code at a fee of 0, as in 1.2 every order carried the code,
so the exchange counts it as KERF's:

- your own Smart Maker, on one venue or split across several, and a passive close;
- Scaled Ladder, Iceberg, pairs and baskets, and a conditional entry;
- your own limit and market orders, from the ticket, the DOM, the chart and the hotkeys;
- an order that crosses the book: an IOC, and what a Passive TWAP takes at the end of its time;
- stop-losses and take-profits, Flatten all and every emergency close;
- an order of the local API that no algorithm works, an AI agent's proposal you confirm, and a
  copied order.

No code at all goes on a stop-loss's first request and on every emergency close (a close must not
wait on a fee), on an entry sent with its stops as one group, on a Pro or Desk account bound to the
referral code (below), and on an account that has not approved KERF's builder. If the exchange
refuses the code at a fee of 0, the order goes again at once without it, and for the rest of the
session such orders go without the code. Nothing is refused to you over it.

The ticket says which it is before you send: a Passive TWAP shows the maker fee plus KERF's,
your Smart Maker shows `no KERF fee` beside the maker fee.

If you have no Hyperliquid account yet, opening one with the code `KERF`
(<https://app.hyperliquid.xyz/join/KERF>) is optional and takes 4% off Hyperliquid's fees on your
first $25M of volume, by Hyperliquid's documentation. Hyperliquid pays KERF a part of its fees for
it; the price for you is lower, not higher.

On the fills that do carry it, the fee follows your account's 14-day trading volume on Hyperliquid
(Volume-Tiered VIP, since 1.1.0):

| Tier | 14-day volume | KERF's builder fee |
| --- | --- | --- |
| Standard | below $25M | 0.5 bps (0.2 bps on HIP-3 growth-mode markets) |
| Pro | $25M to below $100M | 0.2 bps on every market |
| Desk | $100M and more | 0.1 bps on every market |
| Pro or Desk that joined through KERF's referral code | as above | 0.0 bps |

- The last row. KERF waives its own fee for an account in the Pro or Desk tier that is bound to
  the referral code `KERF`, so the order carries no `builder` field. Hyperliquid pays KERF a part
  of its own fee for such an account. This holds while the account's cumulative traded volume (the
  `cumVlm` the exchange reports in its referral answer) is below $1B; from $1B on the Pro or Desk
  rate applies again. A Standard account pays the standard schedule whether it came through the
  referral or not. Join with <https://app.hyperliquid.xyz/join/KERF> (code `KERF`), or
  press `Apply Code KERF` in Setup's VIP Fee Tier card, which binds the code to an account that has
  none.
- The boundaries are exact: $25,000,000 of 14-day volume is Pro, $100,000,000 is Desk, and a
  cumulative $1,000,000,000 is "cap reached". A volume that cannot be read, or is older than 24
  hours, is Standard.
- You approve the same cap as before, `0.005%`, once: it covers every tier, and the exchange
  enforces it.
- KERF's fee is separate from Hyperliquid's own fees, which the exchange charges as usual from
  your own tier.

At the Standard tier a maker fill of an algorithm always stays cheaper than a taker fill:

| Market | Exchange taker | Exchange maker | Builder | Maker + builder | Edge before spread |
| --- | --- | --- | --- | --- | --- |
| HIP-3, growth mode (`xyz:NVDA`, `xyz:SP500`) | 0.90 bps | 0.30 bps | 0.20 bps | 0.50 bps | +0.40 bps |
| Crypto perps (BTC, ETH, ...) | 4.50 bps | 1.50 bps | 0.50 bps | 2.00 bps | +2.50 bps |
| HIP-3 without growth mode (`xyz:GOLD`) | 9.00 bps | 3.00 bps | 0.50 bps | 3.50 bps | +5.50 bps |

These are base-tier rates (the builder column is the Standard tier; at Pro and Desk the maker plus
builder total is lower still); your own tier, staking and referral discounts are read from your
account (`userFees`, every 10 minutes, again after a minute while unknown) and every market is
priced at them: the radar's net edges, sizing by risk, the maker savings, the carry forecast and
the paper exchange. Tasks already running keep the rates they started with. Setup shows them as
"Fee tier in every estimate" with the 14-day volume behind them, or says the base tier is in use.
You approve a hard cap of `0.005%` once (*Setup*, step 2: one of the two signatures behind
Approve in Wallet).
The exchange enforces it and you can revoke it at any time. Every savings number in the UI is net
of the fee, and paper mode charges the same rates by the same rule.

## One cost calculation

Since 1.3.0 every cost number of the desk comes from one module
([`cost.rs`](../crates/hl-core/src/cost.rs); the page uses a port of it that is tested against
the same vectors): the ticket's fee line, the Execution Journal, the Scorecard, the Costs and Results pages of Review
and the two MCP tools `estimate_cost` and `explain_fill`. A fill's cost is its fees (the
exchange's and KERF's, apart), its price against the mid when its order was sent, the move of
the market between opening the ticket and sending, and the funding of the position.

`kerf cost reconcile --address 0x...` checks that calculation against the exchange: it reads the
public fill history of any account (no key), prices every fill from the account's own fee
schedule and compares it with the fee Hyperliquid reported, fill by fill and in total. See
[Commands](commands.md).

## Fee transparency

The official builds are funded in two ways and no other:

- the builder fee, on the filled notional of the post-only orders of Passive TWAP and of a bot's
  Smart Maker: 0.5 bps (0.2 bps on HIP-3 growth-mode markets) below $25M of 14-day volume, 0.2 bps
  from $25M, 0.1 bps from $100M, and nothing from $25M for an account bound to the code `KERF`;
- Hyperliquid's referral program, for an account that joined with the code `KERF`: Hyperliquid pays
  KERF a part of its own fee. The code takes 4% off Hyperliquid's fee on your first $25M.

No subscription, no spread mark-up, no order-flow sale, no telemetry.

- It pays for itself on entry. 0.1-0.5 bps is 2-10x below a 1 bps builder fee (the protocol allows up to 10 bps on perps). A Passive
  TWAP fill pays maker + builder, which stays below the taker fee it replaces on every market in
  the table above; your own Smart Maker pays the maker fee alone.
- It is checked by the type system. Orders reach the exchange only as a `CertifiedOrderBatch`
  ([`builder.rs`](../crates/hl-core/src/builder.rs)): every order is a `FeeStampedOrder` whose
  adaptive rate (tier + tenths of a bp) is a mandatory field. The same stamp feeds the savings
  tracker, book impact, pairs and the ladder, and invariant tests in all three crates check it.
  The VIP tier is part of that rule, not a setting: `effective_builder_f` in the same file takes
  the account's volume and says what the order carries. An order leaves without a `builder`
  field in two ways, and each is a typed answer of the rule: an `Exempt`, which only
  `builder::exemption` can make (the order is not a post-only order of an algorithm), and a
  `VipWaiver` (the referral waiver). `FeeStamp::exempt` and `FeeStamp::waived` are the only
  stamps that send no builder field in a release build, and the tests of all three crates fail
  if any other path does, or if an order the rule exempts carries the code.
- Release builds cannot change it. A release binary has no setting that zeroes the fee or changes
  the builder address: not in Setup, `kerf.toml`, a command-line flag or an environment variable
  (the only zeroes are the rule's own: an order that is not a post-only order of an algorithm,
  and the referral waiver above, which the rule decides from the exchange's own numbers for
  your account, not from a setting). The
  override exists only in developer builds (debug, or the `dev-custom-builder` feature). A release
  build without the publisher's `DEFAULT_BUILDER_ADDRESS` does not compile (a const assertion);
  `dev-allow-empty-builder` is the escape hatch for local tests, and
  [`release.yml`](../.github/workflows/release.yml) refuses to use it.
- Two files to read. The fee is attached in one and the signing code lives in the other. There is
  no obfuscation, no encrypted string, no binary blob and no network check: read it, build it,
  compare checksums.
- The Scorecard (the Fee savings row of Desk Health) puts the KERF fee paid next to the execution value it bought, in
  dollars, every session.

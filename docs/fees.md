# Fees

KERF earns a Hyperliquid builder fee on filled notional. Since 1.1.0 it follows your account's
14-day trading volume on Hyperliquid (Volume-Tiered VIP):

| Tier | 14-day volume | KERF's builder fee |
| --- | --- | --- |
| Standard | below $25M | 0.5 bps (0.2 bps on HIP-3 growth-mode markets) |
| Pro | $25M to below $100M | 0.2 bps on every market |
| Desk | $100M and more | 0.1 bps on every market |
| Pro or Desk that joined through KERF's referral code | as above | 0.0 bps |

- The last row. A builder fee and Hyperliquid's referral program cannot both apply to one trade, so
  for an account in the Pro or Desk tier that is bound to the referral code `KERF` the order
  carries no `builder` field at all, and the exchange pays KERF through its referral program
  instead. This holds while the account's cumulative traded volume (the `cumVlm` the exchange
  reports in its referral answer) is below $1B; from $1B on the Pro or Desk rate applies again. A Standard account pays the standard schedule whether it came
  through the referral or not. Join with <https://app.hyperliquid.xyz/join/KERF> (code `KERF`), or
  press `Apply Code KERF` in Setup's VIP Fee Tier card, which binds the code to an account that has
  none.
- The boundaries are exact: $25,000,000 of 14-day volume is Pro, $100,000,000 is Desk, and a
  cumulative $1,000,000,000 is "cap reached". A volume that cannot be read, or is older than 24
  hours, is Standard.
- You approve the same cap as before, `0.005%`, once: it covers every tier, and the exchange
  enforces it.
- KERF's fee is separate from Hyperliquid's own fees, which the exchange charges as usual from
  your own tier.

At the Standard tier a maker fill always stays cheaper than a taker fill:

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
"Fees in every estimate" with the 14-day volume behind them, or says the base tier is in use.
You approve a hard cap of `0.005%` once (*Setup*, step 2: one of the two signatures behind
Approve in Wallet).
The exchange enforces it and you can revoke it at any time. Every savings number in the UI is net
of the fee, and paper mode charges the same rates.

## Fee transparency

The official builds are funded by the builder fee and nothing else, on filled notional: 0.5 bps
(0.2 bps on HIP-3 growth-mode markets) below $25M of 14-day volume, 0.2 bps from $25M, 0.1 bps
from $100M; and, for an account in those two tiers that joined through KERF's referral code,
Hyperliquid's referral program in place of the builder fee (see [Fees](#fees)). No subscription,
no spread mark-up, no order-flow sale, no telemetry.

- It pays for itself on entry. 0.1-0.5 bps is 2-10x below a 1 bps builder fee, a common default
  in Hyperliquid integrations (the protocol allows up to 10 bps on perps). A Smart Maker fill pays
  maker + builder, which stays below the taker fee it replaces on every market in the table above.
- It is checked by the type system. Orders reach the exchange only as a `CertifiedOrderBatch`
  ([`builder.rs`](../crates/hl-core/src/builder.rs)): every order is a `FeeStampedOrder` whose
  adaptive rate (tier + tenths of a bp) is a mandatory field. The same stamp feeds the savings
  tracker, book impact, pairs and the ladder, and invariant tests in all three crates check it.
  The VIP tier is part of that rule, not a setting: `effective_builder_f` in the same file takes
  the account's volume and says what the order carries. The one way an order leaves without a
  `builder` field is the referral waiver, and it is a typed answer: a `VipWaiver` can only be made
  by that rule, `FeeStamp::waived` is the only stamp that sends no builder field in a release
  build, and the tests of all three crates fail if any other path does.
- Release builds cannot change it. A release binary has no setting that zeroes the fee or changes
  the builder address: not in Setup, `kerf.toml`, a command-line flag or an environment variable
  (the only zero is the referral waiver above, which the rule decides from the exchange's own
  numbers for your account, not from a setting). The
  override exists only in developer builds (debug, or the `dev-custom-builder` feature). A release
  build without the publisher's `DEFAULT_BUILDER_ADDRESS` does not compile (a const assertion);
  `dev-allow-empty-builder` is the escape hatch for local tests, and
  [`release.yml`](../.github/workflows/release.yml) refuses to use it.
- Two files to read. The fee is attached in one and the signing code lives in the other. There is
  no obfuscation, no encrypted string, no binary blob and no network check: read it, build it,
  compare checksums.
- The Execution Scorecard puts the KERF fee paid next to the execution value it bought, in
  dollars, every session.

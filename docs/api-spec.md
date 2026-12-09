# Hyperliquid API notes for KERF

Last updated 2026-12-02 (v1.1.0). First verified on 2026-11-20 against the official
documentation (`hyperliquid.gitbook.io/hyperliquid-docs`), the official Python SDK
(`hyperliquid-dex/hyperliquid-python-sdk`, `utils/signing.py` and its test vectors) and live public
requests to mainnet and testnet; sections added later were checked the same way. Every statement
below is marked:

- **[doc]** - stated by the official docs or SDK source
- **[live]** - observed in a live request made for this project
- **[open]** - not confirmed yet: it needs a funded account or a condition that has not occurred

What v1.1.0 added to this file (2.6, 3.24 to 3.27 and the desk's routes at the end of section 9)
was checked against the documentation and KERF's local mock of the exchange. Nothing of it was run
with real funds, so what it says of the real exchange's answers is **[doc]** or **[open]**.

Endpoints: mainnet `https://api.hyperliquid.xyz` / `wss://api.hyperliquid.xyz/ws`,
testnet `https://api.hyperliquid-testnet.xyz` / `wss://api.hyperliquid-testnet.xyz/ws`.

---

## 1. HIP-3 markets

### 1.1 Discovery

| Request (`POST /info`) | Returns |
| --- | --- |
| `{"type":"perpDexs"}` | Array of dexs. Element 0 is `null` (the validator-operated dex). The array index is the `perp_dex_index`. Each entry: `name`, `fullName`, `deployer`, `feeRecipient`, `assetToStreamingOiCap`, funding settings. |
| `{"type":"metaAndAssetCtxs","dex":"xyz"}` | `[meta, ctxs]` for one dex. `meta.universe[i]` and `ctxs[i]` describe the same market; `i` is `index_in_meta`. `meta.collateralToken` is the spot token index of the collateral (0 = USDC). |
| `{"type":"allPerpMetas"}` | All metas in one response (no contexts). Not used: on testnet it is 660 KB. |
| `{"type":"l2Book","coin":"xyz:NVDA"}` | Book snapshot, same as for validator perps. |

`meta.universe[i]` fields **[live]**: `name` (always `"{dex}:{symbol}"` for HIP-3), `szDecimals`,
`maxLeverage`, `marginTableId`, and optionally `growthMode: "enabled"`, `deployerFeeScale` (string),
`lastFeeScaleChangeTime`, `onlyIsolated`, `marginMode` (`"noCross"` / `"strictIsolated"`), `isDelisted`.

`ctxs[i]` fields: `markPx`, `oraclePx`, `midPx` (nullable), `funding`, `openInterest`, `dayNtlVlm`,
`prevDayPx`, `premium` (nullable), `impactPxs` (nullable).

Mainnet snapshot **[live]**: 11 dexs (`""`, `xyz`, `flx`, `vntl`, `hyna`, `km`, `abcd`, `cash`, `para`,
`mkts`, `io`), 567 markets, 332 of them HIP-3. `xyz` has 147 markets, 133 in growth mode.

### 1.2 Asset id for orders - **[doc]** + **[live]**

```
validator perp : asset = index_in_meta
HIP-3 perp     : asset = 100000 + perp_dex_index * 10000 + index_in_meta
```

| Market | Network | dex index | index in meta | asset id |
| --- | --- | --- | --- | --- |
| `BTC` | mainnet | 0 | 0 | 0 |
| `BTC` | testnet | 0 | 3 | 3 |
| `xyz:XYZ100` | mainnet | 1 | 0 | 110000 |
| `xyz:NVDA` | mainnet | 1 | 2 | 110002 |
| `xyz:SP500` | mainnet | 1 | 52 | 110052 |
| `xyz:XYZ100` | testnet | 65 | 0 | 750000 |

Pitfall: both the dex index and the index in meta differ between networks, and `perpDexs` can
contain `null` entries. Asset ids must be derived at runtime (`hl-core/src/hip3.rs`), never
hard-coded. `kerf doctor` shows the derived ids hash correctly: testnet recovered our signer for an
order on asset 750000.

### 1.3 Tick and lot size - **[doc]**

There is no fixed tick. A perp price may have at most 5 significant figures and at most
`6 - szDecimals` decimals; integer prices are always valid. Sizes have at most `szDecimals` decimals.
So the tick depends on the price level (`xyz:NVDA`, szDecimals 3: 0.01 above $100, 0.001 below).
Trailing zeros must be stripped before signing. Implemented and tested in `hl-core/src/px.rs`.

HIP-3 stocks trade in fractional shares: `xyz:NVDA` lot = 0.001, `xyz:XYZ100` lot = 0.0001.

Minimum order value is $10 ("Order must have minimum value of $10."). This matters for hedging
partial fills: a hedge crumb below $10 cannot be sent and is carried until it adds up.

### 1.4 Fees and growth mode - **[doc]** formula, **[live]** confirmation

Port of the docs' "Fee formula for developers" (`hip3::fee_rates`):

```
scale  = deployerFeeScale < 1 ? 1 + deployerFeeScale : 2 * deployerFeeScale     (HIP-3 only)
growth = growthMode ? 0.1 : 1                                                   (HIP-3 only)
taker  = userCrossRate * scale * growth * (1 - referralDiscount)
maker  = userAddRate * growth * (maker > 0 ? scale * (1 - referralDiscount) : 1)
```

`userCrossRate` / `userAddRate` / `activeReferralDiscount` come from `{"type":"userFees","user":...}`
(base tier: 0.045% / 0.015%).

| Market type | taker | maker |
| --- | --- | --- |
| validator perp (BTC, ETH...) | 4.5 bps | 1.5 bps |
| HIP-3, fee scale 1.0, growth mode (`xyz:NVDA`, `xyz:SP500`) | 0.9 bps | 0.3 bps |
| HIP-3, fee scale 1.0, no growth mode (`xyz:GOLD`) | 9 bps | 3 bps |

Confirmed on real fills **[live]**: maker fills on `xyz:NVDA` paid 0.288 bps (0.3 bps less a 4%
referral discount); a taker fill on `xyz:GOLD` (no growth mode) paid 7.0 bps, consistent with a
0.035% tier x 2.

What this means for KERF: on growth-mode markets the whole taker-vs-maker fee gap is 0.6 bps. A
flat 1 bps builder fee would erase it, so KERF uses an adaptive builder fee (section 2.5): 0.2 bps
there, 0.5 bps elsewhere, and a maker fill always stays cheaper than a taker fill. The
`SavingsTracker` and the Smart Maker form show the resulting "fee edge before spread" for the
selected market.

Not handled: the aligned-quote discount for dexs whose collateral is an aligned stablecoin
(`flx`, `vntl`, `km` use token 360). If that token qualifies as aligned, their real taker fee is
about 20% lower than we display. **[open]**

### 1.5 Margin on HIP-3 dexs - **[doc]**

Each dex has its own margin. Collateral must be moved to the dex (`sendAsset`) or the account must
use an abstraction mode (`userSetAbstraction` / `agentSetAbstraction`, values `disabled`,
`unifiedAccount`, `portfolioMargin`; `userDexAbstraction` is deprecated). The terminal does not
change the account mode: without funds on the dex, orders fail with "Insufficient margin".
Positions are read per dex: `{"type":"clearinghouseState","user":...,"dex":"xyz"}`.

### 1.6 HIP-3 on testnet - **[live]**

Testnet has 287 dexs, including `xyz` (dex index 65, 70 markets), so the code paths work there.
But the books are not real: `xyz:NVDA` showed 219.00 / 372.62 with mark 267.97 and oracle 212.87.
So test execution on testnet with `BTC` / `ETH` / `SOL`, and check HIP-3 discovery, books and fees
read-only on mainnet (`kerf scan`).

---

## 2. Builder code (adaptive: 0.0 to 0.5 bps, by the account's volume tier)

### 2.1 Approval - **[doc]**, signature format verified **[live]**

User-signed action; it must be signed by the master account, not an agent:

```
domain      { name: "HyperliquidSignTransaction", version: "1",
              chainId: <signatureChainId>, verifyingContract: 0x0 }
primaryType "HyperliquidTransaction:ApproveBuilderFee"
types       (string hyperliquidChain, string maxFeeRate, address builder, uint64 nonce)

action = { "type": "approveBuilderFee", "hyperliquidChain": "Mainnet" | "Testnet",
           "signatureChainId": "0x66eee", "maxFeeRate": "0.005%",
           "builder": "0x...", "nonce": <ms> }
body   = { "action": action, "nonce": <same ms>, "signature": {r, s, v} }
```

`signatureChainId` may be any chain; when signing in a browser wallet it must be the chain the
wallet is on. Query the approved cap with `{"type":"maxBuilderFee","user":...,"builder":...}`
(returns `0` when nothing is approved). A user can hold at most 10 approvals.

Requirements for the builder address: at least 100 USDC of perps account value, and the `standard`
account abstraction mode.

### 2.2 On orders - **[doc]**

```
{ "type": "order", "orders": [...], "grouping": "na",
  "builder": { "b": "0x<lowercase address>", "f": 10 } }
```

`f` is in tenths of a basis point: `f = 10` is 1 bp = 0.01%. Cap: 0.1% on perps (`f <= 100`),
1% on spot. The docs also allow `"s": [{b, s}]` to split the fee among up to 5 sub-builders.
The builder field is part of the signed payload (it is inside the hashed action).

### 2.3 HIP-3 - **[live]**

Builder codes work on HIP-3 exactly as on validator perps. Real mainnet fills seen while checking
this: `xyz:GOLD` and `xyz:DRAM` fills with `builderFee` = exactly 5.000 bps of notional. The fill's `fee`
includes the builder fee; `builderFee` shows the builder's part. Fees are charged in the dex
collateral.

### 2.4 `modify` / `batchModify` have no builder field - **[doc]**, effect **[live]** on testnet

Only the `order` action carries `builder`. `batchModify` is `{type, modifies: [{oid, order}]}`
with no builder field in the docs or the SDK. Whether an order re-priced with `batchModify` keeps
the builder code of the original is not documented. On testnet it does **[live]**:
`kerf verify-builder` saw 23 of 23 fills with the exact builder fee, the fills of orders moved
with `batchModify` included. On mainnet the in-place move has not been exercised with real orders
**[open]**: the mainnet session of 2026-11-27 re-priced by cancel and replace.

This matters because the Smart Maker re-prices constantly. What the code does should a modified
order ever fill without the fee:

1. Each fill reports `builderFee`. If a fill of an order that went through `batchModify` carries
   no builder fee while a builder is configured, the engine flags it and switches to
   cancel + new `order` (which carries the code), for itself and for every later chase.
2. `RepriceMode::CancelReplace` costs two requests instead of one.

First thing to check on a funded testnet account: `kerf verify-builder --network testnet` (README,
"Live on testnet"). It re-prices a builder-coded order with `batchModify`, gets the modified order
filled (passively if possible, otherwise with one more `batchModify` using `always_place` into an
IOC, section 3.4) and compares its `builderFee` with a control fill of a plain `order`.

### 2.5 Adaptive fee grid used by the terminal (the Standard tier)

| Tier | Markets | `f` | Fee | Maker + builder vs taker (base tier) |
| --- | --- | --- | --- | --- |
| Growth | HIP-3 with `growthMode: "enabled"` | 2 | 0.2 bps | 0.30 + 0.20 = 0.50 vs 0.90 -> +0.40 bps |
| Standard | validator perps, HIP-3 without growth mode | 5 | 0.5 bps | 1.50 + 0.50 = 2.00 vs 4.50 -> +2.50 bps |

The approval requested from the user is the larger rate, `maxFeeRate = "0.005%"`. The tier is
read from `meta.universe[i].growthMode` at discovery time and again every 10 minutes. `doctor`
verified both `{b, f: 5}` on a validator perp and `{b, f: 2}` on an HIP-3 market against the
testnet API.

### 2.6 Volume-Tiered VIP and the referral code KERF - KERF's own rule, reads **[doc]**, real effect **[open]**

Since v1.1.0 the `f` of section 2.2 follows the account's 14-day volume
(`effective_builder_f`, `crates/hl-core/src/builder.rs`):

| Tier | 14-day volume | `f` | Account bound to the code `KERF`, cumulative volume below $1B |
| --- | --- | --- | --- |
| Standard | below $25M | 5 (growth-mode HIP-3: 2) | the same: 5 (growth: 2) |
| Pro | $25M to below $100M | 2 on every market | no `builder` field: 0.0 bps |
| Desk | $100M and more | 1 on every market | no `builder` field: 0.0 bps |

The boundaries are exact: $25,000,000 is Pro, $100,000,000 is Desk, and a cumulative volume of
exactly $1,000,000,000 is "cap reached", so the Pro or Desk `f` applies again. A volume that is not
a number, was never read or is older than 24 hours is Standard: the fee is charged rather than
assumed away. The approval of 2.1 does not change: `0.005%` covers 5, 2 and 1.

- **[doc]**, as the design relies on it: a builder fee and the referral program are exclusive on
  one trade. For the referral to count, the signed order carries no `builder` field at all, so the
  waiver is the absence of the field, not `f: 0`. Where this applies the exchange pays KERF through
  its referral program. **[open]**: no real order without a builder field has been sent, so the
  waiver's real effect on fills (and the referral credit) is unseen.
- The inputs, both off the trading thread for the active account: `{"type":"referral","user":...}`
  gives `referredBy.code` (compared to `KERF` without regard to case) and `cumVlm`, the cumulative
  volume the referral program counts for the account; `{"type":"userFees","user":...}` gives
  `dailyUserVlm`, of which the last 14 rows are summed, `userCross + userAdd`. Both must answer
  (15 s each). They are read at start and every 10 minutes; after a failure 30 s later, doubling to
  10 minutes; a minute is left after any HTTP 429 of this desk. The numbers are kept in
  `kerf-fee-tier.json` (`{"schema_version": 1, ...}`, per `network:address`, the newest 16), so a
  restart while the exchange is down keeps the tier it knew, within the 24 hours above.
- `setReferrer`: `{"type":"setReferrer","code":"KERF"}`, an L1 action signed by the agent like an
  order, sent only by `POST /api/referral/apply` (a click on `Apply Code KERF`), in LIVE only and
  for the code `KERF` only. KERF does not send it to an account that is already bound to `KERF`
  (nothing is sent), nor to one bound to another code (the desk refuses in words), and it passes the exchange's own refusal on in words. Its wire shape and
  signature are fixed by a test with a literal MessagePack and action hash, signature recovery on
  both networks included. **[open]**: that the real exchange takes `setReferrer` from an agent
  key, and what it answers for an account that cannot be bound, is from the documentation; it is
  not part of `kerf doctor`.
- Verified against the mock exchange (`mock_fee_tier_tests.rs`), which answers `referral`,
  `userFees` with `dailyUserVlm` and `setReferrer`: a Standard account sends `f: 5`; a Pro account
  under the code sends no `builder` field and the order's impact is 0 bps; a Pro account without it
  sends `f: 2`; a Desk account past $1B sends `f: 1`; the apply flow with a wrong code, the
  exchange's refusal text, repeating and the next order without a builder field; an account bound
  to another code; a restart from the kept numbers with the exchange failing.

---

## 3. Orders, modify, rate limits

### 3.1 `Alo` - **[doc]**

`{"limit":{"tif":"Alo"}}` is post-only. If it would match it is rejected with
`"Post only order would have immediately matched, bbo was {bid}@{ask}."`; it never takes.
The docs recommend batching ALO orders separately from IOC/GTC because ALO-only batches are
prioritized by validators.

### 3.2 Modify - **[doc]**

`batchModify` replaces an order atomically and returns the status of the new order (new `oid`).
Optional `"a": true` (`always_place`) places the new order even if the cancel failed; without it
the new order must be ALO, or a non-executable GTC which is converted to ALO. `"a": false` must be
omitted, not sent. If the original is already filled or canceled the response is an error
("Cannot modify canceled or filled order"); the engine then waits for the fill stream before
re-posting.

The replacement gets exactly the size the request names, so a fill of the original that is on its
way when the request is sent (or happens while it travels) is not taken off it: if the replacement
fills too, the task over-fills by that fill. Live, the Smart Maker therefore uses `batchModify` only
when even a full fill of the original could not over-fill (an iceberg slice with room) or when no
fill can be in flight (no unexplained print at its price, the order not at the touch, the re-price
not a step back, the previous replaced order already reported); otherwise it cancels, waits for
the final status, and places again. What is left is bounded: less than one order (the old order's
unfilled size known at the decision minus one lot), zero for an iceberg slice with
`remaining >= 2 x slice - lot`. Engine fuzzer, 10,000 live episodes: 6 over-fills, worst 27.5% of
the size; 26-28% of live re-prices go out as cancel + replace. That bound assumes the final status
arrives within the 2 s the chase waits for it: with the order and fill streams stalled 3-6 s now
and then, the fast mode re-posts on stale fills (by design it then goes on with the fills seen)
and over-filled 72 of 10,000 fuzzer episodes, the worst by 157% of the size.

Strict Zero-Overfill (`zero_overfill`, per task) keeps only the first case: a `batchModify` goes
out only when the replacement plus full fills of the original (its unfilled size minus one lot: a
modify that succeeds found at least one lot left) and of every earlier replaced order without a
final status fit in what is left. Every other re-price is a cancel, the wait for the final status,
and a new order sized on it. A final status that does not come within 2 s keeps the order's
unfilled size counted as filled until it arrives, the order's fills cover it, or 10 s of unpaused
time have passed (the stale-data guard pauses the chase while the stream is down). Engine fuzzer,
10,000 episodes in each of the atomic, paper and racy profiles and in the racy one with the streams
stalling: no over-fill.

The paper exchange reports final statuses too (filled, canceled - the order a modify replaced
included -, reduceOnlyCanceled, refusals, each with the filled size), queued behind the answer and
the fills of the request that ended the order, and every passive engine waits for them in paper as
live. Paper applies a command when it is sent and each trade print on its own, handing its fills to
the engines before the next print, so no replacement is sized on part of the fills.

What happens to the original when the *replacement* is rejected (e.g. it would cross) is not
specified **[open]**; the engine cancels the original explicitly in that case.

### 3.3 Rate limits - **[doc]**

Per IP: 1200 weight per minute over REST. Every `exchange` request costs
`1 + floor(batch_length / 40)`. `info`: 2 for `l2Book`, `allMids`, `clearinghouseState`,
`spotClearinghouseState`, `orderStatus`, `exchangeStatus`; 60 for `userRole`; 20 for everything
else; a long answer costs more (one more per 20 rows of `userFills`, `userFillsByTime`,
`historicalOrders`, `recentTrades`, `fundingHistory`, `userFunding`; one more per 60 candles of
`candleSnapshot`). WebSocket: 10 connections, 1000 subscriptions, 2000 messages per minute, 10
distinct users.

What the desk spends of it (v1.2.0; `state.rate_guard.ip_429.weight_60s` is the meter,
`state.rest_polls` what was read whole and what in part). The meter counts every request by the
table above, the extra weight of a long answer included, and a sample leaves the window exactly
60 s after it was sent. Up to v1.1.4 an account snapshot read every dex every 5 s (on mainnet's
eleven dexes 44 of weight a time, 528 a minute), the role and the approvals were asked every
minute (160), and every periodic re-sync and every round of the kill switch's check read the open
orders of every dex: after CANCEL ALL and FLATTEN ALL the meter stood above 1100 of 1200 with no
HTTP 429. Now:

- the account: a dex with a position, an open order, an order on its way, a fill in the last ten
  minutes or the selected market is read with every snapshot, the others in turns every 30 s
  (108 of weight a minute on eleven dexes) - and all of them at once at the start, on a
  reconnect, on CANCEL ALL / FLATTEN ALL and on a change of the account's mode;
- the role, the agent's approval and the builder fee: every 5 minutes once all three are in
  order, at once when an order is refused for one of them;
- a periodic re-sync of the open orders: the dexes the desk works on, every dex once in ten
  minutes;
- the kill switch's check after CANCEL ALL / FLATTEN ALL: the first round reads every dex, the
  later ones the dexes the press touched, while the order stream has been up since the last
  whole read (at most a minute);
- the address budget (`userRateLimit`): once a minute while it has room, and once per start.

A start is the heaviest minute, and opening or closing the LIVE lock, a switch of the mode and a
setting that restarts the core each start a new core in the same process. In the first live run
of v1.2.0 a desk opened in PAPER whose lock was opened 23 s later stood at 1928 of 1200 on its own
meter: both cores read every market of every dex (280 on mainnet's eleven dexes), the role and the
approvals (160), the funding history of every carry perp at once (273) and the open orders of
every dex (220). Now:

- what a core read is handed to the next core of the process (`core_handover.rs`): the markets
  for ten minutes (their prices follow on the streams; the metadata refresh keeps its ten-minute
  clock from the moment the exchange was asked), the role and the approvals for two minutes and
  only when all of them were read and in order, for the same account, agent and builder;
- the funding history behind the carry table: the round starts a minute after the start, one
  perp every 12 s (about 105 of weight a minute while it runs), and waits a turn while the meter
  is above 800; a carry that is previewed is read at once;
- reads that can wait - a turn of the funding round, the ten-minute metadata refresh, the fee
  tier - wait while they would take the meter past 800; the start's read of every dex's open
  orders goes out whole when it fits under 900, otherwise the dexes the desk works on are read at
  once and the others when the meter has room (within a minute);
- the fee tier is not read again by a core started within ten minutes of the last read.

`state.rate_guard.ip_429.by_kind` says what the minute's weight went to: up to twelve rows of
`{kind, weight, requests}`, the heaviest first; the kind is the `type` of an `info` read or of an
`exchange` action, and what a long answer added counts for its kind and is no request.

Measured on mainnet (eleven dexes, PAPER, no key, reads only): a start peaks at 554 of 1200 (845
before), the steady state is 144 a minute plus about 105 while the funding round runs, and a core
restarted 25 s after the start adds nothing to the peak (550). On the mock exchange with eleven
dexes a LIVE start costs about 780 and a second LIVE core in the same minute 174; with the mock's
usual two dexes the start-up, a CANCEL ALL and three FLATTEN ALL in a row cost 587 of weight in
all, each later press 35. What Hyperliquid's own counter does at the cap was not probed.

Per address (what limits a chase): 1 request per 1 USDC traded since the account was created,
plus an initial buffer of 10,000 requests. When exhausted: one request per 10 seconds. Cancels
have a higher cap, `min(limit + 100000, limit * 2)`, so open orders can always be pulled. A batch
of `n` counts as `n`. Query with `{"type":"userRateLimit","user":...}` (shown in the top bar).

What this means for the Smart Maker: every requote is one request, so the engine only requotes
when the BBO *excluding its own order* moves, enforces a minimum interval, and doubles it while
the book flickers. A fresh account can afford about 10,000 requotes before it has to earn more
budget with volume.

Nonces: unique per signer, within `(T - 2 days, T + 1 day)`; the 100 highest are remembered.
The terminal uses a monotonic millisecond clock.

Rate guard (`hl-core/src/ratelimit.rs`). Every action passes a client-side guard before it is
signed. *Essential* actions (cancels, including `cancelByCloid`, trigger orders, reduce-only
orders, IOC hedges, manual, guard and re-sync actions) always pass. *Optional* ones (re-quotes,
new entries) draw from a token bucket (30 burst, 4 per second); after a rate-limit answer from the
exchange they wait out an exponential backoff (1 s, doubling, capped at 60 s, reset by an accepted
action); with `userRateLimit` showing fewer than 2,000 requests left they are slowed to one every
5 s, and below 300 they stop. A locally refused action is a definite "not sent" (never treated
like a lost answer).

### 3.4 `batchModify` with `always_place` - **[doc]**, signature format verified **[live]**

`{"type": "batchModify", "modifies": [...], "a": true}`: the `a` field comes after `modifies` in
the hashed action and must be omitted (not `false`) when unset. With `a: true` the replacement is
placed even if the cancel fails, and it may be executable (IOC or a crossing GTC). The terminal
uses it only in `verify-builder`. `doctor`: the testnet API recovered our signer from it.

### 3.5 Dead man's switch: `scheduleCancel` - **[doc]**, signature format verified **[live]**

```
{ "type": "scheduleCancel", "time": <ms> }   arm / move the deadline
{ "type": "scheduleCancel" }                 disarm (no time field at all)
```

An L1 action, so the agent wallet signs it. The docs state: the time must be at least 5 s in the
future; when it passes, all open orders of the account are canceled and a trigger count is
incremented; at most 10 triggers per day, reset at 00:00 UTC. **When it fires the exchange removes
ALL open orders of the account, protective exchange stop-losses and take-profits included, and a
leveraged position is left unprotected.** Unit tests reproduce the SDK's
vectors for both forms; `doctor`: the testnet API recovered our signer for both.

How the terminal uses it: off by default. The user turns it on for the session with the DMS chip
(`POST /api/dms {"on": true}`), after a warning that it cancels every open order of the account
when it fires, exchange stops included; every start and every switch of mode, network or account
comes up with it off. While it is on and a Smart Maker or Pairs task runs live, it sends
`time = now + 35 s` every 10 s; when the last task ends it disarms; a clean exit (QUIT ENGINE,
Ctrl+C, Ctrl+Break, closing the console window, network or mode switch) disarms too. A refusal
raises an alert, shows `DMS ERROR` and is retried every 60 s, except while a deadline is armed:
then a failed renewal or disarm is retried after 3 s, well before the deadline passes.

Volume requirement **[live]**. Hyperliquid accepts `scheduleCancel` only from accounts with at
least $1M of cumulative traded volume and refuses it otherwise ("Cannot set scheduled cancel time
until enough volume traded. Required: $1000000. ..."). The official docs do not mention it
(checked 2026-11-21); a fresh testnet account got that refusal on 2026-11-26. The desk says so in
the DMS chip, its tooltip and the log ("requires >= $1M cumulative volume on exchange"). The
terminal treats a refusal containing "Cannot set scheduled cancel", "1000000" or "volume" +
"schedul" as *unavailable*, not as an error: the indicator shows `DMS: >=$1M VOL`, nothing more
is sent for the rest of the session, and the local cancel-on-exit (Ctrl+C, network or mode
switch) still pulls every order the engines placed. Unit-tested (`core.rs`).

Exchange stops and the switch **[open]**. When the deadline passes, "all open orders" are
canceled; the docs do not say whether resting trigger orders are spared: take it that they are not,
so the stop-loss and the take-profits of a leveraged position go with the rest. An exchange stop must
outlive KERF, so while any exchange stop is managed KERF keeps the switch off (the indicator
shows `DMS: HELD FOR SL`) and relies on its local cancel-on-exit for the entry orders. To confirm
on testnet: arm `scheduleCancel` next to a resting `tpsl: "sl"` trigger and see whether it survives.

### 3.6 Batch orders - **[doc]**, signature format verified **[live]**

One `order` action may carry several orders
(`{"type":"order","orders":[...],"grouping":"na","builder":...}`); the response has one status per
order, in the same order, and each order is accepted or rejected on its own. A batch weighs
`1 + floor(n / 40)` against the IP limit but counts as `n` requests against the address-based
limit. Same for `cancel` with several `{a, o}`. The Scaled Ladder places its whole grid as one
`order` action (post-only, builder code on every order) and pulls it with one `cancel` action; the
paper exchange answers batches the same way (unit-tested). `doctor` (2026-11-21): the testnet API
recovered our signer from a three-order post-only `order` with client ids and a builder code, from
a reduce-only post-only take-profit, and from a three-element `cancel`.

### 3.7 Exchange-side stops: trigger orders and `cancelByCloid` - **[doc]**, signature format verified **[live]**

A stop-loss that lives on Hyperliquid is an ordinary `order` whose type is a trigger:

```
{"type":"order","orders":[{"a":110002,"b":false,"p":"112.89","s":"1.5","r":true,
  "t":{"trigger":{"isMarket":true,"triggerPx":"125.44","tpsl":"sl"}},
  "c":"0xed6e0700000000070000000000000001"}],"grouping":"na"}
```

- MessagePack field order inside `trigger` is `isMarket, triggerPx, tpsl` (the SDK's vector is
  reproduced bit for bit in `hl-core/src/signing.rs` tests). `tpsl` is `"sl"` or `"tp"`.
- `isMarket: true`: when the mark price crosses `triggerPx`, a market order is sent; `p` is the
  worst price it may fill at. KERF sets it 10% beyond the trigger (rounded away from the market)
  so the stop fills even in a fast move.
- `r: true` (reduce-only): the stop can only shrink the position, never open or flip one.
- A stop-loss carries no builder code (v1.1.4: an emergency close goes out without it from the
  first request, so a revoked approval or a fee cap can never keep a stop off the book). A
  take-profit is a planned order and carries the code like any other.
- `cancelByCloid` removes a stop by the client id KERF gave it, without waiting for an oid:
  `{"type":"cancelByCloid","cancels":[{"asset":110002,"cloid":"0x..."}]}`.

How KERF uses them (`hl-engines/src/bracket.rs`, unit-tested): "Attach Exchange Stop" on a Smart
Maker or Ladder task places the stop at the first fill, sized to the filled amount at the stop
distance from the average entry. Later fills (debounced 1 s) place a resized stop first and cancel
the old one only once the new one rests, so the position is never unprotected; a rejected
replacement keeps the old stop; when the position is gone (stop or take-profit fired, closed by
hand, flattened) every leg is canceled. A cancel that is refused or unanswered is sent again, and a
leg found missing at a re-sync is placed again. Set SL in the positions table does the same for a
position held already and then follows the account's position. Stops are not canceled when a task
is stopped, when KERF exits or by CANCEL ALL: protecting the position is their purpose.

Stops an earlier session left (`hl-engines` `Bracket::adopt`, `kerf/src/core_tasks.rs`
`adopt_earlier_stops`, unit-tested). At start and with every re-sync and account snapshot after it,
a reduce-only `sl` / `tp` trigger whose client id is KERF's but not this session's (another session
tag, or this tag on an order older than the session) is adopted when it protects a position of the
account: it sells for a long or buys for a short, and that dex's positions have been read. It
becomes a stop of this session with a fresh id (`stop#<id>` in `owner`; the earlier id in its
client id is ignored from then on, so it can never reach a task or stop of this session with that
number), and its legs are tracked under their old client ids at their own levels, so adopting
sends nothing (unless the position is already smaller than the stop: it is then resized at once).
The stop-loss and take-profit of one earlier stop (same market, earlier id, side and size) become
one stop with both legs; any other trigger is a stop of its own. From then on it is handled like a
task's stop: it keeps the size it had (it shrinks with the account's position, placing the smaller
legs first, and never grows past that size), a drag, BE, Set SL or a protector moves it, a move or
a resize places the new trigger under this session's client id before the old order is canceled by
its old one, x removes both legs, CANCEL ALL keeps it, and it is canceled once the position is
gone. Its fill closes it (and cancels its take-profit) and raises the usual `exchange stop-loss
triggered` alert. A trigger of an earlier session with no position on its side is never canceled:
it keeps its `earlier#<id>` owner (removed by itself with x, no chart handle), is listed once in an
alert, and is adopted if such a position opens. An order adopted or removed by hand once is never
adopted again, also while the order book still lists it. `state.stops[].adopted` marks an adopted
stop.

`doctor` (testnet, throw-away key): the exchange recovered our signer for a `tpsl: "sl"` trigger,
a `tpsl: "tp"` trigger and `cancelByCloid`. **[open]** with a funded account: the fill of a fired
stop as seen in `userFills` (KERF matches it by cloid).

### 3.8 Sub-accounts: `vaultAddress` - **[doc]**, signature format verified **[live]**

A sub-account has no keys of its own. Its master's agent trades it: every L1 action carries
`vaultAddress = <sub-account>` in the request and in the signed hash (the phantom-agent
connection id covers it). `userRole` tells the two apart:
`{"role":"subAccount","data":{"master":"0x..."}}` versus `{"role":"user"}`, and an agent answers
`{"role":"agent","data":{"user":"<master>"}}`.

KERF asks `userRole` for the active account at start: for a sub-account it signs with
`vaultAddress`, checks that the agent belongs to the master, asks the master's wallet for the two
approvals, and blocks live orders until the role is known. A vault or an agent address as the
active account gets no live orders at all (they would land on another account than the one the
desk watches). `doctor`: the testnet API recovered our signer for an order with `vaultAddress`.
Switching between saved accounts is refused while any task, guard watch or exchange stop is
running, so no order can land on the wrong account. A stop adopted from an earlier session (3.7)
does not count: it rests on as it did, and the next session on that account adopts it again. The
check runs on the locked engine before kerf.toml or the agent key is written: a refused switch
changes no file.
**[open]**: whether a builder-fee approval by the master covers fills on its sub-accounts.

### 3.9 Lost answers, re-sync and session-tagged cloids - **[doc]** + unit tests

- A lost answer is not a refusal. When an `exchange` request times out or the connection drops
  before the answer arrives, the order may rest on the book. KERF never re-posts blindly: a resting
  order (Smart Maker, ladder grid or take-profit, exchange stop) is first cleared with
  `cancelByCloid` (`cancels` may list several, as one action) and only then re-sent; an IOC (pair
  hedge or close) is settled from the fill stream once it is complete past the send time.
- Re-sync after every reconnect, after a network error on an order, and every minute while
  anything of ours works on the exchange: `frontendOpenOrders` (per dex; it carries `cloid`,
  `isTrigger`, `triggerPx`, `orderType`), `clearinghouseState` and `userFillsByTime`
  (`{"type":"userFillsByTime","user":...,"startTime":...,"aggregateByTime":false}`). Fills the
  engines have not seen are applied; current-session orders no engine claims and earlier-session
  non-trigger leftovers are canceled; earlier sessions' trigger orders (exchange stops) are never
  canceled - the ones protecting a position are adopted (3.7) - and manual orders are never
  touched; orders younger than 1.5 s are left alone. An answer requested before
  the order stream reported an order closed does not bring that order back.
- `userFillsByTime` answers at most 2,000 fills, oldest first, `startTime` inclusive. KERF asks from
  the newest fill the last complete read held less 60 s (the session start before the first one);
  a full page is followed by the next, asked from its newest fill. The overlap is told apart by
  `tid` against every fill of the session from that point on. Only a read that ended with a short
  page counts: it moves the start and the fills watermark; a read with a page missing applies
  nothing.
- After a reconnect, a market stays stale until the `userFills` snapshot or a complete re-sync
  asked for after the reconnect has brought the fills of the gap. A reconnect re-sync that failed,
  or that was asked for before the socket dropped again, leaves the gap open: it is asked again
  every 10 s while the socket is up.
- `userFills` sends `isSnapshot: true` on every (re)subscribe, not only the first. The snapshot is
  reconciled against the fills already seen (by `tid`) instead of being dropped as history;
  dropping it lost the fills made during a disconnect. `orderUpdates` has no snapshot.
- Final statuses. An `orderUpdates` status of `filled`, `canceled`, `marginCanceled`, `rejected`
  and the like ends an order; `origSz - sz` is what it filled. Live, the Smart Maker and the pairs'
  passive legs wait for that status (and the fills it reports) before posting again, so a fill
  still in transit cannot over-fill the task.
- Session-tagged cloids. Byte 3 of every client order id is a random non-zero tag chosen at
  start-up (layout: `0xED6E` · leg (u8) · session tag (u8) · engine id (u32 BE) · sequence
  (u64 BE)); routing ignores it, so the same engine/leg/sequence of two sessions can never be
  confused.
- Stale data guard. A market is stale when the socket is down or has returned no frame at all
  for 5 s (the protocol's `pong`, asked for every 2 s, counts as a frame: a quiet market is not a
  silent socket), it has no book,
  its book is older than 5 s while its context (~1/s, fresh within 3 s) puts the mid outside the
  book's bid/ask (+- one tick), or both have been silent for 15 s. Quiet books are not stale.
  Stale markets pause their engines' new entries and refuse 1-click; exits keep working.

### 3.10 Account modes, OI caps, isolated markets, funding - **[doc]** + **[live]** reads

- Account abstraction. `{"type":"userAbstraction","user":"0x..."}` answers with a bare string:
  `"disabled"` (standard; KERF calls it Manual), `"unifiedAccount"`, `"portfolioMargin"`,
  `"default"` (never set) or `"dexAbstraction"` (discontinued). The docs: "unified account and
  portfolio margin show all balances and holds in the spot clearinghouse state. Individual perp dex
  user states are not meaningful." KERF reads Unified / Portfolio Margin collateral from
  `spotClearinghouseState` (USDC `total - hold` = available) and Manual collateral from every perp
  dex's `clearinghouseState`. `"default"` is ambiguous (accounts created since early 2026 trade
  unified; the HLP vault answers `"default"` and trades standard): KERF decides by where the
  balance sits. Positions are still listed per dex. **[live]**: a Unified account, read on testnet
  and on mainnet (2026-11-27). **[open]**: a Portfolio Margin account (read as the API documents
  it, never with a real one).
- Builder accounts must be in standard mode and hold at least 100 USDC of perps account value to
  accrue builder fees (docs, "Builder codes"); `verify-builder` checks both before any order.
- HIP-3 margin modes. `meta.universe[i].marginMode`: absent = normal (cross allowed),
  `"noCross"` = isolated only, `"strictIsolated"` = isolated, margin cannot be removed;
  `onlyIsolated` is deprecated. Mainnet `xyz` on 2026-11-21: 125 of 147 markets isolated-only. The
  dex's backstop liquidator "only accept[s] assets where cross margin is enabled... falls back to
  ADL", hence KERF's `ISO · ADL` badge.
- Open-interest caps. `perpDexs[i].assetToStreamingOiCap = [["xyz:AAPL","200000000.0"], ...]`:
  USD notional per market, identical to `perpDexLimits.coinToOiCap` (checked 139 / 139). KERF
  reads them with the dex list it already fetches; `CAP` flags open interest x mark >= 90% of the
  cap.
- Funding is settled every hour on the hour (UTC), HIP-3 included; `assetCtx.funding` is the
  hourly rate (deployer funding multipliers already applied), so APR = funding x 24 x 365.

### 3.11 Passive TWAP, split routing, venue advisor, position protection: no new action, no new stream

The Passive TWAP, split routing, the venue advisor and position protection use nothing of
Hyperliquid's API beyond the sections above. Run with real orders on testnet **[live]**: a
Passive TWAP's slices and its catch-up IOC, and an exchange stop moved four times by the Position
Protector. A split across deployers has not run with real orders **[open]**.

- Slices and split shares are post-only (`Alo`) `order`s with the builder code, placed and
  canceled the way a Smart Maker's orders are. Live, a split order or a TWAP re-prices with
  cancel + replace, never with `batchModify`: every order it places is a fresh `order` carrying
  the builder code, so the question of 2.4 does not touch it. It waits for the old order's final
  status (3.9) before it posts the next one.
- The catch-up of a TWAP is an `Ioc` `order`, the same shape as a pair's hedge. For the rate
  guard (3.3) it is an optional action: a new entry like any other, held back when the bucket is
  empty, unlike a hedge.
- Auto-BE and step trailing move the reduce-only trigger stops of 3.7 the way a resize does: the
  new trigger first, then the old one canceled. A move goes out at most once per 3 s and only
  while the rate guard has room for both requests.
- Trailing distance in % (`trail_pct`), bps (`trail_bps`, 5-5000) or price units (`trail_usd`,
  0.05-50 % of the entry): exactly one. Activation at `activate_pct` profit, at the mark
  `activate_px`, or, with neither, from the first fresh mark. Worst-case rate: per position one
  move (a placement and a cancel) per cooldown of at least 3 s; over the desk one protector move a
  second; none while the rate guard is low or the market data is stale. A stop less than a tick
  short of the mark, or past it, is never sent: the stop that rests stays and the trail waits. The
  trail never moves a stop with a placement of its own still on its way (a resize after a rung's
  fill, for one): the move waits for that answer. A position whose only stop is a task's stop for
  part of it gets that stop grown to the whole position (it follows the account from then on), not
  a second stop.
- Restart: a protector's config, side, whether it has activated, its best mark and the last stop
  it set and saw confirmed are kept in the standing file (section `protect`; the best mark alone
  is written at most every 5 s). At start they are put back only onto a position on the same
  market and side that has a stop resting (live: once the account and the open orders have been
  read, waiting up to 30 s for the stop to be adopted); otherwise they are dropped with an
  execution-log line. The stop found is the floor: nothing restored loosens it.
- Take-profit ladder (`tp_ladder` of `BracketConfig`, at most 4 rungs `{"px" | "pct",
  "share_pct"}`, shares summing to at most 100): one reduce-only `tpsl: "tp"` trigger per rung, under
  the stop's own client-id tag. Sizes: the first `k` rungs together get `floor(lots x share_1..k /
  100)` lots, a rung is the difference of two such cuts; fired rungs are `done` and the rest split
  what they left in proportion. A rung is replaced cancel first (its new order only once the old
  one is off the book), so the take-profits that rest or are in flight never exceed the position;
  the stop itself is replaced new first as before. A rung the exchange refuses waits for a change
  of level, size or ladder; one it takes off the book, or whose cancel finds it gone, waits 5 s for
  a fill before it is placed again; one ended with size left, 10 s. A rung that fired with only
  part filled is done (the market is past its level); what it left stays under the stop. A rung
  left as it was is not checked again when the stop or another rung moves (one the mark has
  passed is about to fire). Adoption (3.7) reads several take-profits of one stop, or one smaller
  than the stop, as its rungs, nearest first, each with the share its size is. The rungs are legs
  of the stop: while it is managed the dead man's switch stays disarmed (3.5), CANCEL ALL keeps
  them, and FLATTEN ALL, a HIP-3 Guard close or any other end of the position takes them down
  with it.
- A breakout entry (`/api/entry/*`) is local until its level is crossed: nothing is sent before.
  It watches `markPx` of the market's `activeAssetCtx` (section 4; about one push a second), the
  price Hyperliquid's own triggers use, or the `l2Book` mid of a spot pair, which has no mark. At
  the cross it sends one `order` with the builder code: `Ioc`, or `Gtc` whose remainder is pulled
  with `cancelByCloid` (3.7). An IOC with nothing to match is answered with an error status
  ("Order could not immediately match against any resting orders"), read as no liquidity. Its
  exchange stop is the trigger order of 3.7, armed on its fills. `activeAssetCtx` carries no
  timestamp, so a buffered push cannot be told from a fresh one: after a gap in the core's ticks
  (a sleep) no reading counts for 2 s. For the rate guard the IOC is essential, like a click (it
  is the one order the user asked for); a resting limit is too.
- The other deployers' listings of the selected market are followed with the same subscriptions
  as a traded market (`l2`, `bbo`, `activeAssetCtx`, `trades`; section 4), because the venue
  advisor and a split need full books, not only the top. The `%` size buttons use the free
  margin KERF already reads (3.10).

### 3.12 Spot (HIP-1) and Cash & Carry - **[doc]** + **[live]**

What KERF relies on for spot. The metadata was read live on mainnet and testnet, and `doctor`
sends a signed spot order (HYPE/USDC, `@1035`, asset 11035 on testnet) from which the exchange
recovers the signer. Spot fills were seen live on testnet (PURR/USDC, 2026-11-26) and on mainnet
(HYPE/USDC, 2026-11-27, the spot leg of a Cash & Carry). A statement marked **[doc]** alone comes
from the docs and the SDK.

- **[doc]** + **[live]** `{"type": "spotMetaAndAssetCtxs"}` answers `[meta, ctxs]`.
  `meta.tokens[]` has `name`, `szDecimals`, `index`, `fullName`; `meta.universe[]` the pairs
  (`tokens: [base, quote]`, `name`, `index`). A pair's `name` is its coin everywhere else (books,
  subscriptions, fills): `PURR/USDC` for pair 0, `@<index>` for the others (HYPE/USDC is `@107`
  on mainnet, `@1035` on testnet). The contexts are not positional: a context belongs to the pair
  whose name is its `coin`. USDC is token 0; KERF loads the USDC-quoted pairs only.
- **[doc]** Asset id `10000 + index`. Sizes in lots of the base token's `szDecimals`, prices with at
  most 5 significant figures and `8 - szDecimals` decimals (perps: 6).
- **[doc]** No reduce-only spot orders, no trigger orders, no leverage, and no short: a sell is
  bounded by the free balance of the token (`spotClearinghouseState` `total - hold`). Live, a
  sell of a token that filled less than 10 s ago waits for a wallet read requested after that
  fill (the fee came out of the tokens bought, so the read before the fill holds more than the
  wallet does); past 10 s the last read counts and the exchange refuses what it cannot back.
- **[doc]** Fees: spot base tier 0.07% taker / 0.04% maker (`userFees`: `userSpotCrossRate`,
  `userSpotAddRate`). A buy pays its fee in the token it buys (the fill's `feeToken` is the base:
  1.0 bought, 0.9996 received); a sell pays in USDC. Builder fees are not charged on spot buys, and
  a spot builder fee may be up to 1%.
- **[live]** Spot on testnet, PURR/USDC (szDecimals 0), 2026-11-26: a maker buy of 2 paid 0.0008
  PURR (4 bps of the tokens bought) and the wallet held 1.9992; a sell pays its fee in USDC and,
  unlike a buy, a builder fee (0.5 bps, reported in the fill's `builderFee`). A remainder below one
  lot left after a sell (0.9968 and 0.9976 PURR) was gone from `spotClearinghouseState` at once,
  with nothing in `userNonFundingLedgerUpdates`, and the next buy started from `startPosition`
  0.0: the exchange drops spot dust below a lot. With a lot of 1 token that can be worth a few
  dollars.
- **[doc]** `activeAssetCtx` with a spot coin is answered on the `activeSpotAssetCtx` channel (mark,
  mid, volume; no oracle, no funding). `fastAssetCtxs` carries the spot coins with the perps.
- **[doc]** Account modes (3.10): a standard account keeps spot and perps apart, so a carry needs
  spot USDC for the spot leg and perps collateral for the short; unified and portfolio margin pay
  both from one pool. KERF reads `spotClearinghouseState` with every account snapshot, also for
  standard accounts.
- How KERF links a spot pair to a perp for Cash & Carry: a validator perp (never HIP-3, never
  delisted) named like the base token, or `U<PERP>` when the token's `fullName` starts with
  "Unit ", and both live prices within 5% of each other. That rejects an unrelated token that took
  a perp's ticker and a perp quoted per thousand (`kPEPE`). The link is re-checked every second.
  **[live]** On testnet spot and perp prices are unrelated (HYPE: spot 160-178, perp 46-51 on
  2026-11-26), so there the link is by ticker alone and the rows say so (`linked_by: "ticker"`);
  mainnet keeps the 5% band.
- **[doc]** `{"type": "fundingHistory", "coin", "startTime"}` answers the settled hourly rates
  `[{coin, fundingRate, premium, time}]`. KERF reads the last 24 h for up to 24 linked perps at
  start and every hour (one request each, 300 ms apart), so the carry card has a day's average
  from the first minute.

### 3.13 Funding payments - **[doc]** + **[live]** reads

Read on mainnet for a child vault of HLP (`0x010461c1...`, listed by `vaultDetails` of
`0xdfc24b07...`) on 2026-11-28: 854 rows of `userFunding`, 100 of a `userFundings` snapshot, one
hourly push of 177 rows, and `clearinghouseState`.

- **[doc]** + **[live]** `{"type": "userFunding", "user", "startTime", "endTime"?}` answers
  `[{time, hash, delta: {type: "funding", coin, usdc, szi, fundingRate, nSamples}}]`, oldest
  first, both times inclusive, at most 500 rows. Every perp dex is in one answer (HIP-3 coins
  carry their prefix, `xyz:TQQQ`); a `dex` field is ignored. `hash` is all zeros and every coin
  of an hour has the same `time` (a few tens of ms past the hour), so a payment is told apart by
  `(time, coin)`, and paging by "last time + 1" would lose the rows of a timestamp that a page
  boundary cuts. KERF asks the next page from the last page's newest time again and drops the
  rows it has. More than 500 rows of one timestamp cannot be read past; KERF says so once.
- **[doc]** + **[live]** `{"method": "subscribe", "subscription": {"type": "userFundings",
  "user"}}` sends `{"isSnapshot": true, "user", "fundings": [...]}` with the 100 newest rows,
  then one message per hour without `isSnapshot`. A row is flat: `{time, coin, usdc, szi,
  fundingRate, nSamples}`. The snapshot speeds a recovery up; it never proves it complete.
- **[live]** Signs. `usdc` is the account's cash flow: positive received, negative paid. In all
  853 non-zero `userFunding` rows and the 100 snapshot rows checked,
  `sign(usdc) = -sign(szi) x sign(fundingRate)`: a long pays a positive
  rate (`SOL`, `szi` 465.17, rate +0.0000116, `usdc` -0.128461) and a short pays a negative one.
  The docs' example agrees (`szi` 49.1477, rate +0.0000417, `usdc` " -3.625312", with a stray
  space that KERF trims). `szi` is the whole position of the account on that coin.
- **[live]** `assetPositions[].position.cumFunding` is `{allTime, sinceOpen, sinceChange}` and
  counts what the position paid, so it has the opposite sign: for 8 of 9 positions whose size had
  not changed since a payment, `sinceChange = -sum(usdc)` exactly (`SOL`: `usdc` -0.128461,
  `sinceChange` 0.128461). `sinceOpen` starts over when the position opens from flat or flips.
- KERF converts once, where it parses: `usdc` is kept as it is, `cumFunding` is negated. From
  there every amount (the ledger, the pair card, the journal line, both CSV exports,
  `GET /api/journal`) is positive when the account received. The local exchange of the tests
  reports both signs the same way.
- How KERF books. Each copy of a payment (push, snapshot, page) goes through one ledger keyed by
  `(time, coin)`. It is split only once the fill stream is complete past its `time`, so a pair's
  leg at that moment is known: a pair owns `usdc x leg / szi` of it (rounded to six decimals;
  when the pairs' legs are the whole position the shares add up to `usdc`), the rest is the
  account's, which can be of the other sign (a manual long next to a pair's larger short is paid
  on the net short: the pair earns more than the payment, the long pays its part). A payment
  settled after a pair closed or left the desk is not the pair's. Reads: at start from where the
  last session's reads were complete (kept in the standing store, section `funding`) less
  10 minutes, after every reconnect, 75 s after every hour, and when `cumFunding.sinceOpen` moved
  by more than a cent from what was booked for 20 s (reported if a complete re-read does not
  explain it). Each page is optional traffic for the rate guard (3.3), 300 ms apart, at most 40
  pages a read. A stopping desk books what still waits with the fills on hand.
- Journal line: `{"k": "funding", "t_ms", "coin", "name", "usdc", "szi", "rate", "shares":
  [{"owner": "engine#3", "kind": "carry" | "pair", "szi", "usdc", "share"}]}` (`share` is the
  share's `usdc` over the payment's). A line written twice reads once; a journal without funding
  lines reads as before.
- CSV (both exports): two columns at the end, `funding_usd` and `funding_rate`, empty on a fill.
  A payment is one row per owner (each pair with a share, then `account` for the rest) with
  `FUNDING` as its side, the owner's signed size in `size`, nothing in `trade_id`, `price`,
  `notional_usd`, `fee_usd` or `realized_pnl_usd`, merged with the fills by time. Over any set of
  rows `sum(realized_pnl_usd) - sum(fee_usd) + sum(funding_usd)` is the cash the account made,
  except that the fee of a spot buy (paid in the token) is carried by the sale's realized PnL
  too: count it once. Tested on the local exchange: over a session with a carry, a partial
  unwind and another client's position on the same perp, the perp rows equal the change of
  `accountValue` within a hundredth of a cent.

### 3.14 X-Ray: the accounts behind large prints - **[doc]** + **[live]** reads

- **[live]** Every print of the `trades` stream names both accounts: `{"coin", "side", "px", "sz",
  "time", "hash", "tid", "users": [buyer, seller]}` (read on mainnet BTC, 2026-11-29). The taker
  is the buyer of a `B` print and the seller of an `A` print. Prints of one taker order come in
  one block with the same `time`; KERF sums them into one order per taker (a taker order split
  over two messages joins the first part). A print without `users` is still a print.
- **[live]** `clearinghouseState` of any address answers its perp positions on one dex
  (`assetPositions[].position`: `coin`, `szi`, `entryPx`, `positionValue`, `liquidationPx`
  (`null` when the account cannot be liquidated by the move), `leverage`, `unrealizedPnl`) and
  `marginSummary.accountValue`. HIP-3 positions need the `dex` field.
- **[live]** `{"type": "vaultDetails", "vaultAddress"}` answers `name` and, for a parent vault,
  `relationship: {"type": "parent", "data": {"childAddresses": [...]}}`: HLP
  (`0xdfc24b07...`) lists 7 child accounts, which hold its positions.
- Intent. The scanner reads the taker of an order at least `min_print_usd` large 1.5 s after the
  print and compares the position with its previous read and the prints seen since: from flat it
  opened, on the same side bigger it added, smaller (or flat) it closed, across zero it flipped.
  Before the read, a known account's order is labelled from the last read plus the prints since
  (`confirmed: false`); the read confirms it or, when other prints moved the position too,
  measures the order against the read. A position that shrank after the market's price (the
  lowest or highest print of each second since the previous read) reached its `liquidationPx` is
  a `liquidation`. Watched accounts are read every minute, and a position change between two
  reads that no followed print explains shows as a row of its own (`source: "read"`).
- Budget. The reads share the IP's 1,200 weight a minute with trading. X-Ray counts every read at
  20 (more than Hyperliquid's own weight of `clearinghouseState`), keeps a sliding minute of at
  most `budget_per_min` (40-240, default 200: one read every 6 s), sends one read at a time with
  an 8 s timeout, pauses 30 s after an HTTP 429 and twice as long after each further one (up to
  10 minutes), waits a minute after a 429 on any other request of the desk, and does not read
  while the trading rate guard is backing off. Only the desk on screen scans: desks in the
  background share the IP. Accounts are kept in a cache of 512 (watched ones and those waiting
  for a read are never dropped), read again after 1 minute (watched), 3 minutes (taker of a large
  order in the last 10 minutes), 10 minutes (a position or account of at least
  `min_position_usd`) or 30 minutes. Order of reads: the taker of a large order (1.5 s after it),
  watched accounts, unknown takers, then refreshes, each the market on screen first; a confirm or
  a discovery still waiting three minutes past its time is dropped (the next order or the next
  refresh asks again). Budget left over goes to candidates (the
  takers of orders of at least a tenth of `min_print_usd`, $5,000 at least, and the accounts on
  the other side of fills that large, for five minutes, the largest first), taking turns with
  refreshes. A read that fails for another reason is tried again 30 s later, twice; a request
  that failed before it went out (a kept-alive connection the server closed) is sent again once
  at once.
- **[live]** Mainnet, paper desk, no key, 2026-11-29 evening (UTC), 4 minutes per market: BTC 10
  reads, 4 accounts, rows such as `ADD LONG` $999,907 (133.17 -> 149.83 BTC) and `OPEN LONG`
  $613,901, one zone of $530,034 of long liquidations at 57,726 (-385 bps); HYPE 22 accounts in
  4 minutes, a $391,525 `OPEN SHORT` (liquidation price 172.57 at a mid of 66.38, outside the
  zones' range); no HTTP 429; 3 of 79 reads failed with a connection error (the retries above).
  A second run of 6 minutes per market after the retries and the candidates: 359 reads, all at
  the 200 budget, no 429, 2 connection errors; BTC 56 rows (ADD SHORT 16, ADD LONG 11, CLOSE SHORT
  6, CLOSE LONG 4, OPEN SHORT 4, OPEN LONG 3, 12 not read in time), 35 accounts, 6 zones of long
  liquidations below the price, the largest $10.6 M of 4 wallets at -119 bps. With three scan
  markets the large orders asked for more reads than the budget gives, which is why the market on
  screen now goes first.
- Magnets. The liquidation prices of the positions read in the last 30 minutes on the selected
  market, within 25% of the mid, in zones of prices less than 20 bps of the mid apart, by side
  (longs below the price, shorts above); the notional is the position size at the mid.
- Scan markets: X-Ray follows the prints of up to six perps more (BTC, ETH, HYPE by default) to
  find large accounts; no book or context is subscribed for them.

### 3.15 Order flow signals and the Toxicity Guard - KERF's own computation, no new request

- From the books and prints the desk already receives for each followed market, without
  allocating per update: the weighted book imbalance (top 10 levels a side, each level's size
  weighted by `2^(-distance / 5 bps)` from the mid; `(B - A) / (B + A)` in [-1, +1]); VPIN
  (prints poured into buckets of equal dollar volume, two seconds of the market's average daily
  volume each; the mean `|buy - sell| / volume` of the last 10 full buckets, no value before 5;
  Hyperliquid names each print's aggressor, so the split is exact); absorption at the touch
  (aggressive volume into the best bid or ask of at least twice the most size it showed within
  3 s, while the price held within a tick and the shown size stayed at least half its high).
- Toxicity Guard (Smart Maker, off by default): VPIN >= 0.6 with the book leaning 0.3 or more
  against the order steps it back a tick; VPIN >= 0.8 takes it off the book (the same path as
  a pause, so a fill on its way is still awaited); either holds at least 1.5 s and while VPIN
  stays >= 0.5 and the book still leans against the order by half the threshold; an absorption
  on the order's own side ends it at once. A `toxicity` object on `POST /api/chase/start` is
  refused unless both VPIN levels and `obi_against` are above 0 and at most 1, `vpin_pause` is not
  under `vpin_high`, `vpin_release` is at least 0 and under `vpin_high`, `retreat_ticks` is 1-10
  and `hold_ms` 250-30,000. Decision cost: `kerf bench` measures the Smart Maker's
  book-to-command decision with the guard on (p50 0.7 us, p99 1.1 us on the reference machine).
- Why it is off by default. `crates/hl-engines/src/toxicity_sim.rs` works one large passive
  buy on a simulated market with informed episodes (three seconds of one-sided aggressive flow
  while the makers on the threatened side pull back, then an 8-15 tick move), with the guard and
  without. Over four seeds of 30 minutes the guard took 10-25 % less of the adverse moves, but its
  fills' 5 s markout was -1.46 bps against -1.28 bps without it (30 s: +0.59 vs +0.95). The first
  second of a move is its most adverse (about -11 bps at 5 s), and VPIN and the imbalance reach
  their levels only after it, so the fills the guard gives up are the milder ones late in the
  move. Holding on VPIN alone, deeper steps back and pausing were measured too and were worse.

### 3.16 Adaptive Slice (Passive TWAP)

Each slice is `depth_share` (default 25 %) of the size shown on the order's own side within
`depth_bps` (10) of the mid, times `1 + urgency / 2`, where urgency is the weighted imbalance
toward the price leaving the order (bids heavier for a buy). The next slice comes after the even
schedule's window times `(1 - urgency / 2) x (1 + spread penalty / 2)` (penalty = spread / 10 bps,
at most 2), bounded by `min_interval_ms` and `max_interval_ms`. A slice is at most `pace_cap`
(default 4, 1-20) times what the even schedule releases over that gap, so a deep book does not
turn the TWAP into one order (live on BTC, 25 % of the depth within 10 bps was about $1 M against
a $10,000 order); `adaptive_last.pace_capped` says when the cap held a slice back. A slice is never
smaller than what the even schedule would have released by now (the duration holds) nor than the
$10 minimum with room. Everything else is the Passive TWAP's: one budget, CANCEL ALL, FLATTEN ALL, the dead man's
switch, the Price and Max Spread Guards; like any TWAP it does not resume after a restart (its
orders are canceled at the exit). The routed fuzzer works half of its TWAP episodes in this mode.

### 3.17 Open interest profile - KERF's own computation over the recording

The recording keeps each followed market's open interest every 5 s and every trade. In each
interval between two samples (at most 20 s apart; longer means the recording stopped, and the
interval is skipped), a rise of open interest with more aggressive buying than selling is new
longs, with more selling new shorts; a fall with more buying is shorts closing, with more selling
longs closing. The change is put on the interval's price levels in proportion to the volume each
traded; a change in an interval without a trade has no price (`unplaced_oi`). Nothing outside the
recording is shown.

### 3.18 No-code rules - KERF's own engine, through the desk's own paths

`hl_engines::rules` evaluates every rule on each core tick against what the desk has of its
market (mid, spread, the flow signals of 3.15, X-Ray's prints of the last 10 s and its zones, the
hourly funding, the position, the news of the window). A rule fires when its combined condition
turns true: an edge while it is paused, cooling down or at its hourly count is let go, and it fires
again only after the condition turned false and true. Order actions are skipped (and alerted) when
they would pass the dollars the rule may send in any 60 minutes, or on a live desk when the rule is
not armed for live. A Smart Maker goes through `POST /api/chase/start`'s own code (HIP-3 Guard,
stale data, the $10 minimum), a close through the positions table's, a cancel through
`/api/cancel-market`'s. `fuzz_rule_limits_hold` drives random rules over random facts and checks
that no limit is ever passed.

### 3.19 The MCP server - read-only

JSON-RPC 2.0 over `POST /mcp` (protocol versions 2025-06-18, 2025-03-26, 2024-11-05; the client's
when spoken, else the newest), one JSON answer per request, no server-sent stream. Tools:
`get_market_microstructure` (follows an unfollowed market for 10 minutes, at most four),
`get_orderflow_profile` (the recording: delta by minute, POC and 70 % value area, the open interest
profile, coverage), `get_whale_activity`, `analyze_trade_journal`, `get_portfolio_risk`, and
`run_script_backtest` only with `--mcp-allow-backtest` and read-only off. Every tool's schema is
closed (`additionalProperties: false`), answers are cut to 256 KiB, every call is audited. A tool
that ran and failed answers `isError: true` with the reason; an unknown tool or a tool not offered
answers JSON-RPC error -32602.

### 3.20 Imported bars

CSV (separator found from the header: comma, semicolon, tab or bar; quotes; a BOM) and Parquet
(KERF's own reader: Thrift compact footer, data pages v1 and v2, dictionary pages, PLAIN,
PLAIN_DICTIONARY / RLE_DICTIONARY, RLE / bit-packed levels, DELTA_BINARY_PACKED, BOOLEAN, INT32,
INT64 with TIMESTAMP / DATE types, INT96, FLOAT, DOUBLE, BYTE_ARRAY; no compression, Snappy, GZIP,
ZSTD through KERF's RFC 8878 decoder). Nested columns, LZ4, Brotli, LZO and the other encodings are
refused by name. A backtest of a dataset takes its newest `bars` bars.

### 3.21 Perp Pulse and News-to-Trade (opt-in)

Binance: `fstream.binance.com/public/stream?streams=<s>@bookTicker` and
`/market/stream?streams=<s>@markPrice@1s/<s>@ticker` (funding interval 8 h assumed: the stream does
not say). Bybit: `tickers.<s>` (a snapshot, then the fields that changed; `fundingIntervalHour`).
OKX: `tickers`, `funding-rate` (the interval from `nextFundingTime - fundingTime`) and
`open-interest` (`oiUsd`). Pings every 20 s where the venue needs one. A venue silent for 20 s after
connecting is reported absent; HTTP 451 or 403 is reported blocked and tried again after 10
minutes. News items are kept 100 deep; an item names its markets or matches rules by keyword.

### 3.22 Tilt Guard - KERF's own engine, no request of its own

The guard follows the account's fills as they arrive (`userFills`: `closedPnl` and `fee`; in paper
mode the paper book's arithmetic). A trade is one market's position from flat back to flat, or
to the other side; its result is the realized P&L of its fills minus their fees (the builder fee
included). Three limits, each optional:

- the day's loss after fees, in dollars and / or in percent of the account value at the day's
  start (the smaller is in force): reached, new entries are locked until the trading day ends
  (the day starts at a UTC hour of the user's choice);
- losing trades in a row: reached, new entries are locked for the cooldown, after which the count
  starts over;
- the size after a loss: for a window after a losing trade an entry larger than a multiple of
  that trade's largest size is refused. This is not a lock: smaller entries pass.

Modes: `off` (the default), `soft` (the desk warns and shows the lock, nothing is refused) and
`hard`. What asks the guard: Smart Maker, split and TWAP tasks, Scaled Entry, Iceberg, breakout
entries, pairs, the basket, a reverse, 1-click orders, market orders, the opening part of a
copied order - whoever started them (the page, a hotkey, a rule, a script, the extensions API,
the webhook). What never asks it: closing part or all of a position, a reduce-only order, an
order against the position and no larger than it, a sell of spot tokens, stops and take-profits,
CANCEL ALL, FLATTEN ALL. A moved grid is the same ladder, not a new entry.

While a hard lock runs the settings can be tightened, not loosened, and the guard cannot be
switched off or to soft: the lock ends by itself. The settings and, per network, mode and
account, the day's figures and a running lock are kept in `kerf-tilt.json`
(`{"schema_version": 1, "data": {"config", "states"}}`), so a restart does not lift a lock.
A fill whose `closedPnl` the exchange did not send counts its fees only.

What the guard does not do, said plainly: it counts the fills the desk sees while it runs (the
account's own stream, orders placed from another client included); fills made while KERF is
closed are not added afterwards. Orders and tasks that were already working when a lock began
keep working (a resting grid, an armed breakout entry, a rule's Smart Maker that had started):
the lock refuses what is started after it. CANCEL ALL takes them off.

### 3.23 The dossier of an account - **[doc]** reads, inside X-Ray's budget

A click on an account in X-Ray reads `clearinghouseState` on the validator dex and on every HIP-3
dex with a live market (weight 2 each, sent together), then `userFillsByTime` for the last 24 h
with `aggregateByTime` (weight 20, plus 1 for every 20 fills answered: at most 2,000 fills, so at
most 100 more). The weight comes out of X-Ray's own sliding minute, up to its hard ceiling of 240
whatever the scanner's own setting: the positions are reserved first, then the fills with room
for a full answer (120) - what an answer did not weigh is given back. While a dossier waits for
room the scanner stands back; a 429 on a dossier read pauses the scanner as one of its own does.
A dossier is kept for 60 s (32 accounts), so a second click costs nothing; at most 4 are read at
once. `liq_distance_pct` is `(liquidationPx - mark) / mark * 100`, signed: negative below the
mark (a long's), positive above (a short's), with the desk's own mid of that market as the mark
(the position's value over its size when the desk does not follow the market).

```
dossier = { "address", "short", "label", "kind": "wallet" | "vault" | "vault_member", "vault",
  "watched", "alert_next", "fetched_ms", "age_ms", "account_value",
  "positions": [{ "coin", "name", "dex", "side", "szi", "entry_px", "mark_px", "value_usd",
                  "unrealized_pnl", "leverage", "cross", "liquidation_px", "liq_distance_pct" }],
  "totals": { "long_usd", "short_usd", "net_usd", "unrealized_pnl", "positions" },
  "nearest_liq": { "coin", "name", "distance_pct" } | null, "dexs": [..],
  "fills": { "state", "error", "rows": [{ "t_ms", "coin", "name", "side", "dir", "px", "sz",
             "usd", "closed_pnl", "fee", "taker" }], "more", "window_h": 24 },
  "seen": [{ "t_ms", "coin", "name", "side", "as": "taker" | "maker", "px", "usd",
             "intent_label", "confirmed" }],
  "errors": [..], "weight" }
```

### 3.24 My Fills: the account's fill history - **[doc]** + the mock exchange

`GET /api/fills/history?coin=` (the chart's `My Fills` overlay) reads the bound account's fills of
the last 30 days with the request of 3.9, `{"type":"userFillsByTime","user":...,"startTime":...,
"aggregateByTime":false}`, page by page: an answer holds at most 2,000 fills, oldest first, and the
next page starts at the last fill's time. At most 5 pages are read (the exchange keeps the newest
10,000 fills), each ended after 10 s. The request has no market filter, so one read is the whole
account, cached for 60 s per account and served to every market; a stale copy is answered while a
new read runs, and a failed read is not asked again for 15 s (60 s after an HTTP 429), the answer
meanwhile being the session's fills with the reason in `note`. The newest 2,000 of the market are
returned (`truncated` says when older ones were left out). The route answers at once with what it
knows and waits up to 3 s for a first read.

Fields used, as the exchange gives them: `tid` (the id), `time`, `coin`, `px`, `sz`, `side` (`B` buy,
`A` sell), `dir`, `closedPnl`, `oid`, `crossed` (false: a maker) and `fee`, which is valued in USD:
a spot buy's fee is in the token (`feeToken`) and is valued at the fill's price. A fill of this
session that the exchange also lists appears once (by `tid`, else by `oid`, time, price and
size), marked `session`. The read runs off the trading thread. Tested over the mock exchange (22
tests: the merge, the parse, the pager, the cache, an exchange that fails); **[open]** against a real
account with more than a page of fills.

### 3.25 Sub-account balances for the Multi-Account Desk - **[doc]** + the mock exchange

`POST /api/accounts/discover` and the sub-accounts block show each sub-account's equity and
withdrawable USD. They come from the `subAccounts` answer (3.8), which carries a
`clearinghouseState` and a `spotState` for each; one listed without both is read by itself with
`clearinghouseState` and `spotClearinghouseState` (weight 2 each), all at once, each ended after
5 s. Equity is the perps account value plus spot USDC; a perps wallet that is empty while spot
holds USDC is a Unified account, and the spot balance is its equity; half a balance is no balance
(`null`). A read that fails is `null` for that account and never fails the list. The block asks once
per master and keeps the answer 60 s. `POST /api/copy/followers/add` makes no request to the
exchange. Tested with the mock exchange's sub-accounts (`mock_subaccount_tests.rs`).

### 3.26 L2 recording and replay: the same subscriptions, no new request

`kerf record` and the desk's `Record L2` follow one market with what the desk follows a market
with: `l2` (about every 550 ms on mainnet, section 4), `bbo` (about every 80 ms) and `trades`.
They are public subscriptions: no account, no key, no user stream. The file keeps what arrived,
stamped with the exchange's times, so its resolution is that of the feeds, not of every change the
matching engine made. Two recordings of one market made at the same time on two connections hold
the same trades by trade id, and a `trades` subscription begins with the exchange's 30 or so
latest prints, older than the recording. Their book records are the book the desk showed after
each message (`l2` with the latest `bbo` laid over it when that one is not older), so they can
differ where the exchange stamped a change of the best prices, or took a book message, one block
(about 60 ms) apart for the two connections. `api.hyperliquid.xyz` answers from four addresses
and they do not stamp alike: in three minutes of BTC two recorders that landed on two of them
held the same 1,543 trades and agreed on 2,192 book records by time and content, with 20 of
2,212 and 21 of 2,213 apart (19 the same book under the neighbouring block's time, 1 and 2 a
book one block aside), and neither counted a dropped record; in a second run, with a plain
connection held to each address, each file was record for record the stream of its own address
(2,228 of 2,228) (measured 2026-12-09) **[live]**. The replay (`kerf replay`, the Lab's panel) reads a file and talks to nobody.
It is a simulation of the desk's settings on that tape (queue behind the size shown, trades eat the
queue first, a stated split of cancellations, one-way latency, post-only refusals); the real
exchange's queue is not observable, so its fill rate is a model **[open]**.

The model is a conservative L2 approximation, not L3 FIFO matching: the tape has the size at each
price level and the public prints, not the orders one by one, so a resting order's place in the
queue is estimated. An order is filled only when prints eat the queue ahead of it or the price
trades through its level (or the book moves through it); a touch that bounces first is not filled,
so the fills that remain lean toward the ones the price keeps trading through. Only the pure
fill-through model, `pessimistic` (cancellations all behind the order, its place never improves),
makes the adverse selection in the report (`markout_5s`, `markout_30s`, `m5_bps`, `m30_bps`) an
upper bound on toxicity. With `proportional` (the default) and `optimistic` (for comparison only)
the place in the queue is an estimate from the size shown, and the real adverse selection may be
higher than shown. The report carries the note of the model it ran with (`queue_model_note`,
following `params.cancel_model`), and the Lab's panel shows it under the markout bars (`Fill-through
model: adverse selection shown is an upper bound` for `pessimistic`, `Queue-position estimate
(PROP/OPT): L2 approximation - actual adverse selection may be higher than shown` for the other
two); a result whose settings were changed after its run is marked `STALE`.

Fills are partial against the tape, not all or nothing: a print at the order's price fills it only
with what reaches it past the queue ahead of it; a print or a book move through its price fills
what is left at once, whatever size traded there (L2 cannot tell). `orders.fill_rate_size` (`Size
filled`) is the filled size over the size of the orders started, the one still working at the end
of the tape included; it is an L2 estimate, not L3 precision (`fill_model_note`). The shield's
`orders.shield_retreats` is 0 with `anti_snipe` off.

### 3.27 Crash Mode and the Anti-Snipe triggers: no request of their own

Crash Mode counts the market data messages the desk already receives. The cross-venue triggers
(`reference_move`) read the public WebSockets listed in section 7, only while the read-only market feeds are on
(Setup's switch, or `--allow-reference-feeds`), behind the gate of `check_reference_url`; the
actions `cancel_makers` and `pause_smart_maker` use the desk's own engine pauses and the batch
`cancel` (3.6), and never cancel a stop or a take-profit (3.7). Tested against the mock exchange
and the paper engine; **[open]** on a real market move.

The Anti-Snipe Shield's status (v1.2.0) is worked out in the core, in one place, and the page
only prints it: `state.shield` (the same object in `rules.shield`) =
`{"state", "label", "reason", "rules_on", "rules_armed", "paused_by", "degraded", "leaders"}`.
An Anti-Snipe rule is an enabled rule with a `reference_move` trigger and a `cancel_makers` or a
`pause_smart_maker` action. The first of these that holds is the state: `no_feeds`
(`Shield NO FEEDS`: the read-only market feeds are off), `off` (`Shield OFF`: no such rule is
enabled), `paused` (`Shield PAUSED`: the rule book is paused - CANCEL ALL, FLATTEN ALL, the dead
man's switch, a rule, a person; `paused_by` says who, and `POST /api/rules/pause
{"paused": false}` resumes), `dry` (`Shield DRY (alerts only)`: no enabled rule is armed for a
live desk), `degraded` (`Shield DEGRADED (fallback)` or `Shield DEGRADED (feed down)`: a leader a
rule reads runs on the fallback stream, or is not live), `on` (`Shield ON`). A trigger that names
one venue needs that leader live and direct; one that reads `any` venue is degraded only when no
venue is live, or when every live one is a fallback. `leaders[]` =
`{"venue", "coin", "state", "host", "time": "event" | "local", "fallback", "reason", "line"}`
(`rules.leaders.feeds[]` carries the same fields): the host really connected and the clock the
quotes are judged by. Binance's futures stream (`fstream.binance.com`) carries the venue's event
time `E`; when it refuses the region (HTTP 451 or 403) the spot pair of the same name is read from
`stream.binance.com` instead, by local arrival time with a 250 ms stutter guard, and the line
reads `Leader BTC fallback: stream.binance.com · local time · live`. A rule's own status gained
`dry` (enabled, not armed for a live desk, with an action that touches the exchange).

### 3.28 The price corridor of a closing IOC - **[doc]** refusal texts + the mock exchange

Hyperliquid refuses an order priced too far from its reference: `Order price cannot be more than
80% away from the reference price`, `Order price too far from oracle`, and, at the open interest
cap, `Order rejected due to price more aggressive than oracle while at open interest cap`. In a
flash crash the limit of a closing IOC, measured from a book that ran away, can lie outside and
the close is refused whole. Since v1.2.0 every closing IOC of FLATTEN ALL, FORCE FLATTEN and the
protective closes is clamped inside the corridor before it is sent: 80 % from the market's mark /
oracle, less 1 % for a reference that moved since the desk read it; the oracle itself for a
minute after an "at open interest cap" refusal. The gate prices only from a context the stream
delivered in the last 60 s - a reference of unknown age never moves a close away from the book.
An IOC the exchange refuses for its price all the same is priced again inside the corridor (from
the refusal's own number when it names one, else 3 % of the distance further in) and sent again,
three times at most, reduce-only and without a builder code like the first.
`state.price_corridor` =
`{"band_pct", "drift_pct", "clamped", "resent", "narrowed": [{"coin", ...}]}`.

## 4. WebSocket feeds: what is actually fast (**[live]**, 20 s samples on mainnet)

| Subscription | Observed cadence | Notes |
| --- | --- | --- |
| `{"type":"bbo","coin":C}` | ~80 ms median (every block in which the BBO changes) | used |
| `{"type":"l2","c":C}` | ~550 ms | snapshot (`{"s":...}`), then diffs: `{"u":{c,t,l,r}}` (testnet) or `{"c":"<base64 raw DEFLATE>"}` (mainnet). Apply: remove indexes `r`, then upsert levels `l`. Optional `"s": nSigFigs`. used |
| `{"type":"l2Book","coin":C}` | several seconds (2-3 pushes per 20 s) | legacy snapshot feed; the docs still say 0.5 s. The subscription ack shows an undocumented `"fast": false`. not used |
| `{"type":"activeAssetCtx","coin":C}` | ~1 s | mark, oracle, funding. used |
| `{"type":"trades","coin":C}` | per trade | used: paper fills, the trade tape, the Smart Maker's re-price rule (3.2) |
| `{"type":"allMids","dex":D}` | ~1 s | deprecated in favor of `fastAssetCtxs`, still served. not used: v1.1.3 followed it on the trading socket as the STALE_FEED beacon, v1.1.4 follows `{"type":"bbo","coin":"BTC"}` instead (a frame is 145 bytes against 26 KB; measured on mainnet 2026-12-03: `allMids` 2 frames in 25 s, 12.5 s apart; BTC `bbo` 278 frames, longest gap 0.57 s) |
| `{"type":"fastAssetCtxs"}` | ~1 s | `data` is base64 raw-DEFLATE of `{coin: {markPx?, midPx?}}`: the first message is a snapshot of every instrument on every dex (1,939 on mainnet, 4,384 on testnet, spot and outcome tokens included), then only changed fields. A `dex` parameter is ignored ("Already subscribed"). used: mids of every market, radar |
| `{"type":"assetCtxs","dex":D}` | ~20 s | `{dex, ctxs: [PerpsAssetCtx...]}`, positional like `meta.universe` (delisted markets keep their slot); first message right after subscribing. used: radar, market list |
| `{"type":"allDexsAssetCtxs"}` | ~30 s | `{ctxs: [[dex, [ctx...]], ...]}` for every dex, 126 KB per message on mainnet. not used (per-dex `assetCtxs` is faster and scales with the loaded dexs) |
| `orderUpdates`, `userFills` | on event | `userFills` starts with a snapshot (`isSnapshot: true`); fills carry `cloid`, `fee`, `builderFee`. used |

The terminal maintains each book from `l2` and overlays every `bbo` update on top, so engines see
the top of book ~80 ms after it changes instead of waiting for the next book push.

### 4.1 `bbo` has no initial snapshot - **[live]**

`bbo` only speaks when the top of book changes. On a quiet book nothing arrives for many seconds
(`io:SKHX`: no message in 12 s on a Saturday; `para:IREN`: the first after 10 s). A consumer that
needs a price at once must subscribe `l2`, which starts with a snapshot. The radar therefore uses
`l2` for every cross-deployer listing and `bbo` only for the most traded markets, treats a top of
book as valid until it changes (up to 60 s), and drops every book when its connection drops.

Oracle cadence (`activeAssetCtx`, 65 s sample on 2026-11-21): BTC's oracle changed every ~3 s;
`xyz:NVDA`'s twice in 65 s (US equities closed).

Diffs do not say which aggregation they belong to, so the price-aggregated book used by the
guard's depth sensor runs on a second connection. A full-precision book only spans 0.04-0.2% of
the price; the guard picks the finest `nSigFigs` whose 20 levels cover its depth window
(e.g. `xyz:NVDA` at 137: `nSigFigs = 4` spans 1.4% per side; `xyz:SP500` at 7090: `nSigFigs = 3`).
The spread sensor always reads the full-precision book. A new depth window (a profile chosen, or
the weekend mode putting WEEKEND STRICT in force or taking it out) subscribes that book again at
the `nSigFigs` the new window needs.

Orders can also be posted over the WebSocket (`{"method":"post","request":{"type":"action",...}}`).
Not used: HTTP keep-alive is simpler. Worth measuring later.

---

## 5. Signing: verified end to end

Two schemes (`hl-core/src/signing.rs`):

1. L1 actions (order, cancel, batchModify): `keccak256(msgpack(action) || nonce_be ||
   vault_flag [...])` signed as `Agent{source: "a"|"b", connectionId}` under the domain
   `{Exchange, 1, 1337, 0x0}`. `"a"` = mainnet, `"b"` = testnet. Signed by the agent wallet.
2. User-signed actions (approveAgent, approveBuilderFee): the action fields are the EIP-712
   message under `{HyperliquidSignTransaction, 1, signatureChainId, 0x0}`. Signed by the master.

Evidence:

- Unit tests reproduce the Python SDK's vectors bit for bit (action hash, order / cloid / trigger /
  vault signatures on both networks, and a user-signed action).
- `kerf doctor` sends well-formed requests signed by a throw-away key to testnet, or with
  `--network mainnet` to mainnet in its signing domain. The exchange answers "User or API Wallet
  0x... does not exist" / "Must deposit before performing actions. User: 0x..." and the address
  it names is the one it recovered from our signature. It matched our key for all 22 request
  formats on testnet, and on mainnet on 2026-12-02. The README lists them under "What is and is
  not verified".

---

## 6. Things to know before using this on mainnet

- Positions are per account and market, not per engine. The engines keep their own books, but a
  reduce-only close is judged by the exchange against the account's net position.
- The oracle-anchored stop of the guard is evaluated in the terminal (native trigger orders work
  on the mark price); it does not fire while the terminal is closed.
- The official UI now has a native Chase order type (post-only, re-prices to the BBO, runs in the
  browser tab, up to 5 at once). KERF's Smart Maker differs by iceberg slicing, a bounded chase
  range, cancel safety, the savings accounting, and by running outside the browser tab, but it is
  no longer a feature the official UI lacks.
- Agent wallets: one unnamed plus up to three named per account. The terminal registers a named
  agent, `kerf`, so it does not replace the user's existing unnamed API wallet. Agent addresses
  should not be reused after de-registration (their nonce history can be pruned).
- Open items **[open]**: the builder fee after `batchModify` on mainnet (confirmed on testnet,
  2.4); real fill / `orderUpdates` ordering versus the HTTP acknowledgement; behavior of a
  rejected replacement in `batchModify` (3.2); whether `scheduleCancel` spares trigger orders
  (3.5); the fill of a fired exchange stop (3.7); builder approval for sub-accounts (3.8); a
  split across deployers with real orders (3.11); a Portfolio Margin account (3.10).

---

## 7. Network surface of KERF

- Outgoing: only `https://api.hyperliquid.xyz`, `https://api.hyperliquid-testnet.xyz` and their
  `wss://.../ws` endpoints. Enforced in code (`hl-core/src/endpoints.rs`, unit-tested), HTTP
  redirects disabled. Switched on in Setup (a dialog lists the hosts and asks first) or started with
  `--allow-reference-feeds`, and only then, the desk also reads
  the public WebSockets of `stream.binance.com` (spot), `data-stream.binance.vision` (Binance's
  market-data-only endpoint, used for the rest of the run once `stream.binance.com` answers HTTP
  451 or 403), `fstream.binance.com` (the USD-M `1000X` perps, the reference of Hyperliquid's `k`
  markets, and the Perp Pulse on its `/public` and `/market` paths), `ws-feed.exchange.coinbase.com`,
  `stream.bybit.com` (`/v5/public/linear`) and `ws.okx.com:8443` (`/ws/v5/public`), behind a gate of
  its own (`check_reference_url`, `wss://` only, no key, no order); the two-host list is not changed
  by it. Measured 2026-11-30: Binance's legacy `/stream` path sends `bookTicker` only; `markPrice`
  and `ticker` arrive on `/market/stream` alone.
- Incoming, loopback only: the MCP endpoint `POST /mcp` (bearer token, off until switched on) and
  the signed webhooks `/api/hook/v1/signals` and `/api/hook/v1/news` (the latter only while the
  read-only market feeds are on). `kerf --mcp` connects to the desk on 127.0.0.1 and nothing else.
- The desk's own window (Windows and macOS builds) is a system webview that shows the desk's page
  from `127.0.0.1`. The page has no link to an outside address: a link (documentation, releases,
  the signing code, the market on TradingView) is a button that hands the address to the window
  over the webview's IPC channel (`{"open": "https://..."}`, accepted only from the desk's own page
  and only as a plain `https` address), and the window opens it in the system browser; the webview
  never navigates to it, so it opens no connection to that host, not even Chromium's preconnect. A
  navigation or a new window to any other address is refused all the same. On Windows the
  webview's own background requests (SmartScreen, translation, component updates, sync, proxy
  detection) and its speculative connections (link preconnect and prefetch, prerendering, DNS
  prefetch) are switched off by its start arguments. A NetLog of the window with the pointer held
  over the outside-link buttons and clicks on them holds connections to the desk only, plus the
  network stack's IPv6 route check (a UDP connect that fails with `ADDRESS_UNREACHABLE`, no
  packet).
- Three WebSocket connections to the same host: trading (books, contexts and trades of the markets
  being traded, user streams, the prints of X-Ray's scan markets), the guard's aggregated books,
  and the radar (market-wide contexts, books of its watch list). About 200 subscriptions in total,
  against a limit of 1,000 per IP.
- X-Ray (3.14) reads other accounts' public positions from the same API host (`clearinghouseState`,
  `vaultDetails`) under a budget of its own of at most 240 of the IP's 1,200 weight a minute; no
  other host, and nothing about the user's own account leaves the desk with it.
- Incoming: `127.0.0.1:8787` only. A request whose `Host` is missing or not this machine, or whose
  `Origin` is not the desk's own page (exact port), is refused (403). The desk's endpoints and its
  WebSocket also need the browser session (section 9). The local automation API (`/api/ext/v1`)
  is served on the same listener and adds no outgoing connection; see
  [extensions.md](extensions.md) and [openapi.yaml](openapi.yaml).
- Runtime check: the first message to the UI carries the allow-list, `lock_holds` (the lock is
  re-checked in the running process against foreign and look-alike hosts) and, with every state
  update, the list of hosts actually contacted. *Setup* shows the result as "Network lock
  verified" (or "Network lock check failed").
- The web UI: `Content-Security-Policy: default-src 'self'; script-src 'self'; connect-src 'self'
  ws://127.0.0.1:* ws://localhost:*; frame-ancestors 'none'; ...`, so the browser itself blocks what
  the page would load from or connect to on another host (a link opened in the system browser or
  in a new tab is not a request of the page).

---

## 8. Mainnet market structure on 2026-11-21 - **[live]**

`perpDexs` lists 11 dexs. Live (not delisted) markets: validator 179, `xyz` 123, `para` 33, `io` 18,
`mkts` 1, so 354 in total. `flx`, `vntl`, `hyna`, `km`, `abcd` and `cash` list only delisted markets
(they listed live markets earlier); the terminal subscribes contexts only for dexs with live
markets (`Universe::live_dexs`). Every live dex uses USDC collateral.

Cross-deployer groups: 25 underlyings are listed on two venues (`xyz` / `para` / `io`). Name
collisions exist and must be filtered by price: the validator perp `SPX` (a memecoin near 0.25) is
not the S&P 500, `STX` (Stacks) is not `para:STX`. The radar groups HIP-3 names through
`base_symbol`, keeps validator tickers as they are, and drops listings more than 10% away from
the group's median price. Deployers can also use different oracles for the same name: on this day
`io:SKHX`'s oracle sat ~7% above `xyz:SKHX`'s, which is why the radar measures every gap against
each venue's own oracle and shows the oracle basis separately.

---

## 9. KERF's own local API: the desk's endpoints

Not Hyperliquid: these are the requests the desk's UI sends to `kerf.exe` on `127.0.0.1:8787`
(`crates/kerf/src/api.rs`, `ext_api.rs::ui_router`). The local-only check applies as everywhere: a
missing or non-local `Host`, or an `Origin` other than the desk's own page (`http://127.0.0.1`,
`localhost` or `[::1]` with the desk's exact port; developer builds also accept the Vite dev
server on port 5173), gets `403 KERF only accepts local requests`. They answer
`{"ok": true, "data": ...}` or `400 {"ok": false, "error": "<message>"}`, a plain message string,
unlike the automation API's structured errors. Scripts use `/api/ext/v1` instead
([extensions.md](extensions.md), [openapi.yaml](openapi.yaml)).

### Browser session

Every `/api/*` route except `/api/health` and the automation API (`/api/ext/v1/*`, bearer tokens),
and the UI's WebSocket `/ws`, need the session cookie:

- At every start KERF makes a random 256-bit secret, stores it next to the config in
  `kerf-ui-<port>.secret` (one file per port; readable by your account only; removed at a clean
  exit) and opens `http://127.0.0.1:<port>/?k=<secret>` in its own window (Windows and macOS
  builds, `[window] mode = "native"`) or in the system browser (`--browser`, `mode = "browser"`,
  Linux); the console prints the same URL. With `--headless` or `open_browser = false` nothing is
  opened, and `kerf.exe`, which has no console, writes that URL to `kerf.log` next to the config
  instead (the log is readable by your account only).
- `GET /?k=<secret>` answers `303` to `/` with
  `Set-Cookie: kerf_ui_<port>=<secret>; HttpOnly; SameSite=Strict; Path=/`, so the secret leaves the
  address bar. A wrong key sets nothing: a browser that is signed in already (an old sign-in
  address from its history) goes on to `/` with its session unchanged, any other gets the sign-in
  page. One desk runs per config folder: a second launch on the same folder finds the running desk
  through `kerf.lock` there (`pid=`, `address=`; held by the desk's process, released by the
  system when it ends), says `KERF is already running on port <port> (PID <pid>)`, reads the
  desk's `kerf-ui-<port>.secret` and opens the same signed-in URL, also with `open_browser = false`
  (starting KERF again means "show the desk": a desk in its own window is brought to the front
  through `POST /api/window/show`); only `--headless` keeps everything closed, and then
  the console prints the URL. It writes nothing in the folder. When nothing answers at the
  address in `kerf.lock`, or another program holds the file, the second launch opens no browser:
  it says which of the two it found and what to do, and exits with code 1.
- Without the cookie (compared in constant time) the desk's endpoints answer
  `401 {"ok": false, "error": "not signed in: ..."}` and the app shell (`/`, unknown paths) is a
  small page asking to start kerf.exe again. The UI's scripts, styles and icons stay public.
- A local script that needs a desk endpoint sends the cookie: `Cookie: kerf_ui_<port>=<contents of
  kerf-ui-<port>.secret>`.
- A browser that falls more than 128 messages behind the desk's WebSocket feed is disconnected
  (close code 1013); the page reconnects a second later and receives a fresh snapshot instead of
  keeping a view with messages missing.
- Once QUIT ENGINE (or Ctrl+C, Ctrl+Break, closing the console window, SIGTERM) has started the
  shutdown, every request that could open or add to a position answers `KERF is shutting down:
  nothing new starts`. Every window of the desk hears `{"t": "engine_quit"}` on its WebSocket before
  the engine stops (v1.2.1): the page shows its stopped screen, asks for nothing more and opens no
  socket until someone comes back to it, where it used to take the closed connection for a crash
  and knock on the port once a second. The windows of one browser also tell each other (a
  BroadcastChannel `kerf-engine-quit` and the `localStorage` key `kerf.engineQuit`), which covers a
  window whose socket was already down. Cancels and closes still run: cancel all, flatten all, flatten or close a
  position, cancel an order, stop a Smart Maker, pull or cancel a ladder, close a pair.

### Endpoints

| Request | Body | `data` |
| --- | --- | --- |
| `POST /api/leverage` | `{"coin", "leverage", "cross"}` | `{"coin", "leverage", "cross", "simulated"}`. Checked first: 1x up to the market's `maxLeverage`, and no Cross on an isolated-only market (`onlyIsolated`, `strictIsolated`, `noCross`). Paper: applied locally, `simulated: true`. Live: `updateLeverage` signed by the agent wallet (an essential action for the rate guard), answered once Hyperliquid accepts it (`simulated: false`), or `Hyperliquid refused the leverage change: ...`. |
| `POST /api/positions/breakeven` | `{"coin"}` | `{"id", "moved"?, "stop_px", "buffer_bps", "entry_px", "round_trip_bps", "fee_tier"}`: the exchange stop (a `tpsl: "sl"` trigger, 3.7) of a position in profit goes to the entry plus the round-trip fees (taker + builder both ways, `buffer_bps`). A stop already protecting the position moves (`moved: true`, its take-profit stays); otherwise one is placed. Refused without a position or when the mark is not far enough in profit (the stop would fire at once). |
| `POST /api/twap/start` | `{"coin", "is_buy", "usd" \| "size", "duration_min", "slice_interval_s"?, "randomize"?, "price_guard"?, "mode"?: "strict_passive" \| "catch_up", "max_spread_bps"?, "split"?, "offset_ticks"?, "max_chase_bps"?, "shield_enabled"?, "exchange_stop"?}` | `{"id", "venues", "slices", "slice_interval_ms"}`. A Passive TWAP: 1 minute to 24 hours, at most 240 slices, at least $10.50 in all. `split: true` works it on up to three deployers of the same contract (`venues` lists them). `POST /api/twap/preview` takes the same body and answers the slicing and the estimate without starting anything (`slices`, `slice_interval_ms`, `slice_usd`, `total_usd`, `est_saved_bps`, `est_saved_usd`, `taker_cost_bps`, `passive_cost_bps`, the fee rates); `POST /api/twap/cancel` takes `{"id"}`. |
| `POST /api/entry/start` | `{"coin", "is_buy", "level", "cross"?: "up" \| "down", "usd" \| "size" \| "risk_usd", "style"?: "ioc" \| "limit", "trigger"?: "local" \| "exchange", "cap_bps"?, "rest_s"?, "expires_in_s"?, "exchange_stop"?, "protect"?}` | `{"id", "level", "limit_px", "size", "notional_usd", "price", "trigger": "mark price" \| "book mid", "distance_pct", "loss_at_stop_usd", "risk_usd", "confirm_readings", "confirm_ms", "natural", "trigger_mode", "notice"}`. A breakout entry (3.11): one order when `price` (the mark of a perp, the book mid of a spot pair) crosses `level` in the direction `cross` (left out: up for a buy, down for a sell; `natural` says whether it is that pair). Refused when the price is already at or through the level, with stale data, on a reduce-only market, below $10 at the cheaper of the level and the limit, or when 16 entries wait already. `limit_px` is `level` moved `cap_bps` (default 20, 1-500) against the order on the tick grid; `style: "limit"` rests the remainder there for `rest_s` (default 60, 1 s to 24 h). `risk_usd` sizes from the loss at the stop of `exchange_stop`, fees included, and is checked again at the cross. `protect` takes the object of `/api/positions/protect` and needs a stop in `exchange_stop`; it is attached to the position once that stop rests (a position that already has a protector keeps it). `trigger: "exchange"` (perps, `ioc` style only) places a stop-entry at once: a market trigger at `level`, not reduce-only, bounded by `limit_px`, that rests on Hyperliquid and fires on its mark whether KERF runs or not; the confirmation readings do not apply, the exchange stop is attached by KERF on the fills (so only while KERF runs, which `notice` says), a level already crossed before the trigger could be placed ends the entry as `missed`, and a resting trigger is not moved (cancel and arm a new one). Its client id is saved before it is sent: after a restart the entry follows the same trigger, and a re-sync that no longer finds it ends the entry as `interrupted`. The entry is saved in the standing file before this answer. `POST /api/entry/preview` takes the same body and answers the same numbers without arming anything; `POST /api/entry/cancel` takes `{"id"}`; `POST /api/entry/move` takes `{"id", "level"}` (a waiting entry only; with `risk_usd` the size follows) and answers `{"id", "level", "limit_px", "size"}`. `state.entries[]`: `state` (`waiting`, `armed` (an exchange trigger sent or resting), `fired`, `resting`, `closing`, `filled`, `unfilled`, `canceled`, `expired`, `missed`, `failed`, `interrupted`), `reason`, `held` (why readings do not count now), `refusal` (why a cross would be refused now), `confirm` (`[readings, needed]`), `filled_sz`, `avg_px`, `partial`, `restored`, `trigger_mode`, `on_exchange` (the exchange trigger was acknowledged), `events`. |
| `POST /api/venues` | `{"coin", "is_buy", "usd"}` | `{"coin", "advice", "rows", "valid_venues", "split", "mismatched"}`: the listings of the same contract by other deployers for a passive entry of this size. `advice` is `null` unless one is at least 1.5 bps cheaper (price on both sides of its quote, maker + builder fee, next hourly funding); `mismatched` counts listings left out because their price is more than 2% away (another unit); `split` says whether a split order would use more than one. |
| `POST /api/positions/protect` | `{"coin", "protect": {"mode": "auto_be", "trigger_pct"?, "trigger_bps"?, "offset_bps"?, "after_tp1"?} \| {"mode": "trail", "activate_pct", "trail_pct", "min_step_bps", "trail_bps"?, "trail_usd"?, "activate_px"?} \| null}` | the protector's state (`badge`, `state`, `trigger_px` (`null` for Auto-BE only after TP1 and for a trail from the start), `trigger` (`profit`, `tp1`, `profit_or_tp1`, `activation`, `at_once`), `breakeven_px`, `stop_px`, `peak_px`, `mark_px`, `moves`, `refused`, `message`, ...), or `{"removed": true}` for `null` (the exchange stop stays where it is). Needs an open position. It watches Hyperliquid's mark price and only ever tightens the stop of 3.7. Unknown fields are refused. Auto-BE moves the stop once to breakeven: the entry beyond the round-trip fees at the account's own rates (taker + builder each way), plus `offset_bps` (0-500) beyond that, rounded toward profit; it fires at a profit of `trigger_pct` (0.01-100) or `trigger_bps` (1-10,000) of the entry, never both, or with `after_tp1` as soon as the first take-profit of the position's ladder fills (with a profit trigger too: whichever comes first; `after_tp1` alone needs no profit). A breakeven stop that would sit on or past the mark (the market came back through it) is not placed: the protector waits until the mark leaves room. A take-profit that filled stays counted across a restart and an entry that moves. A trail takes one distance: `trail_pct`, or `trail_bps`, or `trail_usd` (the other two absent, `trail_pct` 0); `activate_pct` or `activate_px` starts it, both 0 / absent start it at once. Kept across a restart in the standing file (3.11). |
| `POST /api/size-pct` | `{"coin", "pct", "leg_b"?, "beta"?}` | `{"usd", "available_usd", "leverage", "cross", "note"}`: `pct` % of the free margin at the market's leverage, 5% kept back for fees and slippage (per leg for a pair). Paper mode sizes from a simulated $100,000. On a spot pair: `pct` % of the free spot USDC, no leverage. |
| `POST /api/cancel-market` | `{"coin"}` | `{"engines", "orders"}`: stops KERF's engines on this market and cancels its other resting orders there. Exchange stops and orders placed from another client stay. Still accepted while the desk is shutting down, like CANCEL ALL: it only reduces risk. |
| `POST /api/demo` | `{"coin"?}` (default: the selected market) | `{"id", "coin", "usd": 1000}`. Paper mode only (refused in live mode): a $1,000 Smart Maker buy one tick inside the spread, shield on. |
| `POST /api/orders/move` | `{"coin", "kind": "sl" \| "tp" \| "limit", "px", "oid"?}` | `{"kind", "px", "moved"}`: a line dragged on the candle chart. `px` is put on the market's tick grid here and answered as a wire string. `sl` / `tp` move the exchange stop (or take-profit) whose trigger order is `oid` (one adopted from an earlier session too, 3.7), or without `oid` every one of the position on `coin`, to that price, each keeping the size it protects (the new trigger is placed first, the old one canceled once the new one is acknowledged); refused when the level would trigger at once against the book's mid or the exchange's mark (a long's stop at or above either, its take-profit at or below either; the reverse for a short), without a position, with stale data or with no request budget to spare. A stop moved by hand drops a Position Protector move still on its way; moved looser than the level the protector itself set, it removes the protector, which would pull it back. `limit` (needs `oid`): only the desk's own 1-click orders; the old order is canceled and the new one placed post-only through the certified fee path once the cancel is confirmed, with what the old one had left (refused if the new price would cross the book or leave less than $10). Live, the new order waits for the order stream's word on what the old one had left. CANCEL ALL, FLATTEN ALL and the exit drop a move still in flight. `state.orders[]` says which lines can move (`movable`). A take-profit ladder: `tp` with the `oid` of a rung moves that rung only (it becomes a price); without `oid` it is refused unless one rung is left. A rung's order in `state.orders[]` carries `rung: {"index", "of", "share_pct"}`, and `POST /api/orders/cancel` on it removes that rung only (its share stays under the stop). `state.stops[].tp_ladder` lists the rungs (`share_pct`, `pct`, `trigger_px`, `sz`, `state`: `waiting`, `placing`, `armed`, `moving`, `done`, `small`, `rejected`, `message`). |
| `POST /api/positions/close` | `{"coin", "fraction", "maker"?}` | `{"size"}` (a taker close) or a Smart Maker's `{"id"}` (`maker: true`). A share below 100% worth less than $10 at the price the order would get is refused before anything is sent ("25% of this position is $7.42: Hyperliquid refuses a partial close under $10 - close 100% at market (allowed below $10) or a larger share"); 100% at market closes whatever it is worth, and a maker close under $10 is refused (it would have to rest). |
| `POST /api/positions/chase-close` | `{"coin", "fraction": 0-1, "escalate_bps"?: 2-500 (default 30)}` | `{"id", "size", "escalate_bps"}`: that share of the position closed passively by a reduce-only Smart Maker (`id` is its). Once the book runs `escalate_bps` against the position from the touch the close started at, the chase is stopped and, when it is over, the part it did not fill goes out as a reduce-only IOC within the flatten cap, never larger than the position. CANCEL ALL, FLATTEN ALL and Stop All drop the escalation with the chase. |
| `POST /api/positions/reverse` | `{"coin", "slippage_bps"?: (default 50, at most 500), "keep_stop"?: bool}` | `{"id", "stop_carried"}`: a reduce-only IOC closes the position within the cap, then an IOC opens the other side for the size the close actually filled (read from its fills, not from the request); less than $10 is not reopened. `keep_stop` moves the position's exchange stop (and take-profit) to the new side at the same percent distances. One reverse per market at a time; CANCEL ALL and FLATTEN ALL stop one that has not opened yet. `state.reverses[]`: `id`, `coin`, `was_long`, `position_sz`, `closed_sz`, `opened_sz`, `state` (`closing`, `opening`, `done`, `failed`), `reason`, `started_ms`, `events`. |
| `POST /api/positions/bulk` | `{"action": "close_losers" \| "close_winners" \| "trim", "fraction"?: (trim, between 0 and 1), "maker"?: bool}` | `{"action", "closed": [{"coin", "name", "upnl", "result"}], "skipped": [{"coin", "name", "why"}]}`. Close Losers / Close Winners close every perp position whose unrealized P&L is below / above zero, Trim the same share of every one, each as `/api/positions/close` would (so a partial close below $10 is skipped for that market only). A leg of a running pair or carry, and a market with a reverse or a chase close working, are skipped with the reason. |
| `POST /api/positions/stress` | `{"shocks_pct"?: [..]}` (1-12 moves between -100 and +1000; none: -5, -10, -15, -25, +15) | `{"account_value_usd", "scenarios": [{"shock_pct", "pnl_change_usd", "account_value_after_usd", "cross_equity_after_usd", "cross_maintenance_after_usd", "cross_margin_ratio", "cross_liquidated", "positions": [{"coin", "pnl_change_usd", "notional_after_usd", "isolated_equity_after_usd", "liquidated"}]}], "cross_liquidation_shock_pct", "positions": [{"coin", "name", "cross", "margin", "margin_from", "max_leverage"}], "maintenance_rule"}`. Every perp mark moved by the same percent. Maintenance margin is half of the initial margin at the market's maximum leverage (`notional / (2 x max leverage)`); the cross positions share the account's equity outside the isolated ones and are liquidated below their total maintenance; an isolated position is liquidated when its own margin plus P&L falls below its own. An isolated position's margin is read back from the exchange's liquidation price (equity equals maintenance there), on paper from the notional at entry over the leverage. `cross_liquidation_shock_pct` is the move at which the cross part would be liquidated (both sides are linear in the move), left out when no move above -100% does it. Refused until the account's value has been read. |
| `GET /api/record/status` | | `{"on", "dir", "written", "dropped", "bytes", "ring_bytes", "segments", "first_ms", "error", "markets": {coin: trades}}`: the local market data recording of this network (also `state.recording` without `markets`). Every public trade of the markets the desk follows (full book + trades subscriptions) and their books once a second, in a ring of segment files of at most 64 MiB under `<config folder>/recording/<network>/`. The core hands records to a writer thread through a bounded queue and never waits: what does not fit is dropped and counted (`dropped`). |
| `GET /api/record/trades` | `?coin=&from=&to=&limit=` (ms; default the last 24 h, 50,000 trades, the newest kept) | `{"coin", "from_ms", "to_ms", "trades": [[t_ms, px, sz, "B" \| "A"]], "coverage": {"intervals": [[from, to]], "first_ms"}, "dropped", "truncated"}`. `coverage` is when the desk recorded this market: from following it (and the connection up) to no longer following it, the connection going down, the last heartbeat of a session, or now while it records; `first_ms` is the market's first trade the ring holds. `dropped`: records lost in the range (the data has holes there). |
| `GET /api/record/books` | `?coin=&from=&to=&step=&limit=` (`step` ms, at least 1000) | `{"coin", "from_ms", "to_ms", "step_ms", "books": [{"t_ms", "bids": [[px, sz]], "asks": [[px, sz]]}], "coverage", "truncated"}`: recorded books, 20 levels a side, the first of each step. |
| `GET /api/record/flow` | `?coin=&from=&to=&interval=&bucket=` (`interval` ms, default 60,000; `bucket` a price step, 0 for none) | `{"coin", "from_ms", "to_ms", "interval_ms", "bucket", "bars": [{"t_ms", "buy", "sell", "buy_usd", "sell_usd", "trades", "levels": [[level, buy, sell]]}], "profile": [[level, buy, sell]], "coverage", "dropped", "truncated"}`: the recorded trades summed by bar (aggressive buys and sells, in coins and USD) and by price bucket (`level` is its lower edge): the delta (CVD), the footprint and the volume profile come from this and from nothing else. At most 5,000 bars. |
| `POST /api/alerts` | `{"coin", "px", "way"?: "up" \| "down", "note"?}`, or `{"coin", "line": {"t1", "p1", "t2", "p2", "extend"?: "none" \| "right" (default) \| "both"}, "way"?, "note"?}`, or `{"coin", "zone": {"lo", "hi", "on"?: "enter" (default) \| "exit"}, "note"?}` | `{"id", "way", "level"}`: a price alert; `way` left out is up for a level above the price now, down below it. A `line` alert holds the price against a sloped line through two points of the chart (times in ms): its level is the line's price at each moment, so it moves with time (a trend line, a channel's edge); `extend: "none"` waits for the first point and can no longer fire after the second. A `zone` alert fires when the price comes inside `lo`-`hi` (`enter`) or leaves it (`exit`); refused when the price already is. `state.price_alerts[]` carries `line` and `zone`. The price is the mark of a perp, the book mid of a spot pair; refused when it is already through the level. It fires once (a Critical alert with its note), stays listed as fired, is kept in the standing file and keeps its market followed while it waits; at most 64. `POST /api/alerts/remove` takes `{"id"}`. `state.price_alerts[]`: `{"id", "coin", "px", "way", "note", "created_ms", "fired_ms", "fired_px"}`. |
| `GET /api/analytics` | `?range=session\|7d\|30d\|all` | `{"from_ms", "to_ms", "curve": [[t_ms, net]], "days": [{"date", "start_ms", "net_usd", "realized_usd", "fees_usd", "funding_usd", "fills", "closing_fills", "volume_usd"}], "metrics": {"net_usd", "realized_usd", "fees_usd", "funding_usd", "volume_usd", "maker_pct", "fills", "closing_fills", "wins", "losses", "win_rate_pct", "profit_factor", "avg_win_usd", "avg_loss_usd", "expectancy_usd", "largest_win_usd", "largest_loss_usd", "max_drawdown_usd", "max_drawdown_from_ms", "max_drawdown_to_ms", "best_day", "worst_day", "active_days", "winning_days", "sharpe_active_days"}, "range", "skipped_lines", "network", "account", "mode"}`, from the journal. Net P&L of a fill: its realized P&L minus its fees (a spot buy's fee is in the tokens, carried by the sale's realized P&L); a funding payment adds its USDC; unrealized P&L is not in it. A closing fill (one with realized P&L) wins when its realized P&L beats its own fee. Days are UTC; the Sharpe figure is the mean over the standard deviation of the active days' net, times sqrt(365). The curve keeps at most 2,000 points (the lowest and highest of every stretch). `GET /api/analytics.csv` gives the days as CSV. |
| `GET /api/xray` | | X-Ray of the selected market (3.14), the same body the desk pushes as `{"t": "xray"}` (on change, at most twice a second, at least every 5 s, and at once after `/api/select`): `{"coin", "mid", "network", "rows": [{"id", "source": "print" \| "read", "coin", "display", "t_ms", "seen_ms", "buy", "px", "sz", "usd", "prints", "taker", "taker_short", "tag", "maker", "maker_usd", "intent", "intent_label", "confirmed", "before_szi", "after_szi"}], "magnets": [{"side": "long" \| "short", "lo", "hi", "px", "notional_usd", "wallets", "distance_bps"}], "whales": [{"address", "label", "kind", "vault", "account_value", "read_ms", "positions", "largest_usd", "position"}], "status": {"enabled", "budget_per_min", "used_last_min", "weight_per_read", "queue", "profiles", "in_flight", "paused_until", "stats": {"reads", "vault_reads", "rate_limited", "errors", "dropped_queue", "last_error"}}, "config", "scan_markets", "note"}`. Rows: newest first, at most 120; `intent` is `open_long`, `add_long`, `close_long`, `open_short`, `add_short`, `close_short`, `flip`, `liquidation` or `null` (not read yet); `confirmed: false` means estimated from the last read and the prints since. Magnets: at most 16, in price order. `POST /api/xray/config` takes the whole `config` (`{"enabled", "min_print_usd" (>= 1,000), "min_position_usd" (>= 10,000), "budget_per_min" (40-240), "watch": [{"address", "label", "kind": "whale" \| "vault", "added_ms"}] (at most 200), "scan_markets": [..] (at most 6)}`) and answers `{"config"}`; `POST /api/xray/watch` takes `{"address", "label"?, "kind"?: "whale" \| "vault", "remove"?: true}`. Kept per network in `kerf-xray.json` next to the config (`schema_version` 1). |
| `state.micro` | | The order flow signals of the selected market (3.15), `null` before its first book: `{"coin", "obi", "vpin", "vpin_buckets", "vpin_window", "vpin_filling", "bucket_usd", "absorbing": "bid" \| "ask" \| null, "absorptions": [{"side", "px", "hit_usd", "shown_usd", "at_ms"}]}`. |
| `POST /api/chase/start` `toxicity` | `{"enabled", "vpin_high"?, "vpin_pause"?, "obi_against"?, "retreat_ticks"?, "hold_ms"?, "vpin_release"?, "absorption_returns"?}` | The Smart Maker's Toxicity Guard (3.15), off when left out. `state.chases[].toxicity`: `{"enabled", "state": "none" \| "retreat" \| "pause", "ticks", "until_ms", "vpin", "obi", "stats": {"retreats", "pauses", "absorption_returns"}}`; a chase the guard holds back has `phase: "retreat"`, and each step is an event of kind `toxicity`. |
| `POST /api/twap/start` `adaptive` | `{"depth_share"?, "depth_bps"?, "min_interval_ms"?, "max_interval_ms"?, "max_slice_usd"?, "pace_cap"?}` | Adaptive Slice (3.16); also on `/api/twap/preview`. Refused outside `depth_share` (0, 1], `depth_bps` 1-500, `min_interval_ms` >= 5,000, `max_interval_ms` >= `min_interval_ms`, `max_slice_usd` >= 12.5, `pace_cap` 1-20 (default 4). `state.twaps[].adaptive` echoes it, `state.twaps[].adaptive_last`: `{"depth_usd", "obi", "spread_bps", "urgency", "slice_usd", "interval_ms", "held_to_schedule", "pace_capped"}`. |
| `GET /api/rules`, push `{"t":"rules"}` | - | `{"schema_version", "paused", "paused_reason", "live", "news_allowed", "limits": {"rules": 32, "triggers": 6, "actions": 4, "coins": 8}, "rules": [rule + "state": {"status": "armed"\|"cooling"\|"capped"\|"off"\|"paused"\|"no_data", "detail", "now", "truth", "readings", "last_fired_ms", "fires_hour", "notional_hour"}], "log": [{"t_ms", "rule_id", "name", "coin", "why", "paper", "actions": [{"kind", "ok", "detail"}]}]}` (3.18). |
| `POST /api/rules/save` `{"rule"}`, `/remove` `{"id"}`, `/enable` `{"id", "enabled"}`, `/pause` `{"paused"}` | rule: `{"id"?, "name", "enabled"?, "coin", "match": "all"\|"any", "triggers": [{"kind", ...}], "actions": [{"kind", ...}], "cooldown_s"? (60), "max_fires_per_hour"? (4), "max_notional_usd"?, "live"? (false)}` | the rules object; refused with the reason (3.18). Pausing runs during a shutdown too. |
| `POST /mcp` | JSON-RPC 2.0, `Authorization: Bearer <kerf-mcp.token>` | MCP (Streamable HTTP, one JSON answer): `initialize`, `ping`, `tools/list`, `tools/call`, an empty `resources/list`, -32601 for any other method; 403 while off, 401 without the token, 202 for a notification (3.19). `GET` / `DELETE`: 405. |
| `GET /api/mcp`, `POST /api/mcp/config` `{"enabled"?, "read_only"?}`, `/api/mcp/token`, `/api/mcp/rotate-token` | - | `{"enabled", "read_only", "backtest_flag", "tools": [{"name", "title", "description", "enabled", "why_off"}], "http": {"url"}, "stdio": {"command", "args"}, "client_config", "token_hint", "clients", "audit": [{"t_ms", "client", "transport", "method", "tool", "args", "ok", "error", "ms", "bytes"}]}`; the token only from `/api/mcp/token`. |
| `POST /api/keep-awake` `{"on", "display"?}`, `state.keep_awake` | - | `{"on", "display", "active", "method", "error"}`; saved as `[keep_awake]` in kerf.toml. |
| `POST /api/import?name=&format=csv\|parquet` (raw body, 64 MiB), `GET /api/import`, `POST /api/import/remove` `{"id"}` | - | `{"dataset": {"id", "name", "format", "bars", "first_ms", "last_ms", "interval_ms", "columns", "skipped_rows", "imported_ms", "has_volume", "has_flow"}}`; the list with `limits` (3.20). `/api/script/run\|backtest\|bars` take `"dataset": "<id>"`. |
| `state.pulse` | - | `{"allowed": false}` without `--allow-reference-feeds`; else `{"coin", "venues": [{"venue", "symbol", "kind", "mid", "mark", "basis_bps", "funding_1h_bps", "funding_interval_h", "next_funding_ms", "oi_usd", "volume_24h_usd", "state", "reason", "host", "age_ms"}], "aggregate": {"mid_median", "hl_premium_bps", "funding_1h_bps_weighted", "hl_funding_minus_others_bps", "oi_total_usd", "hl_oi_share", "venues_live"}, "none_reason", "note"}` (3.21). |
| `POST /api/hook/v1/news` (signed like the signals webhook), `POST /api/news/test` (the page), `state.news` | `{"headline", "source"?, "url"?, "coins"?, "id"?}` | `{"id", "duplicate"}`; `state.news`: `{"allowed", "webhook": {"path", "enabled"}, "items": [{"id", "t_ms", "source", "headline", "url", "coins", "matched": [{"rule_id", "name"}]}]}` (3.21). |
| `GET /api/record/oi-profile` | `?coin=&from=&to=&bucket=` | `{"coin", "from_ms", "to_ms", "bucket", "levels": [{"level", "new_longs", "new_shorts", "longs_closing", "shorts_closing", "volume"}], "totals", "intervals", "unplaced_oi", "skipped", "coverage", "truncated"}` (coins): where open interest was added or taken out (3.17), from the recording only. |
| `state.reference` | started with `--allow-reference-feeds` only | `{"allowed": false}` normally. With the option: `{"allowed": true, "coin", "quotes": [{"source", "venue", "symbol", "scale", "perp", "bid", "ask", "mid", "basis_bps", "age_ms", "stale", "state", "reason", "host"}], "none_reason", "error", "note"}`: the selected perp of Hyperliquid's own dex on Binance (the spot `<COIN>USDT` book ticker; for a `k` market the USD-M perp `1000<COIN>USDT`, which quotes the same thousand tokens, because the spot pair moves in steps of about 30 bps at PEPE's price) and Coinbase (`<COIN>-USD` ticker, times 1000 for a `k` market), read-only, in Hyperliquid's units, `basis_bps` Hyperliquid's mid against the venue's. `state`: `live` (a quote of the last 10 s), `connecting`, `waiting` (connected, no quote yet), `absent` (the venue does not list it: Coinbase answers "not a valid product", Binance sends no quote for 20 s; a quote later makes it live again), `blocked` (every endpoint answered 451/403: not from this region; tried again every 10 minutes), `down` (the connection failed or dropped; `reason` says why and when it tries again). `host` is the endpoint read (`data-stream.binance.vision` after a regional refusal of `stream.binance.com`). `none_reason` says why a market has no reference (a HIP-3 market, a spot pair). `state.reference_contacted` lists the reference hosts connected to; `hello.zero_trust.reference_feeds` / `reference_hosts` say whether the option is on. The allow-list of Hyperliquid hosts is unchanged. |
| `state.rtt` | | v1.2.0. `{"ack_p50_ms", "ack_samples", "ack_source": "ack" \| "api", "ws_p50_ms", "ws_samples", "high", "shown_ms", "text"}`: the median of the last (up to 20) acknowledgements of the desk's own order actions (before there are three, of its plain reads), and of the last (up to 10) pings of the trading socket. `high`: the median acknowledgement is above 300 ms, or the last five pings were all above 200 ms; then `text` is `High RTT (~X ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms) to beat CEX impulses` and the page shows an amber badge by the Shield chip and in the Smart Maker form. It warns and blocks nothing. |
| `state.stuck_exits[]` | | v1.2.0. `{"coin", "what": "Chase Exit" \| "Chase + IOC" \| "reduce-only close", "id", "since_ms", "szi", "why": "STALE_FEED" \| "no answer from the exchange" \| ..., "auto", "text"}`: a closing engine whose market data stalled (for 1.5 s; at once when the feed watchdog names a `STALE_FEED`) or whose request waited 5 s for its answer while the position is open. Raised with a critical alert; the page shows a banner with `Escalate to IOC` (the row's own 100 % close, which takes the passive order off first) and `Flatten`. `auto`: a Chase + IOC that may escalate is finished by the desk itself - the moment the feed is back the distance is judged on the book as it stands and the rest goes out as a reduce-only IOC. The row goes when the position is flat or the engine works again. Also raised when a CHASE EXIT or a reduce-only Smart Maker ends as done with a rest it could not post - under the $10 a resting order needs - and that rest is the whole position (`why`: the engine's own last line, "finished: the remaining ... is below the exchange's $10 minimum"); a Chase + IOC in that place raises nothing and closes the rest by its reduce-only IOC. A rest left by the exit of a share is not listed. |
| `state.positions[]` | | `coin`, `szi`, `entry_px`, `mark_px`, `notional`, `upnl`, `realized`, `margin_used`, `liquidation_px`, `leverage`, `cross`, `adl_index`, `adl_rank`, `be`. `be` (v1.2.0) = `{"stop_px", "buffer_bps", "ok", "problem"}`: where `POST /api/positions/breakeven` would put the stop right now (the entry plus the round trip's fees at the account's own tier and the funding since the position opened, on the price grid; 7.0 bps for a Standard taker round trip), whether it can be set, and why not in the words the request refuses with - the BE button prints these and computes nothing. `adl_index` is Hyperliquid's auto-deleveraging index `(mark / entry) x (notional / account value)` (a short's price ratio taken as `entry / mark`); the exchange deleverages the users in profit with the highest index first and does not publish the queue, so `adl_rank` ranks the account's own positions in profit by it (1 = first). |
| `POST /api/basket` | `{"legs": [{"coin", "is_buy", "weight"?: (default 1)}], "total_usd", "maker"?: bool, "slippage_bps"?: 1-500 (default 50)}` | `{"legs": [{"coin", "name", "is_buy", "usd", "size", "limit_px" \| "id" \| "error"}]}`: 2 to 6 distinct markets, `total_usd` split by weight; an IOC on each leg `slippage_bps` through the touch, or (`maker`) a Smart Maker on each. Every leg is checked first (the HIP-3 Guard, stale data, the $10 minimum, spot sells within the free tokens) and the basket is refused whole when one leg would be. |
| `POST /api/iceberg/start` | `{"coin", "is_buy", "px", "total_sz", "display_sz", "variance_pct"?, "tif"?: "alo" \| "gtc", "reduce_only"?}` | `{"id", "px", "total_sz", "display_sz"}`: one slice of `display_sz` (varied by up to `variance_pct`) rests at `px`; the next goes only once the exchange has the last one's final status, so the filled size never exceeds `total_sz`. CANCEL ALL, FLATTEN ALL, Stop All and the dead man's switch stop it; it is saved in the standing file and comes back stopped after a restart. `POST /api/iceberg/cancel` takes `{"id"}`. `state.icebergs[]`: `id`, `coin`, `is_buy`, `px`, `total_sz`, `display_sz`, `variance_pct`, `tif`, `reduce_only`, `filled_sz`, `progress`, `visible_sz`, `slices_done`, `state` (`working`, `crossed`, `stopping`, `filled`, `canceled`, `failed`), `reason`, `started_ms`, `finished_ms`, `events`. |
| `POST /api/ladder/move` | `{"id", "start_px", "end_px"}` | `{"id", "asked", "moving": true}`: a ladder's bounds dragged on the chart. Its unfilled levels are pulled; once they are off the book, what the ladder has not filled goes out again between the new bounds with the same profile, skew, take-profit, stop and time in force, in as many levels as it had, as are unfilled and as $10 each allows. The new grid is a ladder with a new id; every id the ladder had keeps naming it. `id` in any ladder request (`move`, `pull`, `cancel`) may be any id of that chain: the answer's `id` is the grid that works now and `asked` the id that was sent. A second move while the first still waits replaces its bounds. `state.ladders[]` rows carry `origin` (the chain's first id), `moved_from`, `moved_to` and `move_pending`. |
| `POST /api/ladder/cancel`, `POST /api/ladder/pull` | `{"id"}` | `{"id", "asked", "move_dropped"}`: cancels the entries and the take-profits (`pull`: the entries only) of the grid that works the ladder now, whichever id of its chain was sent. `move_dropped`: a move was still waiting for the old entries to leave the book and was dropped with it, so no grid starts after the cancel. CANCEL on a market (`/api/cancel-market`) and CANCEL ALL drop waiting moves the same way. |
| `POST /api/order/market` | `{"coin", "is_buy", "usd"? \| "size"?, "slippage_bps"?: 1-500 (default 50), "reduce_only"?}` | `{"coin", "side", "size", "limit_px", "slippage_bps", "notional_usd", "reduce_only"}`: an IOC priced through the touch by the slippage cap (never unbounded), checked like any entry: fresh data, the HIP-3 Guard, the $10 minimum, the Tilt Guard (3.22). `reduce_only` never sells more than the position and may close a remainder under $10. |
| `POST /api/orders/cancel-last` | `{"coin"?}` | `{"oid", "coin", "name", "side", "px", "owner", "routed"?}`: the newest resting order of the desk (on one market, or on any) is canceled; an order a task works stops that task (`routed` says which), as a cancel from the orders table does. Exchange stops and take-profits are never taken. |
| `POST /api/positions/chase-exit` | `{"coin", "fraction"?: (0, 1] (default 1), "max_chase_bps"?: 1-10000}` | `{"id", "size", "side", "reduce_only": true, "passive": true, "max_chase_bps"}`: CHASE EXIT, that share of the position closed by a reduce-only Smart Maker that follows the best bid or ask until it is filled or canceled. Unlike `chase-close` it never goes to market: no taker fee, no slippage, no promise of a fill. `state.chase_exits` lists the ids of the Smart Makers that are one. Refused on a spot pair, with no position, under $10 for a part, and while another passive close works the market. |
| `POST /api/order/plan` | `{"coin", "is_buy", "mode": "notional_usd" \| "size" \| "risk_usd" \| "risk_pct_equity", "value", "entry_px"?, "stop_px"?, "tp_px"?, "maker"?: (default true), "slippage_bps"?: (default 5), "leverage"?}` | `{"size", "notional_usd", "required_margin_usd", "leverage", "est_max_loss_usd", "reward_usd", "rr", "fees_usd", "margin_ok", "warnings", "entry_px", "entry_fee_bps", "exit_fee_bps", "fees_source": "account" \| "base"}`: the order form's preview, nothing sent. The risk modes size from the stop: loss per coin = \|entry - stop\| + entry x entry fee + stop x (exit fee + slippage buffer), size = risk / loss per coin, rounded down to the lot. Fees are the account's own rates (`userFees`) plus the builder fee once they are read, the base rates before. Refused above the market's maximum leverage, for a stop on the wrong side or for a spot pair; warned below $10, when the margin is not free, when the stop is near the liquidation at that leverage and for a take-profit on the losing side. |
| `GET /api/journal?range=session\|7d\|30d\|all` | - | The Execution Journal of this network, mode and account: `{"range", "from_ms", "network", "account", "mode", "rows", "total", "file", "skipped_lines", "dropped_writes"}`. A row is `{"coin", "name", "trades", "volume_usd", "maker_pct", "saved_vs_taker_usd", "saved_vs_twap_usd", "fees_usd", "builder_fees_usd", "realized_pnl_usd", "funding_usd", "net_pnl_usd", "markout_5s_bps", "markout_30s_bps"}` (`total.coin` is `*`; net = realized PnL - fees + funding, the builder fee is part of the fees; a market paid funding in the range has a row also without a fill; 3.13). `file`: `{"name", "bytes", "records", "limit_bytes"}`. The file (`kerf-journal-<network>-<account>.jsonl` next to the config, `kerf-journal-<network>-paper-<account>.jsonl` in paper mode) is read off the trading thread. |
| `GET /api/journal.csv?range=...` | - | The journal's fills and funding payments of the range as an RFC 4180 download (CRLF; a text cell starting with `=`, `+`, `-`, `@`, a tab or CR gets a leading apostrophe). A payment is a `FUNDING` row per owner with its dollars in `funding_usd` (3.13); `GET /api/session.csv` has the same rows. |
| `POST /api/session` | `{"network"?, "exec_mode"?, "expect_network"?}` | `{"network", "exec_mode", "mode", "mode_reason", "live_ready", "live_blockers", "network_saved"?, "save_error"?}`: restarts the core on another network or mode (refused while anything runs). `mode` is `"live"` or `"paper"`, `mode_reason` why the desk is in PAPER (`null` in LIVE), `live_ready` whether the LIVE switch would work right now (an account address and a usable agent key are in place, Hyperliquid has not answered that the agent is not approved for the account, and LIVE is allowed on this network); `live_blockers` lists what stands in the way. Since v1.2.2 an agent the exchange does not list for the account is one of them (`the agent wallet is not approved on Hyperliquid yet (approve it in Setup, step 2, then Check status)`): the desk asks Hyperliquid once before it answers a switch, `hello` carries the line as soon as the read says so and drops it when the agent is approved, and a switch to LIVE is refused with it (`LIVE is not possible yet: ...`). An approval that could not be read blocks nothing. The same four fields are in the `hello` message and in the answer of every other switch (`/api/onboarding/account`, `/api/onboarding/agent`, `/api/accounts/select`, `/api/desks/start`). A network chosen here is saved for the next paper start in `kerf.network` next to the config (`network_saved`; `save_error` when it could not be written: the switch happened anyway). A switch to the other network comes up in PAPER, whatever the mode was. Going LIVE needs `expect_network`, the network the page shows, equal to the engine's (`network mismatch: ...` otherwise), and no network change in the same request. |
| `POST /api/live/unlock` | `{"confirm": "LIVE", "expect_network": "mainnet", "expect_account", "go_live"?}` | Opens the mainnet lock from the desk's own page: writes `allow_mainnet_live = true` into the active `kerf.toml` (atomically) and, with `go_live`, switches the desk to LIVE in the same call, without a restart. Answers like `/api/session` plus `"allow_mainnet_live": true`; a fresh `hello` follows. `confirm` is the word the user typed, `expect_network` and `expect_account` what the page showed when they confirmed. Refusals: `type LIVE to confirm: ...`, `network mismatch: ...`, `the mainnet lock is only unlocked on mainnet: ...`, `no account is set: ...`, `account mismatch: ...`, `Stop active engines before switching account ...` (with `go_live`: the core is replaced), a config written by a newer KERF. A new core that cannot start puts the lock back as it was. With `go_live` and something else still in the way (no agent key), the lock is open, the desk stays in PAPER and `mode_reason` says why. Not part of the automation API or MCP. |
| `POST /api/live/lock` | `{}` | Closes the lock: `allow_mainnet_live = false` on file. A desk that is LIVE on mainnet comes back in PAPER (a new core, refused while anything runs, like the PAPER switch); a PAPER or testnet desk keeps its core. Same answer, `"allow_mainnet_live": false`. |
| `POST /api/accounts/preview` | `{"address"}` | `{"address", "network", "role": {"kind": "master" \| "sub" \| "unsupported" \| "unknown", "master"?, "reason"?}, "balance": {"collateral_usd", "available_usd"} \| null, "mode_label", "saved", "name", "active", "scope", "read_ms"}`: what Hyperliquid says of an address before it is saved (`userRole`, `userAbstraction`, `clearinghouseState`, `spotClearinghouseState`; validator perps and spot only). A figure that could not be read is `null`, never zero. Refusal: `"<x>" is not an account address (0x followed by 40 hex digits)`. |
| `POST /api/config/open-folder` | `{}` | `{"path"}`: shows the folder of the active `kerf.toml` in the system's file manager. |
| `POST /api/onboarding/account` | `{"address", "go_live"?, "expect_network"?}` | Stores the account address for the current network, makes it the active one and answers like `/api/session`. An account that was just bound or switched comes up in PAPER (`mode_reason` says so, and `live_ready` says whether one switch takes it LIVE without a restart). With `go_live` the desk comes up LIVE in the same call when nothing blocks it; `expect_network` must then name the engine's network (`network mismatch: ...` otherwise, and nothing is saved). |
| `POST /api/onboarding/typed-data`, `POST /api/onboarding/submit` | `{"kind", "chain_id", "network", "signer"?}`, `{"action", "nonce", "signature", "network"}` | The two approvals signed by the browser wallet. `network` is the network the page shows; both are refused with `network mismatch: ...` unless it is the engine's. `submit` also checks the signed action itself: its `hyperliquidChain` must be the engine's network, `approveAgent` must name this desk's agent wallet, `approveBuilderFee` this build's builder at the published maximum fee. The typed-data answer carries `network`. With `signer` (the wallet's address) the nonce comes from the source every signature of that key in this process draws from; without it, the clock. |
| `POST /api/accounts/overview` | | `{"accounts": [{"address", "name", "selected", "account_value", "margin_used", "withdrawable", "positions", "unrealized_pnl", "spot_usdc", "error"}], "skipped", "read_ms", "scope"}`: every saved account of this network (the active one first when it is not saved), at most 20, each read with `clearinghouseState` and `spotClearinghouseState` (weight 2 each) at the same time. A figure the exchange did not give is `null`, an account that could not be read has `error`. Validator perps and spot USDC only: HIP-3 dexes keep clearing states of their own, shown for the active account. |
| `POST /api/accounts/discover` | `{"master"}` | `{"master", "sub_accounts": [{"name", "address", "account_value", "spot_usdc", "equity_usd", "withdrawable_usd", "saved", "in_group"}]}`: the sub-accounts the master owns (`subAccounts`, balances as in 3.25; `equity_usd` and `withdrawable_usd` are `null` when unread), `saved` when the address is among this network's saved accounts, `in_group` when it is the leader or a follower of the Multi-Account Desk. Saving one is `POST /api/accounts/save {"name", "address"}`. |
| `GET /api/layouts` | | `{"layouts": [{"name", "layout", "saved_ms"}], "note"}`: the named layouts of the page, kept in `kerf-layouts.json` next to the config (`{"schema_version": 1, "data": [...]}`), shared by the desk's window, a browser and pop-outs. `note` says that a damaged file was set aside. `POST /api/layouts/save {"name", "layout"}`: 1-40 characters, an object of at most 128 KiB as JSON, the same name (letter case aside) replaces; there is no limit on how many are saved (the file as a whole holds 16 MiB). `POST /api/layouts/rename {"name", "to"}` (never onto another layout's name); `POST /api/layouts/remove {"name"}`. All three answer the list. |
| `GET /api/prefs`, `POST /api/prefs` | - / `{"section", "value"}` | `{"schema_version": 1, "sections": {"<name>": {...}}, "note"?}`: what the page keeps across restarts and shares between its windows (the hotkeys, the chart's switches, how Setup is shown, the workspace), by section, in `kerf-prefs.json` next to the config. A section's name is 1-32 characters of `a-z`, `0-9`, `_` and `-`; its value a JSON object of at most 64 KiB carrying its own version (`v`); at most 32 sections. The desk stores a section without reading it and tells every window (`{"t": "prefs", ...}`). |
| `GET /api/tilt`, `POST /api/tilt/config` | - / the `config` object | Tilt Guard (3.22): `{"schema_version": 1, "mode": "off" \| "soft" \| "hard", "paper", "note", "config", "day": {"start_ms", "ends_ms", "net_usd", "limit_usd", "start_equity", "trades", "wins", "losses"}, "streak": {"losses", "max"}, "revenge": {"active", "until_ms", "base_usd", "max_entry_usd", "coin"}, "lock": null \| {"kind": "daily_loss" \| "loss_streak", "reason", "since_ms", "until_ms", "left_ms", "enforced"}, "blocked", "last_block"}`, also `state.tilt`. |
| `POST /api/xray/dossier` | `{"address", "refresh"?}` | `{"address", "state": "ready" \| "loading" \| "waiting" \| "failed", "retry_ms", "errors", "budget", "dossier"}`: the dossier of one account (3.23). Answered at once from memory when it is under a minute old; otherwise the reads start and each part follows as a push `{"t": "dossier", ...}`. |
| `POST /api/xray/alert-next` | `{"address", "on", "label"?}` | `{"address", "alert_next", "config"}`: one alert (with the signal sound) on that account's next print on a market X-Ray follows; the flag then clears itself. Arming an account that is not watched adds it to the watch list. |
| `POST /api/window/show` | | `{"shown": true}`: brings the desk's own window to the front (a second launch asks this with the stored session); `409` when the desk is shown in the browser. |
| `POST /api/window/browser` | `{"page"?: "setup"}` | `{"opened": true}`: opens the desk, signed in, in the system browser (with `setup`: at `/#setup`, where Setup opens): a browser wallet's extension lives there, never in the desk's own window. |
| `POST /api/onboarding/connect-link` | `{"open"?: bool}` (default `true`) | `{"opened": true, "expires_s": 600, "page": "/connect-wallet"}`: the desk's own window has no wallet extension, so the desk opens a one-time link `http://127.0.0.1:<port>/connect-wallet?token=<64 hex>` in the system browser (the page that asked never sees the token). With `"open": false` (v1.2.1, the wizard's `Copy Link`) the desk opens nothing and the answer is `{"opened": false, "expires_s", "page", "url"}`: the one-time address itself, to paste into the browser that has the wallet. At most 4 links wait at once. |
| `POST /api/onboarding/check` | | v1.2.1. `{"account", "agent", "agent_approved": bool \| null, "fee_approved": bool \| null}`: the approvals of the active account read from Hyperliquid now (the wizard's `Already approved? Check status`), not at the desk's next minute; `null` when Hyperliquid did not answer in time or no account is set. `fee_approved` is `true` as well when this build charges no builder fee. A fresh `hello` follows. |
| `POST /api/markets/refresh` | | v1.2.1. `{"markets", "added": [names], "added_coins": [coins], "removed": [names], "read_ms"}` (`read_ms`: how long the read took, in milliseconds; until v1.2.2 it was the time of day the read ended at): reads the listings of every dex again now, past the ten-minute metadata cache (the MARKETS panel's `Refresh markets`). New listings and new dexes join the desk at once; a market Hyperliquid no longer lists is named in `removed` and stays until the desk restarts (a task may still run on it). Refused in words when a read is already running, when the desk runs without an exchange, and when the request budget has no room for the read. |
| `POST /api/window/notifications` | `{"mode": "off" \| "critical" \| "all"}` | v1.2.1. `{"mode", "window"}` (`window` as `hello.window`). Desktop notifications: `off` sends none at all, `critical` (the default) the desk's critical alerts only, `all` every alert and every fill. Kept in `[window]` of `kerf.toml` as `notifications` / `notify_fills`; in force at once; a `hello` follows. Every notification is titled `KERF — <what>` (`KERF — Fill`, `KERF — Anti-Snipe Shield`, `KERF — Stuck Exit`, `KERF — Feed Lost`, `KERF — FLATTEN ALL`, ...) and carries the KERF logo; on Windows the sender is the application id `KERF.ExecutionDesk`, shown as KERF. Only the desk's own window sends them: the page never calls the browser's `Notification`. |
| `POST /api/window/notifications/test` | | v1.2.1. `{"sent": true}`: one notification now (`KERF — Test`), in any mode, to see what they look like. Refused when the desk has no window of its own. |
| `GET /connect-wallet?token=` | (system browser) | A live token signs that browser in (the session cookie, as `/?k=`) and answers `303` to `/#connect-wallet`, the wallet page: connect the wallet, approve the agent the desk generated (its key stays in the desk's key store; the browser sees its address only) and the builder fee. A token works once, for 10 minutes; a used, expired or unknown one gets a `403` page that says so. Once the approval is submitted the desk brings its own window to the front. |
| `GET /api/desks` | | `{"desks": [...], "copy", "max_desks": 3, "max_desks_why"}` (`max_desks` was 8 before v1.2.2; `max_desks_why` is the reason in words: each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): every desk this process runs, one per account, the one on screen first: `{"address", "name", "shown", "account", "network", "exec_mode", "active" (engines at work), "account_value", "upnl", "positions": [{"coin", "szi", "upnl"}], "copy_lead", "ws_connected"}` or `{"address", "name", "shown", "error"}`; `copy` as `GET /api/copy`'s `status`. The same list goes to the page once a second as `{"t": "desks", ...}`. |
| `POST /api/desks/start` | `{"address"}` | `{"address", "network", "exec_mode"}`: a desk of another saved account of this network starts in the background, in PAPER (LIVE is confirmed on screen for that account, as always). Refused when three desks run already (the one on screen included), with the reason. A desk in the background keeps its engines, exchange stops, dead man's switch, journal and standing file; it says nothing to the page or the automation API and hands the market data recording to the desk on screen. Each desk tags its client order ids with a session tag of its own; desks of one agent key draw nonces from one counter. |
| `POST /api/desks/stop` | `{"address"}` | `{"stopped"}`: a desk in the background stops: its engines stop and cancel their orders (positions and exchange stops stay, as with QUIT ENGINE). Refused while it takes part in the copy. QUIT ENGINE stops every desk; the tray's Cancel all orders cancels on every desk. |
| `POST /api/accounts/select` | `{"address"}` | `{"network", "exec_mode", "live_blockers", "resumed", "left_running"}` (or `{"unchanged": true}`): the account on screen changes. The desk that leaves the screen goes on in the background when it has work (engines, stops, protectors; as `ActiveCount` lists them) or takes part in the copy (`left_running` names its account), and stops otherwise; a desk of the new account running in the background comes to the front as it is, its mode included (`resumed`); otherwise a new desk starts in PAPER. At most 3 desks run at once (v1.2.2; 8 before): each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address, so three desks hold 9 and one is left for `kerf record` or another tool. A fourth is refused with `at most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): stop one in the desks list`. |
| `GET /api/copy` | | `{"config", "status", "note"}`: the saved Copy / Lead settings of this network (`kerf-copy.json` next to the config, `{"schema_version": 1, "data": {network: config}}`) and the copy's status while it runs: `{"running", "leader", "started_ms", "fills", "missed", "followers": [{"address", "copied", "skipped", "failed", "last", "equity_start", "equity_now", "stopped"}], "events": [{"t_ms", "follower", "kind": "copied" \| "skipped" \| "failed" \| "stopped" \| "missed", "text"}]}` (newest first, up to 100). |
| `POST /api/copy/config` | `{"leader", "followers": [{"address", "sizing": {"mode": "equity"} \| {"mode": "fixed", "value"}, "max_order_usd"?, "max_position_usd"?, "kill_loss_usd"?, "enabled"}], "slippage_bps"?: 1-500 (default 30), "stagger_ms"?: 0-100}` | the checked settings (addresses in one form). `stagger_ms` is the Copy Stagger: the gap between the copies of one fill (left out: 25 ms from three enabled followers on, none below - with at most 2 followers copying at once, as in v1.2.2, the automatic gap does not come into play, a value that is set does); the gaps widen to at least 100 ms when this process has spent 80 % of the IP address's REST allowance (`state.rate_guard.ip_429.weight_60s` of `weight_cap` 1200 a minute, all desks together) and to a second at 95 %. Saved accounts of this network only, 1 to 7 followers, none twice, the leader not among them, a fixed ratio above 0 and at most 100, limits positive or left out. |
| `POST /api/copy/start`, `POST /api/copy/stop` | | the status / `{"stopped"}`. Starting needs a running desk (on screen or in the background) for the leader and every enabled follower, and is off at every start of KERF. Since v1.2.2 at most 2 followers can be switched on at once (the leader and they are the 3 desks that run at a time): with more, starting is refused with `this copy has N followers switched on and needs N+1 desks; at most 3 desks run at once (each desk holds 3 of the 10 WebSocket connections Hyperliquid allows one IP address): switch followers off until 2 are on`. While it runs, every fill of the leader's account is mirrored: the part that closed the leader's position as a reduce-only IOC on the follower (never more than it holds), the part that opened as an IOC, each times the follower's ratio (its equity over the leader's at that moment, or the fixed ratio), within `slippage_bps` of the touch. The follower's desk clips the opening part to its largest order and largest position and skips what is under $10 (a close of the whole position excepted), saying so in its execution log. Fills of one burst on one market and side (150 ms) are copied as one order; a fill already copied or older than the copy is not copied. Each follower gets its orders on its own (an answer within 10 s): a refusal, a slow desk or a stopped one changes nothing for the others. A follower whose equity fell more than its `kill_loss_usd` since the copy started is taken out of it. Spot fills are not copied. |
| `POST /api/script/run` | `{"source", "coin", "interval": "1m" \| "5m" \| "15m" \| "1h", "bars"?: 50-5000 (default 500), "inputs"?: {name: number}, "spread"?: {"leg_b", "mode": "ratio" \| "diff" \| "basis_bps", "beta"?}}` | The script's output (`docs/kerf-script.md`): `{"ok", "error"?: {"message", "line", "col"}, "inputs", "plots": [{"name", "kind": "line" \| "histogram" \| "band" \| "marker", "color", "values", "lower"?, "marker"?, "bars"?}], "alerts": [{"name", "bars"}], "signals": {"enter_long", "exit_long", "enter_short", "exit_short"}, "settings", "pane": "price" \| "below", "ops", "ops_limit", "bars", "time", "closed", "market"}`; `null` is "no value". The bars are Hyperliquid's: `candleSnapshot` (up to 5,000, kept per market and topped up with the bars since the last read, so a second run costs one small request) and, for a perp, the settled hourly rates of `fundingHistory` (the newest 2,000 hours). `buy_vol`, `sell_vol`, `delta`, `cvd`, `oi`, `mark` and `oracle` come only from the desk's own recording and are `null` for a bar the recording does not cover whole; `market.recorded` says which part it covers. With `spread` the script runs over a synthetic market of `coin` (A) and `leg_b` (B), on the bars both have: `ratio` A / B, `diff` A - beta x B (beta default 1), `basis_bps` (A - B) / B in bps (a perp against its spot pair); its open and close are the spread of the legs' opens and closes, its high and low the higher and lower of those two (the legs' highs are not reached together), it has no volume or recorded flow, `funding` is A's less beta x B's, and `market.spread` names the legs; a backtest of it charges both legs' fees on every fill and no funding. A whole history counts against the same download budget as the automation API's candles (1 + bars/1,000 downloads), a top-up as one; when the budget is used up a history already read is answered as it is. A script error is `ok: false` in the answer; data that cannot be had is the request's error. |
| `POST /api/script/backtest` | the body of `/api/script/run` and `"config"?: {"order_usd"?, "initial_equity"?, "slippage_bps"?, "use_funding"?, "fee_mode"?: "account" \| "custom", "taker_bps"?, "builder_bps"?, "stop_loss_pct"?, "take_profit_pct"?}` | `{"output", "report": {"trades", "equity", "drawdown", "metrics", "config", "order_usd", "stop_loss_pct", "take_profit_pct"} \| null, "csv"}` over the closed bars only. A signal on a bar's close fills at the next bar's open; every fill pays the taker fee and the builder fee (the account's own rates for this market unless `fee_mode: "custom"`) and `slippage_bps` against it; stops and targets are taken from each bar's high and low, the stop first when one bar reaches both; at every hour boundary held the position pays (or receives) the notional times that hour's settled rate. `metrics`: `net_pnl`, `gross_pnl`, `fees`, `funding`, `max_drawdown`, `max_drawdown_pct`, `sharpe`, `sortino` (per-bar returns of the equity, annualized), `profit_factor` (`null` without a losing trade), `win_rate`, `trades`, `avg_bars_held`, `avg_hold_ms`, `exposure_pct`, `return_pct`. |
| `GET /api/script/library` | | `{"library": [{"id", "name", "kind": "indicator" \| "strategy", "about", "source"}], "functions", "series", "statements", "schema_version", "limits"}`: the 18 scripts that come with the desk and the names the language knows. |
| `POST /api/script/bars` | `{"coin", "interval", "bars"?, "spread"?}` | The bars a script runs over: `{"time", "open", "high", "low", "close", "volume", "buy_vol", "sell_vol", "oi", "funding", "mark", "oracle", "market", "closed"}` (Bar Replay plays them). |
| `GET /api/scripts`, `POST /api/scripts/save`, `POST /api/scripts/remove` | `{"name", "source"}` / `{"name"}` | `{"scripts": [{"name", "source", "saved_ms", "problem"?}]}`: scripts kept as `<config folder>/scripts/<name>.kerf`, plain text whose first line is `// schema_version: 1`; a file of a newer schema is listed with its `problem`. Names are 1-48 letters, digits, spaces, `-` and `_` (the file's name; another letter case is the same script). |
| `GET /api/script/strategies`, `POST /api/script/strategy/start`, `POST /api/script/strategy/stop` | start: `{"name", "source", "coin", "interval", "inputs"?, "limits": {"max_notional_usd", "max_trades_per_hour", "kill_on_drawdown_usd"}, "entry": "smart_maker" \| "scaled" \| "ioc", "exit": "chase_close" \| "flatten", "order_usd"?}`; stop: `{"id", "flatten"?}` | `{"strategies": [..]}` / the strategy: `{"id", "name", "coin", "interval", "entry", "exit", "limits", "order_usd", "status": "running" \| "stopped" \| "killed" \| "failed", "reason", "started_ms", "last_bar_ms", "evaluations", "pnl", "peak_pnl", "position", "actions": [{"t_ms", "bar_ms", "action", "detail", "ok"}]}`. A strategy runs a script against the account, by explicit start only, and is refused without all three limits (largest position $10-$1,000,000, 1-60 trades an hour, a loss from its best P&L above $0), when its script does not run on the market, when four run or one trades that market, for a spot pair, and while the market has a position already (it would be taken for the strategy's own). It is evaluated once per bar that closed after its start, two seconds after the close, on the closed bars only, and acts through the desk's engines and checks: Smart Maker, Scaled Entry (five post-only orders to 50 bps from the touch) or an IOC within 30 bps (sized at the bar's close, clipped to the largest position) to enter, with the script's stop and target placed on the exchange; Chase Close or FLATTEN to leave; an entry against the position closes it first and enters once it is flat. Its P&L is estimated from its market's position (unrealized, and the share of it taken as the position shrank): down `kill_on_drawdown_usd` from its best, it flattens the market and stops (`killed`). CANCEL ALL, FLATTEN ALL and QUIT stop every strategy; positions stay unless stopped with `flatten`. |
| `hello.window` | | `{"shown": "native" \| "browser" \| "none", "native_built", "note", "notify_mode": "off" \| "critical" \| "all", "notifications"}`: how this desk is shown. `notify_mode` (v1.2.1): the choice of `POST /api/window/notifications`; `notifications`: whether a system notification can come from this desk right now (its own window is up, the system accepted the sender, the choice is not `off`). `native_built`: this binary carries the window (Windows and macOS builds with the default `native-window` feature); `note`: why the window could not be opened (then the browser shows the desk). |
| `POST /api/dms` | `{"on": bool}` | the dead man's switch on or off for this session (`state.dms.enabled`); off at every start and every switch of mode, network or account. On, it is armed while a Smart Maker or Pairs task runs live (3.5). When it fires, the exchange removes ALL open orders of the account, exchange stop-losses and take-profits included, leaving a leveraged position unprotected. Unknown fields are refused. |
| `POST /api/guard/weekend` | `{"mode"?: "off" \| "on" \| "auto", "start"?: "Fri 20:45", "end"?: "Sun 22:15"}` | `{"ok", "config", "settings", "weekend"}`: the HIP-3 Guard's weekend mode and the weekly window of `auto`, in UTC (a weekday, three letters or more of its English name, and a 24-hour time; no time zones, no daylight saving). What is left out stays. In force at once and saved in `[guard]` of kerf.toml (`weekend_mode`, `weekend_start`, `weekend_end`). Refused with the reason, changing nothing: a time that is not one (`weekend window start: "Fri 25:00" is not a weekday and a UTC time: write it like "Fri 20:45" ...`), an empty window (`the weekend window is empty: ...`), an empty request, an unknown field. `config` is what is in force, `settings` the user's own settings (what kerf.toml keeps), `weekend` as `state.guard.weekend`: `{"mode", "start", "end", "strict", "next_change_ms", "weekday", "weekday_profile"}` (`strict`: WEEKEND STRICT in force by the mode; `next_change_ms`: under `auto`, the next boundary by the core's clock, `null` before its first reading; `weekday`: the user's own settings, in force whenever WEEKEND STRICT is not). `/api/guard/profile` and `/api/guard/config` answer the same. |
| `POST /api/guard/profile` | `{"profile": "standard" \| "weekend_strict" \| "scalp"}` | `weekend_strict` is the weekend mode `on`, over the user's own thresholds. `standard` and `scalp` become the user's own thresholds and end `on`; under `auto` inside the window WEEKEND STRICT stays in force and they are what comes back when it ends. The switches (auto-cancel, protective mode) are always kept. |
| `POST /api/guard/config` | the Guard settings of `state.guard.config` | Thresholds and switches; a weekend mode or window in the body is not taken (`/api/guard/weekend` sets those). WEEKEND STRICT's thresholds sent back while the weekend mode holds them in force change the switches only; sent while it does not, they set the mode `on`. Other thresholds become the user's own: in force at once (and `on` ends), except under `auto` inside the window, where they come back when it ends. Whether WEEKEND STRICT is in force is the guard's own state at that moment, not a second reading of the clock. |
| `GET /api/flatten/config`, `POST /api/flatten/config` | `{"mode"?: "capped" \| "escalating", "slippage_cap_pct"?: 0.1-10}` | `state.flatten`: `{"mode", "slippage_cap_pct", "unwind_spot", "caps_pct", "escalation_pct": [2, 5, 10], "force_cap_pct": 10, "running", "last", "residual", "residual_ms", "residual_cap_pct", "spot_plan"}`. The body also takes `"unwind_spot"?: bool` (`Unwind spot carry legs`, on by default): what FLATTEN ALL does with the spot legs of a carry when its request does not say. The policy of FLATTEN ALL's closing rounds, kept in `kerf-prefs.json` (section `flatten`); the default is `capped` at 3 %. `capped`: two rounds at the cap. `escalating`: 2 % -> 5 % -> 10 %. Every cap is measured from the touch at the first round. A change applies to the next FLATTEN ALL. |
| `POST /api/flatten/force` | | FORCE FLATTEN (10% CAP): `{"positions", "cap_pct": 10}`. Closes every position still open with reduce-only IOC orders capped 10 % from the touch; meant for the `residual` FLATTEN ALL reports. Refused while FLATTEN ALL is still closing and when no position is open. Never refused during a shutdown. |
| `POST /api/flatten-all` | `{"sell_spot"?: bool}` (left out: the saved `unwind_spot` of `/api/flatten/config`, `true` unless changed) | Step 1 of two: CANCEL ALL, then every position closed with reduce-only IOC orders inside the Flatten Slippage Cap (`/api/flatten/config`); the first round goes out as soon as the exchange has answered the cancels. Step 2, when the book left something: `state.flatten.residual` = `[{"coin", "szi", "usd", "confirmed"}]` and the critical alert `RESIDUAL POSITION REMAINS`; `state.flatten.last` = `{"reason", "state": "flat" \| "dust" \| "residual" \| "unverified", "rounds_sent", "caps_pct", "flat_ms", "took_ms", "unread_dexs"}` (`caps_pct` lists one cap per round sent). v1.2.1: a run that found nothing to close stays open until every dex of the account (Hyperliquid's own perps and each HIP-3 dex the account can hold a position on) has been read since the press, asking again every 2 s; a dex that does not answer for 20 s ends the run as `"unverified"` with the critical alert `... UNVERIFIED: <dexs> could not be read ...` and `state.flatten.unread_dexs` naming it. When that dex is read later the desk says so: `... is read now: no position there`, or the critical `POSITION FOUND after FLATTEN ALL`. Answer: `{"engines", "orders", "pairs_closing", "spot_kept", "spot_unwinding", "spot_unhedged", "spot_left"}` and, since v1.2.2, what the run found: `"state"` = `"closing"` \| `"flat"` \| `"positions_open"` \| `"unverified"`, `"account_read"`, `"unread_dexs"`, `"closes"` (each position a reduce-only close went out for: `[{"coin", "szi"}]`), `"positions_open"`, `"rounds_sent"`, `"refused_429"`, `"waited_ms"` and `"message"` in words. `engines` and `orders` count what was cancelled and say nothing of positions. The answer waits up to 4 s for the account to be read after the press; `"unverified"` means Hyperliquid has not answered and the positions are UNKNOWN, not closed - the run stays open and asks again every 2 s (the page shows this answer in red, never as a success). `"refused_429"` counts the closes Hyperliquid answered with HTTP 429 so far: the REST limit of 1200 weight a minute is the IP address's, shared by every program behind it; such a close never reached the book, does not spend a closing round, and is sent again as the rate guard lets it through (1 to 10 s apart) for up to 60 s after the press, after which the run ends with `RESIDUAL POSITION REMAINS ... the exchange answered HTTP 429 to N of its closes`. The same count is in `state.flatten.running` and `state.flatten.last`. Every closing order of the run is sent without a builder code, priced inside the exchange's corridor (3.28). The only spot FLATTEN ALL sells is the spot leg of an ACTIVE Cash & Carry pair opened in KERF (`state.flatten.spot_plan.carry_legs`; `spot_unwinding` counts them), and only with `sell_spot`; the pair sells it after the cancellation of the spot orders that hold its balance is confirmed, and an `Insufficient spot balance` answer is followed by one more round after that confirmation. Spot outside such a pair is never sold (v1.2.0; up to v1.1.4 a heuristic sold the spot that hedged a perp short outside a pair): `spot_unhedged` counts the tokens that stay while a perp short of the same asset is closed (`spot_plan.unhedged` = `[{"coin", "sz", "usd", "pair_id": null, "perp"}]`), and the alert names them. Pairs close themselves as takers, failed pairs that still hold a leg included; a Cash & Carry pair sells its spot too unless `sell_spot` is `false`, then only its perp short is bought back (`spot_kept` counts those). Spot tokens are not positions: `spot_left` lists those worth $1 or more that stay in the wallet (`{"token", "name", "total", "value_usd"}`: a kept carry spot, a carry's spot after a restart, tokens bought by hand), and the alert names them. Never refused over its body. |
| `POST /api/pairs/start` | the pair form, plus `"kind": "spread" \| "carry"` (default `spread`), `"entry": "passive" \| "synchronized"` (default `passive`), `"hedge": "beta" \| "dollar_neutral"` (default `beta`) | `{"id"}`. `hedge: "dollar_neutral"` sizes leg B at the notional of leg A (`beta` is ignored and reads 1). `entry: "synchronized"` (spreads only) sends an IOC on each leg in the same step, leg A for its size and leg B for its whole hedge, both within `hedge_slippage_bps` of the best; what leg A did not take is taken off leg B again with a reduce-only IOC (a remainder below $10 that is not the whole leg stays), and a leg A that took nothing ends the pair `closed` once leg B is taken back. Nothing goes out before both legs have a price, at most 10 s. Each card in `state.pairs[]` also carries `ratio` (mid A / mid B), `z_score` and `z_stats` (`interval`, `bars`, `at_ms`, `mean_ratio`, `half_life_bars`, `correlation`; only when the last statistics of these legs were built with the beta the pair trades), `net_funding_apr_pct` (what the pair collects now at its beta, simple annual rate on leg A's notional) and `net_pnl_usd` (`pnl_usd` plus `funding_usd`). A carry: `leg_a` the spot pair, `leg_b` the perp it is linked to right now, `usd_per_leg` the size; `long_spread` and `beta` are ignored (always buy the spot, short the same base quantity). Refused when the legs are not linked, or (as in the preview) when a leg is under $10 or the funds do not cover it. A spread with a spot leg is refused. `state.pairs[].config.kind` says which. `state.pairs[].state` is `opening`, `open`, `closing`, `closed`, `reverted` or `failed`. A carry whose perp hedge is refused for good (rejected, no liquidity after the retries, not sent or no perp price for 10 s) sells its spot back by itself (IOCs within the hedge slippage, wider on each retry, never below the perp short still open, which is bought back too) and ends `reverted`, its `reason` and a Critical alert giving the net of the round trip; when the spot cannot be sold back (under $10 at the bid, no price to sell or buy back at for 10 s, not filled after 7 tries) it ends `failed` with the dollars left unhedged in its reason and alert. A spread whose hedge is refused fails at once. |
| `POST /api/pairs/stats` | `{"leg_a", "leg_b", "interval"?: "15m" \| "1h" (default `1h`), "bars"?: 30-360 (default 168), "hedge"?: "beta" \| "dollar_neutral", "beta"?}` | `{"points", "from_ms", "to_ms", "ratio", "ratio_mean", "beta", "correlation", "hedge", "spread_mean", "spread_std", "z", "z_now", "half_life_bars", "interval", "bars_asked", "hedge_mode", "net_funding_apr_pct": {"long_spread", "short_spread"}, "legs"}`. Two perps' candle closes (the chart's candles, a copy from the last 15 s, or one `candleSnapshot` each, within the automation candle budget), lined up by open time. `beta` is the least-squares slope of A's log returns on B's; the spread is `ln(a) - h ln(b)` with `h` = 1 (`dollar_neutral`), the `beta` given, or the estimate; `z` is the last close's distance from the spread's mean in standard deviations, `z_now` the same at the current mids; `half_life_bars` fits the spread as an AR(1) and is left out when it does not revert. Refused under 30 common closes, for a spot leg, or when a market did not move. The result is kept for the pair cards. |
| `POST /api/carry/preview` | `{"spot", "perp", "usd"}` | `{"spot", "perp", "name", "base_sz", "spot_usd", "perp_margin_usd", "leverage", "leverage_source": "account" \| "paper" \| "unread", "account_mode": "standard" \| "unified", "spot_usdc_available", "perps_available", "funds_ok", "reason", "basis_bps", "funding_apr_pct", "funding_avg_apr_pct", "entry_cost_bps", "round_trip_cost_bps", "breakeven_hours"}`: what a carry of `usd` per leg needs and costs now. `reason` says which side is short and by how much ("Spot USDC is short by $12.40: move USDC from the perps account to spot, or lower the size"). The perp margin is counted at the account's leverage for the perp: LIVE, the one Hyperliquid names (`activeAssetData`), which the preview and START ask for themselves and read again after a minute (`"leverage_source": "account"`); PAPER, the paper session's (`"paper"`). LIVE, until it is read, and with a reading older than two minutes, `"leverage_source"` is `"unread"`, `"leverage"` and `"perp_margin_usd"` are `null`, `"funds_ok"` is `false`, `"reason"` says so, and a carry is refused by `POST /api/pairs/start` with the same sentence. |
| `POST /api/candles/watch` | `{"coin": "BTC" \| null, "interval": "1m" \| "5m" \| "15m" \| "1h", "connection": 7}` (`interval` defaults to `1m`) | `{"ok": true}`. The Market Pulse chart follows one market and interval: history from `candleSnapshot` (the last 360 candles, a fetch reused for 15 s), then the `candle` WebSocket subscription. `coin: null` stops it; an unknown market is refused. `connection` is the id the UI's WebSocket gave this tab (`{"t": "connection", "id": 7}`, its first message): each tab has its own chart, and it stops when the tab's socket closes. Without it, one shared chart. |
| `POST /api/extensions/self-test` | - | *Test API Connection*: `{"ok", "status": "LISTENING" \| "OFF", "listening", "base_url", "clients", "modules": {"loaded", "enabled", "errors"}, "checks": [{"name", "ok", "detail"}], "duration_ms"}`. Six requests through the desk's own router, in-process; no socket is opened. `data.ok` is the verdict. |
| `POST /api/extensions/rotate-token` | `{"scope": "read" \| "trade"}` (default `trade`) | the Extensions status below, with the new token; the old one stops working at once, and the streams opened with it are closed (code 1008). |
| `POST /api/extensions/config` | `{"enabled"?, "max_order_usd"?, "allowed_coins"?, "webhook"?, "webhook_window_s"?}` | the Extensions status. `allowed_coins`: `"BTC, xyz:NVDA"`, `["BTC", "xyz:NVDA"]`, or empty / `null` for every market; names of letters, digits and `:._-` (at most 40 characters), de-duplicated case-insensitively, at most 64. `max_order_usd`: $10 to $10,000,000. Switching on for the first time creates both tokens; switching off closes the open streams. A refused or unsaved change changes nothing. `webhook` switches the signed webhook on or off (its secret is created the first time), `webhook_window_s` is its replay window, 5-300 s. |
| `POST /api/extensions/rotate-hook-secret` | | the Extensions status, with a new webhook secret: requests signed with the old one are refused at once. See [extensions.md](extensions.md#the-signed-webhook-post-apihookv1signals). |
| `GET /api/fee-tier` | | The `VIP Fee Tier` card's numbers (2.6): `{"tier": "standard" \| "pro" \| "desk", "vol_14d_usd", "cum_vlm_usd", "is_kerf_referral", "referred_by", "can_set_referrer", "effective_f", "effective_f_growth", "effective_bps", "effective_bps_growth", "cap_reached", "updated_ms", "stale", "source": "exchange" \| "paper"}`. `effective_f` is `null` (and `effective_bps` 0) where the order carries no `builder` field. With no account bound the source is `paper`, the numbers are the Standard ones and the volumes are `null`. `hello.builder.vip_tier` carries the tier. |
| `POST /api/referral/apply` | `{"code": "KERF"}` | The `GET /api/fee-tier` answer, read again after the code was bound (2.6): signs and sends `setReferrer` through the approved agent. Refused with the reason in PAPER ("switch to LIVE to bind the code; or open the link"), without an agent, with an unknown role, for any other code, and for an account already bound to another code; an account already bound to `KERF` sends nothing. |
| `GET /api/reference-feeds`, `POST /api/reference-feeds` | `{"enabled", "consent"}` | `{"enabled", "source": "cli" \| "config" \| "off", "hosts": [...], "restart_required": false}`: the read-only market feeds of Setup's switch. Turning on without `"consent": true` answers HTTP 400 `{"ok": false, "code": "consent_required", "error"}` (the one answer of the desk's own routes with a `code`). The choice is saved as `reference_feeds` in `kerf.toml` first, then applied in the running desk (feeds start or stop in place); `--allow-reference-feeds` wins (`source: "cli"`, turning off is refused in words). |
| `GET /api/analytics/tca` | `?range=session\|7d\|30d\|all` | The Execution Leak Audit, worked out from the journal: `{"range", "from_ms", "to_ms", "network", "account", "mode", "fills", "volume_usd", "fees": {"paid_usd", "paid_bps", "maker_volume_usd", "taker_volume_usd", "maker_pct", "maker_saved_usd", "vip_saved_usd", "builder_paid_usd", "taker_only_usd"}, "adverse": {"maker_fills", "measured_5s", "measured_30s", "cost_5s_usd", "cost_5s_bps", "cost_30s_usd", "cost_30s_bps"}, "funding": {"net_usd", "paid_usd", "received_usd", "cost_bps"}, "slippage": {"taker_fills", "measured", "slippage_usd", "slippage_bps", "stops", "stops_measured", "stop_overrun_usd", "stop_overrun_bps"}, "main_leak": {"key": "fees" \| "adverse" \| "funding" \| "slippage" \| "stop_overrun" \| "none", "usd", "bps"}}`. Every cost is positive when money was lost and negative for a gain; `funding.net_usd` is signed as cash. A number the journal does not hold (a fill written before `decision_px` / `trigger_px` existed, a market the desk does not know) is `null`, never zero. An unknown range is refused as in `/api/analytics`. |
| `GET /api/fills/history` | `?coin=` | `{"coin", "source": "exchange" \| "session", "account", "from_ms", "fills": [{"id", "t_ms", "px", "sz", "side": "buy" \| "sell", "dir", "fee_usd", "closed_pnl", "oid", "maker", "session"}], "truncated", "note"}`: the account's fills of the last 30 days merged with this session's, oldest first, no duplicates (3.24). `source: "session"` with a `note` when there is no account (PAPER) or the exchange could not be read. |
| `GET /api/exec-log` | `?limit=` (1 to 1000, default 1000) | v1.2.0. The rows of the EXECUTION LOG the desk keeps, newest first: up to 1000 (120 before), each with its number `seq`. The state pushed to the page carries only the newest 120 (`state.exec_log`); the tab reads the rest here when it opens and after a reconnect, and joins the two by `seq`. Sends nothing. |
| `GET /api/positions/breakeven` | `?coin=` | The preview of the `POST` above: sends nothing. `{"coin", "entry_px", "stop_px", "buffer_bps", "round_trip_bps", "fee_tier": "standard" \| "pro" \| "desk", "ok", "problem", "entry_fee_bps", "exit_fee_bps", "builder_bps", "entry_fee_known"}`, with the account's own exchange rates and KERF's builder fee at its tier. The entry fee is what this session's opening fills paid when they explain the position (`entry_fee_known`), else taker plus builder. "Not far enough in profit" and "no position" are `200` with `ok: false` and the `problem`; an unknown market is `400`. |
| `POST /api/copy/followers/add` | `{"address", "name"?}` | The answer of `GET /api/copy`: saves the account if it is not saved (never switching the desk to it) and adds it as a follower switched off, at a fixed 1x with no cap. Refused: while copying runs (checked first, nothing saved), a text that is not an address, the leader itself, a follower already in, and an eighth follower. |
| `POST /api/copy/preview` | `{"config"?, "example"?: {"coin", "is_buy", "sz", "start_position"?}}` | What each follower would do with the leader's last fill (or the example), without sending anything: each follower's own desk works the order out as for a real one, and the row says what it would send, what it cut or skipped and why (the cap, its own limits, under $10). `config` defaults to the saved settings. `config.group` in `POST /api/copy/config` is `{"daily_loss_usd"?, "flatten_on_breach": true}`, the shared daily loss limit of the leader and the followers. |
| `POST /api/copy/flatten-all` | | FLATTEN ALL ACCOUNTS: copying stops, then every desk of the group (the running copy's, else the saved settings', else every desk that runs) cancels and flattens, in parallel, each through its own guards. `{"t_ms", "reason", "flattened", "accounts": [one outcome per account]}`. It runs as a task of its own: closing the page does not cut it short. |
| `GET /api/crash-mode`, `POST /api/crash-mode` | `{"mode": "auto" \| "off"}` | `{"on", "since_ms", "rate", "baseline", "enter_at", "override", "slowdown", "starts", "events"}`: Crash Mode (README, "Crash Mode and the Anti-Snipe Shield"); `state.crash_mode` carries the same, and `{"t": "crash"}` is pushed the moment it starts or ends. The override is kept in the `crash` section of `kerf-prefs.json`. |
| `POST /api/bots/pause`, `/resume`, `/cancel` | `{}`, `{}`, `{"id"}` | The page's side of PAUSE BOTS and of cancelling a bot's task (the same engine as `/api/ext/v1/pause`, `/resume` and `DELETE /intents/{id}`, [extensions.md](extensions.md)); `{"t": "bots"}` is pushed when the tasks change. |
| `GET /api/l2/status`, `/recordings`, `/replay` | | The L2 Replay Lab: whether a recording runs and its numbers, the recordings in `recordings/` (market, length, size, drops), and the replay job with its progress and result. |
| `POST /api/l2/record/start`, `/record/stop`, `/recordings/delete`, `/open-folder`, `/replay/start`, `/replay/cancel` | `{"coin"?, "minutes"?}` (default: the selected market, 30), `{}`, `{"name"}`, `{}`, `{"name", "params"?, "compare_latency"?}`, `{}` | Record, stop, delete (refused while it is written), show the folder, start a replay on a worker thread (`compare_latency` runs the same tape at 0, 50 and 200 ms) and cancel it. Caps and the format are in the README, "L2 Replay Lab". |

The Extensions status (also the answer of `POST /api/extensions/status`, `/reload` and
`/module {id, on}`): `enabled`, `listening`, `max_order_usd`, `allowed_coins`, `trade_token`,
`read_token`, `trade_token_file`, `read_token_file`, `base_url`, `clients`, `requests`, `refused`,
`signals_remembered`, `schema`, `events`, `limits`, `activity` (the API Activity Log, newest first:
`t_ms`, `method`, `path`, `source`, `scope`, `status`, `reason`) and `extensions` (`dirs`, `modules`).

Chart messages on the UI's WebSocket `/ws`:

```
{"t": "candles_init", "coin": "BTC", "interval": "5m", "candles": [{t, o, h, l, c, v, n}, ...]}
{"t": "candle", "coin": "BTC", "interval": "5m", "cs": [prev, last]}
```

`candles_init` comes on every watch and again when the history arrives (`"coin": ""` and no
candles once stopped). Every tab hears every tab's chart; a tab keeps only the market and
interval it asked for. `candle` at most every 250 ms while the stream updates the candle being
built. `cs` holds the last two candles, so a candle that closed between two pushes still gets its
final update. A candle is `{t, o, h, l, c, v, n}`: open time (ms), prices, base volume, number of
trades; the same shape as `/api/ext/v1/candles`.

Spot and Cash & Carry on the UI's WebSocket `/ws`:

- `markets[]` entries carry `kind` (`perp` | `spot`), `name` (what to show: `HYPE/USDC` for coin
  `@107`, a perp's coin itself), `base` and `quote` (token names, `null` for perps),
  `px_max_decimals` (6 for perps, 8 for spot) and `carry_perp` (the perp a spot pair is linked to,
  or `null`). Spot pairs have `hip3: false`, `dex: "spot"`, `max_leverage: 1`, `funding: 0`,
  `oracle: 0`.
- `state.spot`: `{"usdc": {"total", "hold", "available"} | null, "holdings": [{"token", "market",
  "name", "total", "hold", "available", "value_usd"}]}` - `usdc` is `null` until the live account
  was read once; paper mode shows its own wallet.
- The `radar` message carries `carry` next to `radar`: the SPOT-PERP CARRY rows, highest funding
  first: `{"spot", "perp", "name", "base",
  "spot_mid", "perp_mid", "basis_bps", "funding_apr_pct", "funding_avg_apr_pct", "entry_cost_bps",
  "round_trip_cost_bps", "breakeven_hours", "spot_volume_usd", "perp_volume_usd",
  "funding_avg_note", "linked_by"}`. The average is the last 24 h of settled hourly funding
  (`fundingHistory`); until that has been read it is what the desk sampled itself (once a minute,
  a day kept), `null` before a quarter of an hour of samples. `funding_avg_note` says which
  ("average of the last 24 h of settled hourly funding", "average of the rates sampled here over
  42 min", "collecting 3/15 min"); `linked_by` is `"ticker"` on testnet and `"price"` otherwise.
  `breakeven_hours` is `null` unless the funding is positive. The costs use the BBO of both legs
  for the most traded pairs, the perp's impact prices otherwise.

The trade tape of the selected market (ORDER BOOK -> TAPE):

```
{"t": "tape_init", "coin": "BTC", "prints": [[t_ms, "px", "sz", "B" | "A"], ...], "cvd": Cvd}
{"t": "tape", "coin": "BTC", "prints": [...new ones...], "cvd": Cvd}
Cvd = {"m1": {"buy": usd, "sell": usd}, "m5": {"buy": usd, "sell": usd}}
```

`tape_init` comes when a market is selected and when a browser connects: at most 200 prints,
oldest first. `tape` at most 5 times a second with the prints since the last message (or only the
delta, when old volume left its window). `"B"`: the buyer was the aggressor. The core keeps 200
prints, five minutes of one-second buckets and 1,024 trade ids against replays.

`hello` carries `network_saved`: the network a start without `--network` comes up on.

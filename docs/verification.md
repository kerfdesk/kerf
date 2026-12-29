# What is and is not verified

## Live runs, in short

Verified by live runs with real orders. On Hyperliquid Testnet: `kerf verify-builder` saw 23 of 23
fills with the exact builder fee, `batchModify` keeps the builder code, and a real
`updateLeverage` and the Exchange SL (placed, resized, moved) were confirmed by the exchange. On
Hyperliquid Mainnet, with real funds (2026-11-27, 2026-12-01, 2026-12-04 and 2026-12-08, on a
small Unified account): Smart Maker (including Strict Zero-Overfill and Toxicity Guard), Passive
Chase Exit and Chase + IOC, Exchange SL dragged on the chart, Auto-BE and trailing, take-profit
ladder, scaled ladder moved and canceled, Adaptive Slice TWAP, Iceberg, exchange-trigger Breakout
entry, Reverse, bulk close, 1-click orders, CANCEL ALL, FLATTEN ALL, an ETH/SOL pair, and
Spot-Perp Cash & Carry on HYPE/USDC held through hourly funding payments and unwound. The
2026-12-08 run of v1.2.1 added `batchModify` on mainnet with the builder fee on its fills, a
Funding Guard auto-exit of a live carry, a synchronized pair, a Basket, a ladder of GTC limits,
the headless desk with a bot's intents and PAUSE BOTS, Anti-Snipe on a real Binance move, the
chart's overlays, Live R:R box, drag-to-modify and quick buttons, the L2 Replay Lab's model
against the real fills of the same orders, the notification modes, and switching between saved
accounts. The journal and both CSV exports matched the exchange's fills to the sixth decimal.

v1.2.2 was verified with real orders on mainnet on 2026-12-09, at the minimum sizes: an agent
key the exchange has not approved is refused LIVE, a Chase Exit intent counts its fills, a Cash
& Carry of UETH against the ETH perp counts its perp margin at the account's leverage, read from
Hyperliquid, and its Funding Guard starts its window when both legs are on, a ladder of two GTC
limits goes out as one request, and in the emergency drill FLATTEN ALL closed the open position.
The run made 8 fills, cost $0.0361 and left no open order and no perp position. It passed on the
fourth build of the day. The first run did not pass: the desk paused its bots over the run's own
order without saying why, and FLATTEN ALL, pressed on a desk that had just gone LIVE, answered
as taken while a 0.0083 ETH position stayed open until it was closed by hand. The second passed
every part but the carry, and the funds check of the carry's repeat found a third defect before
anything was sent: the preview of a Cash & Carry counted the perp margin at a default of 10x
while the account's leverage for the perp was 4x, and called funds enough that were $1.40
short. The third passed in every part; a defect in copy trading, which v1.2.1 has too, was then
fixed, and the run was made again on the build with that fix. All four are fixed with
regression tests; the run has one account, so the copy fix is checked on the local exchange.

v1.2.3 was verified with real orders on mainnet on 2026-12-11, at the minimum sizes, on a release
build: an agent's proposal in LIVE waits for a person and sends nothing before the press, an
unanswered one expires and is not executed, PAUSE BOTS clears the queue and the PAPER auto-confirm is
not active in LIVE; the limits refuse a $12 entry above a $10 limit and still take an exit; a
post-only order, a Smart Maker re-price and a market order went out with the 30 s `expiresAfter`
and the exchange took them; a cancel signed with a past expiry was answered `Action already
expired`; margin is counted at the account's leverage; the 1.2.2 regression set passed; a Cash &
Carry of UETH against the ETH perp opened and closed with an $11 spot leg. The run cost about $0.23
in all, left no open order and no perp position, and met no HTTP 429. Nothing failed in the desk.
The expiry scenario was run twice: the first time the proposal was confirmed by hand on the page.
Not verified with real orders: copy trading (one account; held by the local exchange), TAPE
grouping, the recording's size and Connect your AI (held by the UI tests). The release differs from the
build of that run by one thing, the line the desk's log gets for each end of a proposal; it was
checked by the test suites and a PAPER run of the proposal path (139 checks).

v1.3.0 had its gateway for bots verified with real orders on mainnet on 2026-12-18, on a build made
before the release candidate. Two bots with their code unchanged (the address and the settings of
`kerf.json`), a CCXT quoter on ETH and Freqtrade on BTC, first passed their checklists in the sandbox
(an hour of PAPER and an hour of REPLAY with Chaos: 429s, lost and slow answers), then traded through
the desk at about $12 an order under their tokens' limits: 71 orders (two of them the desk's closing
orders at the stop), 11 fills, and the account was left flat. Orders that pay KERF
nothing went out with its code at a fee of 0, and the exchange refused none of them.

v1.3.1, its release candidate, was verified with real orders on mainnet on 2026-12-29, on a small account at
$11 to $12 an order. A post-only limit order rested and was canceled. A market entry got its exchange
stop, one for the whole size, and Close took the position and the stop off. CANCEL ALL took off the orders that
open and left the position's stop. FLATTEN ALL was pressed with two open positions, a stop and a resting order:
3 seconds later the exchange and the desk both showed nothing, and 15 seconds later still nothing. A bot asked its
gateway for funding and candles of a range that ends before it starts, which closed v1.3.0, got empty lists, then
placed and canceled an order, entered, set its stop, closed, and was held after CANCEL ALL. 63 checks passed and none
failed; there were 11 fills, each in the journal with the same price, size and fee, the cost was about $0.06, and the account was left
flat. The release differs from that build only in its texts. The same steps, an upgrade from v1.3.0 with its settings
and 16 bots for four minutes had passed in PAPER on the live market before. The other fixes of v1.3.1 (copying, copy groups, scripts,
ladders, Smart Maker, what happens after a lost connection) were not run with real orders: tests against the simulated exchange hold them.

Not verified with real orders, because a small account with one agent key, and a calm market, do
not reach it: the VIP fee tiers and referral waiver (from $25M of 14-day volume), whether
`scheduleCancel` spares resting trigger orders (offered from $1M of volume; take it that it does
not: when it fires the exchange removes ALL open orders, protective stop-losses and take-profits
included), whether a master's builder approval covers its sub-accounts, the Multi-Account Desk
with real followers, the Connect wallet window with a real wallet, Crash Mode on a real crash,
and a natural funding flip. A split across HIP-3 deployers was left out of the 2026-12-08 run,
which kept to ETH, BTC and SOL. The full list, with the known limitations, is below.

## The full list

Verified:

- v1.2.3 in PAPER on mainnet market data, with no real order (the release build of the final tree on Windows, headless, a
  folder of its own, 2026-12-10): 139 checks of the proposal path and the Agent Scorecard passed and none failed, with no
  HTTP 429: a
  proposal is never executed by itself; a confirm makes a PAPER fill; a proposal expires on its
  time; the dollar and queue limits refuse with their reason; a reject; PAUSE BOTS, CANCEL ALL and
  FLATTEN ALL clear the queue; the MCP token is refused on every `/api/proposals` route; Read-only
  removes `propose_order`; the PAPER auto-confirm; the scorecard's numbers equal the fills' to 1e-8; the
  30 s shadow price was read at 30.2 s; the history survives a restart; the audit rows are complete.
  (The defects that run found - the kill switches held the queue only with the automation API on, an
  agent's name belonged to the transport and not the session, a FLATTEN ALL run swept a position an
  auto-confirmed proposal opened meanwhile, a hard kill lost a waiting proposal - are fixed.)
  The theme file on the same build: 19 checks (each of the six palettes is shown 0.85 to 1.07 s after the file is saved; the bad
  values of a hostile file are left out and reported, a hostile POST is refused whole; a file that is not TOML keeps the last
  good theme). The real exchange: the proposal path in LIVE, `expiresAfter` and
  the theme file on a real desk are in the acceptance run of 2026-12-11, above.
- v1.2.3's first start, walked on a Linux machine with no real order (2026-12-10; a release build of the
  desk, `kerf run --paper`, a throw-away home folder, headless Chrome at 1600x900): five starts came up
  on the live PAPER desk with no dialog and no click, in the CLEAN workspace on BTC (first paint 0.16
  to 0.21 s, prices in the market list after a median of 4.6 s, the first live tick after a median of
  5.1 s: that was before the markets were read in parallel), and five first orders, each by one click on the big BUY button, filled in 0.3 to 6.6 s
  (median 5.3 s) in the paper simulator. Not walked: a plain start on Windows or macOS, the desk's own
  window (WebView2, WebKit), the wallet steps past the address field, and the Connected step with its
  Go LIVE button; those last two are covered by browser tests on the simulated core, not by a wallet.
- The parallel start, measured on a Linux machine with no real order (a release build in PAPER on mainnet market
  data, five fresh starts of each build one after the other, on a machine busy with other jobs, load average
  6 to 8): the prices were in the market list after a median of 0.78 s (0.75 to 1.14 s) where the earlier build
  took 3.45 s (2.70 to 3.60 s), the first rows of the order book after 1.23 s (3.75 s before) and the first
  live tick after 1.39 s (4.06 s before); a second pair of runs at load 10 to 17 gave 1.23 s against 3.98 s for
  the prices. The request meter was the same: at most 300 of 1,200 weight in the first minute, by the same
  kinds. Not measured: a start on Windows or macOS.
- Top traders on Hyperliquid mainnet, a PAPER desk on Linux with no key and no order (2026-12-11, release
  builds, a clean folder, X-Ray switched off to isolate the reads). Switched on with consent, on a machine
  under heavy load (load average 24 to 72): the leaderboard file (39.0 MB, 47,744 rows) was read and parsed in
  16.4 s, 20 traders were listed after about 20 s and all 20 positions were read after about 75 s; then 19 to
  20 `clearinghouseState` reads and 38 to 40 weight a minute for three minutes, with no HTTP 429 on an order or
  a read. Off, it made no request and named no host; a switch without consent was refused; position changes
  became events and alerts. A run of 5 minutes with live fills (load 11 to 22; the room was then 8, before the default became 4 and 8 a
  setting that warns): 8 `userFills` streams were
  acknowledged, 900 fills in 600 frames made 80 events, none repeated and none dropped, with no disconnect and
  no fall back to polling, and the position reads stayed at 38 to 40 weight a minute with the streams on and
  off; switching live fills off closed the connection. Not run: another program holding some of the 10
  streamed accounts of the address, and a refused subscription from the exchange (its answer to an 11th
  user is not documented; the desk takes any error frame after a subscription as "no room").
- A theme's panel effects (`panels.opacity`, `background.blur_px`), measured on Linux in headless Chrome at
  1920x1080, without a GPU (software drawing), on a simulated desk over a background picture, on the Clean and the
  Scalper workspaces, load average 1.7 to 1.8 on 12 threads (2026-12-11, `npm run test:perf` style, two runs). Frames
  a second at rest / in a chart drag: no effect 60 / 60; opacity 0.78 alone 60 / 60; opacity and a blur of 8 px 44.5 to
  45 and 47.6 to 48.1 / 28.5 to 28.8 and 32.9 to 33.5 (Clean, Scalper); opacity and a blur of 24 px 41.7 to 42.2 and 43.9 to
  44.7 / 25.5 to 25.8 and 30.1 to 30.8. The order book's update, from the message to the end of the frame that paints
  its first change (48 updates in a 6 second window, median / 95th percentile): Clean 45.5 / 170 ms with no effect,
  44.3 / 45 with opacity, 51 / 176 with 8 px, 55.3 / 87 with 24 px; Scalper 46.3 / 171, 45.3 / 46, 59 / 185, 61.7 / 119
  (the 95th percentile of 48 updates is one or two updates and moves between runs). The self-switch-off is tested with a
  stub frame meter (a page that loses its frame rate once the effects are on gets them taken off, one note in the card, one
  line in the log, still off for the same file, measured again for a new revision) and with the browser's own frame
  counter. Not measured: a machine with a GPU, Windows, macOS, the desk's own window (WebView2, WebKit).
- X-Ray on Hyperliquid mainnet, a paper desk without a key (2026-11-29): Hyperliquid's trades
  carry both accounts of each print; in 6-minute runs per market the desk made 359 reads at its
  200-weight budget with no HTTP 429, labelled BTC orders from $100,000 to $999,907 (ADD LONG
  133.17 -> 149.83 BTC, CLOSE SHORT, OPEN SHORT and the rest), found HLP-sized accounts (one with
  $44.5M and a 981 BTC short) and drew the liquidation zones of the positions it read on the chart,
  the largest $10.6M of four wallets 119 bps under the price, with the zones off the visible range
  counted at the chart's edges. Connection errors (2 of 359) were read again. Mirror and Fade were
  run on the sandbox and the paper engine only.
- MCP, Perp Pulse and News on Hyperliquid mainnet, a paper desk without a key (2026-11-30): over
  `kerf --mcp` all six tools of that version answered on BTC (the recorded order flow of 30 minutes with 97.7 %
  coverage, X-Ray's orders and accounts, the journal, the risk, a 500-bar KERF Script backtest in
  0.7 s), each in the audit log. With `--allow-reference-feeds` all five venues were live from the
  test machine's region: BTC at 59,855-59,860 on the three perps, Bybit and OKX open interest
  $4.10 B and $1.92 B against Hyperliquid's $2.22 B (a 27 % share), funding 0.07-0.09 bps an hour
  against Hyperliquid's 0.02. Binance's futures stream sends its mark price and funding only on
  its `/market` path (its legacy path sends the book alone), which is why the desk opens two.
- Imported files: KERF's own Parquet and Zstandard readers decode files made by other software -
  11 Zstandard frames made by Python's `compression.zstd` (levels 1 to 19, several blocks, a
  checksum, a skippable frame) byte for byte, six Parquet files that hyparquet reads the same, and
  a 118,458-row ZSTD and dictionary-encoded file written by pyarrow 24, whose first and last rows
  match hyparquet's in all 27 columns.
- Flow signals on Hyperliquid mainnet, a paper desk without a key (2026-11-30): BTC's weighted
  imbalance moved between -0.63 and +0.50, a VPIN bucket was $97k (two seconds of the day's volume)
  and two filled in 25 s at night, so VPIN shows about a minute after a market is opened. The Toxicity
  Guard's markout comparison figures come from the engine's simulation (it was later enabled during
  the 2026-12-01 mainnet session below).
- Live on Hyperliquid Testnet with real orders (a test account): `verify-builder` saw 23 of 23
  fills with the exact builder fee, also after `batchModify`; a real `updateLeverage`; an
  Exchange SL placed, resized after a partial close and moved four times by the Position
  Protector; a Passive TWAP's slices and catch-up IOC; the session's volume, fees and builder fees
  matched the exchange's to the cent.
- Spot live on Hyperliquid Testnet (PURR/USDC, 2026-11-26): a Smart Maker buy of 5 filled as a
  maker in two fills with the fee taken in PURR (0.0008 and 0.0012), and the wallet showed 4.998;
  a sell started 74 ms after the second fill, while the desk still showed the wallet before it,
  waited for the next wallet read and was posted 2 s later instead of being refused; a sell larger
  than the free tokens was refused before anything was sent ("1 PURR free and this sells 3"); the
  maker sell of 3 filled with its fee and builder fee in USDC. The Execution Journal matched the
  exchange's fills to the cent. A 15 s market-data drill and the testnet's own disconnects (about
  every 10 minutes) pulled the resting orders and posted each again once, with no duplicate on
  the exchange; the dead man's switch was refused for volume once and logged once; QUIT ENGINE
  left no order behind.
- `doctor`: the real testnet recovers our address from an order, an order with a builder code,
  `scheduleCancel` (arm and disarm), `batchModify`, `batchModify` with `always_place`, `cancel`, the
  ladder's batch `order`, its reduce-only take-profit, a three-order `cancel`, an HIP-3 order, a
  spot order (asset 10000 + the pair's index), a trigger stop-loss (`tpsl: "sl"`), a trigger
  take-profit (`tpsl: "tp"`), `cancelByCloid`, an order for a sub-account (`vaultAddress`),
  `updateLeverage` (cross and isolated, a validator perp and an HIP-3 market), `setReferrer`,
  `approveBuilderFee` and `approveAgent`: 22 of 22. With `--network mainnet` the same 22 requests
  go to the mainnet API signed for mainnet (2026-12-02: 22 of 22): the key is made for the run, holds nothing and is
  known to no account, so each request is refused, and the refusal names the signer the exchange
  recovered.
- Live on Hyperliquid Mainnet with real funds (2026-11-27; the release binary on its own config
  folder and port, a Unified account holding $24, a trade-only agent key, every step through the
  desk's UI and checked against the exchange's API):
  - A Smart Maker buy of about $11.5 of ETH in Strict Zero-Overfill mode at 3x: re-priced by
    cancel and replace, filled as a maker for exactly its size (maker 1.5 bps plus
    0.5 bps builder fee on the fill), with the latencies of every request in the execution log
    (signing 50-1,200 us, acknowledgement about 1 s from this connection). Its Exchange SL and
    take-profit rested on Hyperliquid within 1.1 s of the fill.
  - The SL line dragged on the candle chart from 1,654.6 to 1,633.3: the exchange listed the new
    trigger 1.5 s later and the old one was gone, the take-profit untouched.
  - A 1-click post-only order eight ticks below the best bid, then CANCEL ALL: the order was canceled,
    both triggers stayed, and nothing was placed in the 20 s after it.
  - FLATTEN ALL: one reduce-only IOC closed the position; 0 orders and 0 positions on the
    exchange 2.9 s after the second click. The first FLATTEN ALL of the day is where two
    defects listed in the changelog showed (a second closing order, cancels of triggers the
    exchange had already removed); the scenario was run again on the fixed build.
  - Cash & Carry on HYPE/USDC, about $11.65 a leg, from Open carry on the Edge Radar: 0.18 HYPE
    bought as a maker after five re-prices (the fee taken in the token, 0.179928 held), the perp
    short of 0.18 filled by an IOC 1.1 s after the spot fill, 0.3 cents a token apart. The card
    showed both legs, $0.00 unhedged, the Funding Guard armed and the net funding. Unwind Carry
    bought the short back first, then sold 0.17 HYPE passively: both legs closed in 12 s, 0 orders
    and 0 positions left, and 0.009928 HYPE of dust below one lot. The card's PnL (-$0.0233)
    equalled the change of the account, the dust valued at the mid, to six decimals.
  - All 8 fills of the day in the Execution Journal and in both CSV exports matched the
    exchange's fill history: price, size, fee, builder fee and realized PnL, the spot fee taken
    in the token counted once.
  - A second desk started on the same config folder was refused and touched no file; QUIT ENGINE
    left a journal of 27 valid records. The connection dropped both sockets several times
    (10-40 s each, the provider's): each time the desk raised the alert, reconnected and
    re-synchronized, and no order was lost or doubled.
  - The whole run cost $0.69 of the $24: 5 cents of fees and spread, and the 64 cents of HYPE
    dust left in the wallet.
- Live on Hyperliquid Mainnet with real funds again (2026-12-01; the release binary of that day on
  its own config folder and port, the same $24 Unified account and trade-only agent key; this
  time every step was sent to the desk's local API by a script and checked against the
  exchange's public API after it). Eleven scenarios in one session:
  - The desk was started without an account; the account was bound through the API and taken
    LIVE by one request, with no restart, and the answer named the mode and its reason at each
    step. `userFees` read, 3x isolated and then 4x cross set on the exchange.
  - Smart Maker in Strict Zero-Overfill mode with the Toxicity Guard on, closed by Chase Exit:
    the opening and the closing fill were both makers.
  - An Adaptive Slice TWAP; a scaled grid moved and then canceled by the id it had before the
    move: 0 orders left on the exchange; a second grid canceled while its move was waiting: no
    grid came back.
  - An Iceberg showing 0.19 of 0.38 HYPE, then CANCEL ALL: 0 orders.
  - An exchange trigger order (its limit within 20 bps of the trigger), a take-profit ladder,
    trailing, Auto-BE, Reverse, and a bulk close.
  - A market order closed 50% and then 100% by the one-click close.
  - A pair, long ETH and short SOL, and its unwind.
  - Cash & Carry on HYPE/USDC held through the 01:00 UTC funding (0.000143 USDC received, the
    card showing the same) and unwound, both legs.
  - The dossier of a real account read inside X-Ray's budget (weight 130 of that minute's 240;
    its liquidation price the exchange's own), an order moved on the DOM and taken off by
    "cancel the last order", the signed webhook (a bad signature refused with 401, a replay
    refused), a rule that fired, WEEKEND AUTO.
  - Tilt Guard in hard mode with a daily limit the day had already passed: a market buy, a
    Smart Maker and a scaled entry were refused in the guard's words, switching the guard off
    was refused, and Close 100% went through.
  - The journal's CSV against the exchange's fill history: all 22 fills (20 perp, 2 spot) equal
    in market, side, price, size and liquidity, and in fee and builder fee to the sixth decimal
    (the spot buy's fee is taken in HYPE and valued at the fill's price); the sums equal, fees
    $0.113148 and builder fees $0.012916. The MCP tool `analyze_trade_journal` answered and its
    call was in the audit log.
  The session cost $0.1247 with fees on $270 of volume and ended with 0 orders and 0 positions
  on all 11 dexs. A second short session the same hour (bind and go LIVE, Smart Maker with Chase
  Exit, the carry through 02:00 UTC, the CSV) reconciled its 6 fills the same way, with the
  journal's total and ANALYTICS equal to the exchange's sums, for $0.0343.
- Live on Hyperliquid Mainnet through the page itself (2026-12-04, the browser-only binary of
  v1.2.0, driven by clicks at 1920x1080, at an exchange acknowledgement of about 1 s): 12
  complete $12 HYPE round trips (Smart Maker in; CHASE EXIT, Chase + IOC, 100 % and three FLATTEN
  ALL out), `Shield ON` -> CANCEL ALL -> `Shield PAUSED` -> one click -> `Shield ON`, four BE
  presses whose tooltip equalled the exchange's trigger, and QUIT ENGINE ending the process. The
  24 fills agree with `userFillsByTime` to the sixth digit and the browser's console recorded
  nothing. The execution core is unchanged in v1.2.1.
- v1.2.1 live on Hyperliquid Mainnet with real funds (2026-12-08; the release binary on its own
  config folder and port, the same small Unified account and a trade-only agent key, ETH, BTC and
  SOL only, orders of $10.7 to $15.9, an exchange acknowledgement of about 1 s; every test
  rehearsed on a paper desk first, and the exchange read on all 11 dexs after each one: 0 orders,
  0 positions):
  - `kerf doctor --network mainnet`: the exchange recovered our address from 22 of 22 signatures.
  - `batchModify` on mainnet: a Smart Maker 20 ticks behind the touch was re-priced in place four
    times (each acknowledged, the order listed by the exchange at both prices) and canceled
    unfilled. Then four Smart Maker round trips, 8 fills, all as maker, with 16 `batchModify`
    acknowledged: three fills came on orders placed by `batchModify`, each with its builder fee.
  - A scaled ladder of plain GTC limits with the Linear profile: three orders listed by the
    exchange as `Limit/Gtc` in equal size steps, then canceled unfilled.
  - The headless desk with a real bot (`kerf_client.py`): a ladder intent resting on the
    exchange, its repeat deduplicated, PAUSE BOTS pulling the orders and refusing a new intent
    with `409 bots_paused`, RESUME taking one again. A `smart_maker` intent was pulled by the
    pause and put back, then filled with the intent's size and fees equal to the exchange's, and
    a `chase_exit` intent closed the position as a maker. The `chase_exit` intent's own `exits`
    field read zero in that run: fixed in 1.2.2.
  - Reads on the real account: `Refresh markets` on a LIVE desk (709 listed), the fee tier and
    the `referral` read equal to the exchange (Standard, not referred), the 30-day fill history
    equal to `userFillsByTime` row by row on four markets (192 rows, a spot fee paid in the token
    valued in USD), and `clearinghouseState` carrying the `time` the desk uses.
  - Anti-Snipe on a real move of a leading venue: a rule on Binance BTC (5 bps in 10 s) fired on
    the live feed, a far resting order was canceled on the exchange 0.8 s later, and the Smart
    Maker pulled its quote for the 5 s hold and quoted again.
  - Saved accounts on a LIVE desk: the overview of two accounts equal to the exchange, a switch
    to the second and back, LIVE again by one request and an order accepted after it. The second
    account held no funds and no approved agent, so real orders went from the first only.
  - Funding Guard: a USOL/USDC against SOL carry of $10.8 a leg was unwound by the guard itself,
    the short bought back first and the spot sold after it. Funding was positive (9.3 % APR) and
    the guard's threshold was set above it (15 %, held 90 s): the automatic exit is proven with
    real orders, a natural flip to negative funding was not seen.
  - A synchronized ETH/SOL pair (two IOCs sent 19 ms apart, filled by the exchange in the same
    millisecond, unwound) and a BTC/ETH/SOL Basket (three IOC legs filled in the same
    millisecond, closed leg by leg).
  - An exchange stop and target placed, each moved (`/api/orders/move`), and the stop fired: the
    exchange's `orderUpdates` gave `open`, `triggered` and `filled` for it and
    `reduceOnlyCanceled` for the target, and no order was left.
  - FLATTEN ALL pressed 3 ms after a restarted desk came up closed the position QUIT ENGINE had
    left (flat 6.3 s after the press), and on a flat account it called the account flat after
    every dex was read. The waiting branch itself (`reading`, then `unverified`) did not run: the
    desk had read every dex before it took the press.
  - A forced 8 s loss of the connection: the Smart Maker's quote was pulled, a far limit order
    stayed, and after the reconnect both were on the exchange, nothing lost or doubled.
  - The L2 Replay Lab's queue model against the real fills of the same orders: eight Smart Maker
    entries, each recorded by `kerf record` and replayed at a latency of 1 s. The wait to the
    fill was 6.2 s real against 6.1 s modeled at the median (7.8 s against 5.6 s on average), six
    of eight within 5 s, the fill price 1.7 bps apart at the median. Eight orders are a
    comparison, not a statistical validation. The desk's own recorder (REC,
    `/api/l2/record/start`) wrote the book once in 148 s in that run: fixed in 1.2.2.
  - The page with real funds, by the mouse in Chrome at 1920x1080 on the LIVE desk: the five
    chart overlays, the Live R:R box (its free funds equal to the exchange's; EXECUTE placed the
    entry with its stop and target on the exchange), the ENTRY, SL and TP lines at the exchange's
    prices, drag-to-modify (the stop through the dialog with 1-click locked, the target at once
    with it unlocked, a resting limit order, Esc sending nothing), the quick buttons (25 %, 50 %,
    Flip through its dialog with the stop and target carried to the new side, BE equal to the
    exchange's trigger), a second chart and Crosshair Sync, with nothing in the browser's
    console. In the paper rehearsal, switching to two charts with every overlay on took the chart
    panel down three times of three, and it did not happen in the live pass: fixed in 1.2.2.
  - The notification modes of the native window with real fills: All showed the fill
    (`KERF — Fill`), Critical showed nothing for a fill and showed the lost connection
    (`KERF — Feed Lost`), Off showed nothing.
  - The run's 58 fills ($663 of volume) agree with the journal's CSV by trade id: market, side,
    price, size, maker or taker, fee and builder fee, with no difference. The run cost $0.38
    with fees and ended with 0 orders and 0 positions on all 11 dexs.
- v1.2.2 with real orders on mainnet (2026-12-09, 21:44 to 21:49 UTC, the acceptance run of the
  release at the minimum sizes of $11 to $12 an order): **passed, on the fourth build of the
  day** (a local build, SHA-256 `017bc991...c2cb3c`). By the desk's answers and the exchange's
  records:
  - An agent key nobody approved was refused LIVE (`agent_approved: false`, the reason in
    `live_blockers`), and the account's own key was accepted in its place.
  - A 0.0079 ETH position, filled at 1506.0, was closed by a `chase_exit` intent: `exits` 1
    fill, 0.0079 at 1505.8, the fill the exchange's `userFills` lists.
  - A Cash & Carry of 0.0073 UETH against the ETH perp under the Funding Guard. The preview
    counted the perp margin at 4x ($2.75 for a leg of $10.99) with `leverage_source: "account"`,
    and 4x is the leverage Hyperliquid names for the account. While the legs were going on the
    desk pushed 139 states, 135 with a funding reading and none with a running window; the
    window started when both legs were on. The 15 minutes of a LIVE window were not waited for:
    FLATTEN ALL closed the pair's short and the spot was sold back (0.0073 at 1505.2). The
    guard's own exit at the end of a window is in the PAPER record below.
  - A ladder of two GTC limits 20 to 25 % below the market went out as one request; the
    journal's line says `Gtc`, the exchange held both as `Gtc`, and CANCEL ALL removed them
    unfilled.
  - The emergency drill: a 0.0079 ETH long was opened at 1503.9 and its desk left running, the
    way a run that died leaves it; the separate emergency command, on a desk of its own, pressed
    FLATTEN ALL and the position was closed at 1503.4.
  - The cost, by the exchange's fills: 8 fills, $0.0279 of fees and -$0.0082 of closed P&L,
    $0.0361 in all. The account ended with no open order and no perp position. On the spot it
    holds 0.000094201 UETH, under the market's lot of 0.0001 (0.00009712 was there before the
    run, left by the day's earlier run): it cannot be sold, and it is an asset on the account,
    not a loss.
  - Copy trading is not in this run, which has one account: the fix of 1.2.2 (a follower left
    holding what its leader had closed) is checked by tests on the local exchange.

  Three runs earlier that day came before it; what they found is fixed in this version, with
  regression tests on the local exchange that fail without the fixes. The first (the build
  `255e87a1...c0b8bc`, $0.017) failed its three trading tests and its emergency drill: the
  start-up check of a LIVE desk counted the order the session had just placed as something
  found on the account and paused the bots without a reason, and FLATTEN ALL, pressed in the
  second a new desk went LIVE, answered as taken before that desk had read the account, so a
  0.0083 ETH long stayed open for 5 min 22 s and was closed by hand. The second (the build
  `1007f6eb...3b84f6`) passed every part but the carry: the desk refused USOL against the SOL
  perp, as it should with the spot more than 5 % away from the perp, and when the carry was
  repeated on UETH the run's own funds check stopped it with nothing sent, because the desk's
  preview had counted the perp margin at a default of 10x for an account at 4x (the carry took
  $13.66 against the $12.27 held). The third (the build `f8818a23...26df0a`, 16:04 to 16:09
  UTC) passed in every part for $0.0473; the defect in copy trading was fixed after it, and the
  run was made again on the build with that fix.
- v1.2.2 on mainnet data with no real order (2026-12-09; local builds of this version on their
  own config folder and port, PAPER). The seven fixes of the 2026-12-08 run have regression
  tests; against the real exchange's data:
  - REC against `kerf record` and against Hyperliquid's own stream on a third connection, three
    minutes of BTC: neither file counts a dropped record; the 1,543 trades of the 170.6 s both
    files cover are the same by trade id (none in one file only, none twice) and each file holds
    every trade id of the stream and no other. Of the book records, 2,192 are the same in both
    files by time and content; 20 of REC's 2,212 and 21 of `kerf record`'s 2,213 are not: 19 on
    each side are the same book under the time of the neighbouring block (about 50 to 70 ms
    away), 1 and 2 a book one block aside. The time that differs is the exchange's own, not the
    time of arrival: `api.hyperliquid.xyz` answers from four addresses that do not stamp a
    change alike. With a plain connection held to each address, each file was, record for
    record, the stream of its own address (2,228 of 2,228), and those two addresses differed
    from each other exactly as the two files did. That was an earlier build of the day; the
    comparison of the two files was made again on a later build (the 3,527 trades of the 170.5 s
    both files cover the same by trade id, 2,212 of REC's 2,280 book records the same in both
    files, 49 of the other 68 the same book under another time and 19 a book the other file
    does not hold) and on the final build: the 1,966 trades of the 161.3 s both files cover are
    the same by trade id, all 2,181 book records are the same in both files by time and
    content, and neither file counts a dropped record.
  - `live_ready` with an agent key Hyperliquid had never seen (made by the desk, approved by
    nobody) on the funded test account: `agent_approved: false`, `live_ready: false`, the reason
    in `live_blockers`, and both `/api/live/unlock` with `go_live` and `/api/session` refused
    LIVE in the same words; the desk stayed PAPER.
  - In PAPER on the final build, on simulated fills: a `chase_exit` intent after a $12 ETH entry
    (`exits.fills` 1, `exits.sz` 0.008, `exits.avg_px` the intent's own); a UETH/USDC against
    ETH carry whose Funding Guard started no window in the 9 states pushed while the legs were
    going on, started it 0.5 s after both were on and closed the pair 91.5 s after both were on
    for a 90 s window, saying "for 1 min 30 s"; and a ladder of two GTC limits whose journal
    line says `Gtc`. With real orders the same three are in the item above; of them, the guard's
    exit at the end of its window is the part this PAPER run and the tests hold.
- v1.2.1 on mainnet data without a key (2026-12-05, the release binaries on their own config
  folder and port, PAPER): `kerf doctor` on testnet, 22 of 22; the first start's wizard, every
  tab, `Refresh markets` (708 listed, about 2 s), a $25 Smart Maker fill, FLATTEN ALL verified
  flat in 243 ms, a second window in view-only, and QUIT ENGINE showing `KERF Stopped` in both
  windows with no request after it and nothing in the browser's console. The native window's
  title bar was dark and the test notification read `KERF — Test` with the logo.
- A full two-legged Cash & Carry against a local mock of Hyperliquid over real HTTP and WebSocket
  (`mock_exchange_tests.rs`, part of the test suite): the real desk core in LIVE mode, the agent
  signing every action, network delay on every answer and push, the spot entry filled as a maker in
  three pieces with the fee kept in the token, each piece hedged at once with a perp IOC, the
  carry card's PnL equal to the PnL worked out from the exchange's own fills, then Unwind Carry of
  both legs; every fill of the Execution Journal and of both CSV exports matched the exchange's to
  the cent, and 0 orders and 0 perp positions were left.
- Every engine of the build used for the mainnet run, end to end in paper mode on live mainnet
  data, through the real UI. The forms added after it are covered by the suites described under
  [Tests](testing.md#tests); no such run through the real UI is claimed for them.
- The desk's own window, on Windows 11 with WebView2 158, in a local release build (the gnullvm
  toolchain, default features) with the Rust loader of `vendor/webview2-com-sys`: the executable
  imports no `WebView2Loader.dll` and holds no `WebView2Loader` string, and with no DLL beside it
  the window came up with its page live (the window title carried the market's price); the
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` override reached the runtime. A pop-out opened as a
  window of its own: the Smart Maker size typed on the desk page showed in the pop-out at once, a
  chart pop-out followed the desk's market (BTC, then ETH), kept ETH while pinned when the desk went
  to SOL and followed again, and a horizontal line drawn on the desk page's chart appeared on the
  pop-out's chart. Copy Card, clicked with the mouse in the window, put a valid 1280x720 PNG (and a
  bitmap) on the Windows clipboard. A network log of the webview (capture mode Everything) while
  the pointer rested 3 s on Open in TV and on the Docs, Releases and signing.rs buttons, and those
  were clicked: no outside URL, host lookup or TCP connection, only the local IPv6 route check (a
  UDP connect failing with `ADDRESS_UNREACHABLE`, no packet). Connect wallet in the window opened
  the one-time page in the system browser, which then held a connection to the desk (its session
  can only come from that link); the wallet's own approval there was not run. Earlier, with the
  same window code: a critical alert from a guard drill arrived as a system notification, a second
  launch brought the window to the front and exited with 0, and Quit ended the process and every
  webview process. The MSVC and macOS builds that the release workflow makes are built by CI and
  were not built on that machine.
- Reference feeds (`--allow-reference-feeds`), live, read-only, on mainnet data: Binance and
  Coinbase quotes and the basis for BTC (-5.0 / +5.3 bps), ETH, HYPE (listed on both), kSHIB,
  kBONK and kPEPE (against `1000PEPEUSDT` on `fstream.binance.com`: -0.2 bps), the reason shown for
  `xyz:NVDA`, the feeds of a market dropped when another is selected, six minutes of ETH quotes
  live on both venues throughout, and `kerf.exe`'s outside connections limited to the Hyperliquid
  API and those two venues. A regional refusal (HTTP 451) and a dropped connection did not happen
  there: those paths are covered by unit tests.
- The recorder under load, in a release build: 10,000 trades a second for 60 s (600,000 trades)
  with 0 dropped, a call to the recorder taking 0.8 us at the median and 7.8 us at the 99th
  percentile, and 21 MB on disk.
- The automation API against a running desk (mainnet paper): `python-signal-bridge.py` (markets,
  radar, scorecard, candles; a signal, its repeat answered `deduplicated: true`, the fill and both
  markouts from the stream), `tradingview-local-adapter.py --self-test` (wrong secret refused,
  alert forwarded, duplicate deduplicated, Read-Only token refused with `403`) and
  `telegram-alert-forwarder.py --dry-run` (fills and markouts formatted from the stream), each
  request visible in the API Activity Log; Test API Connection; and a black-box stress and
  penetration run over real TCP (4,000-request read flood, 300 parallel clients, 1,500 fuzzed
  signals, 1,500 fuzzed desk requests, traversal, rebinding, CSRF, stream abuse): no `5xx`, every
  refusal in the envelope, no leak (working set 19 -> 23 MB, handles 294 -> 302).

- KERF Script on live mainnet data (2026-11-29, the release binary in PAPER on its own folder and
  port, no key): RSI, MACD, ATR and the standard deviation over 3,000 hourly BTC candles matched
  an independent implementation fed the same candles (worst relative error 2.8e-15, 0, 1.2e-15,
  7e-12); a backtest of the EMA Cross strategy over them (142 trades, net -$280.54 with 5 bps a
  fill and 2 bps slippage) matched an independent replica of the same rules exactly. After 11
  minutes of recording BTC, the 1-minute delta of a script matched the recorded flow on every
  fully recorded bar, CVD was its running sum, open interest, mark and oracle came from the
  recorded context, and the bars before the recording had no value. A HYPE / SOL ratio and the
  HYPE perp's basis against HYPE/USDC (-5 to -0.3 bps) ran as synthetic markets; line and zone
  alerts were set and removed, and one already inside its zone was refused.
- WEEKEND STRICT: AUTO on a Sunday (2026-11-29 14:48 UTC): strict in force, the window Fri 20:45 -
  Sun 22:15 UTC, the next change at Sun 22:15.
- The recorder kept 10,000 trades a second for 30 s with nothing dropped (call p50 0.8 us).
- Strategies on a LIVE desk over the local mock exchange: an IOC entry on the first bar that
  closed after the start with the script's stop on the exchange, one position only, a resting
  maker entry never doubled, stop and flatten, the loss limit flattening and stopping it; refused
  without its limits, with a script that does not run, and on a market holding a position.

Not seen live yet (the logic is covered by unit tests, but the conditions did not occur in the
live sessions): a `DEPLOYER ORACLE ANOMALY` trip, a natural funding flip (the Funding Guard's
exit itself ran live on 2026-12-08, with its threshold set above a positive funding), and the
balances of a real Portfolio Margin account (read as the API documents them; the test account is
a Unified Account, read live).

Not verified yet. The 2026-12-08 run went through this list with real orders on a small account;
what is left needs volume, a wallet or accounts that account does not have, or a market or an
exchange that misbehaves:

- Needs volume:
  - the VIP tier transitions (`$25M` Pro / `$100M` Desk) and the referral waiver's effect on real
    fills (an order with no `builder` field from a Pro or Desk account bound to `KERF`): they
    start at $25M of 14-day volume, and the test account is Standard tier, so the higher-tier
    boundaries are tested on the mock exchange. That the exchange credits a referral on orders
    with a builder code was read on mainnet on 2026-12-23 ([api-spec.md](api-spec.md), 2.6);
  - whether `scheduleCancel` spares resting trigger orders: the exchange offers it only from $1M
    of cumulative volume, so it could not be tried on a test account. Take it that it does not:
    when it fires the exchange removes ALL open orders of the account, protective exchange
    stop-losses and take-profits included, and a leveraged position is left unprotected. So the
    dead man's switch is held off while an exchange stop is managed (`DMS: held for SL`);
  - the fill history beyond one answer of the API (2,000 fills): the test account had 201 fills
    in its 30-day window.
- Needs the master wallet, or more than one funded account:
  - `setReferrer` on a real account: it binds the account for good, so it is left to the owner.
    `kerf doctor` checks its signing against the exchange with a throw-away key, and the rest (an
    account already referred, or one that cannot be bound) is built from the documentation and
    the mock exchange;
  - the Connect wallet window and one-click setup with a real wallet extension: both need the
    master wallet's signature in a browser, and the live runs hold a trade-only agent key. Their
    tests use a fake wallet and a fake core;
  - whether a master's builder approval covers its sub-accounts;
  - copy trading across real accounts: the Multi-Account Desk's group limit and FLATTEN ALL
    ACCOUNTS with real followers, a follower's own agent approval as the exchange sees it, and
    real orders from two saved accounts of one desk (switching and the overview were run live
    with one funded account).
- Needs the market or the exchange to misbehave:
  - Crash Mode on a real crash (the detector was driven by synthetic storms, not by a market's);
  - Funding Guard closing a carry on a natural flip to negative funding: funding stayed positive
    in every live session;
  - how the real exchange reports a stop that fired and filled nothing: built against the local
    exchange (a stop that fired and filled was followed live);
  - FLATTEN ALL waiting for a dex it has not read (`reading`, then `unverified` after 20 s): it
    takes an exchange that does not answer for one dex. In the 2026-12-08 run every dex had been
    read before the press was taken. On 2026-12-09 the press came before the first read twice:
    on the first build the position was not closed (above); on the final build, with the 1.2.2
    fix, the press waited 1.2 s for the account's first answer and closed the 0.0079 ETH it
    showed. An exchange that does not answer, and the `unverified` the desk then says, have run
    against the local exchange and in PAPER only.
- Left out of the 2026-12-08 run, which kept to ETH, BTC and SOL: a split across deployers with
  real orders. It needs HIP-3 markets, not a larger account.
- The macOS and Linux key stores (the login keychain, the Secret Service through `secret-tool`)
  and the macOS window were written against the platforms' documentation and were not compiled on
  the machine they were written on; the `native-window` CI job builds and tests the macOS side on
  macos-latest. Of the key stores only the Windows Credential Manager was run, a real round trip that
  left no key behind (`KERF_TEST_OS_KEYSTORE=1`); the encrypted vault has tests on every platform.

Known limitations:

- Funding is booked from the first start of a desk on an account on: payments from before it are
  not imported, and a desk that was away more than 30 days reads 30 days back. Pairs do not
  survive a restart, so a payment settled after one is the account's even while a pair of the
  earlier session still holds its legs on the exchange. `userFunding` returns at most 500 rows
  from one timestamp: an account paid on more than 500 positions in one hour misses the rest, and
  the desk says so once. A difference from `cumFunding` that a full re-read does not explain is
  reported, not corrected. Paper settles hours the desk slept through when it wakes, at the rate
  and oracle price of that moment, at most a week of them. Export Session CSV has no realized
  PnL column, so the sum above is made on the journal's CSV.
- An order whose stream updates were lost stays in the order list until the next re-sync: at
  every reconnect, and every 60 s while anything of the desk works on the exchange.
- The weekend window of the HIP-3 Guard is weekly and in UTC only: no time zones, no daylight
  saving, and exchange holidays are not known. A session that moves by an hour against UTC, or a
  market closed on a Monday, needs the window edited by hand. The window is read on the machine's
  clock: a clock set an hour wrong switches an hour wrong. A correction of 5 minutes or more is
  followed at once; a smaller backward step only once the clock has caught up.
- A key in `kerf.toml` that KERF does not know (a typo) is ignored without a message.
- One position per market per account. The exchange nets everything, so a reduce-only close can
  be refused while another engine (or you) holds the opposite position on the same market.
- One desk per account at a time. Two KERF desks trading the same account (two machines, two
  configs) take each other's orders for leftovers of an earlier session: each re-sync cancels the
  other's working orders, and each adopts the other's exchange stops.
- The dead man's switch cancels every open order of the account when it fires, protective exchange
  stop-losses and take-profits included: a leveraged position is left unprotected until you place a
  stop again.
- The guard's oracle-anchored stop runs in KERF, so it does not fire while KERF is closed.
  Exchange stops do. The same holds for the stop and take-profit of a Breakout entry with an
  exchange trigger: the trigger fires on the exchange, but KERF attaches the stop when it fills.
- Moving an agent key into the credential store is one way: an older KERF build pointed at the
  same folder no longer finds the key file, and there is no command that moves a key back into a
  file.
- The window refuses a navigation or a new window to any address but the desk's, but the webview
  can open a connection to that host before the refusal (a preconnect, seen once with a test
  script's request to an outside address); no page of the desk links outside except links you
  click.
- Drawings, the chart's indicators and several other preferences are kept in the page's own
  storage, so the desk's window and a browser keep separate ones. Layouts, which are a file next
  to the config, are shared.
- The order-flow views and the DOM's traded volume show only what was recorded or received
  while the desk followed the market: nothing before it, and a gap wherever it was closed or
  disconnected. They are not a market-wide history.
- The VIP tier is read every 10 minutes: a tier that changes shows within that time, and an order
  already sent carries the fee it was sent with. The chart's My Fills draws at most the newest
  2,000 fills of the last 30 days.
- The Multi-Account Desk's day figure counts the fills KERF itself saw on each account (plus the
  journal's rows of the day from before the session), not trades made elsewhere.
- An L2 recording follows one market at a time, up to 240 minutes and 256 MiB, with no oracle and
  no count of orders per level.

- An agent proposal's fills are attributed to it by the order of this session: after a restart
  the proposals keep their history, fill totals and shadow prices, but new fills of an older
  proposal are not attributed, a markout that arrives after the desk stopped is lost, and a
  horizon of the shadow P&L that fell due while the desk was off stays a dash. A close by your
  hand, a rule or another agent is not valued in an agent's card. The Agent Scorecard holds the
  last 300 finished proposals.
- A pop-out window shows no agent proposal and does not hear the confirm and reject keys.
- The chart library's axis font is not themable. The frame-rate check of a theme's panel effects judges
  the page at rest, not while a chart is dragged: on the machine below a blur of 24 px passed at 42 to 44 frames
  a second at rest and the same page ran at 25 to 31 while the chart was dragged. It was measured on one machine
  without a GPU; a machine with one was not measured.
- The timing numbers the project states (CANCEL ALL under 50 ms behind 40,000 book updates, 40 frames a
  second, the palette's 50 ms) are held exactly only on the Linux test machine of the gate
  (`KERF_TIMED_TESTS=1`). On any other machine the same tests judge against a probe of how slow it is, so a
  run there proves that the mechanism holds, not the number ([Timed tests](testing.md#timed-tests)).
- Top traders reads a file Hyperliquid does not document, and the exchange's allowance of 10 streamed
  accounts per IP address is shared with programs the desk cannot see. Two desks that start within the same 50
  ms can reach 11 for that instant. A start of a desk on Windows or macOS and the start time there were not
  measured.
- A desk of another account running in the background starts its market data recording at the
  size it had until that desk is restarted.
- `expiresAfter` (30 s on ordinary orders): Hyperliquid does not document the words of its
  refusal of an expired order. The desk takes a refusal that says "expire" or "stale" (and not
  "agent" or "wallet") for it. The acceptance run of v1.2.3 saw `Action already expired` for a cancel
  signed with a past expiry.
- Share mode is a filter of what the page draws, not of what the desk holds: the files, `kerf.log`,
  the automation API and the clipboard of a `Copy` button carry the real text, and a name shorter
  than three characters is not looked for. Look at the screen before you share it.

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The guide to KERF's functions, as data: the Docs page renders it (src/docs/sections/Features.tsx) and its filter searches it.
// Every statement here was checked against the code of the release named in src/config.ts; `source` lists the files it was checked in
// (not shown on the page).

/** One step of "how to switch it on": a sentence, and optionally something to copy. */
export interface DocStep {
  text: string;
  /** a command, a config block or a request to copy, shown under the sentence */
  code?: string;
  lang?: "sh" | "json" | "toml" | "python" | "text";
}

export interface FeatureDoc {
  /** the anchor: /docs#feature-<id> */
  id: string;
  name: string;
  /** one line under the name: what it is, in plain words (a term is explained here) */
  summary: string;
  /** the problem a trader has without it: 1-3 short sentences */
  pain: string[];
  /** how it works: short facts with the real numbers */
  how: string[];
  /** when to switch it on, and when not to */
  when: string[];
  /** where to click or what to run, in order */
  enable: DocStep[];
  /** limits and warnings that stay true */
  notes?: string[];
  /** the files of the repository this entry was checked against */
  source: string[];
}

export const FEATURE_IDS = [
  "smart-maker",
  "chase-exit",
  "chase-ioc",
  "ladder",
  "twap",
  "breakout",
  "iceberg",
  "anti-snipe-shield",
  "live-rr-box",
  "be",
  "cash-and-carry",
  "post-trade-tca",
  "l2-replay",
  "xray-tape",
  "flatten-all",
  "multi-account",
  "desk-health",
  "agent-proposals",
] as const;

const API_ON = "Setup -> Feeds & MCP, switch `Local automation API`, or start with `--api`";

export const FEATURES: FeatureDoc[] = [
  {
    id: "smart-maker",
    name: "Smart Maker",
    summary:
      "Smart Maker: a post-only order (it rests on the book and is refused rather than take liquidity) that follows the best price. At urgency `Normal` it takes what is left at market after 60 s; `Passive` never does.",
    pain: [
      "A market order pays the taker fee: 4.5 bps against 1.5 bps for a maker fill at Hyperliquid's base tier on standard perps. One bps is 0.01 %.",
      "A limit order left alone falls behind the touch. One that sits at the touch is often filled just before the price moves through it.",
    ],
    how: [
      "The resting order is post-only. It stands at the best bid or ask, or at `Normal` one tick inside the spread where there is room. The target never comes closer than one tick to the other side, so it cannot cross the spread.",
      "`Price offset`: `improve`, `join` (it reads `auto` at `Normal`: a tick inside the spread), `+1` or `+2` ticks back. A post that the exchange refuses because the book moved steps one tick back and tries again.",
      "It re-quotes only when the best price really moves, at least 200 ms apart. When the book flickers (more than 4 re-quotes in 2 s) the gap doubles, up to 3 s.",
      "`Max chase` caps how far from the arrival mid the order follows: 50 bps by default. Past it the order parks at the limit instead of chasing a run-away market.",
      "Optional on the same order: an iceberg slice, `Reduce only`, and an exchange stop and take-profit placed on Hyperliquid from the first fill. Stealth Randomization varies the slices by +-15 % and pauses 100-400 ms between them.",
      "`Strict Zero-Overfill` moves an order in place only when even a full fill could not over-fill the task. Every other re-price is a cancel, a wait for the exchange's final status and a new order.",
    ],
    when: [
      "Entering or adding on a liquid market when you can wait for a fill and the fee matters more than speed.",
      "Not when the move is happening now: a resting order does not fill in a run-away market, and the chase stops at `Max chase`.",
      "Not under Hyperliquid's $10 minimum order: an order that small cannot rest.",
    ],
    enable: [
      { text: "Look at the `Order` panel. `Smart Maker` is the first of its order types." },
      { text: "Pick `Buy` or `Sell` and enter the `Size`, in USD or in coins. `More` -> `Advanced settings` also takes a dollar risk or a share of equity." },
      { text: "How hard it tries is one choice: `Passive`, `Normal` or `Urgent`. The rest of the tuning is under `More` -> `Advanced settings`: `Max chase`, `Iceberg slice`, `Anti-Snipe Shield`, `Reduce only` and `Strict Zero-Overfill`." },
      { text: "Press the button under them: it names the side and the size, and the line above it what the order will cost. In Live it sends a real order." },
      { text: "Hotkeys: `Ctrl+Alt+B` buys and `Ctrl+Alt+S` sells with the form's size. Execution hotkeys are off until `Setup -> Risk & Execution -> Execution hotkeys` is on. A hotkey is matched by the physical key." },
      {
        text: "From a script, send an intent with the Trade token to `POST /api/ext/v1/intents` (" + API_ON + "):",
        code: '{"intent": "smart_maker", "client_id": "demo-1", "coin": "BTC", "side": "buy", "size_usd": 50, "max_slippage_bps": 25, "sl_pct": 1.5}',
        lang: "json",
      },
    ],
    notes: [
      "KERF's builder fee (the fee the app's builder code earns, approved once in your wallet) is not charged on your own Smart Maker: you pay the exchange's maker fee alone. A Smart Maker that a bot starts over the API pays 0.5 bps on what its limit orders fill, on standard perps below $25M of 14-day volume.",
      "Paper simulates fills against live market data. Live sends real orders.",
      "Live, an order that fills in the instant before a re-price lands can over-fill by less than one order. `Strict Zero-Overfill` removes that at the cost of two requests and a wait per re-price.",
    ],
    source: [
      "crates/hl-engines/src/maker_chase.rs",
      "crates/hl-core/src/builder.rs",
      "crates/hl-core/src/hip3.rs",
      "crates/kerf/src/ext_intents.rs",
      "ui/src/components/ChasePanel.tsx",
      "ui/src/components/ui.tsx",
      "ui/src/notices.ts",
      "ui/src/hotkeyCatalog.ts",
      "ui/src/setupSearch.ts",
    ],
  },
  {
    id: "chase-exit",
    name: "Chase Exit",
    summary:
      "Chase Exit: closes a position with a resting reduce-only order that follows the touch, instead of a market order. Reduce-only means the order can only shrink the position.",
    pain: [
      "Closing at market pays the taker fee (4.5 bps at the base tier) and crosses the spread.",
      "A limit close placed by hand has to be moved by hand every time the book moves.",
    ],
    how: [
      "It starts a reduce-only Smart Maker on the side that closes: the best ask for a long, the best bid for a short. It can never open or flip a position.",
      "It follows the touch until the size is filled or you cancel it. There is no chase limit unless you give one: the automation API takes `max_slippage_bps` from 1 to 10,000.",
      "It never goes to market. There is no taker fee and no promise of a fill: if the market runs away the order can stay open.",
      "The share (25, 50, 75 or 100 %) is taken from the position at the start. A partial close and what it leaves must each be worth $10 or more. A whole position under $10 is refused: close it at market.",
      "One passive close works on a market at a time. It closes perps only: a spot position is sold with a Smart Maker.",
      "A passive close is your own order and carries no KERF fee. A market close, a stop-loss, a protective close and Flatten all carry no builder code.",
    ],
    when: [
      "Taking profit or cutting size when you can wait for a fill and the market is not running against you.",
      "Not as a stop: if the price runs away the close can sit unfilled. Use an exchange stop, `Chase + IOC` or a market close.",
      "A position worth under $10 cannot rest a maker order. Close it at market.",
    ],
    enable: [
      { text: "Open the `Positions` tab. Each position row has `Close` (the whole position, a reduce-only market close), `Set stop` and `Protect` on the row itself; its three dots hold `25%`, `50%` and `75%`, `BE`, `Chase Exit` with its `+IOC` switch, `Reverse` and `Keep stop`." },
      { text: "Open the three dots on the row and click `Chase Exit`. It takes the share you clicked last, the whole position until you choose another. The dialog shows the size and the estimate. Confirm it, unless 1-click trading is on: then it goes at once." },
      { text: "On the chart, the position line shows `BE`, `25%`, `50%` and `Flip` when the pointer is near it. `25%` and `50%` start a Chase Exit while the `Chart's 25% / 50% buttons` switch behind the row's three dots reads `Chase`." },
      { text: "Hotkeys: `Ctrl+Alt+Q` closes the whole position with a Chase Exit. `Ctrl+Alt+A` and `Ctrl+Alt+D` are the quick 25 % and 50 % closes. Execution hotkeys must be on." },
      { text: "While one works, the row shows `Cancel chase`. Press it to stop the close." },
      {
        text: "From a script: an intent with the Trade token to `POST /api/ext/v1/intents` (" + API_ON + "). Leave out `fraction` to close the whole position.",
        code: '{"intent": "chase_exit", "client_id": "exit-1", "coin": "BTC", "fraction": 0.5}',
        lang: "json",
      },
    ],
    notes: [
      "A passive close can stay unfilled. The position stays open until it fills or you act.",
      "Closing is never held back by the Tilt Guard.",
      "In Paper the fills are simulated.",
    ],
    source: [
      "crates/kerf/src/core_close.rs",
      "crates/kerf/src/core_flatten.rs",
      "crates/kerf/src/ext_intents.rs",
      "ui/src/components/PositionActions.tsx",
      "ui/src/components/PositionQuick.tsx",
      "ui/src/closing.ts",
      "ui/src/quickClose.ts",
      "ui/src/hotkeyCatalog.ts",
    ],
  },
  {
    id: "chase-ioc",
    name: "Chase + IOC",
    summary:
      "Chase + IOC: a Chase Exit with a fallback. If the market runs against the position by a set number of bps, the rest closes with a reduce-only IOC (immediate-or-cancel: it fills what it can at once and drops the rest).",
    pain: [
      "A plain Chase Exit can stay open for good while the price runs away from your position.",
      "Going to market at once pays the taker fee on every close, the quiet ones included.",
    ],
    how: [
      "It starts a reduce-only post-only close like Chase Exit and remembers the touch it started from: the best ask for a long, the best bid for a short.",
      "When the opposite touch has moved against the position by the threshold, the chase stops. The default is 30 bps, the allowed range 2 to 500 bps.",
      "Once the chase is off and its fills are counted, the rest goes out as one reduce-only IOC for what is still open of the asked size. Nothing is closed twice and nothing is opened.",
      "The IOC is priced at most 50 bps through the touch and kept inside Hyperliquid's price corridor (the exchange refuses a price more than 80 % from its reference price).",
      "The IOC pays the taker fee. Cancel all and Flatten all drop a pending escalation, so it never sends its IOC after them.",
    ],
    when: [
      "You prefer the maker fee but want a bounded wait: the position is closed even if the market runs.",
      "Set the threshold wider than the usual noise of the market. A very small value turns the passive close into a market close almost at once.",
    ],
    enable: [
      { text: "In the `Positions` tab open the three dots on the position's row and press `+IOC` next to `Chase Exit` to switch the fallback on. The button then reads `Chase + IOC`." },
      { text: "Set the threshold in the small field that appears next to it (bps, 2 to 500, default 30)." },
      { text: "Press `Chase + IOC`. The dialog button reads `Chase + IOC` with the share, for example `Chase + IOC 100%`. Confirm it, unless 1-click trading is on." },
    ],
    notes: [
      "The fallback is a setting of the page and is off by default.",
      "If the IOC cannot be sent, a Critical alert says so.",
      "Paper simulates fills.",
    ],
    source: [
      "crates/kerf/src/core_close.rs",
      "crates/kerf/src/core.rs",
      "crates/kerf/src/core_v120.rs",
      "ui/src/components/PositionActions.tsx",
      "ui/src/closing.ts",
    ],
  },
  {
    id: "ladder",
    name: "Ladder",
    summary:
      "Scaled Ladder: a grid of 2 to 20 limit orders between two distances from the market, sent in one signed request and pulled with one click.",
    pain: [
      "Catching a wick or building a position with many orders by hand is slow, and each order is a separate request that can fail alone.",
      "A grid placed by hand has no common risk figure: the loss if every level fills and the stop is hit is not known in advance.",
    ],
    how: [
      "2 to 20 orders, each worth at least $10. They sit between two offsets in bps from the best bid or ask (default 10 to 80), or between two prices clicked in the order book.",
      "The whole grid goes out as one order action with one signature. One cancel pulls it.",
      "Size profiles: `Flat`, `Linear` (equal steps from the nearest level to the deepest), `Wick hunter` (deeper level, larger order) and `Front-loaded` (most size near the touch).",
      "Post-only by default: a level the market has already reached is refused. With `Plain limit orders` (GTC) such a level fills as a taker at the taker fee.",
      "`Auto-TP on fill` places a reduce-only limit +X bps from each fill. An exchange stop can rest on Hyperliquid at a price or at a percent distance from the average entry of what has filled.",
      "Sized by `Total size` or by `Max risk`: the grid whose loss at the stop, every level filled and fees included, stays within the dollars you give. Slippage beyond the stop is not included.",
    ],
    when: [
      "Catching wicks, scaling into a position without showing it at the touch, or fading a squeeze on a thin HIP-3 market (a market listed by a builder deployer, not by Hyperliquid's validators).",
      "Not in a trend that runs through every level: you end with the whole size at the worst prices.",
      "Each order must be at least $10, so a small total limits the number of levels.",
    ],
    enable: [
      { text: "In the `Order` panel open `More` and choose `Ladder` (Scaled Ladder). Spot pairs do not offer it." },
      { text: "Pick `Buy ladder` or `Sell ladder`. Enter `Total size` or `Max risk`, `Orders` (2 to 20), and the start and end offsets in bps or two prices." },
      { text: "Open `Advanced execution` for the size profile, `Auto-TP on fill` and `Plain limit orders`. Add the exchange stop in the form." },
      { text: "Check the preview of the grid, then press `Place ladder`. The preview shows the orders, the total and the fees if filled." },
      {
        text: "From a script: an intent with the Trade token to `POST /api/ext/v1/intents` (" + API_ON + "):",
        code: '{"intent": "scaled_ladder", "client_id": "ladder-1", "coin": "BTC", "side": "buy", "size_usd": 600, "levels": 6, "range": {"start_bps": 10, "end_bps": 80}, "distribution": "front_loaded", "sl_pct": 3}',
        lang: "json",
      },
    ],
    notes: [
      "Paper simulates fills. Live sends real orders.",
      "While a ladder works, drag the ladder's start and end lines on the chart to move what is not filled: the open levels are pulled and laid out again between the new ends.",
    ],
    source: [
      "crates/hl-engines/src/ladder.rs",
      "crates/kerf/src/ext_intents.rs",
      "ui/src/components/LadderPanel.tsx",
      "ui/src/ladder.ts",
    ],
  },
  {
    id: "twap",
    name: "TWAP (Passive TWAP)",
    summary:
      "Passive TWAP: works a size over a set time in slices of post-only orders. TWAP means time-weighted average price: equal slices at equal intervals.",
    pain: [
      "A large market order moves the price. Hyperliquid's own TWAP sends a market order every 30 seconds.",
      "Both pay the taker fee on the whole size.",
    ],
    how: [
      "The duration (1 minute to 24 hours) is cut into equal windows, at most 720 slices. By default each window is two minutes.",
      "At the start of each window one slice is released and quoted post-only: one tick inside the spread when there is room, at the best price when there is not. What a slice leaves unfilled is worked with the next slices. What is left when the time is up is taken with IOC orders, never beyond the Price Guard.",
      "`Randomize` moves release times by up to +-20 % of a window and slice sizes by up to +-15 %. The slices still add up to the total.",
      "Slices average at least $12.50, so a small size gets fewer, longer slices. The total is fixed in contracts at the start, so the dollars traded move with the price.",
      "`Price Guard` (the highest price to buy at, the lowest to sell at), `Max spread guard` and stale market data stop the clock and the releases. The schedule then ends later. Nothing is released in a burst afterwards.",
      "`Strict schedule` takes what the schedule is behind by 80 % into each window. It uses up to 3 IOC orders, each at most 10 bps through the touch, never beyond the Price Guard. `Never take` leaves the rest unfilled. Both are options, off by default.",
    ],
    when: [
      "A size too large for one order on a thin book, when you can spend minutes or hours and want to stay a maker.",
      "Not when you must be filled by a time or at a price: with `Never take`, or beyond the Price Guard, a part can stay unfilled.",
      "Each slice must stay above the $10 minimum, so a tiny size gets few slices.",
    ],
    enable: [
      { text: "In the `Order` panel choose `TWAP` (Passive TWAP). Spot pairs do not offer it." },
      { text: "Pick the side, enter `Size` in USD and the `Duration` (a preset or minutes)." },
      { text: "In `Advanced execution` set `Slice interval`, `Max spread guard`, `Randomize`, the `Price Guard` and the `Slice completion mode`: `Carry, take the rest at the end`, `Never take` or `Strict schedule`. `Adaptive Slice` is off by default." },
      { text: "Press `Start TWAP`: the button names the side and the size. The card shows the saving against taking every slice at its start as `vs Native HL TWAP`." },
      {
        text: "From a script: `POST /api/ext/v1/tasks/twap` with the Trade token (" + API_ON + "). The answer lists the planned slices.",
        code: '{"coin": "BTC", "side": "buy", "usd": 2000, "duration_min": 30, "mode": "catch_up", "source": "my-bot"}',
        lang: "json",
      },
    ],
    notes: [
      "The estimate in the form assumes passive fills at the touch. What was really saved shows on the card.",
      "A TWAP started as an intent is stopped with `DELETE /api/ext/v1/intents/{id}`. `POST /api/ext/v1/emergency/cancel-all` stops every engine. Exchange stops stay.",
      "The clock never advances by more than a second per tick, so a machine that slept does not release the slices it missed all at once.",
    ],
    source: [
      "crates/hl-engines/src/passive_twap.rs",
      "crates/hl-engines/src/smart_router.rs",
      "crates/kerf/src/ext_api.rs",
      "crates/kerf/src/ext_intents.rs",
      "ui/src/components/TwapPanel.tsx",
      "docs/extensions.md",
    ],
  },
  {
    id: "breakout",
    name: "Breakout",
    summary:
      "Breakout Entry: one capped order that goes out when the price crosses a level. Nothing rests on the exchange before the cross, unless you choose the exchange trigger.",
    pain: [
      "Watching a level by hand means missing the cross or buying a spike at any price.",
      "A market order sent at the cross takes whatever the book offers, a gap far past the level included.",
    ],
    how: [
      "A perp is watched on Hyperliquid's mark price, the one its own triggers use. A spot pair has no mark and is watched on the book mid. A level the price already sits at or beyond is refused.",
      "With the local trigger (`This desk`, the default) the cross counts when two readings in a row are beyond the level, at least 300 ms apart. A reading back on the start side, or 5 s without one, restarts the count.",
      "At the cross KERF sends one order, never priced from the market of the moment. It is an `IOC` or a `Resting limit`. Its limit price is the level plus or minus the `Slippage cap` (20 bps by default, 1 to 500). A resting limit cancels its rest after `Rest time` (60 s by default, 1 s to 24 h).",
      "If the price gapped past the cap the order still goes out at the capped price and takes only what is offered within it. The entry sends one order, whatever the answer.",
      "`On Hyperliquid` (perps with the `IOC` style only) places a stop-entry on the exchange at once. It fires on the exchange's own mark even while KERF is closed. The exchange stop for the fills is attached by KERF, so only while it runs.",
      "Size is `Size` in USD at the level or `Max risk`. An exchange stop and take-profit are armed on what fills. At most 16 entries wait at once.",
    ],
    when: [
      "Entering a market when it breaks a level you chose, without watching the screen.",
      "With `This desk` the desk has to stay open: a closed desk never fires the entry. Use `On Hyperliquid` if the order must fire with KERF closed.",
      "Not for a level you want to buy at any price: the cap means a gap through the level can end unfilled.",
    ],
    enable: [
      { text: "In the `Order` panel open `More` and choose `Breakout` (Breakout Entry)." },
      { text: "Pick `Buy / Long` or `Sell / Short` and enter the `Trigger level`. A buy fires when the price crosses the level going up, a sell going down." },
      { text: "Choose the trigger (`This desk` or `On Hyperliquid`), the size (`Size` or `Max risk`), the style (`IOC` or `Resting limit`) and the `Slippage cap`." },
      { text: "Optional: `Expiry` in minutes, an exchange stop and take-profit, and `Auto-BE / trailing on the fill`." },
      { text: "Press `Arm breakout`. The waiting level shows on the candle chart as a dash-dot line that can be dragged." },
    ],
    notes: [
      "A resting exchange trigger is not moved when you drag the line. Cancel it and arm a new one.",
      "The automation API has no Breakout route.",
      "Paper simulates fills.",
    ],
    source: [
      "crates/hl-engines/src/breakout.rs",
      "crates/kerf/src/core_entry.rs",
      "ui/src/components/EntryPanel.tsx",
      "ui/src/components/ChasePanel.tsx",
    ],
  },
  {
    id: "iceberg",
    name: "Iceberg",
    summary: "Iceberg: one large order of which the book shows one slice at a time, all at the same price.",
    pain: [
      "A large resting order shows its whole size and tells the market what you are doing.",
      "Splitting it by hand into slices that refill without ever resting more than the total is slow and easy to get wrong.",
    ],
    how: [
      "All slices rest at one price: the `Price` you give, put on the tick grid (a buy rounds down, a sell up). `Total` is the whole size in coins and `Visible` the slice shown at a time.",
      "`Size variation` changes each slice by up to 50 % so the refills show no pattern.",
      "The next slice goes out only when the one before is settled: filled in full, or ended with a final status from the exchange. What filled never exceeds the total.",
      "A remainder worth under the $10 minimum is folded into the slice before it.",
      "A `Post-only` slice that the market has crossed is refused by the exchange and tried again every second until it rests. Any other refusal ends the iceberg. A `Plain limit` slice at or through the market fills as a taker.",
      "At most 16 work at once. Cancel all, Flatten all and Stop All stop an iceberg. After a restart one that was working comes back stopped, with what it had filled.",
    ],
    when: [
      "Working a large size at a price you choose when you want the book to show a small slice.",
      "Not when the order should follow the touch: an Iceberg rests at one price. Use a Smart Maker with `Iceberg slice` for that.",
      "Slices fill only when the market comes to the price, so it is not a way to close fast.",
    ],
    enable: [
      { text: "In the `Order` panel open `More` and choose `Iceberg`." },
      { text: "Pick the side, then enter `Price`, `Total` and `Visible`, and `Size variation` if you want one." },
      { text: "Choose `Post-only` or `Plain limit`. `Reduce only` is available on perps." },
      { text: "Press `Start iceberg`." },
    ],
    notes: ["The automation API has no Iceberg route.", "Paper simulates fills."],
    source: [
      "crates/hl-engines/src/iceberg.rs",
      "crates/kerf/src/core_iceberg.rs",
      "ui/src/components/IcebergPanel.tsx",
    ],
  },
  {
    id: "anti-snipe-shield",
    name: "Anti-Snipe Shield",
    summary:
      "Anti-Snipe Shield: pulls resting maker orders back when the flow turns against them. Sniping means being filled at a stale price just before the market moves.",
    pain: [
      "A resting maker order is often filled just before the market moves through it, in particular when a bigger venue such as Binance or Coinbase moves first.",
      "The fill then sits at a loss at once. That loss is adverse selection: the price moving against a fill just after it.",
    ],
    how: [
      "Two parts share the name. One is a switch, `Anti-Snipe Shield`, on the forms of Smart Maker and Pairs (on by default) and TWAP (off by default), that watches the order's own book. The other is a set of rules that watch the quotes of leading venues.",
      "Per order, on every book or oracle update, the shield looks for three signals. The depth on the order's side falls 70 % below its recent maximum within 500 ms. The other side reaches 5 times that depth. The oracle price moves 3 bps against the order. On any of them the order steps back 2 ticks for 1 s, then returns to the best price.",
      "Rule presets in `Setup -> Risk & Execution -> Anti-Snipe Shield`, all off. `BTC shock (Binance)` (15 bps in 2 s) and `ETH shock (Binance)` (20 bps in 2 s) cancel the resting makers on every market and hold the Smart Maker for 10 s. `Coinbase lead (BTC)` (12 bps in 1.5 s) holds it for 5 s.",
      "The rules read public quotes: Binance's futures `bookTicker` at `fstream.binance.com` (with `stream.binance.com` as the fallback) and Coinbase at `ws-feed.exchange.coinbase.com`. A rule of your own can also read Bybit or OKX. They need `Enable Read-Only Market Feeds`, off by default.",
      "Stops, take-profits, reduce-only orders and positions are never touched. The hold ends by itself, after 1 to 300 s.",
      "The `Shield` chip of the order form says the state in one word: `Shield BOOK ONLY`, `Shield OFF`, `Shield PAUSED`, `Shield DRY (alerts only)`, `Shield DEGRADED (fallback)`, `Shield DEGRADED (feed down)` or `Shield ON`. `Shield ON` needs direct live feeds, a rule on, nothing paused and the rule armed for live.",
    ],
    when: [
      "A desk that quotes maker orders on BTC, ETH or the markets that follow them, on a machine with a fast link to the exchange.",
      "It protects the resting order. It does not close anything and it is not a stop.",
      "A slow link is said: `High RTT` shows when the median exchange acknowledgement is 600 ms or more, or five pings in a row are. It warns and blocks nothing.",
    ],
    enable: [
      { text: "Per order: leave `Anti-Snipe Shield` on in `More` -> `Advanced settings` of the Smart Maker, or switch it on in the `Advanced execution` row of the TWAP. It needs no feeds." },
      { text: "For the rule presets: `Setup -> Feeds & MCP`, switch `Enable Read-Only Market Feeds` and accept the short consent. The flag does the same:", code: "kerf run --allow-reference-feeds", lang: "sh" },
      { text: "Then `Setup -> Risk & Execution -> Anti-Snipe Shield`: switch a preset on. All are off until then." },
      { text: "On a Live desk also switch `Armed for a live desk`. Without it the rules only alert what they would have done, and the chip says `Shield DRY (alerts only)`." },
      { text: "A click on the chip opens this block. While the rules are paused (by Cancel all, Flatten all, a rule or you) it reads `Shield PAUSED` with a `Resume` button." },
    ],
    notes: [
      "With the feeds off the rules never fire, and the chip says `Shield BOOK ONLY`.",
      "If Binance's futures stream refuses the region, KERF reads the spot stream instead and the chip says `Shield DEGRADED (fallback)`.",
      "A reaction in milliseconds on the desk is not a promise about where an order stands on the exchange's book.",
      "A retreat costs queue position, never a taker fee. 3 s after each retreat the shield records how far the price moved, so the session shows which retreats were real.",
    ],
    source: [
      "crates/hl-engines/src/maker_chase.rs",
      "crates/hl-engines/src/shield.rs",
      "crates/hl-engines/src/ref_move.rs",
      "crates/hl-core/src/reference.rs",
      "crates/kerf/src/core_v120.rs",
      "ui/src/snipePresets.ts",
      "ui/src/components/ShieldChip.tsx",
      "ui/src/components/setup/AntiSnipeBlock.tsx",
      "ui/src/rules.ts",
    ],
  },
  {
    id: "live-rr-box",
    name: "Live R:R Box",
    summary:
      "Live R:R Box: a risk-to-reward box drawn on the chart that sizes the order from the loss you accept and sends it with its stop and targets. R:R is reward divided by risk.",
    pain: [
      "Sizing a trade from a stop distance by hand, with fees and the slippage of the stop, is slow and often wrong.",
      "An entry placed first and a stop added later leaves a gap with no stop.",
    ],
    how: [
      "Draw it with `Draw` -> `Long R:R box`: press at the entry and drag to the stop (a stop above makes a short). A click makes a box sized from the candles. `Short R:R box` draws a short one.",
      "`Risk` is set in dollars (`$`) or in percent of equity (`% eq`). A new box starts at $50. On a small account where that is more than 5 % of the equity, it starts at about 1 % of equity (up to 5 %, so that the order reaches $12) until you type a risk of your own.",
      "The plan asks the engine every 2.5 s while the box stands, and again at the press. It gives the size, the notional and the margin. `Est. Max Loss` is the loss if the stop fills, with entry and exit fees and a 5 bps slippage buffer on the stop's exit. Each target shows its reward.",
      "Up to 4 targets (`+ target`), each closing a share of the position. What no target closes stays under the stop.",
      "`Execute` sends a Smart Maker at the touch, or a level entry when the entry is away from the touch. The exchange stop and the take-profit ladder rest on Hyperliquid from the first fill.",
      "Every guard of the order forms applies. A hard Tilt Guard lock, stale data, a lost link and an order under the $10 minimum refuse it. A spot pair or a replaying chart gets a drawing only.",
    ],
    when: [
      "You decide on the chart where the stop and the targets are and want the size to follow from the risk you accept.",
      "Not on spot pairs (no exchange stop, no risk sizing) and not in Bar Replay, which has its own R:R tool.",
      "When the size would need more margin than is free, the panel says so and `Execute` stays off.",
    ],
    enable: [
      { text: "On the chart open `Draw` and choose `Long R:R box`, or press `Alt+B`." },
      { text: "Press at the entry and drag to the stop, or click for a default box. Drag its handles, or type `Entry`, `Stop` and `TP1` in the panel under the chart." },
      { text: "Set `Risk` in `$` or `% eq`. Check the size, the margin and `Est. Max Loss` in the panel." },
      { text: "Press `Execute`, which names the side and the market. In Paper it sends at once. In Live the numbers are shown first, unless 1-click trading is on." },
    ],
    notes: [
      "The confirmation says that the stop and the targets keep protecting the position when KERF is closed.",
      "A stop fills at the market. A fill beyond the 5 bps buffer costs more than `Est. Max Loss` says.",
    ],
    source: [
      "ui/src/components/RiskBoxPanel.tsx",
      "ui/src/components/RiskExecute.tsx",
      "ui/src/riskBox.ts",
      "ui/src/drawings.ts",
      "ui/src/hotkeyCatalog.ts",
      "crates/kerf/src/core_plan.rs",
      "crates/hl-engines/src/risk.rs",
    ],
  },
  {
    id: "be",
    name: "BE (move the stop to breakeven)",
    summary:
      "BE: moves the exchange stop of a position in profit to breakeven, the entry price plus the round-trip fees, so that a stop-out costs about nothing.",
    pain: [
      "A stop placed at the entry price still loses the fees of the round trip.",
      "Working the price out by hand, with the account's real fee rate and the funding paid, is slow while the market moves.",
    ],
    how: [
      "The stop price for a long is entry x (1 + entry fee) / (1 - exit fee), mirrored for a short, rounded to the tick toward profit.",
      "The way out is the stop's market order: the account's own taker rate for the market, and no KERF fee (a stop carries no builder code). The way in is what this session's opening fills really paid. A position from before the session is given the taker fee, and the preview says so.",
      "Funding the position has paid since it opened is added to the cost. Funding received lowers it, never below zero.",
      "It is refused unless the mark is already beyond the stop price: a stop on the wrong side would close the position at once. The message gives the breakeven price and the mark.",
      "An existing exchange stop moves to the new price and keeps its take-profit. Without one, a stop is placed.",
      "`Auto-BE` does the same once by itself: it moves the stop when the position is in profit by a trigger you set, or when the first take-profit fills.",
    ],
    when: [
      "After the trade has moved your way and you want to take the loss off the table.",
      "Not too early: a stop just above the entry is often hit by ordinary noise.",
      "The position must be in profit by more than the round-trip fees. Before that the button says why it is off.",
    ],
    enable: [
      { text: "Open the `Positions` tab and press `BE` behind the three dots of the position's row. On the chart the position line shows `BE`, `25%`, `50%` and `Flip` when the pointer is near it." },
      { text: "Hover `BE` first to see the price and the fees it is made of. The toast after the click gives the stop price and the fee buffer in bps." },
      { text: "Hotkey: `Ctrl+Alt+E` (`Move Stop to Breakeven`). Execution hotkeys must be on." },
      { text: "Automatic: in the `Protect` popover choose `Auto-BE` and set its trigger. Its starting values are in `Setup -> Risk & Execution -> Breakeven stop`." },
    ],
    notes: [
      "The stop rests on Hyperliquid, so it keeps protecting the position when KERF is closed.",
      "The stop closes with a market order. A gap can fill it beyond the trigger. The `Stop overrun` figure of the audit measures that.",
    ],
    source: [
      "crates/kerf/src/core_breakeven.rs",
      "crates/kerf/src/core.rs",
      "crates/hl-engines/src/bracket.rs",
      "ui/src/components/BottomPanel.tsx",
      "ui/src/components/PositionQuick.tsx",
      "ui/src/hotkeyCatalog.ts",
      "ui/src/setupSearch.ts",
    ],
  },
  {
    id: "cash-and-carry",
    name: "Cash & Carry",
    summary:
      "Cash & Carry: buys a spot token and shorts the same quantity of its perp, so the price risk cancels and the position collects the perp's funding while it is positive. Funding is an hourly payment between longs and shorts.",
    pain: [
      "Earning funding means holding a hedged pair, and two legs on two markets are hard to open without being exposed in between.",
      "Closing only the perp leg leaves a naked spot long.",
    ],
    how: [
      "Leg A is the spot pair and leg B its perp (same token, prices within 5 %). It always buys spot and shorts the perp.",
      "The spot is bought passively with a Smart Maker. Whenever some of it fills, the same base quantity of the perp is shorted at once with an IOC. Both legs are sized on the coarser of the two lot grids.",
      "Hyperliquid has no multi-leg order, so the risk is bounded, not atomic: at most one fill plus a crumb under $10 is unhedged, and the card shows the unhedged dollars.",
      "If the perp hedge is refused for good, the carry stops, sells its spot back and ends as `reverted`. If the spot cannot be sold back, the pair fails and says how many dollars are left unhedged.",
      "`Unwind Carry` closes the perp short first, then sells the spot as it is covered. `Maker close` buys the short back as a taker and works the spot passively, with a taker fallback after 20 s. `Taker close` uses IOC orders on both legs.",
      "`Funding Guard: auto-unwind on a funding flip` is off by default. Switched on, it unwinds when the net funding stays below `Min net APR` for the whole `Sustain` time (8 h by default, 1 to 1,440 min).",
    ],
    when: [
      "Slow funding and basis collection over hours and days. The preview shows how many hours of funding pay for the round trip.",
      "Not a race against bots co-located with the validators: a passive first leg carries legging risk on fast moves.",
      "Not when funding is negative: the short then pays instead of collecting.",
    ],
    enable: [
      { text: "Switch on `Setup -> Workspace -> Experimental / Labs modules`. Pairs / Spread, with Cash & Carry, is a Labs module and is off by default." },
      { text: "Open the `Pairs / Spread` panel (`Panels` in the bar), choose `Spot-Perp Carry` and pick the spot market under `Spot · maker`. The perp is the linked one." },
      { text: "Enter `Size per leg` in USD. The preview under it shows what it buys, the margin, the basis, the funding and the costs." },
      { text: "Choose `Close mode` (`Maker close` or `Taker close`). Optional: the `Funding Guard` in `Execution tuning`." },
      { text: "Press `Open carry`. `Unwind Carry` on its card closes it." },
    ],
    notes: [
      "Spot has no shorts and no reduce-only orders. A carry never sells more spot than it holds. A spot buy pays its fee in the token bought, so the pair holds slightly less than it bought.",
      "Flatten all sells a carry's spot leg together with its perp (`Unwind spot carry legs`, on by default). Spot you hold outside a pair is never sold.",
      "A spot buy pays no builder fee.",
    ],
    source: [
      "crates/hl-engines/src/pairs_engine.rs",
      "crates/kerf/src/core_flatten.rs",
      "crates/kerf/src/core_spot.rs",
      "crates/kerf/src/core.rs",
      "ui/src/components/PairsPanel.tsx",
      "ui/src/components/LeggingRisk.tsx",
      "ui/src/carry.ts",
      "ui/src/notices.ts",
      "ui/src/labs.ts",
    ],
  },
  {
    id: "post-trade-tca",
    name: "Post-Trade TCA",
    summary:
      "Post-Trade TCA: the Execution Leak Audit. TCA means transaction cost analysis: it says where a range of your own fills lost money to execution.",
    pain: [
      "Your P&L mixes the market's move with the cost of how you traded. You cannot tell whether fees, fills or stops cost you.",
      "Without the audit every execution setting is a guess.",
    ],
    how: [
      "It reads the Execution Journal: fills with their fee, builder fee, the mid when their order was sent and markouts at +1 s, +5 s and +30 s, and the funding payments. For taker orders it keeps the price they were sent at, for stops their trigger price. The file is `kerf-journal-<network>-<account>.jsonl` next to the config, at most 8 MiB plus one older file.",
      "Four cards: `Maker vs taker fees`, `Adverse selection`, `Funding impact` and `Slippage & stop overrun`. `Main leak` marks the biggest cost among them. A zero or a gain is never a leak.",
      "Adverse selection: after a maker fill the mid price is read again 5 s and 30 s later. If it moved against the fill, that move times the size is the cost. Only fills with a known later price count.",
      "Slippage: a taker fill's price against the mid at the moment the order was sent. Stop overrun: how far the fill of a fired stop landed beyond its trigger price.",
      "A number the journal cannot give shows as a dash, with `Not recorded` in its tip, never as a made-up zero. For the session, `Saved by maker fills` is the same figure as `Fee savings` in Desk Health.",
    ],
    when: [
      "After a session, or after you change an execution setting, to see what changed in the costs.",
      "With no fills in the range the panel says so.",
      "It audits fills you made. To test settings you did not trade, use L2 Replay.",
    ],
    enable: [
      { text: "The short answer is Review (F3) -> `Costs`: what trading cost you, in dollars and bps, and where the cost went. The full audit is in the `Results` panel (`Panels` -> `Results`, or `Alt+A`)." },
      { text: "Pick the range: `Session`, `7D`, `30D` or `All`." },
      { text: "Unfold `Execution Leak Audit (TCA)`. The tiles are `Fees paid`, `Slippage vs arrival`, `Markout 30 s`, `Maker share`, `Funding` and `Stop overrun`." },
      { text: "`How these numbers are computed` opens the definitions." },
    ],
    notes: [
      "Nothing is sent anywhere: the audit is read from the local journal.",
      "Paper fills go to a journal of their own, `kerf-journal-<network>-paper-<account>.jsonl`, and are never mixed with live fills.",
    ],
    source: [
      "crates/kerf/src/tca.rs",
      "crates/kerf/src/journal.rs",
      "ui/src/components/TcaPanel.tsx",
      "ui/src/tca.ts",
      "ui/src/journal.ts",
      "ui/src/components/header/DeskHealth.tsx",
    ],
  },
  {
    id: "l2-replay",
    name: "L2 Replay (Replay Lab)",
    summary:
      "L2 Replay Lab: records the real order book and trades of one market, then replays your limit-order settings on that recording. L2 means the book by price level.",
    pain: [
      "A limit-order setting such as the offset, the shield or the latency can only be judged on real queues and real trades, and a live test costs money.",
      "A backtest on candles has no queue and no book, so it says nothing about the fills of a resting order.",
    ],
    how: [
      "Record writes every book and best-price update the desk receives for one market, and every trade, into a `.kl2` file in `recordings/` next to the config. Public market data only: no account, no key. A recording lasts 1 to 240 minutes and is capped at 256 MiB, the folder at 2 GiB.",
      "Replay is deterministic: no clock, no network, no randomness. The same file and settings give the same numbers. What trades is the desk's real Smart Maker or a plain post-only order joining the best price.",
      "An order joining a level stands behind the size shown there. Trades at that price eat the queue ahead of it first. A trade or a book move through your price fills no more than the size that came through.",
      "Size that leaves a level without a trade counts as a cancellation. A model splits it between ahead of and behind your order: `Prop.` (proportional, the default), `Pess.` (all behind you) or `Opt.` (all ahead, for comparison only).",
      "Latency (one way, 50 ms by default) delays every order, modify, cancel, answer and fill, so a cancel can lose the race to a fill. `Compare 0 / 50 / 200 ms` runs the same tape three times.",
      "The report gives the fill rate, the net P&L after maker and builder fees marked to the last mid, and the maximum drawdown. It also gives the +5 s and +30 s markouts, the requotes, the post-only rejects and the lost cancel races.",
    ],
    when: [
      "Comparing settings (offset, shield, latency, size) on the same tape before you trade them.",
      "Not a forecast: it is an L2 approximation, not L3 FIFO matching. Your place in the queue is estimated, and the real adverse selection may be higher than shown.",
      "The recording has no oracle, so the shield's oracle signal is not replayed.",
    ],
    enable: [
      { text: "Open Review (F3) -> `Replay`." },
      { text: "Under `Record a market` choose the market and the minutes and press `Record`. A stopped recording keeps what was recorded. In a terminal:", code: "kerf record --coin BTC --minutes 30", lang: "sh" },
      { text: "Choose the recording, the side and the `Size`, and press `Run replay`. `More settings` holds the strategy (`Smart Maker` or `Join best`), the offset, the latency, the `Queue` model and the `Fee` tier. In a terminal:", code: "kerf replay <recording> --latency-ms 50 --size-usd 100 --cancel-model proportional", lang: "sh" },
    ],
    notes: [
      "A result whose settings were changed after its run is marked as stale until the settings are put back or the replay is run again.",
      "`Size filled` is an L2 estimate, not L3 precision.",
      "The replay talks to nobody and sends no order.",
    ],
    source: [
      "crates/hl-engines/src/l2lab.rs",
      "crates/kerf/src/l2cli.rs",
      "crates/kerf/src/l2rec.rs",
      "crates/kerf/src/l2fmt.rs",
      "ui/src/components/ReplayLab.tsx",
      "ui/src/labs.ts",
    ],
  },
  {
    id: "xray-tape",
    name: "X-Ray Tape",
    summary:
      "X-Ray Tape: the large taker orders of the followed markets, one line each, with the account behind the order and what that account did with its position.",
    pain: [
      "A large print on the tape gives size and price. It does not say whether the order opens a position, adds to one, closes one or is a liquidation.",
      "Large accounts and their liquidation levels are public on Hyperliquid, but reading them by hand costs time and requests.",
    ],
    how: [
      "Hyperliquid's public `trades` stream names both accounts of every print. X-Ray groups the prints of one taker order and reads the taker's position through `clearinghouseState` (public, no key).",
      "It compares the position before and after and labels the order: it opened, added to or closed a long or a short, flipped the position, or was a liquidation. Until the account has been read again the label is an estimate (`est.`, a dashed badge).",
      "Defaults: an order of $100,000 or more is looked into, and an account with a position of $500,000 or more is followed as a whale. Both can be lowered in `Settings`, to $1,000 and $10,000.",
      "The reads share Hyperliquid's per-IP budget of 1,200 weight a minute with your trading. The scanner has a budget of its own: 200 a minute by default (40 to 240), each read counted at 20. After an HTTP 429 it pauses 30 s, doubling to at most 10 min. Trading never waits for the scanner.",
      "It scans BTC, ETH and HYPE by default (up to 6 `Scan markets`) and follows the market you select. A watched wallet or vault is read every minute. X-Ray draws liquidation zones from the positions it read.",
      "`Mirror` and `Fade` on a row fill the Smart Maker form. The side is the order's own, or the other one. The size comes from `Risk $` (25 by default) and `Stop %` (0.6 by default), with the exchange stop on. While 1-click trading is on they start the order at once.",
    ],
    when: [
      "Seeing who is behind a move and whether size is entering or leaving.",
      "Treat it as context, not as a signal: it shows only the accounts X-Ray read, not the whole market.",
      "`Mirror` and `Fade` size from your own risk figure, not from the size of the other account.",
    ],
    enable: [
      { text: "Add the X-Ray panel: `Panels` -> `X-Ray Tape`. The Orderflow layout has it beside the DOM." },
      { text: "`Tape` lists the large orders. The filters are `All`, `Opens`, `Closes` and `Flip/Liq`, the `Whales` chip and a size of your own. A click on a row opens the account's dossier." },
      { text: "`Wallets` lists the wallets and vaults you watch (`Watch`) and the large accounts it found. `Settings` holds the switch `Scan the large orders`, `Min print $`, `Min position $`, `Budget`, `Scan markets` and the `Risk $` and `Stop %` of Mirror and Fade." },
      { text: "Hover a row and press `Mirror` or `Fade`. Without 1-click trading the form is filled and the focus is on its start button." },
    ],
    notes: [
      "X-Ray reads Hyperliquid's public API only. Nothing about your own account leaves the desk with it.",
      "A read that fails for another reason than the budget is tried again after 30 s, at most twice in a row.",
    ],
    source: [
      "crates/hl-engines/src/xray.rs",
      "crates/kerf/src/core_xray.rs",
      "ui/src/components/XrayPanel.tsx",
      "ui/src/components/MarketPanel.tsx",
      "ui/src/xray.ts",
      "ui/src/xrayActions.ts",
    ],
  },
  {
    id: "flatten-all",
    name: "Flatten all",
    summary:
      "Flatten all: the emergency close. It cancels the resting orders, then closes every perp position with reduce-only IOC orders (they fill what they can at once and can only shrink a position). The exchange stops and take-profits of a position stay until it is closed and go with it.",
    pain: [
      "In a crash you have seconds. Closing positions one by one, with orders still resting and bots still sending, leaves exposure open.",
      "A close sent at any price into a thin book can fill far from the market, and a close priced outside Hyperliquid's price corridor is refused whole.",
    ],
    how: [
      "Step 1: Cancel all at once. It starts a new panic epoch (a counter that only grows), so an order that a bot or the copier decided before the press never opens what the press removed. It also puts the bots on Pause bots (the automation API, and the queue of agent proposals on a desk where an agent may propose). Then every position is closed with reduce-only IOC orders.",
      "Each IOC is priced inside the `Flatten Slippage Cap`. It is measured from the touch at the first round and never moved later. The default is 3 % (`Capped IOC`, two rounds with the same cap). `Escalating IOC` uses rounds of 2 %, 5 % and 10 %. The cap can be 0.1 to 10 %.",
      "Every IOC is also kept inside Hyperliquid's price corridor: the exchange refuses a price more than 80 % from its reference price. A price outside it is sent at the edge instead, with the same size.",
      "Step 2: if a thin book leaves a position, a red `Residual position remains` alert shows its size and one button, `Force flatten`, with a cap of 10 %. A leftover under $10 is named as dust. Nothing is sold through a cap you did not choose, and nothing is left open silently.",
      "The closes go out without a builder code: 0 builder fee. Spot that is not a leg of a KERF Cash & Carry pair is never sold. The spot leg of a carry is sold with its perp (`Unwind spot carry legs`, on by default).",
      "The desk reads the account dex by dex. A dex that could not be read within 20 s ends the run as unverified, naming the dex: a position there is unknown, not closed. If a close was sent and the account could not be read after it, the alert says `FLATTEN ALL unverified` too, until the account is read.",
    ],
    when: [
      "You want out of everything now: a crash, a lost thesis, a connection you do not trust.",
      "Not to exit one market. Use `Close` or `Chase Exit` on that position, or Cancel all to leave positions alone.",
      "Expect slippage. The cap limits it and can leave a residual instead of selling through it.",
    ],
    enable: [
      { text: "In the top bar press `Flatten all`. The first click asks again (`Confirm flatten?`). With a Cash & Carry open it opens a dialog with the checkbox `Unwind spot carry legs`." },
      { text: "Hotkey: `Ctrl+Shift+F` opens the confirmation. `Setup -> Risk & Execution -> Instant Flatten (no confirm)` makes the key flatten at once. The button on the screen always asks." },
      { text: "`Cancel all` (`Ctrl+Shift+X`) cancels resting orders, stops the engines and pauses your bots. Positions and exchange stops stay." },
      { text: "Set the cap in `Setup -> Risk & Execution -> Flatten Slippage Cap`: `Capped IOC (safe)` or `Escalating IOC: 2% -> 5% -> 10%`." },
      {
        text: "From a script: `POST /api/ext/v1/emergency/flatten-all` with the Trade token (" + API_ON + "):",
        code: [
          '# TRADE_TOKEN_FILE is the "Trade token file" path that the start banner prints',
          'curl -s -X POST -H "Authorization: Bearer $(cat "$TRADE_TOKEN_FILE")" http://127.0.0.1:8787/api/ext/v1/emergency/flatten-all',
        ].join("\n"),
        lang: "sh",
      },
    ],
    notes: [
      "Engines stop and the Anti-Snipe Shield pauses until you resume it.",
      "Paper closes against simulated fills.",
    ],
    source: [
      "crates/kerf/src/core_flatten.rs",
      "crates/kerf/src/core_panic.rs",
      "crates/kerf/src/core_v120.rs",
      "crates/kerf/src/core_v121.rs",
      "crates/kerf/src/ext_api.rs",
      "ui/src/components/RiskControls.tsx",
      "ui/src/components/setup/FlattenBlock.tsx",
      "ui/src/components/ResidualAlert.tsx",
      "ui/src/hotkeyCatalog.ts",
    ],
  },
  {
    id: "multi-account",
    name: "Multi-Account",
    summary:
      "Multi-Account Desk: one desk per account in one process, with copy trading from a leader account to follower accounts under one shared daily loss limit.",
    pain: [
      "Running several accounts means several windows and several kill switches. A bad day on one account goes on while you watch another.",
      "Copying trades between accounts by hand is late and different every time.",
    ],
    how: [
      "Each saved account gets its own desk: its own engines, exchange stops, dead man's switch and journal. A desk you switch away from keeps running in the background when it has work to finish or takes part in the copy. At most 3 desks run at once (8 before v1.2.2): each desk holds three WebSocket connections and Hyperliquid allows an IP address 10.",
      "A leader's fills, not its positions, are mirrored on its followers: the settings list up to 7, and 2 copy at once, because a follower that copies needs a desk of its own. A follower sizes by a multiplier (`0.5x`, `1x`, `2x` or your own, 0.01 to 10) or by its equity over the leader's (`Equity`), and clips to its own `Cap / trade $` and `Max pos. $`. An order under $10 is skipped and the log says so.",
      "Each copied order is an IOC within a slippage cap of the touch (30 bps by default). `Copy Stagger` spaces the copies by up to 100 ms. Empty means automatic: 25 ms from 3 enabled followers on (with 2 copying at once, as in v1.2.2, the automatic gap does not come into play; a value you set does).",
      "One follower's refusal or absence changes nothing for the others. A follower whose equity falls by more than its own loss limit since the start leaves the copy.",
      "The group shares one daily loss limit, counted from the start of the UTC day over all accounts (realized after fees plus unrealized). At the limit copying stops, every account cancels its orders and, if you left the switch on, flattens.",
      "`Flatten all accounts` does the same on request. Copying is off at every start. In Live a follower can be armed only when its own agent key is verified.",
    ],
    when: [
      "A master account with sub-accounts, or several accounts of your own, with one risk contour.",
      "Not a way to follow other people's wallets: followers copy a leader desk of yours on this machine.",
      "Followers copying into a thin book move the price against each other. Every account run from this machine shares one IP address's request limit.",
    ],
    enable: [
      { text: "Save two or more accounts in `Setup -> Account & Mode` (`Saved accounts and sub-accounts`, under `All settings`). The `Desks` tab shows only with two or more saved accounts." },
      { text: "In `Desks`, `Show` brings a desk to the screen. `Stop` stops a background desk's engines. Positions and exchange stops stay." },
      { text: "Under the list, in the copy block: choose the `Leader`, press `Add follower`, set `Sizing`, `Multiplier`, `Cap / trade $` and `Max pos. $` for each, and the `Group daily loss limit $`." },
      { text: "`Flatten every account at the limit` is on by default: at the limit the accounts are closed. Switch it off if you want their orders canceled only. Then press `Start copying` and confirm." },
    ],
    notes: [
      "A desk in the background can trade Live. Desk Health says `A desk in the background trades Live`.",
      "The `Flatten all accounts` button needs two clicks: the first arms it for three seconds.",
    ],
    source: [
      "crates/kerf/src/desks.rs",
      "crates/kerf/src/desks_group.rs",
      "ui/src/components/DesksPanel.tsx",
      "ui/src/components/CopyLead.tsx",
      "ui/src/components/FlattenAccounts.tsx",
      "ui/src/desks.ts",
      "ui/src/components/header/DeskHealth.tsx",
    ],
  },
  {
    id: "desk-health",
    name: "Desk Health / Guardrails",
    summary:
      "Desk Health & Guardrails: one popover in the header with the desk's safety switches and meters: dead man's switch, Crash Mode, Tilt Guard, API budget, Keep awake and more.",
    pain: [
      "A desk shows many small indicators, and the one that matters, such as a lost feed, an exhausted request budget or a lock, gets lost among them.",
      "Hyperliquid limits every address to one exchange action per USDC traded plus a buffer of 10,000. A re-quoting maker or a bot can burn it unseen.",
    ],
    how: [
      "`Desk Health` opens from the three dots of the top bar. A pulse icon with an amber dot and a count stands in the bar while something needs you. The popover says `All clear` otherwise. A reading comes back into the header as a chip only while it is active or needs attention.",
      "Guardrails: `Share mode`, `Dead Man's Switch (DMS)`, `Crash mode`, `Tilt Guard`, `API budget`, `Keep awake`. AI and bots: `Connect your AI`, `Bots gateway`, `MCP agent`. Session: `Fee savings`, `Session volume`, `Exposure`, `Recording`, `Execution sounds`, `Desktop notifications`. Running now: `Weekend strict`, `Bots`, `Reference feeds`, `Desks`, `Strategies`.",
      "`API budget` shows used / cap of your address. The core reads `userRateLimit` every minute, charges every action against it locally and keeps a separate meter for the IP's weight (1,200 a minute).",
      "Below 2,000 actions left, optional actions (new entries, re-quotes) slow to one every 5 s. At a panic reserve (15 % of the largest budget seen, between 300 and 5,000 actions) they stop. Cancels, reduce-only exits, protective stops, hedges and your own clicks are never refused by the bucket.",
      "A rate-limit answer backs optional actions off for 1 s, doubling to 60 s. One Critical alert per episode says which limit it was: the IP limit (HTTP 429) or the wallet quota (`userRateLimit`).",
      "`Dead Man's Switch`: while an engine works, KERF arms Hyperliquid's `scheduleCancel` 35 s ahead and renews it every 10 s. `Tilt Guard` (`Off`, `Soft` or `Hard`) locks new entries after a daily loss limit or a losing streak. It never stops a close or Flatten all. `Crash mode` slows the secondary panels by a factor of 4 while market data surges.",
    ],
    when: [
      "Open it before a session and whenever the header shows an amber dot.",
      "Turn on the dead man's switch only if you accept its price: when it fires it cancels the exchange stops too.",
      "A `Hard` Tilt Guard lock cannot be lifted from the desk. While it runs the settings can be tightened, not loosened.",
    ],
    enable: [
      { text: "Open the three dots of the top bar and choose `Desk Health`. The count on the pulse icon is the number of items that need you." },
      { text: "Each row has its one control. `Dead Man's Switch`, `Keep awake` and `Execution sounds` have a switch (the dead man's switch asks first). `Crash mode` and `Tilt Guard` have a `Setup` button. `Fee savings` opens the Scorecard." },
      { text: "Tilt Guard: `Setup -> Risk & Execution -> Tilt Guard`. Set the mode, the daily loss limit in dollars and percent, the losing-streak cooldown and the size limit after a loss." },
      { text: "Crash mode: `Auto` (the default) or `Always off` in `Setup -> Risk & Execution`." },
      { text: "`Desktop notifications`: `Off`, `Critical Only` or `All`, here and in `Setup -> Workspace`. `Critical Only` is the default." },
    ],
    notes: [
      "The dead man's switch needs at least $1M of cumulative volume on the exchange and is off at every start.",
      "When `scheduleCancel` fires it removes all open orders of the account, protective exchange stops and take-profits included, and other apps' orders too. A position is then left open with no stop and can be liquidated.",
      "Crash mode never slows orders, the engines or the emergency buttons.",
    ],
    source: [
      "ui/src/components/header/DeskHealth.tsx",
      "ui/src/components/header/dms.ts",
      "crates/hl-core/src/ratelimit.rs",
      "crates/kerf/src/core.rs",
      "crates/kerf/src/core_crash.rs",
      "crates/hl-engines/src/tilt.rs",
      "ui/src/notices.ts",
      "ui/src/setupSearch.ts",
    ],
  },
  {
    id: "agent-proposals",
    name: "Agent proposals",
    summary:
      "Agent proposals: an AI agent, or a KERF Script strategy, asks the desk for one order. The order waits, and only you can place it.",
    pain: [
      "You want an assistant's idea of an order without giving it the keys to your account.",
      "An agent that places orders by itself can trade a mistake, a misread headline or a hijacked prompt at full size.",
    ],
    how: [
      "A proposal is one order with a reason in the agent's words: a `smart_maker` order, a post-only `limit`, or a `chase_exit` of part of a position. There is no market order. It waits on the desk and in Automation (F4) -> `AI assistant`.",
      "`Confirm` runs the same guards as the order form's button: stale data, Pause bots, Tilt Guard, the $10 minimum, margin and the 1-click lock for a limit order. A guard that refuses a click refuses the proposal. `Ctrl+Alt+O` confirms and `Ctrl+Alt+I` rejects the oldest waiting one.",
      "Limits only the desk's page can change: $100 a proposal, $500 an hour, 10 waiting, one waiting per agent and market, and a second press above half the per-proposal limit. A proposal expires after 45 s unless the agent names 5 to 300 s.",
      "A `chase_exit` is held to neither dollar limit, because it can only reduce a position. Pause bots, Cancel all and Flatten all cancel every waiting proposal. Cancel all and Flatten all also refuse new ones until RESUME BOTS.",
      "In Live nothing is ever confirmed by itself. In Paper, `Auto-confirm in Paper` confirms at once, so that an agent can run with nothing at risk. The core checks its own mode when it confirms.",
      "The `Agents` mode of the Scorecard has a row for each agent: its proposals and confirms, P&L after fees with open positions marked apart, markouts and slippage, and what a proposal you rejected would have made. Paper and Live are never added together.",
    ],
    when: [
      "You run an assistant on the desk and want to see its orders before they exist.",
      "Run it in Paper with auto-confirm first, read its scorecard, then let it propose in Live under your confirmation.",
      "Not to place orders from a script: use the automation API with the Trade token for that.",
    ],
    enable: [
      { text: "Open Automation (F4) -> `AI assistant` and press `Turn on`. Press `Copy the text`, paste it into your assistant's settings or chat, and press `Test connection`. `Limits for its proposals` on the same page are optional." },
      { text: "Or in `Setup -> Feeds & MCP`, switch `MCP server` on and `Read-only` off, and set the limits under `Agent proposals`." },
      { text: "For a strategy (Labs): Automation (F4) -> `Strategies`, open or write a script and press `Let it propose orders`." },
    ],
    notes: [
      "A proposal's fills are attributed to it for the session; after a restart its history stays and new fills of it are not counted.",
      "An agent that is persuasive or wrong can ask for a bad order that fits the limits. Read what you confirm.",
    ],
    source: [
      "crates/kerf/src/core_proposals.rs",
      "crates/kerf/src/mcp_tools.rs",
      "crates/kerf/src/agent_scorecard.rs",
      "ui/src/components/ConnectAi.tsx",
      "ui/src/components/ProposalsSettings.tsx",
      "ui/src/proposals.ts",
    ],
  },
];

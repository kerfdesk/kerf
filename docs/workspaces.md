# Workspaces

## The desk: one bar, four modes

Since v1.3 the desk opens as one top bar over one of four modes (Bots only once the automation API is on). The bar holds, left to right: KERF,
the modes, `Search` (`Ctrl + K`), the day's result (its hint has the day's fees and what resting saved), the account
(`Connect wallet` while there is none), the Paper / Live switch, `Cancel all`, `Flatten all`, Desk Health, Setup and the
`...` menu (Help: Take the tour, What's new in 1.3, Docs, Download, How KERF earns; Desk: Setup, Hotkeys, Desk Health; Report
bug, Copy diagnostics; Quit engine). A chip joins the bar only while it has something to say: bots at work, a pause, the
weekend mode, Share mode. A control of the bar says what it is and what a click does as soon as the pointer is on it. In Live
the bar has a coloured frame; in the sandbox a thin banner under it says so.

- `Trading` (`F2`): the chart, the order book / DOM, the ticket and a strip of Positions, Orders and
  Execution. Over them is the market's own strip: its name (a click opens the list of markets with a search, the classes and
  your favourites), the price, the change over 24 h, funding, volume and spread, and at its right end `Layout` and `Panels`.
  `Layout` names the layout on the screen and holds the layouts (Standard, Clean, Scalper, Orderflow, `Classic (1.2.3)` and
  your saved ones, each with a picture and a line), `Save layout as...`, the layouts manager, the density (Compact /
  Comfortable / Large) and Focus mode. `Panels` lists what is on your desk, adds a panel, opens the `Panel gallery...` (every
  panel with a line on what it is for, found by what you need: "funding", "big orders", "ladder"; a click opens it, a drag
  places it on the screen), puts every window back and resets the layout. The head of a panel is its handle: drag it to move
  the panel, and its buttons open it in a window, give it the whole screen or hide it.
  The `?` of a panel says what it shows, how to read it and what to try. A layout saved in 1.3's
  release candidates as "Trading" opens as Standard.
- The first start offers a one-minute tour once, over the chart: the modes, the layouts, the panels and `?`,
  the ticket priced before it is sent, Bots and `Ctrl + K`. Later it is `Take the tour` in the `...` menu.
- `Review` (`F3`): Results, Costs, Journal and Replay. The session's Scorecard opens from the
  Fee savings row of Desk Health.
- `Automation` (`F4`): Rules, Strategies (a script, its test on history, its run),
  AI assistant (its proposals, how they did, the tools for developers) and Basket.
- `Bots` (`F8`, once the automation API is on): every bot with its world, checklist, limits, position,
  costs and journal ([Bots on KERF](bots.md)).

`F9` is Focus: the chart, the book and the ticket take the whole window under the bar; `F9` again
or Esc goes back. The markets (price, change over 24 h, favourites), X-Ray, Whale Dossier, Top
traders, Perp Pulse and News (a Labs module) slide over the grid on `Alt + M`, `Alt + X`, `Alt + W`,
`Alt + T`, `Alt + U` and `Alt + N`; the same key or Esc puts a panel away, and the grid under it does
not move.

The ticket shows what an order needs: the way it is sent (`Smart Maker`, the default, `Market`, `Limit`, `TWAP`, and `More`
for Ladder, Iceberg and Breakout), Buy / Sell, the size in dollars or in percent of buying power,
the stop, what the order is estimated to cost by a Smart Maker and at market, and a button that names the side, the size
and the way. `More` also opens the advanced settings: Risk $ and Risk %, the take-profit ladder, Anti-Snipe, the margin mode
and each algorithm's own fields. The order book shows the spread and the mark; OBI, VPIN and the external quotes are behind
`Pro metrics` (Setup -> Workspace, All settings, or `Toggle Pro metrics` in the command palette). The chart has one row of tools: the
timeframe, `Layers` (walls, whales, other venues), `Indicators`, `Draw` and `Tools`.

`Flatten all` on the bar wants a hold of half a second or a second press; `Cancel all` and
`Ctrl + Shift + X` act at once, as before. With the execution hotkeys off, Buy Market and Sell Market
chosen in the command palette show what they would send (side, size, way, estimated cost) and go
only after Enter.

A first start asks three questions (perps, HIP-3 or both; scalping, intraday or swing; bots or not)
and picks the layout and the default urgency from the answers; Esc skips them. `Classic (1.2.3)` in
the `Layout` menu, or `Layout: Classic` in the palette, brings back the desk of 1.2.3 exactly
as it was, with every hotkey; a mode key returns to the new desk.

The screen is yours to build. Every part of the desk is a panel - Chart, Order book, Order,
Positions, X-Ray Tape, Footprint / TPO, Derivatives, Pulse / News, Rules, Script /
Backtest, Radar, Pairs, HIP-3 Guard, Analytics, Markets - and a panel can be dragged by its head
onto the edge of another (the screen splits there) or onto its centre (it joins as a tab), resized
by dragging the divider between two panels (a double click evens them), maximised (the button
in its head, a double click on the head, Esc to restore), popped out into a window of its own, or
closed. `Panels` adds one; up to four chart panels can be open, the other kinds once.

The built-in layouts: Standard (the chart, the book, the order and the strip under them), Clean (the chart large,
the order entry, the book and positions), Scalper (the DOM ladder large with the tape and 1-click size, the order entry, a
small chart), Orderflow (the chart with Footprint, VPVR and CVD, the DOM, X-Ray and the flow
signals) and Classic (1.2.3), the fixed page of before with its four tabs. A desk that already has a saved
screen keeps it. Clean, Scalper and Orderflow fit the window they are opened in: under 880 px of height (1280x720, 1366x768,
1536x864) each has a compact arrangement, with the DOM in a column of its own that shows at least
twelve rows of the ladder and the rest in tabs. `Save layout as...` keeps any arrangement under a name; there is no limit on how many
(a layout holds up to 128 KiB, the file 16 MiB). The layouts manager renames, duplicates, removes
(two steps), resets the screen to the factory Classic and exports or imports layouts as a JSON
file. Layouts are kept by the desk in `kerf-layouts.json`, the workspace on screen in
`kerf-prefs.json`: a restart, the desk's window and a browser bring the same screen back.

Panel linking: each chart of `Charts 1 | 2 | 4`, the order book card, the order entry and a
pop-out window carry a link chip - Blue, Lime, Amber, Violet or none. Panels of one colour follow
one market: choosing a market in one moves the others. Blue is the desk's selected market, which
is what every panel followed before, so nothing changes until you touch a chip; the second to
fourth charts start unlinked, with the markets they always had. The order entry always names its
market; off Blue it shows its chip, and in amber which market the desk is on. The order hotkeys and the
order rows of the palette go by the order entry's market. In a pop-out window they go only while that
is the market the window shows; else its header says `entry keys off` and names the market the order entry
is on; the keys that cancel, close, reverse or move a stop act on the window's market. Pop-out windows join through a
channel of the desk's own port, so two desks on one machine never mix.

Every order and engine says where it lives: ON-EXCHANGE (it rests on Hyperliquid and keeps working
with KERF closed: resting limit orders, ladder levels, the iceberg's slice on the book, the exchange
SL / TP, a Breakout entry with the exchange trigger) or LOCAL (it lives in KERF and stops when KERF
closes: Smart Maker re-quoting, Passive TWAP, a local Breakout trigger, the Position Protector's
moves, iceberg refills, price alerts, HIP-3 Guard oracle stops, strategies, rules). The badges are on
the task cards, the rows of open orders and positions and the chart's level labels (`EX` / `LOC`); in
paper mode they say where the order would live.

Automation (`F4`) has Rules (the rule matrix and its fire log) and, on the AI assistant page, what AI agents and strategies
in Propose mode ask you to confirm and what became of it; News (News-to-Trade) slides over Trading on `Alt + N`. On the
Classic layout the three are the tabs Rules, News and Proposals of the bottom panel. Setup has
five tabs - Account & Mode (one quiet strip that says what the desk is, three steps each with
one status tile and one main button: the wallet, the trade-only agent, Go live with the mainnet
lock; once an account is connected the VIP Fee Tier card, see [Fees](fees.md#fees); under Advanced the
saved accounts and sub-accounts, the agent key, leverage and margin), Risk & Execution (Tilt
Guard, the default risk and size, Auto-BE and trailing, Smart Maker and the Toxicity Guard, the
Crash Mode override, the Anti-Snipe Shield presets, `Instant Flatten (no confirm)`, off by
default, and `Allow repeat clicks`, off by default: a double click on a button that sends, or on a price with
1-click trading on, is one order, and so is an entry key pressed twice at once), Hotkeys (the editor), Workspace (layouts,
panel linking, Theme, the size of the market data recording, Keep Awake, density, the desk's time: Local or UTC, sounds) and Feeds & MCP (Connections: the network lock; the `Enable
Read-Only Market Feeds` switch, Perp Pulse, News, the webhook, Connect your AI, the MCP server with its Inspector,
its audit log and the limits of agent proposals, the Python starter client for a program that drives a headless desk) - a search over every setting
(`Ctrl + F`), and a `Basic | Advanced` switch that hides what a first day does not need; the
search finds hidden settings too. The top bar always says the mode in words: `Paper`, `Live · testnet` or `Live · mainnet`.

On a narrower screen nothing is cut off: the top bar gives up its least needed words step by step
and keeps the full text in the tooltips; the bottom tabs that do not fit go to a `More` menu with their counts, the chosen tab
always in sight; the chart's study notes are one row of chips that open their text on hover, focus
or click, so the candles stay clear with every study on.

## Layout files

- Export. `Export layouts...` in the layouts manager (`Alt+L`), a layout's own Export button and
  `Export all` open a dialog: tick what goes into the file (the screen as it is now and any saved
  layouts), `Include my drawings` (the price levels and notes of the markets the layouts name;
  R:R boxes and alert links stay out) and, when the desk has a theme, `Include the theme`. The
  dialog says what a layouts file never holds.
- What a file holds. The arrangement only, written from an allow-list: panels and their own
  settings, charts, timeframes, studies, panel links, density, the tape's settings, the bottom
  panel, the order book and the market. Never an account, an address, a key, a path or a
  balance. A script goes by its name; its code is never written into the file and never taken from
  one. A layout saved before 1.2.3 applies as it did; one saved now also remembers the density,
  the studies that are on, the panel links (which panels follow one market) and the tape's
  grouping and whale size, so that a posted layout gives the same screen on another desk. The
  theme goes in as the core validated it, without its picture or its file's path.
- Import. `Import layouts...` (a file picker; the layouts manager also takes a dropped file) opens
  the layouts manager on a review before anything is saved. The file is read as untrusted text:
  a file nested deeper than 48 levels and a file with more than 200 layouts are refused with the
  reason, and so is a layout whose workspace is deeper than 10 levels or has more than 120
  parts; a panel kind this KERF does not know is left out, with its reason; scripts a file names
  are listed as not taken; and what is stored is the cleaned layout, not the file's own object.
  Drawings and the theme of a file are applied only when ticked after the review shows them (the
  theme through the core's own check, which keeps the old theme file as `kerf-theme.toml.bak`).

## Edge Radar

Scans every loaded market, validator perps and every HIP-3 deployer, for cross-deployer arb
(measured against each venue's own oracle), oracle dislocation, high funding carry and thin books
/ squeezes. Listings whose prices differ by more than 25% quote different units: they are kept out
of the arb list and counted. Isolated-only markets get an `ISO · ADL` badge (there is no backstop
liquidator, so a squeeze ends in auto-deleveraging), crowded ones an `OI STRESS` or `CAP` flag.
The header counts down to the next funding (`Next funding MM:SS`). Every row opens the tool that
trades it.

What the radar is for, and what it is not for. It is a screen for slow money: funding and basis
collected over hours and days. It is not a tool for sub-second arbitrage: a price gap that lasts
milliseconds belongs to bots co-located with the validators, and a desk on a home line or a cheap
VPS, a second away from the exchange, will not take it from them. A row on the radar is a state
of the market worth looking at, not a promise that the gap is still there when the order lands.

The Spot-Perp carry card lists every spot pair linked to a perp of the same token: basis, funding
APR now and its 24 h average, Net Entry Cost and the hours of funding that pay for the round trip.
Open carry sets it up in Pairs.

## Pairs / Spread

For the same slow purpose: a spread, a basis or a funding carry held for hours or days. One thing
to know before the first pair - **Legging Risk**. With the passive entry (the default) leg A rests
as a maker and leg B is sent only when leg A fills; "at once" is one round trip to the exchange,
about a second on an ordinary line. On a fast move leg A is filled precisely because the market
is running through it, and the hedge on leg B then fills at a worse price than the spread shown
when the pair was set up - or, in a thin book, not within its slippage cap at all, in which case
the desk says so and the pair holds one leg until it is hedged or closed. The Synchronized entry
removes the wait and pays taker fees on both legs; it does not remove the risk that one of two
IOC orders fills and the other does not. The pair form and the carry form show a `Legging Risk`
badge beside the entry for this reason.

Leg A is entered passively and every fill is hedged at once on leg B. Live spread chart with the
Z-score, the net funding APR and the funding countdown; "Fees paid back in X.Xh of funding" when
funding pays the pair. One-click presets, $ risk sizing, TP / SL on the combined PnL, maker or
taker close. Funding-Flip Auto-Exit (`Funding Guard`, off by default; `ON <0% / 8h` once switched on), beta, hedge slippage, the
entry slice and the shield sit under Execution tuning.

Perp-perp spreads have two switches. Hedge: Dollar-Neutral sizes leg B at the dollar notional of
leg A (the beta reads 1), Beta-Ratio at beta times it. Estimate fills the beta from the two
markets' candle closes (15m or 1h, 30 to 360 of them, default 168 hourly): the least-squares slope
of A's log returns on B's, with the correlation, the ratio against its mean, the z-score at the
current mids, the spread's half-life and the funding the pair would collect in the direction
chosen; the field stays editable. Entry: Passive (the default) chases leg A post-only and hedges
every fill; Synchronized sends an IOC on each leg in the same step, both within the hedge
slippage (taker fees on both legs), takes off leg B again what leg A did not fill and, when leg A
took nothing, ends the pair after taking leg B back. Nothing goes out until both legs have a
price, 10 s at most. The pair card adds the ratio, the z-score (only while the statistics were
built with the beta the pair trades), the combined funding APR and the net PnL (price net of fees
plus funding), and Unwind closes both legs: leg A passively with leg B in step, or both at once
with IOC orders.

Spot-Perp Carry mode: the spot is bought as a maker and the same base quantity of the perp is
shorted on every fill, with a funds preview (standard or unified account), Unwind Carry, and
Flatten all asking whether to sell the spot leg too. A carry whose perp hedge is refused for good
sells its spot back by itself and shows `REVERTED` with the net of the round trip. If the spot
cannot be sold, the pair fails with the dollars left unhedged.

Every pair card keeps its money apart: `spread PnL` (price), `funding accrued` (the funding
payments booked to its perp legs), `fees` split into spot (or leg A), perp (or leg B) and the
builder's part, and `net carry PnL` (`net PnL` for a spread), with the funding APR realized so far
next to the current rate: the funding booked over the time held, at least an hour per payment
(each pays a whole hour), on the perp leg's notional for a carry and leg A's for a spread. A
finished pair keeps its numbers. TP / SL and the header's PnL are the price net of fees, without
funding, as before.

## Smart Maker & Ladder

Post-only orders re-quoted at the best price, with the Anti-Toxic Shield, a live book-impact
estimate (what a market order would cost instead), Stealth Randomization of iceberg slices (+-15%
size, 100-400 ms pauses) and Strict Zero-Overfill (never fills more than the size; see
[Safety and recovery](safety-and-recovery.md#safety-and-recovery)). The form switches between Smart Maker, Scaled
Ladder, Passive TWAP, Breakout Entry and Iceberg; the Smart Maker's size is given in dollars, in
coins, as a dollar risk or as a share of the equity (see
[Risk-based sizing](features.md#markets-and-execution)). The Scaled Ladder sends its whole grid in one signed
request, with automatic take-profits, sized by Size (USD) or Max Risk ($): the grid whose loss at
the exchange stop, every level filled and fees included, stays within your dollar risk. Attach
Exchange Stop rests a reduce-only stop-market on Hyperliquid from the first fill. Breakout Entry
sends one order capped from a level when the price crosses it, watched by this desk or by a
trigger order resting on Hyperliquid (see [Breakout entry](features.md#markets-and-execution)); the waiting
level is a dash-dot line on the candle chart that can be dragged.

The Smart Maker's Toxicity Guard (off by default) steps the order back a tick when VPIN is high
and the weighted book leans against it, takes it off the book when VPIN is very high, and brings it
back on an absorption at its own side or when the flow calms down. It is off because it did not
pay in the engine's own test: on a simulated market with informed flow ahead of 8-15 tick moves it
took less of the adverse moves, but its 5 s markout was -1.46 bps against -1.28 bps without
it. The first second of such a move fills worst and the signals build up
after it, so the guard gives up the milder late fills. `kerf bench` shows what a decision with the
guard on takes on your machine.

## HIP-3 Guard

Watches oracle divergence, depth and spread, and compares each deployer's oracle with the median
of the other deployers of the same asset (groups that quote different units are never compared).
A gap beyond the limit trips the guard with `DEPLOYER ORACLE ANOMALY`. Three profiles: Standard,
Weekend strict (closed underlyings and thin weekend books; the cross-deployer check is on) and
Scalp (fast reaction). Every threshold can be changed under Custom thresholds. On a trip the guard
pulls orders and alerts, and can switch to reduce-only and place an oracle-anchored stop.

The weekend mode puts Weekend strict over your own settings: `Off` (the calendar is ignored),
`On` (until you switch it off) or `Auto`, inside a weekly window in UTC (Friday 20:45 to Sunday
22:15 by default, editable in the tab and as `weekend_start` / `weekend_end` in `[guard]`). The
switch happens on the first tick at or after a boundary, also after the machine slept, and goes
through the same path as a change by hand: a new depth window restarts the depth baseline and its
warm-up, and a market tripped at that moment stays tripped until the calm the thresholds then in
force ask for. Your own thresholds are what kerf.toml keeps, also when the desk restarts in the
middle of the window. Under `Auto` inside the window a click on Standard or Scalp changes what
comes back when the window ends (Weekend strict stays in force until then); a click on Weekend
strict keeps it all week, which is `On`. Each automatic switch writes a line in the execution log
and an info notice without a sound; the tab and the top bar count down to the next change.

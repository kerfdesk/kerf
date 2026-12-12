# Workspaces

The screen is yours to build. Every part of the desk is a panel - Chart, DOM, Order Entry,
Positions & Orders, X-Ray Tape, Footprint / TPO, Derivatives, Pulse / News, Rules, Script /
Backtest, Radar, Pairs, HIP-3 Guard, Analytics, Markets - and a panel can be dragged by its header
onto the edge of another (the screen splits there) or onto its centre (it joins as a tab), resized
by dragging the divider between two panels (a double click evens them), maximised (the header
button, a double click on the header, Esc to restore), popped out into a window of its own, or
closed. `+ Panel` adds one; up to four chart panels can be open, the other kinds once.

Four workspaces are built in: `CLASSIC` (the four pages below, exactly as before: a desk that
already has a saved screen keeps it, so nothing moves until you move it), `CLEAN` (the chart large,
the order entry, the book and positions; a first start with nothing saved opens here), `SCALPER` (the DOM ladder large with the tape and 1-click size, the order entry, a
small chart) and `ORDERFLOW` (the chart with Footprint, VPVR and CVD, the DOM, X-Ray and the flow
signals). The three fit the window they are opened in: under 880 px of height (1280x720, 1366x768,
1536x864) each has a compact arrangement, with the DOM in a column of its own that shows at least
twelve rows of the ladder and the rest in tabs. `Save Layout As...` keeps any arrangement under a name; there is no limit on how many
(a layout holds up to 128 KiB, the file 16 MiB). The layouts manager renames, duplicates, removes
(two steps), resets the screen to the factory `CLASSIC` and exports or imports layouts as a JSON
file. Layouts are kept by the desk in `kerf-layouts.json`, the workspace on screen in
`kerf-prefs.json`: a restart, the desk's window and a browser bring the same screen back.

Panel linking: each chart of `Charts 1 | 2 | 4`, the order book card, the order entry and a
pop-out window carry a link chip - Blue, Lime, Amber, Violet or none. Panels of one colour follow
one market: choosing a market in one moves the others. Blue is the desk's selected market, which
is what every panel followed before, so nothing changes until you touch a chip; the second to
fourth charts start unlinked, with the markets they always had. Pop-out windows join through a
channel of the desk's own port, so two desks on one machine never mix.

Every order and engine says where it lives: ON-EXCHANGE (it rests on Hyperliquid and keeps working
with KERF closed: resting limit orders, ladder levels, the iceberg's slice on the book, the exchange
SL / TP, a Breakout entry with the exchange trigger) or LOCAL (it lives in KERF and stops when KERF
closes: Smart Maker re-quoting, Passive TWAP, a local Breakout trigger, the Position Protector's
moves, iceberg refills, price alerts, HIP-3 Guard oracle stops, strategies, rules). The badges are on
the task cards, the Open Orders and Positions rows and the chart's level labels (`EX` / `LOC`); in
paper mode they say where the order would live.

The bottom panel has RULES (the rule matrix and its fire log), NEWS (News-to-Trade) and PROPOSALS
(what AI agents and strategies in Propose mode ask you to confirm, and what became of it). Setup has
five tabs - Account & Mode (one quiet strip that says what the desk is, three steps each with
one status tile and one main button: the wallet, the trade-only agent, Go Live with the mainnet
lock; once an account is connected the VIP Fee Tier card, see [Fees](fees.md#fees); under Advanced the
saved accounts and sub-accounts, the agent key, leverage and margin), Risk & Execution (Tilt
Guard, the default risk and size, Auto-BE and trailing, Smart Maker and the Toxicity Guard, the
Crash Mode override, the Anti-Snipe Shield presets, `Instant Flatten (no confirm)`, off by
default), Hotkeys (the editor), Workspace (layouts,
panel linking, Appearance, the size of the market data recording, Keep Awake, density, sounds) and Feeds & MCP (the network lock, the `Enable
Read-Only Market Feeds` switch, Perp Pulse, News, the webhook, Connect your AI, the MCP server with its Inspector,
its audit log and the limits of agent proposals, a Quick Start block for a program that drives a headless desk) - a search over every setting
(`Ctrl + F`), and a `Basic | Advanced` switch that hides what a first day does not need; the
search finds hidden settings too. The top bar shows Keep Awake while it holds the computer awake,
and always says the mode in words: `PAPER`, `LIVE (TESTNET)` or `LIVE (MAINNET)`.

On a narrower screen nothing is cut off: the top bar gives up its least needed words step by step
(the session and shortcut hints first, then the labels, the exposure split and the agent wallet
last) and keeps every status chip and the account address whole, with the full text in the
tooltips; the bottom tabs that do not fit go to a `More` menu with their counts, the chosen tab
always in sight; the chart's study notes are one row of chips that open their text on hover, focus
or click, so the candles stay clear with every study on.

## Layout files

- Export. `Export layouts...` in the Layouts menu (`Alt+L`), a layout's own Export button and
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

The SPOT-PERP CARRY card lists every spot pair linked to a perp of the same token: basis, funding
APR now and its 24 h average, Net Entry Cost and the hours of funding that pay for the round trip.
OPEN CARRY sets it up in Pairs.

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
FLATTEN ALL asking whether to sell the spot leg too. A carry whose perp hedge is refused for good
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
took 10-25% less of the adverse moves, but its 5 s markout was -1.46 bps against -1.28 bps without
it (30 s: +0.59 against +0.95). The first second of such a move fills worst and the signals build up
after it, so the guard gives up the milder late fills. A decision with the guard on takes 0.7 µs at
the median (`kerf bench`).

## HIP-3 Guard

Watches oracle divergence, depth and spread, and compares each deployer's oracle with the median
of the other deployers of the same asset (groups that quote different units are never compared).
A gap beyond the limit trips the guard with `DEPLOYER ORACLE ANOMALY`. Three profiles: STANDARD,
WEEKEND STRICT (closed underlyings and thin weekend books; the cross-deployer check is on) and
SCALP (fast reaction). Every threshold can be changed under Custom thresholds. On a trip the guard
pulls orders and alerts, and can switch to reduce-only and place an oracle-anchored stop.

The weekend mode puts WEEKEND STRICT over your own settings: `OFF` (the calendar is ignored),
`ON` (until you switch it off) or `AUTO`, inside a weekly window in UTC (Friday 20:45 to Sunday
22:15 by default, editable in the tab and as `weekend_start` / `weekend_end` in `[guard]`). The
switch happens on the first tick at or after a boundary, also after the machine slept, and goes
through the same path as a change by hand: a new depth window restarts the depth baseline and its
warm-up, and a market tripped at that moment stays tripped until the calm the thresholds then in
force ask for. Your own thresholds are what kerf.toml keeps, also when the desk restarts in the
middle of the window. Under `AUTO` inside the window a click on STANDARD or SCALP changes what
comes back when the window ends (WEEKEND STRICT stays in force until then); a click on WEEKEND
STRICT keeps it all week, which is `ON`. Each automatic switch writes a line in the execution log
and an info notice without a sound; the tab and the top bar count down to the next change.

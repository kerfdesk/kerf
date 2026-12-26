// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

import type { ReactNode } from "react";
import { METRICS } from "../config";
import { SectionHead } from "./ui";

type GroupId = "orders" | "chart" | "workspace" | "automation";

interface Card {
  title: string;
  /** one line, shown on the closed row */
  gist: string;
  group: GroupId;
  tag: string;
  intro: ReactNode;
  points: ReactNode[];
  foot: ReactNode;
}

const GROUPS: Array<{ id: GroupId; title: string; blurb: string }> = [
  { id: "orders", title: "Orders and execution", blurb: "How an order is worked, protected and closed." },
  { id: "chart", title: "Chart and order flow", blurb: "What the desk draws and reads from Hyperliquid's own book and trades." },
  { id: "workspace", title: "Workspace and accounts", blurb: "Layouts, keys, Setup, accounts and the journal." },
  { id: "automation", title: "Automation and resilience", blurb: "Rules, the local API, the MCP server and the desk under load." },
];

const N = (props: { children: ReactNode }) => <span className="num text-fg">{props.children}</span>;

const CARDS: Card[] = [
  {
    title: "Passive TWAP & Order Ticket",
    gist: "Post-only slices over a set time, and a ticket that shows the fee line before you send.",
    group: "orders",
    tag: "Passive TWAP",
    intro: "The passive alternative to Hyperliquid's native TWAP, which fills as a taker. KERF rests post-only orders and re-quotes them at the best price.",
    points: [
      <>Post-only slices with randomized release times and sizes.</>,
      <>Price Guard and Max Spread Guard. What is left when the time is up is taken with IOC orders, unless you choose <N>Never take</N>; <N>Strict schedule</N> also takes, late in each slice, what the schedule is behind by.</>,
      <>The Anti-Snipe Shield switch pulls the quote back from toxic flow.</>,
      <>
        The order ticket ends in a summary that is always on screen: size, margin at the market&rsquo;s leverage, the risk at the stop, and the fee line from your own tier, maker plus builder against taker, with what the passive order
        saves. When the maker side is not cheaper it says so. A working order is tagged <span className="text-fg">Chasing bid</span> or <span className="text-fg">Chasing ask</span> on the book, the DOM and the chart, and its card counts
        the re-quotes and what it has saved so far.
      </>,
      <>
        Measured per trade in the Scorecard of Desk Health: &ldquo;Saved vs Native HL TWAP&rdquo; and a post-fill markout at <N>+5s</N> and <N>+30s</N>.
      </>,
    ],
    foot: (
      <>
        <span className="text-fg">Technical benchmarks</span> (<N>kerf bench</N>, version 1.1.0, median of three runs): the engine&rsquo;s own overhead, not network latency. Order signing p50 <N>{METRICS.signP50Us} &micro;s</N> &middot; book &rarr; signed batchModify p50{" "}
        <N>{METRICS.bookToBatchModifyP50Us} &micro;s</N> &middot; Smart Maker decision p50 <N>{METRICS.makerDecisionP50Us} &micro;s</N> &middot; shield <N>~{METRICS.shieldOverheadUs} &micro;s</N> per book update, retreat decision p50{" "}
        <N>{METRICS.shieldRetreatP50Us} &micro;s</N>. At the median that is less than <N>0.04 ms</N> on top of the network round trip.
      </>
    ),
  },
  {
    title: "Cross-Deployer Smart Router & Venue Advisor",
    gist: "One contract listed by several HIP-3 deployers: compare the listings and work one order across up to three.",
    group: "orders",
    tag: "HIP-3",
    intro: "The same contract is often listed by several HIP-3 deployers (xyz, io, para). KERF compares the valid listings and can work one order across them.",
    points: [
      <>
        Split routing: one Smart Maker or Passive TWAP across up to <N>{METRICS.maxSplitDeployers}</N> deployers of the same contract, under one budget.
      </>,
      <>Hard unit-mismatch protection: a listing that quotes a different unit of the same asset is excluded, never compared and never routed.</>,
      <>Venue Advisor: a chip on the order form when another deployer's listing is the better venue, with a one-click Switch.</>,
    ],
    foot: <>Compared per venue: the quote, maker + builder fee, the next hourly funding.</>,
  },
  {
    title: "Edge Radar & Pairs Desk",
    gist: "A scanner and a pairs engine for slow money, funding and basis held for hours and days. Off until Labs is on.",
    group: "orders",
    tag: `${METRICS.marketsScanned} markets`,
    intro: "A scanner for slow money - funding and basis collected over hours and days - over HIP-3 stocks and commodities and crypto perps. Not a tool for sub-second arbitrage: a gap that lasts milliseconds belongs to bots co-located with the validators. Off until Labs is switched on in Setup.",
    points: [
      <>Four scans: cross-deployer gaps, oracle dislocation, funding carry, thin books.</>,
      <>
        Pairs: leg A is entered passively, and every fill is hedged on leg B by an IOC order sent at once: one round trip to the exchange later (the RTT chip shows yours). These are two orders, not one: the legs are{" "}
        <span className="text-fg">not atomic at protocol level</span>, and on a fast move the hedge fills at a worse price than the spread you set up, or not inside its cap at all (<span className="text-fg">Legging Risk</span>, shown as a badge beside the entry).
      </>,
      <>Live spread with its z-score, the funding break-even in hours, and a funding-flip auto-exit.</>,
      <>
        Spot-Perp Cash &amp; Carry: spot markets (HIP-1) are in the market list, and a radar card pairs spot markets with their perps and shows the basis, the funding APR, the net entry cost and the break-even in hours; one click opens
        the pair. It runs on the pairs engine: the spot leg is bought as a maker, every fill is hedged at once by a perp short of the same base quantity, and the funding-flip auto-exit applies.
      </>,
    ],
    foot: <>The radar is a scanner, not advice and not an arbitrage bot: a row is a state of the market, not a promise that the gap is still there when the order lands.</>,
  },
  {
    title: "Exchange-Side Protection & HIP-3 Guard",
    gist: "Stops that rest on Hyperliquid, Auto-BE and step trailing, deployer-oracle guards and a local API.",
    group: "orders",
    tag: "Local Extensions API",
    intro: "Stops rest on Hyperliquid as real reduce-only trigger orders, so they hold when KERF is closed or the connection drops.",
    points: [
      <>Auto-BE and step trailing move the exchange stop itself.</>,
      <>
        HIP-3 Guard: deployer oracle anomaly and weekend oracle-desync protection, plus a dead man's switch (Hyperliquid accepts <N>scheduleCancel</N> only from accounts with at least <N>$1M</N> of cumulative traded volume; below that,
        KERF's local cancel-on-exit still applies). It is off by default, and when it fires the exchange removes ALL open orders of the account, protective exchange stop-losses and take-profits included, leaving a leveraged position unprotected.
      </>,
      <>
        The Local Extensions API is isolated: it binds <N>127.0.0.1</N> only, with separate read-only and trade tokens, an OpenAPI 3.1 spec and ready Python bridges for TradingView and Telegram.
      </>,
    ],
    foot: <>A script goes through the same engines and guards as a click in the desk, and Pause bots holds it too. KERF&rsquo;s fee is on the Smart Maker a script starts, not on your own.</>,
  },
  {
    title: "Chart & Trade Tape",
    gist: "A chart drawn in the page: pan, zoom, trade from it, drag orders and stops, and read a live tape.",
    group: "chart",
    tag: "Lightweight Charts",
    intro: "The candle chart is drawn by TradingView's Lightweight Charts library, bundled into the page: no widget, no CDN and no external request.",
    points: [
      <>
        Move it like TradingView&rsquo;s chart: drag it to pan time and price together, scroll the wheel to zoom around the bar under the cursor, drag either axis to scale it, double-click for Auto. A scale bar in the corner has Auto,
        Fit, Reset and Lock. Seven timeframes, <N>1m</N> to <N>1d</N>, on the keys <N>1</N> to <N>7</N>.
      </>,
      <>
        Trade on it: <N>Shift+Click</N> places a limit at the clicked price with the Smart Maker form&rsquo;s size (<N>Shift+Alt</N>, a breakout entry). Drag a working order, a stop, a take-profit or a scaled grid: the line snaps to the
        market&rsquo;s tick, and a plate follows it with the price, the size, the distance from the last price and, for a stop or a take-profit, the P&amp;L it would realize after fees. With the magnet on (<N>M</N>) or <N>Ctrl</N> held the line
        snaps to a candle&rsquo;s wick or body, with 1-click locked a release asks first, and <N>Esc</N> lets go.
      </>,
      <>
        VWAP, <N>EMA 20</N>, <N>EMA 50</N>, SMA, Bollinger Bands and RSI are computed in the browser from the candles already loaded, and they are off until you switch them on.
      </>,
      <>
        A live trade tape, with the delta between aggressive buys and sells over the last <N>1m</N> and <N>5m</N>. The prints of one aggressor at one moment can be one row (the default), with the average price, the number of fills and the summed size, or one row each.
      </>,
    ],
    foot: <>Only KERF's own resting limit orders that no engine re-prices can be dragged. A level that would trigger or cross at once is refused.</>,
  },
  {
    title: "Accounts & Execution Journal",
    gist: "Several accounts on one desk, and a record of every fill on your disk that exports as CSV.",
    group: "workspace",
    tag: "Local JSONL",
    intro: "Several accounts on one desk, and a record of the fills that stays on your disk.",
    points: [
      <>Switch between accounts and sub-accounts from the header. A desk with engines running goes on in the background, up to three desks in all; the switch is refused while a KERF Script strategy runs.</>,
      <>
        Execution Journal: fills are written to a JSONL file next to the config, bounded in size, kept per network and account. The desk shows a per-ticker summary of it and exports the fills as CSV.
      </>,
    ],
    foot: <>The journal is a local file. Nothing is uploaded.</>,
  },
  {
    title: "Order Flow, X-Ray & Liquidation Magnets",
    gist: "OBI, VPIN, footprint, open interest and large accounts, worked out from Hyperliquid's own book and trades.",
    group: "chart",
    tag: "Read-only signals",
    intro: "Signals computed in the core from Hyperliquid's own book and trades, drawn next to your order. None of them sends an order.",
    points: [
      <>Weighted book imbalance (OBI), VPIN and absorptions at the touch, in the order book card's header, with markers on the book, the DOM and the chart.</>,
      <>
        Footprint, VPVR, CVD and a book heatmap from the desk's own recording of the market; an open interest profile of new longs, new shorts and the closes, by price; a Whale VWAP; an instant TPO profile from Hyperliquid's <N>30m</N>{" "}
        candles. The recording is 64 MiB by default and can be set to 1, 2, 5, 10 or 20 GiB per network.
      </>,
      <>
        X-Ray tape: the large taker orders with the account behind each, and what it did with its position (open, add, close, flip, liquidation), marked <span className="text-fg">est.</span> until the position is read again. Each print is one line: a badge for what the account did, its size with a bar against the largest on the
        tape, and size chips with a whales-only switch that the desk remembers. Liquidation
        magnets draw where the positions X-Ray has read would be liquidated.
      </>,
      <>
        Click a wallet on the tape and its <span className="text-fg">Whale Dossier</span> opens: its open positions with the exchange&rsquo;s own liquidation price (<N>liquidationPx</N>, as of the last read) and how far it is from the mark, on a scale from the liquidation price to the entry that turns amber under <N>10%</N> and red
        under <N>3%</N>, and its latest trades. It is read within a request
        budget, so X-Ray never takes more than its share of Hyperliquid&rsquo;s rate limit. Set an alert on the wallet&rsquo;s next trade. Mirror and Fade take its position on the selected market, the same side or the other, to the
        Smart Maker form; they start it only with 1-click unlocked. From the dossier they only fill the order form, with your own size: nothing is sent until you press its button.
      </>,
      <>The Smart Maker has a Toxicity Guard, off by default: it steps an order back when VPIN is high and the book leans against it.</>,
    ],
    foot: (
      <>
        Recorded data is drawn only where the desk was recording. X-Ray reads the accounts it found, not the whole market, and its zones are not exchange data. In the engine&rsquo;s own test the Toxicity Guard did not improve the 5 s
        markout, which is why it is off.
      </>
    ),
  },
  {
    title: "Layouts & Panel Linking",
    gist: "Clean, Scalper, Orderflow and a free workspace you build. Panels of one colour follow one market.",
    group: "workspace",
    tag: "Clean / Scalper / Orderflow",
    intro: "Three workspaces of the same desk, switched in the Layout menu or from the command palette, and a free workspace you build yourself. Leaving a mode brings your last layout back.",
    points: [
      <>
        Clean is the chart large with the order panel alone. Scalper is the DOM ladder with the tape under it and a 1-click size. Orderflow is the chart with Footprint, VPVR and CVD, and the DOM with X-Ray and the flow signals. In a window under <N>880 px</N> tall each takes a compact arrangement in which the DOM keeps a column of its own with at least twelve rows of the ladder.
      </>,
      <>
        Build your own: put any panel anywhere. Drag a panel by its header to split the screen or to join another panel as a tab, drag the dividers to resize, maximise a panel, pop it out into a window of its own. Fifteen kinds of
        panel, and as many saved layouts as you like (Save layout as), exported and imported as JSON files. Classic, the desk of 1.2.3, is one choice away in the same menu.
      </>,
      <>Panel linking: each chart, the order book card, the order panel and a pop-out window carry a colour chip (Blue, Lime, Amber, Violet or none). Panels of one colour follow one market.</>,
      <>
        Every order and engine says where it lives: <span className="text-fg">On-exchange</span> (it rests on Hyperliquid and keeps working with KERF closed) or <span className="text-fg">Local</span> (it lives in KERF and stops when KERF
        closes).
      </>,
    ],
    foot: <>Blue is the selected market, which every panel followed before: nothing changes until you touch a chip.</>,
  },
  {
    title: "Setup, Hotkeys & Command Palette",
    gist: "Everything is reachable from the keyboard: rebindable hotkeys, Ctrl+K and a Setup with search.",
    group: "workspace",
    tag: "Keyboard first",
    intro: "Everything the desk can do is reachable from the keyboard, and everything you can set is in one place.",
    points: [
      <>
        Setup has five tabs (Account &amp; Mode, Risk &amp; Execution, Hotkeys, Workspace, Feeds &amp; MCP), a search that finds a control by what it does and takes you to it, and a Basic / All settings switch that hides the rarely used ones.
      </>,
      <>
        Account &amp; Mode is three steps, Wallet, Trade-only agent and Go live, each with one status and the page with one main button: the next thing to do. Your wallet gives the address on a page in your browser, or you
        paste it; either way you see what is available on the account before it is saved. Mainnet Live is unlocked on the page: the last step of the Connect wallet window shows the account, its balance and the limits in force, and wants two ticks and the word <N>LIVE</N>. There is no file to edit and no restart, and
        Lock to Paper closes the lock again in one click.
      </>,
      <>
        Setup also holds the <span className="text-fg">VIP Fee Tier</span> card (what KERF&rsquo;s builder fee is for your 14-day volume, and the referral code <N>KERF</N> with one click to bind it) and the{" "}
        <span className="text-fg">Enable Read-Only Market Feeds</span> switch, which lists the hosts and asks first.
      </>,
      <>
        <N>82</N> rebindable hotkeys. Record a key; a combination another action already uses is shown on both rows and is not saved until you choose Replace. Combinations the browser or the system keeps (<N>Ctrl+W</N>, <N>F5</N>,{" "}
        <N>Alt+F4</N>) are refused, and an action that sends an order cannot sit on a bare letter. By default no key that trades sits on a single Shift, on <N>Alt+Shift</N> (Windows switches the keyboard layout with it) or on a digit: the passive ones are <N>Ctrl+Alt</N> combinations, the market orders, Cancel All and Flatten All <N>Ctrl+Shift</N> ones, and Close 25 / 50 / 75 / 100% and Reverse Position have no key until you give them one. Keys are matched by their position on the keyboard, so they work the same on an EN and a RU layout. The execution hotkeys are off until you switch them on; Cancel All (<N>Ctrl+Shift+X</N>) is always on and works behind a dialog, but never fires while you type in a field. <span className="text-fg">Cancel orders on this market</span> has no default key, and <N>Esc</N> only closes menus, cancels a drawing and clears the selection. Flatten All (<N>Ctrl+Shift+F</N>) opens its confirmation; with <span className="text-fg">Instant Flatten (no confirm)</span> on in Setup, off by default, the key flattens at once.
      </>,
      <>
        <N>Ctrl+K</N> opens a command palette over everything: any market, timeframe, workspace, chart layer, order action or Setup control, found by fuzzy search, each row with the key it has now and the reason when it cannot run. Unlock Live Mode (it opens that last step and sends nothing itself), Lock to Paper, Switch Account, Toggle Tilt Guard and Flatten All are commands too.
      </>,
    ],
    foot: <>The keys read the physical key, so they work on a Cyrillic, Greek or AZERTY layout. No key fires while you type in a field (Ctrl+K apart), and none fires behind a dialog but Ctrl+K, Cancel All and Share mode (Alt+V).</>,
  },
  {
    title: "Themes & Share Mode",
    gist: "Eight starter palettes or a text file that recolours the desk, and a switch that hides what identifies you.",
    group: "workspace",
    tag: "Optional",
    intro: "The look of the desk is a file, kerf-theme.toml, next to the config. The default look is unchanged until you choose another.",
    points: [
      <>
        Setup, Workspace, Theme lists the default look and eight palettes: KERF Night, KERF Light, Catppuccin Mocha, Tokyo Night, Gruvbox Dark, Nord, Rose Pine and Dracula. A click writes the palette to the file and every window repaints at once, with no restart.
      </>,
      <>
        The file changes every colour of the desk and the chart, the fonts of numbers, labels and headings, corner radii, the gap between panels, panel borders, a background picture, and animations. Saved in any editor, it repaints the desk within about a second.
      </>,
      <>
        The file is checked before it is used: a wrong value is left out and listed with its line number, and the last good look stays. A theme that would make Cancel all or Flatten all hard to read leaves those two buttons in the desk&rsquo;s own colours.
      </>,
      <>
        Share mode (<N>Alt+V</N>) writes every address, account name, file path and, by default, every balance, P&amp;L and size of yours as dots, so the screen can be shown or recorded. Prices, the book, the tape and the chart stay. It is not remembered: the next start is off.
      </>,
    ],
    foot: <>Translucent panels and a blur behind them are off unless the file sets them, and the desk switches them off by itself when it cannot draw them at 40 frames a second.</>,
  },
  {
    title: "Tilt Guard & One-Click Closes",
    gist: "A loss limit and a cooldown for new entries, and one-click partial closes. Closing is never refused.",
    group: "orders",
    tag: "Off by default",
    intro: "Two things for the moment a trade goes wrong: a limit on yourself, and a way out that pays no taker fee.",
    points: [
      <>
        Tilt Guard: a daily loss limit (in dollars and in percent of the account at the day&rsquo;s start), a cooldown after a losing streak, and a cap on the size of the next entry after a loss. Soft only warns and shows what a hard
        guard would do. Hard refuses new entries while a limit holds, and the top bar counts the lock down. The room that is left (the day&rsquo;s loss against its limit and the losing streak against its count) is always a row of the Desk Health &amp; Guardrails popover, behind the three dots of the top bar. It comes into the top bar as a chip only when it needs the eye, amber from{" "}
        <N>60%</N> and red from <N>85%</N>.
      </>,
      <>
        It never stands in the way of closing: closing a position, reduce-only orders, stops, take-profits, Cancel All and Flatten All are never refused. It is off by default, and a hard lock cannot be lifted from the desk until it
        ends.
      </>,
      <>
        One-click closes, at market and reduce-only: <N>Close</N> (the whole position) on a position&rsquo;s row in the positions table, <N>25%</N>, <N>50%</N> and <N>75%</N> behind the row&rsquo;s three dots, and <N>Close 100%</N> on the order book card. With 1-click locked each asks first, with the size and the
        estimated proceeds.
      </>,
      <>
        Chase Exit: a reduce-only Smart Maker that follows the best bid or ask. It is passive, pays no taker fee and never goes to market, and it makes no promise of a fill: if the market runs away it may not fill. An optional{" "}
        <N>+IOC</N> switch lets what is left go as a reduce-only IOC once the book has run the bps you set against the position.
      </>,
    ],
    foot: <>A share under $10, or one that would leave under $10, is off with Hyperliquid&rsquo;s own reason.</>,
  },
  {
    title: "Rules, MCP & Your Own Data",
    gist: "No-code rules, a local MCP server whose agents can only propose, headlines your own program posts, and CSV or Parquet bars for backtests.",
    group: "automation",
    tag: "Local, opt-in",
    intro: "Automation that stays on your machine and inside limits you set.",
    points: [
      <>
        No-code rules: a rule watches one market and, when its triggers (price, OBI, VPIN, an absorption, a whale print, a liquidation zone, funding, spread, your position, a time window, a headline) turn true, fires up to four actions. It
        fires on the edge, only within its cooldown and its hourly caps, and sends real orders only when you mark it live.
      </>,
      <>
        News-to-Trade and the Aggregated Perp Pulse (Binance, Bybit, OKX and Coinbase, read-only, no key) are opt-in: start the desk with <N>--allow-reference-feeds</N> or turn them on in Setup, which lists the hosts and asks first. The desk fetches no news itself: your own program posts signed
        headlines, and Buy and Sell only fill the Smart Maker form in. They never send.
      </>,
      <>
        A local MCP server lets an AI assistant on your machine read the desk: microstructure, recorded order flow, X-Ray, the journal, the portfolio&rsquo;s risk. It only reads until you switch Read-only off. Then an assistant can propose one order at a time; it waits on the desk, and only you confirm it: no tool can place, change or cancel an order. It is off until
        you switch it on, token-protected, every call is in an audit log, and Setup has an Inspector to try the tools.
      </>,
      <>Import a CSV or Parquet file of bars into the Backtester and Bar Replay. The desk shows what it made of the file (the span, the bars, the columns it took, the rows it skipped) before you run it.</>,
    ],
    foot: <>Rules, MCP and imports are local files and a loopback port: nothing is uploaded.</>,
  },
  {
    title: "Agent Proposals & Scorecard",
    gist: "An AI agent or a strategy can propose an order. You confirm it on the desk, and nothing is sent before.",
    group: "automation",
    tag: "Off until you switch it on",
    intro: "An agent can only propose. A person places the order, on the desk's own page, which no MCP token reaches.",
    points: [
      <>
        With MCP on and <span className="text-fg">Read-only</span> off, an assistant may propose one order at a time: a Smart Maker, a post-only limit or a Chase Exit, with a size in dollars and a reason in its own words. A KERF Script strategy started in Propose mode proposes its orders the same way.
      </>,
      <>
        A proposal waits on the desk and on the <span className="text-fg">AI assistant</span> page of Automation, with a countdown: <N>45 s</N> unless the agent names <N>5</N> to <N>300 s</N>. <N>Ctrl+Alt+O</N> confirms and <N>Ctrl+Alt+I</N> rejects. A confirm goes through the same guards as the order form&rsquo;s button. In Live nothing is confirmed by itself; in Paper an auto-confirm switch lets an agent run with nothing at risk.
      </>,
      <>
        Limits that only the desk&rsquo;s page can change: <N>$100</N> a proposal, <N>$500</N> an hour, <N>10</N> waiting, and a second press above half the limit. Pause bots, Cancel all and Flatten all cancel every waiting proposal.
      </>,
      <>
        The Agent Scorecard, the Agents mode of the Scorecard in Desk Health, has a row for each agent: what it proposed, what you confirmed, P&amp;L after fees with open positions marked apart, markouts and slippage, and what a proposal you rejected would have made. Paper and Live are never added together.
      </>,
    ],
    foot: <>An agent that is persuasive or wrong can ask for a bad order that fits the limits. Read what you confirm.</>,
  },
  {
    title: "Chart Overlays & Drag-to-Modify",
    gist: "Walls, whale liquidations, a lead-lag line of other venues and your own fills on the chart. All off until you switch them on.",
    group: "chart",
    tag: "Off until you switch them on",
    intro: "What the desk knows about the book, the large accounts and the other venues, drawn on the chart. A fresh profile shows none of the overlays, and none of them sends an order. The Live R:R box is under Safety and native Hyperliquid control, above.",
    points: [
      <>
        Overlays: <span className="text-fg">Walls</span> (the book&rsquo;s resting walls, in dollars or as a multiple of the median level), <span className="text-fg">Whale Liq</span> (the liquidation prices of the positions X-Ray has read, one tag per wallet),{" "}
        <span className="text-fg">Ghost</span> (a lead-lag line of Binance&rsquo;s or Coinbase&rsquo;s price against Hyperliquid&rsquo;s, with the gap in bps; it needs the read-only feeds and asks first), <span className="text-fg">Whales</span> (bubbles for
        large prints, a click opens the dossier) and <span className="text-fg">My Fills</span> (your fills with their <N>+5s</N> and <N>+30s</N> markouts, from the last <N>30</N> days of the exchange&rsquo;s history).
      </>,
      <>
        Six drawing tools in a row and <span className="text-fg">More</span>; a magnet (<N>M</N>); Auto Key Levels (<N>L</N>: the previous day&rsquo;s high and low, the Asia, London and New York ranges, POC, VAH and VAL); a CVD pane and one pane with open interest and funding.
      </>,
      <>
        Crosshair Sync across two or four charts (<N>Alt+Y</N>), an info line in the chart&rsquo;s header (funding per hour, the countdown to the next payment, 24h volume, spread in bps), and <N>BE</N>, <N>25%</N>, <N>50%</N> and <N>Flip</N> on a position&rsquo;s
        entry line and in each positions row.
      </>,
    ],
    foot: <>Tested against the paper engine, the local mock exchange and the browser sandbox; not run with real orders. The overlays show what other venues and the accounts X-Ray has read say: they are not exchange data and not advice.</>,
  },
  {
    title: "Crash Mode, Headless Desk & Intents",
    gist: "Cancel all goes ahead of queued market data when it surges, and a desk with no window on a server of your own.",
    group: "automation",
    tag: "kerf run --headless",
    intro: "A desk on a laptop is up only while the laptop is: here is one with no window for a server of your own, and a protection for the moment the market moves too fast for the screen. The Anti-Snipe Shield is under its own card, above.",
    points: [
      <>
        <N>kerf run --headless --api --paper</N> runs the desk with no window and no browser, and <N>kerf attach</N> opens a page on it when you want one. Programs on the machine send <span className="text-fg">intents</span> (a Smart Maker, a chase exit, a scaled
        ladder or a TWAP, idempotent by their own id); the desk&rsquo;s own engine does them through the path of the button on the page, with every guard. A <span className="text-fg">Bots</span> chip lists them, and Pause bots holds them while cancels, closes and Flatten All
        are never held. A bot written for Hyperliquid&rsquo;s API connects by its address instead: see <a href="/bots" className="link">Bots</a>.
      </>,
      <>
        On your own VPS (Linux x86_64) the desk listens on <N>127.0.0.1:8787</N> only: you reach it through an SSH tunnel and no port is published. The agent key stays on the server, in an encrypted vault once <N>KERF_VAULT_PASSWORD</N> is set, and your main key stays in your
        wallet. The binary is in the release, or <N>docker build -f Dockerfile.headless -o out .</N> builds it: Docker only builds, there is no runtime image. The steps are in <a href="/docs#quick-start" className="link">the docs</a>.
      </>,
      <>
        <span className="text-fg">Crash Mode</span>: when the market data surges, the core pushes its secondary topics less often and the page repaints its secondary panels together with the chart&rsquo;s heavy effects off. The order ticket, the top of the book, your positions,
        and Cancel All are not slowed, and requests are handled before queued market data.
      </>,
    ],
    foot: <>Tested against the paper engine and the local mock exchange, with synthetic storms and moves; not run on a real crash or with real orders. A reaction in milliseconds on the desk says nothing about where an order stands on the exchange&rsquo;s book.</>,
  },
  {
    title: "Multi-Account Desk",
    gist: "One leader and its followers (up to 7 in the settings, 2 copying at once), each through its own agent, with a shared daily loss limit. Off at every start.",
    group: "workspace",
    tag: "Local, off by default",
    intro: "Copy trading across your own accounts. It stays out of the way until you have a reason for it.",
    points: [
      <>
        With two or more saved accounts the Desks tab holds the <span className="text-fg">Multi-Account Desk</span>: one leader and up to <N>7</N> followers, each through its own agent and its own account&rsquo;s fee tier, sized by equity or a multiplier (<N>0.5x</N>, <N>1x</N>,{" "}
        <N>2x</N> or your own) with an optional cap per trade. A preview shows what each follower would do with the leader&rsquo;s last fill and why a size is clipped or skipped. A shared daily loss limit for the group stops copying and cancels every account&rsquo;s orders (and flattens them,
        unless you switch that off). Flatten All Accounts asks twice and reports each account. Copying is off at every start.
      </>,
    ],
    foot: <>Tested against the paper engine and the local mock exchange; not run with real accounts or orders. The L2 Replay Lab is under Post-Trade TCA and L2 Replay, above.</>,
  },
];


export function Capabilities() {
  let n = 0;
  return (
    <section id="capabilities" aria-labelledby="capabilities-title" className="screen">
      <div className="page">
        <SectionHead id="capabilities-title" title="What the desk does">
          The desk opens in four modes: Trading (F2: the chart, the order book, the order panel and the strip of positions, orders and executions), Review (F3), Automation (F4) and Bots (F8); the desk of 1.2.3 is one of its layouts, Classic. Edge Radar, Pairs / Spread, News-to-Trade and KERF Script are Labs modules, off until you switch them on in Setup -&gt; Workspace (Experimental / Labs modules). The engines are pure state machines in Rust, and the UI is embedded in the same binary. The six functions above come first; this is the rest, one row each. Open a row for the detail.
        </SectionHead>

        <div className="mt-8 space-y-8">
          {GROUPS.map((g) => (
            <div key={g.id} data-cap-group={g.id}>
              <h3 className="flex flex-wrap items-baseline gap-x-3 text-[16px] font-semibold text-fg-strong">
                {g.title}
                <span className="text-[14px] font-normal text-fg-faint">{g.blurb}</span>
              </h3>
              <div className="panel mt-3 divide-y divide-line/60 overflow-hidden">
                {CARDS.filter((c) => c.group === g.id).map((c) => {
                  n += 1;
                  return <Row key={c.title} card={c} n={n} />;
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

// One closed row of the list: its number, its name and one line. The fold holds the card as it was written: the intro, the facts and the
// foot. A row opens by a click, Enter or Space on its summary (a native <details>).
function Row(props: { card: Card; n: number }) {
  const { card: c } = props;
  return (
    <details data-cap-row className="cap-row">
      <summary className="flex items-start gap-3 px-4 py-3 hover:bg-ink-800/60">
        <span className="num w-6 shrink-0 pt-px text-[14px] text-fg-faint">{props.n}</span>
        <span className="min-w-0 flex-1 lg:flex lg:gap-6">
          <span className="block text-[14px] font-semibold leading-5 text-fg-strong lg:w-[20rem] lg:shrink-0">{c.title}</span>
          <span className="mt-0.5 block text-[14px] leading-5 text-fg-dim lg:mt-0 lg:flex-1">{c.gist}</span>
        </span>
        <span aria-hidden="true" className="caret shrink-0 pt-0.5 text-fg-faint">
          &#9656;
        </span>
      </summary>
      <div className="space-y-3 border-t border-line/60 bg-ink-900/40 py-4 pl-4 pr-4 lg:pl-[3.25rem] lg:pr-8">
        <p className="flex flex-wrap items-center gap-2 text-[15px] leading-6 text-fg">
          <span className="chip shrink-0 whitespace-nowrap">{c.tag}</span>
          <span className="min-w-0 flex-1">{c.intro}</span>
        </p>
        <ul className="space-y-2">
          {c.points.map((p, k) => (
            <li key={k} className="flex gap-2.5 text-[15px] leading-6 text-fg-dim">
              <span aria-hidden="true" className="num shrink-0 text-fg-faint">
                &ndash;
              </span>
              <span className="min-w-0">{p}</span>
            </li>
          ))}
        </ul>
        <p className="border-t border-line/60 pt-3 text-[15px] leading-6 text-fg-faint">{c.foot}</p>
      </div>
    </details>
  );
}

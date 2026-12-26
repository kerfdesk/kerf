// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The six main functions of the product page, as data (src/components/Features.tsx draws them).
//
// Every label in `backquotes` is the real label of the 1.3 interface (Order: ui/src/components/ChasePanel.tsx and
// components/ticket/*; the positions row: components/PositionActions.tsx; the Connect wallet wizard: components/wizard/* and
// connectWizard.ts; Setup: setupSearch.ts SETUP_TABS and components/setup/*; the MCP block: components/McpPanel.tsx), every flag is one of
// crates/kerf/src/app.rs or l2cli.rs, and the MCP block is what Setup's Copy button writes (crates/kerf/src/mcp.rs `view`). Numbers of fees
// come from config.ts. tests/home-features.test.mjs checks the flags against app.rs and l2cli.rs and parses the JSON.
//
// The text is plain strings: `backquoted` parts are drawn as code, nothing else is markup.

import { FEES } from "./config.ts";

export interface Code {
  /** the language tag shown on the block */
  lang: string;
  /** what a screen reader calls it */
  label: string;
  /** exactly what Copy puts on the clipboard */
  text: string;
}

export interface Step {
  text: string;
  code?: Code;
}

export interface DocLink {
  label: string;
  /** `/docs#...`, or a page of the site */
  href: string;
}

export interface Feature {
  id: string;
  title: string;
  problem: string;
  does: string[];
  enable: { label: "How to enable" | "How to connect"; steps: Step[] };
  /** the one link to the details, and the links of the other functions the card names */
  docs: DocLink;
  alsoDocs: DocLink[];
}

const standard = FEES.markets.standard;
const bps = (x: number): string => x.toFixed(1);

/** What Setup's copy button writes for an MCP client: `JSON.stringify(view.client_config, null, 2)`, with this machine's paths as names. */
export const MCP_CLIENT_BLOCK = JSON.stringify(
  { mcpServers: { kerf: { command: "<full path to kerf>", args: ["--mcp", "--config", "<full path to kerf.toml>"] } } },
  null,
  2,
);

export const FEATURES: Feature[] = [
  {
    id: "bots",
    title: "Your bots: one screen, paper first",
    problem:
      "A bot runs blind in a terminal window. You do not see what it has open, what its fills cost or why an order was refused, and its first lost answer or rate limit comes with real money on the line.",
    does: [
      "The bot keeps its code and changes the address it sends to: Freqtrade, CCXT, the Hyperliquid SDKs or a client of your own. KERF signs, and the bot never holds a key.",
      "The `Bots` screen (F8) shows every bot: its world, status, position, the day's result, what its fills cost and what was refused, with a journal of each.",
      "One address in three worlds: `Paper`, `Replay` (a recorded market) and `Live`. `Chaos` brings in rate limits, lost answers and dropped connections before `Live`. Only a person moves a bot.",
      "Limits are yours to set, or not to set: markets, order and position size, daily loss, silence. `Stop all`, pressed twice, cancels the orders of every bot and leaves the stops of open positions in place.",
    ],
    enable: {
      label: "How to connect",
      steps: [
        {
          text: "Start the desk in `Paper` with the local API on. No wallet is needed.",
          code: { lang: "sh", label: "Command that starts the desk on paper with the local API on", text: "kerf run --paper --api" },
        },
        { text: "Open `Bots` (F8). It asks one thing: how was your bot made? Press `Copy the text` if an AI wrote it, `Get the address` if you wrote it yourself, `Get the file` for Freqtrade, or `Show me` for KERF's own small sample bot." },
        {
          text: "The bot's own address is in what you copied. For the Python SDK it is one line changed; Freqtrade takes one file next to its config.",
          code: { lang: "python", label: "The Python SDK with KERF's address", text: "exchange = Exchange(any_wallet, URL)" },
        },
        { text: "Start the bot as you always do. The window says `Your bot is connected`, and its orders show on the screen as they come. Its name, its markets and its limits are on its card." },
        {
          text: "Open its card. `Checklist` says what is recommended before `Live`: an hour with `Chaos` on in Paper and one in Replay, no order sent twice, the limits set. It is advice: `Move to Live` is yours to press.",
        },
      ],
    },
    docs: { label: "The page for bot builders", href: "/bots" },
    alsoDocs: [],
  },
  {
    id: "smart-maker",
    title: "Smart Maker, Chase Exit, Chase + IOC",
    problem:
      "A market order pays the taker fee: " +
      bps(standard.takerBps) +
      " bps at Hyperliquid's base tier on standard perps. A resting maker order pays " +
      bps(standard.makerBps) +
      " bps, and KERF adds no fee to a Smart Maker you start: " +
      bps(standard.makerBps) +
      " against " +
      bps(standard.takerBps) +
      ".",
    does: [
      "`Smart Maker` is a maker chase: a post-only order that rests at the best price, or a tick inside the spread where there is room, and follows it as the book moves. At urgency `Normal` it takes what is left after 60 s; `Passive` never takes.",
      "`Chase Exit` closes a position the same way, reduce-only. It never goes to market and it may not fill.",
      "`+IOC` makes it `Chase + IOC`: after the book runs a set number of bps against you (default 30), the tail goes out as a reduce-only IOC order.",
      "No builder fee on your own Smart Maker, limit and market orders, on anything that crosses the book, on stop-losses, protective closes and Flatten all.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        { text: "Start KERF. It opens in `Paper`: fills are simulated on live Hyperliquid data, no wallet needed." },
        {
          text: "Pick a market and look at the `Order` panel. It opens on `Smart Maker`. Choose `Buy` or `Sell`, type a size in USD and press the button: it names the side and the size. `More` → `Advanced settings` holds `Max chase`, `Iceberg slice` and the `Anti-Snipe Shield` switch.",
        },
        {
          text: "For a Chase Exit open the `Positions` tab and the three dots on the position's row: they hold `Chase Exit` (and the `25%`, `50%` and `75%` closes at market, reduce-only; `Close` is on the row itself). Switch `+IOC` on to make it `Chase + IOC`: the box that appears is the escalation in bps (2 to 500).",
        },
        {
          text: "For real orders press the `Connect wallet` button in the top bar. It is also in `Setup` → `Account & Mode`, and `Live` opens it while a wallet or the trading agent is missing. Choose `Connect a Hyperliquid wallet`, then `Connect in my browser`: a page there takes the address from your wallet. Or paste the address and press `Continue`.",
        },
        {
          text:
            "The page shows the account and what is on it before anything is signed. Press `Approve with this account` (with a pasted or saved address: `Open in Chrome / Default Browser`, then `Connect wallet & approve`). Your wallet signs two things, in this order. `approveAgent` (`Approve the trading agent`) lets KERF's trade-only agent key place and cancel orders for you: a trade-only agent is a second key that can trade and can never withdraw. `approveBuilderFee` (`Approve the builder fee`) allows KERF's builder fee, capped at " +
            FEES.builderCapPct +
            " and taken only on Passive TWAP and orders a bot asks KERF to fill. Your own orders: $0.",
        },
        {
          text: "In `Setup` → `Account & Mode` press `Unlock & go live on mainnet`, tick both boxes and type `LIVE`. `Lock to Paper` closes it again.",
        },
      ],
    },
    docs: { label: "Details in the docs", href: "/docs#feature-smart-maker" },
    alsoDocs: [
      { label: "Chase Exit", href: "/docs#feature-chase-exit" },
      { label: "Chase + IOC", href: "/docs#feature-chase-ioc" },
    ],
  },
  {
    id: "anti-snipe-shield",
    title: "Anti-Snipe Shield",
    problem:
      "When a leading venue such as Binance or Coinbase moves first, a resting order on Hyperliquid can be filled at the old price by someone who has already seen the move.",
    does: [
      "Per order, the `Anti-Snipe Shield` switch pulls a Smart Maker quote back when the book turns against it, and quotes again after. It needs no feed.",
      "Presets: when BTC or ETH moves fast on Binance or Coinbase, the desk pulls its resting maker quotes and holds the Smart Maker for 5 to 10 s. Stops and positions are never touched.",
      "The feeds are read-only (`fstream.binance.com` for Binance), optional, and off until you agree.",
      "The `Shield` chip of the order form states the core's own status: `ON`, `PAUSED`, `DEGRADED`, `DRY (alerts only)`, `OFF` or `BOOK ONLY`.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        {
          text: "Per order there is nothing to do: in `Order` → `More` → `Advanced settings` the `Anti-Snipe Shield` switch is on for a new Smart Maker.",
        },
        {
          text: "For the presets open `Setup` → `All settings` → `Risk & Execution` → `Anti-Snipe Shield`.",
        },
        {
          text: "Press `Turn on market feeds`. A dialog (`Enable Read-Only Market Feeds`) lists the hosts and asks first; press `Enable Read-Only Feeds`. Or start the desk with the flag:",
          code: { lang: "sh", label: "Command that starts the desk with the read-only feeds on", text: "kerf run --allow-reference-feeds" },
        },
        {
          text: "Switch a preset on and set its move in bps and its window in seconds (the defaults are 15 bps in 2 s, 20 bps in 2 s and 12 bps in 1.5 s).",
        },
        {
          text: "On a live desk a preset only alerts what it would have done until `Armed for a live desk` is on.",
        },
        {
          text: "Read the `Shield` chip of the order form. `BOOK ONLY` means the feeds are off, `DRY (alerts only)` means a live desk that is not armed. A click on the chip resumes the rules while it says `PAUSED`; in every other state it opens this block.",
        },
      ],
    },
    docs: { label: "Details in the docs", href: "/docs#feature-anti-snipe-shield" },
    alsoDocs: [],
  },
  {
    id: "post-trade-tca",
    title: "Post-Trade TCA and L2 Replay",
    problem:
      "A profit-and-loss line does not say what the execution cost. Fees, slippage against the price at the moment you sent the order, and a price that moves against a maker fill seconds later are all inside it.",
    does: [
      "Review (F3) → `Costs` says what trading cost you and where it went: the exchange's fee, the spread, slippage, funding and KERF's own fee, by market and by hour. The `Results` panel has the `Execution Leak Audit (TCA)`: markouts, maker share and stop overrun too.",
      "It is built from your Execution Journal, a file on your disk. Fills are the exchange's own: in Live the desk re-reads `userFillsByTime` after a reconnect and every 60 s while orders work, and books any fill the stream missed.",
      "`L2 Replay Lab` records the real book and trades of one market to a file, then replays your Smart Maker settings on that tape and reports fills, net P&L after fees, drawdown and markouts.",
      "A replay is an estimate: L2 data has no single orders, so your place in the queue is estimated.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        {
          text: "It needs fills, and paper fills count. Place a few orders and open Review (F3) → `Costs`. For the full audit add the `Results` panel (`Panels` → `Results`) and unfold `Execution Leak Audit (TCA)`.",
        },
        {
          text: "For the replay open Review (F3) → `Replay`. Under `Record a market` choose the market and the minutes and press `Record`.",
        },
        {
          text: "When the recording ends, pick it under `Recordings`, set the side and the size and press `Run replay`. `More settings` holds the offset, the latency and the place in the queue.",
        },
        {
          text: "Or do both in a terminal. Public market data only: no account, no key. `kerf record` prints the file it writes; `kerf replay` takes that path or the name of a recording in the recordings folder.",
          code: {
            lang: "sh",
            label: "Commands that record a market and replay the recording",
            text: "kerf record --coin BTC --minutes 30\nkerf replay <recording> --latency-ms 50 --size-usd 100",
          },
        },
      ],
    },
    docs: { label: "Details in the docs", href: "/docs#feature-post-trade-tca" },
    alsoDocs: [{ label: "L2 Replay", href: "/docs#feature-l2-replay" }],
  },
  {
    id: "mcp",
    title: "Local MCP bridge",
    problem: "You want an AI assistant to read your order flow, journal and risk, and perhaps to suggest an order. You do not want it able to place one.",
    does: [
      "MCP (Model Context Protocol) is how an AI client calls local tools. KERF serves thirteen: order book and flow, whales, journal, risk, the cost of an order and of a fill, a script backtest, and five for proposals.",
      "No tool can place, change or cancel an order. With `Read-only` off an assistant can propose one: it waits on the desk, and only you confirm it, with a key or a button. A backtest runs on history only, and only with `--mcp-allow-backtest` and `Read-only` off in Setup.",
      "Off until you switch it on. Every call needs a token and is written to an audit log.",
      "It talks to `127.0.0.1` only.",
    ],
    enable: {
      label: "How to connect",
      steps: [
        { text: "Start the desk and leave it running: the stdio command talks to a running desk." },
        { text: "On a Paper desk open Automation (F4) → `AI assistant` and press `Turn on`: it switches the server on and lets an assistant propose. `Copy the text` gives you the lines for your assistant. Or open `Setup` → `Feeds & MCP` and switch `MCP server` on. Leave `Read-only` on to let an assistant read; switch it off to let it propose orders too. Or start the desk with `kerf run --mcp-server` for one run." },
        {
          text: "For a client that starts a command, press `Copy` in Setup's `MCP client / stdio` row. It writes this block with this machine's real paths in place of the two names in angle brackets:",
          code: { lang: "json", label: "MCP client block", text: MCP_CLIENT_BLOCK },
        },
        { text: "Paste it into the MCP servers configuration of your client, often a file named mcp.json. For a client that speaks HTTP, `Copy` in the `HTTP` row puts the URL and the bearer token on the clipboard." },
        { text: "Check it on the `AI assistant` page: `Test connection` says what the assistant can and cannot do. In `Setup` → `Feeds & MCP` the `Inspector` runs a tool by hand, and the `Audit log` lists every call of an assistant." },
      ],
    },
    docs: { label: "Details in the docs", href: "/docs#mcp" },
    alsoDocs: [],
  },
  {
    id: "safety",
    title: "Safety and native Hyperliquid control",
    problem: "The costly moments are the stop and the exit. They have to work with a thin book, with a Unified account and with a market deployed by a third party.",
    does: [
      "`Live R:R box`: drag entry, stop and targets on the chart. The panel shows the size, the loss at the stop and the reward per target. `Execute` sends the entry with the stop and a take-profit ladder on the exchange.",
      "`BE` moves the exchange stop to breakeven (entry plus fees) on a position in profit.",
      "`Flatten all` cancels the resting orders and closes every perp position with reduce-only IOC orders; its stops and take-profits go with it. The orders are priced inside the oracle corridor (the band around Hyperliquid's reference price outside which an order is refused). It never sells spot that is not a Cash & Carry leg.",
      "Unified accounts and HIP-3 markets (markets deployed by third parties on Hyperliquid) are read as they are. No telemetry.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        {
          text: "R:R box: on the chart open `Draw` → `Long R:R box` (key `Alt+B`) or `Short R:R box`, press at the entry and drag the stop and the targets. In Live `Execute` asks first unless 1-click is unlocked.",
        },
        { text: "BE: in the `Positions` tab open the three dots on a position in profit and press `BE`. Its tooltip names the price the stop will move to." },
        {
          text: "Flatten all: `Flatten all` in the top bar asks first and closes nothing until you confirm. Once `Execution hotkeys` are on in `Setup` → `Risk & Execution` (off by default), `Ctrl+Shift+F` opens the same question. With `Instant Flatten (no confirm)` on there, also off by default, the key flattens at once.",
        },
        { text: "Unified Account: nothing to switch. The desk reads the account's mode from Hyperliquid, and the account selector in the top bar shows it." },
        { text: "HIP-3: add the `HIP-3 Guard` panel (`Panels` → `HIP-3 Guard`) and pick a profile: `STANDARD`, `WEEKEND STRICT` or `SCALP`." },
        { text: "Connections: `Setup` → `Feeds & MCP` → `Connections` lists the hosts the desk has contacted so far. It is the desk's own check, not an independent proof." },
      ],
    },
    docs: { label: "Details in the docs", href: "/docs#feature-flatten-all" },
    alsoDocs: [
      { label: "Live R:R box", href: "/docs#feature-live-rr-box" },
      { label: "BE", href: "/docs#feature-be" },
    ],
  },
];

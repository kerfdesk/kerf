// The six main functions of the product page, as data (src/components/Features.tsx draws them).
//
// Every label in `backquotes` is the real label of the v1.2.1 interface (ORDER ENTRY: ui/src/components/ChasePanel.tsx and
// components/ticket/*; the positions row: components/PositionActions.tsx; the Connect Wallet wizard: components/wizard/* and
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
  /** `/docs#...` */
  href: string;
}

export interface Feature {
  id: string;
  title: string;
  problem: string;
  does: string[];
  enable: { label: "How to enable" | "How to connect"; steps: Step[] };
  /** the one `Details in the docs` link, and the links of the other functions the card names */
  docs: DocLink;
  alsoDocs: DocLink[];
}

const standard = FEES.markets.standard;
const bps = (x: number): string => x.toFixed(1);

/** What Setup's copy button writes for Claude Desktop and the like: `JSON.stringify(view.client_config, null, 2)`, with this machine's paths as names. */
export const MCP_CLIENT_BLOCK = JSON.stringify(
  { mcpServers: { kerf: { command: "<full path to kerf>", args: ["--mcp", "--config", "<full path to kerf.toml>"] } } },
  null,
  2,
);

export const FEATURES: Feature[] = [
  {
    id: "smart-maker",
    title: "Smart Maker, Chase Exit, Chase + IOC",
    problem:
      "A market order pays the taker fee: " +
      bps(standard.takerBps) +
      " bps at Hyperliquid's base tier on standard perps. A resting maker order pays " +
      bps(standard.makerBps) +
      " bps, plus KERF's builder fee (an app's fee on top of the exchange fee, capped by you) of " +
      bps(standard.kerfBuilderBps) +
      " bps: " +
      bps(standard.makerBps + standard.kerfBuilderBps) +
      " against " +
      bps(standard.takerBps) +
      ".",
    does: [
      "`Smart Maker` is a maker chase: a post-only order that rests at the best price and follows it as the book moves. It never crosses the spread.",
      "`Chase Exit` closes a position the same way, reduce-only. It never goes to market and it may not fill.",
      "`+IOC` makes it `Chase + IOC`: after the book runs a set number of bps against you (default 30), the tail goes out as a reduce-only IOC order.",
      "No builder fee on stop-losses, protective closes and FLATTEN ALL.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        { text: "Start KERF. It opens in `PAPER`: fills are simulated on live Hyperliquid data, no wallet needed." },
        {
          text: "Pick a market and look at `ORDER ENTRY`. It opens on the `Maker` tab, which is the Smart Maker. Choose `Buy / Long` or `Sell / Short`, type a size in USD and press the button at the foot. `Advanced execution` holds `Max chase`, `Iceberg slice` and the `Anti-Snipe Shield` switch.",
        },
        {
          text: "For a Chase Exit open the `Positions` tab and press `More` on the position's row: it holds `Chase Exit` (and the `25%` and `75%` closes at market, reduce-only; `Close` and `50%` are on the row itself). Switch `+IOC` on to make it `Chase + IOC`: the box that appears is the escalation in bps (2 to 500).",
        },
        {
          text: "For real orders press the `Connect wallet` button in the top bar. It is also in `Setup` → `Account & Mode`, and `LIVE` opens it while a wallet or the trading agent is missing. Choose `Connect Hyperliquid Wallet`, paste your public address, press `Continue`.",
        },
        {
          text:
            "In the `Approve` step press `Open in Chrome / Default Browser` (the desk's own window has no wallet extension; in a browser tab the button is `Connect wallet & approve`). Your wallet signs two things, in this order. `approveAgent` (`Approve the trading agent`) lets KERF's trade-only agent key place and cancel orders for you: a trade-only agent is a second key that can trade and can never withdraw. `approveBuilderFee` (`Approve the builder fee`) allows KERF's builder fee, capped at " +
            FEES.builderCapPct +
            " of an order. Without it Hyperliquid rejects the orders.",
        },
        {
          text: "In `Setup` → `Account & Mode` press `Unlock & Go Live on Mainnet`, tick both boxes and type `LIVE`. `Lock to PAPER` closes it again.",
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
      "The `Shield` chip states the core's own status: `ON`, `PAUSED`, `DEGRADED`, `DRY (alerts only)`, `OFF` or `BOOK ONLY`.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        {
          text: "Per order there is nothing to do: in `ORDER ENTRY` → `Advanced execution` the `Anti-Snipe Shield` switch is on for a new Smart Maker form. The folded row says `Anti-Snipe on` or `Anti-Snipe off`.",
        },
        {
          text: "For the presets click the `Shield` chip beside `ORDER ENTRY`. It opens `Setup` → `Risk & Execution` → `Anti-Snipe Shield`, an Advanced setting, and switches Setup to `Advanced` for you. From Setup itself, use the `Basic` / `Advanced` switch.",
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
          text: "Read the `Shield` chip beside `ORDER ENTRY`. `BOOK ONLY` means the feeds are off, `DRY (alerts only)` means a live desk that is not armed. A click on the chip resumes the rules while it says `PAUSED`; in every other state it opens this block.",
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
      "`Execution Leak Audit (TCA)` in the `Analytics` tab: fees, slippage against arrival, markouts, maker share, funding and stop overrun, and one sentence that names the largest cost.",
      "It is built from your Execution Journal, a file on your disk. Fills are the exchange's own: in Live the desk re-reads `userFillsByTime` after a reconnect and every 60 s while orders work, and books any fill the stream missed.",
      "`L2 Replay Lab` records the real book and trades of one market to a file, then replays your Smart Maker settings on that tape and reports fills, net P&L after fees, drawdown and markouts.",
      "A replay is an estimate: L2 data has no single orders, so your place in the queue is estimated.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        {
          text: "TCA needs fills, and paper fills count. Place a few orders, open the `Analytics` tab of the bottom panel and unfold `Execution Leak Audit (TCA)`.",
        },
        {
          text: "For the replay open the `Replay Lab` tab (it is called `Scripts` while `Experimental / Labs modules` is on in `Setup` → `Workspace`). It records the market on the chart: set the minutes and press `Record L2`.",
        },
        {
          text: "When the recording ends, pick it in the list, set `Size`, `Offset` and `Latency` and press `Run replay`.",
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
    id: "vps",
    title: "Your own VPS: --headless and Docker",
    problem: "A desk on a laptop is up only while the laptop is. Its agent key lives on the machine you browse the web with.",
    does: [
      "`kerf run --headless` runs the engine with no window and no browser on a Linux x86_64 server.",
      "The desk listens on `127.0.0.1:8787` only. You reach it through an SSH tunnel; no port is published.",
      "The agent key stays on the server, in an encrypted vault. Your main key stays in your wallet.",
      "Docker only builds the binary. There is no runtime image.",
    ],
    enable: {
      label: "How to connect",
      steps: [
        {
          text: "Get the Linux binary: the `linux-x64` archive of the latest release, or build it from a git checkout. The build leaves `out/kerf` and `out/kerf.sha256`.",
          code: { lang: "sh", label: "Command that builds the Linux binary in a pinned container", text: "docker build -f Dockerfile.headless -o out ." },
        },
        {
          text: "Copy `kerf` to the server. Set `KERF_VAULT_PASSWORD` (12 characters or more) first, so the agent key goes into the encrypted vault, and set it again at each start. Without a vault password or a keyring the key is a plain file that only the account can read, and Setup says so.",
          code: { lang: "sh", label: "Commands that start the desk on the server", text: "chmod +x kerf\n./kerf run --headless --paper" },
        },
        {
          text: "Add `--live` only after the account is set up, and `--api` to switch the automation API on. In a second shell on the server, with the same config folder, print the sign-in link `http://127.0.0.1:8787/?k=...`:",
          code: { lang: "sh", label: "Command that prints the sign-in link", text: "./kerf attach --print" },
        },
        {
          text: "On your own machine open the tunnel. Use the same port on both sides: the desk accepts only its own port as the origin of a page.",
          code: { lang: "sh", label: "Command that opens the SSH tunnel", text: "ssh -N -L 8787:127.0.0.1:8787 user@vps" },
        },
        {
          text: "Open the link from the server in your browser. `Connect wallet` signs in that tab with your wallet extension. Do not press `Open in Chrome / Default Browser`: on a server it acts on the server. Never publish port 8787: no reverse proxy, no firewall rule, no public tunnel.",
        },
      ],
    },
    docs: { label: "Details in the docs", href: "/docs#quick-start" },
    alsoDocs: [],
  },
  {
    id: "mcp",
    title: "Local MCP bridge",
    problem: "You want an AI assistant to read your order flow, journal and risk, and perhaps to suggest an order. You do not want it able to place one.",
    does: [
      "MCP (Model Context Protocol) is how an AI client such as Claude Desktop or Cursor calls local tools. KERF serves eleven: order book and flow, whales, journal, risk, a script backtest, and five for proposals.",
      "No tool can place, change or cancel an order. With `Read-only` off an assistant can propose one: it waits on the desk, and only you confirm it, with a key or a button. A backtest runs on history only, and only with `--mcp-allow-backtest` and `Read-only` off in Setup.",
      "Off until you switch it on. Every call needs a token and is written to an audit log.",
      "It talks to `127.0.0.1` only.",
    ],
    enable: {
      label: "How to connect",
      steps: [
        { text: "Start the desk and leave it running: the stdio command talks to a running desk." },
        { text: "On a PAPER desk open `Connect your AI` in Desk Health and press `Turn on`: it switches the server on and lets an assistant propose. Or open `Setup` → `Feeds & MCP` and switch `MCP server` on. Leave `Read-only` on to let an assistant read; switch it off to let it propose orders too. Or start the desk with `kerf run --mcp-server` for one run." },
        {
          text: "In the `Claude Desktop / stdio` row press `Copy`. It writes this block with this machine's real paths in place of the two names in angle brackets:",
          code: { lang: "json", label: "MCP client block for Claude Desktop and similar clients", text: MCP_CLIENT_BLOCK },
        },
        { text: "Paste it into the MCP servers configuration of your client. For a client that speaks HTTP, `Copy` in the `HTTP` row puts the URL and the bearer token on the clipboard." },
        { text: "Check it with `Connect your AI` in Desk Health: `Test connection` says what the assistant can and cannot do. In `Setup` → `Feeds & MCP` the `Inspector` runs a tool by hand, and the `Audit log` lists every call, yours and the assistant's." },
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
      "`FLATTEN ALL` cancels every order and closes every position with reduce-only IOC orders, priced inside the oracle corridor (the band around Hyperliquid's reference price outside which an order is refused). It never sells spot that is not a Cash & Carry leg.",
      "Unified accounts and HIP-3 markets (markets deployed by third parties on Hyperliquid) are read as they are. No telemetry.",
    ],
    enable: {
      label: "How to enable",
      steps: [
        {
          text: "R:R box: on the chart open `Draw` → `Long R:R box` (key `Alt+B`) or `Short R:R box`, click the entry and drag the stop and the targets. In Live `Execute` asks first unless 1-click is unlocked.",
        },
        { text: "BE: in the `Positions` tab press `BE` on a position in profit. Its tooltip names the price the stop will move to." },
        {
          text: "FLATTEN ALL: the button in the top bar opens the `Flatten all` dialog and closes nothing until you confirm. Once `Execution hotkeys` are on in `Setup` → `Risk & Execution` (off by default), `Ctrl+Shift+F` opens the same dialog. With `Instant Flatten (no confirm)` on there, also off by default, the key flattens at once.",
        },
        { text: "Unified Account: nothing to switch. The desk reads the account's mode from Hyperliquid, and the account selector in the top bar shows it." },
        { text: "HIP-3: open the `HIP-3 Guard` tab and pick a profile: `STANDARD`, `WEEKEND STRICT` or `SCALP`." },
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

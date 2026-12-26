// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The command line of the release named in src/config.ts: which file is which, where the config lives, and one table per group of
// commands. Every command, flag and default was read from crates/kerf/src/app.rs (Cli, RunArgs, Command), crates/kerf/src/l2cli.rs
// (record, replay), crates/kerf/src/cli.rs (what each command does) and crates/kerf/src/places.rs (where the config is looked for).
// tests/docs.test.mjs reads those files and checks every flag printed here. Backticks in a text mark code (see parts.tsx, Rich).
// No imports on purpose: Node loads this file as it is.

export interface Binary {
  id: string;
  file: string;
  platform: string;
  what: string;
}

export const BINARIES: Binary[] = [
  {
    id: "kerf-exe",
    file: "kerf.exe",
    platform: "Windows x64",
    what: "The desk. A GUI program with no console window: a double click starts it in Paper, in a window of its own (the system's WebView2). Started from a terminal with arguments, it prints into that terminal.",
  },
  {
    id: "kerf-cli",
    file: "kerf-cli.exe",
    platform: "Windows x64",
    what: "The same program built as a console application, for terminals and scripts (`kerf-cli doctor`, `kerf-cli bench`, `kerf-cli run ...`). It sits next to `kerf.exe` in the release zip. On Windows type `kerf-cli` where this page says `kerf`.",
  },
  {
    id: "kerf-macos",
    file: "kerf",
    platform: "macOS arm64 (Apple silicon)",
    what: "One binary. The desk opens in a window of its own (the system's WebKit).",
  },
  {
    id: "kerf-linux",
    file: "kerf",
    platform: "Linux x64",
    what: "One binary. The desk is shown in the system browser, so it needs no GTK or WebKit and runs on a server. It needs glibc 2.31 or newer and no other library; checked on Ubuntu 22.04, Ubuntu 24.04 and Debian 12. Made by the release workflow, and by `Dockerfile.headless` (see Quick start, your own server).",
  },
  {
    id: "kerf-browser",
    file: "a browser build",
    platform: "any",
    what: "A binary built without the `native-window` feature (the Linux build is one) shows the desk in the system browser. `kerf build-info` prints `window=browser` for it. `--browser` does the same for one run of any build, and `mode = \"browser\"` under `[window]` in `kerf.toml` does it always.",
  },
];

/** Where `kerf.toml` is looked for, in this order (crates/kerf/src/places.rs). */
export const CONFIG_ORDER: string[] = [
  "`--config <file>`, or the `KERF_CONFIG` variable.",
  "Portable mode: a `kerf.toml` (or the older `hl-edge.toml`) that already sits next to the executable. Only when that folder is no system or program folder and a file can really be written there.",
  "Your user folder, made at the first start: `%APPDATA%\\kerf` on Windows, `~/Library/Application Support/kerf` on macOS, `$XDG_CONFIG_HOME/kerf` or `~/.config/kerf` on Linux.",
];

export const CONFIG_NOTE = "The working directory is never searched: a shortcut that starts in `C:\\Windows\\System32` keeps its files in the user folder.";

export interface ConfigFile {
  id: string;
  file: string;
  what: string;
}

/** The files a desk keeps next to its `kerf.toml`. */
export const FILES: ConfigFile[] = [
  {
    id: "file-log",
    file: "kerf.log, kerf.log.1",
    what: "The log of every desk, however it was started. Each file stops at 8 MiB: a full `kerf.log` becomes `kerf.log.1`. Readable by your account only. A desk with no window also writes its sign-in address here.",
  },
  { id: "file-lock", file: "kerf.lock", what: "One desk runs per config folder, whatever its port. A second start shows the running desk and exits, and writes nothing." },
  { id: "file-ext-tokens", file: "kerf-ext-read.token, kerf-ext.token", what: "The two tokens of the local automation API: Read-Only and Trade. Made when the API is switched on." },
  { id: "file-hook", file: "kerf-hook.secret", what: "The secret that signs webhook requests." },
  { id: "file-mcp", file: "kerf-mcp.token, kerf-mcp-audit.jsonl", what: "The token of the MCP server, and its audit log: one line per call." },
  {
    id: "file-proposals",
    file: "kerf-proposals.json, kerf-proposals-log.json",
    what: "The limits of agent proposals, and the last 300 finished proposals with their fills. A proposal that waits when a desk is killed leaves a `kerf-proposals-pending-<pid>-<core>.json` that the next start finishes as cancelled.",
  },
  {
    id: "file-theme",
    file: "kerf-theme.toml, kerf-theme.toml.bak",
    what: "The look of the desk. Setup -> Workspace -> Appearance writes it, and `Back to default` renames it to `.bak`. A desk repaints when the file is saved.",
  },
  {
    id: "file-keys",
    file: "kerf-keys.vault, kerf-agent-<network>.key",
    what: "The agent key, when no system credential store holds it: the encrypted vault (needs `KERF_VAULT_PASSWORD` or `KERF_VAULT_PASSWORD_FILE`), else a plain file readable by your account only. `kerf.toml` names the key and never holds it.",
  },
  { id: "file-recordings", file: "recordings/", what: "The `.kl2` files of `kerf record` and of the Replay Lab." },
  { id: "file-recording-ring", file: "recording/<network>/", what: "The market data recording: a ring of segment files, 64 MiB unless you choose 1, 2, 5, 10 or 20 GiB in Setup -> Workspace." },
];

export interface CliFlag {
  /** the flag as typed, with its value */
  flag: string;
  /** what it takes when you leave it out */
  default?: string;
  what: string;
}

export interface CliCommand {
  id: string;
  /** how it is typed, after `kerf` */
  name: string;
  what: string;
  flags: CliFlag[];
  example: string;
}

export interface CliGroup {
  id: string;
  title: string;
  lead: string;
  commands: CliCommand[];
}

export const CLI_GROUPS: CliGroup[] = [
  {
    id: "start",
    title: "Start the desk",
    lead: "With no command, KERF starts the desk in Paper on mainnet market data, whatever network the header last chose. Only one desk runs per config folder.",
    commands: [
      {
        id: "cmd-run",
        name: "run",
        what: "Starts the desk. With neither `--paper` nor `--live` the mode is `exec_mode` of `kerf.toml`, `paper` by default. `--live` falls back to Paper, and says why in the log, when Live is not available yet (no account address, no agent key, mainnet lock closed).",
        flags: [
          { flag: "--network testnet|mainnet", default: "mainnet for Paper, the config's `network` for Live", what: "The network of this run. A Paper start without it is on mainnet market data, whatever the header last chose or `network` says. A Live start is refused when the header was last switched to the other network." },
          { flag: "--paper", what: "Simulate execution locally against live market data. Conflicts with `--live`." },
          { flag: "--live", what: "Send real orders signed by the agent wallet." },
          { flag: "--bind <addr>", default: "`bind` in the config, `127.0.0.1:8787`", what: "Where the desk listens. Loopback only: any other address stops the start." },
          { flag: "--browser", what: "Show the desk in the system browser instead of its own window. Conflicts with `--headless`." },
          { flag: "--headless", what: "Show nothing. The address is printed and written to `kerf.log`. While no page is attached the core builds nothing for one. Older name: `--no-open`." },
          {
            flag: "--allow-reference-feeds",
            what: "Also read the public market data of Binance, Bybit, OKX and Coinbase: reference prices, the Perp Pulse, News-to-Trade headlines. Read-only, no key, no order. Off unless given or switched on in Setup; the flag wins over the switch.",
          },
          {
            flag: "--allow-top-traders",
            what: "Also read Hyperliquid's public leaderboard file for Top traders in X-Ray: the best traders by profit and their positions. Read-only, no key, no order. It adds one outside host, `stats-data.hyperliquid.xyz`, about 39 MB an hour. Off unless given or switched on in Setup; the flag wins over the switch.",
          },
          { flag: "--api", what: "Switch the local automation API (`/api/ext/v1`) on for this run, without a click in Setup and without writing `kerf.toml`. Its tokens are made if missing and stay mandatory." },
          { flag: "--mcp-server", what: "Switch the MCP server on for this run (read-only unless Setup says otherwise). Its token stays mandatory." },
          { flag: "--mcp-allow-backtest", what: "Let the MCP server offer backtests of KERF Script, still only with read-only switched off in Setup (Feeds & MCP)." },
        ],
        example: "kerf run --network mainnet --paper",
      },
      {
        id: "cmd-mcp",
        name: "--mcp",
        what: "Serves the running desk's MCP server over stdio, for an AI client that starts a program. The tools read the desk and, with `Read-only` off in Setup, propose orders that a person confirms; none places an order. MCP must be switched on in Setup first. Takes no command and prints nothing but the protocol.",
        flags: [{ flag: "--config <file>", default: "see Where the config lives", what: "The config of the desk to talk to." }],
        example: "kerf --mcp --config \"<full path to kerf.toml>\"",
      },
      {
        id: "cmd-attach",
        name: "attach",
        what: "Opens the desk that runs on this config in the system browser, signed in. A headless desk shows nothing until someone attaches. With `--print` it only prints the sign-in link (`http://127.0.0.1:8787/?k=<secret>`): treat it like a password.",
        flags: [{ flag: "--print", what: "Print the sign-in link instead of opening it." }],
        example: "kerf attach --print",
      },
    ],
  },
  {
    id: "look",
    title: "Look and measure",
    lead: "Nothing here can place an order. They work next to a running desk.",
    commands: [
      {
        id: "cmd-scan",
        name: "scan",
        what: "Read-only check of market discovery: the dexs, the markets with their asset ids, fees and growth mode (the most traded first), the live book over REST, and six seconds of WebSocket data.",
        flags: [
          { flag: "--network testnet|mainnet", default: "mainnet", what: "The network to read." },
          { flag: "--dex <name>", default: "xyz", what: "The HIP-3 dex to list. An empty value lists validator perps." },
          { flag: "--limit <n>", default: "15", what: "Rows of the market table to print." },
          { flag: "--book <coin>", default: "the most traded market", what: "The market to probe over REST and WebSocket." },
        ],
        example: "kerf scan --dex xyz --limit 5",
      },
      {
        id: "cmd-doctor",
        name: "doctor",
        what: "Signs a series of the requests the desk sends (orders with and without the builder field, scheduled cancels, modifies, cancels, stops, leverage, the referral code, both approvals) with a throw-away key that no account knows. The exchange refuses each one, and its refusal names the address it recovered from the signature. If that is the key's own address, the signing is right. Nothing can trade. Ends with `OK: the exchange recovered our address from every signature.`, or names the checks that failed.",
        flags: [{ flag: "--network testnet|mainnet", default: "testnet", what: "`mainnet` runs the same check in the mainnet signing domain. Nothing is placed on either." }],
        example: "kerf doctor --network testnet",
      },
      {
        id: "cmd-bench",
        name: "bench",
        what: "Measures the engine's own overhead on this machine: signing an order, the Smart Maker decision, the Anti-Snipe Shield, and a soak of the core. Microseconds on top of the network, not a network latency.",
        flags: [],
        example: "kerf bench",
      },
      {
        id: "cmd-build-info",
        name: "build-info",
        what: "Prints what this binary was built with: version, build kind, builder address, repository, window. See Verify what you run.",
        flags: [],
        example: "kerf build-info",
      },
    ],
  },
  {
    id: "bots-server",
    title: "Bots and a server",
    lead: "`bots` talks to the desk running on this config; `server` installs KERF as a service of a Linux server with systemd and needs sudo. See docs/bots.md and docs/server.md.",
    commands: [
      {
        id: "cmd-bots",
        name: "bots new | list | checklist",
        what: "`new` makes a bot token on the running desk and prints its address (Live is reached through the checklist only); `list` shows the desk's bots (id, name, world, markets); `checklist <id>` shows a bot's checklist to Live.",
        flags: [
          { flag: "--name <name>", what: "The bot's name, as the desk shows it." },
          { flag: "--mode paper|replay", default: "paper", what: "The world it starts in." },
          { flag: "--tape <file>", what: "The recording a Replay bot plays (a file of the recordings folder)." },
          { flag: "--coins BTC,ETH", default: "BTC", what: "Its markets." },
          { flag: "--max-order-usd", default: "100", what: "The largest order, USD." },
          { flag: "--max-position-usd", default: "500", what: "The largest position, USD." },
          { flag: "--max-day-loss-usd", default: "50", what: "The day's loss at which its orders are cancelled, USD." },
          { flag: "--chaos", what: "With Chaos on, as the checklist needs before Live." },
          { flag: "--ack-host-risk", what: "The person knows the bot runs on the same host as the desk." },
        ],
        example: "kerf bots new --name mm --coins BTC --chaos",
      },
      {
        id: "cmd-server",
        name: "server install | status | as | live | uninstall",
        what: "`install` makes a system user, puts the desk on 127.0.0.1 in Paper under systemd, with agent keys in the encrypted vault, approved for 30 days; `status` says whether it runs and when its agent lapses; `as <command>` runs a kerf command as the desk's user; `live on|off` starts it in Live or back in Paper; `uninstall` removes the service and keeps the data.",
        flags: [
          { flag: "--user", default: "kerf", what: "The system user the desk runs as (install)." },
          { flag: "--port", default: "8787", what: "The desk's port on 127.0.0.1 (install)." },
          { flag: "--network mainnet|testnet", default: "mainnet", what: "The network of the desk's account (install)." },
          { flag: "--dry", what: "Print what install would do and change nothing." },
        ],
        example: "sudo ./kerf server install --dry",
      },
    ],
  },
  {
    id: "account",
    title: "Config, account and keys",
    lead: "`init`, `agent-new` and `mainnet-live unlock | lock` write into the config folder, so they are refused while a desk runs there: use Setup in the desk, or quit it first.",
    commands: [
      {
        id: "cmd-init",
        name: "init",
        what: "Writes a default `kerf.toml`. Says `already exists` and changes nothing when there is one.",
        flags: [],
        example: "kerf init",
      },
      {
        id: "cmd-agent-new",
        name: "agent-new",
        what: "Generates the trade-only agent (API) wallet on this machine and prints its address. The key goes into the system's credential store, else the encrypted vault, else a plain file readable by your account only; `kerf.toml` names it. The address still has to be approved by your account: the Connect Wallet wizard does that in two signatures.",
        flags: [
          { flag: "--network testnet|mainnet", default: "testnet", what: "Each network has an agent key of its own." },
          { flag: "--force", what: "Replace an existing agent key. The new agent has to be approved again." },
        ],
        example: "kerf agent-new --network mainnet",
      },
      {
        id: "cmd-mainnet-live",
        name: "mainnet-live",
        what: "Opens or closes the mainnet Live lock (`allow_mainnet_live` in `kerf.toml`) without editing the file. `unlock` asks you to type `LIVE`. `status` only reads and works next to a running desk. Setup does the same from its Go live step.",
        flags: [
          { flag: "unlock | lock | status", what: "What to do." },
          { flag: "--yes", what: "Do not ask to type `LIVE` before unlocking (for scripts)." },
        ],
        example: "kerf mainnet-live status",
      },
      {
        id: "cmd-approve",
        name: "approve-agent, approve-builder-fee",
        what: "Testnet helpers: the two approvals signed with your main key, read from the `HL_MAIN_KEY` variable for that one command. They are the only code that reads a main key. Mainnet is refused without `--yes-mainnet`: approve in the desk instead, where your browser wallet signs.",
        flags: [
          { flag: "--network testnet|mainnet", default: "testnet", what: "The network to approve on." },
          { flag: "--yes-mainnet", what: "Read the main key for mainnet too." },
        ],
        example: "kerf approve-agent --network testnet",
      },
      {
        id: "cmd-verify-builder",
        name: "verify-builder",
        what: "Live check on testnet with one small real order: does an order keep its builder fee after `batchModify`? Testnet only: mainnet is refused because the check places an order.",
        flags: [
          { flag: "--network testnet", default: "testnet", what: "Testnet only." },
          { flag: "--coin <market>", default: "BTC", what: "The market to use." },
          { flag: "--usd <n>", default: "12", what: "Order size in USD. At least 10." },
          { flag: "--passive-secs <n>", default: "20", what: "How long to wait for a passive fill before an IOC replacement forces one." },
        ],
        example: "kerf verify-builder --coin BTC --usd 12",
      },
    ],
  },
  {
    id: "record",
    title: "Record and replay",
    lead: "The L2 Replay Lab from the command line. Recording reads public market data only. Replay reads a file and talks to nobody.",
    commands: [
      {
        id: "cmd-record",
        name: "record",
        what: "Records the L2 book and every trade of one market into a `.kl2` file. Public market data only: no account, no key. Ctrl+C ends it early and keeps what was recorded.",
        flags: [
          { flag: "--coin <market>", what: "The market: `BTC`, a HIP-3 market like `xyz:NVDA`, or a spot pair's name. Required." },
          { flag: "--minutes <n>", default: "30", what: "How long to record, 1 to 240." },
          { flag: "--out <file>", default: "the `recordings` folder next to the config, as `BTC-mainnet-20261201-153012.kl2`", what: "The file to write." },
          { flag: "--network testnet|mainnet", default: "mainnet", what: "Read-only market data on either." },
          { flag: "--allow-reference-feeds", what: "Also records the best bid and ask of the market's perp on Binance, so a replay can read the venue that moves first. Public market data of Binance: off unless asked for." },
        ],
        example: "kerf record --coin BTC --minutes 10",
      },
      {
        id: "cmd-replay",
        name: "replay <file>",
        what: "Replays a recording: what the desk's Smart Maker settings would have got on that tape, as a readable report or as JSON. The file is a path, or the name of one in the recordings folder.",
        flags: [
          { flag: "--latency-ms <n>", default: "50", what: "One way, decision to effect at the exchange. Answers and fills come back as late." },
          { flag: "--strategy smart_maker|join", default: "smart_maker", what: "What trades: the desk's Smart Maker, or a plain post-only order at the best price." },
          { flag: "--side buy|sell|both", default: "buy", what: "Which side quotes. `both` runs one engine per side." },
          { flag: "--size-usd <n>", default: "100", what: "The size of one order, in USD. When it is filled the next one starts." },
          { flag: "--offset-ticks <n>", default: "0", what: "Smart Maker: ticks behind the best price. 0 joins it." },
          { flag: "--anti-snipe on|off", default: "on", what: "Smart Maker: the Anti-Snipe Shield." },
          { flag: "--urgency passive|normal|urgent|now", default: "passive", what: "Smart Maker: how hard an order pushes for its fill. `passive` never takes; `now` takes at once." },
          { flag: "--every-s <n>", default: "0", what: "Start a new order every this many seconds, the one before it filled or not. 0: when the one before it is filled." },
          { flag: "--cancel-model proportional|pessimistic|optimistic", default: "proportional", what: "Where size that leaves a level without a trade is taken from." },
          { flag: "--tier standard|pro|desk", default: "standard", what: "The account's volume tier, which sets KERF's builder fee." },
          { flag: "--referral", what: "The account is bound to KERF's referral code (waives the builder fee from Pro up)." },
          { flag: "--fills <n>", default: "10", what: "Rows of the fill table in the readable report. 0: none." },
          { flag: "--json", what: "Print the report as JSON." },
        ],
        example: "kerf replay BTC-mainnet-20261201-153012.kl2 --side both --json",
      },
    ],
  },
];

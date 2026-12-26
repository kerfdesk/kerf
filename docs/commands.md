# Commands

Every command takes `--config <file>` (default: the `KERF_CONFIG` variable; else a `kerf.toml`
next to the executable, when that folder can be written and is no system or program folder; else
`kerf.toml` in your user folder; the working directory is never searched, see [Where the settings are](#where-the-settings-are)).

`kerf --help` starts with how to start (run `kerf` with nothing after it: Paper mode, nothing is sent to
the exchange) and lists the commands a person uses. Four testnet and developer commands, `bench`,
`approve-agent`, `approve-builder-fee` and `verify-builder`, are left out of that list; they still run,
the foot of the help names them and points here, and the table below has them all.

| Command | Purpose |
| --- | --- |
| *(no arguments)* | Start the desk in paper mode on mainnet market data (never the network last chosen in the header, never `network` in `kerf.toml`); the window (or the browser) opens |
| `run [--network testnet\|mainnet] [--paper\|--live] [--bind 127.0.0.1:8787] [--browser\|--headless] [--allow-reference-feeds] [--allow-top-traders] [--mcp-allow-backtest] [--api] [--mcp-server]` | Start the desk. Without `--network`: a Paper start is on mainnet market data (`kerf run`, `kerf run --headless` and a double click alike); a Live start follows `network` in `kerf.toml`, and is refused when the header was last switched to the other network. Only loopback addresses are accepted. `--browser`: show the desk in the system browser instead of the window. `--headless` (older name `--no-open`): show nothing, the sign-in link goes to the console and `kerf.log`. `--allow-reference-feeds`: also read Binance, Bybit, OKX and Coinbase public market data and take News-to-Trade headlines, read-only (see [Order book, chart and tape](features.md#order-book-chart-and-tape)). `--allow-top-traders`: also read Hyperliquid's public leaderboard file (`stats-data.hyperliquid.xyz`, about 39 MB an hour) for Top traders in X-Ray: the best traders by profit and their positions, read-only (see [Features](features.md)); it wins over the switch in Setup. `--mcp-allow-backtest`: the MCP server may offer backtests (with read-only off in Setup). `--api`, `--mcp-server`: switch the automation API, or the MCP server, on for this run only, without a click in Setup and without writing `kerf.toml`; their tokens are made next to the config if they are not there yet and stay mandatory |
| `--mcp` | The running desk's MCP server over stdio, for an AI client that starts a program (see [Rules, MCP and the desk](features.md#rules-mcp-and-the-desk)). The tools read the desk by default; with `May propose orders` on, an agent can propose an order that a person confirms on the desk, and no tool places one. It talks to the desk on the config's address only (`--bind 127.0.0.1:<port>` for a desk that was started with another; Setup's Copy adds it), prints nothing but the protocol, and needs MCP switched on in Setup |
| `scan [--network mainnet] [--dex xyz] [--limit 15] [--book xyz:NVDA]` | Read-only check of discovery: asset ids, fees, growth mode, live book and streams |
| `doctor [--network testnet\|mainnet]` | Check against the real API (testnet by default) that every request format is signed correctly, with a throw-away key no account knows: every request is refused, nothing is placed |
| `verify-builder [--coin BTC] [--usd 12] [--passive-secs 20]` | Live testnet check with real orders: does `batchModify` keep the builder code? Before any order it checks the builder address (standard / Manual mode, >= 100 USDC perps account value) |
| `bench` | The engine's own overhead of signing, the Smart Maker decision and the shield, in microseconds: the cost on top of the network, not a network latency |
| `attach [--print]` | Open the desk that runs on this config (a headless one included) in the system browser, signed in; `--print` only prints the sign-in link. Says what to do when no desk runs there |
| `record --coin BTC [--minutes 30] [--out file] [--network mainnet]` | Record the L2 book and every trade of one market into a `.kl2` file (1 to 240 minutes; default folder: `recordings` next to the config). Public market data only: no account, no key; Ctrl+C ends it early and keeps what was recorded. See [L2 Replay Lab](features.md#l2-replay-lab) |
| `replay <file> [--latency-ms 50] [--strategy smart_maker\|join\|chase_hl] [--side buy\|sell\|both] [--size-usd 100] [--offset-ticks 0] [--anti-snipe on\|off] [--cancel-model proportional\|pessimistic\|optimistic] [--tier standard\|pro\|desk] [--referral] [--fills 10] [--json]` | Replay a recording: what the desk's Smart Maker settings would have got on that tape, as a readable report or JSON. Reads a file and talks to nobody |
| `cost reconcile --address 0x... [--network mainnet] [--days N] [--max-fills 200000] [--out file]` | Check the desk's cost calculation against the exchange on any account's public fill history (no key, reads only): every fill is priced from the account's own fee schedule (`userFees`) and compared with the fee Hyperliquid reported, fill by fill and in total. It reads `userFillsByTime` page by page until the history ends, says how far back it reached, and names what it could not price by the schedule: fills the protocol settled at no fee (a backstop liquidation, a spot dust conversion), days of an older fee schedule (priced at rates fitted to those days' own fills, and marked so), fees paid in a token. `--out` writes the report as JSON without the address |
| `build-info` | What the binary carries: version, build kind, builder address, repository, and `window=native` or `window=browser` |
| `init`, `agent-new [--network] [--force]` | Write a default config; generate the agent wallet on this machine, into the credential store or the vault when there is one (see [Trust model](trust-model.md#trust-model)) |
| `mainnet-live unlock | lock | status [--yes]` | Open or close the mainnet Live lock (`allow_mainnet_live` in `kerf.toml`) without editing the file: `unlock` asks for the word `LIVE` (`--yes` skips the question, for scripts), `status` only reads. `unlock` and `lock` are refused next to a running desk, whose Setup does the same from its Go Live step |
| `bots new --name <name> [--mode paper\|replay] [--tape <file>] [--coins BTC,ETH] [--max-order-usd 100] [--max-position-usd 500] [--max-day-loss-usd 50] [--chaos] [--ack-host-risk]`, `bots list`, `bots checklist <id>` | Make a bot token on the desk running on this config and print its address (Live is reached through the checklist only); list the desk's bots; show a bot's checklist to Live. See [bots.md](bots.md) |
| `server install [--user kerf] [--port 8787] [--network mainnet\|testnet] [--dry]`, `server status`, `server as <command>`, `server live on\|off`, `server uninstall` | Linux with systemd, with sudo: install KERF as a service (Paper, 127.0.0.1, agents for 30 days), its state, a kerf command as the desk's user, Live or back to Paper, remove it (the data stays). See [server.md](server.md) |
| `approve-agent`, `approve-builder-fee` | Testnet helpers: the two approvals signed with the main key from `$HL_MAIN_KEY`. Mainnet is refused without `--yes-mainnet`; approve from the browser wallet in Setup instead |

## How the desk starts

On Windows, double-click `kerf.exe`. The start is in paper mode on mainnet market data and opens the
desk in a window of its own, whatever network the header was last switched to (`--network testnet`
gives paper on testnet for one run; switching the header in a running desk works for that session).
A first start (no account, no agent key, a desk never welcomed before) shows the live Paper desk and asks three questions, one press each (what you trade, how long you hold, whether you run bots): they pick the layout of Trading and how hard a Smart Maker presses by default, and Skip (Esc) leaves the plain Trading desk at Normal. A saved screen is never touched, and `Connect
wallet` in the top bar is the way in to a wallet. The desk opens on BTC; with no BTC listed it
takes ETH, then `xyz:NVDA` and `xyz:XYZ100`. It never changes a market you picked. At the start only,
once, a desk whose start market is not BTC and has no two-sided book or no candles opens BTC instead
and says why in the execution log and `kerf.log`.
There is no console window; the log goes to `kerf.log` next to the config. Quit engine (the `...` menu or
Setup) stops every task, disarms the dead man's switch and exits. A browser tab left open shows
"KERF stopped" and comes back by itself when KERF runs again and the tab is returned to
(or with its Reconnect button).

The window is the system webview (WebView2 on Windows, WebKit on macOS) in the Windows and macOS
builds; the Linux build shows the desk in the
system browser, so it needs no GTK or WebKit and runs on a server too. `kerf build-info` prints
`window=native` or `window=browser` for the binary in hand. `--browser` shows the desk in the
browser for one run and `mode = "browser"` under `[window]` in `kerf.toml` always does;
`--headless` shows nothing (see below). Closing the window does not stop the desk: it works on in
the tray, and the first time a notification says so. The tray menu has Show KERF, Open in browser,
Cancel all orders and Quit KERF (the same as Quit engine). With `close_to_tray = false` closing
the window quits. If KERF is already running, a second double-click brings its window to the
front. More on the window under [Desk controls](features.md#desk-controls).

One desk runs per config folder (the folder of the `kerf.toml` in use), whatever its port: its log,
journals, `kerf.network` and session file live there. Starting KERF again on the same folder, by a
double-click or with `kerf run` on any port, starts no second desk: it says `KERF is already
running on port 8787 (PID 1234)` (in a message box for `kerf.exe`), shows the running desk (its
window comes to the front; a desk shown in a browser is opened there) and exits, writing nothing in
the folder. If no desk answers at that address, or another
program holds `kerf.lock`, it opens nothing, says so and exits with an error. A desk with its config in another folder runs
alongside, for example a second paper desk with `--config D:\desk-paper\kerf.toml --bind
127.0.0.1:8788`. When the port itself is taken, KERF waits up to two seconds for a desk that is
quitting or a socket that has just closed, then says who holds it (a KERF desk of another config
folder, with where to reach it and Quit engine, or another program, with the `netstat` or `lsof`
line that finds it) and how to start on another port, and exits without opening anything. The
running desk holds `kerf.lock` in its folder. The system lets go of it when
the process ends, however it ends, so a desk that crashed never blocks the next start (the PID in
the file is only for the message). The commands that serve no desk (`doctor`, `bench`,
`build-info`, `scan`, `verify-builder`, `mainnet-live status`) work next to a running desk. `init`,
`agent-new` and `mainnet-live unlock | lock`, which write into the folder, are refused while a desk
runs there, with the same message (do it in the desk's Setup, or quit the desk first).

The window and the browser are signed in by the link KERF opens at start
(`http://127.0.0.1:8787/?k=<secret>`, also printed on the console). Opened by hand,
`http://127.0.0.1:8787` shows a page asking you to start kerf.exe again, which opens the desk
signed in. With `--headless` (`--no-open` is its older, hidden name) or `open_browser = false`,
nothing is opened and `kerf.exe` writes the link to `kerf.log` instead; a second launch still
shows the desk unless it is given `--headless`.

Every subcommand works from the command line. On Windows type `kerf-cli` in place of
`kerf`: the console version shipped next to `kerf.exe` (up to 1.2.3 its file was `kerf.com`).

```sh
kerf run --network testnet          # or: --network mainnet --paper, --live, --browser, --headless
kerf doctor --network testnet       # check every request format against the real testnet API
kerf doctor --network mainnet       # the same check in the mainnet signing domain (nothing is placed)
```

A desk with no window, for a server or for bots, is `kerf run --headless --api --paper`: no window
and no browser, and while no page is attached the core builds nothing for one (no state, book,
tape, chart or radar push). `--api` switches the automation API on for that run and `--mcp-server`
the MCP server; the start banner says where the desk listens, the mode, the network and where the
token files are (never a token). `kerf attach` opens a page on the running desk, signed in
(`kerf attach --print` only prints the link). See [Headless desk, bots and intents](features.md#headless-desk-bots-and-intents).

## Where the settings are

Configuration lives in `kerf.toml` (see [`kerf.example.toml`](../kerf.example.toml)). Which file is
used, and so the folder every other file of the desk lives in, is decided in this order:
`--config <file>`; the `KERF_CONFIG` variable; a `kerf.toml` (or the older `hl-edge.toml`) that
already sits next to the executable (portable mode, only when that folder is no system or
program folder and a file can really be written there); otherwise your user folder,
`%APPDATA%\kerf` on Windows, `~/Library/Application Support/kerf` on macOS,
`$XDG_CONFIG_HOME/kerf` or `~/.config/kerf` elsewhere, made at the first start. The working
directory is never searched: a shortcut that starts in `C:\Windows\System32` keeps its files in
the user folder, and a `kerf.toml` found in the working directory that is not the one in use is
named once in the log. A config in a program folder is not used in place: it is copied once into
the user folder when that has none yet, and key files (`*agent*.key`, `kerf-keys.vault`) are never
copied - the log names them. An older
`hl-edge.toml` and `agent-<network>.key` are still read; the config is saved again as `kerf.toml`,
and a key file of an older version moves into the credential store at start. `kerf.toml` and the
files next to it carry a `schema_version`. A `kerf.toml` that cannot be used is set aside as
`kerf.toml.bad-<ms>` and the desk starts on the defaults, in paper, with a critical alert; one
written by a newer KERF is read as far as it is understood, never written over, and keeps Live
off. The first time a version saves over the file of another one, it keeps that file as
`kerf.toml.before-<this version>` beside it: 1.2.3 does not read what 1.3.0 saves, and to go back
you give the copy its old name.

## Reloading kerf.toml with SIGHUP

On Linux and macOS `kill -HUP <pid>` (a service manager's `ExecReload=/bin/kill -HUP $MAINPID`) makes the running
desk read `kerf-theme.toml` and `kerf.toml` again, without a restart. The theme is looked at at once. Of `kerf.toml`
each key the file has differently from what the desk runs with is either taken up or named in the log, with the
reason (one line, "SIGHUP: kerf.toml `<key>` is not taken up: <why>", for each). The file is only read, never
written; a file that cannot be read or parsed changes nothing and is said; one written by a newer KERF is not read at
all. A signal never switches Paper and Live and never changes the network or the account. Windows has no such signal.

| Key in `kerf.toml` | What a reload does with it |
| --- | --- |
| `keep_awake` | Taken up, as in Setup. |
| `[window]` `notifications`, `notify_fills` | Taken up (the notification choice in Setup). |
| `[recording]` `mainnet_gb`, `testnet_gb` | The size of the network the desk is on is taken up, unless it is under what the recording holds and would drop recorded history: then it is named, and Setup -> Recording, which shows what goes, is where to change it. The other network's size is not this desk's and is not looked at. |
| `[guard]` (every key) | Taken up; the Guard checks the values and may refuse them, which is named. |
| `reference_feeds` | `false` where the desk has `true` is taken up at once (the reads of Binance, Bybit, OKX and Coinbase stop), unless `--allow-reference-feeds` holds it on, which is named. `true` where the desk has `false` is never taken up: it needs your consent, so it is named with "switch it on in Setup (it names the hosts first) or restart the desk". |
| `top_traders` | The same, with `--allow-top-traders`: `false` where the desk has `true` is taken up at once (the gate of `stats-data.hyperliquid.xyz` shuts, and at the next tick the leaderboard reads, the live streams and the polling stop and the ranking is cleared); `true` where the desk has `false` is named, never taken up. Its settings (`count`, `window`, `alerts`, `live_fills`, `live_max`) are not in `kerf.toml` but in `kerf-top-traders.json`, which a reload does not read: change them in the desk, where they apply at once. |
| `bind`, `network`, `exec_mode`, `allow_mainnet_live` | Named as needing a restart: the address is bound once, the network and Paper or Live are switched in the desk, the mainnet Live latch is only opened there (or by `mainnet-live unlock`). |
| `featured_dexs`, `open_browser`, `prefer_ipv4`, `expires_after_s`, `[window]` `mode` and `close_to_tray` | Named as needing a restart: each is read when the desk (or a core) starts. |
| `[builder]`, `[testnet]`, `[mainnet]`, `[keystore]`, `[extensions]` | Named as needing a restart (accounts and agent keys are changed in Setup): the builder fee is fixed at the start, the keys are opened then, the automation API is set up then. |
| `schema_version` | Not a setting: the format of the file, which is moved on when it is read. |

`kerf.toml` is checked key by key in the code (`crates/kerf/src/api_reload.rs`, `plan`), which names every key of the
config, so a key added later cannot be left out of this table without the build failing.

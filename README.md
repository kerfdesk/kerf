# KERF - Microstructure Execution Desk

<img src="docs/kerf-icon-128.png" width="64" height="64" align="right" alt="KERF">

KERF is a local, non-custodial execution desk for Hyperliquid: perps, HIP-3 markets (stocks,
indices, commodities) and spot pairs. It is a single binary: a native Rust execution core that
serves its own web UI on `http://127.0.0.1:8787` and shows it in a window of its own (Windows and
macOS builds; a lightweight native WebView) or in your browser.

https://github.com/user-attachments/assets/ecba9333-aff1-45b4-92c8-29b0c9c69ef2

*44s demo (paper mode on live mainnet data): Smart Maker → Passive Chase Exit → X-Ray Whale Tape & liquidation on chart → Post-Trade TCA → Headless API & local MCP. Try it in the browser with no wallet at kerfdesk.app/demo.*

What it is built for, before any speed figure:

- The interface renders in a lightweight native WebView (built on TradingView Lightweight Charts),
  but all trading engines, risk filters, signing and CANCEL ALL run in an isolated native Rust
  process with no GC - a frozen UI does not stop execution or cancels. The interface itself is
  a web page (TypeScript and React), so it does have a JavaScript runtime and a garbage collector:
  they are in the view, never in the engines.
- CANCEL ALL goes ahead of the market data. Crash Mode handles requests and exchange answers
  before queued book updates: a core test (debug build) queues 40,000 book updates, sends CANCEL
  ALL behind them and requires the answer in under 50 ms, with the backlog still unprocessed.
  The mode itself was driven by synthetic storms, not by a real crash
  ([Crash Mode](#crash-mode-and-the-anti-snipe-shield)).
- The keys can live on a machine of their own. `kerf run --headless` on a clean VPS serves the
  desk with no window; you reach it over an SSH tunnel and the agent key stays on the server
  ([Headless desk](#headless-desk-bots-and-intents), [docs/reproducible-build.md](docs/reproducible-build.md)).
- The fee is stated, tier by tier: a builder fee of 0.5, 0.2 and 0.1 bps by 14-day volume, and 0.0
  bps from $25M with KERF's referral code ([Fees](#fees)). No subscription.

The engine's own overhead, in microseconds, is measured with `kerf bench` and listed under
[Technical benchmarks](#technical-benchmarks-the-engines-overhead); it is the cost on top of the
network, not a latency you will see on the exchange.

| | |
| --- | --- |
| Connects to | `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz`: every outgoing address of the engine is checked against these two before it is used. No telemetry, no update check, no third-party feed. The one opt-in exception is read-only public quotes from Binance, Bybit, OKX and Coinbase: off until you turn on `Enable Read-Only Market Feeds` in Setup (a dialog lists the hosts and asks first) or start with `--allow-reference-feeds`. |
| Signs with | A trade-only agent key generated on your machine and kept in the system's credential store or an encrypted vault. It can place and cancel orders. Withdrawals are impossible at the exchange level, but a compromised agent key is still dangerous (an attacker can drain the deposit through trades on illiquid markets) - keep the key in the OS keystore or on an isolated VPS (`--headless`). |
| Run | Double-click `kerf.exe` (Windows) or run `kerf` (Linux, macOS). The desk opens in paper mode on live mainnet data, in its own window on Windows and macOS and in your browser on Linux. Nothing is sent to the exchange until you switch to LIVE. |
| Costs | A Hyperliquid builder fee on filled notional, by your account's 14-day volume: 0.5 bps (0.2 bps on HIP-3 growth-mode markets) below $25M, 0.2 bps from $25M, 0.1 bps from $100M, and 0.0 bps from $25M for an account that joined Hyperliquid through KERF's referral code, [`KERF`](https://app.hyperliquid.xyz/join/KERF), until the account's cumulative volume reaches $1B. Details under [Fees](#fees). No subscription. |
| Status | v1.2.2 (2026-12-09), BSL 1.1 (source-available). |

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

Not verified with real orders, because a small account with one agent key, and a calm market, do
not reach it: the VIP fee tiers and referral waiver (from $25M of 14-day volume), whether
`scheduleCancel` spares resting trigger orders (offered from $1M of volume; take it that it does
not: when it fires the exchange removes ALL open orders, protective stop-losses and take-profits
included), whether a master's builder approval covers its sub-accounts, the Multi-Account Desk
with real followers, the Connect Wallet wizard with a real wallet, Crash Mode on a real crash,
and a natural funding flip. A split across HIP-3 deployers was left out of the 2026-12-08 run,
which kept to ETH, BTC and SOL. The full list, with the known limitations, is under
[What is and is not verified](#what-is-and-is-not-verified).

## Contents

- [Start](#start)
- [Try it in two minutes](#try-it-in-two-minutes-no-funds-no-keys)
- [Live on testnet](#live-on-testnet)
- [Commands](#commands)
- [Hotkeys](#hotkeys)
- [Workspaces](#workspaces)
- [Features](#features)
- [Safety and recovery](#safety-and-recovery)
- [Fees](#fees)
- [Fee transparency](#fee-transparency)
- [Trust model](#trust-model)
- [Extensions & API](#extensions--api)
- [Build](#build)
- [Tests](#tests)
- [Layout](#layout)
- [What is and is not verified](#what-is-and-is-not-verified)
- [Releasing](#releasing)
- [License](#license)

Other documents: [SECURITY.md](SECURITY.md) (threat model, reporting, verifying a download),
[CONTRIBUTING.md](CONTRIBUTING.md) (build, tests, pull requests), [CHANGELOG.md](CHANGELOG.md),
[docs/extensions.md](docs/extensions.md) (the automation API),
[docs/kerf-script.md](docs/kerf-script.md) (the indicator and strategy language, backtests),
[docs/api-spec.md](docs/api-spec.md) (what was checked about the Hyperliquid API, and how).

## Start

On Windows, double-click `kerf.exe`. The first start is on mainnet in paper mode and opens the
desk in a window of its own; later paper starts come up on the network last chosen in the header.
There is no console window; the log goes to `kerf.log` next to the config. Quit engine (header or
Setup) stops every task, disarms the dead man's switch and exits. A browser tab left open shows
"KERF engine stopped" and comes back by itself when KERF runs again and the tab is returned to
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
front. More on the window under [Desk controls](#desk-controls).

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
folder, with where to reach it and QUIT ENGINE, or another program, with the `netstat` or `lsof`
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

Every subcommand works from the command line. On Windows type `kerf` in a terminal: that runs
`kerf.com`, the console version shipped next to `kerf.exe` (Windows tries `.COM` before `.EXE`).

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
(`kerf attach --print` only prints the link). See [Headless desk, bots and intents](#headless-desk-bots-and-intents).

Configuration lives in `kerf.toml` (see [`kerf.example.toml`](kerf.example.toml)). Which file is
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
written by a newer KERF is read as far as it is understood, never written over, and keeps LIVE
off.

## Try it in two minutes (no funds, no keys)

Double-click `kerf.exe` (or run `kerf run --network mainnet --paper`). The engines run for real on
live mainnet market data, and their orders are answered by a local simulator. Nothing is sent to
Hyperliquid.

1. The desk opens as the execution core: chart and order flow, order book, order entry, positions.
   Edge Radar, Pairs / Spread, News-to-Trade and KERF Script are Labs modules: switch on
   *Experimental / Labs modules* in Setup -> Workspace (one click, no restart) to see them.
2. With Labs on: *Edge Radar* fills within a second or two; Open arb pair on a row puts the pair into
   *Pairs / Spread* (the spread, its Z-score, the net funding; Open pair, later Maker close).
3. *Smart Maker & Ladder*: turn on Attach Exchange Stop, press Start Smart Maker, and watch
   `EXCHANGE SL ARMED` appear with the SL level in the order book.
4. Unlock 1-CLICK in the order book and click a bid; right-click it to cancel.
5. *Positions*: 50% with Mkt, then Set SL on what is left. Flatten all closes everything.

The paper simulator is conservative for resting orders (it joins the back of the queue and fills
on real trade prints) but models neither latency nor market impact. It shows the mechanics, not a
performance forecast. The radar is a scanner, not advice.

To look before downloading anything, open the interactive sandbox at
[kerfdesk.app/demo](https://kerfdesk.app/demo). It is this same interface, built from `ui/src`,
running in the browser on a simulated core and a simulated market (`ui/src/demo`): the four tabs,
the book, the DOM ladder and the tape, the charts with their order-flow views drawn from the
simulated tape, SL / TP and ladder lines you can drag, the order forms (Smart Maker with
risk-based sizing and Strict Zero-Overfill, split orders, ladders, TWAP, iceberg, breakout entries
on the desk or on the exchange), pairs and carry, the positions actions (Chase Close, Reverse,
bulk, basket, stress test), price alerts, analytics, layouts, Ctrl+K, CANCEL ALL and FLATTEN ALL.
What needs the real desk is refused with the reason: a wallet, saving or switching accounts,
settings files, the automation API and the webhook, pop-out windows. The sandbox makes no request
to a host other than the one that serves it, the exchange included (the site's audit loads
`/demo` in headless Chrome and checks it): its prices are generated in the page and are not market
data. One thing on the published website is not the sandbox's and not in this repository: the
site measures page views and load times with Cloudflare Web Analytics, a script Cloudflare adds to
its pages (no cookies). That is the website only; the application has no telemetry.
At `/demo` the chart opens in a "wow" start: simulated Binance and Coinbase quotes drive the
Ghost line, Walls and Whale bubbles are on, and a Live R:R box sits on the chart. It is the
public demo's default only: `?wow=0` refuses it, `?wow=1` asks for it on any other address of the
sandbox, and a visitor's own saved choices win over it. The real desk's overlays stay off until
you turn them on.

## Live on testnet

Test execution on testnet with `BTC` / `ETH` / `SOL`; testnet HIP-3 books are not real
(`docs/api-spec.md`, 1.6).

1. Get testnet USDC: <https://app.hyperliquid-testnet.xyz/drip>.
2. Run `kerf run --network testnet`. A desk without an account opens Setup by itself the first
   time; later it is the SETUP button (`Ctrl + ,`). Account & Mode is a rail of three steps, each
   with one status (Ready, Action needed, Locked), and one main button: the next thing to do.
3. Step 1, Wallet: Connect Wallet, or type your account's public address (an isolated $50-$200
   sub-account is a good first choice). Setup reads its type and what is available from Hyperliquid
   while you type and shows them under the field; Use This Account saves it. Only the public address
   is asked for. `Skip & Try PAPER Mode (Live Data)` closes Setup and leaves the desk in PAPER.
   Every saved account, with its account value, margin, positions, unrealized P&L and spot USDC,
   and the search for a master's sub-accounts are under ADVANCED.
4. Step 2, Trade-Only Agent: Approve in Wallet (1-Click) makes the agent key on this machine and
   asks your browser wallet for the two signatures, the trade-only agent and the builder fee
   (0.005% max), until the step reads `Trade-Only Agent & Fees Verified`. For a sub-account the
   wallet signs with the master. A retry resumes from the signature that failed. A wallet
   extension lives in a browser, not in the desk's own window, so there the button opens Setup in
   your browser and the same flow runs in the browser. The addresses, the rates and the way to
   approve by hand at app.hyperliquid.xyz/API are under Technical details.
5. Before anything else, run `kerf verify-builder --network testnet`: does `batchModify` keep the
   builder code?
6. Step 3, Go Live: Go Live on Testnet, one confirmation. Testnet has no lock.

Live trading on mainnet stays locked until you open the lock: `UNLOCK & GO LIVE ON MAINNET` in
Setup's Go Live step (it shows the account, the balance and the risk limits, wants two ticks and
the word `LIVE`, writes `allow_mainnet_live = true` into `kerf.toml` and switches to LIVE
without a restart; `Lock to PAPER` closes it again in one click). From a terminal, with the desk
not running: `kerf mainnet-live unlock` (asks for the word `LIVE`; `--yes` for scripts),
`kerf mainnet-live lock`, `kerf mainnet-live status`. Editing the file by hand works as before.

## Commands

Every command takes `--config <file>` (default: the `KERF_CONFIG` variable; else a `kerf.toml`
next to the executable, when that folder can be written and is no system or program folder; else
`kerf.toml` in your user folder; the working directory is never searched, see [Start](#start)).

| Command | Purpose |
| --- | --- |
| *(no arguments)* | Start the desk in paper mode on the network last chosen in the desk (mainnet the first time); the window (or the browser) opens |
| `run [--network testnet\|mainnet] [--paper\|--live] [--bind 127.0.0.1:8787] [--browser\|--headless] [--allow-reference-feeds] [--mcp-allow-backtest] [--api] [--mcp-server]` | Start the desk. Without `--network`: the network last chosen in the desk, else the config's. Only loopback addresses are accepted. `--browser`: show the desk in the system browser instead of the window. `--headless` (older name `--no-open`): show nothing, the sign-in link goes to the console and `kerf.log`. `--allow-reference-feeds`: also read Binance, Bybit, OKX and Coinbase public market data and take News-to-Trade headlines, read-only (see [Order book, chart and tape](#order-book-chart-and-tape)). `--mcp-allow-backtest`: the MCP server may offer backtests (with read-only off in Setup). `--api`, `--mcp-server`: switch the automation API, or the MCP server, on for this run only, without a click in Setup and without writing `kerf.toml`; their tokens are made next to the config if they are not there yet and stay mandatory |
| `--mcp` | The running desk's MCP server over stdio, for an AI client that starts a program (see [Rules, MCP and the desk](#rules-mcp-and-the-desk)). It talks to the desk on the config's address only, prints nothing but the protocol, and needs MCP switched on in Setup |
| `scan [--network mainnet] [--dex xyz] [--limit 15] [--book xyz:NVDA]` | Read-only check of discovery: asset ids, fees, growth mode, live book and streams |
| `doctor [--network testnet\|mainnet]` | Check against the real API (testnet by default) that every request format is signed correctly, with a throw-away key no account knows: every request is refused, nothing is placed |
| `verify-builder [--coin BTC] [--usd 12] [--passive-secs 20]` | Live testnet check with real orders: does `batchModify` keep the builder code? Before any order it checks the builder address (standard / Manual mode, >= 100 USDC perps account value) |
| `bench` | The engine's own overhead of signing, the Smart Maker decision and the shield, in microseconds: the cost on top of the network, not a network latency |
| `attach [--print]` | Open the desk that runs on this config (a headless one included) in the system browser, signed in; `--print` only prints the sign-in link. Says what to do when no desk runs there |
| `record --coin BTC [--minutes 30] [--out file] [--network mainnet]` | Record the L2 book and every trade of one market into a `.kl2` file (1 to 240 minutes; default folder: `recordings` next to the config). Public market data only: no account, no key; Ctrl+C ends it early and keeps what was recorded. See [L2 Replay Lab](#l2-replay-lab) |
| `replay <file> [--latency-ms 50] [--strategy smart_maker\|join] [--side buy\|sell\|both] [--size-usd 100] [--offset-ticks 0] [--anti-snipe on\|off] [--cancel-model proportional\|pessimistic\|optimistic] [--tier standard\|pro\|desk] [--referral] [--fills 10] [--json]` | Replay a recording: what the desk's Smart Maker settings would have got on that tape, as a readable report or JSON. Reads a file and talks to nobody |
| `build-info` | What the binary carries: version, build kind, builder address, repository, and `window=native` or `window=browser` |
| `init`, `agent-new [--network] [--force]` | Write a default config; generate the agent wallet on this machine, into the credential store or the vault when there is one (see [Trust model](#trust-model)) |
| `mainnet-live unlock | lock | status [--yes]` | Open or close the mainnet LIVE lock (`allow_mainnet_live` in `kerf.toml`) without editing the file: `unlock` asks for the word `LIVE` (`--yes` skips the question, for scripts), `status` only reads. `unlock` and `lock` are refused next to a running desk, whose Setup does the same from its Go Live step |
| `approve-agent`, `approve-builder-fee` | Testnet helpers: the two approvals signed with the main key from `$HL_MAIN_KEY`. Mainnet is refused without `--yes-mainnet`; approve from the browser wallet in Setup instead |

## Hotkeys

Every key below is a default: Setup -> Hotkeys lists all 66 actions and rebinds any of them
(press `Record`, then the combination; Backspace clears it). A combination already used by another
action is shown on both rows and is not saved until you choose `Replace`; combinations the browser
or the system keeps (Ctrl+W, Ctrl+T, Alt+F4, F5 ...) are refused; an action that sends an order
cannot sit on a bare letter. Bindings are kept by the desk in `kerf-prefs.json` and shared by
every window. Keys are matched by their position on the keyboard (the physical key, `KeyboardEvent.code`),
so they work the same on an EN and a RU layout, on a Greek or AZERTY one, with CapsLock on and after the
layout was switched in the middle of a chord. A key pressed with AltGr (Windows reports it as `Ctrl + Alt`
and a German layout types `@` with `AltGr + Q`) is not a hotkey and is not recorded as one.

No key fires while you type in a field or while a dialog is open, with two exceptions: `Ctrl + K`
toggles the palette, and `Ctrl + Shift + X` (Cancel all) works behind a dialog or a menu too. Cancel
all never fires while you type in a field, though: click outside the field first, or use the CANCEL
ALL button of the top bar, which is always there. (Before 1.1.3 Cancel all was `Shift + C`, a
combination that is also a capital letter typed in a field.)

Since 1.1.4 no key that trades sits on a bare key or on a single `Shift` by default. Since 1.2.0 none sits
on `Alt + Shift` either, and none on a digit: on Windows `Alt + Shift` switches the keyboard layout and `Alt`
alone focuses the window menu, so pressing a trading key flipped the layout of the person pressing it (and
`Alt + Shift + 1`, a close at market, sat one stray `Shift` from `Alt + 1`, the workspace). The passive keys
(Smart Maker, joins, Cancel Last, Move Stop to Breakeven, Chase Exit, the quick closes) are
`Ctrl + Alt + letter` combinations; the market orders, Flatten all and Cancel all are `Ctrl + Shift + letter`
ones. Close 25% / 50% / 75% / 100% and Reverse Position have no default key (bind one in Setup -> Hotkeys):
every digit chord has a navigation neighbour one modifier away, and `Ctrl + Alt + X` would sit next to Cancel
all. A saved key that is still an old default of its own action (`Shift + B` of 1.1.3, `Alt + Shift + B` of
1.1.4, for the Smart Maker buy) is read once as the new default and saved that way; a key you chose yourself,
an `Alt + Shift` chord included, is kept as it is, and Setup -> Hotkeys shows an amber note on such a row.

| Key | Action |
| --- | --- |
| `Ctrl + K` (`Cmd + K`) | The command palette: any market, timeframe, workspace, chart layer, order action or setting, by fuzzy search |
| `Ctrl + Shift + X` | Cancel all orders (every engine stops quoting; positions and their exchange stops stay). Never fires while you type in a field |
| `Esc` | Close the open menu or dialog, cancel a drawing in progress, clear the selection. It no longer cancels orders: `Cancel orders on this market` has no default key (bind one in Setup -> Hotkeys) |
| `?` | Show / hide the hotkeys as they are bound now |
| `Ctrl + ,` | Setup |

Chart and navigation, always on:

| Key | Action |
| --- | --- |
| `1` .. `6` | Timeframe 1m, 5m, 15m, 30m, 1h, 4h of the main chart |
| `Alt + R` | Reset the chart under the pointer: Auto scale, default bar width, newest bar at the right |
| `Alt + S` / `Alt + F` | Auto-scale / Fit |
| `Alt + C` | Crosshair on and off |
| `M` | Magnet on and off (it was `Alt + M`): the crosshair, new drawings and a dragged order line snap to a candle's open, high, low and close; `Ctrl` held while drawing or dragging turns it over for that gesture |
| `L` | Auto Key Levels: the previous day's high and low, the Asia, London and New York ranges, and POC / VAH / VAL of the visible range |
| `Alt + Y` | Crosshair Sync: with two or four charts on screen, the vertical line of the crosshair follows the pointer on the other charts too |
| `Alt + B` / `Alt + H` | The R:R box tool / a horizontal line |
| `Alt + 1` .. `Alt + 9` | The saved workspace of that number; with none saved, `Alt + 1` .. `Alt + 4` are Edge Radar, Pairs / Spread, Smart Maker & Ladder, HIP-3 Guard as before |
| `Alt + A` | Analytics |
| `Alt + L` | The layouts menu |
| `Alt + P` | Pop out the main chart in a window of its own |
| `Ctrl + Alt + 1` .. `Ctrl + Alt + 9` | Switch to the saved account of that number (the core refuses while engines run, and the toast says so) |

With Execution hotkeys switched on in Setup (they are off by default):

| Key | Action |
| --- | --- |
| `Ctrl + Alt + B` / `Ctrl + Alt + S` | Smart Maker buy / sell at the best bid / ask, with the Smart Maker form's size |
| `Ctrl + Shift + B` / `Ctrl + Shift + S` | Buy / sell at market: an IOC through the touch, capped at 50 bps of slippage |
| `Ctrl + Alt + J` / `Ctrl + Alt + K` | Join the best bid / the best ask with a resting limit order (needs 1-click trading armed) |
| `Ctrl + Alt + Z` | Cancel the last order placed on the current market (a task's order stops that task; exchange stops are never taken) |
| `Ctrl + Alt + E` | Move the stop to breakeven |
| no default key | Reverse the position (asks first unless 1-click trading is unlocked); bind a key in Setup -> Hotkeys |
| no default key | Close 25% / 75% / 100% of the position at market, and 50% as a maker (reduce-only); bind a key in Setup -> Hotkeys |
| `Ctrl + Alt + A` / `Ctrl + Alt + D` | Quick Close 25% / 50%: what the `25%` and `50%` quick buttons of a position do. By default a Chase Exit of that share (passive, reduce-only, never at market); a market reduce-only close when the switch next to `+IOC` in the positions table is flipped |
| `Ctrl + Alt + Q` | Chase Exit: close the position passively, reduce-only, never at market |
| `Ctrl + Shift + F` | Flatten all: opens the same two-step confirmation its button does. With `Instant Flatten (no confirm)` switched on in Setup -> Risk & Execution (off by default) the key flattens at once, without the dialog |

A blocked key says why in a toast (no market, stale data, no size in the form, no position).
`Cancel orders on this market` (cancels KERF's working orders on the current market; exchange stops
stay) has no default key any more: `Esc` only closes menus, cancels a drawing and clears the
selection. Arming 1-click, halving and doubling the form's size, locking the price-to-bar ratio and
the four classic pages have actions without a default key.

## Workspaces

The screen is yours to build. Every part of the desk is a panel - Chart, DOM, Order Entry,
Positions & Orders, X-Ray Tape, Footprint / TPO, Derivatives, Pulse / News, Rules, Script /
Backtest, Radar, Pairs, HIP-3 Guard, Analytics, Markets - and a panel can be dragged by its header
onto the edge of another (the screen splits there) or onto its centre (it joins as a tab), resized
by dragging the divider between two panels (a double click evens them), maximised (the header
button, a double click on the header, Esc to restore), popped out into a window of its own, or
closed. `+ Panel` adds one; up to four chart panels can be open, the other kinds once.

Four workspaces are built in: `CLASSIC` (the four pages below, exactly as before: it is the
default, so nothing moves until you move it), `CLEAN` (the chart large, the order entry and
positions), `SCALPER` (the DOM ladder large with the tape and 1-click size, the order entry, a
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

The bottom panel has RULES (the rule matrix and its fire log) and NEWS (News-to-Trade). Setup has
five tabs - Account & Mode (one quiet strip that says what the desk is, three steps each with
one status tile and one main button: the wallet, the trade-only agent, Go Live with the mainnet
lock; once an account is connected the VIP Fee Tier card, see [Fees](#fees); under Advanced the
saved accounts and sub-accounts, the agent key, leverage and margin), Risk & Execution (Tilt
Guard, the default risk and size, Auto-BE and trailing, Smart Maker and the Toxicity Guard, the
Crash Mode override, the Anti-Snipe Shield presets, `Instant Flatten (no confirm)`, off by
default), Hotkeys (the editor), Workspace (layouts,
panel linking, Keep Awake, density, sounds) and Feeds & MCP (the network lock, the `Enable
Read-Only Market Feeds` switch, Perp Pulse, News, the webhook, the MCP server with its Inspector
and audit log, a Quick Start block for a program that drives a headless desk) - a search over every setting
(`Ctrl + F`), and a `Basic | Advanced` switch that hides what a first day does not need; the
search finds hidden settings too. The top bar shows Keep Awake while it holds the computer awake,
and always says the mode in words: `PAPER`, `LIVE (TESTNET)` or `LIVE (MAINNET)`.

On a narrower screen nothing is cut off: the top bar gives up its least needed words step by step
(the session and shortcut hints first, then the labels, the exposure split and the agent wallet
last) and keeps every status chip and the account address whole, with the full text in the
tooltips; the bottom tabs that do not fit go to a `More` menu with their counts, the chosen tab
always in sight; the chart's study notes are one row of chips that open their text on hover, focus
or click, so the candles stay clear with every study on.

### Edge Radar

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

### Pairs / Spread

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

### Smart Maker & Ladder

Post-only orders re-quoted at the best price, with the Anti-Toxic Shield, a live book-impact
estimate (what a market order would cost instead), Stealth Randomization of iceberg slices (+-15%
size, 100-400 ms pauses) and Strict Zero-Overfill (never fills more than the size; see
[Safety and recovery](#safety-and-recovery)). The form switches between Smart Maker, Scaled
Ladder, Passive TWAP, Breakout Entry and Iceberg; the Smart Maker's size is given in dollars, in
coins, as a dollar risk or as a share of the equity (see
[Risk-based sizing](#markets-and-execution)). The Scaled Ladder sends its whole grid in one signed
request, with automatic take-profits, sized by Size (USD) or Max Risk ($): the grid whose loss at
the exchange stop, every level filled and fees included, stays within your dollar risk. Attach
Exchange Stop rests a reduce-only stop-market on Hyperliquid from the first fill. Breakout Entry
sends one order capped from a level when the price crosses it, watched by this desk or by a
trigger order resting on Hyperliquid (see [Breakout entry](#markets-and-execution)); the waiting
level is a dash-dot line on the candle chart that can be dragged.

The Smart Maker's Toxicity Guard (off by default) steps the order back a tick when VPIN is high
and the weighted book leans against it, takes it off the book when VPIN is very high, and brings it
back on an absorption at its own side or when the flow calms down. It is off because it did not
pay in the engine's own test: on a simulated market with informed flow ahead of 8-15 tick moves it
took 10-25% less of the adverse moves, but its 5 s markout was -1.46 bps against -1.28 bps without
it (30 s: +0.59 against +0.95). The first second of such a move fills worst and the signals build up
after it, so the guard gives up the milder late fills. A decision with the guard on takes 0.7 µs at
the median (`kerf bench`).

### HIP-3 Guard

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

## Features

### Markets and execution

- Spot markets. Every USDC-quoted spot pair (HIP-1) is in MARKETS under `SPOT`, shown by name
  (`HYPE/USDC`). The Smart Maker and 1-click trade them; the spot wallet (USDC and tokens, with
  what resting orders hold) is read with the account, and paper mode has its own 10,000 USDC
  wallet. The core never sends a reduce-only spot order or a stop, and never sells more than the
  free tokens: there is no short on spot. A spot buy pays its fee in the token it buys and no
  builder fee.
- Passive TWAP. Works a size over 1 minute to 24 hours in post-only slices, with a Price Guard, a
  Max Spread Guard, randomized slice times and sizes, and an optional catch-up that takes what the
  schedule is behind by with IOC orders late in each slice. The size is fixed in contracts at the
  start, so the dollars traded move with the price. The savings estimate in the form assumes
  passive fills at the touch; what was really saved against taking every slice is the scorecard
  line "Saved vs Native HL TWAP". Adaptive Slice (off by default) sizes each slice from the book
  instead of the even schedule: a share (25% by default) of the passive depth within 10 bps of the
  mid, sooner when the book leans away from the order or the work is behind schedule, later when
  the spread is wide, between 5 s and 60 s apart, never less than the schedule needs to finish in
  time and never more than four times its pace (Pace cap, 1-20x), so a deep book does not turn the
  TWAP into one order; CANCEL ALL, FLATTEN ALL, the dead man's switch and the saved state treat it like any other
  TWAP.
- Scaled Entry Ladder. Two to 20 orders in one signed request between two prices: offsets in bps
  from the best bid or ask, or two prices clicked in the order book; at least $10 per order.
  Post-only, or plain GTC limits (post-only refuses a level the market has already reached; a
  plain limit fills there as a taker, at the taker fee). Size profiles: Flat; Linear (the order
  size grows in equal steps from the level nearest the market to the deepest); Wick hunter
  (exponential); Front-loaded. An optional reduce-only take-profit follows every fill, and
  Attach Exchange Stop rests a stop on Hyperliquid, at a price or at a percent distance from the
  average entry of what has filled. While the ladder works, its first and last unfilled levels
  are LADDER START and LADDER END lines on the candle chart. Dragging one pulls the unfilled
  levels, waits until they are off the book and lays what is left out again between the new ends,
  with the same profile, skew, take-profit, stop and time in force, in as many levels as the
  unfilled ones and the $10 minimum allow. `POST /api/ladder/move`.
- Risk-based sizing. The Smart Maker form takes its size in four ways: Notional $, Size (coins),
  Risk $ (the size that loses that many dollars if the stop-loss fills) and Risk % Eq. (that loss
  as a percent of the account's equity). The two risk modes need a stop-loss price. The loss per
  coin is the distance from the entry to the stop, plus the entry fee on the entry, plus the exit
  fee and a slippage buffer (5 bps) on the stop; the size is the risk divided by it, rounded down
  to the lot. A plan box under the fields (nothing is sent) shows the size, the est. max loss,
  the margin required at the leverage, the R:R when a take-profit price is set, the fees with the
  rates they use (the account's own once read, else the base rates) and warnings: below the $10
  minimum, margin not free, a stop about as far as the liquidation, a take-profit on the wrong
  side of the entry. A leverage above the market's maximum is refused. The Lev field only changes
  these numbers; the order uses the market's own leverage setting. Spot pairs have no risk
  modes. `POST /api/order/plan`.
- The ticket's summary. Order Entry reads in groups (the order type and side, the amount with
  the market's leverage and margin mode, the protection, the execution) and ends in a summary
  that is always there, right above the one button: the size in coins and dollars, the margin at
  the market's leverage, the risk at the stop in dollars and in percent of equity (without a
  stop it says so: the risk is the whole position) and the fee line, `Maker 1.50 + builder 0.50 =
  2.00 bps vs Taker 4.50 bps -> save $0.25 (2.5 bps)`, from the account's own rates and the
  builder fee of the market's kind; when the maker side is not cheaper it says that instead. The
  button names the side, the size and the order type. Summary and button stay on screen when the
  panel is shorter than the form, and nothing in the ticket moves when a position opens or
  closes, a task starts or finishes, or a press is refused. A working Smart Maker or Chase Exit
  card says which side it chases and where it rests, how often it re-quoted, and what it has
  saved against a taker so far and would save fully filled, from the task's own numbers.
- Iceberg. One large order of which the book shows one slice at a time, all at one price,
  post-only or as a plain limit, optionally reduce-only (not on spot). Total and Visible sizes,
  and a size variation of up to 50% per slice so the refills show no pattern. The next slice goes
  out only once the exchange has reported the final status of the one before, so what filled
  never exceeds the total. A post-only slice the market has crossed is refused by the exchange
  and tried again every second until it rests; any other refusal ends the iceberg; a remainder
  under $10 is folded into the slice before it; a lost answer is settled by client order id
  first. CANCEL ALL, FLATTEN ALL, Stop All and the dead man's switch stop it, and after a restart
  it comes back stopped. At most 16 work at once. Unlike the Smart Maker's own iceberg slicing,
  which re-quotes at the best price, an Iceberg order rests at the one price you give it.
  `POST /api/iceberg/start`.
- Basket. The Basket tab of the bottom panel sends 2 to 6 distinct markets at once, each long or
  short with a weight, a total in USD split by weight, as an IOC on every leg within a slippage cap
  of the touch (50 bps by default, 1-500) or as a Smart Maker on every leg. Every leg is checked
  before the first goes out (HIP-3 Guard, stale data, the $10 minimum, a spot sell within the
  free tokens) and the basket is refused whole if one leg would be. `POST /api/basket`.
- Breakout entry. A conditional order: buy when the price crosses a level upward, sell when it
  crosses one downward (the other two pairs are allowed and labelled as fades). A perp watches
  Hyperliquid's mark price, the one its own triggers and the desk's stops follow; a spot pair has
  no mark and watches the book mid. A level the price is already at or through is refused. With
  the local trigger (below) the cross counts once two readings in a row are beyond it at least
  300 ms apart (a reading back on the starting side, or 5 s without one, starts the count
  again); the mark arrives about once a second, so the order goes out 1-2 s after the cross. At
  the cross KERF sends one order, never
  priced from the market of the moment: an IOC with a limit 20 bps (1-500) beyond the level by
  default, or a resting GTC limit at that capped price whose remainder is canceled after 60 s (1 s
  to 24 h). When the price has gapped past the cap, the order still goes out at the capped price
  and takes only what is offered within it: an IOC then ends `unfilled - not chased`. The size is
  in USD, contracts or Max Risk ($ lost at the exchange stop, fees included), the expiry is
  optional, and an optional exchange stop and take-profit are armed on what fills (on part of an
  IOC, only that part; the rest is not chased). Optional Auto-BE or trailing is handed to the
  position once that stop rests and then moves that same stop. Max Risk, the HIP-3 Guard, a stop
  the price has already passed and the spot rules are checked again at the cross; a refusal
  there or by the exchange (margin, leverage, the $10 minimum, a rate limit) ends the entry with
  the reason and nothing is sent again. Two trigger modes, a switch in the form (the `trigger`
  field, `local` or `exchange`, in the API). This desk (the default) is local on purpose: nothing
  rests on Hyperliquid before the cross, so a desk that is not running can never open a position
  with nobody there to protect it - and an entry fires only while the desk runs. On Hyperliquid
  (perps with the IOC style; not for a spot pair or a resting limit) sends a stop-entry to the
  exchange at once: a market trigger at the level, not
  reduce-only, bounded by the same cap, that rests there and fires on the exchange's own mark
  whether KERF runs or not. The form says what that costs: the trigger fires even while KERF is
  closed, but the exchange stop is attached by KERF when it fills, so only while KERF runs. The
  confirming readings do not apply; a level already crossed before the trigger could be placed
  ends the entry as `missed`; a resting trigger is not moved (cancel it and arm a new one). Its
  client order id is saved before it is sent, so after a restart the entry follows the same
  trigger, and a re-sync that no longer finds it ends the entry as `interrupted`. At most 16 wait
  at once. `POST /api/entry/start`; not in the automation API.
- Split routing and the venue advisor. On a contract listed by several HIP-3 deployers, a Smart
  Maker or a Passive TWAP can be split across up to three listings (prices within 2%) under one
  budget, so the venues together never fill more than the order. The venue advisor shows a
  `Better venue` chip when another listing is at least 1.5 bps cheaper for a passive entry: its
  whole quote lower (a bid that is lower only because the spread is wider does not count), maker
  + builder fee, next hourly funding.
- Leverage and margin mode from the order book header (`10x · Cross`): a slider,
  `1x / 3x / 5x / 10x / Max`, Cross locked on isolated-only HIP-3 markets. Live this sends
  `updateLeverage`; paper simulates it.
- `%` size buttons. `10%` / `25%` / `50%` / `100%` fill the size field with that share of the
  free margin at the market's leverage, with 5% kept back for fees and slippage. Paper mode sizes
  from a simulated $100,000.
- While no task is working, a ladder, a TWAP, a breakout entry and an iceberg have a `READY` line
  under the task cards: the order the form would place, its leverage and its fees. `Details` opens
  the whole READY TO EXECUTE summary (with its protection); the Smart Maker says the same in its
  form, above its button.

### Order book, chart and tape

- Chart analysis from the desk's own data. FRVP: drag a time range to get its recorded volume at
  price (buy and sell), POC and the 70% value area, with how much of the range was recorded.
  Anchored VWAP from any candle with ±1σ and ±2σ bands. TPO sessions (UTC days in 30-minute
  periods, drawn at once from 400 of Hyperliquid's 30m candles whatever the chart's timeframe):
  POC, value area, IB high and low, single prints, poor highs and lows, and the naked POCs of
  earlier days. The footprint marks stacked imbalances (3 or more) and shows each candle's
  delta with its high and low, and a footprint table lists the candles' rows and totals.
  Derivative panes, from Hyperliquid only: open interest and its change, funding (settled hours
  and the predicted rate of the hour in progress, in bps/h and APR), the basis of a perp against
  its spot pair, mark against oracle. Whatever comes from the recording is drawn only where the
  desk recorded, and says from when.
- Synthetic charts of two markets (A / B, A - beta x B, the basis of a perp against its spot
  pair) with the indicators, KERF Script and a z-score on them.
- Price alerts on any drawing: a line, a trend line or a channel's edge (the level moves with
  the line), a box (entering or leaving it), Fibonacci levels.
- Order book. Your resting orders on their price rows (`BUY $250 x`, `SELL $1.2K x`, with an edge
  in the side's colour), the order a Smart Maker or a Chase Exit is moving tagged `CHASING BID` /
  `CHASING ASK`, the position's ENTRY, SL and TP levels, depth heatbars. The row under the cursor
  is lit across its width with the depth to it. 1-click has two states: `1-CLICK OFF` with a lock
  (the state at every start), where a click copies the price and sends nothing, and `1-CLICK ARMED
  · $100` in amber with its quick size, where a left click posts a post-only order with the
  builder code and a right click cancels yours at that price, in paper mode too.
- DOM ladder. `BOOK | DOM | TAPE` in the order book card: a vertical ladder on the market's tick
  grid around the mid, each row with the book's bid and ask size, your resting orders at that
  price, and the volume traded there (aggressive buys and sells) since the page began recording
  the market's tape, counted from the prints it was sent and never from candles. A click places
  or copies a price like the BOOK view (armed, the row says which side and size a click would
  send), and one of your own limit orders can be dragged to another row (it is moved like a limit
  order dragged on the chart).
- Trade tape. `TAPE` in the same switch: the last 200 prints of the market (time,
  price, size, notional), large prints marked (your threshold, or 5x the median of the prints),
  and the buy / sell delta of the last minute and five minutes. The card keeps its size.
- X-Ray. `X-RAY` in the same switch: the large taker orders of the market with the account behind
  each (Hyperliquid's trades name both sides) and what it did with its position: OPEN, ADD or
  CLOSE LONG / SHORT, REDUCE, FLIP / REVERSE, LIQUIDATION, or VAULT for a member of a watched
  vault. A print is one line: the badge of what the account did, its size with a bar against the
  largest on the tape, the price and the wallet; size chips (`$10K` to `$1M`, those under the
  desk's own scan limit are off and say so) and a WHALES switch narrow it, and the choice is kept.
  A label marked `est.` comes from the account's last read and the prints since; it is confirmed
  once the desk has read the position again.
  Mirror follows an order and Fade takes the other side, both through Smart Maker sized from a
  Risk $ with a stop on the exchange. WALLETS lists the watched wallets and vaults (HLP with its
  member accounts) and the large accounts found, with their position and liquidation price on the
  market. Liquidation Magnets draw where the read positions would be liquidated, on the chart and
  on the DOM's price scale (notional, wallets, distance in bps): they are the positions X-Ray has
  read, not the whole market. The reads come from the same Hyperliquid host under a budget of
  their own (at most 240 of the IP's 1,200 weight a minute, paused after any HTTP 429), so trading
  never waits for them.
- Whale Dossier. A click on any wallet or vault in X-Ray opens its dossier in place of the tape:
  every open perp position on every dex with its size in USD, entry, unrealized P&L, the
  exchange's own liquidation price (`liquidationPx`, as of the last read) and the distance to it
  in percent, drawn on a scale from the liquidation
  price to the entry with the mark on it (amber under 10%, red under 3%; "no liq" for a well
  covered cross position), then the account's trades of the last 24 hours and what X-Ray itself
  saw it do. An account that holds nothing says so in one line. Add to Watchlist, Alert on Next
  Trade (one alert when that account next prints on a market X-Ray follows), and Mirror and Fade
  on each position: they fill Order Entry with the market, the side and your own size, and send
  nothing. The
  dossier is read inside X-Ray's own budget (weight 2 a dex for the positions, 20 plus 1 per 20
  fills for the trades, never past 240 a minute: the trades can arrive some seconds after the
  positions when the scanner is busy) and kept for a minute, so opening it again costs nothing.
- Flow signals. The order book card's header shows, for the selected market, the weighted book
  imbalance (OBI: the top 10 levels a side, each weighted by its distance from the mid with a
  half-life of 5 bps, from -1 all asks to +1 all bids), VPIN (how one-sided the aggressive flow
  is over the last ten buckets of volume; a bucket is two seconds of the market's day volume, at
  least $1,000, and VPIN shows once five are full) and absorptions: aggressive volume into the
  best bid or ask of at least twice its largest shown size within 3 s while the price held and at
  least half the size stayed. Absorptions are marked on the book and DOM rows and as markers on the
  chart. All three are computed by the core from Hyperliquid's own book and trades, without
  allocating on the update path, in paper and in live mode (`state.micro`).
- Whale filter and Whale VWAP. A minimum size on the tape (10K, 25K, 100K or any amount) hides the
  smaller prints of the 200 it holds; the same size draws the Whale VWAP on the chart: the
  volume-weighted price of the desk's recorded prints at or above it from the start of the UTC day,
  drawn only where the recording holds them.
- Open interest profile. Where open interest was added or taken out by price, from the desk's own
  recording: each change of open interest is put down as New Longs, New Shorts, Longs Closing or
  Shorts Closing by its sign and by which side was aggressive meanwhile, spread over the prices
  traded in that interval, with the net long and short in the legend and how much of the range the
  recording covers. `GET /api/record/oi-profile`.
- Delta on the volume profile. VPVR and FRVP rows show their buy minus sell volume where a row is
  at least 8 px tall.
- Candles. Market Pulse switches between PULSE and CANDLES (`1m · 5m · 15m · 1h`, from
  Hyperliquid's `candleSnapshot` and `candle` stream), drawn with TradingView's Lightweight Charts
  5.3.0 (Apache-2.0), bundled into the page: nothing is loaded from a CDN, the library's logo link
  is off and a plain-text credit takes its place ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
  Volume, a crosshair with OHLCV, and your live levels across the chart - the position's ENTRY,
  resting limit orders, the exchange SL / TP, the waiting Breakout level, LADDER START / END. The
  Pairs tab shows the spread by default and leg A's candles on demand. Indicators, off by default,
  are computed in the browser from the candles already loaded: `VWAP` (anchored at the UTC day),
  `EMA 20` and `EMA 50`, `SMA 20` and `SMA 50`, Bollinger Bands (20, 2) and `RSI 14` in a pane of
  its own.
- Charts, drawings, alerts. One, two or four charts at once (`Charts 1 | 2 | 4` under the chart;
  the first follows the selected market, the others have a market and timeframe of their own).
  Drawing tools: a horizontal line, a trend line, a box, Fibonacci retracement (with 1.272 and
  1.618 when wanted) and extension, a parallel channel (with its middle line, extended right or
  both ways), text notes and the Long / Short R:R box; their points drag, style templates (color,
  width, dash, label) are named and set per tool, and the drawings are kept per market in this
  browser or window. The R:R box sizes from a risk in $ or % of equity through the order plan
  (size, margin, Est. Max Loss with fees, reward per target, up to four targets) and its Execute
  sends the entry with the stop and the take-profit ladder on the exchange: a Smart Maker at the
  touch, a capped level entry away from it, after a confirm or at once with 1-click unlocked.
  Price alerts: a right click on a price sets one (also from a drawn line); it watches the
  mark of a perp or the book mid of a spot pair, fires once as a critical alert (a system
  notification in the desk's window), is kept across restarts and listed in the Alerts tab;
  at most 64. The right-click menu also offers a buy or sell limit at that price (it opens the
  Smart Maker form with the price, or posts a post-only order when 1-click is unlocked) and opens
  the Breakout entry form with that level.
- Order flow from the desk's own recording. The `Flow` switch adds CVD (cumulative delta, in a
  pane of its own), Footprint (aggressive buying and selling at every price of every candle, drawn
  once the chart is zoomed in far enough), VPVR (volume profile of the visible range with the
  point of control and the 70% value area) and Heatmap (resting liquidity of the book behind the
  candles). They are computed only from trades and books the desk itself recorded, never from a
  candle's volume. The recorder keeps every public trade of the markets the desk follows and their
  books (20 levels, once a second) in a ring of segment files of at most 64 MiB per network under
  `<config folder>/recording/<network>/`, in paper and in live mode. It runs on a thread of its
  own behind a bounded queue and never blocks the core: what does not fit is dropped and counted
  (the top bar shows `REC <used>/64 MiB` and turns amber when records were dropped). Where the
  desk was not recording (before the first record the ring holds, while it was closed, while the
  connection was down, or while a market was not followed) the views draw nothing, shade the gap,
  and mark on the chart where the local recording starts; they never fill it from candles. A
  restart or a lost connection leaves a hole in the coverage.
  `GET /api/record/status|trades|books|flow`.
- Reference quotes (opt-in). Switched on in Setup (Feeds & MCP, `Enable Read-Only Market Feeds`) or
  started with `--allow-reference-feeds`, the desk also reads the best
  bid and ask of the selected perp on Binance (`<COIN>USDT`) and Coinbase (`<COIN>-USD`) over
  their public WebSockets: read-only, no key, no account, no order. Only validator perps of
  Hyperliquid's own dex have a counterpart (no HIP-3 market, no spot pair, and the card says so).
  A `k` market (`kPEPE`, `kSHIB`, `kBONK`: a thousand tokens) is compared with Binance's USD-M perp
  `1000PEPEUSDT`, which quotes the same thousand tokens: the spot pair moves in steps of about
  30 bps at PEPE's price, coarser than the basis. A venue that does not list the asset shows "not
  listed", a region the venue refuses "region blocked" (Binance's HTTP 451 sends the desk to
  Binance's market-data-only endpoint first), a connection that dropped "reconnecting". The quotes
  show under the order book card's title ("HL vs Ref (bps)"), as lines on the chart and with the
  basis in bps against Hyperliquid's mid. While it runs the header shows `REF-FEEDS: ON
  (READ-ONLY)` and Setup lists the reference hosts contacted apart from the exchange's. It has a
  gate of its own: the two-host lock above is unchanged and refuses these hosts in every run
  without the option or the switch. The switch opens a dialog that says in three plain points
  what is read, lists the hosts and asks first (the focus starts on Cancel). Your choice is saved
  in `kerf.toml` as `reference_feeds = true | false` and applied in the running desk at once: the
  feeds start for the selected market, and turning it off drops them and closes their sockets;
  until you agree, every address outside the two Hyperliquid hosts is refused before it is
  opened. The command-line
  flag wins: while it is given the switch shows on and locked. `GET` and `POST /api/reference-feeds`
  (turning it on without `consent` is refused, `consent_required`). The Ghost line and the
  chart's other readers of these quotes follow the same switch.
- Aggregated Perp Pulse (opt-in, the same option). The selected perp on Binance (USD-M), Bybit
  (linear) and OKX (swap) beside Hyperliquid's own, and Coinbase's spot pair: price, basis in bps,
  funding per hour (from each venue's interval), open interest (Binance streams none) and 24 h
  volume, with the median price, Hyperliquid's premium against it, the other perps' funding
  weighted by their open interest, the total open interest and Hyperliquid's share. Read from the
  venues' public WebSockets (`fstream.binance.com` `/public` and `/market`, `stream.bybit.com`,
  `ws.okx.com`), never with a key. A venue that refuses the region shows "blocked" with the HTTP
  status. `state.pulse`.
- News-to-Trade (opt-in, the same option). A program of your own sends headlines to the desk,
  signed like the webhook (`POST /api/hook/v1/news`, `X-Kerf-Signature`); the NEWS tab shows them
  with the rules whose `news` trigger they match, and each has Buy / Sell buttons that open the
  Smart Maker form prefilled (they never send by themselves). The desk fetches no news itself; a
  headline trades only through a rule you armed, within its limits.
- Drag on the chart. The exchange SL and TP of the position and your 1-click limit orders get a
  handle on the right of their line (a waiting Breakout level and the two ends of a Scaled Entry
  Ladder are dragged too, as described above). Dragged, the line snaps to the tick and shows the
  new price, the distance from the entry in bps and %, and the PnL if it triggers; `Esc` cancels, and so does
  the pointer leaving the chart (nothing is sent and the line goes back to its order). While a line
  is held the price scale stands still (a chart on Auto is back on Auto when the line is let go).
  On release KERF checks that the order is still on the live order list (one filled or canceled
  during the drag is not moved: nothing is sent and a notice says so) and then the level (a stop or take-profit that would trigger at once against the mid
  or the exchange's mark, a limit that would cross the book, stale data, no request budget left:
  refused, and the line goes back). A stop is moved like Set SL (the new trigger first, the old
  one canceled once the new one rests); a limit order is canceled and placed again at the new
  price through the same certified fee path, once its cancel is confirmed. Moving the stop by hand
  under Auto-BE / trailing drops the protector's own move still on its way; moving it looser than
  a level the protector already set ends the protection, which would only pull it back.
- Favorites. Star a market to pin it on top of the market list; a filter next to the search
  shows only the starred ones.

- Moving the chart. Drag anywhere on the pane to pan in time and price at once (the first
  vertical movement switches that chart's price scale from Auto to manual, at the range on show);
  the wheel zooms time around the bar under the cursor, `Shift` + wheel pans, `Ctrl` + wheel zooms
  price; drag the price axis to stretch the price scale and the time axis to stretch the bars; a
  double click on the pane or on an axis returns to Auto. A small bar at the bottom right of every
  chart holds `Auto`, `Fit`, `Reset` (`Alt + R`) and `Lock` (the price-to-bar ratio: a time zoom
  scales the price range with it). A manual scale stays through new candles and study changes and
  goes back to Auto with a new market or timeframe. The first time a chart is shown a card names
  the four gestures; "Show chart tips" brings it back.
- Trading on the chart. `Shift` + click places a limit order at the clicked price on the passive
  side (buy below the last price, sell above), `Shift` + `Alt` + click a stop entry on the other
  side, with the Smart Maker form's size; a ghost line shows side, price and size while `Shift`
  is held. With 1-click trading armed the order goes out, otherwise the form opens with the
  price. Resting orders, exchange SL and TP, take-profit rungs, waiting entries and the levels of
  a scaled grid are dragged by their lines; while a line is held its plate shows the price, the
  size in coins and USD, the distance from the last price in % and bps, and the estimated P&L
  after fees (for an entry: the average entry and size it would make). `Esc` lets go without
  sending. Dragging an end of a grid re-ranges it, dragging an inner level shifts the whole grid.

### Chart overlays, Live R:R and drag-to-modify

The chart's toolbar is Draw, Overlays, Panes, Flow, Studies, Replay and Charts. A fresh profile
shows nothing new: every overlay and pane below is off until you switch it on, the choices are
kept in the browser, and each overlay is one canvas layer fed from outside the page's render loop.
None of them sends an order.

- Overlays. Walls: the resting walls of the selected market's book (20 levels a side, what the
  book message carries), measured in dollars or as a multiple of the median level, drawn as a run
  for as long as a wall stays at its price while the chart is open; a popover sets the threshold.
  Whale Liq: the liquidation prices of the positions X-Ray has read, one tag per wallet carrying
  its name (see the names below), nearest first and capped, with tags at the chart's edge for the
  ones off the visible range. Ghost (lead-lag): a dashed line of Binance's or Coinbase's price of
  the same asset next to Hyperliquid's, tagged with the gap in bps; it needs the read-only market
  feeds, and its popover asks for the same consent Setup's switch does (nothing is requested
  before it). Whales: bubbles for the large prints X-Ray labelled, and a click opens the Whale
  Dossier card. My Fills: arrows for your own fills with their +5 s and +30 s markouts (the
  history is described below); a markout label is drawn only where it touches no other label and
  none of the tags on the price scale, and the tooltip of an arrow says its markouts when its label
  is left out.
- Live R:R box. A long or short box stretched on the chart from the entry to the stop and the
  targets. An on-canvas panel shows the size, the risk, the R:R, the net P&L at your VIP tier, the
  average entry, the estimated liquidation and the fee rates; the box has `EXECUTE`, flip and a
  close. The liquidation reads `liq ≈` and is an estimate: Hyperliquid's published formula, with
  maintenance margin at 1 / (2 x the market's maximum leverage) and, for a cross position, the
  account value less the other positions' maintenance margin; where the leverage of a market is
  not known it says `liq —`. When more than one position of the account stands on cross margin
  the estimate is marked as such (`≈ est., cross margin shared with N positions`): the account's
  value backs them all and moves with each. For a position that is open on the market the panel
  adds the exchange's own liquidation price (`liquidation_px` of the position state), which is not
  an estimate. The leverage and Cross or Isolated shown in the order entry are the account's, read
  from Hyperliquid (`activeAssetData`); the tooltip says whether they are the account's, this
  paper session's or the default. EXECUTE sends the entry with the stop and the take-profit ladder on
  the exchange, as the panel under the chart does: in PAPER at once, in LIVE after a confirmation
  that shows the order's numbers unless 1-click is unlocked. The Tilt Guard's lock refuses it, and
  on a spot pair or in Bar Replay the box is only a drawing. The panel under the chart (risk in $
  or % of equity, entry, stop, targets, the numbers and its own `EXECUTE`) stands there while the
  box is selected: the chart gives it room out of its own height and keeps 340 px of candles, so
  at 1920x1080 nothing scrolls, and in a smaller window the centre column scrolls to it.
- Drawing tools. Draw shows six in one row (horizontal line or ray, trend line, zone, anchored
  VWAP, Measure, R:R) and `More` holds the rest. The magnet (`M`) snaps the crosshair and new
  drawings to a candle's open, high, low or close, and `Ctrl` turns it over for one gesture.
  Auto Key Levels (`L`) draws the previous day's high and low, the Asia (00-08 UTC), London
  (08-16) and New York (13-21) ranges, and POC / VAH / VAL of the visible range.
- Panes. CVD (from the desk's own recording, never from candles; the notes chip says so when the
  recording is off), OI + Funding in one pane, and Levels.
- Drag-to-Modify. A resting limit order, an exchange SL or TP, a take-profit rung or a waiting
  entry is dragged by its line. The line snaps to the tick, and to a candle's wick or body while
  the magnet (`M`) is on or `Ctrl` is held. Its plate shows the new price, the move in bps from
  where it was, the size, and the P&L after fees at the account's VIP tier: for a stop or
  take-profit what it would realize if it triggers, for a limit order the P&L of filling there
  against the position's entry when it closes or reduces it, and for an order that opens, its
  notional and fee. The cursor changes over a line that can be dragged. `Esc` lets go and sends
  nothing, and so does the pointer leaving the chart. The price scale stands still while the line is
  held, and an order that was filled or canceled during the drag is not moved (the order list is
  checked at the drop; a notice says why nothing was sent). On release, with 1-click trading unlocked the move goes out through the same route as
  before (`POST /api/orders/move`, which checks the level first); with it locked the desk's own
  dialog (never the browser's) asks first, with the move and the plate's numbers, and a No puts
  the line back.
- My Fills from the exchange. Opening a market asks `GET /api/fills/history?coin=` once, and again
  after 60 s while it stays open: the account's fills of the last 30 days from Hyperliquid
  (`userFillsByTime`, paged, newest 2,000 kept), merged with this session's fills without
  duplicates, so entries, exits and markouts stay on the candles after a restart. A fill from
  before this session shows what the exchange booked (direction, closed P&L, fee) instead of a
  markout. The answer is cached for 60 s per account, the read runs off the trading thread, and
  when it fails or there is no account (PAPER) the overlay keeps the session's fills and says why.
- Crosshair Sync. With two or four charts on screen, the vertical time line of the crosshair
  follows the pointer on the other charts (the price line stays on the chart under the pointer).
  A `Sync` button in the chart tools exists only when more than one chart is shown; `Alt + Y`
  toggles it.
- Info line. The header of the active chart ends in one line: the funding rate per hour (signed,
  coloured), the countdown to the next hourly payment, the 24 h volume and the spread in bps, from
  data the page already has. When the chart is narrow it gives up items from the right (the spread
  first) and never wraps.
- Names in X-Ray. A wallet or vault shows, in order, your own tag, its watch-list label, a name
  from the built-in list, the desk's generic "whale", or its short address. The list has 200
  public vault and account names, compiled into the page from what Hyperliquid's own public stats
  endpoints (`stats-data.hyperliquid.xyz`, vaults and leaderboard) listed on 2026-12-01; the page
  never fetches it. Names that read like a private person's name are left out. Your tags
  (at most 500, 32 characters each) are kept in `kerf-prefs.json`, section `whale-tags`.

### Positions and stops

- Exchange stops. A stop attached to a task, or set from the positions table (Set SL), rests on
  Hyperliquid as a reduce-only trigger order, so it protects the position even if KERF closes or
  the internet drops. It is resized as the position grows or shrinks (the new stop goes out first,
  then the old one is canceled) and removed when the position is gone. `EXCHANGE SL ARMED` shows
  on the task card and in the order book. A stop-loss or take-profit an earlier KERF session left
  on Hyperliquid for a position you still hold is adopted at start and after every re-sync: it
  becomes a stop of this session with an id of its own (`stop#<id>`) and is dragged, resized,
  moved by BE and the protectors, kept by CANCEL ALL and removed with the position like any other.
  It keeps the size it had (it shrinks with the position, never grows past that). One with no
  position on its side is left as it is (KERF never cancels it, you can) and adopted if such a
  position opens.
- One-click closes. Every open position (the positions table, the order book card of its market)
  has `25%` `50%` `75%` `100%`, which close that share at market, and `Chase Exit`: a reduce-only
  Smart Maker that follows the best bid or ask until the close is filled or you cancel it. It
  never goes to market, so it pays no taker fee and takes no slippage - and it may not fill if
  the market runs away. The small `+IOC` switch next to it (off by default) turns the button
  into `Chase + IOC`, the Passive Chase Close below: the same passive close, which sends what is
  left as a reduce-only IOC once the book has run away by the threshold in the field beside it.
  These are the only close controls of a row: one set, each saying how it closes. A part worth
  under $10 cannot rest or be sent on Hyperliquid: those shares are greyed with the reason,
  `100%` always works. With 1-click trading locked each of them asks first, with the size and
  the estimated proceeds.
- Tilt Guard (Setup -> Risk & Execution; off by default). Three limits, each optional: a daily
  loss limit in dollars and / or percent of the day's starting account value, which locks new
  entries until the trading day ends; a number of losing trades in a row, which locks them for a
  cooldown; and a size cap after a losing trade, which for a while holds back an entry several
  times larger than the one that lost. `Soft` only warns; `Hard` refuses, the top bar counts the
  lock down, and the order forms say `LOCKED`. Before a lock the top bar shows the room left: the
  day's loss against its limit and the losing streak against its count (amber from 60% of a
  limit, red from 85%); a click on it opens these settings. It stands before every way of opening a position
  - forms, hotkeys, the chart, rules, scripts, the extensions API - and before no way of closing
  one: partial closes, Chase Exit, reduce-only orders, stops, CANCEL ALL and FLATTEN ALL always
  work. A hard lock cannot be lifted from the desk: while it runs the settings can be tightened,
  not loosened. Orders already working when a lock begins keep working (CANCEL ALL takes them
  off), and fills made while KERF is closed are not counted.
- Positions. Next to the close controls above every row has Set SL, BE, Protect and Reverse. A
  partial close worth less than
  $10 is refused before anything is sent (Hyperliquid accepts a reduce-only order below $10 only
  when it closes the whole position); 100% goes through at any size. BE moves (or sets) the
  exchange stop to the entry plus the round-trip fees, but only while the position is far enough
  in profit for that stop not to fire at once. Each row also shows the margin mode and leverage
  (`10x cross`), the margin the position holds, the liquidation price with its distance from the
  mark, and the ADL rank. Hyperliquid deleverages the users in profit with the highest index
  `(mark / entry) x (notional / account value)` first (a short's price ratio taken as
  `entry / mark`) and does not publish that queue, so the rank is an estimate from the documented
  formula: the order of your own positions in profit, 1 = deleveraged first.
- Quick buttons: `BE`, `25%`, `50%`, `Flip`. They sit in a small cluster at the right end of the
  position's entry line on the chart (shown when the pointer is near it) and in every row of the
  positions table. `BE` moves the exchange stop to breakeven; its tooltip prints the stop price
  and the round-trip cost in bps the core sends with the position (`positions[].be`, 1.2.0: the
  very level a click sets, so the two cannot differ; `GET /api/positions/breakeven?coin=` gives
  the same preview and sends nothing). A refusal of BE is remembered for that position only and
  goes when it closes or reverses. The level
  uses the account's own exchange rates and KERF's builder fee at your VIP tier (the entry fee is
  what this session's opening fills really paid when they explain the position, else the taker
  rate plus the builder fee). `25%` and `50%` close that share: by default as a Chase Exit
  (reduce-only, passive, never at market; `POST /api/positions/chase-exit` takes a `fraction`),
  or as a market reduce-only close (`POST /api/positions/close`) when the switch next to `+IOC` in
  the positions table is flipped. `Flip` is Reverse and asks first unless 1-click is unlocked.
  `Ctrl + Alt + E`, `Ctrl + Alt + A` and `Ctrl + Alt + D` are the same three by key; Reverse has no default key.
- Passive Chase Close. `Chase + IOC` (Chase Exit with its `+IOC` switch on) closes the share
  passively with a reduce-only Smart Maker. Once the book runs against the position by the escalation threshold
  (30 bps by default, 2-500) from the touch the close started at, the chase is stopped and, when
  it is over, what it did not fill goes out as a reduce-only IOC within the 50 bps flatten cap,
  never larger than the position. CANCEL ALL, FLATTEN ALL and Stop All drop the escalation with
  the chase. `POST /api/positions/chase-close`.
- 1-Click Reverse. Reverse on a row (or a key of your own: it has no default key, see [Hotkeys](#hotkeys)) closes the position
  with a reduce-only IOC within a slippage cap (50 bps by default, at most 500) and then opens the
  other side with an IOC for the size the close actually filled, read from the fills and not from
  the request: a close that filled in part reverses that part, one that filled nothing reverses
  nothing, and less than $10 is not reopened. Each order is sent once, whatever happens to it.
  With `keep stop` on, the position's exchange stop and take-profit move to the new side at the
  same percent distances. It asks first unless 1-click is unlocked. One reverse per market at a time;
  CANCEL ALL and FLATTEN ALL stop one that has not opened yet. `POST /api/positions/reverse`.
- Bulk actions. Close losers, Close winners, Trim 25% and Trim 50% in the Positions tab's strip,
  each with a confirmation listing what it touches and a result dialog afterwards. They act on
  every perp position by its unrealized P&L (or the same share of each) like the close buttons
  would (a partial close under $10 is skipped for that market only); a leg of a running pair or
  carry and a market with a reverse or a chase close working are skipped, with the reason.
  `POST /api/positions/bulk`.
- Stress test. The Stress test tab moves every perp mark by -5, -10, -15, -25 and +15% (or by
  moves you type) and shows, per scenario, the P&L change, the account after the move, the cross
  equity and maintenance margin, their ratio and what would be liquidated, and the move at which
  the cross part would be liquidated. Maintenance margin is taken as half the initial margin at
  the market's maximum leverage (`notional / (2 x max leverage)`), as Hyperliquid documents it;
  cross positions share the equity outside the isolated ones, an isolated position stands on its
  own margin (read back from the exchange's liquidation price, on paper from the entry notional
  over the leverage). It is a linear estimate from the account's last read, not the exchange's
  liquidation engine. `POST /api/positions/stress`.
- Position protection. Auto-BE moves the exchange stop to breakeven by itself once the position
  is a set profit in percent or bps of the entry, or as soon as the first take-profit of its ladder
  fills, or whichever comes first. Breakeven is the entry beyond the round-trip fees at the
  account's own rates, plus an optional offset in bps; a breakeven stop that would sit on or past
  the mark (the market came back through it) waits until the mark leaves room. Step trailing
  follows the best mark at a set distance. Both move
  real reduce-only trigger stops on Hyperliquid and only ever tighten them. Trailing moves a stop
  at most once per 3 s and only by a step worth making (20 bps by default), so it lags a fast
  market on purpose. Both watch Hyperliquid's mark price, the one its triggers fire on; it can
  sit a few bps away from the middle of the book, and the Protect window shows it.
- Take-profit ladder. Instead of one take-profit, an exchange stop can carry up to 4 rungs: each
  a price or a distance from the entry and a share of the position (30 / 30 / 40, or 50 / 25 with
  the rest left to the stop). Every rung is its own reduce-only take-profit trigger on
  Hyperliquid, sized on the lot grid so the rungs never add up to more than the position. A rung
  that would be under the $10 minimum is refused when the ladder is set. After a rung fills the
  stop shrinks to what is left (the smaller stop is placed before the old one is canceled), and
  the other rungs are resized cancel-first, so the take-profits on the exchange never exceed the
  position. Drag a rung's line to move it alone; x on its order removes only that rung. CANCEL
  ALL keeps the stop and its rungs; FLATTEN ALL closes the position and every leg goes with it.
- Trailing stop. The distance is set in %, bps or USD; it starts at once, at a profit or at an
  activation price. Each move needs the minimum step and the cooldown, so one position costs at
  most one placement and one cancel per 3 s, and the desk moves at most one stop per second over
  all positions (under 2 requests a second in the worst case; the rate guard holds a move when the
  budget runs low). A stop that would be at or through the mark is not sent: the one that rests
  stays, and a stop the market gaps through raises the usual alert. Dragging the stop while a
  trail runs: tighter, and the trail goes on from there; looser than the trail's own stop, and the
  trail is removed (it would pull the stop straight back). The trail's settings, best mark and
  last stop are written to `kerf-standing-<network>-<account>.json` next to the config (the best
  mark at most every 5 s) and put back after a restart, only onto the same market and side with a
  stop resting, and never looser than the stop found there.

### KERF Script, backtests and strategies

- KERF Script ([docs/kerf-script.md](docs/kerf-script.md)): indicators and strategies written in
  a small vectorized language and run by the desk itself, over Hyperliquid's candles (up to
  5,000 bars), the settled hourly funding and the desk's own recording (delta, CVD, open interest,
  mark, oracle: no value where nothing was recorded). The SCRIPTS tab of the bottom panel holds
  the editor (errors with line and column), the 18 scripts that come with the desk, your own as
  `.kerf` files next to the config (import and export are those files), the inputs, and the
  plots on the chart (on the price or in a pane under it, markers, alerts raised on closed bars).
  The engine has no I/O at all and a budget of operations and memory.
- Backtests over the same bars: fills at the next bar's open, the account's taker and builder fees
  and slippage on every fill, stops and targets from the bars' high and low (the stop first when a
  bar reaches both), funding at every hour held. Trades, equity, drawdown, Net P&L, max drawdown,
  Sharpe, Sortino, profit factor, win rate and exposure; the trades as CSV.
- Strategies on the account, only when you start one, and only with its three limits: the
  largest position, trades an hour, and the loss at which it flattens and stops. Evaluated once per
  bar that closed after it started, acting through Smart Maker, Scaled Entry or a capped IOC (the
  script's stop on the exchange) and Chase Close or FLATTEN, with every check the desk applies to
  its own orders. CANCEL ALL, FLATTEN ALL and QUIT stop every strategy.
- Bar Replay on the chart: the history played bar by bar (1x-20x, a bar at a time) with a Replay
  Paper account of its own (market and limit orders, a stop, a take-profit ladder, the R:R tool),
  filled from the replayed bars only, apart from the journal and the analytics.
- Your own data in the Backtester and Bar Replay: import a CSV or Parquet file of bars (up to
  64 MiB and 200,000 bars, kept as `imports/<id>.json` next to the config, at most 32). Columns
  are found by name, any case: a time (`time`, `timestamp`, `date`, `datetime`, `open_time`,
  `t`, `ts`: unix seconds to nanoseconds by their size, or ISO 8601 in UTC), `open`, `high`,
  `low`, `close` (`o h l c`; a lone `price` or `close` makes flat bars), and when present
  `volume`, `buy_volume` / `sell_volume`, `oi`, `funding`. Rows that cannot be read are skipped
  and counted; a time given twice keeps its last row. Parquet is read by KERF's own reader (flat
  columns; PLAIN, dictionary, RLE and DELTA_BINARY_PACKED encodings; data pages v1 and v2; no
  compression, Snappy, GZIP or ZSTD with KERF's own Zstandard decoder), so a file from pandas,
  polars or DuckDB opens as it is. A backtest of an imported file uses the default fee rates and
  says so. `POST /api/import`, `GET /api/import`, `"dataset"` on `/api/script/*`.

### Rules, MCP and the desk

- No-code rules (the RULES tab): a rule watches one market and, when its triggers turn true
  (ALL or ANY of up to six: price above / below, weighted book imbalance, VPIN, an absorption at
  the bid or ask, a whale print from X-Ray with its size, side and intent, a liquidation zone
  near the price, funding, spread, the position's P&L or side, a time window in UTC, a news
  headline, a move on a leading venue), fires up to four actions: an alert, a Smart Maker order
  (with an exchange stop), a close of part of the position, the market's cancel, PAUSE ALL RULES,
  cancel makers, pause the Smart Maker (the last two are under
  [Crash Mode and the Anti-Snipe Shield](#crash-mode-and-the-anti-snipe-shield)). A rule fires on the edge,
  never on every tick, and only within its limits: a cooldown, fires in any 60 minutes, and the
  dollars its orders may send in any 60 minutes (required for a rule that orders). On a live desk
  a rule that is not armed for live alerts what it would have done instead. Orders go through the
  desk's own engines with every check they have. PAUSE ALL RULES stops them all; CANCEL ALL,
  FLATTEN ALL and the dead man's switch pause them too and say so. The matrix shows each trigger's
  live truth and reading, the fires this hour and the dollars sent. Kept in `kerf-rules.json`;
  `GET /api/rules`, `POST /api/rules/save|remove|enable|pause`.
- A local MCP server: an AI assistant on this machine can read the desk - a market's
  microstructure (OBI, VPIN, absorptions, the book), the recorded order flow and open interest
  profile, X-Ray's large orders and accounts, the trade journal's analytics, the portfolio's risk -
  and backtest a KERF Script. The sixth tool, `run_script_backtest`, is off by default: it is
  offered only when the desk was started with `--mcp-allow-backtest` and Read-only (on by
  default) is switched off in Setup; that switch changes nothing else. No tool
  can place, change or cancel an order: a test in `crates/kerf/src/mcp_tools.rs` fixes the list
  of the six tools, lets no tool that reads the desk take an order's size, side or price as an
  argument, and holds the tools' own code to three read requests of the core (the backtest
  reads candles and funding through the script API). Reading still hands data out:
  `analyze_trade_journal` and
  `get_portfolio_risk` answer with the account's own data (positions, P&L, the journal), a
  backtest's answer names the fee rates it charged (the account's own when the desk knows them),
  and the MCP client that asked passes the answer on to the model of its provider. KERF does not
  send these answers anywhere itself, it only answers the calls it gets; what reaches a model,
  and whose, is decided by the client you connect. Off until switched on in Setup -> Feeds & MCP; every call needs
  the token from `kerf-mcp.token` (rotate it there); every call is written to the audit log
  (`kerf-mcp-audit.jsonl`, also shown in Setup). Over HTTP at `POST http://127.0.0.1:8787/mcp`
  (Streamable HTTP, JSON answers, `Authorization: Bearer <token>`), or over stdio with
  `kerf --mcp --config <kerf.toml>`, which Setup's copy button writes as a ready
  `mcpServers` block for Claude Desktop and the like. Setup's Inspector calls a tool by hand: pick
  it, fill the form made from its input schema (refused on the page field by field when out of
  range), run it and read the answer as a tree, with the time and size; the call goes through the
  same server, token and audit log as a client's.
- Keep Awake: Setup's switch keeps the computer from sleeping while the desk on screen runs (the
  screen too when asked), through `SetThreadExecutionState` on Windows, `caffeinate` on macOS and
  `systemd-inhibit` on Linux; the top bar shows it. Off by default, kept in kerf.toml.

- Markouts and the Execution Scorecard. Every fill gets a post-fill markout at +5 s and +30 s in
  the execution log: green for a good entry, red for adverse selection, `...` while the timer
  runs. A click on SESSION FEE SAVINGS opens the Execution Scorecard: maker vs taker fees saved
  (net of the builder fee), book impact saved, the shield's retreats with the share the market
  confirmed and the adverse selection avoided, the average markouts, and the KERF fee paid next to
  the execution value. Export Session CSV writes every fill with its markouts.
- Execution Journal. Every fill (fee, builder fee, realized PnL, markouts) and every finished task
  (saved against the taker, and for a TWAP against Hyperliquid's native TWAP) is appended to
  `kerf-journal-<network>-<account>.jsonl` next to the config
  (`kerf-journal-<network>-paper-<account>.jsonl` in paper mode), at most 8 MiB plus one rotated
  file, readable by your account only. The Scorecard's `JOURNAL` mode sums it per ticker for this
  session, 7 days, 30 days or everything, and `Export CSV` downloads the fills of that range
  (RFC 4180; a text cell that a spreadsheet would run as a formula gets a leading apostrophe).
- Funding. Live, every funding payment of the account is read from the `userFundings` stream and
  from `userFunding` (at start from where the last session's reads ended, after every reconnect,
  75 s after every hour, and when a position's `cumFunding` says one is missing), booked once
  whichever copy arrives first, and split between the pairs that held the position at that hour
  by the size of their legs; what they leave (a manual position, another task) is the account's.
  Paper settles its open perp positions at every hour boundary (UTC) at the market's own hourly
  rate on its oracle price. Each payment is a `funding` line in the journal, a `FUNDING` row per
  owner in both CSV exports (`funding_usd`, signed as the cash moved), a column of the journal
  table, and part of its net PnL: `sum(realized_pnl_usd) - sum(fee_usd) + sum(funding_usd)` of
  the perp rows is the change of the perps account value.
- Analytics. The Analytics tab of the bottom panel (`Alt+A`, also as a pop-out) reads the Execution
  Journal of this network, mode and account for a range (this session, 7 days, 30 days, all
  time): the equity curve of the net P&L with its deepest fall marked, a calendar of UTC days,
  and the metrics: net, realized, fees, funding, volume, maker share, win rate, profit factor,
  average win and loss, expectancy, largest win and loss, max drawdown, best and worst day, and
  the Sharpe figure of the active days (the mean of their net over its standard deviation, times
  sqrt(365)). The net P&L of a fill is its realized P&L minus its fees (a spot buy's fee is in the
  tokens and is carried by the sale's realized P&L); a funding payment adds its USDC; unrealized
  P&L is not in it. A closing fill wins when its realized P&L beats its own fee. Days CSV saves the
  calendar, Fills CSV the fills of the range, and Copy card puts a stats card (range, net P&L, win
  rate, profit factor, max drawdown, fills, volume, network, mode) on the clipboard as an image
  drawn in the page; nothing is uploaded. `GET /api/analytics`.

### Accounts

- Account modes. Manual (standard), Unified Account and Portfolio Margin are detected
  (`userAbstraction`) and their collateral is read where each mode keeps it. Setup and the account
  menu show the mode and the available balance.
- Sub-accounts. Save several named accounts and switch between them from the ACCOUNT menu in the
  header (arrow keys and Enter work there too); it shows each account's role, the account mode and
  the free balances. A sub-account is traded by its master's agent (`vaultAddress`).
  `Ctrl+Alt+1` .. `Ctrl+Alt+9` switch to the saved account of that number.
- Several desks at once. Each account has a desk of its own, and several run in one KERF: a
  switch away from an account whose desk has work (a task, a guard watch, an exchange stop or a
  protector; or a part in the copy) leaves that desk running in the background with its engines,
  stops, dead man's switch, journal and standing file, and switching back brings the same desk to
  the front, in the mode it ran in. A desk with nothing to do stops on the switch, and the account
  switched to starts on a fresh desk of its own. The DESKS tab lists every desk (mode, engines at
  work, equity, P&L, positions), starts a desk of another saved account in the background (in
  PAPER: LIVE is confirmed on screen for each account) and stops one; the header shows `N DESKS`.
  At most 3 run at once (it was 8 before 1.2.2): each desk holds three WebSocket connections and
  Hyperliquid allows an IP address 10, so three desks hold 9 and one is left for `kerf record`
  or another tool; a fourth is refused with that reason. A desk in the background says nothing
  to the page or the automation API
  and leaves the market data recording to the desk on screen; each desk tags its orders with a
  session tag of its own, and desks of one agent key share one nonce counter.
- Multi-Account Desk (Copy / Lead). The DESKS tab, its palette entries and this block exist only
  while two or more accounts are saved: with one wallet none of it is on screen. One leading
  account and 1 to 7 followers in the settings, of which 2 copy at once since 1.2.2 (a follower
  that copies needs a desk and 3 desks run at a time: a copy with more switched on is refused at
  Start copying and says how many desks it needs), each through its own desk and its own
  trade-only agent; no key and
  no order leaves this machine except to Hyperliquid. Started by hand (off at every start of
  KERF), it mirrors every fill of the leader on the followers: the part that closed the leader's
  position as a reduce-only IOC (never more than the follower holds), the part that opened as an
  IOC within a slippage cap (30 bps by default); fills of one IOC burst go out as one order;
  under $10 a copy is skipped and logged. Each follower gets its orders on its own, so one that
  refuses, lags or stops changes nothing for the others, and one whose equity fell past its loss
  limit leaves the copy. The status lists what was copied, skipped and failed per follower, with
  the reasons.
  - Sizing per follower: Equity % (its share of the leader's equity) or a fixed multiplier, with
    the presets `0.5x`, `1x` and `2x` and Custom (0.01x to 10x); a cap per trade in dollars, a
    largest position and a loss limit can be combined with either.
  - Preview. For the leader's last fill, or an example, each follower's own desk works the order
    out as it would a real one and shows what it would do and why a size is clipped (by the cap or
    its own limits) or skipped (under the $10 minimum); nothing is sent.
  - One risk contour for the group: a shared daily loss limit over the leader and every follower
    (realized P&L after fees of the fills the desks saw since 00:00 UTC, plus unrealized). When it
    is crossed, copying stops, every account's resting orders are canceled and, unless that is
    switched off (it is on by default), every account is flattened; the reason is written to every
    desk's log and shown on the page.
  - FLATTEN ALL ACCOUNTS (two-step confirmation, also in the command palette) cancels and
    flattens every desk of the group in parallel, each through its own desk and guards, reports per
    account what happened and stops copying. An account that is slow or refuses holds up no other,
    and no copied order is sent after it. It includes followers that are switched off.
  - A follower is armed only when its agent key is on this machine and approved on the exchange (a
    PAPER desk sends nothing and needs none): the page says which account lacks what and links to
    that account's Setup step. Each follower's orders carry the builder fee of its own account's
    VIP tier.
  - Tested against the local mock exchange with a leader and three followers: a follower that
    refuses or lags, partial fills of the leader, the leader reducing while a follower holds less,
    reduce-only closes never opening, a close copied while the follower's account reads are
    refused or its snapshot is late, the group limit crossed in the middle of a burst of fills,
    FLATTEN ALL ACCOUNTS while copies are in flight. Not run with real accounts.
  - A close is not cut to a late snapshot (since 1.2.2). A follower's desk takes its own fills from
    the stream at once and counts its copied orders still on their way, so a close that follows an
    entry within a moment, or comes while the follower's account reads are refused with HTTP 429,
    is copied in full. A close the desk cannot send yet is kept and sent when it sees the position,
    for up to 60 s; after that the desk raises an alert. What is kept does not survive a restart of
    the desk. A follower that still holds a position 15 s after its leader went flat is listed on
    the DESKS tab with an Align button that closes it; nothing closes it by itself. v1.2.1 cut a
    close to the last account snapshot and could skip it. Not fixed yet: a copied close that
    reaches Hyperliquid and is refused with HTTP 429 is not sent again yet. 15 s after the leader
    is flat, the GROUP DIRECTION DESYNC line shows the follower that still holds the position,
    and Align closes it. Sending such a close again comes in the next release.
- Sub-accounts block. When the account on screen is a master with sub-accounts, the DESKS tab and
  Setup's Advanced section (Saved accounts and sub-accounts) list each one with its name, short
  address and equity (its perps wallet plus its spot USDC) and an `Add to Multi-Account Desk`
  button. It saves the account if it is not saved yet (it never switches the desk to it) and adds
  it as a follower that is switched off, at a fixed 1x with no cap. It is refused while copying
  runs, for a follower already in the desk, for the leader itself and past 7 followers, each with
  the reason. The balances are read off the trading thread (`subAccounts` with the states it
  carries, else `clearinghouseState` and `spotClearinghouseState`, each ended after 5 s); one that
  cannot be read shows no number. It is asked once per master, kept for 60 s, and hidden when there
  are no sub-accounts. `POST /api/copy/followers/add`.
- Accounts overview. Setup's Account step and the header's ACCOUNT menu list every saved account
  of the network (at most 20) with its value, margin in use, withdrawable, open positions,
  unrealized P&L and spot USDC, sortable, with a switch per row. All of them are read at the same
  time with `clearinghouseState` and `spotClearinghouseState` when the view opens and every 30 s
  while the page is visible; a figure the exchange did not give shows as missing, and an account
  that could not be read says why. The figures are those of the validator perps and spot USDC:
  HIP-3 dexes keep clearing states of their own, shown for the active account.
  `POST /api/accounts/overview`.
- Sub-account discovery. Find sub-accounts asks the exchange for the sub-accounts a master
  address owns (`subAccounts`) and saves them under names you can edit, one by one or all at once.
  Each row also carries the sub-account's equity and withdrawable USD (null when unread), whether
  it is saved and whether it is in the Multi-Account Desk. `POST /api/accounts/discover`.
- One nonce source per signing key. Every client signed by the same agent key in the process (the
  engine's, the cores of its sub-accounts, the paper core's throw-away key, the command-line
  helpers, the onboarding signatures) draws its nonces from one shared source, so two of them
  never send the same one: Hyperliquid refuses a nonce it has seen from that signer.

### VIP fee tier and the Execution Leak Audit

- Fee tier. KERF's builder fee follows the account's 14-day volume on Hyperliquid (the schedule
  is under [Fees](#fees)). Setup, Account & Mode shows it in a `VIP Fee Tier` card once an account
  is connected: the tier, what KERF's fee is now, the 14-day volume with a scale to $25M (Pro) and
  $100M (Desk), the state of the referral code `KERF` (Bound, Not bound, Another code, Cap reached,
  Not read), the link <https://app.hyperliquid.xyz/join/KERF> and the rules in words under `How the
  fee works`. `Apply Code KERF` appears only while the account has no code: it signs `setReferrer`
  with the approved agent (LIVE only; PAPER refuses and says to switch to LIVE or use the link; any
  other code is refused; an account already bound to KERF sends nothing; one bound to another code
  is told so; the exchange's own refusal is shown in its words). The core reads the two numbers off
  the trading thread - `referral` (the code and the account's cumulative traded volume) and `userFees`
  (the last 14 `dailyUserVlm` rows) - when the desk starts and every 10 minutes (after a failure
  30 s, doubling to 10 minutes; a minute's rest after any HTTP 429), and keeps them in
  `kerf-fee-tier.json` next to the config. Numbers that were never read, or are older than 24 hours,
  count as Standard: the fee is charged rather than assumed away. Every order, the paper engine's
  simulated builder fee and the estimates (the ticket's fee line, the R:R box, the breakeven stop)
  follow the tier; `GET /api/fee-tier`, `POST /api/referral/apply`; `hello` carries
  `builder.vip_tier`. The approval you give once is unchanged: 0.005% covers every tier.
- Execution Leak Audit. The ANALYTICS tab has a section under its toolbar, folded to one
  sentence for the range you chose (this session, 7 days, 30 days, all time): `Main leak this
  session: adverse selection after maker fills, $9.40 (1.04 bps)`, `No measurable leak` or `Not
  enough fills yet`. Open, it shows four cards worked out from the Execution Journal: Maker vs
  taker fees (fees paid, in bps of volume, the maker share, what the maker fills saved against the
  exchange's taker rate, `KERF fee saved` - KERF's fee at the Standard schedule minus the fee
  charged: your VIP tier's discount and the emergency closes, which carry no KERF fee - and what
  every fill would have cost as a Standard-tier taker), Adverse selection (the +5 s and +30 s
  markouts of the maker fills, as a cost), Funding impact (paid, received, net) and Slippage & stop overrun
  (a taker order's fill against the mid when it was sent; an exchange stop's fill against its
  trigger price). The main leak is the largest positive cost of the five; its card carries one line
  of advice, never a promise. A cost is a red minus, a saving a green plus. A number the journal
  does not hold is a dash, never a zero: journal lines gained `decision_px` and `trigger_px` in
  1.1.0, so slippage of older fills is not measured. A market the desk no longer knows is left
  out of the three savings figures. `GET /api/analytics/tca?range=session|7d|30d|all`.

### Headless desk, bots and intents

- `kerf run --headless --api --paper` runs the desk with no window and no browser, for a server or
  a bot's machine. While no page is attached the core builds nothing for one, so an idle headless
  desk is its engines and market data. `kerf attach` opens a page on it, signed in, at any time.
- Intents. A program on this machine says what it wants, not how: `POST /api/ext/v1/intents` with
  `smart_maker`, `chase_exit`, `scaled_ladder` or `twap`, idempotent by its own `client_id`. The
  desk's own engine does it through the path of the button on the page, with every guard. `GET
  /intents` and `/intents/{id}` give the state, the filled size, the average price, the fees and
  the engine's last words; the stream carries `intent` and `bots` events.
- PAUSE BOTS. The `BOTS` chip in the top bar exists only while a program has a task running
  here, or the API is on in a headless desk. It lists the tasks (progress, the program's own id)
  and has `PAUSE BOTS` and `FLATTEN ALL`; both are in the command palette. A pause makes the
  API's tasks stop quoting and pull their resting orders (positions and exchange stops stay); new
  intents answer `409 bots_paused`; cancels, closes and FLATTEN ALL are never held. A scaled ladder
  cannot be put back once pulled, so the pause ends it. A pause always says why it is on - asked
  for, the start-up check found something on the account, the kill switch, or the agent wallet
  gone - beside RESUME BOTS on the chip and as `pause` in the API (1.2.2).
- The guide, the routes and a standard-library Python client (`kerf_client.py`, also copied in one
  click from Setup, Feeds & MCP, Quick Start) are in [docs/extensions.md](docs/extensions.md) and
  [docs/openapi.yaml](docs/openapi.yaml).

### Crash Mode and the Anti-Snipe Shield

- Crash Mode. The core counts the book updates and prints of its trading feed per second against
  a slow baseline of its own. It enters at 250 events a second and at least four times the
  baseline, held for 300 ms (after 20 s of learning at the start of a session), and leaves when the
  rate has stayed under half of that for 8 s; after 15 minutes the rate that is left becomes the
  new baseline. While it is on, the core pushes the secondary topics (tape, candles, mids, the
  market list, the radar, the rules view) four times less often, and the page repaints the panels
  that are not on the order path together, about 16 times a second from one timer, with the chart's
  heavy effects (heat bands, bubbles, the ghost line, footprint redraws) off. The page enters the
  mode by itself too when its own frames stay slower than 70 ms for 3 s. What is not slowed: the
  selected market's top of book, positions, orders, the engines, the order ticket and the
  emergency buttons. Requests and the account's own streams are handled before queued market data,
  so a CANCEL ALL is not queued behind a backlog of book updates (core test, debug build: 40,000
  queued book updates, then CANCEL ALL, answered after 2 of them). A `CRASH MODE` badge shows in the
  top bar; Setup, Risk & Execution has Auto (the default) and Always off, which still measures the
  surge and slows nothing. `GET` and `POST /api/crash-mode`.
- Anti-Snipe Shield. A rule trigger, `reference_move`, fires when a leading venue's price (Binance,
  Coinbase, Bybit, OKX, or any of them) of a leader such as BTC or ETH moves by at least a number
  of bps (1 to 2,000) inside a window (100 ms to 30 s), up, down or either way. It is judged when
  the quote arrives, not on the rules' one-second tick, from the leader's extremes kept in 25 ms
  buckets; at most three leaders across the enabled rules. Two new actions: `cancel makers`
  (scope `alts`, every market but the leaders the rule names; `all`; or the rule's own market)
  pulls the desk's resting maker orders, a ladder's entries (its take-profits stay) and your plain
  limit orders, never a stop or take-profit; and `pause Smart Maker` for 1 to 300 s stops new
  quotes and pulls the resting ones, with positions and stops untouched, and ends by itself. The
  rules' usual limits apply (cooldown, fires an hour, live arming). Without the read-only market
  feeds the rule says `needs Read-Only Market Feeds` and never fires. Setup, Risk & Execution has
  three presets, all off, each an ordinary rule that the RULES tab lists and edits: BTC shock
  (Binance), 15 bps in 2 s, cancel the makers on every market and pause 10 s; ETH shock (Binance),
  20 bps in 2 s, cancel the makers on every market and pause 10 s; Coinbase lead (BTC), 12 bps in
  1.5 s, pause 5 s. Their cooldown is 10 s and they fire at most 30 times an hour. Binance is read
  from its USD-M futures `bookTicker` (`fstream.binance.com`), whose quotes carry the exchange's
  event time `E`: the window is counted on that clock, so a socket that stalled and hands over
  its backlog at once does not read as a fast move, and a real impulse right after a pause is
  read on its first quotes. A stream without an event time (Coinbase; Binance's spot pair when
  the futures host refuses the region) is judged by arrival and waits 250 ms after a hole in its
  own data. Measured in a
  debug build against the paper engine: a leader's quote to the cancel and pause requests built
  took 3.4 to 6.4 ms. They have not met a real exchange, and a reaction in milliseconds on the
  desk is not a promise about where an order stands on the exchange's book.
- The Shield's status is one word from the core (1.2.0). The chip in the header of ORDER ENTRY
  prints `state.shield`, worked out in one place from the feeds, the rule book, the pause and the
  leader feeds; the first of these that holds: `Shield NO FEEDS` (the read-only market feeds are
  off), `Shield OFF` (no Anti-Snipe rule is on), `Shield PAUSED` (the rule book is paused: by
  CANCEL ALL, FLATTEN ALL, the dead man's switch, a rule or you - one click on the chip, or
  `Resume` in the banner under the header, resumes it), `Shield DRY (alerts only)` (no rule is
  armed for a live desk), `Shield DEGRADED (fallback)` / `Shield DEGRADED (feed down)` (a leader
  a rule reads runs on the fallback stream, or is not live, with the reason), and `Shield ON`
  only when the feeds are direct and live, a rule is on, nothing is paused and the rule is armed.
  A preset's row prints the rule's own status (`DRY`, `PAUSED`, `ARMED`), so it cannot say
  `ARMED` under a chip that says `DRY`. The chip's tooltip and Setup -> Feeds & MCP print the
  host each leader is really connected to and the clock its quotes are judged by:
  `Leader BTC: fstream.binance.com · event time E · live`, or
  `Leader BTC fallback: stream.binance.com · local time · live`.
- A slow link is said. With a median exchange acknowledgement above 300 ms, or five pings of the
  trading socket in a row above 200 ms, an amber badge stands by the Shield chip and in the
  Smart Maker form: `High RTT (~X ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms)
  to beat CEX impulses`. It warns; it blocks nothing.

### L2 Replay Lab

- Record. `Record L2` in a collapsed `L2 Replay Lab` block of SCRIPTS / BACKTEST (nothing new on
  the default screen), or `kerf record --coin BTC --minutes 30`, writes every book and best-price
  update the desk receives for one market (the `l2` book feed, about every 550 ms on mainnet, and
  `bbo`, about every 80 ms: [docs/api-spec.md](docs/api-spec.md) section 4) and every trade, not
  one book a second, into a `.kl2` file in `recordings/` next to the config. Public market data
  only: no account, no key. The format is versioned: a header (market,
  tick and lot size, network, start), frames of about a second or 64 KiB that each stand alone (the
  first book whole, later updates as differences) with a CRC-32 each, compressed with KERF's own
  Zstandard encoder (checked against the in-tree decoder and Python's `compression.zstd`), and an
  end frame with a summary. A truncated file is read up to its last whole frame and says so.
  Writing never holds up the core: frames pass a bounded queue to a writer thread, and one the
  queue refuses is dropped, counted and written into the next frame. One recording is capped at
  240 minutes or 256 MiB and the folder at 2 GiB; past that a new recording is refused in words and
  nothing is deleted behind your back. The panel lists recordings with market, length, size and
  drops, and can delete one or open the folder. This is not the always-on recorder behind the
  Flow views (`recording/<network>/`, one book a second in a 64 MiB ring).
- Replay. `kerf replay <file>` or the panel runs a deterministic simulation: no clock, no network,
  no randomness, so the same file and settings give the same numbers. What trades is the desk's
  real Smart Maker (as the desk configures it) or a plain post-only order joining the best price.
  An order joining a level stands behind the size shown there when it arrives; trades at that
  price eat the queue ahead of it first; size that leaves a level without a trade is a
  cancellation split between ahead of and behind your order by a stated model (`proportional` by
  default; `pessimistic` takes from behind you first and `optimistic` from ahead of you, shown for
  comparison); a trade or a book move through your price fills what is left. Latency (one way, 50
  ms by default) delays every order, modify, cancel, answer and fill, so a cancel can lose the race
  to a fill; a post-only order that would cross is refused. Fees are those of a tier (standard,
  pro or desk, with the referral flag). The report gives the fill rate (orders and size), the net
  P&L after maker and builder fees marked to the last mid, the maximum drawdown, the +5 s and +30 s
  markouts of the fills in dollars and bps, the requotes, rejects and lost cancel races, and a
  table of the fills; `--json` for a program. The panel can run one tape at 0, 50 and 200 ms side
  by side.
- What it is not. The recording has no oracle, so the shield's oracle signal is not replayed, and
  the number of orders at a level is not recorded. A replay is a model of your settings on a
  recorded tape, not a promise of fills: how the real exchange orders a queue is not something it
  captures. It is a conservative L2 approximation, not L3 FIFO matching: it has the size at each
  price level and the public trades, not the orders one by one, so your place in a queue is
  estimated. An order is filled only when trades eat the queue ahead of it or the price trades
  through its level, so a touch that bounces first is not filled, and the fills that remain lean
  toward the ones the price keeps trading through. Only the pure fill-through queue (`pessimistic`,
  PESS.) makes the adverse-selection numbers (the markouts) an upper bound on toxicity, not a
  forecast. With the default (`proportional`, PROP.) and `optimistic` (OPT., for comparison only)
  the place in the queue is an estimate and the real adverse selection may be higher than shown.
  The panel says this in a note under its header and, under the markout bars, in the sentence of
  the queue model the result on screen was run with (not the one the control shows now); a result
  whose settings were changed after its run is marked `STALE` until they are put back or the
  replay is run again, and a line says the settings it was run with. Fills are partial against the
  tape (a print at the order's price fills it only with what reaches it past the queue ahead; a
  move through the price fills what is left at once), so `Size filled` is an L2 estimate, not L3
  precision, and the panel says so under the numbers. Routes: `GET /api/l2/status`,
  `/recordings`, `/replay`; `POST /api/l2/record/start`, `/record/stop`, `/recordings/delete`,
  `/open-folder`, `/replay/start`, `/replay/cancel`.

### Desk controls

- Risk controls in the header: net exposure, Cancel all (`Ctrl+Shift+X`), Flatten all (two clicks;
  with `Instant Flatten (no confirm)` on in Setup -> Risk & Execution, off by default, its key
  `Ctrl+Shift+F` flattens at once), the dead man's switch, the rate guard, and Quit engine, which
  cancels KERF's working limit orders and disarms the dead man's switch but never touches Exchange
  SL orders, positions or orders you placed by hand. `Ctrl+C` in the console does the same. The
  exchange-side dead man's switch (`scheduleCancel`) is off by default: the `DMS OFF` chip turns it
  on for the session, after a warning that when it fires Hyperliquid removes ALL open orders of the
  account, including the protective exchange stop-losses and take-profits, which leaves a leveraged
  position unprotected. It requires >= $1M of cumulative volume on the exchange: below that
  Hyperliquid refuses it, the chip says so once, and only the local cancel-on-exit applies.
- The desk's own window. In the Windows and macOS builds the desk is shown in the system
  webview (WebView2, WebKit) with a tray icon, instead of a browser tab; the page is the one a
  browser gets, signed in the same way. The window is meant to reach nothing but the desk: a
  navigation or a new window to any other address is refused (see the known limitations for one
  caveat), an `https` link you click opens in the system browser, and every permission request of
  the page is denied. On Windows the webview is started with SmartScreen, translation, component
  updates, background networking, sync, pings and proxy detection switched off. Its data (the
  session cookie, the page's settings) lives in
  `kerf-webview/` next to the config. System notifications have three modes, chosen in Setup ->
  Workspace or in the header's Desk Health panel: `Off` (none; the toasts inside the desk stay),
  `Critical Only` (the default: a lost feed, a stuck exit, the Kill Switch, FLATTEN ALL, a guard
  trip, a fired price alert) and `All` (every alert and every fill). Each one is titled
  `KERF — <what happened>` (`KERF — Fill`, `KERF — Anti-Snipe Shield`, `KERF — Stuck Exit`) and
  carries the KERF logo. In `kerf.toml` the mode is the two older switches (`notifications`,
  `notify_fills`). On Windows the process and its notifications use the application id
  `KERF.ExecutionDesk`, registered for the current user with the name and the icon
  (`HKCU\Software\Classes\AppUserModelId\KERF.ExecutionDesk`), so Windows lists the sender as
  KERF in its notification settings. A desk shown in a browser tab or run headless sends no system
  notification. The tray menu is Show KERF, Open in browser, Cancel all orders and Quit KERF. Closing the window keeps the desk in the tray unless
  `close_to_tray = false`. These settings are the `[window]` section of `kerf.toml`; Setup says how
  the desk is shown and, when the window could not be made, why. A wallet extension lives in the
  browser, so in the window Connect wallet opens a one-time page of the desk in the system browser
  (`/connect-wallet`, valid once for ten minutes) where the wallet signs; the agent's key is
  generated and kept by the desk, and the window shows the account as soon as it is approved.
  Links out of the desk (documentation, releases, TradingView) open in the system browser through
  the window; the webview itself connects only to the desk.
  A Linux build, `--browser`
  and `mode = "browser"` show the desk in the system browser. Details of what the window does and
  does not do: [SECURITY.md](SECURITY.md).
- Ctrl+K command palette. Jump to any of the 350+ markets or run any command of the desk, grouped
  by category with the hotkey of each: the four tabs, Analytics, price alerts, the chart layout (1,
  2 or 4) and timeframe, the order book, the DOM ladder and the tape, the order forms (Smart Maker,
  Scaled Ladder, Passive TWAP, Iceberg, Breakout entry, Basket) on the selected market, Reverse,
  Close 25 / 50 / 100%, the bulk actions and the stress test, Cancel all and Flatten all (which asks
  first), layouts, pop-out windows, Setup, Unlock Live Mode (it opens Setup's dialog and sends nothing
  itself), Lock to PAPER, switch account, Toggle Tilt Guard, Reset chart, mute or test sounds, Test reconnect (a
  6-second market-data outage drill), Copy sanitized diagnostics, Report bug, quit. A command that
  cannot run on the selected market - the ladder on a spot pair - stays in the list with the
  reason. The last five commands used come first. Matching is fuzzy: letters in order, a word of
  the name, a keyword.
- Report bug and Copy diagnostics (the Help dialog of the top bar's `?`, Setup -> Feeds & MCP and
  Account & Mode, Ctrl+K, and the strip above the browser demo; the top bar itself has no new
  control). Report bug opens the repository's bug form (a GitHub Issue Form,
  `.github/ISSUE_TEMPLATE/bug_report.yml`) in the system browser; its address carries the KERF
  version, the mode (Browser demo, Paper, Testnet or Mainnet) and the operating system and browser,
  and nothing of the account, of an error or of the report. Copy diagnostics puts a sanitized
  report on the clipboard to paste into the form: the version, the mode, the window's size, the
  user agent, the state of the connection and the last ten errors and warnings of the page.
  Report bug sends nothing by itself: no telemetry, no request to GitHub; the form opens in your
  browser only when you press it. The report never holds
  a key, a secret, a token, a wallet address, a balance, a position, an order or the contents of a
  config: addresses (`0x` and 40 hex digits), any run of 64 hex digits with `0x` or without, the
  `k=` of the sign-in link, Bearer tokens and what follows the name of a `*.token` or `*.secret`
  file are cut out of every text, error texts included, and the amounts an error quotes are printed
  as `#`. What a trace needs is not an amount and stays: the place in a source file
  (`index-4821abcd.js:41:12873`, `core.rs:9828:17`), the local desk's port (`127.0.0.1:8787`) and a
  version of three numbers (`1.2.2`). Vulnerabilities do not go into the form: the form's page links
  to the private advisory ([SECURITY.md](SECURITY.md)).
- Layouts. The Layouts button in the tab bar (`Alt+L`) saves the page as it is under a name: the
  main tab, the chart layout and each chart's market and timeframe, the bottom panel's tab and
  height, the market list, the order book view and the selected market. Applying a layout sets
  those and leaves alone whatever it does not hold; replacing and removing one asks first. Up to 24
  are kept next to the config (`kerf-layouts.json`), shared by the desk's window, a browser and the
  pop-outs. Three built-in layouts (Execution, Pairs, Review) are not stored.
- Pop-out windows. A Pop out button on the chart dock, the DOM ladder, the bottom panel and the
  analytics opens that panel alone in a window of its own (`/?pop=chart&coin=BTC&interval=1m`,
  `pop=dom`, `positions`, `orders`, `log`, `analytics`, `alerts`), live, with the PAPER or LIVE
  strip, the palette and the execution hotkeys. In the desk's own window it is a native window; in
  a browser it is a popup, and a blocked one is said so in a toast. The Smart Maker form lives on
  the desk page: a pop-out takes it from there, and until it has, its Ctrl+Alt+B and Ctrl+Alt+S say so
  instead of sending an order from a form nobody filled in. The website's sandbox has no pop-outs.
- When the desk is opened in the system browser for a browser wallet to sign (`/#setup`), Setup
  opens by itself once.
- Execution hotkeys, off by default (a switch in Setup): see [Hotkeys](#hotkeys).
- Sounds (Web Audio, nothing downloaded): short mechanical clicks, 15-35 ms each. One click on a
  fill, a soft double click on a toxic retreat, a triple click on a guard trip or FLATTEN ALL.
  On / off in the header, Test audio in Setup.
- The browser tab (or the window's title) shows `NVDA 130.65 · +$42.10 | KERF`, and every action
  confirms itself in a toast.
- Local Extensions & Automation API, off by default. Scripts on this computer (signal bots,
  TradingView bridges, Telegram notifiers, dashboards) read the radar, the markets and the desk,
  send idempotent signals, start KERF's engines and receive live events over
  `http://127.0.0.1:8787/api/ext/v1`, with a Read-Only or a Trade token, or through a signed
  webhook. `kerf.exe` itself still talks to Hyperliquid only (and to the reference hosts, if you
  agreed to the read-only market feeds). Declarative `*.kerf.json` modules add radar rules and
  presets. See [Extensions & API](#extensions--api).

## Safety and recovery

- Re-sync. After every reconnect, and every minute while anything of ours works on the exchange,
  KERF reads back the open orders, positions and recent fills. Fills missed during the gap are
  applied (pairs re-hedge, stops resize), orphan orders are canceled and nothing is placed twice.
  Fills are read from where the last complete read ended, page by page, so a long busy session
  loses none; after a reconnect the engines wait until the fills of the outage are in.
  An order whose answer was lost in transit is cleared by client order id before anything is
  re-posted.
- Final order statuses. A Smart Maker or a pair leg whose order went away waits for the
  exchange's final status of that order (filled, canceled, marginCanceled, rejected) and the fills
  it reports before posting again, so a fill still in transit cannot over-fill the task. The
  paper exchange reports final statuses the same way, so paper runs the live path. The wait for a
  final status is bounded (2 s): if the order stream stalls longer, the fast mode goes on with
  the fills it has seen (Strict Zero-Overfill does not).
- Re-pricing. Live, the Smart Maker moves an order in place (`batchModify`) only while it chases
  a market moving away from it, or when even a full fill of the old order could not over-fill (an
  iceberg slice with room). At the touch, when the book moves toward the order, after an
  unexplained trade at its price, or before the order a modify replaced has reported, it cancels
  and places again. Residual risk: an order that fills in the instant before a `batchModify` lands
  can over-fill the task by less than one order - at most one iceberg slice, or the whole
  remaining size without one. In the engine fuzzer (10,000 live episodes with every in-flight race)
  that happened 6 times, the worst by 27.5% of the size (36 times and 91.9% before this rule).
  Paper applies every command and every trade print at once, its fills handed to the engines as
  they happen, so it has no such race.
- Strict Zero-Overfill (Smart Maker, `Execution tuning`, `zero_overfill` in the APIs). No
  `batchModify` unless full fills of every order in doubt could not over-fill (an iceberg slice
  with room); every other re-price cancels, waits for the final status and places the rest, sized
  on it. An order whose final status is late keeps its unfilled size counted as filled until it
  reports, its fills cover it, or 10 s of unpaused time have passed (the stale-data guard pauses
  the chase while the stream is down). Engine fuzzer, 10,000 episodes per profile (atomic, paper,
  racy with trade prints, racy with order and fill streams stalling 3-6 s): no over-fill. The
  fast mode in the same stalling profile over-filled 72 of 10,000 episodes, the worst by 156.6% of
  the size. Strict is slower to follow a moving market: two requests and a wait per re-price.
- Stale data guard. No book or socket data for 5 s, a book that disagrees with the market's own
  context, or a dropped connection: the order book shows STALE DATA, 1-click is blocked and every
  engine pauses new entries until the data is live again. Exits keep working.
- Breakout entries across stale data, sleeps and restarts. Readings on stale data, with the dead
  man's switch deadline passed, with the request budget low or with the account not yet verified
  do not count, and the cross is counted afresh afterwards. When the desk has not ticked for 5 s
  (the computer slept, the process was suspended) or its clock was set back, no reading counts
  for the next 2 s, whatever the socket hands over first, and no new entry is armed in that time.
  CANCEL ALL, FLATTEN ALL and cancel-market drop waiting entries and cancel a resting remainder
  and a resting exchange trigger; a HIP-3 Guard pause pulls an exchange trigger too; a dead man's
  switch that fired drops them all. Waiting entries are kept in
  `kerf-standing-<network>-<account>.json` next to the config (section `entries`), written before
  an entry is reported armed and again before its order leaves. After a restart one is armed
  again only if the first live price is still on its starting side; a level crossed while the
  desk was away ends it as `missed while offline` with an alert, never fired late. An expired one
  is dropped, and one that had fired comes back `interrupted` with an alert to check the position:
  its order is never sent twice. An exchange-trigger entry is not armed again: live, it follows
  the trigger it saved (the same client order id), and a re-sync that no longer finds it ends the
  entry as `interrupted`; on paper, whose exchange starts empty, a restart ends it as canceled
  and says so.
- Rate guard. A token bucket in front of every optional action (re-quotes, new entries), and the
  exchange's two limits kept apart. The wallet's quota (`userRateLimit`, one request per USDC
  traded) is charged per action, as Hyperliquid charges it: a batch of 20 orders costs 20. 15 % of
  the largest budget seen (300 to 5,000 actions) is the panic reserve, kept for CANCEL ALL,
  FLATTEN ALL and Anti-Snipe: Smart Maker, ladders and the copier are slowed at twice the reserve
  and paused at it. The IP address's limit (HTTP 429) has its own counters and its own push-back
  (1 -> 60 s); on a shared VPS address it can be another tenant's traffic, and the header and
  Diagnostics say which of the two it is. The desk's own share of that address's 1200 of weight a
  minute is small since 1.2.0: a dex the account has nothing on is read in turns every 30 s
  instead of with every snapshot, the role and the approvals every 5 minutes once they are in
  order, and a re-sync or a later round of the kill switch's check reads the dexes the desk works
  on ([docs/api-spec.md](docs/api-spec.md) 3.3 has the table). Cancels, stops, hedges and reduce-only exits always go
  out; a click or a guard protection the guard holds back is queued and sent as soon as it allows.
- Kill switch barrier and check. CANCEL ALL, FLATTEN ALL and an Anti-Snipe action start a new
  panic epoch. Anything an older epoch decided that has not reached the exchange is dropped where
  orders are sent: a command of an engine that was running when the switch was pressed, a bot's
  intent or a copied order admitted before it (the copied order keeps the part that closes).
  CANCEL ALL and FLATTEN ALL also put the automation API on PAUSE BOTS until you press RESUME
  BOTS. Then the desk asks the exchange what is left - the open orders over REST, beside a fresh
  account snapshot - and cancels again whatever survived (an order placed or modified in the same
  instant), until an answer shows nothing left. The check never holds anything up: it runs beside
  the desk, its first look comes 200 ms after the exchange answered the last cancel of the press
  (every dex read at once), later looks follow only when something was left (250 ms, then longer),
  and after eight seconds it ends with what it knows. On mainnet, with three orders to cancel, the
  verdict came 0.5 s after the cancel was answered. Exchange stops and take-profits stay. The
  header shows `CANCEL ALL: verifying`, `sweeping`, `clean` or `N left`.
- FLATTEN ALL in two steps. Step 1: CANCEL ALL as above, then every position is closed with a
  reduce-only IOC bounded by the Flatten Slippage Cap - 3 % by default, 0.1 to 10 %, set in Setup
  -> Risk & Execution. `Capped IOC` uses that cap for every closing round; `Escalating IOC` goes
  2 % -> 5 % -> 10 %, each round only after the account was read again. Every cap is measured from
  the price at the first round, so a second round cannot follow a thin book down. Step 2: if the
  book did not take the whole position inside the cap, the desk says so and keeps saying so - a
  red `RESIDUAL POSITION REMAINS` with the size, read from the exchange after the last round -
  and one click on `FORCE FLATTEN (10% CAP)` closes the rest. A position is never left open
  silently, and never sold beyond a cap nobody chose. Every closing order of the run goes out
  without the builder code from its first request (a close must not spend a round trip on a
  fee), and `state.flatten.last.caps_pct` lists one cap per round sent.
- FLATTEN ALL before the account is read (1.2.2). FLATTEN ALL closes what Hyperliquid shows on
  the account - `clearinghouseState` of every dex - whoever opened it and whenever. A desk that
  has just gone LIVE may not have that answer yet. The run then does not wait for its next
  scheduled look: from the press on the account is asked for again every 2 s, and the first
  answer that arrives is acted on at once. The answer to the press says what the run found, not
  only what it cancelled: `closing` (with every close it sent), `flat` (the account was read
  after the press and holds nothing), `positions_open`, or - when Hyperliquid has not answered
  within 4 s - `unverified`: the positions are UNKNOWN, not closed. That one is never shown as a
  success: the page's message is red, and the automation API answers `503 account_unread`. A
  run that cannot read a dex for 20 s ends as `unverified` and says which.
- FLATTEN ALL while the IP address is rate limited (1.2.2). Hyperliquid's REST limit, 1200 of
  weight a minute, belongs to the IP address and is shared by every program behind it - on a
  VPN or another shared exit address, by every other user of that address too. A close
  the exchange answers with HTTP 429 never reached the book, so it does not spend one of the
  run's closing rounds: the round is given back, one close per market is kept on its way (the
  rate guard spaces them 1 to 10 s apart while the exchange pushes back), and no verdict is
  passed on a close that is still held, for up to 60 s after the press. A critical alert says
  what stops the close, and the answer to the press and `flatten` in the state carry the count
  as `refused_429`. A run that runs out of that minute ends with RESIDUAL POSITION REMAINS and
  says its closes were refused. What helps then is to stop whatever else polls Hyperliquid from
  this address and press FLATTEN ALL again; FORCE FLATTEN, a wider price cap, changes nothing
  about a request the exchange does not take.
- The closing price stays inside the exchange's corridor (1.2.0). Hyperliquid refuses an order
  priced too far from its mark / oracle (`Order price cannot be more than 80% away from the
  reference price`); in a flash crash the cap of a closing IOC, measured from a book that ran
  away, can lie outside, and the close is refused whole. Every closing IOC of FLATTEN ALL, FORCE
  FLATTEN and the protective closes is clamped inside that corridor before it is sent, from a
  reference the stream delivered in the last minute; one the exchange refuses for its price all
  the same is priced again and sent again (three times at most) instead of stopping in an error.
  `state.price_corridor` counts the clamps and the resends.
- FLATTEN ALL and the spot leg of a carry. A delta-neutral carry is long spot and short the
  perp: closing the perp alone would leave the account long that spot. With `Unwind spot carry
  legs` on (Setup -> Risk & Execution, the default; one checkbox in the confirmation, shown when
  there is such a leg) FLATTEN ALL sells the spot leg of every Cash & Carry pair opened in KERF
  and still active - the pair sells its own, after the cancellation of the spot orders that hold
  its balance is confirmed. Off, only its perp is closed and the alert names the spot left
  unhedged. Spot that is not a leg of such a pair is never sold, whatever the switch says
  (1.2.0): tokens you hold beside a perp short of the same asset - an investment next to a
  scalp, a carry built by hand, one from before a restart (pairs are not resumed) - stay, the
  short is closed, and the confirmation and the alert say that this spot is left without a
  hedge. (Up to 1.1.4 a heuristic sold such spot for the hedged quantity.)
- An exit caught by a network stall (1.2.0). A closing engine (Chase Exit, Chase + IOC, a
  reduce-only close) whose market data stalls, or whose request waits 5 s for its answer, while
  the position is open raises a critical alert and a banner with two one-click ways out:
  `Escalate to IOC` and `Flatten`. A Chase + IOC that may escalate finishes by itself: the
  moment the feed is back the distance is judged on the book as it stands and the rest goes out
  as a reduce-only IOC.
- A cancel answered, an order still listed. When the exchange has answered a cancel and the order
  stream has not closed the order 1.2 s later (a frame was lost), or the cancel was refused as
  "never placed, already canceled, or filled" for an order the desk still lists, the order leaves
  the list and the account's orders and fills are read over REST: no ghost order, and a fill
  nobody announced is counted once.
- Silent connection watchdog. Liveness is the protocol's own heartbeat, not market data: every
  two seconds each of the three sockets sends `{"method":"ping"}` and Hyperliquid answers
  `{"channel":"pong"}`; a pong, like any other frame, counts as life. A quiet market - a HIP-3
  book on a weekend, an illiquid coin at night - is therefore never taken for a dead connection
  and its socket is never dropped. A socket that stays open and returns nothing at all, not even
  a pong, for five seconds is dropped and opened again (`STALE_FEED`), all three at once; in
  live mode the engines stay held until the open orders and the account have been read over REST
  after the reconnect; cancels and exits are never held. The second contour is a beacon: the
  trading socket also carries the best bid / offer of BTC (`bbo`, about eleven frames of 145
  bytes a second on mainnet), and pongs that come back while that stream has been silent for ten
  seconds are a stalled fan-out behind a healthy socket, handled the same way. The beacon is not
  `allMids`: its 26 KB frames would stand in front of the account's own events on that
  connection, and it pauses for more than ten seconds by itself.
- Session-tagged order ids. Every client order id carries this session's tag, so an earlier
  session's exchange stops are never mistaken for this session's leftovers or for its stops with
  the same number: the ones still protecting a position are adopted under a fresh id.
- Rounding. Prices are rounded on Hyperliquid's 5-significant-figure grid across every power of
  ten (`9.9999 -> 10.000`, `99.999 -> 100.00`, `999.99 -> 1000.0`). Orders below the $10 minimum
  are refused before they are signed, with the reason next to the field, and a remainder below
  $10 ends a task with a note instead of an error.
- Bounded memory. Every buffer has a hard cap, the market data recorder's queue included (what
  does not fit is dropped and counted). The test suite runs a 200,000-update soak test of
  the whole core with a counting allocator (flat heap, no drift). `kerf.log` rotates at 8 MiB and
  keeps one previous file; neither ever holds more than 8 MiB: the size is read from the file before
  every line, and what an earlier run left over the limit is cut back to its newest lines at start.
- Files. `kerf.toml` is written to a temporary file and renamed over the old one, so a crash never
  leaves half a config. The agent key lives in the system's credential store or the encrypted
  vault (see [Trust model](#trust-model)); a key file exists only when neither is available. The
  vault, a key file, the API tokens, the webhook secret, the browser-session secret and
  `kerf.log` are readable by your account only (mode 0600 on Linux and macOS, a protected ACL on
  Windows). A switch of account or agent key locks the engine and checks that nothing runs before
  it writes `kerf.toml` or the key: a refused switch leaves every file as it was, and one whose
  new engine cannot start puts the reference in `kerf.toml` and a replaced key file back as they
  were; a replaced key is deleted from its store only once the new one is in use. Every file the
  desk keeps next to the config (`kerf.toml`, the standing file, the journal, the vault, the
  layouts) carries a `schema_version`: an older one is read and moved on, a newer one is never
  interpreted, and a file that does not parse is set aside (`.bad`, `kerf.toml.bad-<ms>`) instead
  of stopping the desk or acting.
- Clean exit. Quit engine, Quit KERF in the tray menu, `Ctrl+C`, `Ctrl+Break` and closing the
  console window of `kerf run` (SIGTERM on Linux and macOS) take the same path: nothing new starts, the requests in progress
  finish, KERF's working limit orders are canceled (exchange stop-losses stay), the dead man's switch
  is disarmed and the journal is synced to disk. The console is answered until KERF has stopped, so
  a second `Ctrl+C` or a closed window does not cut the shutdown short; once the window is closed,
  Windows allows about 5 seconds before it ends the process. Windows logging off or shutting down
  takes the same path, also for a double-clicked `kerf.exe` without a console: a hidden window
  (never shown, no taskbar button) holds the session's end until the desk has stopped, at most 20
  seconds; after about 5 seconds Windows names KERF as the program keeping the session open.
- One desk per config folder (see [Start](#start)): a second start on the same folder writes
  nothing there and shows the running desk.

## Fees

KERF earns a Hyperliquid builder fee on filled notional. Since 1.1.0 it follows your account's
14-day trading volume on Hyperliquid (Volume-Tiered VIP):

| Tier | 14-day volume | KERF's builder fee |
| --- | --- | --- |
| Standard | below $25M | 0.5 bps (0.2 bps on HIP-3 growth-mode markets) |
| Pro | $25M to below $100M | 0.2 bps on every market |
| Desk | $100M and more | 0.1 bps on every market |
| Pro or Desk that joined through KERF's referral code | as above | 0.0 bps |

- The last row. A builder fee and Hyperliquid's referral program cannot both apply to one trade, so
  for an account in the Pro or Desk tier that is bound to the referral code `KERF` the order
  carries no `builder` field at all, and the exchange pays KERF through its referral program
  instead. This holds while the account's cumulative traded volume (the `cumVlm` the exchange
  reports in its referral answer) is below $1B; from $1B on the Pro or Desk rate applies again. A Standard account pays the standard schedule whether it came
  through the referral or not. Join with <https://app.hyperliquid.xyz/join/KERF> (code `KERF`), or
  press `Apply Code KERF` in Setup's VIP Fee Tier card, which binds the code to an account that has
  none.
- The boundaries are exact: $25,000,000 of 14-day volume is Pro, $100,000,000 is Desk, and a
  cumulative $1,000,000,000 is "cap reached". A volume that cannot be read, or is older than 24
  hours, is Standard.
- You approve the same cap as before, `0.005%`, once: it covers every tier, and the exchange
  enforces it.
- KERF's fee is separate from Hyperliquid's own fees, which the exchange charges as usual from
  your own tier.

At the Standard tier a maker fill always stays cheaper than a taker fill:

| Market | Exchange taker | Exchange maker | Builder | Maker + builder | Edge before spread |
| --- | --- | --- | --- | --- | --- |
| HIP-3, growth mode (`xyz:NVDA`, `xyz:SP500`) | 0.90 bps | 0.30 bps | 0.20 bps | 0.50 bps | +0.40 bps |
| Crypto perps (BTC, ETH, ...) | 4.50 bps | 1.50 bps | 0.50 bps | 2.00 bps | +2.50 bps |
| HIP-3 without growth mode (`xyz:GOLD`) | 9.00 bps | 3.00 bps | 0.50 bps | 3.50 bps | +5.50 bps |

These are base-tier rates (the builder column is the Standard tier; at Pro and Desk the maker plus
builder total is lower still); your own tier, staking and referral discounts are read from your
account (`userFees`, every 10 minutes, again after a minute while unknown) and every market is
priced at them: the radar's net edges, sizing by risk, the maker savings, the carry forecast and
the paper exchange. Tasks already running keep the rates they started with. Setup shows them as
"Fees in every estimate" with the 14-day volume behind them, or says the base tier is in use.
You approve a hard cap of `0.005%` once (*Setup*, step 2: one of the two signatures behind
Approve in Wallet).
The exchange enforces it and you can revoke it at any time. Every savings number in the UI is net
of the fee, and paper mode charges the same rates.

## Fee transparency

The official builds are funded by the builder fee and nothing else, on filled notional: 0.5 bps
(0.2 bps on HIP-3 growth-mode markets) below $25M of 14-day volume, 0.2 bps from $25M, 0.1 bps
from $100M; and, for an account in those two tiers that joined through KERF's referral code,
Hyperliquid's referral program in place of the builder fee (see [Fees](#fees)). No subscription,
no spread mark-up, no order-flow sale, no telemetry.

- It pays for itself on entry. 0.1-0.5 bps is 2-10x below a 1 bps builder fee, a common default
  in Hyperliquid integrations (the protocol allows up to 10 bps on perps). A Smart Maker fill pays
  maker + builder, which stays below the taker fee it replaces on every market in the table above.
- It is checked by the type system. Orders reach the exchange only as a `CertifiedOrderBatch`
  ([`builder.rs`](crates/hl-core/src/builder.rs)): every order is a `FeeStampedOrder` whose
  adaptive rate (tier + tenths of a bp) is a mandatory field. The same stamp feeds the savings
  tracker, book impact, pairs and the ladder, and invariant tests in all three crates check it.
  The VIP tier is part of that rule, not a setting: `effective_builder_f` in the same file takes
  the account's volume and says what the order carries. The one way an order leaves without a
  `builder` field is the referral waiver, and it is a typed answer: a `VipWaiver` can only be made
  by that rule, `FeeStamp::waived` is the only stamp that sends no builder field in a release
  build, and the tests of all three crates fail if any other path does.
- Release builds cannot change it. A release binary has no setting that zeroes the fee or changes
  the builder address: not in Setup, `kerf.toml`, a command-line flag or an environment variable
  (the only zero is the referral waiver above, which the rule decides from the exchange's own
  numbers for your account, not from a setting). The
  override exists only in developer builds (debug, or the `dev-custom-builder` feature). A release
  build without the publisher's `DEFAULT_BUILDER_ADDRESS` does not compile (a const assertion);
  `dev-allow-empty-builder` is the escape hatch for local tests, and
  [`release.yml`](.github/workflows/release.yml) refuses to use it.
- Two files to read. The fee is attached in one and the signing code lives in the other. There is
  no obfuscation, no encrypted string, no binary blob and no network check: read it, build it,
  compare checksums.
- The Execution Scorecard puts the KERF fee paid next to the execution value it bought, in
  dollars, every session.

## Trust model

[SECURITY.md](SECURITY.md) has the threat model, including what KERF does not defend against.

- Setup -> Feeds & MCP has a check run in the live process, the row "Network lock" with its
  `Verified` tag: the host
  allow-list, telemetry `0`, the key scope, and the list of hosts actually contacted (the
  reference hosts, when that option is on, apart from the exchange's).
- Your main key stays in your wallet. Orders are signed by a trade-only *agent wallet*: a key
  generated on your machine and approved once by your account. An agent can place and cancel
  orders. Withdrawals are impossible at the exchange level, but a compromised agent key is still
  dangerous (an attacker can drain the deposit through trades on illiquid markets) - keep the key
  in the OS keystore or on an isolated VPS (`--headless`).
- The agent key is not kept in a plain file when the machine has a better place. It goes into the
  system's credential store: the Windows Credential Manager (DPAPI, this user on this machine),
  the macOS login keychain, or the Secret Service on Linux (through libsecret's `secret-tool`).
  Without one (a server, a container) it goes into an encrypted vault next to the config,
  `kerf-keys.vault`: each key sealed with ChaCha20-Poly1305 under a key derived with Argon2id from
  a master password of at least 12 characters, `KERF_VAULT_PASSWORD` or the first line of the file
  named by `KERF_VAULT_PASSWORD_FILE`. Only when neither exists is it a plain key file
  (`kerf-agent-<network>.key`, readable by your account only), and Setup says so under "Key kept
  in". `kerf.toml` names the key (`agent_key = "os:agent-..."` or `"vault:..."`), never holds it;
  `[keystore] backend` (`auto`, `os`, `vault`, `file`) and `KERF_KEYSTORE` pick the place. A key
  file of an older version is moved into the store at start, and the file is shredded once
  `kerf.toml` names the key in the store. What the store protects against, and what it does not
  (any program running under your account can ask it for the key): [SECURITY.md](SECURITY.md).
- The two approvals that need the main key (`approveAgent`, `approveBuilderFee`) are signed in
  your browser wallet as readable EIP-712 messages. The local API relays only those two actions.
  The only code that reads a main key is the pair of command-line testnet helpers
  (`approve-agent`, `approve-builder-fee`, from `$HL_MAIN_KEY`); they refuse mainnet without
  `--yes-mainnet`.
- All signing code is in one file with no I/O, [`crates/hl-core/src/signing.rs`](crates/hl-core/src/signing.rs),
  checked against the official SDK's test vectors.
- An allowlist of hosts. Every outgoing HTTP and WebSocket URL is checked against it before it
  is opened ([`endpoints.rs`](crates/hl-core/src/endpoints.rs)), and redirects are disabled. By
  default the list is two hosts, `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz`
  (`https://` and `wss://` only). The market-data hosts of Binance, Bybit, OKX and Coinbase are
  allowed only after you switch them on (the next item, a gate of its own). News-to-Trade adds no
  host: your own program posts its headlines to the desk, the desk fetches no news itself, and it
  takes them only while the same switch is on. Any other address is refused before it is opened.
  No telemetry, analytics or update checks. Besides these the program connects only to the
  desk's own port on loopback: a second start that looks for the desk already running, and
  `kerf --mcp` talking to it.
- One opt-in exception, off until you agree in Setup (a dialog lists the hosts and asks first) or
  give `--allow-reference-feeds` on the command line: it opens `stream.binance.com`,
  `data-stream.binance.vision`, `fstream.binance.com`, `ws-feed.exchange.coinbase.com`,
  `stream.bybit.com` and `ws.okx.com` (`wss://` only, public quotes, no key, no order) behind a gate
  of its own ([`endpoints.rs`](crates/hl-core/src/endpoints.rs),
  `check_reference_url`). The two-host list and its check are not touched: without the option or
  the switch every reference host is refused like any other. The header says `REF-FEEDS: ON (READ-ONLY)`
  while it runs.
- The server listens on loopback only. A request whose `Host` is not this machine, or whose
  `Origin` is not the desk's own page on its exact port, is refused. The desk's own endpoints and
  its WebSocket also need the session cookie the browser gets from the link KERF opens at start;
  other programs use the automation API and its tokens. The UI is served with a strict
  Content-Security-Policy.
- The builder code is attached in exactly one place ([`builder.rs`](crates/hl-core/src/builder.rs)),
  and left off in exactly one: an emergency close (a FLATTEN ALL round, a guard's protective
  close, an exchange stop-loss) goes out without it, so that no close waits on a fee.
- One signed action is new in 1.1.0: `setReferrer` with the code `KERF`, signed by the agent in LIVE
  mode only, sent only when you press `Apply Code KERF` (any other code is refused). The
  whale-name list is compiled into the page and never fetched while the desk runs.
- Release binaries are built by [`.github/workflows/release.yml`](.github/workflows/release.yml) on
  GitHub's runners, with `SHA256SUMS.txt` and signed build-provenance attestations.

## Extensions & API

Off until you switch it on in *Setup* -> Feeds & MCP -> Local automation API. That panel shows the server status
(`OFF` / `LISTENING 127.0.0.1:8787`), the Read-Only and Trade tokens (masked, with Copy and
Rotate), Max Order USD ($5,000 by default), Allowed Markets (empty = all), Test API Connection
(the gateway, both tokens, the scopes and the browser lock, checked through the real request path
in-process), copy-paste cURL / Python / Signal JSON snippets, the Webhook switch with its secret,
replay window and cURL / Python / Node examples, and the API Activity Log of the last 20
requests: time, method, path, source, status and the reason for every refusal.

```
GET  /api/ext/v1/capabilities        schema, version, network, paper/live, scope, limits, modules
GET  /api/ext/v1/radar               all four Edge Radar categories + extension rule hits
GET  /api/ext/v1/state               positions, orders, Execution Scorecard, WS / rate-guard state
GET  /api/ext/v1/markets             tick / lot size, leverage, growth mode, ISO · ADL, fees, OI cap
GET  /api/ext/v1/scorecard           the session's Execution Scorecard
GET  /api/ext/v1/candles             candles from the desk's cache (one candleSnapshot at most)
POST /api/ext/v1/signals             one idempotent entry point: maker_buy|maker_sell|passive_twap|
                                     ladder|pair_open|close_position|cancel_all|flatten_all
POST /api/ext/v1/tasks/maker|twap|ladder|pair|guard KERF's own engines, validated
POST /api/ext/v1/intents             what a bot wants: smart_maker|chase_exit|scaled_ladder|twap,
                                     idempotent by client_id
GET  /api/ext/v1/intents[/{id}]      state, fills, fees and the engine's last words (DELETE cancels)
POST /api/ext/v1/pause|resume        PAUSE BOTS / RESUME BOTS
POST /api/ext/v1/emergency/cancel-all|flatten-all
WS   /api/ext/v1/stream              ?topics=fill,markout,toxic_retreat,guard_trip,radar_signal,
                                     funding_flip,alert,intent,bots
POST /api/hook/v1/signals            the signed webhook: the body of /signals, HMAC-SHA256 header
```

- Two scopes. The Read-Only token reads and streams; any `POST` with it answers
  `403 insufficient_scope`, so it is safe to give to dashboards and notifiers. The Trade token
  trades, within the extension cap, Allowed Markets, the request buckets and every desk guard.
- Intents and PAUSE BOTS (1.1.0). `POST /intents` says what a bot wants, not how, and the desk's
  own engine does it through the path of the button on the page, with the account's VIP tier, the
  rate guard, the stale-data guard, the HIP-3 Guard, the Tilt Guard and the extension cap. A
  parameter that does not apply to the intent is refused, never ignored; a `client_id` makes it
  idempotent (`409 client_id_conflict` for another body). `POST /pause` is the `PAUSE BOTS` button of
  the page: the API's tasks stop quoting and pull their resting orders, new ones answer
  `409 bots_paused`, and cancels, closes and FLATTEN ALL are never held. `kerf run --headless --api`
  runs all of it with no window, and `kerf attach` opens a page on that desk when you want one.
- Idempotent signals. A `signal_id` seen in the last 10 minutes never starts a second task: the
  repeat (a retried webhook, a double-fired alert) gets the first answer back with
  `deduplicated: true`. The same id with a different body is `409 signal_id_conflict`. The
  `source` tag (`"tv-strategy"`) shows in the execution log.
- Signed webhook. For a sender that signs each request instead of holding a bearer token (a relay
  on this machine forwarding an alert): `POST /api/hook/v1/signals` takes the body of `/signals`
  (at most 64 KiB; `Idempotency-Key` stands in for a missing `signal_id`) with
  `X-Kerf-Timestamp` (Unix ms) and `X-Kerf-Signature: v1=<hex HMAC-SHA256(secret,
  "<timestamp>.<raw body>")>`. It is off until the automation API and *Setup* -> Feeds & MCP
  -> Signed webhook are both on; the secret is a random 256-bit value in `kerf-hook.secret`, shown and
  rotated in Setup. The timestamp must be within `webhook_window_s` of this machine's clock
  (30 s by default, 5-300) and not older than the desk's start, and a signature accepted once is
  refused inside the window (`409 replayed`). A retry with a new timestamp is answered from the
  first execution through the same `signal_id` book as `/signals`. 2 requests a second, bursts of
  5; then the extension cap, Allowed Markets and the desk's guards as for every extension task.
  Browser requests (`Origin`, `Sec-Fetch-*`) are refused. The desk listens on loopback only: a
  remote service reaches it through a relay on this machine, never through an open port. The
  refusals, a Python signer, and why a Node relay sends with `node:http` and not `fetch` are in
  [docs/extensions.md](docs/extensions.md#the-signed-webhook-post-apihookv1signals).
- The stream's `alert` event carries every alert of the desk's alert list (`level`, `coin`,
  `name`, `message`); the native window turns them into system notifications by its mode (the critical ones by
  default, all of them in `All`, none in `Off`).
- Desk only, not in the automation API: Iceberg, Reverse, Chase Close, bulk actions, Basket,
  Breakout entries, the order plan and the stress test.
- One error shape: `{"ok": false, "error": {"code", "message", "hint"}}` with exact statuses
  (`400 / 401 / 403 / 404 / 405 / 409 / 413 / 429`, `Retry-After` on `429`).
- The stream cannot slow the desk down. Topic filters, a WebSocket ping and a `heartbeat` message
  every 15 s, `ping` -> `pong`, a `session` message on a network or mode switch. A slow client
  skips events (`lagged`, bounded memory) and is dropped after 10 s of back-pressure. At most 16
  connections; a client message above 64 KiB closes the connection.
- Locked down. Loopback only, CORS deny-all (any `Origin` / `Sec-Fetch-*` header gets `403`),
  tokens never in URLs, 256-bit tokens compared in constant time, request buckets (reads 20/s,
  trading 5/s). Candle downloads that scripts cause share the desk's Hyperliquid budget: a burst of
  10, then one every 5 s. Tasks take exactly the path a click in the desk takes:
  `CertifiedOrderBatch`, the rate guard, the stale-data guard, the HIP-3 Guard.
- Passive TWAP from a script: `POST tasks/twap`, or the `passive_twap` signal. The extension cap
  applies to its total. With `split: true` it is refused (`403 coin_not_allowed`) while Allowed
  Markets is set, because a split may trade other deployers' listings of the contract.

[`docs/extensions.md`](docs/extensions.md) is the guide and [`docs/openapi.yaml`](docs/openapi.yaml)
the OpenAPI 3.1 description (you can generate a client from it). The examples need nothing but the
Python standard library: [`kerf_client.py`](examples/extensions/kerf_client.py) (about 60 lines:
place a `smart_maker` intent in PAPER, poll it, cancel it, pause, resume, flatten; the stream is an
optional part at the end),
[`python-signal-bridge.py`](examples/extensions/python-signal-bridge.py)
(reads, signals, the stream), [`python-passive-twap.py`](examples/extensions/python-passive-twap.py)
(starts one Passive TWAP and watches it in `GET /state`; run against a paper desk for v1.0.0),
[`telegram-alert-forwarder.py`](examples/extensions/telegram-alert-forwarder.py)
(fills, markouts, guard trips and funding flips to Telegram, with the Read-Only token; the script
talks to Telegram, KERF does not) and [`tradingview-local-adapter.py`](examples/extensions/tradingview-local-adapter.py)
(a local webhook receiver: shared secret, stable `signal_id`s, `--self-test`).

## Build

Requirements: Rust (stable) and Node.js 20+. [CONTRIBUTING.md](CONTRIBUTING.md) has the details.

```sh
# Windows (PowerShell 5.1 or 7), with or without the Visual Studio C++ Build Tools
./scripts/build.ps1          # target/release/kerf.exe (icon embedded) and kerf.com
./scripts/build.ps1 -Strict  # exactly what the release workflow builds (no developer features)

# Linux / macOS
./scripts/build.sh           # target/release/kerf      (--strict: as the release workflow)
```

The source tree carries the publisher's builder address and repository, so both scripts make a
release build. A fork that empties `DEFAULT_BUILDER_ADDRESS` gets a local test build from them
(feature `dev-allow-empty-builder`: no builder code on orders, "local test build" in Setup and in
`kerf build-info`, not for distribution); `-Strict` refuses to build without a valid address, and
so does the compiler. `-SelfTest` proves that refusal without building anything for real.

Reproducible Linux build, in a pinned container, with nothing to install but Docker:

```sh
docker build -f Dockerfile.headless -o out .   # out/kerf and out/kerf.sha256
```

The same commit and the same base images give the same bytes, so you can compare the SHA-256 with a
second build of your own. The binaries of the GitHub release and of Windows and macOS are built
and signed another way and are not expected to match it. What is and is not deterministic, and how
to run the result headless on a VPS over an SSH tunnel: [docs/reproducible-build.md](docs/reproducible-build.md).

<details>
<summary>Windows without the MSVC linker</summary>

`scripts/build.ps1` falls back to the `x86_64-pc-windows-gnullvm` toolchain, which links with the
LLD that ships inside Rust (configured in `.cargo/config.toml`) and needs no administrator rights:

```powershell
rustup toolchain install stable-x86_64-pc-windows-gnullvm --profile minimal
cargo +stable-x86_64-pc-windows-gnullvm build --release --locked -p kerf
```

Run `cargo` from PowerShell, not Git Bash: Git Bash puts a different `link.exe` on the PATH. The
icon and version information are written into a `.res` file by `crates/kerf/build.rs`, so no
resource compiler is needed.

The desk's own window is compiled in for every Windows and macOS target (the default
`native-window` feature, `crates/kerf/build.rs`), the gnullvm build included: the WebView2
bindings come from `vendor/webview2-com-sys`, whose loader finds the WebView2 Runtime installed in
Windows at run time, so the executable needs no DLL beside it and links no part of Microsoft's
WebView2 SDK (see THIRD_PARTY_NOTICES.md). The browser-only binary (`kerf build-info` prints
`window=browser`):

```powershell
cargo +stable-x86_64-pc-windows-gnullvm build --release --locked -p kerf --no-default-features --features native-tls
```
</details>

Linux builds never include the window, so they need no GTK or WebKit libraries. On a machine with
a Secret Service the agent key goes there through `secret-tool` (libsecret); without one, set
`KERF_VAULT_PASSWORD` (see [Trust model](#trust-model)).

## Tests

```sh
cargo test --workspace --locked   # add +stable-x86_64-pc-windows-gnullvm on Windows without MSVC
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all --check
```

<!-- v1.2.2 gate numbers -->
2073 Rust tests in a debug build on Windows (hl-core 151, hl-engines 771, kerf 1127, the whole-core
soak test 3, KERF Script 18 + 1 doc test, its WebAssembly build 2; kerf has 8 more, ignored in the
normal run: 2 are started by other tests in a process of their own, 5 are probes of the real
exchange and 1 is a long Parquet check), all green in the v1.2.2 gate of 2026-12-09
(`cargo test --workspace --locked`). The v1.2.1 gate of 2026-12-05 also counted a release build:
2012 of the 2018 of that day (149, 765, 1074, 3, 18 + 1, 2). A release build, as the release workflow
runs it, compiles out the developer-only fee constructors and their 6 tests. The counts are those
of Windows: a few tests (file permissions, saving while another program holds a file) exist for
one platform only. CI also runs a `native-window` job on windows-latest and macos-14: clippy and
`cargo test -p kerf` with the window compiled in, and a check that `kerf build-info` prints
`window=native`; the Linux job asserts `window=browser`.

What they cover:

- The engines as pure state machines: Smart Maker, pairs and Cash & Carry, ladder, exchange
  stops, the guard, the radar, markouts, risk sizing, fees, the spot grid and the spot-perp link.
  Signatures are checked against the official SDK's vectors (action hash, orders, cloids,
  triggers, `vaultAddress`, a user-signed action), `updateLeverage` by its wire shape and
  signature recovery on both networks.
- One regression test per real-money fix: missed fills after a reconnect, lost answers cleared by
  client order id, earlier sessions' stops adopted, final order statuses, the stale data and
  rate guards, 5-significant-figure boundaries, the $10 minimum and dust endings, certified fee
  batches and the release-only builder invariants, log rotation.
- The automation API end to end over real HTTP: scopes, idempotency, the cap, Allowed Markets,
  request buckets, the stream limits, the error envelope. Penetration tests: DNS rebinding, CSRF,
  token tricks, a 3 MiB body, 10,000-level JSON, path traversal, wrong methods, 200 idle sockets
  plus a 400-request flood.
- A local mock of the exchange over real HTTP and WebSocket (its info and exchange endpoints,
  book, order and fill streams): a two-legged Cash & Carry from entry to unwind, the journal and
  both CSV exports reconciled with the mock's fills to the cent, no order and no position left.
- Breakout entries: the engine (every side and direction, the confirmation, a 2-hour sleep, a
  clock set back, the cap in both order styles, partial fills, refusals, restarts), the desk core
  in paper mode (the kill switches, the dead man's switch, the guard, Max Risk at the cross,
  restarts on a real standing file next to another section, a trailing stop moving the entry's
  own stop), the mock exchange in LIVE mode (one capped IOC with the builder fee, the stop and
  take-profit for what filled, a gap past the cap, HTTP 429 and a lost answer at the cross) and
  two fuzzers with spikes, stale gaps, sleeps, clock changes, reconnects, restarts and kill
  switches: at most one order per entry, no fill beyond the cap, nothing after a cancel. The
  exchange-trigger mode has its own tests and fuzzer: the trigger rests, fires and arms the stop,
  CANCEL ALL takes it off, a guard pause pulls it, a trigger of an earlier session is followed
  after a restart, and the mock exchange in LIVE mode fires it.
- The forms added with the order tab, each as an engine test plus the desk core in paper mode,
  and where noted the mock exchange in LIVE mode: Iceberg (a fuzzer in which the exchange crosses
  post-only slices, fills them in part or in full and answers late or never: never more than one
  order on the book and never more filled than the total; `FUZZ_SCALE=50` runs 20,000 episodes;
  also on the mock exchange), Reverse (both sides, a partial close, nothing closed, lost answers,
  a refused open, dust; also on the mock exchange), Passive Chase Close, the risk plan (loss at
  the stop, lot rounding, margin and leverage checks), the stress test and the ADL index, bulk
  actions and the basket, a ladder's bounds moved, and synchronized pairs (engine tests, a share
  of the pairs fuzzer's episodes, and the mock exchange sending both legs at once).
- The recorder (`recorder_tests.rs`): trades and books come back with their coverage, a restart
  and a lost connection leave holes, the ring keeps its size and its newest records, a foreign or
  torn segment is read around, a full queue drops and counts without ever blocking, and a stress
  test of 10,000 trades a second (3 s in the normal run, `KERF_RECORD_STRESS_S=60` for 60 s).
- The window, accounts, keys and webhook. The window's pure parts (the choice of how the desk is
  shown, which addresses stay inside the window, the text of notifications) and a desk test with
  a stand-in window (critical alerts reach it, its tray can stop the desk, a second launch asks it
  to the front); the webview itself is not driven by the Rust suite. The accounts overview and
  sub-account discovery, one nonce source per signer across threads (no nonce handed out twice),
  the key store (a vault round trip, wrong passwords, keys moved out of files; the real Windows
  Credential Manager only with `KERF_TEST_OS_KEYSTORE=1`), the versions of the files, and the
  webhook (signature, window, replay, idempotency, rate, size).
- Added in 1.1.0, each against the paper engine or the local mock exchange: the fee rule for
  every combination of tier, referral and cumulative volume with the boundaries exact ($25M,
  $100M, $1B, a volume that is not a number), the `setReferrer` signature against a fixed vector
  on both networks, and mock-exchange runs of a Standard account, a Pro account under the code
  (no `builder` field), a Pro account without it, a Desk account past $1B, the apply flow with its
  refusals, and a restart from the kept numbers while the exchange fails; the Execution Leak Audit
  worked out on paper from a hand-built journal; the config-path rules on temporary folders for
  Windows, macOS and Linux layouts, and the port diagnostics; Crash Mode's detector (enter, hold,
  leave, no flapping) and the request priority (a flood of queued book updates, then CANCEL ALL);
  the `reference_move` window math and each Anti-Snipe action on the mock exchange (stops survive,
  the pause ends by itself, nothing fires with the feeds off); the intents routes and PAUSE BOTS;
  every sizing mode of the Multi-Account Desk, its group limit and a leader with three followers
  on the mock exchange; the L2 file format (round trip, truncation, version refusal, drops), the
  Zstandard encoder against the in-tree decoder and a reference implementation, the replay's
  determinism and its queue model on hand-built tapes; the fill history's paging, merge and cache
  over the mock exchange; and the breakeven preview equal to what the button sends.
- Fuzzing: mutated WebSocket frames, absurd book levels and garbage candles through the parsers;
  random hostile requests against the core between degenerate books (one-sided, crossed, empty,
  crashes); the engines against a simulated exchange with partial fills, delays, lost answers and
  rate limits; Cash & Carry episodes (spot never below zero, no reduce-only spot order, the perp
  short never above the spot bought; hedges refused, perps without a bid: the spot sold back or
  the pair failed with the exact gap, never stuck); the paper exchange; price rounding and the
  book tracker against independent models. No panic, every buffer within its bound.
- The 200,000-update soak test of the whole core (Smart Maker engines, paper fills, guard, radar,
  UI pushes) in its own test binary with a counting allocator: the heap must stay flat after
  warm-up, and the last tenth of the run may not be slower than the first.

Longer fuzz runs are set with environment variables: `KERF_FUZZ_SEEDS` and `KERF_FUZZ_STEPS`
(the core fuzzer, whose `KERF_FUZZ_SEEDS=10 KERF_FUZZ_STEPS=40000` runs ten seeds of 40,000
steps; the step count also applies to the API and module fuzzers),
`KERF_PAPER_FUZZ_SEEDS` and `KERF_PAPER_FUZZ_STEPS` (the paper exchange), `KERF_PX_FUZZ_CASES`
(price rounding), and `FUZZ_SCALE`, `FUZZ_REPLAY`, `FUZZ_MODE` for the engine harness
(`cargo test -p hl-engines fuzz -- --nocapture` prints a summary per profile; the carry fuzzer
is `fuzz_carry_keeps_its_invariants`).

`kerf doctor --network testnet` checks 22 request formats against the real testnet API, and
`kerf doctor --network mainnet` the same 22 in the mainnet signing domain (see below).

The UI has its own 3346 tests in 303 files (`cd ui && npm test`, Node 22.18 or newer; the chart's frame-rate threshold is measured apart, alone, by `npm run test:perf`). Most are plain unit
tests of its logic: the order forms and their requests, the chart's levels, drag and indicators,
the order-flow views, drawings and alerts, the DOM ladder, the plan and the basket, the
positions table, analytics, the command palette, hotkeys and layouts, pop-outs, and Setup's
one-click onboarding against a fake wallet and a fake core. The webhook examples shown in Setup
are run for real, and the signature each puts in the request is compared with an HMAC computed
with `node:crypto`. `tests/visual.test.mjs` runs the interface itself in a headless Chrome,
Chromium or Edge (the usual places are searched, `CHROME_PATH` names another one; without a
browser these tests are skipped and say so), on the sandbox's simulated core with a fixed seed and
a clock the test moves by hand:

- layout: the four tabs at 1920x1080, 1536x864 and 1280x720, on a fresh desk and on a busy one
  (tasks, pairs, a ladder, a TWAP, stops, the guard), must show no page scroll, no card or control
  past the window or cut off, no text cut off without a tooltip, nothing outside its card and no
  two controls on top of each other; a second test breaks the page in each of these ways and
  checks that the probe reports it;
- error boundaries: a panel fed a broken message shows its own card while the rest of the desk
  works, and Try again brings it back; a failed header becomes the emergency bar, whose CANCEL
  ALL, FLATTEN ALL and QUIT ENGINE reach the core;
- FLATTEN ALL goes out when the audio device throws (the alarm is played before the request).

Five more browser tests of the same kind, each building the sandbox into a folder of its own:
the Breakout entry (arm it, drag its level, follow the card to the fill and its stop); the
positions table, the Basket, the Stress test and the DOM ladder (what is on screen and what a
click or a drag sends); the Analytics and Alerts tabs with the reference-feeds badge, the recorder
chip and the reference quotes; the command palette, the navigation hotkeys, the layouts menu and
the pop-out pages; and Setup's account overview, one-click wallet setup and webhook section.
Several of them also check that nothing overflows at the window sizes above.

`tests/sandbox.test.mjs` checks the simulated core itself: the same seed gives the same market,
a carry stays hedged, a Smart Maker never fills more than its size, FLATTEN ALL leaves no order
and no position; `tests/sandbox-*.test.mjs` hold its recording, analytics and accounts answers
to the definitions of the real core. The website has 109 tests of its own (`cd website && npm run build && npm test`), among them an audit of the built site in headless Chrome: `/`, `/demo` and `/demo/` served with the headers of `_headers` (the CSP included) answer 200 and make no request to any other host, with no CSP violation and no console error. That is the build; the published pages also carry the Cloudflare Web Analytics script that Cloudflare adds, and `tests/analytics-csp.test.mjs` checks that the policy lets that one script run and report and still refuses every other host.

### Technical benchmarks: the engine's overhead

`kerf bench` measures what the engine itself costs, on a quiet machine, three runs, the median
(v1.1.0): order signing p50 36 µs (p99 48 µs), book update to a signed `batchModify` p50 37 µs, a
Smart Maker decision p50 0.8 µs, the shield about 0.12 µs per book update and its retreat decision
p50 1.3 µs. At the median that is less than 0.04 ms on top of the network. It is the engine's
overhead, not the time an order takes to reach the exchange: in the live run of 2026-11-27 the
request log showed signing of 50-1,200 µs and an acknowledgement about a second away from that
connection ([What is and is not verified](#what-is-and-is-not-verified)).

## Layout

```
crates/hl-core      signing.rs    EIP-712 signing (L1 actions incl. vaultAddress, user-signed actions)
                    actions.rs    wire shapes: orders, trigger orders, cancelByCloid, scheduleCancel
                    builder.rs    adaptive builder fee by the account's 14-day volume tier and the
                                  referral waiver, attached in one place
                    endpoints.rs  the host allow-list and the runtime check of it
                    account.rs    Manual / Unified / Portfolio Margin: collateral, builder pre-check
                    ratelimit.rs  the client-side rate guard
                    reference.rs  opt-in read-only quotes from Binance, Bybit, OKX and Coinbase
                    funding.rs    funding payments as the exchange reports them
                    hip3.rs, spot.rs, px.rs, book.rs, candles.rs, ws.rs, client.rs (incl. the
                    nonce source shared by every client of one signing key)
crates/hl-engines   bracket.rs    exchange-side stops: arm, resize, follow a position, remove
                    tp_ladder.rs  the rungs of a take-profit ladder on the lot grid
                    dom.rs        1-click order from the order book
                    radar.rs      Edge Radar (unit-mismatch guard, ISO · ADL, OI flags)
                    hip3_guard.rs guard, its three profiles, the cross-deployer oracle check
                    markout.rs    post-fill markout at +5 s / +30 s
                    savings.rs    savings against a market taker; the Execution Scorecard
                    passive_twap.rs  Passive TWAP: the slice schedule, catch-up, savings per slice
                    breakout.rs   breakout entry: the confirmed cross, one capped order, restarts,
                                  the exchange trigger
                    iceberg.rs    Iceberg: one visible slice at a time, never over the total
                    reverse.rs    Reverse: close, then open for the size the close filled
                    stress.rs     portfolio stress test and the ADL index
                    pair_stats.rs beta, ratio, z-score and half-life of a perp-perp spread
                    smart_router.rs  one order on up to three deployers under one budget
                    venue.rs      venue comparison and the split of an order across deployers
                    position_protector.rs  Auto-BE and step trailing of an exchange stop
                    ref_move.rs   the cross-venue move of a leading market (Anti-Snipe triggers)
                    l2sim.rs, l2lab.rs  the L2 replay: queue model and the strategies it drives
                    ladder.rs (profiles, 2-20 levels, Max Risk sizing), risk.rs (the order plan),
                    maker_chase.rs, pairs_engine.rs (passive and synchronized entry), carry.rs,
                    funding.rs, impact.rs
                    pure state machines: no I/O, no clock, no keys
crates/kerf         app.rs        start-up: window or browser, one desk per folder, kerf.log, shutdown
                    core.rs       single task that owns all state; feeds; dead man's switch
                    core_*.rs     the core's parts: tasks and TWAPs, breakout entries, spot and
                                  Cash & Carry, ladder, iceberg, reverse, chase close, bulk and
                                  basket, order plan, stress test, pair statistics, price alerts,
                                  accounts overview, reference quotes, funding, take-profit
                                  ladders and protectors, weekend schedule, candles
                    paper.rs      paper exchange on live data (incl. trigger orders)
                    journal.rs    the Execution Journal and its CSV export;  tape.rs: the trade tape
                    analytics.rs  equity curve, UTC days and metrics from the journal
                    recorder.rs   the local recording of trades and books: ring of segment files
                    l2fmt.rs, l2rec.rs, l2run.rs, l2cli.rs, zstd_enc.rs  the L2 recording format,
                                  its writer, the replay run, `kerf record` / `kerf replay`
                    places.rs     which kerf.toml is used and so where every file lives;  listen.rs:
                                  the port, and what to say when it is taken
                    core_fee_tier.rs  the account's volume tier and the referral code (reads,
                                  cache, setReferrer);  tca.rs: the Execution Leak Audit
                    core_crash.rs, core_snipe.rs  Crash Mode and the Anti-Snipe actions
                    core_intents.rs, ext_intents.rs  bots: intents, PAUSE BOTS
                    desks.rs, desks_group.rs  the desks, Copy / Lead and the group's limits
                    core_fill_history.rs  the account's fill history for the chart
                    api.rs        local HTTP + WebSocket API, browser session, embedded UI, CSP
                    ext_api.rs    /api/ext/v1: the local automation API (tokens, deny-all CORS, cap)
                    ext_hook.rs   the signed webhook /api/hook/v1/signals
                    extensions.rs *.kerf.json modules: radar rules and presets
                    config.rs     kerf.toml, saved accounts, secret files, legacy hl-edge.toml
                    keystore.rs   agent keys: credential store, encrypted vault, key file
                    schema.rs     versions of the files next to the config;  standing.rs: standing
                                  instructions;  layouts.rs: the saved page layouts
                    window.rs     how the desk is shown, notifications;  shell.rs: the window
                                  itself (webview, tray; Windows and macOS builds)
                    cli.rs        scan / doctor / bench / setup;  verify.rs: verify-builder
                    mock_exchange.rs  tests only: a local mock of Hyperliquid over HTTP and WebSocket
                    bin/kerf.rs   GUI-subsystem binary;  bin/kerf-cli.rs: console version (kerf.com)
ui/                 React + TypeScript + Tailwind; charts by lightweight-charts 5.3.0
ui/src/demo         the sandbox: a simulated core that speaks the desk's own protocol in the
                    browser (seeded market, engines, fills); never part of the UI kerf.exe embeds
website/            the product page and /demo, the sandbox: the interface of ui/src on that core
docs/api-spec.md    what was verified about the Hyperliquid API, and how
docs/extensions.md  the automation API and extension modules: reference and security model
docs/openapi.yaml   OpenAPI 3.1 description of /api/ext/v1
examples/extensions a radar-rule module and five dependency-free Python scripts: an intents
                    client, a signal bridge, a Passive TWAP starter, a Telegram alert forwarder
                    and a TradingView webhook adapter
scripts/            build.ps1, build.sh (UI + binary, release checks); make-icon.mjs (the mark)
.cargo/config.toml  linker settings for the x86_64-pc-windows-gnullvm toolchain only
```

## What is and is not verified

Verified:

- X-Ray on Hyperliquid mainnet, a paper desk without a key (2026-11-29): Hyperliquid's trades
  carry both accounts of each print; in 6-minute runs per market the desk made 359 reads at its
  200-weight budget with no HTTP 429, labelled BTC orders from $100,000 to $999,907 (ADD LONG
  133.17 -> 149.83 BTC, CLOSE SHORT, OPEN SHORT and the rest), found HLP-sized accounts (one with
  $44.5M and a 981 BTC short) and drew the liquidation zones of the positions it read on the chart,
  the largest $10.6M of four wallets 119 bps under the price, with the zones off the visible range
  counted at the chart's edges. Connection errors (2 of 359) were read again. Mirror and Fade were
  run on the sandbox and the paper engine only.
- MCP, Perp Pulse and News on Hyperliquid mainnet, a paper desk without a key (2026-11-30): over
  `kerf --mcp` all six tools answered on BTC (the recorded order flow of 30 minutes with 97.7 %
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
  [Tests](#tests); no such run through the real UI is claimed for them.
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
    fills (an order with no `builder` field from a Pro or Desk account bound to `KERF`, and
    whether the exchange then credits the referral): they start at $25M of 14-day volume, and the
    test account is Standard tier, so the higher-tier boundaries are tested on the mock exchange;
  - whether `scheduleCancel` spares resting trigger orders: the exchange offers it only from $1M
    of cumulative volume, so it could not be tried on a test account. Take it that it does not:
    when it fires the exchange removes ALL open orders of the account, protective exchange
    stop-losses and take-profits included, and a leveraged position is left unprotected. So the
    dead man's switch is held off while an exchange stop is managed (`DMS: HELD FOR SL`);
  - the fill history beyond one answer of the API (2,000 fills): the test account had 201 fills
    in its 30-day window.
- Needs the master wallet, or more than one funded account:
  - `setReferrer` on a real account: it binds the account for good, so it is left to the owner.
    `kerf doctor` checks its signing against the exchange with a throw-away key, and the rest (an
    account already referred, or one that cannot be bound) is built from the documentation and
    the mock exchange;
  - the Connect Wallet wizard and one-click setup with a real wallet extension: both need the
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
  macos-14. Of the key stores only the Windows Credential Manager was run, a real round trip that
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

## Releasing

The tree carries `DEFAULT_BUILDER_ADDRESS` and `REPO_URL` in
[`crates/kerf/src/config.rs`](crates/kerf/src/config.rs) and the version in `[workspace.package]` of
`Cargo.toml` and in `ui/package.json` (after a version change run
`cargo update --workspace --offline`: the builds use `--locked`). Run `./scripts/build.ps1 -Strict`
locally, or push a `v1.2.2` tag and let [`release.yml`](.github/workflows/release.yml) build,
test, checksum and attest all three platforms; both check the address and the repository in the
source and ask the built binary what it carries (`kerf build-info`). How to verify a published
build: [SECURITY.md](SECURITY.md#verifying-a-download).

## License

KERF is source-available under the Business Source License 1.1 (BSL 1.1). All of it, the signing
code, the fee path and the engines included, is in this repository, so anyone can read what runs
next to their trading account, build it themselves and compare checksums. What you may do with
the code is set by the license text, not by this README. The name "KERF", the logo and the
official builds stay with the project ([TRADEMARK.md](TRADEMARK.md)): a modified build, especially
one with another fee model, must carry another name and cannot pass itself off as KERF. How the
official builds are funded: [Fee transparency](#fee-transparency).

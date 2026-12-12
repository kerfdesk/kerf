# Commands

Every command takes `--config <file>` (default: the `KERF_CONFIG` variable; else a `kerf.toml`
next to the executable, when that folder can be written and is no system or program folder; else
`kerf.toml` in your user folder; the working directory is never searched, see [Start](getting-started.md#start)).

`kerf --help` starts with how to start (run `kerf` with nothing after it: PAPER mode, nothing is sent to
the exchange) and lists the commands a person uses. Four testnet and developer commands, `bench`,
`approve-agent`, `approve-builder-fee` and `verify-builder`, are left out of that list; they still run,
the foot of the help names them and points here, and the table below has them all.

| Command | Purpose |
| --- | --- |
| *(no arguments)* | Start the desk in paper mode on mainnet market data (never the network last chosen in the header, never `network` in `kerf.toml`); the window (or the browser) opens |
| `run [--network testnet\|mainnet] [--paper\|--live] [--bind 127.0.0.1:8787] [--browser\|--headless] [--allow-reference-feeds] [--allow-top-traders] [--mcp-allow-backtest] [--api] [--mcp-server]` | Start the desk. Without `--network`: a PAPER start is on mainnet market data (`kerf run`, `kerf run --headless` and a double click alike); a LIVE start follows `network` in `kerf.toml`, and is refused when the header was last switched to the other network. Only loopback addresses are accepted. `--browser`: show the desk in the system browser instead of the window. `--headless` (older name `--no-open`): show nothing, the sign-in link goes to the console and `kerf.log`. `--allow-reference-feeds`: also read Binance, Bybit, OKX and Coinbase public market data and take News-to-Trade headlines, read-only (see [Order book, chart and tape](features.md#order-book-chart-and-tape)). `--allow-top-traders`: also read Hyperliquid's public leaderboard file (`stats-data.hyperliquid.xyz`, about 39 MB an hour) for Top traders in X-Ray: the best traders by profit and their positions, read-only (see [Features](features.md)); it wins over the switch in Setup. `--mcp-allow-backtest`: the MCP server may offer backtests (with read-only off in Setup). `--api`, `--mcp-server`: switch the automation API, or the MCP server, on for this run only, without a click in Setup and without writing `kerf.toml`; their tokens are made next to the config if they are not there yet and stay mandatory |
| `--mcp` | The running desk's MCP server over stdio, for an AI client that starts a program (see [Rules, MCP and the desk](features.md#rules-mcp-and-the-desk)). The tools read the desk by default; with `May propose orders` on, an agent can propose an order that a person confirms on the desk, and no tool places one. It talks to the desk on the config's address only, prints nothing but the protocol, and needs MCP switched on in Setup |
| `scan [--network mainnet] [--dex xyz] [--limit 15] [--book xyz:NVDA]` | Read-only check of discovery: asset ids, fees, growth mode, live book and streams |
| `doctor [--network testnet\|mainnet]` | Check against the real API (testnet by default) that every request format is signed correctly, with a throw-away key no account knows: every request is refused, nothing is placed |
| `verify-builder [--coin BTC] [--usd 12] [--passive-secs 20]` | Live testnet check with real orders: does `batchModify` keep the builder code? Before any order it checks the builder address (standard / Manual mode, >= 100 USDC perps account value) |
| `bench` | The engine's own overhead of signing, the Smart Maker decision and the shield, in microseconds: the cost on top of the network, not a network latency |
| `attach [--print]` | Open the desk that runs on this config (a headless one included) in the system browser, signed in; `--print` only prints the sign-in link. Says what to do when no desk runs there |
| `record --coin BTC [--minutes 30] [--out file] [--network mainnet]` | Record the L2 book and every trade of one market into a `.kl2` file (1 to 240 minutes; default folder: `recordings` next to the config). Public market data only: no account, no key; Ctrl+C ends it early and keeps what was recorded. See [L2 Replay Lab](features.md#l2-replay-lab) |
| `replay <file> [--latency-ms 50] [--strategy smart_maker\|join] [--side buy\|sell\|both] [--size-usd 100] [--offset-ticks 0] [--anti-snipe on\|off] [--cancel-model proportional\|pessimistic\|optimistic] [--tier standard\|pro\|desk] [--referral] [--fills 10] [--json]` | Replay a recording: what the desk's Smart Maker settings would have got on that tape, as a readable report or JSON. Reads a file and talks to nobody |
| `build-info` | What the binary carries: version, build kind, builder address, repository, and `window=native` or `window=browser` |
| `init`, `agent-new [--network] [--force]` | Write a default config; generate the agent wallet on this machine, into the credential store or the vault when there is one (see [Trust model](trust-model.md#trust-model)) |
| `mainnet-live unlock | lock | status [--yes]` | Open or close the mainnet LIVE lock (`allow_mainnet_live` in `kerf.toml`) without editing the file: `unlock` asks for the word `LIVE` (`--yes` skips the question, for scripts), `status` only reads. `unlock` and `lock` are refused next to a running desk, whose Setup does the same from its Go Live step |
| `approve-agent`, `approve-builder-fee` | Testnet helpers: the two approvals signed with the main key from `$HL_MAIN_KEY`. Mainnet is refused without `--yes-mainnet`; approve from the browser wallet in Setup instead |

## Reloading kerf.toml with SIGHUP

On Linux and macOS `kill -HUP <pid>` (a service manager's `ExecReload=/bin/kill -HUP $MAINPID`) makes the running
desk read `kerf-theme.toml` and `kerf.toml` again, without a restart. The theme is looked at at once. Of `kerf.toml`
each key the file has differently from what the desk runs with is either taken up or named in the log, with the
reason (one line, "SIGHUP: kerf.toml `<key>` is not taken up: <why>", for each). The file is only read, never
written; a file that cannot be read or parsed changes nothing and is said; one written by a newer KERF is not read at
all. A signal never switches PAPER and LIVE and never changes the network or the account. Windows has no such signal.

| Key in `kerf.toml` | What a reload does with it |
| --- | --- |
| `keep_awake` | Taken up, as in Setup. |
| `[window]` `notifications`, `notify_fills` | Taken up (the notification choice in Setup). |
| `[recording]` `mainnet_gb`, `testnet_gb` | The size of the network the desk is on is taken up, unless it is under what the recording holds and would drop recorded history: then it is named, and Setup -> Recording, which shows what goes, is where to change it. The other network's size is not this desk's and is not looked at. |
| `[guard]` (every key) | Taken up; the Guard checks the values and may refuse them, which is named. |
| `reference_feeds` | `false` where the desk has `true` is taken up at once (the reads of Binance, Bybit, OKX and Coinbase stop), unless `--allow-reference-feeds` holds it on, which is named. `true` where the desk has `false` is never taken up: it needs your consent, so it is named with "switch it on in Setup (it names the hosts first) or restart the desk". |
| `top_traders` | The same, with `--allow-top-traders`: `false` where the desk has `true` is taken up at once (the gate of `stats-data.hyperliquid.xyz` shuts, and at the next tick the leaderboard reads, the live streams and the polling stop and the ranking is cleared); `true` where the desk has `false` is named, never taken up. Its settings (`count`, `window`, `alerts`, `live_fills`, `live_max`) are not in `kerf.toml` but in `kerf-top-traders.json`, which a reload does not read: change them in the desk, where they apply at once. |
| `bind`, `network`, `exec_mode`, `allow_mainnet_live` | Named as needing a restart: the address is bound once, the network and PAPER or LIVE are switched in the desk, the mainnet LIVE latch is only opened there (or by `mainnet-live unlock`). |
| `featured_dexs`, `open_browser`, `prefer_ipv4`, `expires_after_s`, `[window]` `mode` and `close_to_tray` | Named as needing a restart: each is read when the desk (or a core) starts. |
| `[builder]`, `[testnet]`, `[mainnet]`, `[keystore]`, `[extensions]` | Named as needing a restart (accounts and agent keys are changed in Setup): the builder fee is fixed at the start, the keys are opened then, the automation API is set up then. |
| `schema_version` | Not a setting: the format of the file, which is moved on when it is read. |

`kerf.toml` is checked key by key in the code (`crates/kerf/src/api_reload.rs`, `plan`), which names every key of the
config, so a key added later cannot be left out of this table without the build failing.

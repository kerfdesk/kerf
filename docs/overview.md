# Overview

What it is built for, before any speed figure:

- The interface renders in a lightweight native WebView (built on TradingView Lightweight Charts),
  but all trading engines, risk filters, signing and CANCEL ALL run in an isolated native Rust
  process with no GC - a frozen UI does not stop execution or cancels. The interface itself is
  a web page (TypeScript and React), so it does have a JavaScript runtime and a garbage collector:
  they are in the view, never in the engines.
- CANCEL ALL goes ahead of the market data. Crash Mode handles requests and exchange answers
  before queued book updates: a core test queues 40,000 book updates, sends CANCEL
  ALL behind them and requires, on every machine, that the answer comes with the backlog still
  unprocessed (counted), and, on the project's Linux test machine, in under 50 ms (measured there on a
  quiet machine: 12 to 13 ms in a debug build, 9 to 10 ms in a release build). Elsewhere the 50 ms
  is held against how slow that machine measures itself to be ([Timed tests](testing.md#timed-tests)).
  The mode itself was driven by synthetic storms, not by a real crash
  ([Crash Mode](features.md#crash-mode-and-the-anti-snipe-shield)).
- The keys can live on a machine of their own. `kerf run --headless` on a clean VPS serves the
  desk with no window; you reach it over an SSH tunnel and the agent key stays on the server
  ([Headless desk](features.md#headless-desk-bots-and-intents), [docs/reproducible-build.md](reproducible-build.md)).
- The fee is stated, tier by tier: a builder fee of 0.5, 0.2 and 0.1 bps by 14-day volume, and 0.0
  bps from $25M with KERF's referral code ([Fees](fees.md#fees)). No subscription.

The engine's own overhead, in microseconds, is measured with `kerf bench` and listed under
[Technical benchmarks](testing.md#technical-benchmarks-the-engines-overhead); it is the cost on top of the
network, not a latency you will see on the exchange.

| | |
| --- | --- |
| Connects to | `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz`: every outgoing address of the engine is checked against these two before it is used. No telemetry, no update check, no third-party feed. The one opt-in exception is read-only public quotes from Binance, Bybit, OKX and Coinbase: off until you turn on `Enable Read-Only Market Feeds` in Setup (a dialog lists the hosts and asks first) or start with `--allow-reference-feeds`. A second, separate opt-in (`Top traders` in Setup, in the Top view of X-Ray or on the chart, each asking first, or `--allow-top-traders`) reads one public file, Hyperliquid's leaderboard, from `stats-data.hyperliquid.xyz`. |
| Signs with | A trade-only agent key generated on your machine and kept in the system's credential store or an encrypted vault. It can place and cancel orders. Withdrawals are impossible at the exchange level, but a compromised agent key is still dangerous (an attacker can drain the deposit through trades on illiquid markets) - keep the key in the OS keystore or on an isolated VPS (`--headless`). |
| Run | Double-click `kerf.exe` (Windows) or run `kerf` (Linux, macOS). The desk opens in paper mode on live mainnet data, in its own window on Windows and macOS and in your browser on Linux. Nothing is sent to the exchange until you switch to LIVE. |
| Costs | A Hyperliquid builder fee on filled notional, by your account's 14-day volume: 0.5 bps (0.2 bps on HIP-3 growth-mode markets) below $25M, 0.2 bps from $25M, 0.1 bps from $100M, and 0.0 bps from $25M for an account that joined Hyperliquid through KERF's referral code, [`KERF`](https://app.hyperliquid.xyz/join/KERF), until the account's cumulative volume reaches $1B. Details under [Fees](fees.md#fees). No subscription. |
| Status | v1.2.3 (2026-12-10), BSL 1.1 (source-available). |

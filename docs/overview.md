# Overview

KERF is a trading desk for Hyperliquid that runs on your computer: you, your bots and your AI assistant
trade through one screen. It works with perps, HIP-3 stocks and commodities, and spot.

## Who it is for

1. **Your bots.** You run a bot on Hyperliquid and want to see it, test it and stop it. A Freqtrade, CCXT or Hyperliquid
   SDK bot keeps its code and changes the address it sends to (Freqtrade: one config file more). You see its orders and
   positions on one screen. It runs on paper first, then on a recorded market with rate limits, lost answers and dropped
   connections, and goes live when you say so. Limits are yours to set, or not to set. One button stops everything.
2. **Your own trades.** You trade by hand a lot and care what each fill costs. Chart, book, hotkeys, stops placed on the
   exchange, and Smart Maker: an order that works for a maker fill and shows its price before you send it.
3. **Your AI assistant.** You want an AI assistant to help with trades, and to press the button yourself. Connected over
   MCP, it reads the desk and proposes orders. You confirm each one. On paper you can let it trade by itself.

Not for you if you expect KERF to trade for you, if you need an app for your phone, or if you need other exchanges.

## What KERF is not

- Not a trading bot and not signals: it does not decide what to trade.
- Not an exchange: your funds stay in your Hyperliquid account.
- Not a cloud service: it runs on your computer. The website only has a demo.
- Not a token. KERF has no token; tokens named KERF have nothing to do with this project.
- Not KerfDesk, the laser and CNC software at kerfdesk.com.
- Source-available under BSL 1.1 ([the licence](../LICENSE)): free to trade your own accounts and the accounts you manage; not allowed:
  selling KERF as a service or removing its builder code.

## What it is built for

Before any speed figure:

- The interface renders in a lightweight native WebView (built on TradingView Lightweight Charts),
  but all trading engines, risk filters, signing and Cancel all run in an isolated native Rust
  process with no GC - a frozen UI does not stop execution or cancels. The interface itself is
  a web page (TypeScript and React), so it does have a JavaScript runtime and a garbage collector:
  they are in the view, never in the engines.
- Cancel all goes ahead of the market data. Crash Mode handles requests and exchange answers
  before queued book updates: a core test queues 40,000 book updates, sends Cancel
  all behind them and requires, on every machine, that the answer comes with the backlog still
  unprocessed (counted), and, on the project's Linux test machine, in under 50 ms (measured there on a
  quiet machine: 12 to 13 ms in a debug build, 9 to 10 ms in a release build). Elsewhere the 50 ms
  is held against how slow that machine measures itself to be ([Timed tests](testing.md#timed-tests)).
  The mode itself was driven by synthetic storms, not by a real crash
  ([Crash Mode](features.md#crash-mode-and-the-anti-snipe-shield)).
- The keys can live on a machine of their own. `kerf run --headless` on a clean VPS serves the
  desk with no window; you reach it over an SSH tunnel and the agent key stays on the server
  ([Headless desk](features.md#headless-desk-bots-and-intents), [docs/reproducible-build.md](reproducible-build.md)).
- The fee is stated, tier by tier: $0 on your own orders, and on a Passive TWAP or an order a bot
  asks KERF to work a builder fee of 0.5, 0.2 and 0.1 bps by 14-day volume, or 0.0 bps from $25M with
  KERF's referral code ([Fees](fees.md#fees)). No subscription.

The engine's own overhead, in microseconds, is measured with `kerf bench` and listed under
[Technical benchmarks](testing.md#technical-benchmarks-the-engines-overhead); it is the cost on top of the
network, not a latency you will see on the exchange.

| | |
| --- | --- |
| Connects to | `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz`: every outgoing address of the engine is checked against these two before it is used. No telemetry, no update check, no third-party feed. There are three opt-in exceptions, all off until you turn them on. Read-only public quotes from Binance, Bybit, OKX and Coinbase: turn on `Enable Read-Only Market Feeds` in Setup (a dialog lists the hosts and asks first) or start with `--allow-reference-feeds`. Top traders (in Setup, in the Top view of X-Ray or on the chart, each asking first, or `--allow-top-traders`) reads one public file, Hyperliquid's leaderboard, from `stats-data.hyperliquid.xyz`. Read endpoints: addresses you type in yourself (a node of your own), which answer market reads of your bots ([bots.md](bots.md)). |
| Signs with | A trade-only agent key generated on your machine and kept in the system's credential store or an encrypted vault. It can place and cancel orders. Withdrawals are impossible at the exchange level, but a compromised agent key is still dangerous (an attacker can drain the deposit through trades on illiquid markets) - keep the key in the OS keystore or on an isolated VPS (`--headless`). |
| Run | Double-click `kerf.exe` (Windows) or run `kerf` (Linux, macOS). The desk opens in paper mode on live mainnet data, in its own window on Windows and macOS and in your browser on Linux. Nothing is sent to the exchange until you switch to Live. |
| Costs | Your own orders: $0 on top of Hyperliquid's usual fee, and so is every order your bot sends itself. KERF takes a builder fee in two places only, on what the post-only orders fill: Passive TWAP, and an order a bot asks KERF to work. It follows your account's 14-day volume: 0.5 bps (0.2 bps on HIP-3 growth-mode markets) below $25M, 0.2 bps from $25M, 0.1 bps from $100M, and nothing from $25M for an account that joined Hyperliquid with the code [`KERF`](https://app.hyperliquid.xyz/join/KERF), until its cumulative volume reaches $1B. Details under [Fees](fees.md#fees). No subscription. |
| Status | v1.3.0 (2026-12-26), BSL 1.1 (source-available). |

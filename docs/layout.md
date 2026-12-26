# Layout

```
crates/hl-core      signing.rs    EIP-712 signing (L1 actions incl. vaultAddress, user-signed actions)
                    actions.rs    wire shapes: orders, trigger orders, cancelByCloid, scheduleCancel
                    builder.rs    adaptive builder fee by the account's 14-day volume tier and the
                                  referral waiver, attached in one place
                    endpoints.rs  the host allow-list and the runtime check of it
                    account.rs    Manual / Unified / Portfolio Margin: collateral, builder pre-check
                    ratelimit.rs  the client-side rate guard
                    reference.rs  opt-in read-only quotes from Binance, Bybit, OKX and Coinbase
                    leaderboard.rs  opt-in: the streaming reader of Hyperliquid's leaderboard file
                    discovery.rs  the markets read in parallel at the start, in parts
                    watch.rs      a WebSocket of its own for other accounts' userFills (Top traders)
                    funding.rs    funding payments as the exchange reports them
                    hip3.rs, spot.rs, px.rs, book.rs, candles.rs, ws.rs, client.rs (incl. the
                    nonce source shared by every client of one signing key)
crates/hl-engines   bracket.rs    exchange-side stops: arm, resize, follow a position, remove
                    tp_ladder.rs  the rungs of a take-profit ladder on the lot grid
                    dom.rs        1-click order from the order book
                    radar.rs      Edge Radar (unit-mismatch guard, ISO · ADL, OI flags)
                    hip3_guard.rs guard, its three profiles, the cross-deployer oracle check
                    markout.rs    post-fill markout at +5 s / +30 s
                    savings.rs    savings against a market taker; the Scorecard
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
                    toptraders.rs, toptraders_live.rs  Top traders: what the best traders' positions
                                  and fills become (events, alerts, marks), and the budget of the reads
                    pure state machines: no I/O, no clock, no keys
crates/kerf         app.rs        start-up: window or browser, one desk per folder, kerf.log, shutdown
                    core.rs       single task that owns all state; feeds; dead man's switch
                    core_*.rs     the core's parts: tasks and TWAPs, breakout entries, spot and
                                  Cash & Carry, ladder, iceberg, reverse, chase close, bulk and
                                  basket, order plan, stress test, pair statistics, price alerts,
                                  accounts overview, reference quotes, funding, take-profit
                                  ladders and protectors, weekend schedule, candles
                    core_proposals.rs, api_proposals.rs, agent_scorecard.rs  agent proposals: the
                                  queue, the desk page's routes, the Agent Scorecard;
                                  mcp.rs, mcp_tools.rs: the MCP server and its thirteen tools;
                                  core_proposals_look.rs: a theme or a layout an agent proposes
                    theme.rs, core_theme.rs, api_theme.rs  kerf-theme.toml: validation, the
                                  watcher, the routes
                    core_expiry.rs, core_margin.rs, core_numbers.rs, core_feed.rs,
                                  core_start_market.rs  expiresAfter, margin at the account's
                                  leverage, the refusal of a zero price or size, the market
                                  context feed (`pac`), the start market
                    recorder_size.rs, recorder_index.rs  the size of the recording and its
                                  per-segment summaries
                    core_discovery.rs  the start's parallel read of the markets
                    core_toptraders.rs, core_toplive.rs, api_top_traders.rs, ip_slots.rs
                                  Top traders: the desk's side, the live fills, the routes and the
                                  switch, the shared allowance of connections and streamed accounts
                    api_reload.rs SIGHUP: the theme and the settings Setup changes live, read again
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
                    core_intents.rs, ext_intents.rs  bots: intents, Pause bots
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
                    cli.rs        scan / doctor / bench / mainnet-live / agent-new and
                                  the two approvals;  verify.rs: verify-builder
                    mock_exchange.rs  tests only: a local mock of Hyperliquid over HTTP and WebSocket
                    test_timing.rs  tests only: the gate machine, the probe of how slow a machine is,
                                  the scale of the fuses
                    bin/kerf.rs   GUI-subsystem binary;  bin/kerf-cli.rs: console version
ui/                 React + TypeScript + Tailwind; charts by lightweight-charts 5.3.0
ui/src/theme        the tokens, the theme's application and the eight palettes
ui/src/assets/fonts Inter and JetBrains Mono (woff2) with their OFL texts;  fonts.css, fontsReady.ts
                    and typeScale.ts: the fonts, the wait for them and the six text sizes as numbers
ui/src/demo         the sandbox: a simulated core that speaks the desk's own protocol in the
                    browser (seeded market, engines, fills); never part of the UI kerf.exe embeds
website/            the product page and /demo, the sandbox: the interface of ui/src on that core
docs/README.md      the index of the documents: getting started, commands, hotkeys, features, fees,
                    trust model, verification and the rest
docs/themes.md      the reference of kerf-theme.toml
docs/api-spec.md    what was verified about the Hyperliquid API, and how
docs/extensions.md  the automation API and extension modules: reference and security model
docs/openapi.yaml   OpenAPI 3.1 description of /api/ext/v1
examples/extensions a radar-rule module and five dependency-free Python scripts: an intents
                    client, a signal bridge, a Passive TWAP starter, a Telegram alert forwarder
                    and a TradingView webhook adapter
scripts/            build.ps1, build.sh (UI + binary, release checks); make-icon.mjs (the mark)
.cargo/config.toml  linker settings for the x86_64-pc-windows-gnullvm toolchain only
```

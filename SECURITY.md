# Security

KERF runs next to a trading account. This page says what it defends against, what it does not,
how to report a vulnerability and how to verify a download.

## Threat model

### What KERF defends

- **Outgoing connections: two hosts, and what you add.** Every outgoing HTTP and WebSocket URL is checked against
  `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz` before it is used
  ([`crates/hl-core/src/endpoints.rs`](crates/hl-core/src/endpoints.rs)). Only `https://` and
  `wss://` pass. A URL with credentials, another Hyperliquid subdomain
  (`stats-data.hyperliquid.xyz`) or a look-alike host (`api.hyperliquid.xyz.evil.example`) is
  refused, and HTTP redirects are disabled. There is no
  telemetry, analytics or update check. The only other addresses are the opt-in gates of the next two points and
  the read endpoints you name yourself (Setup -> Feeds & MCP): `https`, or `http` on this machine or a private
  network, for the market reads of your bots, never an order. Test of such an endpoint sends it the desk's public
  address once. Setup shows the same check run in the live process (the `Connections` card, `Self-check OK`)
  with the list of hosts actually contacted.
- **Reference prices only when asked for.** `--allow-reference-feeds` (off unless given on the
  command line), or since 1.1.0 the switch in Setup -> Feeds & MCP (it asks for consent first and
  keeps the choice in `kerf.toml` as `reference_feeds`; only the desk's own page can turn it on,
  and with the start option the page cannot turn it off) adds the public market data of `stream.binance.com`, `data-stream.binance.vision`
  (used only after `stream.binance.com` refuses the region), `fstream.binance.com` (the `1000X`
  perps and the Perp Pulse), `ws-feed.exchange.coinbase.com`, `stream.bybit.com` and `ws.okx.com`
  (the Perp Pulse) behind a gate of its own (`check_reference_url`, `wss://` only): read-only
  WebSockets, no key, no order, no account. The two-host list above is not touched, the desk shows
  `Ref prices on (read-only)` while it runs, and Setup lists the reference hosts contacted apart
  from the exchange's. The same option lets the desk take News-to-Trade headlines on its signed
  webhook; it fetches no news itself, and a headline trades only through a rule the user armed.
- **The leaderboard file only when asked for.** `--allow-top-traders`, or the Top traders switch in Setup, in the Top view of X-Ray or on the chart (each
  opens one dialog that names the host and asks for consent first, and keeps the choice in `kerf.toml` as `top_traders`; only the desk's own
  page can turn it on, and with the start option the page cannot turn it off), opens one more address behind a gate
  of its own (`check_leaderboard_url`): `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`, a public file that
  Hyperliquid does not document. The request is a plain `GET` with no key, no address and no cookie, no redirect is
  followed, and the body is read as a stream of at most 80 MiB within 150 s; a file that does not read gives "no data"
  and the reason, never a guess. The two-host list and the reference gate are not touched: without the switch both
  refuse that host, and with it on the two-host check still does. The traders' positions are read from the API host
  under a budget of 40 weight a minute, and with live fills the desk also subscribes to Hyperliquid's public
  `userFills` stream of 4 of the traders' addresses by default, up to 8 by a setting that warns, on the API host it already
  uses: an address is all that goes with a subscription. Setup's connections card and the bug-report diagnostics name the host while it is on.
- **The MCP server reads, and can only propose.** Off until switched on in Setup; on the desk's
  loopback listener behind its Host / Origin check (no web page reaches it), every call with the
  bearer token from the owner-only `kerf-mcp.token`, every call in the audit log. It has thirteen tools.
  Eight read or compute and none can place, change or cancel an order; the one that runs a backtest,
  `run_script_backtest`, is off by default: it is offered only with the start flag
  `--mcp-allow-backtest` and Read-only (on by default) switched off. Three belong to proposals and
  are offered only while Read-only is off: `propose_order`, which asks the desk to hold one order
  for a person (the next bullet), `get_proposals`, which reads the status of the agent's own
  proposals, and `get_agent_scorecard`, which reads its own row of the Agent Scorecard. Two more,
  `propose_theme` and `propose_layout`, are offered only while Read-only is off and Setup's
  `May propose themes and layouts` is on: they ask the desk to show a look or an arrangement to a
  person, are never orders, count toward no dollar limit or scorecard, and change nothing until a
  person applies them on the desk's own page (see the theme file below). No tool
  can confirm, reject or change a proposal, change a limit or touch the scorecard of another agent.
  A test in `crates/kerf/src/mcp_tools.rs` fixes the list of the tools and the few requests of
  the core that their code may send, and lets no tool that reads the desk take an order's
  arguments; a second test scans the code that faces an agent, the automation API, the webhook and
  the strategies for the requests that decide a proposal. Two of the tools,
  `analyze_trade_journal` and `get_portfolio_risk`, answer with account data (positions,
  P&L, the journal). The desk sends an answer only to the client that called; that client passes
  it to the model of its own provider, so what reaches a model is the client's to decide, not
  the desk's. `kerf --mcp` talks to the desk on 127.0.0.1 only and writes nothing but the
  protocol to stdout. Setup's Inspector and the Connect your AI panel ask the desk for the token
  over its signed-in session when a call or a Copy needs it and neither show nor keep it (the page
  shows its first characters only).
- **An agent proposes; a person places the order.** A proposal is one order (a Smart Maker, a
  post-only limit, or a Chase Exit of a position you hold) with a size in dollars and a reason in
  the agent's words. It waits in a queue on the desk; nothing is sent to the exchange until a
  person confirms it on the desk's own page, with the key or the button of its notice. The
  routes that confirm, reject or change the limits (`/api/proposals/<id>/confirm`, `.../reject`,
  `/api/proposals/settings`, and the reads) are desk routes behind the browser session: the MCP
  token, the automation-API tokens and the webhook secret reach none of them. A confirm runs the
  request of the order form for that method, so every guard of a click applies (stale data, PAUSE
  BOTS, Tilt Guard, the $10 minimum, the spot guards, margin, the 1-click lock for a limit order);
  a guard that would refuse the click refuses the proposal. A proposal is decided once. In LIVE
  nothing is ever confirmed by itself. In PAPER, and only when the person switched `Auto-confirm
  in Paper` on, the desk confirms proposals at once; the core reads its own mode at the moment it
  confirms, twice, so a LIVE desk with the switch on still leaves every proposal waiting, and
  Setup's switch says "Never in Live". What an agent can cost is bounded by limits that only the
  desk's page can change: $100 per proposal and $500 in any rolling hour, 10 waiting, one waiting per
  market for all agents together, and a second press above half the per-proposal limit; a Chase Exit is
  held to neither dollar limit, because it can only reduce a position, and is capped to the
  position. A proposal expires if nobody decides it (45 s unless the agent names 5 to 300 s), and
  PAUSE BOTS, CANCEL ALL and FLATTEN ALL cancel every waiting one; CANCEL ALL and FLATTEN ALL
  also refuse a new proposal until RESUME BOTS on a desk where an agent may propose, and while a
  FLATTEN ALL run is closing positions no confirm goes through. The audit file (`kerf-mcp-audit.jsonl`)
  has a row for every call and every outcome - created, confirmed by whom, executed with its task
  id, failed with the guard's words, rejected, expired, cancelled by which action - and holds no
  token or secret; the last 300 finished proposals are in `kerf-proposals-log.json`. A proposal that
  was waiting when the desk was killed is finished as cancelled at the next start and never sent.
  Agents are told apart by their MCP session (`Mcp-Session-Id`), not by the transport: the name
  a session gave is the name on its proposals, and a client without a session is "unknown (no
  session)". The agent's name (40 characters) and reason (280) are untrusted text, cleaned and
  drawn as text, never as markup or a link.
- **Rules trade only within their limits and only when armed for live.** A rule's order goes
  through the desk's own engines and checks, never more often than its cooldown and hourly count
  allow, never past the dollars it may send in an hour; on a live desk a rule not armed for live
  only alerts. CANCEL ALL, FLATTEN ALL and the dead man's switch pause every rule.
- **Imported files are data.** CSV and Parquet bars are parsed by KERF's own readers with size
  limits (64 MiB, 200,000 bars, pages of at most 256 MiB decompressed) and kept as JSON next to
  the config; nothing in them is executed or reaches the network.
- **The theme file is untrusted input.** `kerf-theme.toml`, next to the config, changes the colours,
  fonts, corners, gaps, borders and a background picture of the desk, and the desk repaints from it when it is saved. The
  core reads it as TOML (at most 64 KiB, UTF-8, a regular file), checks every value against fixed
  bounds and names, and sends the page only what passed: a colour is `#rrggbb` or `#rrggbbaa`, a
  number is inside its range, a font is a list of one to four plain names (letters, digits, spaces
  and hyphens; CSS keywords and other generic families are refused), a text is cut and cleaned. The
  page sets colours and numbers as values and quotes the font names itself; nothing in the file is
  ever CSS text, a URL or a path. A background picture is a plain file name in the config folder, a
  `.png`, `.jpg`, `.jpeg` or `.webp` of at most 8 MiB whose first bytes match its kind, checked
  again at every request, and served by the desk with a fixed content type, `nosniff`, no cache
  and `Content-Security-Policy: default-src 'none'; sandbox`; the request names no file. A bad
  value is left out and listed, a file that is not TOML leaves the last good look, and a theme that would leave the words of
  CANCEL ALL or FLATTEN ALL under 4.5:1 contrast leaves those two buttons in the desk's own colours.
  The routes that write it (`POST` and `DELETE /api/theme`) are desk routes behind the browser session: no
  token or webhook writes a theme. A theme can make the desk hard to read (the Appearance card warns
  about a pair under 3:1 and does not refuse it); it cannot run code, load anything from the network
  or change what a button does. A theme or a layout an agent proposes (`propose_theme`, `propose_layout`) is checked
  at the call by the same validator, and refused for an unknown key where a file would only warn; it waits for a person
  like an order's proposal and is applied only by a click on the desk's own page (`POST /api/look-proposals/<id>/apply`,
  behind the browser session: no MCP token, automation-API token or webhook reaches it). A theme is previewed on that page
  first and applied through the same save as Setup, the earlier file kept as `kerf-theme.toml.bak`; a layout is saved
  as a new layout and never over one of yours. `Auto-confirm in Paper` never applies one.
- **A layouts file is untrusted input, and holds an arrangement only.** "Export layouts" writes from an
  allow-list: panels and their own settings, charts, timeframes, studies, panel links, density, the
  tape's settings, the bottom panel, the order book and the market; never an account, an address,
  a key, a path or a balance, and a script only by its name (its code is neither written nor taken
  from a file). "Import layouts" cleans what it reads and stores the cleaned layout, not the file's
  object: an unknown panel kind is left out with its reason, a workspace deeper than 10 levels or
  with more than 120 parts, a file nested deeper than 48 levels and a file with more than 200
  layouts are refused, scripts it names are listed as not taken, and the drawings and the theme of
  a file are applied only when ticked after the review shows them (the theme through the validator
  above). Share mode hides addresses, hashes, account names, file paths and, by default, balances,
  equity, margin, P&L, fees and the sizes of yours on the screen; it is a filter of what the page
  draws, not a control: it changes nothing the core does and it is not remembered.

- **X-Ray reads public state from the same host and cannot crowd out trading.** The accounts
  behind large prints, watched wallets and vaults are read through Hyperliquid's public
  `clearinghouseState` / `vaultDetails` on the API host above, under a budget of their own (at
  most 240 of the IP's 1,200 weight a minute, one read at a time, a doubling pause after every
  HTTP 429 and a minute's pause after a 429 on any of the desk's own requests). The request names
  the account read, never the user's own. The dossier of an account clicked in X-Ray
  (`clearinghouseState` on every dex and `userFillsByTime`) is read from the same host inside the
  same 240: its weight is reserved before the read, and the scanner stands back meanwhile.
- **Tilt Guard refuses new exposure, and closes the desk only at a closing time you set.** The daily loss limit, the losing-streak cooldown
  and the size limit after a loss stand before orders that open or add to a position, from
  whatever path (the page, a hotkey, a rule, a script, the extensions API, the webhook). Closing
  a position, a reduce-only order, stops, take-profits, CANCEL ALL and FLATTEN ALL are never
  refused by it. With a closing time set, a hard guard presses CANCEL ALL or FLATTEN ALL itself at that time; a
  soft one only says so. A hard lock cannot be lifted through any local API: while it runs the settings
  can only be tightened. Its settings and figures are kept in `kerf-tilt.json` next to the
  config; the page's own settings (hotkeys, workspace) in `kerf-prefs.json`, which the desk
  stores without reading.
- **A late order does not fill, and an order with no price is never signed.** In LIVE the orders
  that open or add (a ticket, a Smart Maker quote, a ladder rung, a TWAP or iceberg slice, an
  entry, a copy that opens) are signed with an `expiresAfter` of 30 seconds of the exchange's
  clock (`expires_after_s` in `kerf.toml`, 0 turns it off), so a request held up on the way is
  refused instead of filling at a price the desk chose long before. Closes, cancels, stops,
  FLATTEN ALL and the guard never carry one, so they are never refused for being late; no expiry
  is sent when the exchange's clock has not been measured lately or differs from this machine's
  by more than 5 seconds, and two refusals for it in a row switch it off for the session. A
  price or a size that is zero, missing, not a number or out of range is refused before anything is
  signed or sent, in every mode, whoever built the order. The exchange accepted orders
  with this expiry in the acceptance run of v1.2.3; its refusal of an expired one reads `Action already expired`
  (Hyperliquid does not document the wording).

- **The agent key cannot withdraw, but a stolen one is still dangerous.** Orders are signed by a
  trade-only agent wallet: a key generated on your machine and approved once by your account. An
  agent can place and cancel orders. Withdrawals are impossible at the exchange level, but a
  compromised agent key is still dangerous (an attacker can drain the deposit through trades on
  illiquid markets) - keep the key in the OS keystore or on an isolated VPS (`--headless`).
- **The agent key is kept in the system's credential store.** The Windows Credential Manager
  (DPAPI, this user on this machine), the macOS login keychain or the Secret Service on Linux;
  without one, an encrypted vault next to the config (`kerf-keys.vault`: ChaCha20-Poly1305 under
  a key derived with Argon2id from `KERF_VAULT_PASSWORD`). Only without both is it a plain key
  file, and Setup says so. `kerf.toml` names the key, never holds it.
- **The main key stays in your wallet.** The two approvals that need it (`approveAgent`,
  `approveBuilderFee`) are signed in the browser wallet as readable EIP-712 messages. The local
  API relays only those two actions, and checks each before relaying: the network, this desk's
  agent wallet, this build's builder address at the published maximum fee (`0.005%`).
  Since 1.1.0 the agent also signs one more account action, `setReferrer`, and only with the code
  `KERF`: Setup's `Apply Code KERF` (VIP Fee Tier card) sends it on the person's click, in a LIVE
  session, from the desk's own page; no other code is accepted, and the automation API, webhooks
  and MCP cannot send it.
  Exception: the command-line helpers `kerf approve-agent` and `kerf approve-builder-fee` read
  the main key from the `HL_MAIN_KEY` environment variable. They are meant for testnet and refuse
  mainnet unless `--yes-mainnet` is passed.
- **The desk listens on loopback only.** A bind address that is not loopback is refused at start.
  A request whose `Host` is not this machine (`127.0.0.1`, `localhost`, `[::1]`), or whose
  `Origin` is not the desk's own page on its exact port, gets `403`. That covers DNS rebinding
  and pages of other local web servers, the WebSocket included.
- **The desk's endpoints need the browser session.** At every start KERF makes a random 256-bit
  secret, hands it to the browser in the link it opens (`/?k=<secret>`) and keeps it as an
  `HttpOnly`, `SameSite=Strict` cookie. Without the cookie the endpoints answer `401`. The UI is
  served with a Content-Security-Policy: scripts from the desk itself only, connections to this
  machine only. The routes that decide an agent's proposal, change its limits, write a theme or set the size of the recording are among them.
- **Scripts cannot reach anything.** KERF Script runs inside the desk in an engine with no I/O:
  no network, no files, no clock, no way to call the desk's API; a script gets bars and gives back
  plots and signals, within a budget of operations and memory. A strategy trades only when started
  on purpose with its three limits, through the desk's own engines and checks, and CANCEL ALL,
  FLATTEN ALL and QUIT stop it. Started in Propose mode it places nothing: each order it would place
  is a proposal in the queue above, named `script:<name>`, which a person confirms or rejects, and
  it can only propose, read and withdraw its own (the starting of a strategy, in either mode, needs
  the window that controls the desk). The website's `/demo` runs the same engine as WebAssembly; its
  policy allows `'wasm-unsafe-eval'` for that (compiling WebAssembly, not running JavaScript
  from text) and still no connection of any kind.
- **The desk's own window shows the desk and nothing else.** In Windows and macOS builds the desk
  opens in the system webview (WebView2, WebKit). The page holds no link to an outside address:
  documentation, releases, the signing code and TradingView are buttons that hand the address to
  the window over the webview's IPC channel, which takes it only from the desk's own page and only
  as a plain `https` address and opens it in the system browser; the webview itself never goes
  there. A navigation or a new window to any address but the desk's is refused all the same.
  Every permission request (camera, microphone, location, notifications, clipboard reading) is
  denied. On Windows the webview starts with SmartScreen, translation, component updates,
  background networking, sync, domain reliability reports, pings, proxy detection and
  speculative connections (link preconnect and prefetch, prerendering, DNS prefetch) switched
  off; a network log of the window, with the pointer held over the outside-link buttons and clicks
  on them, shows connections to the desk on `127.0.0.1` only (and the network stack's IPv6 route
  check, a UDP connect that fails locally and sends no packet). On Windows the WebView2 Runtime is
  found and started by a loader in Rust (`vendor/webview2-com-sys`); no part of Microsoft's SDK is
  in the binary. Its data (the session cookie included) lives in `kerf-webview/` next to the
  config.
- **Connecting a wallet from the window goes through a one-time link.** The window has no wallet
  extension, so the desk opens `http://127.0.0.1:<port>/connect-wallet?token=...` in the system
  browser: a random 256-bit token that works once, for ten minutes, compared in constant time and
  never shown to the page that asked for it. It signs that browser in like the start link does;
  the local-only checks apply to it as to every request. The agent key is generated by the desk
  and stored in its key store; the browser sees only the agent's address and signs the approval in
  the wallet. A desk with no account yet takes the public address from the wallet there. The page
  shows it whole, with its balance on Hyperliquid; it is saved and signed for only after
  `Approve with this account`, and if the wallet has moved to another account by then, nothing is.
  The clipboard is never read.
- **Several desks, one process.** Desks of other accounts running in the background keep their own
  engines, stops and files and say nothing to the page or the automation API, which stay the desk's
  on screen. Copy / Lead trades on follower accounts only while the user has started it (it is off
  at every start), with each follower's own limits checked by its own desk. System notifications name an application id registered for the current user
  (`HKCU\Software\Classes\AppUserModelId\KERF.ExecutionDesk`); deleting the key only stops them. The
  WebView2 Runtime itself is part of Windows and updated by Microsoft, not by KERF.
- **The automation API is off by default.** Switched on, `/api/ext/v1` needs a 256-bit bearer
  token (Read-Only or Trade), compared in constant time and read from the `Authorization` header
  only. A request with an `Origin` or `Sec-Fetch-*` header is refused, so no web page can use it.
  Tasks from a script pass the extension cap, Allowed Markets and the same path as a click in the
  desk. Details: [`docs/extensions.md`](docs/extensions.md).
- **The webhook is off by default and signed.** `/api/hook/v1/signals` answers only with the
  automation API and the webhook switched on. Each request carries an HMAC-SHA256 of its timestamp
  and body under a 256-bit secret kept next to the config; a timestamp outside the window (30 s by
  default) or older than the desk's start, a signature seen before, a browser request and a
  request over 2 a second are refused. A signal it carries trades once (the `signal_id` book of
  `/signals`) and passes the same caps as every extension task.
- **Secret files are readable by your account only.** An agent key file, the vault, the API
  tokens, the webhook secret, the browser-session secret and `kerf.log`: mode 0600 on Linux and macOS, a protected ACL on Windows.
  `kerf.toml` holds no secret.
- **Mainnet live trading is locked** until you open the lock yourself (`allow_mainnet_live` in
  `kerf.toml`). A plain start is paper mode: nothing is sent to the exchange. The lock is opened
  in the last step of the Connect wallet window (the header's LIVE and Setup's Go live step open it), which shows the
  account, its balance and the risk limits in force and wants two ticks and the word `LIVE` typed; the desk then writes the setting
  (atomically) and switches to LIVE without a restart, and `Lock to Paper` closes it again in one
  click. The request must name the network and the account the page showed, and only the desk's
  own page can send it (the browser session of the local UI): the automation API, a webhook and
  the MCP server have no call that opens the lock. `kerf mainnet-live unlock | lock | status` does
  the same from a terminal while the desk is not running, and editing the file by hand still works.
- **A release build cannot change the fee path.** It has no setting, flag or environment variable
  that zeroes the builder fee or changes the builder address, and it does not compile without the
  publisher's address. You approve a hard cap of `0.005%` once; the exchange enforces it and you
  can revoke it. See "Fee transparency" in [docs/fees.md](docs/fees.md#fee-transparency).

### What KERF does not defend

- **A compromised machine.** Software running under your user account can use what your account
  can: the Windows Credential Manager gives the agent key to any program of yours, a key file is
  protected by file permissions only, and the API tokens, the webhook secret and the session
  secret are files. With the agent key it can trade your account. It cannot withdraw, but that is
  not safety: it can drain the deposit through trades on illiquid markets. Keep the key in the OS
  keystore or on an isolated VPS (`--headless`).
- **A malicious or modified build.** A binary from anywhere but the project's releases, or built
  from changed source, can do anything. Verify what you run (below) or build it yourself.
- **Your browser.** An extension allowed to read or change pages on `127.0.0.1` acts with the
  desk's session. The browser wallet and the main key in it are outside KERF.
- **An exposed port.** Never make port 8787 reachable from the network: no public tunnel (ngrok
  and the like), no router or firewall port forward, no bind to anything but `127.0.0.1`. For
  webhooks expose an adapter instead, as `examples/extensions/tradingview-local-adapter.py` does.
  The one supported way to reach a desk on another machine is your own SSH session with a local
  forward (`ssh -L 8787:127.0.0.1:8787 user@server`, see `docs/reproducible-build.md`): the port
  stays bound to loopback on both ends and whoever can use it has already logged in over SSH.
- **Anyone at your unlocked session.** The desk has no password of its own beyond the session
  link, which is printed on the console and, with `open_browser = false`, written to `kerf.log`.
- **A confirm you did not read.** A proposal shows the agent's words, the size and the estimate; the desk limits what one
  proposal and one hour can cost, but it cannot judge an order for you. An agent that is persuasive, wrong or hijacked
  (a page it read, a file it was given) can ask for an order that fits the limits and is a bad one. Read what you confirm. In
  PAPER, `Auto-confirm in Paper` is for running an agent with nothing at risk; the setting is ignored in LIVE.
- **The exchange-side dead man's switch.** It is off by default. When `scheduleCancel` fires, the
  exchange cancels the open orders of the account. KERF takes it that protective exchange stop-losses and
  take-profits go too (this was not tried), and a leveraged position is then left unprotected. KERF holds the switch off
  (`DMS: held for SL`) while it manages an exchange stop; turn it on only if you accept that.
- **The exchange and the market.** KERF does not protect against Hyperliquid's own failures,
  liquidations, auto-deleveraging or trading losses. The known limits of the engines are listed
  under "What is and is not verified" in [docs/verification.md](docs/verification.md#what-is-and-is-not-verified).

## Reporting a vulnerability

Report privately through GitHub Private Vulnerability Reporting:
<https://github.com/kerfdesk/kerf/security/advisories/new> (the repository's Security tab,
"Report a vulnerability"). Do not open a public issue for a vulnerability.

Include:

- the output of `kerf build-info` (version, build kind, builder address, repository) and where
  the binary came from;
- the operating system, the network (testnet or mainnet) and the mode (paper or live);
- what an attacker needs (a web page the user visits, a local process, a network position) and
  what they gain;
- steps to reproduce, or a proof of concept;
- the relevant `kerf.log` lines.

Never include a private key, the contents of a `*.key`, `*.token` or `*.secret` file, or the
`/?k=<secret>` link. Setup, the Help dialog (`?`) and Ctrl+K have "Copy sanitized diagnostics"
for the rest: it cuts addresses, 64-digit hex strings, the `k=` of that link, Bearer tokens and
the contents of `*.token` and `*.secret` files out of every text it carries. The public bug form
("Report bug", <https://github.com/kerfdesk/kerf/issues/new?template=bug_report.yml>) is for bugs
that are not vulnerabilities; blank issues are off and the form's page links here.

What to expect: a maintainer answers in the advisory thread. A confirmed vulnerability is fixed
in a new release and listed in `CHANGELOG.md`, and the advisory is published once the fixed
release is out. Fixes go into the next release; older releases are not patched. KERF has no bug
bounty, and no response time is promised.

In scope: the outgoing host lock and the reference-feed and leaderboard gates, the local API and its session, the
automation API, its tokens and the webhook, the MCP server and the proposal queue behind it, the theme file's reader, the desk's own window, signing, the fee path, the
handling of keys and secret files, and the release workflow. Out of
scope: anything that needs a machine or a user account that is already compromised, and
Hyperliquid itself.

## Verifying a download

Official builds are made by [`.github/workflows/release.yml`](.github/workflows/release.yml) on
GitHub-hosted runners and published on <https://github.com/kerfdesk/kerf/releases>. Each release
has three archives (`kerf-<tag>-windows-x64.zip`, `kerf-<tag>-linux-x64.tar.gz`,
`kerf-<tag>-macos-arm64.tar.gz`), a `SHA256SUMS.txt` computed on the runner and a signed
build-provenance attestation per archive and per main binary (`kerf.exe` / `kerf`).

1. Checksum. Download the archive and `SHA256SUMS.txt` into one folder:

   ```sh
   sha256sum -c SHA256SUMS.txt --ignore-missing     # Linux, Git Bash
   shasum -a 256 -c SHA256SUMS.txt --ignore-missing # macOS
   ```

   ```powershell
   (Get-FileHash .\kerf-v1.3.1-windows-x64.zip -Algorithm SHA256).Hash   # compare with SHA256SUMS.txt
   ```

2. Provenance. With the GitHub CLI:

   ```sh
   gh attestation verify kerf-v1.3.1-windows-x64.zip --repo kerfdesk/kerf
   ```

   It confirms that the file was built by a workflow run of this repository. The extracted
   `kerf.exe` or `kerf` verifies the same way. `kerf-cli.exe` has no attestation of its own; the
   archive's covers it.

3. What the binary carries:

   ```sh
   kerf build-info
   ```

   An official build prints `kind=release build`, `repo=https://github.com/kerfdesk/kerf`, the
   builder address in `crates/kerf/src/config.rs` (`DEFAULT_BUILDER_ADDRESS`) at that tag, and
   `window=native` (Windows, macOS) or `window=browser` (Linux).

The release binaries are not bit-for-bit reproducible: they are built on GitHub's runners and tied
to the workflow run and the commit by the attestation. The Linux build from `Dockerfile.headless`
is set up to be: the same commit and base images give the same bytes
([docs/reproducible-build.md](docs/reproducible-build.md)). Dependencies are pinned (`Cargo.lock`
with `--locked`, `package-lock.json` with `npm ci`). To trust no binary at all, build from source:
[CONTRIBUTING.md](CONTRIBUTING.md).

The binaries are not code-signed: the Windows files carry no Authenticode signature, and the macOS file is
neither signed with a Developer ID nor notarised. A system that puts a mark on what a browser downloaded
(Windows SmartScreen and the "Open File - Security Warning" dialog, macOS Gatekeeper) therefore warns about
it. The warning is about the missing signature, not about the file. What tells you the file is the one this
project built is the checksum and the attestation above, not the absence of a warning. A file fetched from a
command line (`Invoke-WebRequest`, `curl`) carries no such mark and is not warned about, which is no
proof either way: check it the same way. The steps for each system are in
[Getting started](docs/getting-started.md#install-from-the-command-line).

# Security

KERF runs next to a trading account. This page says what it defends against, what it does not,
how to report a vulnerability and how to verify a download.

## Threat model

### What KERF defends

- **Outgoing connections: two hosts.** Every outgoing HTTP and WebSocket URL is checked against
  `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz` before it is used
  ([`crates/hl-core/src/endpoints.rs`](crates/hl-core/src/endpoints.rs)). Only `https://` and
  `wss://` pass. A URL with credentials, another Hyperliquid subdomain
  (`stats-data.hyperliquid.xyz`) or a look-alike host (`api.hyperliquid.xyz.evil.example`) is
  refused, and HTTP redirects are disabled. There is no
  telemetry, analytics or update check. Setup shows the same check run in the live process
  (the "Network lock" row, `Verified`) with the list of hosts actually contacted.
- **Reference prices only when asked for.** `--allow-reference-feeds` (off unless given on the
  command line), or since 1.1.0 the switch in Setup -> Feeds & MCP (it asks for consent first and
  keeps the choice in `kerf.toml` as `reference_feeds`; only the desk's own page can turn it on,
  and with the start option the page cannot turn it off) adds the public market data of `stream.binance.com`, `data-stream.binance.vision`
  (used only after `stream.binance.com` refuses the region), `fstream.binance.com` (the `1000X`
  perps and the Perp Pulse), `ws-feed.exchange.coinbase.com`, `stream.bybit.com` and `ws.okx.com`
  (the Perp Pulse) behind a gate of its own (`check_reference_url`, `wss://` only): read-only
  WebSockets, no key, no order, no account. The two-host list above is not touched, the desk shows
  `REF-FEEDS: ON (READ-ONLY)` while it runs, and Setup lists the reference hosts contacted apart
  from the exchange's. The same option lets the desk take News-to-Trade headlines on its signed
  webhook; it fetches no news itself, and a headline trades only through a rule the user armed.
- **The MCP server reads and never trades.** Off until switched on in Setup; on the desk's
  loopback listener behind its Host / Origin check (no web page reaches it), every call with the
  bearer token from the owner-only `kerf-mcp.token`, every call in the audit log. Its six tools
  read the desk; none can place, change or cancel an order (a test in
  `crates/kerf/src/mcp_tools.rs` fixes the list of the tools, lets no tool that reads the desk take
  an order's arguments and holds the tools' own code to read requests of the core), and the one that runs
  a backtest, `run_script_backtest`, is off by default: it is offered only with the start flag
  `--mcp-allow-backtest` and Read-only (on by default) switched off. Two of
  them, `analyze_trade_journal` and `get_portfolio_risk`, answer with account data (positions,
  P&L, the journal). The desk sends an answer only to the client that called; that client passes
  it to the model of its own provider, so what reaches a model is the client's to decide, not
  the desk's. `kerf --mcp` talks to the
  desk on 127.0.0.1 only and writes nothing but the protocol to stdout. Setup's Inspector asks the
  desk for the token over its signed-in session for each call and neither shows nor stores it.
- **Rules trade only within their limits and only when armed for live.** A rule's order goes
  through the desk's own engines and checks, never more often than its cooldown and hourly count
  allow, never past the dollars it may send in an hour; on a live desk a rule not armed for live
  only alerts. CANCEL ALL, FLATTEN ALL and the dead man's switch pause every rule.
- **Imported files are data.** CSV and Parquet bars are parsed by KERF's own readers with size
  limits (64 MiB, 200,000 bars, pages of at most 256 MiB decompressed) and kept as JSON next to
  the config; nothing in them is executed or reaches the network.
- **X-Ray reads public state from the same host and cannot crowd out trading.** The accounts
  behind large prints, watched wallets and vaults are read through Hyperliquid's public
  `clearinghouseState` / `vaultDetails` on the API host above, under a budget of their own (at
  most 240 of the IP's 1,200 weight a minute, one read at a time, a doubling pause after every
  HTTP 429 and a minute's pause after a 429 on any of the desk's own requests). The request names
  the account read, never the user's own. The dossier of an account clicked in X-Ray
  (`clearinghouseState` on every dex and `userFillsByTime`) is read from the same host inside the
  same 240: its weight is reserved before the read, and the scanner stands back meanwhile.
- **Tilt Guard only ever refuses new exposure.** The daily loss limit, the losing-streak cooldown
  and the size limit after a loss stand before orders that open or add to a position, from
  whatever path (the page, a hotkey, a rule, a script, the extensions API, the webhook). Closing
  a position, a reduce-only order, stops, take-profits, CANCEL ALL and FLATTEN ALL are never
  refused by it. A hard lock cannot be lifted through any local API: while it runs the settings
  can only be tightened. Its settings and figures are kept in `kerf-tilt.json` next to the
  config; the page's own settings (hotkeys, workspace) in `kerf-prefs.json`, which the desk
  stores without reading.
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
  machine only.
- **Scripts cannot reach anything.** KERF Script runs inside the desk in an engine with no I/O:
  no network, no files, no clock, no way to call the desk's API; a script gets bars and gives back
  plots and signals, within a budget of operations and memory. A strategy trades only when started
  on purpose with its three limits, through the desk's own engines and checks, and CANCEL ALL,
  FLATTEN ALL and QUIT stop it. The website's `/demo` runs the same engine as WebAssembly; its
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
  the wallet.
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
  in Setup's Go Live step, behind a dialog that shows the account, its balance and the risk limits
  in force and wants two ticks and the word `LIVE` typed; the desk then writes the setting
  (atomically) and switches to LIVE without a restart, and `Lock to PAPER` closes it again in one
  click. The request must name the network and the account the page showed, and only the desk's
  own page can send it (the browser session of the local UI): the automation API, a webhook and
  the MCP server have no call that opens the lock. `kerf mainnet-live unlock | lock | status` does
  the same from a terminal while the desk is not running, and editing the file by hand still works.
- **A release build cannot change the fee path.** It has no setting, flag or environment variable
  that zeroes the builder fee or changes the builder address, and it does not compile without the
  publisher's address. You approve a hard cap of `0.005%` once; the exchange enforces it and you
  can revoke it. See "Fee transparency" in the [README](README.md#fee-transparency).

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
- **The exchange-side dead man's switch.** It is off by default. When `scheduleCancel` fires, the
  exchange removes ALL open orders of the account, protective exchange stop-losses and
  take-profits included, and a leveraged position is left unprotected. KERF holds the switch off
  (`DMS: HELD FOR SL`) while it manages an exchange stop; turn it on only if you accept that.
- **The exchange and the market.** KERF does not protect against Hyperliquid's own failures,
  liquidations, auto-deleveraging or trading losses. The known limits of the engines are listed
  under "What is and is not verified" in the [README](README.md#what-is-and-is-not-verified).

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

In scope: the outgoing host lock and the reference-feed gate, the local API and its session, the
automation API, its tokens and the webhook, the desk's own window, signing, the fee path, the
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
   (Get-FileHash .\kerf-v1.2.2-windows-x64.zip -Algorithm SHA256).Hash   # compare with SHA256SUMS.txt
   ```

2. Provenance. With the GitHub CLI:

   ```sh
   gh attestation verify kerf-v1.2.2-windows-x64.zip --repo kerfdesk/kerf
   ```

   It confirms that the file was built by a workflow run of this repository. The extracted
   `kerf.exe` or `kerf` verifies the same way. `kerf.com` has no attestation of its own; the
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

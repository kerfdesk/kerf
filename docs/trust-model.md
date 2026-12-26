# Trust model

[SECURITY.md](../SECURITY.md) has the threat model, including what KERF does not defend against.

- Setup -> Feeds & MCP has a check run in the live process, under "Connections", with its
  `Self-check OK` tag: the host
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
  (any program running under your account can ask it for the key): [SECURITY.md](../SECURITY.md).
- The two approvals that need the main key (`approveAgent`, `approveBuilderFee`) are signed in
  your browser wallet as readable EIP-712 messages. The local API relays only those two actions.
  The only code that reads a main key is the pair of command-line testnet helpers
  (`approve-agent`, `approve-builder-fee`, from `$HL_MAIN_KEY`); they refuse mainnet without
  `--yes-mainnet`.
- All signing code is in one file with no I/O, [`crates/hl-core/src/signing.rs`](../crates/hl-core/src/signing.rs),
  checked against the official SDK's test vectors.
- An allowlist of hosts. Every outgoing HTTP and WebSocket URL is checked against it before it
  is opened ([`endpoints.rs`](../crates/hl-core/src/endpoints.rs)), and redirects are disabled. By
  default the list is two hosts, `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz`
  (`https://` and `wss://` only). The market-data hosts of Binance, Bybit, OKX and Coinbase are
  allowed only after you switch them on (the next item, a gate of its own). News-to-Trade adds no
  host: your own program posts its headlines to the desk, the desk fetches no news itself, and it
  takes them only while the same switch is on. Any other address is refused before it is opened.
  No telemetry, analytics or update checks. Besides these the program connects only to the
  desk's own port on loopback: a second start that looks for the desk already running, and
  `kerf --mcp` talking to it.
- A second opt-in exception, separate from the first and off until you agree in Setup, in the Top view of X-Ray
  or with the chart's Top button (each opens the dialog that names the host and asks first) or give `--allow-top-traders`: Top traders in X-Ray reads one
  public file, Hyperliquid's leaderboard, from `stats-data.hyperliquid.xyz`
  (`https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`, `https://` only, one fixed address, no
  redirect followed). It is a static file that Hyperliquid does not document, on a host the desk
  contacts for nothing else; the gate is `check_leaderboard_url` in
  [`endpoints.rs`](../crates/hl-core/src/endpoints.rs), which refuses every other address and asks the
  switch before each request, and the reader is [`leaderboard.rs`](../crates/hl-core/src/leaderboard.rs):
  the body is parsed as a stream (at most 80 MiB, 150 s), a changed or broken file gives "no data"
  and the reason, never a guess. Nothing of yours goes to that host: the request is a plain `GET`
  with the program's name and version as its user agent, no key, no address, no cookie. The
  two-host list and the reference hosts are not touched: without the switch `check_url` and
  `check_reference_url` refuse that host like any other, and with it on `check_url` still does.
  Its live fills (on with it, switchable off alone) add no host: they are Hyperliquid's own public
  `userFills` subscription of 4 of the traders' addresses by default (up to 8 by the setting `live_max`,
  which warns what that leaves the other programs on your IP address, because the exchange's
  allowance of 10 streamed accounts is shared with them) on the API host the desk already uses
  (`wss://api.hyperliquid.xyz/ws`, a fourth connection while they run), under the same host check as every
  other socket; an address is the only thing that goes with a subscription, never a key or anything of
  yours, and the streams cost no request weight.
  Setup's connection card, the bug-report diagnostics (`top traders: ON (...)`) and `hello.zero_trust`
  (`top_traders`, `top_traders_hosts`) name the host while the switch is on; `state.leaderboard_contacted`
  lists it once it was asked. The header's lock check reports the allow-list as before.
- One opt-in exception, off until you agree in Setup (a dialog lists the hosts and asks first) or
  give `--allow-reference-feeds` on the command line: it opens `stream.binance.com`,
  `data-stream.binance.vision`, `fstream.binance.com`, `ws-feed.exchange.coinbase.com`,
  `stream.bybit.com` and `ws.okx.com` (`wss://` only, public quotes, no key, no order) behind a gate
  of its own ([`endpoints.rs`](../crates/hl-core/src/endpoints.rs),
  `check_reference_url`). The two-host list and its check are not touched: without the option or
  the switch every reference host is refused like any other. The header says `Ref prices on (read-only)`
  while it runs.
- A third opt-in exception: read endpoints, addresses of the info API that you type in yourself (Setup -> Feeds & MCP; a node
  of your own, for example). `https` anywhere, plain `http` only on this machine or a private network, no redirect followed.
  Market reads of your bots go there, with the key you gave that endpoint; the account's reads and every order go to
  Hyperliquid alone. The Test button, when you press it, also asks the endpoint for the state of your public address ([bots.md](bots.md), [`read_endpoints.rs`](../crates/kerf/src/read_endpoints.rs)).
- The server listens on loopback only. A request whose `Host` is not this machine, or whose
  `Origin` is not the desk's own page on its exact port, is refused. The desk's own endpoints and
  its WebSocket also need the session cookie the browser gets from the link KERF opens at start;
  other programs use the automation API and its tokens. The UI is served with a strict
  Content-Security-Policy.
- The builder code is attached in exactly one place ([`builder.rs`](../crates/hl-core/src/builder.rs)),
  and a fee goes with it only on a post-only order of a Passive TWAP or of an order a bot asks KERF to
  fill; other orders carry it at a fee of 0. An emergency close (a Flatten all round, a guard's protective
  close, an exchange stop-loss) goes out without it, so that no close waits on a fee. The other cases
  without a code are in [fees.md](fees.md).
- One signed action is new in 1.1.0: `setReferrer` with the code `KERF`, signed by the agent in Live
  mode only, sent only when you press `Apply Code KERF` (any other code is refused). The
  whale-name list is compiled into the page and never fetched while the desk runs.
- Release binaries are built by [`.github/workflows/release.yml`](../.github/workflows/release.yml) on
  GitHub's runners, with `SHA256SUMS.txt` and signed build-provenance attestations.

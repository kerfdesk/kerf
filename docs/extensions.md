# KERF Local Extensions & Automation API (`kerf.ext.v1`)

Programs on this computer (signal bots, screeners, notifiers, dashboards) can read KERF's state,
start its engines and receive its events over loopback. `kerf.exe` itself still connects to
`api.hyperliquid.xyz` / `api.hyperliquid-testnet.xyz` and nothing else.

Two parts:

- the automation API: REST and a WebSocket event stream under `/api/ext/v1`, described in full in
  [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1);
- extension modules: declarative `*.kerf.json` files (radar rules and presets). Data only.

## Quick start

1. *Setup -> Feeds & MCP -> Local automation API* -> switch the API on. KERF creates two tokens and shows them with
   copy buttons: Read-Only (`kerf-ext-read.token`) and Trade (`kerf-ext.token`), both next to
   `kerf.toml`.
2. Press Test API Connection (see [below](#activity-log-and-test-api-connection)).
3. Ask KERF what it offers:

```sh
export KERF_READ_TOKEN=0123...cdef       # the Read-Only token
curl -s -H "Authorization: Bearer $KERF_READ_TOKEN" http://127.0.0.1:8787/api/ext/v1/capabilities
```

Windows PowerShell 5.1: `curl` there is an alias of `Invoke-WebRequest`, so call `curl.exe`
(shipped with Windows 10 and 11). PowerShell 5.1 also strips the double quotes inside arguments
of native programs, so send JSON bodies from a file:

```powershell
$env:KERF_READ_TOKEN = "<Read-Only token>"
curl.exe -s -H "Authorization: Bearer $env:KERF_READ_TOKEN" http://127.0.0.1:8787/api/ext/v1/capabilities

# a JSON body: write it to a file, then --data-binary "@file"
'{"signal_id": "ps-1", "action": "maker_buy", "coin": "BTC", "size_usd": 12}' | Set-Content -Encoding ascii signal.json
curl.exe -s -H "Authorization: Bearer $env:KERF_TRADE_TOKEN" -H "Content-Type: application/json" --data-binary "@signal.json" http://127.0.0.1:8787/api/ext/v1/signals
```

The port is the desk's `bind` setting (`127.0.0.1:8787` by default).

## A daemon with no window: `kerf run --headless --api`

```sh
kerf run --headless --api --paper        # no window, no browser, the API on for this run
kerf run --headless --api --mcp-server   # the MCP server too
kerf attach                              # open a page on the running desk, signed in
kerf attach --print                      # only print that link
```

`--headless` shows nothing: no window and no browser. While no page is attached the desk builds
nothing for one (no state, book, tape, chart or radar push), so an idle headless desk is the
engine and its market data and little more; a page that attaches gets the whole picture at once.
`--api` switches the automation API on for this run only (kerf.toml is not written, and a page
cannot switch it off), `--mcp-server` does the same for the MCP server. The tokens are made next to
the config if they are not there yet and stay mandatory. The start banner prints where the desk
listens (`--bind`, or `bind` in the config), the mode (Paper or Live), the network and where the
**token files** are - never a token, and not the browser sign-in link either; `kerf attach` finds
that. With the page attached, a bots chip in the top bar (there only while a program has a
task running here, or the API is on in a headless desk) lists the tasks, with their progress and
the program's own id for each, **Pause bots** and **Flatten all**; both are in the command palette.

The ready client for it is [`kerf_client.py`](../examples/extensions/kerf_client.py) (also in
*Setup -> Feeds & MCP -> Python starter client*, copied in one click).

## Security model

| | |
| --- | --- |
| Off by default | `[extensions] enabled = false` in `kerf.toml`; switched on in *Setup -> Feeds & MCP -> Local automation API*. While off, every request answers `404 disabled`, and switching it off closes the open streams. |
| Loopback only | Served by the desk's own listener, which binds to `127.0.0.1`. A request whose `Host` is missing or not this machine (DNS rebinding), or whose `Origin` is not the desk's own page (another local port, `Origin: null` from a sandboxed page or a file), is refused one layer earlier by the desk's local-only check, with a plain-text `403 KERF only accepts local requests`, before the API (and its Activity Log) sees it. |
| CORS deny-all | A request with any `Origin` header (even the desk's own `http://127.0.0.1:8787`) or any `Sec-Fetch-*` header (every browser sends them) answers `403 browser_refused` (JSON), whatever the token. No CORS headers are ever sent. No web page can use this API. |
| Two scoped tokens | 256 random bits each, generated on this machine, kept in their own files next to the config (never in `kerf.toml`), compared in constant time, sent as `Authorization: Bearer <token>` (the scheme is case-insensitive, the token is not). Read-Only: every `GET` and `HEAD` and the stream; any other method answers `403 insufficient_scope`. Trade: everything. *Rotate* replaces either one at once and closes the streams opened with the old one. Missing or unknown: `401 unauthorized`. The token files (like the agent key) are readable by your account only (a protected ACL on Windows, mode 0600 on Linux and macOS). |
| Tokens never in URLs | KERF reads a token only from the `Authorization` header, the WebSocket upgrade included, so it never lands in a URL, a log line or a browser history. |
| Request buckets | Reads (every `GET`, the stream upgrade included) 20 a second with bursts of 40; trading `POST`s 5 a second with bursts of 10. Shared by every caller. Beyond them: `429 rate_limited` with `Retry-After`. |
| Same path as a click | A task from a script becomes the very request a button in the desk sends: the certified fee path (`CertifiedOrderBatch`), the rate guard, the stale-data guard, the HIP-3 Guard's reduce-only mode, `Flatten all`. Nothing in the API bypasses them. |
| Extension cap | Before that, a task's notional is checked against `max_order_usd` (*Max order*, in *Setup -> Feeds & MCP -> Local automation API*): above it, `403 extension_cap`, and nothing reaches the engines. `max_order_usd = "none"` (what a new config says from 1.3.0; an empty field in Setup) is no cap, `0` refuses every sized task. A config file without the line keeps the $5,000 it had before 1.3.0. Manual trading is not affected. A hand-edited value that is not an amount of dollars (`nan`, `inf`, negative) stops KERF at start with an error instead of switching the cap off. |
| Allowed Markets | Optionally, the markets extensions may trade (`allowed_coins`; empty = all): others answer `403 coin_not_allowed`. Reading is never limited by it. While the list is set, a Passive TWAP with `split: true` gets the same answer: a split may trade other deployers' listings of the contract, which the list cannot name ahead of time. |
| Logged | Every task and command appears in the execution log with the owner `ext:<source>` (or `ext`); every request, allowed or refused and why, in the API activity log. |
| No new connections | The API adds no outgoing connection: `kerf.exe` still contacts only the hosts of its allow-list (the two Hyperliquid API hosts, and the read-only reference feeds if you turned them on). A Telegram bot, a tunnel for TradingView, a Discord hook: those connections are your script's, on your computer. |

The desk's own endpoints (`/api/...` outside `/api/ext/v1`, and its WebSocket) are not for scripts:
they need the browser session that `kerf.exe` opens (see [api-spec.md](api-spec.md), section 9).

What it does not protect against: other software running under your own user account. Such a
program can read the token files (and your agent key) anyway. The tokens keep out web pages and
other machines, not malware you run yourself. Give a script the Read-Only token unless it trades,
and never make port 8787 reachable from the network through a public tunnel or a port forward
(expose an adapter instead, as
[`tradingview-local-adapter.py`](../examples/extensions/tradingview-local-adapter.py) does). Your
own SSH local forward to a headless desk (`ssh -L 8787:127.0.0.1:8787 user@server`) is not that:
the port stays on loopback at both ends.

## Answers, errors and limits

A success is `{"ok": true, "data": ...}`. An error is always
`{"ok": false, "error": {"code": "...", "message": "...", "hint": "..."}}` with one of these statuses:

| Status | `code` | When |
| --- | --- | --- |
| 400 | `bad_request` | malformed JSON, an invalid or unknown field, a missing `coin`, an unknown topic or interval, a query string that does not parse (`invalid query string: ...`), a plain `GET` on the stream (`this endpoint is a WebSocket: ...`) |
| 401 | `unauthorized` | no `Authorization: Bearer <token>` header, or an unknown token (with `WWW-Authenticate: Bearer`) |
| 403 | `browser_refused` | an `Origin` or `Sec-Fetch-*` header: a web page |
| 403 | `insufficient_scope` | a `POST` with the Read-Only token |
| 403 | `extension_cap` | the task is worth more than `max_order_usd` |
| 403 | `coin_not_allowed` | the market is not in `allowed_coins`, or a Passive TWAP asked for `split: true` while `allowed_coins` is set |
| 404 | `disabled` | the API is switched off |
| 404 | `not_found` | no such endpoint (any method) |
| 404 | `unknown_market` | no market by that exact name |
| 405 | `method_not_allowed` | a wrong method on a known path: reads are `GET`, commands `POST` |
| 413 | `payload_too_large` | a body larger than 2 MiB |
| 409 | `refused` | the desk refused it, exactly as it would refuse the same click (stale data, HIP-3 Guard, no position, the $10 minimum, an exchange stop that would trigger at once...); `message` is the desk's reason |
| 409 | `signal_id_conflict` | a `signal_id` reused within 10 minutes for a different body |
| 409 | `signal_in_progress` | the first request with this `signal_id` is still running |
| 409 | `desk_changed` | the desk was switched (Paper or Live, the network, the account) while the request was on its way, or it came during the switch; nothing was sent, and a refused close or FLATTEN ALL closed nothing |
| 429 | `rate_limited` | a request bucket ran out (`Retry-After` in seconds), or the desk's own rate guard holds new entries back (no header: retry later) |
| 429 | `too_many_streams` | 16 stream connections are open already |
| 500 | `internal` | a poisoned lock inside KERF (should never happen; restart KERF) |

Every request passes the gate first, a wrong method and an unknown path included, so without a
valid token the answer is `401`, and the Read-Only token gets `403 insufficient_scope` for anything
but `GET` and `HEAD`. A body larger than 2 MiB gets the envelope too (`413 payload_too_large`).
Only one answer comes from outside the API, in plain text: the desk's local-only `403` above. The
body of a refused request (up to 64 KiB, sent with a `Content-Length` or chunked) is read before the
answer, so a script always receives its `401` / `403` / `404` / `429`, never a connection reset.

A new market can hold a request for up to 5 s, until its first prices come. What let the request in is
looked at again right before the order goes out: the token, the switch of the API, Allowed Markets, the
extension cap, Pause bots, Cancel all, and that the desk is still the one the request came to. If any of them
changed meanwhile, the request gets the refusal above and nothing is sent. Closes and cancels are not held by
Pause bots or Cancel all, but they are never carried over to another desk either: a close or a FLATTEN ALL that
comes while the desk is being switched is refused with `desk_changed`. Look at the positions of the desk that is
open now, and send it again if they are the ones to close. Only Cancel all goes through during a switch: it cancels
at the desk that is opened, and its answer then has a `message` with the name of that desk: the engines and orders of
the desk before were not touched, and after a change of the account they go on in the background.

Other limits: at most 16 stream connections; `signal_id`s are remembered for 10 minutes (at most
8,192); every order must be worth at least $10 (Hyperliquid's minimum); a ladder has 2-20 orders;
a Passive TWAP runs for 1 minute to 24 hours in at most 720 slices;
`/candles` returns at most 360 candles; a stream client message larger than 64 KiB closes that
connection.

## Endpoints

Base URL `http://127.0.0.1:8787/api/ext/v1`. Schemas, examples and every status per endpoint:
[`openapi.yaml`](openapi.yaml).

| Method | Path | Token | |
| --- | --- | --- | --- |
| GET | `/capabilities` | Read-Only or Trade | version, network, `exec_mode`, your token's `scope`, limits |
| GET | `/radar?class=all\|hip3\|crypto&min_volume_usd=` | Read-Only or Trade | the live Edge Radar |
| GET | `/state` | Read-Only or Trade | positions, orders, running tasks, connection, account |
| GET | `/markets?coin=&class=&type=perp\|spot\|all` | Read-Only or Trade | tick and lot sizes, leverage, margin mode, fees |
| GET | `/scorecard` | Read-Only or Trade | the session's scorecard (the Scorecard of Desk Health), and `agents`: the Agent Scorecard of every AI agent that proposed orders |
| GET | `/candles?coin=&interval=1m\|5m\|15m\|30m\|1h\|4h\|1d&limit=` | Read-Only or Trade | OHLCV candles |
| WS | `/stream?topics=` | Read-Only or Trade | live events |
| POST | `/intents` | Trade | what a bot wants: a Smart Maker, a chase exit, a scaled ladder or a TWAP, idempotent by `client_id` ([below](#intents-what-a-bot-wants)) |
| GET | `/intents` · `/intents/{id}` | Read-Only or Trade | state, filled size, average price, fees and the engine's last words |
| DELETE | `/intents/{id}` | Trade | cancel an intent |
| POST | `/pause` · `/resume` | Trade | Pause bots / Resume bots (what Cancel all or Flatten all holds is lifted on the desk's page only: `403 person_only`) |
| POST | `/signals` | Trade | one idempotent entry point for strategies |
| POST | `/tasks/twap` | Trade | start a Passive TWAP |
| POST | `/tasks/maker` · `/tasks/ladder` · `/tasks/pair` · `/tasks/guard` | Trade | start an engine directly |
| POST | `/emergency/cancel-all` · `/emergency/flatten-all` | Trade | the header's Cancel all / Flatten all |

Every request may name its script with `X-KERF-Source: <1-32 letters, digits or ._:->` for the
Activity Log.

## Reading

`GET /capabilities`: check `exec_mode` (`paper` or `live`) before you send anything that trades.

```json
{ "ok": true, "data": { "schema": "kerf.ext.v1", "version": "1.3.1", "network": "testnet", "exec_mode": "paper",
  "scope": "read", "modules": ["weekend-dislocation-alert"],
  "events": ["fill", "markout", "toxic_retreat", "guard_trip", "radar_signal", "funding_flip", "alert", "intent", "bots"],
  "limits": { "max_order_usd": 5000.0, "allowed_coins": [], "read_per_s": 20.0, "read_burst": 40.0, "trade_per_s": 5.0,
              "trade_burst": 10.0, "max_streams": 16, "signal_ttl_s": 600 },
  "heartbeat_ms": 15000, "base_url": "http://127.0.0.1:8787/api/ext/v1",
  "intents": ["smart_maker", "chase_exit", "scaled_ladder", "twap"], "paused": false,
  "endpoints": ["GET capabilities", "..."] } }
```

`GET /markets?coin=BTC`: what a bot needs to place orders correctly, from KERF's cache (no
request of yours reaches Hyperliquid). `fees_bps.builder` is the rate KERF's fee has for this
account now, on the maker fills of the intents `smart_maker` and `twap` (an order you place
yourself over the API carries none): 0.5 bps (0.2 on a HIP-3 growth-mode market) at the Standard tier, 0.2 or 0.1 at Pro and
Desk, and 0.0 where the account's referral to the code `KERF` waives it (the order then carries no
`builder` field). The tier follows the account's 14-day volume, read every 10 minutes
([fees.md](fees.md#fees), "Fees"). `tick_size` is the price step at the current price
(Hyperliquid's tick depends on the price level), `lot_size` the size step; `leverage` is the one in
force (`source`: `account`, `paper` or `default`). HIP-3 markets are named `dex:SYMBOL`; an unknown
name answers `404 unknown_market`. `type` picks what is listed: `perp` (the default: validator and
HIP-3 perps), `spot` (the spot pairs, named `@107` with `name` `HYPE/USDC`, `base`, `quote` and
`carry_perp`, the perp a Cash & Carry pairs them with) or `all`.
One entry of `data.markets`:

```json
{ "coin": "BTC", "kind": "perp", "name": "BTC", "base": null, "quote": null, "carry_perp": null, "px_max_decimals": 6,
  "dex": "", "hip3": false, "asset_id": 0, "sz_decimals": 5, "lot_size": "0.00001", "tick_size": "1",
  "min_order_usd": 10.0, "max_leverage": 40, "leverage": { "value": 10, "cross": true, "source": "default" },
  "growth_mode": false, "only_isolated": false, "iso_adl": false, "margin_mode": null, "oi_cap_usd": null,
  "open_interest": 31500.2, "fees_bps": { "taker": 4.5, "maker": 1.5, "builder": 0.5 }, "mark": 98500.0, "oracle": 98480.0,
  "mid": 98501.5, "funding_hourly": 0.0000125, "funding_apr_pct": 10.95, "volume_24h_usd": 2150000000.0,
  "live_book": true, "stale": null }
```

`GET /state`: `positions` (`szi` is a signed decimal string), `orders` (with `owner`:
`engine#<task id>`, `stop#<task id>` (an exchange stop of this session, also one adopted from an
earlier session under a fresh id), `earlier#<task id>` (an order or exchange stop left by an
earlier KERF session and not adopted), `bot#<bot id>` (an order of a bot connected to the desk), `manual` or `external`), `scorecard`, `tasks` (running Smart
Makers, pairs, ladders, guarded markets), `ws`, `stale` (followed markets whose data is stale, with
the reason), `rate_guard` (with `wallet_quota`, the address budget of `userRateLimit`, and
`ip_429`, the HTTP 429 answers to this IP address, counted apart), `orders_certified` and `account` (`mode`, `effective_mode`,
`collateral_usd`, `available_usd`). `tasks` also has `split`, the running Smart Makers split
across deployers as `{"id", "venues"}`, and `passive_twap`, the running Passive TWAPs as
`{"id", "coin", "venues"}`. Finished tasks are not listed: a pair is listed while it is opening,
open or closing, and leaves the list once it is closed, failed or reverted (a Cash & Carry whose
perp hedge was refused for good and that sold its spot back by itself; the desk raises a Critical
alert with the net of the round trip, or, when the spot could not be sold back, the pair fails
with the dollars left unhedged). `guard` (optional) is the HIP-3 Guard: `profile` in force (`null`
for custom thresholds), `weekend_mode` (`off`, `on` or `auto`), `weekend_start` and
`weekend_end` of the weekly window (`"Fri 20:45"`: a weekday and a 24-hour time in UTC; the end
is excluded), `weekend_strict` (Weekend strict is in force by the weekend mode now) and
`next_change_ms` (under `auto`, the next switch in ms since the epoch by the desk's clock).

`GET /radar`: `radar.arbs`, `radar.dislocations`, `radar.funding`, `radar.thin` (up to 40 rows
each, the desk's own rows including `iso` and `oi_flag`), `radar.stats`, and `rule_hits` (markets
matching an extension rule right now).

`GET /scorecard`: the session's scorecard, as the Scorecard of Desk Health shows it, with fee and impact savings, shield retreats, the
notional-weighted +5 s / +30 s markouts, `kerf_fee_usd` and `net_usd`, plus `uptime_ms` and
`fills_journal`. Three fields cover the Passive TWAPs of the session: `twap_usd` is what taking
every slice at its start would have cost for the size they filled (the sweep price on the live
book plus the taker fee; this is what the exchange's own TWAP does), `twap_saved_usd` what the
real fills saved against that, net of every fee, and `twap_saved_bps` the same in bps of
`twap_usd` (`null` until a slice has filled). These savings are already inside the fee and impact
totals; they are not an extra amount.
`agents` (1.2.3) is the Agent Scorecard of the desk's own mode (Paper and Live are never added): `{"mode", "network",
"ranges": {"session", "24h", "7d", "all"}, "notes"}`, each range a card per agent that proposed orders over MCP or
from a strategy in Propose mode: how many were proposed and confirmed, how long decisions took, what executed
(fill ratio, volume, fees, P&L after fees with what is still open marked apart, markouts, slippage) and what a
proposal that was not executed would have been worth. The agents are named as the desk names them (`mcp:<client>`,
`script:<name>`). The fields are read-only data; no route here proposes, confirms or rejects anything.

`GET /candles?coin=BTC&interval=5m&limit=200`: the newest `limit` candles (default 200,
clamped to 1-360), oldest first, as `{t, o, h, l, c, v, n}`; `source` says where they came from:
`live chart` (the desk's chart shows this market and interval, and no candle is missing from it),
`cache` (fetched in the last 15 s) or `candleSnapshot` (one request to Hyperliquid for the last 360
candles, shared by everyone asking meanwhile). Scripts share the desk's Hyperliquid budget, so their
uncached downloads are limited (a burst of 10, then one every 5 s): past that you get an older copy
(`cache (stale)`) or 429 with Retry-After.

## Intents: what a bot wants

`POST /intents` says what to do, not how: the desk's own engine does it, through the path of the
button on the page - the certified fee path with the account's VIP tier (a post-only order
of `smart_maker` or `twap` carries the tier's `builder` rate, or no `builder` field where the tier waives it;
every other order of an intent pays KERF nothing), the rate guard,
the stale-data guard, the HIP-3 Guard, the Tilt Guard, the extension cap, Allowed Markets and the
$10 minimum. Nonces, exchange limits, reconnects and the local book are KERF's.

```json
{ "intent": "smart_maker", "client_id": "grid-bot-btc-1", "coin": "BTC", "side": "buy",
  "size_usd": 250, "anti_snipe": true, "max_slippage_bps": 25, "sl_pct": 1.5, "tp_pct": 3 }
```

| Field | `smart_maker` | `chase_exit` | `scaled_ladder` | `twap` |
| --- | --- | --- | --- | --- |
| `coin`, `client_id` | required | required | required | required |
| `side` (`buy` / `sell`) | required | optional: it must be the way out of the position | required | required |
| `size_usd` or `size` | one of them | none = the whole position; else `fraction` (0-1), `size_usd` or `size` | `size_usd` | one of them |
| `anti_snipe` (the Smart Maker's shield) | yes | no | no | yes |
| `max_slippage_bps` (how far an order may follow the touch; default 50, an exit: as far as it goes) | yes | yes | no | yes |
| `reduce_only` | yes | always | no | no |
| `sl_pct`, `tp_pct` | yes (`tp_pct` needs `sl_pct`) | no | yes (`tp_pct`: from each fill) | yes |
| `offset_ticks`, `slice_usd`, `stealth`, `zero_overfill` | yes | no | no | `offset_ticks` |
| `levels` (2-20, default 6), `range`, `distribution`, `skew` | no | no | yes | no |
| `duration_min` (1-1440), `slices`, `randomize`, `price_guard`, `max_spread_bps` | no | no | no | `duration_min` required |
| `source` | yes | yes | yes | yes |

`range` is `{"start_bps": 10, "end_bps": 80}` (distances from the touch, the default) or
`{"start_px": ..., "end_px": ...}`; `distribution` is `flat`, `linear`, `exponential` or
`front_loaded`.

- A parameter that does not apply is **refused** (`400 unsupported_parameter`), never ignored:
  `max_slippage_bps` on a ladder, `reduce_only: true` on a TWAP, `sl_pct` on an exit. A value that
  is wrong, or a field that exists nowhere, is `400 bad_request` with the field's name; an unknown
  `intent` is `400 unknown_intent`.
- `client_id` makes the intent idempotent like `signal_id`: the same `client_id` with the same
  body is the task it started (`200`, `deduplicated: true`, `first_seen_ms`) - while it works, and
  for ten minutes after it ended; with another body it is `409 client_id_conflict`. An intent the
  desk refused is forgotten, so it can be sent again. The repeat is answered before anything else is
  looked at, also when a chase exit has closed the whole position, the market has left Allowed Markets or
  Pause bots is on. A switch of the desk does not free a `client_id`: the repeat gets the answer the task
  ended with, or `409 desk_changed` when KERF did not see it end. A restart of KERF forgets the ids.
- The refusals are the desk's own, in its words: `403 extension_cap`, `403 coin_not_allowed`,
  `404 unknown_market`, `409 refused` (stale data, the HIP-3 Guard, Tilt Guard, no position to
  exit, under $10), `429 rate_limited`. While Pause bots holds the API: `409 bots_paused`, and
  the `message` ends with why the hold is on. Right after a switch to Live, until the desk has
  read the account's positions and open orders and made its start-up check (usually well under a
  second): `503 starting_up` - send it again; `GET /intents` carries the check as `startup`. A
  request that was admitted before Cancel all, Flatten all or an Anti-Snipe action and reached the
  desk after it: `409 panic_barrier` (nothing was sent; Cancel all and Flatten all also pause
  the bots, so the next intent answers `409 bots_paused` until Resume bots on the desk's page).
- The answer is the intent as `GET /intents/{id}` shows it: `state` (`working`, `paused`, `done`,
  `canceled`, `failed`), `phase` and `reason` (the engine's words), `progress`, `filled_sz`,
  `filled_usd`, `avg_px`, `fees` (`total_usd`, `exchange_usd`, `builder_usd`, fills), `exits` (its
  exchange stop and take-profit fills; for a `chase_exit`, since v1.2.2, its own fills - every one
  of them closes, and its `fill` events say `"exit": true`), `last_words` (the engine's last events). `{id}` is the
  `intent_id` KERF returned (`int-3`) or your `client_id`. A finished intent stays readable for ten
  minutes.
- `DELETE /intents/{id}` cancels what rests; a position it built and its exchange stop stay.

In Live, the order an intent, a signal or a task opens or adds with (a Smart Maker quote, a ladder rung, a TWAP or
iceberg slice, an entry) carries an `expiresAfter` of 30 s of exchange time (`expires_after_s` in `kerf.toml`, 0 turns
it off): Hyperliquid refuses it when it arrives later, and the desk shows `KERF expiry: ...` and does not send it
again (the engine places a new one). Closes, cancels, stops and `flatten_all` never carry one.

### Pause bots

`POST /pause` (the page's Pause bots button is the same): the tasks the API started - intents and
the tasks of `/signals` and `/tasks/*` - stop quoting and pull their resting orders; positions and
exchange stops stay. New intents, and signals and tasks that open something, answer
`409 bots_paused`; cancels, closes, `cancel_all`, `flatten_all` and `POST /emergency/*` are never
held. A scaled ladder cannot be put back once its entries are pulled, so the pause ends it (its
take-profits keep working; place it again after `POST /resume`). The stale-data guard and the
HIP-3 Guard cannot release the hold. The pause shows as `bots.paused` in `GET /state`, as
`paused` in `GET /capabilities`, and as a `bots` event on the stream.

Since v1.2.2 a hold always says why it is on, as `pause` - `{"reason": ..., "text": ...,
"since_ms": ...}`, null while the bots run - in the answer of `POST /pause`, in `GET /intents`,
in `bots.pause` of `GET /state`, in the `bots` event, at the end of the `message` of every
`409 bots_paused`, in the `reason` of each intent it holds, and beside Resume bots on the page.
`reason` is `requested` (the button, or `POST /pause`), `startup_check` (the desk went Live
onto an account that already held a position, a resting order or an exchange stop - compare
them with what you expect, then resume), `kill_switch` (Cancel all or Flatten all was pressed; since 1.2.3 this hold is also put on when the API is off but an AI agent may propose, MCP on and Read-only off, so
that a pressed kill switch holds the proposals the same way)
or `agent_gone` (Hyperliquid no longer accepts the agent wallet). KERF never resumes by itself.
`POST /resume` lifts a hold that was asked for, the start-up check's and `agent_gone`. Since 1.3.0
it does not lift what the kill switch holds: it answers `403 person_only`, the hold and its reason
stay, and a person presses Resume bots on the desk's page. The kill switch is pressed to stop what
trades by itself, so the program that was stopped does not start itself again. A hold that was on
already when Cancel all or Flatten all was pressed keeps its reason and is lifted the same way from
there on: by a person. The API's own `POST /emergency/cancel-all` is that press too.
The start-up check counts only what was on the exchange before this session: an order the
session placed itself is not a find (before v1.2.2 a bot that sent an intent within three seconds
of the switch to Live could be paused over its own order, with no reason given). `/state`'s `bots.tasks` lists
every task of the API, with the same fields as an intent.

## `POST /signals`: one idempotent entry point

A signal becomes one of KERF's tasks, exactly once. Unknown fields are refused (`400`), so a typo
never silently drops a stop.

| Field | Type | Read by | |
| --- | --- | --- | --- |
| `signal_id` | text | every action | required: 1-128 visible ASCII characters (no spaces, no `"` or `\`). Use the alert's own id. |
| `action` | text | - | required: `maker_buy`, `maker_sell`, `passive_twap`, `ladder`, `pair_open`, `close_position`, `cancel_all`, `flatten_all` |
| `coin` | text | all but `cancel_all`, `flatten_all` | the exact market name; leg A for `pair_open` |
| `size_usd` | number > 0 | maker, `passive_twap`, `ladder`, `pair_open` | notional in USD; for `pair_open`, per leg |
| `max_risk_usd` | number > 0 | maker, `passive_twap`, `ladder`, `pair_open` | instead of `size_usd`: the size whose loss at `sl_pct`, fees included, is this many dollars; needs `sl_pct` |
| `sl_pct` | 0 < number < 50 | maker, `passive_twap`, `ladder`, `pair_open` | stop distance from the entry in %: an exchange stop (maker, TWAP, ladder), the spread stop (pair) |
| `tp_pct` | number > 0 | maker, `passive_twap`, `ladder`, `pair_open` | take-profit in %: the exchange stop's TP (maker, TWAP: needs `sl_pct`, without it the signal is refused), one per filled level (ladder), on the spread (pair) |
| `tp_ladder` | list of up to 4 `{"pct" or "px", "share_pct"}` | maker, `passive_twap` | instead of `tp_pct`, with `sl_pct`: take-profit rungs of the exchange stop, each closing `share_pct` % of the position at its level (shares sum to at most 100, the rest stays under the stop); every rung must be at least $10 on the size, or the signal is refused with the rung's value |
| `source` | text | every action | 1-32 letters, digits or `._:-`; shown as `ext:<source>` in the execution log and in the Activity Log |
| `side` | `buy` / `sell` | `ladder`, `passive_twap` | required for a ladder and for a TWAP |
| `duration_min` | number, 1-1440 | `passive_twap` | required: how long the schedule runs, in minutes (1 minute to 24 hours) |
| `slice_interval_s` | number >= 5 | `passive_twap` | length of a slice window in seconds; default: 120 in the mode `carry`, otherwise the duration divided by 20, kept between 15 s and 5 min |
| `randomize` | boolean | `passive_twap` | default `true`: release times move by up to +-20% of a window, slice sizes by up to +-15% |
| `price_guard` | number > 0 | `passive_twap` | Price Guard: the highest price to buy at, or the lowest to sell at |
| `mode` | `carry` / `strict_passive` / `catch_up` | `passive_twap` | default `carry` (two-minute slices; what is left at the end is taken); `strict_passive` never takes; `catch_up` takes what the schedule is behind by with IOC orders, 80% into each window |
| `max_spread_bps` | number, 0.1-1000 | `passive_twap` | Max Spread Guard: a venue whose spread is wider gets no size until it narrows |
| `split` | boolean | `passive_twap` | default `false`; `true` splits the size across deployers and is refused while Allowed Markets is set |
| `orders` | integer | `ladder` | default 6; 2-20, anything else answers `400` |
| `start_bps`, `end_bps` | number | `ladder` | defaults 10 and 80: distances of the nearest and deepest level from the best bid (buy) or ask (sell) |
| `profile` | `flat` / `exponential` / `front_loaded` | `ladder` | default `flat` |
| `leg_b` | text | `pair_open` | required for a pair |
| `direction` | `long` / `short` | `pair_open` | default `long` (long A / short B) |
| `fraction` | 0 < number <= 1 | `close_position` | default 1 (the whole position) |
| `maker` | boolean | `close_position` | default `true` (a reduce-only Smart Maker); `false` closes at market (a reduce-only IOC) |
| `offset_ticks` | integer | maker, `passive_twap`, `pair_open` | default 0 joins the best price; negative steps in front of the queue (never crossing), positive rests deeper; -5 to 20 |
| `slice_usd` | number > 0 | maker, `pair_open` | iceberg: the visible size per order |
| `stealth` | boolean | maker | Stealth Randomization of the iceberg slices (needs `slice_usd`) |
| `zero_overfill` | boolean | maker | default `false`; Strict Zero-Overfill: re-prices by cancel, final status and a new order unless no fill on its way could over-fill (see "Safety and recovery" in [safety-and-recovery.md](safety-and-recovery.md)) |
| `shield` | boolean | maker, `passive_twap`, `pair_open` | the anti-toxic flow shield (on by default) |

"Maker" is `maker_buy` / `maker_sell`. Exactly one of `size_usd` and `max_risk_usd` for the five
sized actions. A field an action does not read is still checked when present.

Idempotency: KERF remembers each accepted `signal_id` for 10 minutes. The same signal again (a
retried webhook) starts nothing and gets the first answer back with `deduplicated: true` and
`first_seen_ms`. The same `signal_id` with a different body answers `409 signal_id_conflict`; a
repeat while the first request still runs answers `409 signal_in_progress`. A refused signal is
forgotten at once, so the same `signal_id` can be sent again once the problem is fixed. "The same
signal" means the same JSON content apart from `signal_id`: key order and whitespace do not matter,
but `12` and `12.0` are different values, so resend the exact body.

Checks, in order: the JSON and its fields (`400`); Allowed Markets (`403 coin_not_allowed`, also
for a `passive_twap` with `split: true` while the list is set, see
[Passive TWAP](#passive-twap)); the extension cap (`403 extension_cap`), at once when the size is
known (`size_usd`; for `pair_open` both legs, 2 x `size_usd`), after the risk sizing for
`max_risk_usd`; then the desk itself, as for the same click (`404 unknown_market`, `409 refused`,
`429 rate_limited`). A market the desk does not follow yet is subscribed first and given up to 5 s
to deliver fresh data before the stale-data guard judges it; after that wait everything a person can change is
looked at once more ([limits](#answers-errors-and-limits)).

```sh
curl -s -H "Authorization: Bearer $KERF_TRADE_TOKEN" -H "Content-Type: application/json" \
  -d '{"signal_id": "tv-BTC-long-2026-11-22T10:00", "action": "maker_buy", "coin": "BTC", "size_usd": 250, "sl_pct": 1.5, "tp_pct": 3, "source": "tv-strategy"}' \
  http://127.0.0.1:8787/api/ext/v1/signals
```

```json
{ "ok": true, "data": { "signal_id": "tv-BTC-long-2026-11-22T10:00", "action": "maker_buy", "status": "accepted",
  "deduplicated": false, "received_ms": 1795341600123, "task_id": 12, "source": "tv-strategy", "result": { "id": 12 } } }
```

The same request again answers the same, with `"deduplicated": true, "first_seen_ms": 1795341600123`.
`task_id` is the engine's id (the task's fills carry `"owner": "engine#12"`), and `null` for a close
at market (`result: {"size": "..."}`), `cancel_all` (`result: {"engines", "orders"}`) and
`flatten_all` (the same plus `pairs_closing`). The execution log shows
`extension API: Smart Maker BUY $250.00 BTC · signal tv-BTC-long-2026-11-22T10:00` with the owner
`ext:tv-strategy`.

More bodies:

```json
{"signal_id": "tv-ETH-short-42", "action": "maker_sell", "coin": "ETH", "max_risk_usd": 20, "sl_pct": 2}
{"signal_id": "tv-BTC-twap-44", "action": "passive_twap", "coin": "BTC", "side": "buy", "size_usd": 2000, "duration_min": 30, "price_guard": 99000}
{"signal_id": "dip-SOL-7", "action": "ladder", "coin": "SOL", "side": "buy", "size_usd": 600, "orders": 6, "start_bps": 10, "end_bps": 80, "profile": "front_loaded", "sl_pct": 3}
{"signal_id": "arb-NVDA-1", "action": "pair_open", "coin": "xyz:NVDA", "leg_b": "km:NVDA", "direction": "long", "size_usd": 500}
{"signal_id": "tv-BTC-exit-43", "action": "close_position", "coin": "BTC", "fraction": 0.5}
{"signal_id": "panic-2026-11-22T10:05", "action": "cancel_all"}
```

## The signed webhook: `POST /api/hook/v1/signals`

For a sender that signs each request with a shared secret instead of holding a bearer token: a
relay on this machine forwarding an alert, a strategy runner. It is off unless the automation
API is on and *Setup -> Feeds & MCP -> Signed webhook* (Advanced) is switched on (`[extensions] webhook =
true`). The desk listens on `127.0.0.1` only: a remote service reaches it through a relay running
on this machine, never through an open port.

- **Body**: the same signal as `POST /signals`, at most 64 KiB. A body without `signal_id` takes
  the `Idempotency-Key` header as its id; both given, they must be equal (`400` otherwise).
- **Headers**: `X-Kerf-Timestamp: <unix time in ms>` and `X-Kerf-Signature: v1=<hex of
  HMAC-SHA256(secret, "<timestamp>.<raw body>")>`; optionally `X-Kerf-Source` for the activity
  log. The secret is a random 256-bit value in `kerf-hook.secret` next to the config (readable by
  your account only), shown and rotated in Setup.
- **Replay window**: the timestamp must be within `webhook_window_s` (default 30, 5-300) of this
  machine's clock and not older than the desk's start (a restart forgets the signatures it has
  seen). A signature accepted once is refused inside the window (`409 replayed`).
- **Idempotency**: the `signal_id` book of `/signals` (10 minutes): a retry with a new timestamp is
  answered from the first execution with `deduplicated: true`, whichever of the two paths it came
  by.
- **Limits**: 2 requests a second, bursts of 5 (`429` with `Retry-After`); then the extension
  cap, Allowed Markets and the desk's guards, as every extension task.

| Status | `code` | Why |
| --- | --- | --- |
| 401 | `signature_missing` | no timestamp or no signature header |
| 401 | `signature_malformed` | the timestamp is not digits, the signature not `v1=` and 64 hex digits |
| 401 | `bad_signature` | the signature is not that of this body, timestamp and secret, or the secret was changed while the request was on its way |
| 401 | `outside_window` | the timestamp is further from this machine's clock than the window |
| 401 | `before_start` | signed before this desk started |
| 409 | `replayed` | this exact signed request was accepted already |
| 409 | `desk_changed` | the desk was switched while the request was on its way; nothing was sent |
| 403 | `browser_refused` | an `Origin` or `Sec-Fetch-*` header: no web page may call it |
| 404 | `disabled` | the webhook or the automation API is off |
| 413 | `payload_too_large` | the body is over 64 KiB |
| 429 | `rate_limited` | over 2 a second (bursts of 5) |

```python
import hashlib, hmac, json, time, urllib.request

secret = open("kerf-hook.secret").read().strip()
body = json.dumps({"signal_id": "relay-42", "action": "maker_buy", "coin": "BTC", "size_usd": 250}).encode()
ts = str(int(time.time() * 1000))
sig = hmac.new(secret.encode(), ts.encode() + b"." + body, hashlib.sha256).hexdigest()
request = urllib.request.Request("http://127.0.0.1:8787/api/hook/v1/signals", data=body, method="POST",
    headers={"Content-Type": "application/json", "X-Kerf-Timestamp": ts, "X-Kerf-Signature": "v1=" + sig})
print(urllib.request.urlopen(request).read().decode())
```

Node's built-in `fetch` sends `Sec-Fetch-Mode: cors` with every request, and a `Sec-Fetch-*` header is refused
here (`403 browser_refused`), as on `/api/ext/v1`: a Node relay sends with `node:http`. Setup shows
copyable curl, Python and Node examples that read the secret from `kerf-hook.secret`.

### News-to-Trade: `POST /api/hook/v1/news`

The same signature, replay window, bucket and body limit, for headlines from a program of your own
(a feed reader, a relay of a news service). Only on a desk started with `--allow-reference-feeds`
(`403 news_off` otherwise). The body is `{"headline", "source"?, "url"?, "coins"?, "id"?}`: up to
300 characters of headline, an `http(s)` url, at most 8 markets the item names, and an `id` the desk
uses to take each item once (`{"duplicate": true}` the second time). The desk keeps the last 100
for the News panel (`Alt + N`) and the rules' `news` trigger; a headline never trades by itself, only a rule you
armed does, within its limits.

`POST /api/extensions/config` takes `{"webhook": true, "webhook_window_s": 30}` (Setup); switching it
on the first time creates the secret, `POST /api/extensions/rotate-hook-secret` replaces it (the
old one stops working at once). `POST /api/extensions/status` answers `webhook`: `{"enabled",
"url", "secret", "secret_file", "window_s", "window_range_s", "per_s", "burst", "body_limit",
"accepted", "refused"}`.

## Tasks and emergency commands

Direct requests for one engine. They are not idempotent: anything a webhook or a strategy may send
twice belongs in `/signals`, the strict and recommended entry point. `/tasks/maker` and
`/tasks/twap` are strict too (an unknown field or an invalid `source` answers `400`);
`/tasks/ladder`, `/tasks/pair` and `/tasks/guard` take the desk's own requests and ignore unknown
fields. The extension cap is checked at once, before the market warm-up, whenever the size is
known: maker and TWAP `usd`, ladder `total_usd` (without `risk_usd`), pair
`usd_per_leg x (1 + beta)`. The answers below are the `data` of the usual envelope.

- `POST /tasks/maker`: `{"coin": "xyz:NVDA", "side": "buy", "usd": 250}` plus, optionally,
  `offset_ticks`, `max_chase_bps` (default 50), `slice_usd`, `stealth`, `reduce_only`, `shield`,
  `zero_overfill` (Strict Zero-Overfill, default `false`),
  `exchange_stop: {"stop_pct": 2.0}` (or `stop_px`, and `tp_pct` or a ladder of up to 4
  take-profit rungs, `"tp_ladder": [{"pct": 1, "share_pct": 50}, {"px": 72000, "share_pct": 50}]`),
  `source`. Answer: `{"id": 15}`.
- `POST /tasks/twap`: `{"coin": "BTC", "side": "buy", "usd": 2000, "duration_min": 30}` starts a
  Passive TWAP. Answer: `{"id": 18, "venues": ["BTC"], "slices": 20, "slice_interval_ms": 90000}`.
  Every field, the refusals and split routing are under [Passive TWAP](#passive-twap).
- `POST /tasks/ladder`: the desk's ladder request, with `coin`, `is_buy`, `profile` (required),
  `orders` (2-20), `start_bps` / `end_bps` (or `start_px` / `end_px`), `skew`, `tp_bps`, and either
  `total_usd` or `risk_usd` with an `exchange_stop` (Max Risk: the grid whose loss at the stop,
  every level filled and fees included, stays within `risk_usd`; with `max_total_usd` also never larger
  than that). The cap applies to the grid's total.
- `POST /tasks/pair`: `leg_a`, `leg_b`, `long_spread`, `usd_per_leg` (required), `beta`,
  `tp_pct`, `sl_pct`, `hedge_slippage_bps`, `offset_ticks`, `max_chase_bps`, `slice_usd`,
  `close_mode` (`taker` / `maker`), `shield_enabled`,
  `funding_guard: {"min_net_apr_pct": 0, "sustain_ms": 900000}`. The cap applies to both legs:
  `usd_per_leg x (1 + beta)`.
- `POST /tasks/guard`: `{"coin": "xyz:NVDA", "on": true, "profile": "weekend_strict"}` watches
  (or stops watching) a market with the HIP-3 Guard, optionally switching to a built-in profile
  (`standard`, `weekend_strict`, `scalp`; your switches are kept). `weekend_strict` sets the weekend
  mode to `on` and keeps your own thresholds underneath; `standard` and `scalp` replace them and end
  the mode `on`, and under `auto` with the window open Weekend strict stays in force until the window
  ends. An unknown market answers
  `404 unknown_market` before any profile is applied or saved. Answer: `{"watched": [...]}`.
- `POST /emergency/cancel-all`: the header's Cancel all. Every engine stops quoting and every
  resting order is canceled; positions stay, and so do the exchange stops that protect them.
  Answer: `{"engines": 2, "orders": 1}`, with a `message` when the desk was being switched meanwhile (see above).
- `POST /emergency/flatten-all`: Flatten all. Cancel all, then close every position with
  reduce-only orders - every position **Hyperliquid shows on the account**, whoever opened it
  and whenever. Answer: the same counts plus `pairs_closing` (`engines` and `orders` count
  what was cancelled, and say nothing of positions), and since v1.2.2 what the run found:
  `state` - `closing` (with `closes`: each position a reduce-only close went out for), `flat`
  (the account was read after the press and holds nothing) or `positions_open` - `account_read`,
  `unread_dexs` and `message` in words. The answer waits up to 4 s for the account to be read
  after the press. When Hyperliquid has not answered by then it is **`503 account_unread`**
  (with the same fields under `data`, `state: "unverified"`): the orders are cancelled and the
  run stays open - it asks again every 2 s, closes what the answer shows, and ends as UNVERIFIED
  after 20 s - but the positions are unknown, so do not take the account for flat. Follow the
  run in `flatten` of `GET /state`. `refused_429` counts the closes Hyperliquid answered with
  HTTP 429 so far (the REST limit of 1200 weight a minute is the IP address's, and your own
  polling of `/info` from the same address spends it): such a close never reached the book,
  its round is not spent, and it is sent again for up to 60 s after the press.

Only `/tasks/maker` and `/tasks/twap` read a `source` field; name the other callers with
`X-KERF-Source`. The cap and Allowed Markets apply to maker, TWAP, ladder and pair tasks, not to
the Guard or the emergency commands, which only the trade bucket limits.

While KERF shuts down (Quit engine, Ctrl+C), every task that could open or add to a position
answers `409 refused` with `KERF is shutting down: nothing new starts`. Risk only comes off: the
emergency commands and the `cancel_all`, `flatten_all` and `close_position` signals still run.

## Passive TWAP

A Passive TWAP works a size over a set time in slices, as a maker. The exchange's own TWAP takes
liquidity with every slice; this one rests post-only orders and takes only what is left at the end. There
are two ways to start one, both with the Trade token: the `passive_twap` action of `/signals`
(idempotent by `signal_id`, the recommended way) and `POST /tasks/twap` (direct, not idempotent).

How it runs:

- The duration is cut into equal windows. At the start of each window one slice is released and
  quoted post-only, the way a Smart Maker quotes. What a slice leaves unfilled is worked together
  with the next slices.
- `"mode": "carry"`, the default: a slice rests one tick inside the spread when there is room, at
  the best price when there is not, and moves with it. When the running time is up, what is left is
  taken with IOC orders (up to ten, each at most 10 bps through the touch), never beyond the Price
  Guard. The Anti-Snipe Shield is on in this mode only if `shield` is `true`.
- `"mode": "catch_up"`, the strict schedule: 80% into each window, what the schedule is behind by is taken with IOC
  orders (up to three, each at most 10 bps through the touch), never beyond the Price Guard.
- `"mode": "strict_passive"`: nothing is ever taken.
- The clock runs only while a venue can work. Stale market data, the HIP-3 Guard, a market beyond
  the Price Guard and a spread above the Max Spread Guard stop it, and the releases with it.
  Nothing is released in a burst afterwards: the schedule ends later.
- It ends when the size is filled or when its running time is up. What could not be taken then, and
  in the mode `strict_passive` all that is unfilled, stays unfilled.
- The total is fixed in contracts at the start (`usd` at the current mid), like a Smart Maker and
  like the exchange's own TWAP. When the price moves, the dollars traded differ from `usd`.

Fields of `POST /tasks/twap`. Unknown fields are refused (`400`).

| Field | Type | |
| --- | --- | --- |
| `coin` | text | required: the exact market name |
| `side` | `buy` / `sell` | required |
| `usd` | number > 0 | required: the total in USD, at least $10 and at most Max Order USD |
| `duration_min` | number, 1-1440 | required: how long the schedule runs, in minutes (1 minute to 24 hours; fractions are allowed). Paused time does not count |
| `slice_interval_s` | number >= 5 | length of a slice window in seconds. Default: 120 in the mode `carry`, otherwise the duration divided by 20, kept between 15 s and 5 min. At most 720 slices; a small size gets fewer and longer ones, because the slices must average at least $12.50 to stay above the exchange's $10 minimum |
| `randomize` | boolean | default `true`: release times move by up to +-20% of a window, slice sizes by up to +-15%; the slices still add up to the total exactly |
| `price_guard` | number > 0 | Price Guard: the highest price to buy at, or the lowest to sell at. Nothing rests or is taken beyond it. Default: no limit |
| `mode` | `carry` / `strict_passive` / `catch_up` | default `carry` |
| `max_spread_bps` | number, 0.1-1000 | Max Spread Guard: a venue whose spread is wider gets no size until it narrows. Default: not checked |
| `split` | boolean | default `false`: see [Split across deployers](#split-across-deployers) |
| `offset_ticks` | integer | default 0 joins the best price, as for a Smart Maker; -5 to 20 |
| `max_chase_bps` | number | default 50: how far an order may follow the market from the mid at the last slice release |
| `shield` | boolean | the anti-toxic flow shield (on by default) |
| `exchange_stop` | object | `{"stop_pct": 2.0}` (or `stop_px`, and `tp_pct` or `tp_ladder`), as for a Smart Maker |
| `source` | text | 1-32 letters, digits or `._:-`; shown as `ext:<source>` in the execution log |

The `passive_twap` signal takes the same settings under the signal's names (see the table of
[`POST /signals`](#post-signals-one-idempotent-entry-point)): `size_usd`, or `max_risk_usd` with
`sl_pct`, instead of `usd`; `sl_pct` and `tp_pct` (or `tp_ladder`) instead of `exchange_stop`. It has no
`max_chase_bps` (50 is used). It needs `coin`, `side`, `duration_min` and a size.

```sh
curl -s -H "Authorization: Bearer $KERF_TRADE_TOKEN" -H "Content-Type: application/json" \
  -d '{"coin": "BTC", "side": "buy", "usd": 2000, "duration_min": 30, "mode": "catch_up", "price_guard": 99000, "source": "my-bot"}' \
  http://127.0.0.1:8787/api/ext/v1/tasks/twap
```

```json
{ "ok": true, "data": { "id": 18, "venues": ["BTC"], "slices": 20, "slice_interval_ms": 90000 } }
```

`slices` and `slice_interval_ms` are what was planned: here 20 windows of 90 s. A signal answers
its usual envelope, with `"task_id": 18` and this object as `result`. The task's fills carry
`"owner": "engine#18"`. While it runs, `GET /state` lists it in `tasks.passive_twap`; what it
saved against taking every slice shows in the three `twap_*` fields of the scorecard.

No endpoint stops a single TWAP. Stop it in the desk, or stop every engine with
`POST /emergency/cancel-all` (or the `cancel_all` signal); exchange stops stay.

What can refuse it:

| Status | `code` | When |
| --- | --- | --- |
| 400 | `bad_request` | an unknown field, a missing `coin`, `side`, `usd` or `duration_min`, an unknown `mode`, an invalid `source`, or a `usd`, `duration_min`, `slice_interval_s`, `price_guard` or `max_spread_bps` that is not a positive number |
| 403 | `insufficient_scope` | the Read-Only token: it reads and streams, it never starts a task |
| 403 | `coin_not_allowed` | `coin` is not in Allowed Markets, or `split: true` while Allowed Markets is set |
| 403 | `extension_cap` | `usd` is above *Max order* (*Setup -> Feeds & MCP -> Local automation API*; no cap by default, `"none"`). Checked at once against `usd`, and once more by the desk against the size after lot rounding |
| 404 | `unknown_market` | no market by that exact name |
| 409 | `refused` | the desk's reasons: a duration outside 1 minute to 24 hours, a slice interval below 5 s, `max_spread_bps` outside 0.1-1,000, a size below $10, stale market data, the HIP-3 Guard's reduce-only mode, an exchange stop that would trigger at once, a split no other deployer can take part in right now |
| 429 | `rate_limited` | the trade bucket (with `Retry-After`), or the desk's rate guard |

The token and the request bucket are checked first, then the fields, Allowed Markets, the split
rule and the cap, and last the desk. A range is the desk's business: `duration_min: 2000` passes
the field check and comes back as `409 refused`, not `400`.

### Split across deployers

`"split": true` splits the size across up to three listings of the same contract by different
HIP-3 deployers, for example `xyz:NVDA` and `io:NVDA`. Listings whose prices are more than 2%
apart count as different contracts and are left out. The shares follow each venue's depth within
10 bps of the mid and its cost; no share starts below $12 and none is left below the exchange's
$10 minimum. There is one budget for all venues: a share moves to another venue only after the
giving venue has confirmed its cut, so together they cannot fill more than the total. A venue that
goes stale, is paused by the guard, leaves the Price Guard or fails hands its unfilled share to the
others. An exchange stop, if asked for, is placed per deployer where a position opened.

While Allowed Markets is set, `split: true` answers `403 coin_not_allowed`. A split may trade
other deployers' listings of the contract, and the list cannot name them ahead of time, so with a
list a script names one market. Leave `split` off, or clear the list.

KERF starts following the other deployers' books when the request arrives. If none of them can
take a share yet (no live book yet, too thin, held by the guard, another unit), the answer is
`409 refused` and nothing is started, not even on the one market: send the request again a few
seconds later, or without `split`. A refused signal is forgotten, so the same `signal_id` can be
used for the retry.

The answer's `venues` lists the markets in use, at most three. Fills on the first carry
`engine#<id>`, on the second `engine#<id + 1>`, on the third `engine#<id + 2>`; their exchange
stops are `stop#` with the same numbers. Only a Passive TWAP can be split from a script; a split
Smart Maker is started in the desk and shows in `tasks.split`.

The Passive TWAP has run with real orders on Hyperliquid Testnet (two slices, the catch-up IOC
landing exactly on the target) and in paper mode on mainnet data; split routing has run in paper
mode and in tests only. Neither has traded with real funds on mainnet (see "What is and is not
verified" in [verification.md](verification.md#what-is-and-is-not-verified)).

## The event stream: `WS /api/ext/v1/stream?topics=fill,markout`

A WebSocket on the same port. The token goes in the `Authorization` header of the upgrade request
(browsers cannot set it, one more reason they never get in); the Read-Only token is enough.
`topics` is a comma-separated subset of `fill`, `markout`, `toxic_retreat`, `guard_trip`,
`radar_signal`, `funding_flip`, `alert`, `intent`, `bots` (default: all; the older name `events` still works). An unknown
topic answers `400`, a 17th connection `429 too_many_streams`, both before the upgrade. Any
WebSocket client that can set a header works, for example
`websocat -H "Authorization: Bearer $KERF_READ_TOKEN" "ws://127.0.0.1:8787/api/ext/v1/stream?topics=fill,markout"`.

1. The first message is `{"type": "hello", "schema", "network", "exec_mode", "events", "topics", "heartbeat_ms": 15000}`.
2. Then one text message per event: `{"type": <topic>, "t_ms": ..., "data": {...}}`.
3. Session: when KERF's engine restarts while you stay connected (the network, the mode or the
   account is switched in the desk), KERF sends `{"type": "session", "t_ms", "data": {"network",
   "exec_mode"}}`. A desk that was in paper mode may now be live: check before acting on what follows.
4. Heartbeat: every 15 s KERF sends a WebSocket ping frame (payload `kerf`; answer with a pong
   carrying the same payload, as any standard client does) and a JSON
   `{"type": "heartbeat", "t_ms", "clients"}`. Nothing for much longer than 15 s: reconnect.
5. Ping / pong: send the text `ping` or `{"type": "ping"}`; KERF answers `{"type": "pong", "t_ms"}`.
   Other client messages are ignored; one larger than 64 KiB closes the connection.
6. Slow clients: KERF never waits for a client. Events pass through a ring of 1,024 messages; a
   client that reads too slowly skips the oldest and receives `{"type": "lagged", "skipped": N, ...}`,
   where N counts every skipped event, including those of topics this connection filters out.
   There is at most one such note a second, N being the total since the previous one. A client
   that cannot take a message for 10 s is disconnected.
7. Revoked: rotating the token a stream was opened with, or switching the API off, closes that
   stream at once with close code `1008`; it is not only new requests that are refused.

`hello`, `session`, `heartbeat`, `pong` and `lagged` are control messages: they come whatever
`topics` says.

| `type` | `data` |
| --- | --- |
| `fill` | `coin`, `side` (`BUY` / `SELL`), `px`, `sz`, `notional`, `liquidity` (`maker` / `taker`), `fee` (`null` when unknown), `owner` (`engine#<task id>`, `stop#<task id>` (also an earlier session's stop this session adopted), `earlier#<task id>` for an order of an earlier KERF session not adopted, `bot#<bot id>` for a fill of a bot connected to the desk, `manual`, `external`), `trade_id`. Every fill of the account |
| `markout` | `id` (the fill's `trade_id`), `coin`, `is_buy`, `horizon_s` (5 or 30), `fill_px`, `mid_after`, `bps`, `usd`, `notional`. Positive is a good entry, negative is adverse selection |
| `toxic_retreat` | `owner` (`chase#<task id>`, `pair#<task id>`, `split#<task id>` or `twap#<task id>`), `coin`, `text`. The anti-toxic shield stepped back |
| `guard_trip` | `coin`, `message`, `drill`. A critical HIP-3 Guard alert (including `DEPLOYER ORACLE ANOMALY`) |
| `radar_signal` | `module`, `rule`, `label`, `coin`, `level`, `sound`, `since_ms`, `summary`. An extension rule started matching |
| `funding_flip` | `owner`, `coin`, `text`. A pair unwound by its Funding-Flip Auto-Exit |
| `alert` | `level` (`info` / `critical`), `coin` (empty for the desk as a whole), `name` (a spot pair by its name), `message`. Every alert of the desk's alert list, as it appears there (the native window shows the critical ones as system notifications) |
| `intent` | `event` (`accepted`, `working`, `paused`, `fill`, `done`, `refused`), `intent_id`, `client_id`, `intent`, `task_id`, `coin`, `side`, and per event: `fill` - `px`, `sz`, `notional`, `liquidity`, `exit`, `fee`, `builder_fee`, the running `filled_sz` and `avg_px`, `trade_id`; `done` - `state` (`done`, `canceled`, `failed`), `reason`, `filled_sz`, `filled_usd`, `avg_px`, `fees`; `refused` (no `task_id`) - `code` and `reason`, in words. State changes are published within a second; fills at once |
| `bots` | `paused`, `held` (tasks held), `pulled_ladders`. Pause bots or Resume bots happened |

```json
{ "type": "markout", "t_ms": 1795341606240,
  "data": { "id": 912000044, "coin": "BTC", "is_buy": false, "horizon_s": 5, "fill_px": 98512.0, "mid_after": 98480.5, "bps": 3.2, "usd": 0.0038, "notional": 11.82 } }
```

## Activity Log and Test API Connection

*Setup -> Feeds & MCP -> Local automation API* shows the API activity log: the last 20 requests, newest first, with
time, method, path, source (`X-KERF-Source`, or a signal's `source`), the token's scope, the status
and, for anything but a plain success, the reason (`unauthorized: missing or unknown token`,
`extension_cap: ...`, `deduplicated: signal_id ... was executed 4 s ago`). Requests refused by the
local-only check never reach it.

Test API Connection runs inside KERF through the desk's real router (the Host check, the gate,
the handlers) without opening a socket, so `kerf.exe` still connects to nothing but Hyperliquid.
It checks: the gateway and `GET /capabilities` with the Read-Only token; that the Read-Only token
reads (`GET /state`); that it cannot trade (`POST /signals` answers `403 insufficient_scope` and
nothing runs); that the Trade token has the `trade` scope; that no token gets `401`; and that a
request with an `Origin` header gets `403`. It also shows LISTENING / OFF, the address, the open
stream connections and the extension modules loaded. Its requests appear in the Activity Log with
the source `self-test`.

## Examples

[`kerf_client.py`](../examples/extensions/kerf_client.py) is the one to start from: about 60 lines of
standard-library Python that read the Trade token file (`KERF_TOKEN_FILE`, else the per-user
folder's `kerf-ext.token`), place a `smart_maker` intent in Paper, poll it, cancel it, and call
`pause`, `resume` and `flatten`; the event stream is a separate optional part at the end of the
file (`python kerf_client.py stream`). It talks to `KERF_URL` (default `http://127.0.0.1:8787/api/ext/v1`, as the other examples read it).

The four older scripts are standard-library Python (3.8 or newer) too, read their tokens from
environment variables, and default to `KERF_URL=http://127.0.0.1:8787/api/ext/v1`.

- [`python-signal-bridge.py`](../examples/extensions/python-signal-bridge.py): a read tour with the
  Read-Only token (`KERF_READ_TOKEN`): capabilities, one market's tick / lot / leverage, radar top
  rows, scorecard, candles (`--coin`, `--class`, `--top`, `--interval`, `--candles`). `--listen
  [--topics ...]` streams events forever with reconnect and backoff. `--demo [COIN]`, Paper mode
  only, sends one $12 `maker_sell` signal with the Trade token (`KERF_TRADE_TOKEN`, or the older
  `KERF_TOKEN`), sends the identical request again and shows KERF answering `deduplicated: true`,
  then prints the fill and its +5 s / +30 s markouts from the stream (`--timeout`,
  `--i-know-this-is-live`). Its small WebSocket client is complete enough to reuse.
- [`python-passive-twap.py`](../examples/extensions/python-passive-twap.py): starts one Passive
  TWAP with the Trade token (`KERF_TRADE_TOKEN`) and watches it. It checks `GET /capabilities`
  first (Paper mode unless `--i-know-this-is-live`, and that this KERF lists `POST tasks/twap`),
  sends one `passive_twap` signal (`--coin`, `--side`, `--usd`, `--minutes`, `--mode`,
  `--price-guard`, `--split`; `--signal-id` to repeat a signal safely) or, with `--task`, calls
  `POST /tasks/twap`, prints the answer, then reads `GET /state` a few times (`--polls`,
  `--every`) and prints the TWAP's entry in `tasks.passive_twap` with the scorecard's `twap_*`
  numbers. A `403` or `429` is printed with its code, KERF's hint and what to change. Run for
  v1.0.0 against a desk in paper mode on mainnet data: the signal was accepted, the TWAP worked
  its slices and showed in `tasks.passive_twap`, and the same command with the same
  `--signal-id` answered `deduplicated: true` without starting a second TWAP.
- [`telegram-alert-forwarder.py`](../examples/extensions/telegram-alert-forwarder.py): reads the
  stream with the Read-Only token and posts short messages (fills, markouts tagged good / ADVERSE,
  guard trips, funding flips, session switches, lag warnings) to Telegram (`TELEGRAM_BOT_TOKEN`,
  `TELEGRAM_CHAT_ID`), batching bursts to stay within Telegram's rate limit. `--dry-run` prints
  instead. KERF itself never contacts Telegram; the script does, from your computer.
- [`tradingview-local-adapter.py`](../examples/extensions/tradingview-local-adapter.py): a webhook
  receiver on `127.0.0.1:9898` that turns TradingView alerts into `/signals` with the Trade token:
  shared secret (`KERF_TV_SECRET`, constant-time check), 16 KB limit, a local rate limit, and the
  alert's `id` as `signal_id`, so KERF's idempotency absorbs TradingView's retries. Expose it with
  Cloudflare Tunnel or ngrok: the tunnel reaches the adapter, never KERF. `--self-test` checks the
  whole path against KERF in Paper mode.
- [`weekend-dislocation-alert.kerf.json`](../examples/extensions/weekend-dislocation-alert.kerf.json):
  an extension module with two radar rules and one preset of each kind.

## Extension modules (`*.kerf.json`)

Put them in `extensions/` next to `kerf.exe` (or next to `kerf.toml`, if that is elsewhere) and
press *Reload* in *Setup -> Feeds & MCP -> Local automation API*, where each module can be switched on and off (the
choice is saved in `[extensions] disabled`). A broken file is listed with its error and skipped.
Limits: 64 files, 256 KiB each, 32 rules per module, 8 conditions per rule, 50 presets per kind.

```json
{
  "kerf_extension": 1,
  "id": "weekend-dislocation-alert",
  "name": "Weekend dislocation alert",
  "description": "...",
  "radar_rules": [ ... ],
  "presets": { "pairs": [ ... ], "ladders": [ ... ], "guard_profiles": [ ... ] }
}
```

Keys starting with `$` (for example `"$comment"`) are ignored, so a module can carry its own notes.

### Radar rules

```json
{ "id": "hip3-dislocation", "label": "HIP-3 |mark - oracle| > 35 bps", "level": "warn", "sound": true, "cooldown_s": 600,
  "when": [ { "field": "hip3", "op": "eq", "value": true },
            { "field": "dislocation_bps", "op": "abs_gt", "value": 35 },
            { "field": "volume_usd", "op": "gt", "value": 2000000 } ] }
```

Evaluated once a second over every market the radar scans; every condition must hold. A market
that starts matching gets a flag in the Edge Radar, raises an alert (audible with `"sound": true`)
and is published as a `radar_signal` event. While it keeps matching it is not signaled again, and
a new episode within `cooldown_s` (default 300, at most 604800 = 7 days) only re-highlights it.

| Field | Type | |
| --- | --- | --- |
| `coin`, `dex` | text | `eq`, `ne`, `in` |
| `hip3`, `growth_mode`, `iso` | true / false | `eq`, `ne`; `iso`: isolated margin only (ISO · ADL) |
| `mark`, `oracle`, `mid` | number | price |
| `dislocation_bps`, `abs_dislocation_bps` | number | mark vs oracle, bps |
| `funding_apr_pct` | number | hourly funding x 24 x 365, % |
| `volume_usd`, `oi_usd` | number | 24 h notional volume, open interest x mark |
| `spread_bps` | number | live top-of-book spread (missing until the market has a live book) |
| `oi_flag` | text | `"CAP"`, `"OI STRESS"` or `""` |

Numeric operators: `gt`, `gte`, `lt`, `lte`, `eq`, `ne`, `abs_gt`, `abs_lt`. A condition on a value
the radar does not have yet is false.

### Presets

Presets show up in the preset lists of their screens, marked with ⊕:

- `pairs`: `{ "name", "leg_a", "leg_b", "long_spread", "usd_per_leg", "beta" }` for Pairs / Spread;
- `ladders`: `{ "name", "is_buy", "orders", "start_bps", "end_bps", "profile", "skew", "total_usd" | "risk_usd", "tp_bps" }` for Scaled Ladder;
- `guard_profiles`: `{ "name", "config": { ...any Guard thresholds... } }` for HIP-3 Guard (the
  user's auto-cancel and protective-mode switches are kept; unknown keys are refused when loading).

## Upgrading from 1.2.2

Nothing to change in existing scripts: 1.2.3 only adds to `kerf.ext.v1`.

- `GET /scorecard` has one more field, `agents` (the Agent Scorecard, above). A client that rejects unknown fields has
  to learn it.
- In Live the orders that open or add carry `expiresAfter` (30 s); a late order is refused with `KERF expiry`. Set
  `expires_after_s = 0` in `kerf.toml` to turn it off.
- A margin estimate in Live counts at the leverage the exchange named for the account on that market; until it is read the
  answer says `leverage unread` instead of counting 10x, and the size from a share of the free margin is not offered.
  A size you give, or one from a dollar risk, is never held up by it.
- An order with a price or a size of zero is refused before it is signed, in every mode.

## Upgrading from 1.0.0

Nothing to change in existing scripts: 1.1.0 only adds to `kerf.ext.v1`.

- New endpoints: `POST /intents`, `GET /intents`, `GET /intents/{id}`, `DELETE /intents/{id}`,
  `POST /pause` and `POST /resume` (Pause bots), described above and in
  [`openapi.yaml`](openapi.yaml). `/signals` and `/tasks/*` are unchanged, but while Pause bots
  holds the API a signal or task that opens something answers `409 bots_paused`.
- `GET /capabilities` has two more fields, `intents` (the four intents) and `paused`, and lists the
  new endpoints under `endpoints`; `events` has two more topics, `intent` and `bots`, which the
  stream sends (and lists in its `hello`) unless `topics` leaves them out. `GET /state` has `bots`
  (`paused`, `held` and `tasks`). A client that rejects unknown fields has to learn them.
- `GET /markets`' `fees_bps.builder`, and the builder part of every fill, follow the account's VIP
  tier now (0.5, 0.2, 0.1 or 0.0 bps); in 1.0.0 it was 0.5, or 0.2 on a growth-mode market.
- `kerf run --headless --api` runs the desk with no window and the API on for that run only;
  `--mcp-server` does the same for the MCP server (see
  [above](#a-daemon-with-no-window-kerf-run---headless---api)).

## Upgrading from rc.5

Nothing to change in existing scripts: 1.0.0 only adds to `kerf.ext.v1`.

- `GET /markets` without `type` lists perps (validator and HIP-3) as before; `type=spot` lists the
  spot pairs the desk now trades and `type=all` both. Every entry has six more fields (`kind`,
  `name`, `base`, `quote`, `carry_perp`, `px_max_decimals`): a client that rejects unknown
  fields has to learn them. A Smart Maker task on a spot coin (`@107`) is accepted and runs under
  the desk's spot rules (no reduce-only, no exchange stop, no split, a sell never larger than the
  free tokens); anything else answers `409 refused` with the reason.
- `Flatten all` (`POST /signals` with `flatten_all`, `POST /emergency/flatten-all`) also sells
  the spot leg of a Cash & Carry pair.

## Upgrading from rc.4

Nothing to change in existing scripts: rc.5 only adds to `kerf.ext.v1`.

- New: `POST /tasks/twap` and the `passive_twap` action of `/signals`, with the fields
  `duration_min`, `slice_interval_s`, `randomize`, `price_guard`, `mode`, `max_spread_bps` and
  `split`.
- `GET /state`: `tasks` has two more lists, `split` and `passive_twap`. `GET /scorecard` (and the
  scorecard inside `/state`): three more fields, `twap_saved_usd`, `twap_saved_bps`, `twap_usd`.
  A client that rejects unknown fields has to learn them.
- `toxic_retreat` events can carry the owners `split#<task id>` and `twap#<task id>`, and the
  fills of a split task carry one `engine#` number per venue.
- `GET /capabilities` lists `POST tasks/twap` under `endpoints`: a script can check for it before
  it sends a TWAP to an older KERF.

## Upgrading from rc.3

- Two tokens: the Trade token keeps rc.3's file (`kerf-ext.token`), so existing scripts keep
  working; give read-only tools the new Read-Only token. An install that had the API switched on
  gets its Read-Only token created at start (the Trade token is kept).
- Errors are now always `{"ok": false, "error": {"code", "message", "hint"}}` (rc.3:
  `"error": "<code>"` plus `"message"`), the desk's refusals answer `409 refused` (rc.3: `422`) and
  a wrong method answers `405 method_not_allowed`.
- New: `/signals`, `/markets`, `/scorecard`, `/candles`, the stream's `topics` parameter (`events`
  still works), the `session` message, the heartbeat and ping / pong, request buckets, Allowed
  Markets, the Activity Log.

## Versioning

Everything above is `kerf.ext.v1`. Fields may be added within v1; a change that breaks clients
gets a new prefix (`/api/ext/v2`) and the old one keeps working for at least one release.

# Extensions & API

Off until you switch it on in *Setup* -> Feeds & MCP -> Local automation API. That panel shows the server status
(`OFF` / `LISTENING 127.0.0.1:8787`), the Read-Only and Trade tokens (masked, with Copy and
Rotate), Max Order USD (no cap by default, `"none"`), Allowed Markets (empty = all), Test API Connection
(the gateway, both tokens, the scopes and the browser lock, checked through the real request path
in-process), copy-paste cURL / Python / Signal JSON snippets, the Webhook switch with its secret,
replay window and cURL / Python / Node examples, and the API activity log of the last 20
requests: time, method, path, source, status and the reason for every refusal.

```
GET  /api/ext/v1/capabilities        schema, version, network, paper/live, scope, limits, modules
GET  /api/ext/v1/radar               all four Edge Radar categories + extension rule hits
GET  /api/ext/v1/state               positions, orders, the session's scorecard, WS / rate-guard state
GET  /api/ext/v1/markets             tick / lot size, leverage, growth mode, ISO · ADL, fees, OI cap
GET  /api/ext/v1/scorecard           the session's scorecard (Desk Health's Scorecard), and `agents`: the Agent Scorecard
GET  /api/ext/v1/candles             candles from the desk's cache (one candleSnapshot at most)
POST /api/ext/v1/signals             one idempotent entry point: maker_buy|maker_sell|passive_twap|
                                     ladder|pair_open|close_position|cancel_all|flatten_all
POST /api/ext/v1/tasks/maker|twap|ladder|pair|guard KERF's own engines, validated
POST /api/ext/v1/intents             what a bot wants: smart_maker|chase_exit|scaled_ladder|twap,
                                     idempotent by client_id
GET  /api/ext/v1/intents[/{id}]      state, fills, fees and the engine's last words (DELETE cancels)
POST /api/ext/v1/pause|resume        Pause bots / Resume bots (after Cancel all or Flatten all: Resume bots on
                                     the desk's page only, 403 person_only)
POST /api/ext/v1/emergency/cancel-all|flatten-all
WS   /api/ext/v1/stream              ?topics=fill,markout,toxic_retreat,guard_trip,radar_signal,
                                     funding_flip,alert,intent,bots
POST /api/hook/v1/signals            the signed webhook: the body of /signals, HMAC-SHA256 header
```

- Two scopes. The Read-Only token reads and streams; any `POST` with it answers
  `403 insufficient_scope`, so it is safe to give to dashboards and notifiers. The Trade token
  trades, within the extension cap, Allowed Markets, the request buckets and every desk guard.
- Intents and Pause bots (1.1.0). `POST /intents` says what a bot wants, not how, and the desk's
  own engine does it through the path of the button on the page, with the account's VIP tier, the
  rate guard, the stale-data guard, the HIP-3 Guard, the Tilt Guard and the extension cap. A
  parameter that does not apply to the intent is refused, never ignored; a `client_id` makes it
  idempotent (`409 client_id_conflict` for another body), also after a switch of the desk. `POST /pause` is the `Pause bots` button of
  the page: the API's tasks stop quoting and pull their resting orders, new ones answer
  `409 bots_paused`, and cancels, closes and Flatten all are never held. `kerf run --headless --api`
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
  [docs/extensions.md](extensions.md#the-signed-webhook-post-apihookv1signals).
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

[`docs/extensions.md`](extensions.md) is the guide and [`docs/openapi.yaml`](openapi.yaml)
the OpenAPI 3.1 description (you can generate a client from it). The examples need nothing but the
Python standard library: [`kerf_client.py`](../examples/extensions/kerf_client.py) (about 60 lines:
place a `smart_maker` intent in Paper, poll it, cancel it, pause, resume, flatten; the stream is an
optional part at the end),
[`python-signal-bridge.py`](../examples/extensions/python-signal-bridge.py)
(reads, signals, the stream), [`python-passive-twap.py`](../examples/extensions/python-passive-twap.py)
(starts one Passive TWAP and watches it in `GET /state`; run against a paper desk for v1.0.0),
[`telegram-alert-forwarder.py`](../examples/extensions/telegram-alert-forwarder.py)
(fills, markouts, guard trips and funding flips to Telegram, with the Read-Only token; the script
talks to Telegram, KERF does not) and [`tradingview-local-adapter.py`](../examples/extensions/tradingview-local-adapter.py)
(a local webhook receiver: shared secret, stable `signal_id`s, `--self-test`).

See also: [`docs/api-spec.md`](api-spec.md) (what was checked about the Hyperliquid API, and the desk's own
local API) and [`docs/kerf-script.md`](kerf-script.md) (the language of the scripts and strategies that run in the
desk). The index of all documents is [`docs/README.md`](README.md).

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

// The reference of the local API and of the MCP server, as data: the Docs page renders it (src/docs/sections/Api.tsx) and its filter
// searches it. Every route, field, token file and tool name here was checked against the code of the release named in src/config.ts.

export interface RouteDoc {
  method: "GET" | "POST" | "WS" | "DELETE";
  path: string;
  /** which token it needs: none (the page's own session), read (Read-Only) or trade */
  auth: "session" | "read" | "trade" | "mcp" | "hmac";
  /** the request body or query, as one line of JSON-like text ("" when none) */
  body: string;
  what: string;
}

export interface RouteGroup {
  id: string;
  title: string;
  /** one or two sentences: what this group is for and who may call it */
  lead: string;
  routes: RouteDoc[];
}

export interface ApiExample {
  id: string;
  title: string;
  lang: "sh" | "python";
  code: string;
  /** what the example does and what it prints, one or two sentences */
  note: string;
}

export interface McpToolDoc {
  name: string;
  what: string;
}

export interface McpDoc {
  /** what MCP is, in one sentence, then what the server may and may not do */
  lead: string[];
  /** switch it on and connect a client, in order */
  steps: { text: string; code?: string; lang?: "sh" | "json" | "text" }[];
  tools: McpToolDoc[];
}

/** The security model of the local API: one short fact per line. */
export const SECURITY_MODEL: { title: string; text: string }[] = [
  {
    title: "Off by default",
    text: "`[extensions] enabled = false` in `kerf.toml`. Switch it on with `Local automation API` in `Setup -> Feeds & MCP`, or start with `--api` for one run. While it is off every request answers `404 disabled`.",
  },
  {
    title: "Loopback only",
    text: "The desk binds `127.0.0.1` and refuses to start on any other address. A request whose `Host` is missing or not this machine, or whose `Origin` is not the desk's own page, gets a plain-text `403 KERF only accepts local requests`.",
  },
  {
    title: "Two scoped tokens",
    text: "Read-Only in `kerf-ext-read.token` and Trade in `kerf-ext.token`, next to `kerf.toml`. Each is 256 random bits made on this machine, kept out of `kerf.toml`, compared in constant time and readable by your account only. Read-Only may send `GET` and `HEAD` and open the stream. Any other method with it answers `403 insufficient_scope`.",
  },
  {
    title: "Tokens only in the header",
    text: "A token is read only from the `Authorization: Bearer <token>` header, also on the WebSocket upgrade. It never lands in a URL, a log line or a browser history. A missing or unknown token answers `401 unauthorized`.",
  },
  {
    title: "Browser requests refused",
    text: "A request with an `Origin` header or any `Sec-Fetch-*` header answers `403 browser_refused`, whatever the token. No CORS headers are ever sent. No web page can use this API.",
  },
  {
    title: "Rate buckets and limits",
    text: "Reads (every `GET`, the stream upgrade included): 20 a second with bursts of 40. Trading `POST`s: 5 a second with bursts of 10. Shared by every caller. Beyond them: `429 rate_limited` with `Retry-After`. At most 16 stream connections. A body larger than 2 MiB answers `413 payload_too_large`.",
  },
  {
    title: "Same path as a click",
    text: "A task from a script becomes the request a button sends: the same fee path, the rate guard, the stale-data guard, the HIP-3 Guard, the Tilt Guard and the $10 minimum. Nothing in the API bypasses them. The desk's refusal comes back as `409 refused` with its own reason.",
  },
  {
    title: "Extension cap and allowed markets",
    text: "A task's notional is checked against `max_order_usd` (`\"none\"` by default: no cap; a number sets one and 0 refuses every sized task; `Max order` in the same Setup block) before anything reaches the engines. Above it: `403 extension_cap`. `Allowed markets` (`allowed_coins`, empty means all) limits what scripts may trade: others answer `403 coin_not_allowed`. Reading is never limited. Manual trading is not affected.",
  },
  {
    title: "Everything is logged",
    text: "Every task and command appears in the execution log with the owner `ext:<source>`. Every request, allowed or refused and why, appears in the API activity log in Setup (the last 20). A script may name itself with the `X-KERF-Source` header.",
  },
  {
    title: "No new connections",
    text: "The API adds no outgoing connection. A Telegram bot, a tunnel for TradingView or a Discord hook is your script's own connection, made from your computer.",
  },
  {
    title: "Signed webhook",
    text: "A sender that cannot hold a bearer token signs each request with HMAC-SHA256 and the secret in `kerf-hook.secret`. The timestamp must be within `webhook_window_s` of this machine's clock (30 s by default, 5 to 300). A signature accepted once is refused again (`409 replayed`). It is off until the API and `Enable Signed Webhook` are on.",
  },
  {
    title: "What it does not protect against",
    text: "Other software running under your own user account can read the token files and your agent key. The tokens keep out web pages and other machines, not malware you run yourself. Give a script the Read-Only token unless it trades. Never make port 8787 reachable from the network with a public tunnel or a port forward. An SSH local forward to a headless desk, `ssh -L 8787:127.0.0.1:8787 user@server`, is fine: the port stays on loopback at both ends.",
  },
];

export const ROUTE_GROUPS: RouteGroup[] = [
  {
    id: "state",
    title: "Capabilities and state",
    lead: "Read first. Every route here is a GET and takes the Read-Only or the Trade token. `capabilities` gives the version, the network and `exec_mode` (`paper` or `live`): check it before you send anything that trades.",
    routes: [
      {
        method: "GET",
        path: "/api/ext/v1/capabilities",
        auth: "read",
        body: "",
        what: "Version, network, `exec_mode`, the scope of your token, limits, stream topics, intent names, the `paused` flag and the list of endpoints.",
      },
      {
        method: "GET",
        path: "/api/ext/v1/state",
        auth: "read",
        body: "",
        what: "Positions, orders with their owner, running tasks, connection, rate guard and account.",
      },
      {
        method: "GET",
        path: "/api/ext/v1/scorecard",
        auth: "read",
        body: "",
        what: "The session's scorecard (the Scorecard of Desk Health): fee and impact savings, shield retreats, markouts, KERF's fee and the net.",
      },
      {
        method: "GET",
        path: "/api/ext/v1/radar",
        auth: "read",
        body: "?class=all|hip3|crypto&min_volume_usd=",
        what: "The live Edge Radar: arbitrage, dislocation, funding and thin-book rows, and the markets that match an extension rule.",
      },
    ],
  },
  {
    id: "market-data",
    title: "Market data",
    lead: "Served from the desk's own cache or its chart, so a script makes no Hyperliquid request of its own. An uncached candle download shares the desk's budget and is limited.",
    routes: [
      {
        method: "GET",
        path: "/api/ext/v1/markets",
        auth: "read",
        body: "?coin=BTC&class=all|hip3|crypto&type=perp|spot|all",
        what: "Tick and lot sizes, margin settings, fees (`fees_bps.builder` is KERF's rate for this account now), mark, oracle, funding and open interest. HIP-3 markets are named `dex:SYMBOL`. An unknown name answers `404 unknown_market`.",
      },
      {
        method: "GET",
        path: "/api/ext/v1/candles",
        auth: "read",
        body: "?coin=BTC&interval=1m|5m|15m|30m|1h|4h|1d&limit=200",
        what: "OHLCV candles as `{t, o, h, l, c, v, n}`, oldest first. `limit` is clamped to 1-360 (default 200), the interval defaults to `1m`. `source` says where they came from.",
      },
    ],
  },
  {
    id: "tasks-intents",
    title: "Tasks and intents",
    lead: "What a bot wants done. Reads take either token, everything else the Trade token. An intent says what to do and the desk's own engine does it. The `/tasks` routes start one engine directly and are not idempotent.",
    routes: [
      {
        method: "POST",
        path: "/api/ext/v1/intents",
        auth: "trade",
        body: '{"intent": "smart_maker|chase_exit|scaled_ladder|twap", "client_id", "coin", "side": "buy|sell", "size_usd" or "size", "source", plus the fields of that intent}',
        what: "Start an engine from an intent. Idempotent by `client_id` for 10 minutes. A field that does not apply is refused with `400 unsupported_parameter`.",
      },
      {
        method: "GET",
        path: "/api/ext/v1/intents",
        auth: "read",
        body: "",
        what: "The intents of this session.",
      },
      {
        method: "GET",
        path: "/api/ext/v1/intents/{id}",
        auth: "read",
        body: "",
        what: "State (`working`, `paused`, `done`, `canceled`, `failed`), filled size, average price, fees and the engine's last words. `{id}` is the `intent_id` KERF returned or your `client_id`.",
      },
      {
        method: "DELETE",
        path: "/api/ext/v1/intents/{id}",
        auth: "trade",
        body: "",
        what: "Cancel what rests. A position the intent built and its exchange stop stay.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/pause",
        auth: "trade",
        body: "",
        what: "Pause bots: the tasks the API started pull their resting orders. New intents and signals that open something answer `409 bots_paused`. A hold says why it is on (`pause`: `requested`, `startup_check`, `kill_switch` or `agent_gone`) here, in `GET /intents` and in `bots.pause` of `GET /state`.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/resume",
        auth: "trade",
        body: "",
        what: "RESUME BOTS: new intents are taken again and the tasks the pause held quote again. A ladder does not come back: the pause pulled its entries, so place it again. A task on a market held for another reason stays held. The answer has `paused`, `held` and `pulled_ladders`.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/tasks/maker",
        auth: "trade",
        body: '{"coin", "side": "buy|sell", "usd", "offset_ticks", "max_chase_bps", "slice_usd", "reduce_only", "shield", "stealth", "zero_overfill", "exchange_stop": {"stop_pct" or "stop_px", "tp_pct" or "tp_px" or "tp_ladder"}, "source"}',
        what: "Start a Smart Maker directly. Unknown fields are refused. Answers `{\"id\": 15}`.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/tasks/twap",
        auth: "trade",
        body: '{"coin", "side": "buy|sell", "usd", "duration_min", "slice_interval_s", "randomize", "price_guard", "mode": "carry|strict_passive|catch_up", "max_spread_bps", "split", "offset_ticks", "max_chase_bps", "shield", "exchange_stop", "source"}',
        what: "Start a Passive TWAP. `duration_min` is 1 to 1,440. Unknown fields are refused. Answers the id, the venues and the planned slices.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/tasks/ladder",
        auth: "trade",
        body: '{"coin", "is_buy", "profile": "flat|linear|exponential|front_loaded", "total_usd" or "risk_usd", "orders", "start_bps", "end_bps" or "start_px", "end_px", "skew", "tp_bps", "limit", "exchange_stop"}',
        what: "Start a scaled ladder with the desk's own request. Unknown fields are ignored.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/tasks/pair",
        auth: "trade",
        body: '{"leg_a", "leg_b", "long_spread", "usd_per_leg", "beta", "tp_pct", "sl_pct", "hedge_slippage_bps", "offset_ticks", "max_chase_bps", "slice_usd", "close_mode": "taker|maker", "funding_guard"}',
        what: "Start a pair. The extension cap applies to both legs. Unknown fields are ignored.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/tasks/guard",
        auth: "trade",
        body: '{"coin", "on": true, "profile": "standard|weekend_strict|scalp"}',
        what: "Watch, or stop watching, a market with the HIP-3 Guard, optionally switching to a built-in profile.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/emergency/cancel-all",
        auth: "trade",
        body: "",
        what: "Cancel all: every engine stops quoting and every resting order is canceled. Positions and exchange stops stay. Answers the number of engines and orders.",
      },
      {
        method: "POST",
        path: "/api/ext/v1/emergency/flatten-all",
        auth: "trade",
        body: "",
        what: "Flatten all: cancel all, then close every position Hyperliquid shows on the account with reduce-only orders. Never held back by the extension cap or by Pause bots. The answer says what the run found (`state`: `closing` with the closes sent, `flat` or `positions_open`); `503 account_unread` when Hyperliquid has not answered the account read in 4 s - the run stays open, the positions are unknown. `refused_429` counts the closes Hyperliquid answered with HTTP 429 (the IP address's request limit): they are sent again for up to 60 s.",
      },
    ],
  },
  {
    id: "signals-webhooks",
    title: "Signals and webhooks",
    lead: "The strict, idempotent entry point for strategies and alerts. A `signal_id` is remembered for 10 minutes: the same signal again starts nothing and answers `deduplicated: true`. Unknown fields are refused, so a typo never drops a stop.",
    routes: [
      {
        method: "POST",
        path: "/api/ext/v1/signals",
        auth: "trade",
        body: '{"signal_id", "action": "maker_buy|maker_sell|passive_twap|ladder|pair_open|close_position|cancel_all|flatten_all", "coin", "size_usd" or "max_risk_usd", "sl_pct", "tp_pct", "tp_ladder", "side", "leg_b", "direction", "fraction", "maker", "orders", "start_bps", "end_bps", "profile", "duration_min", "slice_interval_s", "randomize", "price_guard", "mode", "max_spread_bps", "split", "offset_ticks", "slice_usd", "stealth", "shield", "zero_overfill", "source"}',
        what: "One signal becomes one task, exactly once. `signal_id` is 1-128 visible ASCII characters. `max_risk_usd` sizes from the loss at `sl_pct` and needs it. Answers the task id, `status` and `deduplicated`.",
      },
      {
        method: "POST",
        path: "/api/hook/v1/signals",
        auth: "hmac",
        body: 'the body of a signal (at most 64 KiB), headers `X-Kerf-Timestamp: <unix ms>` and `X-Kerf-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>`',
        what: "The same signal, signed instead of sent with a bearer token. Off unless the API and `Enable Signed Webhook` are on. Limit: 2 requests a second with bursts of 5. Without `signal_id` the `Idempotency-Key` header is used.",
      },
      {
        method: "POST",
        path: "/api/hook/v1/news",
        auth: "hmac",
        body: '{"headline", "source", "url", "coins", "id"}',
        what: "A headline from a program of your own, same signature. Only on a desk started with `--allow-reference-feeds` (`403 news_off` otherwise). A headline never trades by itself: only a rule you armed does.",
      },
    ],
  },
  {
    id: "stream",
    title: "The event stream",
    lead: "A WebSocket on the same port. The token goes in the `Authorization` header of the upgrade request, so a browser cannot open it. The Read-Only token is enough.",
    routes: [
      {
        method: "WS",
        path: "/api/ext/v1/stream",
        auth: "read",
        body: "?topics=fill,markout,toxic_retreat,guard_trip,radar_signal,funding_flip,alert,intent,bots",
        what: "The first message is `hello`, then one message `{type, t_ms, data}` per event of the chosen topics (default: all), and a `heartbeat` every 15 s. A slow client skips the oldest events and gets a `lagged` note. At most 16 connections (`429 too_many_streams`).",
      },
    ],
  },
  {
    id: "mcp-http",
    title: "MCP over HTTP",
    lead: "The MCP server answers on the same port. It is off by default, reads the desk unless Read-only is switched off, and takes its own token, not the two above. The MCP section below shows how to connect a client.",
    routes: [
      {
        method: "POST",
        path: "/mcp",
        auth: "mcp",
        body: '{"jsonrpc": "2.0", "id": 1, "method": "initialize|ping|tools/list|tools/call|resources/list", "params": {...}}',
        what: "JSON-RPC 2.0, one message per request, answered with one JSON body. `GET` and `DELETE` answer 405. A request body is limited to 256 KiB.",
      },
    ],
  },
  {
    id: "page-api",
    title: "The desk's own page API",
    lead: "The requests the desk's own page sends. They need the browser session (the cookie the desk sets when its window or `kerf attach` opens the signed-in link) and are not for scripts. A script uses `/api/ext/v1`. A few are listed because they are asked about.",
    routes: [
      {
        method: "POST",
        path: "/api/quit",
        auth: "session",
        body: "",
        what: "QUIT ENGINE: pulls the resting orders, disarms the dead man's switch and ends the process. Exchange stops stay on Hyperliquid.",
      },
      {
        method: "POST",
        path: "/api/markets/refresh",
        auth: "session",
        body: "",
        what: "Refresh markets: runs the market discovery again, so listings added since the start join the universe.",
      },
      {
        method: "POST",
        path: "/api/window/notifications",
        auth: "session",
        body: '{"mode": "off|critical|all"}',
        what: "Desktop notifications mode. Kept in `[window]` of `kerf.toml` and in force at once.",
      },
      {
        method: "POST",
        path: "/api/flatten-all",
        auth: "session",
        body: '{"sell_spot": true}',
        what: "Flatten all. The body is optional: without it the saved choice of `Unwind spot carry legs` applies. The answer carries `state` (`closing`, `flat`, `positions_open` or `unverified`), the closes sent and `message`.",
      },
      {
        method: "POST",
        path: "/api/cancel-all",
        auth: "session",
        body: "",
        what: "Cancel all. Script strategies are stopped too.",
      },
      {
        method: "GET",
        path: "/api/proposals",
        auth: "session",
        body: "",
        what: "The queue of agent proposals: the ones waiting and the last finished ones, with the limits. Confirming or rejecting one is a request of the page too, and no MCP, automation-API or webhook token can send it.",
      },
      {
        method: "POST",
        path: "/api/proposals/settings",
        auth: "session",
        body: '{"max_usd_per_proposal": 100, "max_usd_per_hour": 500, "max_pending": 10, "auto_confirm_paper": false}',
        what: "The limits of agent proposals, and the Paper auto-confirm. Every key is optional; a value out of its bounds is refused with the limit named.",
      },
      {
        method: "GET",
        path: "/api/proposals/scorecard",
        auth: "session",
        body: "",
        what: "The Agent Scorecard of the Agents mode of Desk Health's Scorecard, for `range` (`session`, `24h`, `7d` or `all`) and `mode` (`paper` or `live`). Paper and Live are never added together.",
      },
    ],
  },
];

export const API_EXAMPLES: ApiExample[] = [
  {
    id: "read-state",
    title: "Read the desk's state (bash)",
    lang: "sh",
    code: [
      "# The start banner of `kerf run --headless --api --paper` prints the line",
      "# \"Read-Only token file: <path>\". Put that path here.",
      "READ_TOKEN_FILE=/path/from/the/banner/kerf-ext-read.token",
      "",
      'curl -s -H "Authorization: Bearer $(cat "$READ_TOKEN_FILE")" http://127.0.0.1:8787/api/ext/v1/state',
    ].join("\n"),
    note: "Prints one JSON object: `{\"ok\": true, \"data\": {...}}` with positions, orders, tasks and the account. The Read-Only token is enough.",
  },
  {
    id: "read-state-powershell",
    title: "Read the desk's state (Windows PowerShell)",
    lang: "sh",
    code: [
      "# The start banner prints \"Read-Only token file: <path>\". Put that path here.",
      '$readTokenFile = "C:\\path\\from\\the\\banner\\kerf-ext-read.token"',
      "$token = (Get-Content $readTokenFile -Raw).Trim()",
      "",
      'curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:8787/api/ext/v1/state',
    ].join("\n"),
    note: "In PowerShell 5.1 `curl` is an alias of `Invoke-WebRequest`, so the command is `curl.exe`. PowerShell 5.1 also strips double quotes inside arguments: send a JSON body from a file with `--data-binary \"@body.json\"`.",
  },
  {
    id: "start-intent",
    title: "Start one small task on a Paper desk (bash)",
    lang: "sh",
    code: [
      "# The banner's \"Trade token file: <path>\" line.",
      "TRADE_TOKEN_FILE=/path/from/the/banner/kerf-ext.token",
      "BASE=http://127.0.0.1:8787/api/ext/v1",
      'AUTH="Authorization: Bearer $(cat "$TRADE_TOKEN_FILE")"',
      "",
      "# 1. The desk must say \"exec_mode\": \"paper\" before anything trades.",
      'curl -s -H "$AUTH" $BASE/capabilities',
      "",
      "# 2. A $25 Smart Maker buy on BTC with a 1.5 % exchange stop. The same client_id never trades twice.",
      'curl -s -H "$AUTH" -H "Content-Type: application/json" \\',
      "  -d '{\"intent\": \"smart_maker\", \"client_id\": \"docs-demo-1\", \"coin\": \"BTC\", \"side\": \"buy\", \"size_usd\": 25, \"sl_pct\": 1.5, \"source\": \"docs-demo\"}' \\",
      "  $BASE/intents",
      "",
      "# 3. Read it, then cancel it.",
      'curl -s -H "$AUTH" $BASE/intents/docs-demo-1',
      'curl -s -X DELETE -H "$AUTH" $BASE/intents/docs-demo-1',
    ].join("\n"),
    note: "Run it against `kerf run --headless --api --paper`. The second call answers the intent with its `intent_id` and `state`. The third shows `state`, `filled_usd`, `avg_px` and the engine's last words. Repeating step 2 answers `deduplicated: true` instead of starting a second task.",
  },
  {
    id: "listen-stream",
    title: "Listen to the event stream (Python)",
    lang: "python",
    code: [
      "# kerf_client.py is in examples/extensions/ of the repository, and the button `Copy Python client` in Setup -> Feeds & MCP -> Python starter client puts the same file on the clipboard.",
      "# Before you run this, point KERF_TOKEN_FILE at the Read-Only token file: the Read-Only token may stream.",
      "#   export KERF_TOKEN_FILE=/path/from/the/banner/kerf-ext-read.token",
      "import kerf_client",
      "",
      'kerf_client.stream("fill,markout,alert")',
    ].join("\n"),
    note: "Prints the `hello` message, then one JSON line per fill, markout and alert until the stream closes. `python kerf_client.py stream` does the same with the default topics `intent,bots,fill,alert`. The client reads `KERF_URL` too (default `http://127.0.0.1:8787/api/ext/v1`).",
  },
];

export const MCP: McpDoc = {
  lead: [
    "MCP (Model Context Protocol) is how an AI client calls tools on your machine.",
    "KERF's MCP server is off by default and read-only until you switch Read-only off. Its tools read the desk: the order book's microstructure, the order flow KERF recorded, X-Ray's large orders and accounts, the journal's analytics and the portfolio's risk. Two more say what an order would cost and what a fill did cost, from the desk's own cost calculation.",
    "No tool places, changes or cancels an order. With Read-only off an agent can propose one order at a time. A proposal waits on the desk and only a person confirms it, on the desk's own page, which no MCP token reaches. `run_script_backtest` only runs a script over history, and only when you allow it. Every call needs a token, and every call is written to an audit log.",
  ],
  steps: [
    {
      text: "Switch the server on in `Setup -> Feeds & MCP`, with the `MCP server` switch. It is off by default. A headless desk can start with it on for one run:",
      code: "kerf run --headless --mcp-server",
      lang: "sh",
    },
    {
      text: "Keep `Read-only` on (the default) to let an assistant read. Switch it off to let it propose orders too. `run_script_backtest` stays off until the desk is started with `--mcp-allow-backtest` and `Read-only` is switched off.",
    },
    {
      text: "In the same tab, the `stdio` row has a `Copy` button. It writes this block with this machine's real paths: the full path of the running `kerf` program and of `kerf.toml`.",
      code: '{\n  "mcpServers": {\n    "kerf": {\n      "command": "<full path to kerf>",\n      "args": ["--mcp", "--config", "<full path to kerf.toml>"]\n    }\n  }\n}',
      lang: "json",
    },
    {
      text: "Paste the block into your client's MCP config file. Any client that takes an `mcpServers` block works. `kerf --mcp` is a bridge to the running desk: it talks to `127.0.0.1` only and prints nothing but the protocol, so the desk must be running with MCP on.",
    },
    {
      text: "Restart the client so that it loads the server.",
    },
    {
      text: "Test a tool with the `Inspector` block of the same tab: choose a tool, fill its arguments and press `Run`. It calls the same endpoint, with the same token and audit log, as a client does.",
    },
    {
      text: "A client names itself in `initialize`, and the desk answers with an `Mcp-Session-Id` header. Send it back on every later request: the name that session gave is the name on its proposals. A request without one is served as `unknown (no session)`, and a desk that does not know the id answers 404, so connect again.",
    },
    {
      text: "The HTTP form is `POST http://127.0.0.1:8787/mcp` with `Authorization: Bearer <token>`. The `HTTP` row has a `Copy` button for the URL and the real token. The token is in `kerf-mcp.token` next to `kerf.toml`. `Rotate token` makes a new one. For example:",
      code: [
        "MCP_TOKEN_FILE=/path/to/kerf-mcp.token",
        'curl -s -H "Authorization: Bearer $(cat "$MCP_TOKEN_FILE")" -H "Content-Type: application/json" \\',
        "  -d '{\"jsonrpc\": \"2.0\", \"id\": 1, \"method\": \"tools/list\"}' http://127.0.0.1:8787/mcp",
      ].join("\n"),
      lang: "sh",
    },
    {
      text: "Every call is written to `kerf-mcp-audit.jsonl` next to the config (1 MiB, then one older file), and so is what became of each proposal. The last 200 rows show in Setup under `Audit log`, with the client that made them.",
    },
  ],
  tools: [
    {
      name: "get_market_microstructure",
      what: "The live order book of one market as KERF computes it: mid, spread, top levels, weighted book imbalance, VPIN, recent absorptions, mark, oracle, funding and open interest. VPIN says how one-sided the aggressive flow is. Arguments: `coin`, `levels` (1 to 20).",
    },
    {
      name: "get_orderflow_profile",
      what: "The order flow KERF recorded for one market: aggressive buying and selling, cumulative delta by minute, the volume profile (point of control, 70 % value area) and the open interest profile. Only from the desk's own recording. Arguments: `coin`, `minutes` (5 to 1,440), `bucket`.",
    },
    {
      name: "get_whale_activity",
      what: "The large taker orders X-Ray saw, with the account behind each and what it did with its position, the large accounts found with their liquidation prices, and the liquidation zones. Only the accounts X-Ray read. Arguments: `coin`, `limit` (1 to 100), `min_usd`.",
    },
    {
      name: "analyze_trade_journal",
      what: "The Execution Journal over a range: realized P&L, fees and builder fees, win rate, profit factor, expectancy, drawdown, the equity curve, P&L by day and by market, and execution quality. Arguments: `range` (`session`, `7d`, `30d`, `all`), `coin`.",
    },
    {
      name: "get_portfolio_risk",
      what: "The account's risk now: equity, margin in use, and every position with its size, entry, mark, unrealized P&L and liquidation price. It also gives each stop and take-profit and a stress test of every mark moved by -20 % to +20 %. No arguments.",
    },
    {
      name: "estimate_cost",
      what: "What an order of a dollar amount would cost now, over the live book, three ways side by side: as a taker, as your own resting limit, and as a post-only order of a KERF algorithm. Each way has its fees, KERF's part of them (only the algorithm's order pays one), its price against the mid, and the total in dollars, in bps and per $1M traded. A resting order may never fill. Arguments: `coin`, `is_buy`, `usd`, `method` (`taker`, `limit` or `algo`), `px`.",
    },
    {
      name: "explain_fill",
      what: "One fill of the Execution Journal taken apart. It gives the fees and whose they are, and the price against the mid when the order was sent and when its ticket was opened. It also gives the overrun of a stop past its trigger, the markouts after 1 s, 5 s and 30 s, and what the same fill would have paid as a taker. Numbers and a few lines of plain words; what cannot be known is null. Arguments: `trade_id`, `coin`.",
    },
    {
      name: "run_script_backtest",
      what: "Runs a KERF Script strategy over a market's candles and answers trades, net P&L after fees and funding, win rate, profit factor and drawdown. History only: it never places an order. Offered only with `--mcp-allow-backtest` and `Read-only` switched off. Arguments: `source`, `coin`, `interval`, `bars`, `inputs`, `config`.",
    },
    {
      name: "propose_order",
      what: "Proposes one order to the person at the desk. It does not place it: the proposal waits on the desk, and only a person confirms it with a key or a button. Offered only with `Read-only` switched off. Arguments: `coin`, `side`, `size_usd`, `method` (`smart_maker`, `limit` or `chase_exit`), `limit_price`, `stop_price`, `reason`, `ttl_seconds` (5 to 300).",
    },
    {
      name: "get_proposals",
      what: "The status of the proposals this agent made: pending, executed, rejected, expired, cancelled or failed. Status only: an agent cannot confirm, reject or change a proposal. Offered only with `Read-only` switched off. Arguments: `id`, `limit` (1 to 50).",
    },
    {
      name: "propose_theme",
      what: "Proposes a look for the desk (a theme) to the person at the desk. It does not change the look: the proposal waits on the desk. The person previews it on the page (a preview saves nothing) and applies it or rejects it. An applied one is written to `kerf-theme.toml` by the save Setup uses, with the earlier file kept as `kerf-theme.toml.bak` and one click back. It is checked at the call as a theme file is, and refused with the reason (and for a key the desk does not know). It is never an order and never counts toward the dollar limits or the scorecard. Offered only with `Read-only` switched off and `May propose themes and layouts` on. Arguments: `theme`, `reason`, `ttl_seconds`.",
    },
    {
      name: "propose_layout",
      what: "Proposes an arrangement of the desk (a layout) to the person at the desk. It does not change the screen: the person sees the panels it holds and applies it, which saves it as a new layout of its own, never over one of theirs. It is checked at the call as the page's layout import checks a file, and refused with the reason. It is never an order. Offered only with `Read-only` switched off and `May propose themes and layouts` on. Arguments: `layout`, `name`, `reason`, `ttl_seconds`.",
    },
    {
      name: "get_agent_scorecard",
      what: "How this agent's proposals did: confirmed, rejected, expired, the P&L after fees of what executed, and what a proposal that was not executed would have made. Only the caller's own row, for one mode and range. Offered only with `Read-only` switched off. Arguments: `range`, `mode`.",
    },
  ],
};

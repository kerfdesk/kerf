# Changelog

## 1.2.1 - 2026-12-05

A release for the eyes and for the first five minutes: the desk was redrawn on one design system,
ORDER ENTRY was rebuilt, a wallet connects through a two-signature wizard, and four engineering
tails of v1.2.0 are closed. The trading logic proved on Mainnet in v1.2.0 (Smart Maker, the
Anti-Snipe Shield, TCA, the break-even maths, the spot guards, the oracle corridor) is unchanged.

### One design system

- **Every screen is drawn from the same parts.** Four surfaces (canvas, panel, elevated, input),
  three levels of text (the muted one is `#8391A6`; `#64748B` is kept for separators and inactive
  icons), one family of buttons, one capsule of equal segments, one modal frame, one card and one
  empty state. Buy is solid emerald with dark ink and Sell is solid red with white ink, on the
  ticket and everywhere else an order is sent.
- **Dialogs look and close alike.** FLATTEN ALL, Quit, the hotkeys list, Unlock Live, the feeds
  consent, the Accounts window and every confirmation use the one modal frame: a title, a body
  that scrolls alone, a foot with the action on the right, `Esc` to close.
- **Empty states say what will appear and what to do.** Each empty table and tab has a title and
  one line instead of a bare "no data".

### ORDER ENTRY, rebuilt

- **One action button in the colour of its side.** `BUY 15.60 HYPE · $1,000` is solid emerald,
  `SELL …` solid red. When the order cannot be sent the button is off and one line under it says
  why.
- **The form scrolls, the foot does not.** Margin, risk, fees and the action stay in place at
  every height; the form above them is the only scroller of the panel. Nothing in the ticket
  scrolls sideways.
- **One leverage control.** The second `LEV` field is gone. The `10x · Cross` button opens one
  popover with presets `1x 3x 5x 10x Max`, the margin of the size typed (or what the balance
  carries when no size is typed) and a risk scale from Conservative to High risk. The order book's
  head prints the leverage as text while a ticket is on screen. The button is in every order type:
  Ladder, TWAP, Breakout and Iceberg carry it in a `Leverage` row of their own.
- **The READY line names the form's own side.** With the Iceberg form on BUY it read
  `Iceberg SELL` whenever the Smart Maker form was on SELL. It reads the Iceberg form now.
- **A short ticket drops the one-line description** of Ladder, TWAP and Iceberg, so the fields
  start higher. Breakout keeps its line: it says where the trigger rests.
- **Equal segments.** The order types, the sides and the size units are capsules whose segments
  have one width.
- **The short fee line is never cut mid-number.** In a short panel it reads `Save $0.25 (2.5 bps)`
  and adds the rates only when the whole of them fits.
- **Room for the chart at 1280x720.** The classic layout keeps 312 px of chart beside an idle
  ticket and 261 px beside a working Smart Maker.

### Connect Wallet, in two signatures

- **A wizard instead of a walk through Setup.** `Connect Wallet` in the top bar opens it on the
  first launch and at any time: the account address, then the two approvals in the wallet,
  numbered `1 of 2` (the trade-only agent, `approveAgent`) and `2 of 2` (the builder fee,
  `approveBuilderFee`). The agent key is made on this computer and kept in the system's
  credential store (Windows Credential Manager); the wallet's own key never leaves the wallet.
  `Already approved? Check status` reads the two approvals from Hyperliquid at once.
- **From the desk's own window the wallet page opens in the system browser**, where the wallet
  extension lives, and the wizard follows the two approvals as Hyperliquid confirms them.
- **Paper mode is one click away** on the first screen: the desk under the wizard takes no click
  until it is closed.
- **The card keeps its top line from step to step** (its height changes, its place does not), and
  on a tall screen that line is lower: 40 px from the top at 720 px of height, 194 px at 1080.

### The top bar and Desk Health

- **Three islands.** Left: the logo and one mode switch, `PAPER | LIVE · MAINNET`, with the
  network in its menu. Centre: the connection, `Connect Wallet` or the account, and the net
  position. Right: `CANCEL ALL`, `FLATTEN ALL` (solid red), search, Desk Health, Setup, help and
  Quit. The bar folds in two steps as the window narrows and never wraps.
- **Desk Health & Guardrails.** The chips that used to crowd the bar (the dead man's switch,
  Crash mode, Tilt Guard, the API budget, Keep Awake, the fee savings, the session volume, the
  exposure, the recorder, the sounds, desktop notifications) are rows of one popover, each with
  its state and its control. The button carries a count when a row needs attention.
- **A second window says which one it is.** The window in control shows a neutral line that
  another window is open; a view-only window shows an amber banner with `Take Control Here`,
  one click.
- **FLATTEN ALL that could not verify a dex says so.** `FLATTEN ALL unverified` stays under the
  header, naming the dexes, until they are read.
- **A banner takes its room from the bottom panel, not from the ticket.** At 1280x720 a banner
  under the header (view-only, `FLATTEN ALL unverified`, the Labs line) used to push the SIZE field
  of ORDER ENTRY out of sight. The bottom panel gives up the banner's height now (it keeps at least
  150 px) and the ticket stays whole.

### Setup

- **Five tabs, cards, two levels.** Account & Mode, Risk & Execution, Hotkeys, Workspace,
  Feeds & MCP. Each setting is a card with its name, one line and its control; rare parameters
  sit under an `Advanced` fold inside the card. The window has a search over every setting, the
  Basic / Advanced switch and one scrolling body.
- **The account step opens the wizard.** `Open the Connect Wallet wizard` closes Setup and starts
  it.
- **The copy was rewritten** as short sentences that say what a switch does and when to use it.
- **An Anti-Snipe preset keeps the number being typed.** A preset that is on saves its two
  numbers 600 ms after the last key. When the answer to that save came back while the next
  digits were being typed, the field went back to the saved number. The row now knows its own
  save and leaves the field alone; a rule changed on the RULES tab is still followed.

### The chart toolbar and the workspace

- **One row above the candles.** In the `Clean`, `Scalper` and `Orderflow` workspaces a chart panel
  has a single 30 px row: the market, the timeframes (one menu on a narrow panel), `Indicators`,
  `Draw` (the twelve drawing tools as a menu) and `Tools`. `Tools` opens the overlays, panes, flow
  views, studies, replay and the number of charts over the top of the chart and closes again; it
  never takes a row of its own. A selected drawing's panel floats over the chart's lower edge.
- **More chart at 1280x720.** The candles are 346 px tall in `Clean` and 300 px in `Scalper` and
  `Orderflow`; a drawing or a running task no longer takes height from them. The classic layout
  keeps 312 px idle and 261 px beside a working task.
- **The classic card's tools line fades at the edge** where it scrolls sideways in a short window,
  instead of ending in half a word.
- **The Layouts menu says each workspace in a few words** (`Chart, order entry, your positions`)
  that fit its row; the full description is the row's tooltip.
- **The workspace bar.** The preset switch has equal segments, `Layouts` is a menu with a caret,
  `Add panel` is a quiet button. Every panel title bar is 28 px with the same three buttons (pop
  out, maximise, close). Save As, the layouts manager and the reset to factory use the one modal
  frame; the menus take the arrow keys, `Home`/`End`, `Enter` and `Esc`.

### The bottom panel

- **One table style** on every tab: one head, one cell, side colours from the palette, a hover
  row. The tab strip has fixed-width count badges, so a count that changes moves nothing; the
  tabs a narrow window has no room for go into a `More` menu that is never clipped.
- **Choosing Positions no longer changes the strip.** Under 1400 px of row the four bulk buttons
  (`Close losers`, `Close winners`, `Trim 25%`, `Trim 50%`) used to stand in the tab row and push
  half the tabs into `More`. They are a line of their own under the strip there, shown while a
  position is open; at 1920 px they stay in the row.
- **Open orders fit a narrow panel.** In a workspace panel narrower than 860 px the table scrolled
  sideways. It drops `Original` and `Order id` there, and `Time` and `Owner` too under 640 px; the
  row's tooltip keeps all four.
- **The execution log gives the order's line the room** while every answer is a short word
  (`filled`, `taker`, `resting`): `BUY 31.2 @ 64.103` is no longer cut beside an empty RESULT
  column. The first long answer gives RESULT its larger part back.
- **TCA at a glance.** A row of six tiles stands above the four audit cards.
- **Dialogs and empty states.** The bulk-close result, the rule editor, the strategy dialog and
  the expanded Analytics use the one modal frame. Every empty tab says what will appear there.

### MARKETS, the book and the secondary screens

- **`Refresh markets`** in the MARKETS head (see below): one click, `Reading...` while it runs, a
  line with what was added, and the core's own words in amber when it refuses.
- **MARKETS and the DOM share one row style**: an accent bar on the open market, fixed price and
  change columns, an even class switch. The book's spread row is centred.
- **X-Ray, Cash & Carry, the Edge Radar, the Replay Lab and the Desks tab** use the same cards,
  stat tiles and empty states as the rest of the desk. The Edge Radar and the Copy events list
  have one scroller each.
- **The command palette** no longer scrolls sideways: long labels and hints are cut with a
  tooltip, and `Esc` closes it.
- **`Anti-Toxic` is `Anti-Snipe` everywhere.**
- **HIP-3 Guard.** With no market watched the empty card fills the room under the pulse instead
  of leaving a void in a tall window, and the pulse's readings stay on its head row.
- **The Perp Pulse card leaves the classic page in a window shorter than about 760 px**, where
  the chart needs the room; it is back from 1366x768 up and is always in the `Pulse / News` panel
  of a workspace. Setup says so beside its switch.
- **The chart's credit line** stands above the time axis: it lay on the first time label.
- **Three lines that said the wrong thing in the sandbox.** Setup called the Perp Pulse `On` and
  said the read-only feeds were on while their switch was off: it says `Simulated` now, and the
  News-to-Trade line names the feeds only where they are on. Desk Health's `API budget` hint reads
  `Used / cap of your Hyperliquid address` when it shows the exchange's figures and
  `Actions sent this session` when it shows the local count.

### FLATTEN ALL: a dex it has not read

- **A run no longer ends as "flat" over a dex it could not read.** The account is read dex by
  dex. A HIP-3 dex whose request failed, or that the desk had not read in this session, showed
  nothing, and a run that found nothing to close ended as flat five seconds after the press with
  a position on that dex still open. A run that would end clean now stays open while a dex of the
  account has not been read since the press: it asks for the account again every 2 s, closes what
  a late answer shows, and after 20 s ends as `UNVERIFIED`, naming the dexes
  (`state.flatten.last.state = "unverified"`, `unread_dexs`). When such a dex answers at last, the
  desk says what it holds. The open orders of a dex the session has not read are read too before
  they are cancelled. Paper runs and a run that already has a residual do not wait.

### Refresh markets

- **A market listed a minute ago appears without a restart.** The markets were discovered once at
  the start and only the metadata of the known ones was read again every ten minutes.
  `POST /api/markets/refresh` (the `Refresh markets` button of the MARKETS panel) runs the whole
  discovery again: new listings join, the known markets get fresh metadata, nothing that runs is
  dropped. The answer names what was added and what is no longer listed; the core refuses in
  words when a read is already running or there is no exchange to ask.

### QUIT ENGINE: silence in every window

- **Every window of the desk stops with the engine.** After QUIT ENGINE the other tabs, a
  popped-out panel and the emergency bar used to go on asking a core that was gone and filled
  the console with failed requests. The core now says `{"t": "engine_quit"}` to every window
  before it exits; the page that asked also tells the others through a `BroadcastChannel` and a
  `localStorage` flag (for a window that missed both). Each window shows one clean `KERF Stopped`
  screen, asks nothing, opens no socket, and comes back on `Reconnect`, on focus, or when another
  window says an engine is up. A dropped connection with no quit announced is still retried as
  before. The dialog and the emergency bar's `QUIT ENGINE` go through the same code.

### Desktop notifications: named, with the logo, with a switch

- **Every system notification says it is KERF's.** Titles are `KERF — <what happened>`
  (`KERF — Fill`, `KERF — Anti-Snipe Shield`, `KERF — Stuck Exit`, `KERF — Feed Lost`,
  `KERF — FLATTEN ALL`, `KERF — Kill Switch`), each with the KERF logo. On Windows the process and
  its notifications use the application id `KERF.ExecutionDesk`, registered for the current user
  with the name and the icon, so the notification and Windows' own notification settings show
  **KERF** as the sender.
- **Three modes, one switch.** `Off` (no system notification at all; the toasts inside the desk
  stay), `Critical Only` (the default: a lost feed, a stuck exit, the Kill Switch, FLATTEN ALL, a
  guard trip, a fired price alert) and `All` (every alert and every fill). The switch is in Setup
  -> Workspace and in the header's Desk Health panel; `POST /api/window/notifications
  {"mode"}` saves it (in `kerf.toml` it is the two older switches, `notifications` and
  `notify_fills`), and `Send a test notification` shows one at once. A desk in a browser tab or
  headless sends none and says so.

### Onboarding, behind the page

- `POST /api/onboarding/connect-link {"open"?}` opens the one-time wallet page in the system
  browser from the desk's own window (or hands the link over for copying), and
  `POST /api/onboarding/check` reads the role and the two approvals from Hyperliquid now, for the
  wizard's `Check status`.
- The native window's title bar is dark on Windows 11 (and on Windows 10 from 20H1).
- The test notification's text names where the switch is in this version: Setup, Workspace and
  Desk Health in the top bar.

### The site and the documents

- **A Docs page on the site** (`/docs`): a quick start, a guide to 17 functions (the problem,
  how it works, when to switch it on), the command line and the three binaries, the local HTTP
  and WebSocket API with `curl` and Python examples and its security model, the MCP server, the
  hotkeys of v1.2.1, and how to check a download by SHA-256 and build provenance. A filter
  searches all of it. Every route, flag, hotkey and number on the page is compared with the code
  by the site's tests.
- **The product page opens with six functions**, each as the problem, what the desk does and the
  steps to switch it on: Smart Maker with Chase Exit and Chase + IOC, the Anti-Snipe Shield,
  post-trade TCA with the L2 Replay Lab, a desk on your own server (`--headless`; Docker only
  builds the binary), the local MCP bridge, and the safety controls.
- The site, the README and this file name the license as BSL 1.1 (Business Source License 1.1,
  source-available).
- `docs/extensions.md` and `docs/openapi.yaml`: a ladder takes 2 to 20 orders (they said 3 to 12),
  and the automation API is found under Setup -> Feeds & MCP.
- README: the test counts of this release, and the mainnet session of 2026-12-04 in "What is and
  is not verified".

### Tests

- Rust, the whole workspace in release: 2,012 tests pass (8 ignored). UI: 3,221 tests in 292
  files. Website: 90.
- **A UX auditor.** `ui/tests/v121-ux-audit.test.mjs` and `v121-ux-audit-screens.test.mjs` walk
  120 scenes at 1920x1080 and 1280x720 in a real browser and measure the page: SELL red and BUY
  green by computed colour, no scroller inside a scroller, no sideways scroll, nothing overlapping
  or cut, equal segments, one leverage control, no console error. 51 tests, no finding. With
  `KERF_AUDIT_OUT=<folder>` they save a screenshot of every scene.
- `v121-audit-fixes` holds one check for each defect found by looking at those screenshots.
- **Tests that asked in the same frame now wait.** The focus of the wizard's first field, the
  RULES tab pressed in the frame the pause banner leaves, the Analytics figures read before the
  view asked again after the last fill, the TWAP form told by a line a short ticket does not
  print. The layout probe no longer counts a page control under a dialog's veil as overlapping
  the dialog's buttons; a control on top of the dialog still counts.

## 1.2.0 - 2026-12-04

Release hardening after the live v1.1.4 session on Hyperliquid Mainnet: every blocker, every
disagreement between the core and the page, and every layout defect found in that session and in
the last review is closed. No new strategy and no new panel. Where the core knows a figure or a
status, the page now prints the core's and computes no copy of its own.

### Anti-Snipe Shield: one honest status

- **The chip never says `Shield ON` while nothing can fire.** In the live session CANCEL ALL and
  FLATTEN ALL paused the rule book and the chip stayed green; a preset row said `ARMED` while the
  chip said `DRY`; and a leader read from a fallback stream looked like a direct one. The status
  is now worked out in one place, in the core (`state.shield`, the same object in `rules.shield`),
  and the page prints it. In order, the first that holds: `Shield NO FEEDS` (the read-only market
  feeds are off), `Shield OFF` (no Anti-Snipe rule is on), `Shield PAUSED` (the rule book is
  paused, by CANCEL ALL, FLATTEN ALL, the dead man's switch, a rule or a person),
  `Shield DRY (alerts only)` (no rule is armed for a live desk), `Shield DEGRADED (fallback)` /
  `Shield DEGRADED (feed down)` (a leader a rule reads runs on the fallback stream or is not
  live, with the reason: `fstream.binance.com answered HTTP 451`, a dropped connection), and
  `Shield ON` only when the feeds are direct and live, a rule is on, nothing is paused and the
  rule is armed.
- **`Shield PAUSED` resumes in one click.** A click on the chip, or `Resume` in the banner under
  the header, resumes the rules; it no longer opens Setup.
- **A preset row prints the rule's own status.** New rule status `dry` (`DRY`): enabled, not
  armed for a live desk. A row can no longer say `ARMED` under a chip that says `DRY` or
  `PAUSED`.
- **The leader's real host and clock are shown.** The chip's tooltip and the Feeds & MCP card
  print one line per leader: `Leader BTC: fstream.binance.com · event time E · live`, or
  `Leader BTC fallback: stream.binance.com · local time · live` with the 250 ms stutter guard
  named in the reason (`rules.leaders.feeds[]` gained `host`, `time`, `fallback`, `line`).
- **The chip stays in sight.** It stands in the header of ORDER ENTRY, above the form's scroll.

### FLATTEN ALL

- **Spot that is not a leg of a KERF pair is never sold.** `Unwind spot carry legs` used to sell,
  by a heuristic, any spot that "hedged" a perp short outside a pair - on a unified account that
  is the investor's own HYPE next to a scalp short. It now unwinds only the spot legs of Cash &
  Carry pairs opened in KERF and still active (`state.flatten.spot_plan.carry_legs`); everything
  else is listed as `unhedged` and stays, whatever the switch says. The answer of
  `POST /api/flatten-all` carries `spot_unhedged` instead of `spot_naked`.
- **One checkbox, plain grammar.** The confirmation shows exactly one `Unwind spot carry legs
  (N)` checkbox, and only when there is such a leg; foreign spot gets one information line. It
  says `close 1 position` / `close N positions`.
- **No race for the spot balance.** A spot leg is sold only after the cancellation of the spot
  orders that hold its balance is confirmed (the order stream or a re-read of the open orders);
  an `Insufficient spot balance` answer is taken for that race, not for a failed close: the
  sale goes again shortly, once the cancellation is confirmed, without using up an attempt (up
  to three such answers in a row on one market; after that the refusal counts as it came).
- **The closing price stays inside the exchange's corridor.** In a flash crash the limit of a
  closing IOC (3 % or 10 % through a book that ran away) can lie further from the oracle than
  Hyperliquid accepts, and the exchange refuses the close whole. Every closing IOC of FLATTEN
  ALL, FORCE FLATTEN and the protective closes is now clamped inside the corridor of the live
  mark / oracle (80 % with a 1 % allowance for a reference that moved; the oracle itself after an
  "at open interest cap" refusal), reduce-only and without a builder code as before. If the
  exchange refuses a price all the same (`Order price cannot be more than ... away from the
  reference price`, `... too far from oracle`), the desk pulls the price inside and sends again,
  up to three times, without stopping in an error. The gate prices only from a reference the
  stream delivered in the last minute: a stale reference never moves a close away from the book.
  `state.price_corridor` shows the band, the clamps and the resends.
- **A closing round is not sent twice at a slow link.** Found by the second live run of this
  version, at an exchange acknowledgement of about 1 s: the look a second after the first closing
  round saw a snapshot that had been asked for after the close was sent - and answered before the
  exchange took the order - so it showed the position from before the close, and the close went
  out again (Hyperliquid refused it, "Reduce only order would increase position": a failed row in
  the log of a FLATTEN ALL that had worked). A close the exchange has not answered yet is now
  not sent again for 3 s, and once it is answered as filled only a snapshot asked for after that
  answer counts. An answer that never comes holds nothing up: after the 3 s the sweep goes on
  what the account shows, as before.

### Rate limits

- **The desk spends a fraction of the IP weight it used to.** In the live session the meter stood
  at 1100-1336 of 1200 after CANCEL ALL / FLATTEN ALL with no HTTP 429. The audit found the meter
  right (it even under-counted long answers) and the spending wrong: every account snapshot read
  all eleven dexes every 5 s (528 of weight a minute), the role and the approvals were asked
  every minute (160), every periodic re-sync and every round of the kill switch's check read the
  open orders of every dex. Now a dex with a position, an order, a recent fill or the selected
  market is read every time and the others in turns every 30 s (108 a minute on eleven dexes);
  the role and the approvals are asked every 5 minutes once they are in order (and at once when
  an order is refused for one of them); a periodic re-sync and the later rounds of a kill switch
  read the dexes the desk works on, and all of them once in ten minutes / once a minute; the
  address budget is asked once a minute while it has room. A whole read still happens at the
  start, on a reconnect, on CANCEL ALL / FLATTEN ALL and on a change of the account's mode.
  Measured on the mock exchange: start-up plus CANCEL ALL and three FLATTEN ALL in a row cost
  587 of weight in all, each later press 35.
- **The meter counts what Hyperliquid counts.** `/info` by its documented weight (2, 20 or 60)
  plus the extra weight of a long answer (one per 20 rows, one per 60 candles), `/exchange` as
  `1 + batch / 40`; a sample leaves the window exactly 60 s after it was sent.
  `state.rest_polls` shows what was read whole and what in part.
- **A start no longer spends the minute's allowance twice.** Found by the first live run of this
  version: the desk was opened in PAPER, the LIVE lock was opened 23 s later, and the meter stood
  at 1928 of 1200 (no HTTP 429 came). Opening or closing the lock starts a new core, and both
  cores read every market of every dex, the role and the approvals, the funding history of every
  carry perp and the open orders of every dex. Now the core hands what it read to the next core
  of the process (the markets for ten minutes, the role and the approvals for two when they are
  in order); the funding history is read a minute after the start, one perp every 12 s, and at
  once for a carry that is previewed; reads that can wait do so while the meter is above 800, and
  a start in a heavy minute reads the open orders of the dexes the desk works on first and the
  other dexes when the meter has room. Measured on mainnet's eleven dexes (PAPER, no key): the
  start peaks at 554 of 1200 where it was 845, and a core restarted 25 s later adds nothing to
  the peak.
- **The meter says what the weight went to.** `state.rate_guard.ip_429.by_kind` lists the
  heaviest kinds of request of the last minute, and the rate chip's hint in the header gives the
  weight and its top three.

### Network stalls and a slow link

- **An exit caught by a stall is never left in silence.** One Chase + IOC of the live session
  hung in a network hole until FLATTEN ALL was pressed by hand. A closing engine (Chase Exit,
  Chase + IOC, a reduce-only close) whose market data stalls, or whose request gets no answer for
  5 s, while the position is open now raises a critical alert at once and a banner with two
  one-click ways out, `Escalate to IOC` and `Flatten` (`state.stuck_exits`); the banner stands
  on every tab of the bottom panel, not only on POSITIONS. A Chase + IOC that
  may escalate finishes by itself: the moment the feed is back the distance is judged on the book
  as it stands and the rest goes out as a reduce-only IOC.
- **A passive exit that leaves a rest under $10 no longer ends as "done" over an open position.**
  Found by the second live run of this version: a CHASE EXIT of 0.19 HYPE was filled for 0.18,
  the touch moved, and the 0.01 left (about $0.62) could not be priced again - a resting order
  needs $10 on Hyperliquid - so the task ended as done and the position stayed open without a
  word. When the rest such an exit leaves is the whole position, the desk now acts: a Chase + IOC,
  which was allowed the market, closes the rest at once by its reduce-only IOC (Hyperliquid takes
  an order under $10 that closes the whole position); a CHASE EXIT or a reduce-only Smart Maker,
  which never go to market, raise the same critical alert and banner as an exit cut short by a
  stall, with `Escalate to IOC` and `Flatten`. A rest left by the exit of a share (25 %, 50 %)
  is not a stuck exit: the rest of the position is open by choice.
- **A slow link is said.** With a median exchange acknowledgement above 300 ms, or five pings of
  the trading socket in a row above 200 ms, an amber badge stands by the Shield chip and in the
  Smart Maker form: `High RTT (~X ms): Anti-Snipe & Smart Maker need a low-latency VPS (< 50 ms)
  to beat CEX impulses`. It warns and blocks nothing (`state.rtt`).
- **The Smart Maker no longer takes a stranger for its own echo.** An order of somebody else at
  the touch with exactly the Smart Maker's size was taken for the desk's own order, and the quote
  stepped a tick away from a queue it could have joined. Which level is the desk's own is now
  decided from what stood at that price before the order went out, the exchange's count of
  orders at the level and the first book that shows the order, with a 1 s window only as the last
  resort. On paper, where the book never shows the desk's orders, nothing is taken for an echo.
- **QUIT ENGINE quits.** The button in Setup sends `POST /api/quit` and the process ends. The
  quit is the last thing the page asks of that engine: the chart that unmounts behind the stopped
  screen no longer sends its "stop the candle feed" to an engine that is stopping (it was refused,
  an `HTTP 400` in the browser's log at every clean quit). After the quit the tab no longer
  tries its connection once a second (the browser logged every attempt at the closed port for as
  long as the tab stayed open): it looks for an engine once when the tab gets the focus or comes
  back into view, when another tab of the desk says an engine is up, and when Reconnect is
  pressed on the stopped screen. A connection lost without a quit is retried every second as
  before.
- **No refused book impact at a switch of the mode.** Opening or closing the LIVE lock starts a
  new core, and the ticket's BOOK IMPACT, asked once a second, reached it a moment before its
  order book did: one `HTTP 400` in the browser's log at each switch (first live run of this
  version). The ticket now waits for the book of the core it is connected to ("waiting for the
  order book") and asks as it arrives, and `POST /api/impact` answers a question that came too
  early with `200 {"pending": ...}`.
- **No request for a market that is gone.** Closing the LIVE lock no longer leaves one
  `HTTP 400 unknown market` candle request behind.
- **Paper charges what live charges on a stop-loss.** A fired stop-loss is an emergency close and
  pays no builder fee; the paper exchange still charged it.

### One source of truth between the core and the page

- **BE.** The tooltip of BE printed entry -/+ 10 bps while the core set the stop at entry -/+ the
  real cost (7.0 bps for a Standard taker round trip, with the account's fees and the funding
  since the position opened). The core now sends the level with every position
  (`positions[].be`: `stop_px`, `buffer_bps`, `ok`, `problem`) and the tooltip prints it. A
  refusal of BE is remembered for one position only (market, side and entry) and dropped when it
  closes, reverses or changes: a new long never shows the last short's refusal.
- **Live R:R Box.** The panel under the chart and the label on the chart read one plan object:
  the same size, notional, risk and reward to the last digit. Below the exchange's $10 minimum,
  or without the margin, EXECUTE is disabled (grey, no click, no request) instead of green over
  a red warning.
- **Defaults that fit the account.** With a real account connected and nothing typed yet, the
  ticket and the R:R Box start from the account's equity instead of `NOTIONAL $1000` and `$50`
  of risk; a figure the person typed is never replaced, and a size above the equity is marked.
- **Signs.** A negative amount that rounds to zero is never printed as a green `+$0.00`.
- **Fee Saved and Price vs Arrival are two figures.** The card that called a 20 s drift of the
  price "Saved" is split: `Fee Saved` (guaranteed, what the maker fills saved against a taker)
  and `Price vs Arrival` (what the market did while the order waited).
- **`KERF fee saved` in the Execution Leak Audit.** The row was `Saved by VIP tier`, and an
  account on the Standard tier read a saving there after a FLATTEN ALL: the figure is KERF's fee
  at the Standard tier minus the fee charged, and an emergency close carries none. The row and
  its hint now say both sources (the tier's discount, the fee-free emergency closes).
- **Small things.** The hint `set the stop-loss price: the risk is measured to it` is shown once
  in `RISK % EQ.`; a `Chase + IOC` button that is off for its escalation parameter says why
  under the button, not only in a tooltip.

### Hotkeys

- **No default key on `Alt + Shift`, none on a digit.** On Windows `Alt + Shift` switches the
  keyboard layout and `Alt` focuses the window menu; `Alt + Shift + 1` (a close at market) sat
  one modifier from `Alt + 1` (a workspace). The passive keys are `Ctrl + Alt + letter`; Cancel
  all stays `Ctrl + Shift + X`, Flatten all `Ctrl + Shift + F`; Reverse Position, Cancel orders
  on this market and the four percentage closes have no default key. Keys are matched by their
  physical position (`KeyboardEvent.code`): the same on an EN and a RU layout. An old default
  that was never changed is moved to the new one once; a key the person chose, an `Alt + Shift`
  chord included, is kept and marked with a note in Setup -> Hotkeys.

### Layout

- **The chart has its room back.** At 1920x1080 the candle chart of the default workspace takes
  46-56 % of the window's height in every state of a session (it was a 214 px strip): 56 % with
  nothing open, 50 % beside a finished task, 46-48 % with a task working, 47-53 % with another
  order type picked in the form. PERP PULSE is one line.
- **Task cards are compact until they are opened, working or finished.** A working Smart Maker
  is its header (with `Cancel`) and the line of what it chases, a finished one its header and its
  `Fee Saved` / `Price vs Arrival` line; a TWAP, a ladder, a breakout entry and an iceberg fold
  the same way. `+` (or `Details`) opens the figures and the order feed, `-` folds them, and the
  choice is remembered, one for working tasks and one for finished ones. A folded card still
  says why its task failed and why its own button did not work.
- **Finished tasks no longer pile up beside the chart.** The newest one is a card while nothing
  works; every other one is behind one line (`+7 earlier finished tasks`, or `3 finished tasks`
  beside a working one) with `Show` and `Dismiss all`.
- **READY TO EXECUTE is one line.** The summary of a ladder, a TWAP, a breakout entry or an
  iceberg that is not started yet (the order, its leverage, its fees) stands in the row of the
  finished tasks' line instead of a 116 px card: with the card the chart had 44.6 % of a
  1920x1080 window, 39 % beside two finished tasks, and at 1280x720 the centre column scrolled.
  `Details` opens the card, `-` folds it, and the choice is remembered.
- **The task row is whole.** `DONE 0.19 / 0.19` and `DISMISS` are no longer cut between the
  centre and the bottom tabs: the list keeps to the room its column has, and a list that was
  opened and scrolls is fitted to whole cards and rests on a card's edge.
- **Nothing is drawn on top of anything on the chart.** Every text that hangs on a price (the
  position's entry, stops and take-profits, working orders, the Live R:R Box, the Binance /
  Coinbase reference tags, the last price) goes through one layout pass: a label that would
  cover another moves aside with a leader line to its true price, the reference tags merge into
  one (`Binance 39.512 · Coinbase 39.508`), all lines are painted under all labels, and what does
  not fit on a tiny chart is counted in a `+N` chip. The names of a Live R:R Box's levels and its
  plate stand on whole pixels across (their place comes from the time axis, a fraction of a
  pixel: the borders were painted across two columns and read as blurred).
- **The panel of a selected drawing stands under the chart, in view.** The chart gives the panel
  its room out of its own height (the candles of a chart with a Live R:R Box keep 340 px), so the
  box's RISK / ENTRY / STOP / TP fields and its `EXECUTE` are there the moment the box is drawn or
  picked: at 1920x1080 with nothing to scroll, in a smaller window with the centre column scrolled
  to them. No candle is cut by the panel, the tools above the chart stay as they were, and the
  panel's head is one line where it fits. Removing or unselecting the drawing gives the chart its
  height back.
- **EXECUTE of the Live R:R Box does not move as it turns on.** How the box goes out (`at the
  touch: Smart Maker...`) stood beside the button and the reason of a button that is off under
  it, so the panel lost a line the moment the plan was ready, the chart took the room a frame
  later, and the button and the fields moved 18 px down under the pointer. One line stands under
  the button in both states now. (Found by the full browser suite under load: a click measured
  in that frame missed the button.)
- **DOM on a small screen.** At 1366 px and narrower the left column is one panel with the tabs
  `BOOK | DOM | TAPE | X-RAY | MARKETS`: at 1280x720 the DOM shows at least seven levels a side
  (it showed two), and the pinned markets switch in one click.
- **Toasts cannot take a click.** They stand in a lane at the top centre under the banners; a
  card takes no pointer events (only its dismiss cross does) and the lane keeps out of the
  position's buttons and of ORDER ENTRY. The cross itself never stands on another control, one
  that lies under a dialog included.
- **EXECUTION LOG keeps 1000 rows.** The page showed the newest 120 and the core kept 300; both
  keep 1000 now (`GET /api/exec-log`), and at 1920 px the RESULT column is wide enough for its
  texts. In a wide table a sentence in ORDER / EVENT or RESULT takes a second line before it is
  cut (`FLATTEN ALL verified on the exchange: nothing of it is left` was cut beside an empty
  RESULT); a narrow window keeps one line a row. The full text is in the row's tooltip, and a
  click on a row shows it whole.
- **Switches look the same everywhere.** ON is the knob on the right of a bright accent track
  (the KERF lime), OFF the knob on the left of a dark one - in the L2 Replay Lab, in Setup ->
  Risk & Execution and for every other switch of the desk (they were slate-grey when ON).
- **Coinbase lead (BTC) says what it does.** It holds the Smart Maker for 5 s and cancels no
  plain resting limit order; the two Binance presets cancel the resting makers and hold 10 s.
- **The sandbox does not pretend.** `SETUP · SANDBOX` no longer highlights `MAINNET` or shows a
  made-up `$3.4M traded in the last 14 days`; it says the figures are simulated.
- **Accessible names.** `Capped IOC (safe)` and the `Execution hotkeys` switch are named by
  their own words, a group of buttons by its caption.

### Verification

- **Checked live on Hyperliquid Mainnet through the page itself.** The frozen browser-only binary
  was driven by clicks at 1920x1080 with no toast ever dismissed, at an exchange acknowledgement
  of about 1 s: 12 complete $12 HYPE round trips (Smart Maker in; CHASE EXIT, Chase + IOC, 100 %
  and three FLATTEN ALL out), `Shield ON` -> CANCEL ALL -> `Shield PAUSED` -> one click ->
  `Shield ON`, four BE presses whose tooltip equalled the exchange's trigger, the lock closed
  with no refused request and QUIT ENGINE ending the process. The 24 fills agree with
  `userFillsByTime` to the sixth digit, the browser's console recorded nothing, and the IP meter
  never passed 910 of 1200. Two earlier live runs of this version found what the entries above
  mark as "found by the first / second live run".

## 1.1.4 - 2026-12-03

The last engineering pass before live manual trading: every confirmed remark of the final review
is closed, and nothing else was added. No new strategy, panel or feature.

### Emergency paths

- **An emergency close carries no builder code from its first request.** v1.1.3 sent the stamped
  order first and a bare copy only after the exchange refused it - one more round trip to the
  exchange (up to about a second) in the one moment that has none to spare. Every round of
  FLATTEN ALL and FORCE FLATTEN (the pairs it closes and the spot it sells included), a guard's
  protective close and an exchange stop-loss now go out without the `builder` field at once.
  Opening orders and planned closes - a take-profit, a chase exit, a close from the position's
  row - keep the code, and lose it only when the exchange refuses it, as before.
- **`state.flatten.last.caps_pct` lists one cap per round sent.** One round used to report the cap
  twice (`[1.0, 1.0]` beside `rounds_sent: 1`); now `caps_pct.length == rounds_sent`.
- **FLATTEN ALL and the spot leg of a carry.** Closing only the perp of a delta-neutral carry left
  the account 100 % long spot in the middle of the move FLATTEN ALL was pressed for. New option
  `Unwind spot carry legs` (Setup -> Risk & Execution, on by default, and a checkbox in the
  confirmation): FLATTEN ALL sells the spot of a Cash & Carry pair AND the spot that hedges a perp
  short outside a pair (a carry after a restart, one built by hand) - an IOC inside the round's
  cap, without a builder code, for the hedged quantity and no more; a leg under $10 is reported
  as dust, not asked for in a loop. With the option off and spot or a carry on the account, the
  confirmation shows a red block - `ACTIVE SPOT / CARRY DETECTED: flattening perps alone will
  leave you naked long spot` - with a one-click `Include spot carry legs`, and the alert names
  the spot that was left unhedged. `POST /api/flatten-all` without `sell_spot` now follows the
  saved choice; the answer carries `spot_unwinding` and `spot_naked`.
- **A reduce-only Smart Maker BUY on a spot pair is refused.** Spot has no short and no
  reduce-only orders; such a request used to skip the gates of an entry (fresh market data, the
  Tilt Guard) and then went out as a plain buy. Not reachable from the page (the form never sends
  it); found by the core fuzzer when the process was stalled for seconds.

### Network

- **The beacon of the trading socket is BTC's `bbo`, not `allMids`.** `allMids` is one frame of
  about 26 KB with every mid of the exchange: parsed on the connection that also carries
  `orderUpdates` and `userFills`, it stood in front of them, and on mainnet it pauses for more
  than ten seconds by itself (measured 2026-12-03: two frames in 25 s, 12.5 s apart) - enough to
  raise a false `STALE_FEED`. BTC's best bid / offer is about 11 frames of 145 bytes a second,
  the longest gap under a second. The rule is unchanged: pongs alive and the beacon silent for
  ten seconds is a stalled fan-out. `state.feed_watchdog.beacon` shows the stream, its frames and
  its longest gap. On a desk that does not follow BTC a beacon frame goes no further than the
  watchdog.

### Anti-Snipe Shield

- **Binance is read on the exchange's own event time.** The leader of the `BTC shock` and
  `ETH shock` rules is now Binance's USD-M futures `bookTicker` (`fstream.binance.com`), whose
  quotes carry the event time `E`; the spot stream has none. The window of a `reference_move`
  trigger is counted on that clock: a socket that stalls and then hands over seconds of quotes in
  milliseconds puts them where they happened, so a slow drift stays a slow drift, and a real
  impulse right after a pause is read on its first quotes - the 250 ms of blindness after a pause
  is gone for this stream. A frame older than one already seen is dropped; a frame delivered
  late is history, not a signal. A venue without an event time (Coinbase, and Binance's spot
  pair when the futures host refuses the region) keeps the pause. The 50 bps USDT / USD guard is
  unchanged.
- **`BTC shock` and `ETH shock` say and do the same thing:** both cancel the resting makers on
  every market and hold the Smart Maker for 10 s (BTC shock used to leave the BTC makers). A
  rule saved earlier keeps its own scope, and the row's text is built from the saved rule.
- **The word `Shield` no longer overstates.** The per-order toggle reads `Anti-Toxic ON / OFF`;
  the Anti-Snipe Shield has a status of its own beside it: `Shield NO FEEDS`, `Shield OFF`,
  `Shield DRY (alerts only)` or `Shield ON` - the last only with the feeds on, a preset on and
  armed for live. A click opens Setup on the block.

### Unified account

- **The balance of a unified account is its spot USDC everywhere.** On a unified account the perps
  wallet reads `accountValue: 0.0` and a position's `liquidationPx` is `null`. Sizing by risk
  percent and the quick-size buttons, the Live R:R box, the Multi-Account equity and the account
  readout were audited on that exact profile (0.0 / 13.13 / null). One gap in the core: while the
  account's mode was not read yet, the figure was `$0`; an empty perps wallet with the balance in
  spot now reads as that balance. A position without an exchange liquidation price says
  `unified (no isolated liq)`.

### Post-Trade TCA

- **`SESSION FEE SAVINGS` and `SAVED BY MAKER FILLS` are one number.** They were two measures (the
  header added price improvement, subtracted KERF's fee and counted only four order types). One
  function now says what a maker fill saved against the taker fee, for every maker fill whatever
  sent the order, summed once in the core and shown by one formatter in both places.
- **`AVG WIN`, `AVG LOSS`, `EXPECTANCY` are counted on closed trades:** the entry fees (FIFO, pro
  rata to the size closed) and the funding of the closed lots are in each trade's net, so with
  nothing open the trades add up to `NET P&L` to the cent; what belongs to a position still open
  is shown apart.

### L2 Replay Lab

- The note under a result follows the queue model it was run with (`Fill-through model ... upper
  bound` only for `PESS.`), a result whose settings were changed since is marked `STALE - settings
  changed (re-run to update)` with the settings it was run with, the Anti-snipe switch off gives
  exactly zero shield retreats, and `SIZE FILLED` says how fills are modelled (partial at the
  order's price as the tape reaches it, whole when a print or the book moves through it: an L2
  estimate, not L3 precision).

### The page

- 1280x720, Clean: the BOOK IMPACT card is never cut by the form's foot, MARKETS shows at least
  three rows with the open market scrolled into view, the WORKSPACE row marks `CLEAN`.
- POSITIONS: the protective actions (SET SL, BE, PROTECT) and the closing ones (percent closes,
  REVERSE) are two separate groups; REVERSE never stands beside BE.
- ORDER ENTRY shows the order's summary once.
- Setup: the title says `SETUP · SANDBOX` on the simulated feed, the latency figure is gone from
  the header line.
- Hotkeys: no trading action sits on a single `Shift` any more (buy / sell `Alt+Shift+B` /
  `Alt+Shift+S`, breakeven `Alt+Shift+E`, the closes and join keys on `Alt+Shift`), `Reverse
  Position` has no default key; saved old defaults are migrated, keys chosen by hand are kept.
- Multi-Account Desk: a switch that is on looks on, and a group loss limit without `Flatten every
  account at the limit` says that it only pauses new copies.

## 1.1.3 - 2026-12-02

A failure-mode release under a feature freeze. Every layer of the stack was audited read-only
first (protocol, network, math, multi-account and restart, security, the page); what already held
and was covered by a test was left alone, and only confirmed gaps were changed. No new trading
module.

### Money, protocol, emergency paths

- **A close never fails on a fee.** Every order used to carry the builder code, FLATTEN ALL, an
  exchange stop and a chase exit included: with the builder approval revoked the exchange refused
  them all. A reduce-only order (and a spot sell) that Hyperliquid refuses for its builder code is
  now sent again at once without the code, in the same round, and the desk says so. An order that
  opens or adds never loses its fee.
- **An agent the exchange no longer knows stops everything at once.** "User or API Wallet ... does
  not exist." used to be one more rejection the engines retried against. The first one now holds
  every order inside the desk (nothing reaches the exchange, no IP allowance is burnt), puts the
  automation API on PAUSE BOTS and raises one alert that says to approve the agent again; sending
  resumes by itself when the approval is back.
- **The clock is checked at the start.** Nonces are the local time; a machine more than two
  seconds from Hyperliquid's clock is told so before its first order.
- **Canonical numbers.** `-0` can no longer reach the wire; tests pin trailing zeros, exponents and
  the five-significant-figure edge (`9.9999 -> 10`). A changed `szDecimals` in a metadata refresh
  is applied and announced.
- **FLATTEN ALL: dust is a status, not a loop.** What is left under Hyperliquid's $10 minimum is
  reported as `DUST (< $10)`; a market whose close was refused as under the minimum is not asked
  for again in that run. Every closing round stays reduce-only (now proven against a lagging
  account read).
- **Start-up check.** No algorithm of an earlier session is ever resumed. In LIVE the desk now says
  once what the exchange holds when it comes up (positions, resting orders, stops), and starts the
  automation API on PAUSE BOTS when anything is there.
- **Hotkeys that could kill.** `Esc` no longer cancels orders (it closes menus, cancels a drawing,
  clears a selection). `Cancel All Orders` moved from `Shift+C` to `Ctrl+Shift+X` and never fires
  while you type in a field; saved old defaults are migrated. New Setup option `Instant Flatten
  (no confirm)`, off by default.

### Network and state

- **STALE_FEED has a second contour.** The trading socket now also carries `allMids`. A connection
  whose pongs come back while that stream is silent for ten seconds (three times its own longest
  healthy gap, if that is longer) is a stalled fan-out behind a healthy socket: engines held,
  sockets reopened, orders and account re-read over REST.
- **Book snapshots are drop-oldest under a deep backlog** (2 000 market data messages waiting):
  only the newest snapshot of a market is handled. Account streams and requests already went first.
- **The API connection is kept warm** (one light read after 20 s of silence) and `prefer_ipv4`
  (kerf.toml, `KERF_PREFER_IPV4=1`) forces IPv4.
- **Two windows on one desk.** The first page controls; another is view-only (it may cancel and
  close, never start) until it takes control. `POST /api/ui/takeover`, frame `ui_sessions`.

### Math and engines

- **BE counts funding.** The breakeven stop adds the funding the position has paid since it was
  opened (`cumFunding.sinceOpen`) to the fees.
- **Maker Chase backs off in a reject storm:** from the fourth post-only reject in a row the wait
  doubles (250 ms ... 8 s), and never more than five rejects in a second.
- **Anti-Snipe** does not read a drained backlog as a fast move (a burst after a gap longer than
  the window), and does not read a USDT venue that stands more than 50 bps from Coinbase's USD
  price while Coinbase quotes.
- **Multi-Account Desk.** A copy too small to send ($10 minimum) is owed and added to the
  follower's next copy on that side. A follower left on the other side of the market from its
  leader raises `GROUP DIRECTION DESYNC`; `POST /api/copy/align` closes its position there.

### Page and texts

- The sandbox header says `SANDBOX · SIMULATED FEED` (no lit MAINNET, no ping); one execute button
  in ORDER ENTRY; `SESSION FEE SAVINGS` shows small savings; `Attach Exchange Stop` is whole at
  1280x720; `STRESS TEST` is a Labs tab; MARKETS opens on the open market's segment; Funding Guard
  is off by default and 8 h when switched on; markout labels and the scale bar no longer overlap;
  a dragged order line freezes the scale, cancels outside the chart and is not sent for an order
  that is gone; the Live R:R box marks a cross-margin estimate as approximate.
- Honest wording: the interface is a native WebView page, the engines a separate Rust process; a
  trade-only agent cannot withdraw, and a leaked key can still lose funds through trades; the dead
  man's switch removes exchange stops and take-profits too.

## 1.1.2 - 2026-12-02

A polish and hardening release under a feature freeze: no new trading module. The page is calmer
in LIVE and easier to read in Setup, the website sandbox cannot be taken for real trading, and
four holes a hard review found in the execution core are closed and proven - on the mock exchange
and, where it could be done without risk, on Hyperliquid mainnet.

### Execution core

- **The connection watchdog listens to the protocol, not to the market.** `STALE_FEED` used to trip
  after five seconds without a market-data event on the trading socket. That socket follows only
  the markets in use, so a quiet HIP-3 book or an illiquid coin looked like a dead connection: the
  desk dropped and reopened its sockets and held the engines for nothing. Every socket now sends
  Hyperliquid's `{"method":"ping"}` every two seconds and counts the `{"channel":"pong"}` - and any
  other frame - as life. A quiet market with a live pong never trips and never reconnects; a
  socket that returns nothing at all still trips at five seconds, all three sockets are reopened,
  and new entries stay held until orders and account were read over REST. The transport's own
  timeout went from 45 s to 6 s.
- **The check after CANCEL ALL is quick and holds nothing up.** It waited a fixed 700 ms and then
  read the open orders of every dex one after the other (2.1-2.3 s on mainnet). The first look now
  comes 200 ms after the exchange answered the last cancel of the press, every dex is read at
  once, further looks come only when something was left (250, 400, 650 ms, ...), and the whole
  check ends after eight seconds at the latest. `state.panic.verify.check_ms` is the time from
  that answer to the verdict. Measured on mainnet with three resting orders: 521 ms.
- **FLATTEN ALL is a two-step protocol with a slippage cap you choose.** Until now the closing
  IOC was bounded 0.5 % from the touch, and a position a thin book did not take inside that was
  left open without a word. Step 1: CANCEL ALL, then reduce-only IOC orders inside the `Flatten
  Slippage Cap` - 3 % by default, 0.1-10 %, in Setup -> Risk & Execution - as `Capped IOC (safe)`
  or `Escalating IOC: 2% -> 5% -> 10%`; every cap is measured from the price at the first round,
  and the first round goes out as soon as the cancels are answered instead of 1.2 s later. Step 2:
  what is still open after the last round, read from the exchange, is a red `RESIDUAL POSITION
  REMAINS` with its size and a one-click `FORCE FLATTEN (10% CAP)`. `GET` / `POST
  /api/flatten/config`, `POST /api/flatten/force`, `state.flatten`.
- **No ghost order after a lost frame.** If the exchange answered a cancel and the order stream
  never closed the order (or the cancel was refused as "never placed, already canceled, or
  filled" for an order the desk still listed), the order stayed in the list until the next
  periodic check, up to a minute, and a fill nobody announced was attributed late. The desk now
  drops the order and reads orders and fills over REST 1.2 s (0.25 s after a refusal) later.
- **REVERSE with "keep stop" keeps the stop a task left, at the right distance.** Only a stop set
  on the position itself was carried to the new side; the exchange stop of a finished Smart Maker
  was not. And the new stop's distance was measured from the mid, not from the price the new
  position was really opened at - on a running market, filled in pieces, those differ. Both fixed:
  the distance is taken from the opening order's own average price.
- **Multi-Account Desk: Copy Stagger and one count of the address's allowance.** The copies of
  one fill leave a set gap apart (0-100 ms; 25 ms by default from three followers on), so a burst
  from one IP address arrives as a short queue. The REST weight of every desk of the process is
  counted in one place (`state.rate_guard.ip_429.weight_60s` of 1200 a minute); above 80 % of it
  the gaps widen to at least 100 ms, above 95 % to a second.

### The page

- **LIVE is calm.** The full-width red strip under the header and the red "real orders" captions
  under the submit buttons are gone. LIVE on mainnet is one tidy amber segment with a status dot
  in the header (a pop-out window carries a small chip of its own). Red is for errors,
  `STALE_FEED`, rate limits and FLATTEN ALL. The confirmation asked when going from PAPER to LIVE
  is unchanged.
- **Setup reads at a glance.** Every setting is a card of its own with a brighter name and a
  quieter description, under group headings (Execution, Safety, Market Feeds, Automation, ...),
  on all tabs, Basic and Advanced.
- **Seven rough edges of the v1.1.1 screenshots**: the doubled `AUTO` of Crash Mode; two "Quick
  start" blocks on one tab (the second is `Python starter client`); `VAH / POC / VAL` plates over
  the footprint's numbers (now tags on the price axis); the cursor's time badge over a tick label
  and markout tags pressed against the price scale; the X-Ray tape's footer stuck to the last
  row; truncated metric titles in the L2 Replay Lab; the `SANDBOX: simulated fills` line cut off
  in Order Entry and a squeezed chart under the Live R:R Box.
- **Experimental / Labs modules are off by default.** KERF Script, News-to-Trade, Pairs / Spread
  with the Edge Radar's arbitrage rows are behind one switch in Setup -> Workspace (one click, no
  restart). A new profile starts as the execution core: chart and order flow, DOM, Smart Maker /
  Ladder / TWAP, Anti-Snipe Shield, Crash Mode, Positions, Post-Trade TCA, Multi-Account Desk, L2
  Replay Lab.
- **Honest words.** The button that opened `signing.rs` no longer reads as if the binary proved
  itself: do not take the binary's word - read the code in the public repository, build the Linux
  binary from `Dockerfile.headless` and compare its SHA-256, or run `kerf --headless` on a machine
  with no wallet of yours on it. Pairs, Cash & Carry and the Edge Radar say what they are for -
  funding and basis over hours and days, not sub-second arbitrage - and the two-legged entry
  carries a `Legging Risk` badge. The Multi-Account Desk says that followers on a thin book move
  the price against each other and share one IP limit.

### Website and /demo

- **The sandbox never wakes a wallet and never goes LIVE.** In `/demo` the page does not touch
  `window.ethereum`, and LIVE / MAINNET (the header switch, Setup's "Unlock & Go Live on Mainnet",
  the wallet step) opens a note instead: this is an isolated simulation in the browser with no
  way out to the network; to connect a wallet and trade on Hyperliquid mainnet, download the local
  KERF - with a `Download KERF` button. A simulated account is preset, so Setup and the VIP Fee
  Tier card can be looked at without any wallet.
- The first screen of `/demo` gives the chart more room.
- The landing page's licence wording was checked against the `LICENSE` file.

### Verification

- Mock exchange, new tests: a quiet market for 12 s with a live pong (0 reconnects, 0
  `STALE_FEED`; the same test fails on the v1.1.1 watchdog at 5.2 s); FLATTEN ALL in a book that
  takes the position, in a thin book (the residual, then FORCE FLATTEN) and escalating; a cancel
  racing a full and a partial fill nobody announced; REVERSE with "keep stop" through six partial
  fills at six prices; a funding charge followed by auto-deleveraging (the stop follows the size
  that is left); four followers copying one fill 60 ms apart.
- Mainnet, far post-only orders only (0 fills, balances identical): the desk's own HTTP endpoints
  over a real LIVE core - a 1-click order moved with `/api/orders/move` and canceled alone, a
  Scaled Ladder of three with `/api/cancel-all` (epoch, PAUSE BOTS, REST check clean), the dead
  man's switch refused by the exchange under its volume threshold and not asked again, 77 of 77
  fills of the last 30 days in `/api/fills/history` without a double, the reference feeds on for
  15 s and off again.
- Mainnet, one micro cycle with real fills, allowed by the owner for a single run: 0.18 HYPE
  bought as a maker, the desk's position equal to `clearinghouseState`, FLATTEN ALL flat in 1.2 s
  with the REST check clean, history and Execution Leak Audit equal to the exchange's fills; cost
  $0.012.

### Behaviour changes to know

- FLATTEN ALL's cap is 3 % by default (it was a fixed 0.5 %): it closes more in a fast market and
  can pay more for it. Set the cap you want in Setup -> Risk & Execution.
- A new profile shows no Pairs, Edge Radar arbitrage, News or Scripts until Labs is switched on.
- Sockets ping every 2 s (was 15 s): about 90 small frames a minute across the three sockets,
  far inside Hyperliquid's WebSocket limits.

## 1.1.1 - 2026-12-02

A hardening release: no new product features. The execution core is made safe against the edge
cases below, the arithmetic was checked against live Hyperliquid mainnet answers, and the texts say
what the desk does and no more.

### Execution core

- **Wallet quota is charged per action.** Hyperliquid counts every order and cancel of a batch
  against the address budget (`userRateLimit`), not the HTTP request that carries them. The rate
  guard now does the same: a ladder of 20 orders costs 20. Each send takes its weight off the
  budget at once, and the next `userRateLimit` answer replaces the estimate, less what was sent
  after it was asked for.
- **Panic reserve.** 15 % of the largest budget seen in the session (never fewer than 300 actions,
  never more than 5,000) is kept for CANCEL ALL, FLATTEN ALL and Anti-Snipe. Smart Maker, ladders
  and the copier are slowed at twice the reserve and paused at the reserve; the header says which
  (`quota low`, `quota: reserve`). Cancels, stops and reduce-only exits are never refused.
- **Two limits, told apart.** "Too many cumulative requests" is the wallet's quota; HTTP 429 is
  the IP address's weight, which on a shared VPS address can be another tenant's traffic. They have
  separate counters, alerts and header states (`state.rate_guard.wallet_quota`,
  `state.rate_guard.ip_429`, both in Diagnostics and in the automation API's status). A quota
  refusal starts no IP push-back: cancels still go out at once, exits one every ten seconds, as the
  exchange allows.
- **Panic epoch.** CANCEL ALL, FLATTEN ALL and an Anti-Snipe action each start a new epoch. What an
  older epoch decided and has not reached the exchange is dropped where orders are sent: a command
  of an engine that existed when the switch was pressed (if it could add exposure), and a request
  of the automation API, a script or the copier that was admitted before it (`panic_barrier`). A
  copied order keeps the part that closes. Cancels, reduce-only orders, a pair's hedge and a
  pair's close always pass.
- **CANCEL ALL and FLATTEN ALL put the automation API on PAUSE BOTS** when it is on. A bot that
  sends its next intent a moment after the kill switch is refused until RESUME BOTS. (Behaviour
  change: before, only the tasks were canceled and a new intent ran.)
- **The kill switch is verified against the exchange.** After CANCEL ALL or FLATTEN ALL the desk
  reads the open orders over REST (with a fresh account snapshot), cancels again whatever survived
  the cancel (an order placed or modified in the same instant) and looks again until the book is
  clean, six looks at most. Exchange stops and take-profits stay. The outcome is in the execution
  log, in `state.panic` and in the header (`CANCEL ALL: verifying / sweeping / clean / N left`).
- **Watchdog of a silent socket (`STALE_FEED`).** A market data connection that stays open and
  says nothing for five seconds is now dropped and opened again at that moment (before: after the
  transport's own 45 s). In live mode the engines stay held until the open orders and the account
  have been read over REST after the reconnect (`state.feed_watchdog`).

### Arithmetic, checked against mainnet (read-only)

- Price grid and lot: 264 live books, 3,165 resting levels, 5,808 off-grid inputs in three rounding
  modes and 1,848 sizes against an independent reference of the exchange's rule; the Rust core and
  the page agree with it to the last digit.
- **Fixed: the liquidation estimate of the Live R:R box when it adds to an open position.** It was
  worked from the average entry with today's account value; the exchange works from the price of
  the moment. The estimate was off by about the distance between the two. The rule is now held to
  the exchange's own `liquidationPx` of 65 live positions.
- Fees, the VIP tier, breakeven, the Execution Leak Audit and My Fills were recomputed on 77 real
  fills and their funding: the exchange's `fee` already holds the builder's share and is never
  taken off twice; nothing else needed a change.

### Texts and build

- L2 Replay Lab says in its header and beside the markout that it is an L2 approximation, not L3
  FIFO matching, and that its adverse selection is an upper bound.
- The website and the README lead with what the desk guarantees (no browser freeze in the order
  path, CANCEL ALL ahead of queued market data, keys on a headless VPS, the fee tiers). The
  microsecond figures are in the benchmarks section only.
- `Dockerfile.headless`: a pinned, path-remapped Linux x86_64 build in one command, with
  `docs/reproducible-build.md`.

### Verification

- **The silent-connection watchdog is tested end to end.** The mock exchange can now keep its
  sockets open and stop writing to them (`silence_sockets`). The test: five seconds of silence,
  `STALE_FEED`, the desk drops the silent sockets and opens new ones, a new entry is refused
  while the account cannot be read over REST, the hold ends once open orders and account were
  both re-read, and a fill that happened during the silence is counted once. The watchdog now
  reopens the two display sockets (wide book, radar) together with the trading socket; before,
  they stayed frozen until the transport's own 45-second timeout.
- **`kerf doctor` checks 22 request formats**: `setReferrer` was the one action the desk sends
  that the command did not sign. 22 of 22 on testnet and on mainnet on 2026-12-02.
- **Run on Hyperliquid Mainnet on 2026-12-02 with orders that cannot fill** (post-only buys 28 %
  and 29 % below the best bid, about $11 each; 0 fills, balances unchanged): an order with the
  `builder` field read back from `openOrders` to the last digit, re-priced two ticks with
  `batchModify` and canceled, each step costing exactly 1 of `userRateLimit`; and the CANCEL ALL
  of a real LIVE core over two such orders: panic epoch 0 -> 1, the core's own REST check
  "clean" on its first look, `openOrders` empty. The probes are ignored tests
  (`verify_live_probe.rs`, `core_live_probe.rs`) that read the agent key into memory only.

## 1.1.0 - 2026-12-02

The Grand Upgrade, listed first under Added: volume-tiered fees with a referral code that waives
KERF's fee for high-volume accounts, a redesigned Setup, a Setup switch for the read-only market
feeds, chart overlays with a Live R:R box and drag-to-modify, the Execution Leak Audit, a headless
desk with intents and PAUSE BOTS, Crash Mode and the Anti-Snipe Shield, the Multi-Account Desk and
the L2 Replay Lab. All of it is tested against the paper engine, the local mock exchange and the
browser sandbox; none of it has been run with real orders on Hyperliquid (README, "What is and is
not verified"). The work done after 1.0.0 that was waiting for this release follows it.

The desk in a window of its own, a keyboard path to every feature, locally recorded order flow on
the charts, and the order types of a full execution terminal. `kerf.exe` still connects to the two
Hyperliquid API hosts and nothing else by default; reference prices from Binance, Bybit, OKX and
Coinbase come only with `--allow-reference-feeds` or the switch in Setup, which asks first. The
order paths of this section are tested against the paper engine and a local mock of the exchange
over real HTTP and WebSocket, and eleven scenarios of them were run with real funds on Hyperliquid Mainnet on 2026-12-01 through the desk's
local API (README, "What is and is not verified"): the account bound after the start and taken LIVE
without a restart, Smart Maker with Chase Exit, Adaptive Slice, a scaled grid moved and canceled,
Iceberg, exchange triggers with a take-profit ladder, partial closes, a pair, Cash & Carry through
a funding hour, the dossier, Tilt Guard, and the journal's CSV equal to the exchange's fills to the
sixth decimal. The chart, the workspace, Setup and the hotkeys were driven in a browser against a
paper desk on live mainnet data, not with real funds.

### Added
- Volume-Tiered VIP fees. KERF's builder fee follows the account's 14-day volume on Hyperliquid:
  0.5 bps (0.2 bps on HIP-3 growth-mode markets) below $25M, 0.2 bps on every market from $25M
  (Pro), 0.1 bps from $100M (Desk). An account in Pro or Desk that joined through KERF's referral
  code (`KERF`, <https://app.hyperliquid.xyz/join/KERF>) pays 0.0 bps: its orders carry no
  `builder` field and the exchange pays KERF through its referral program instead, while the
  account's own cumulative traded volume is below $1B (from $1B on the Pro or Desk rate applies again). A
  Standard account pays the standard schedule with or without the code. The boundaries are exact
  ($25,000,000 is Pro, $100,000,000 is Desk, $1,000,000,000 is "cap reached"); a volume that was
  never read or is older than 24 hours is Standard. The rule is `effective_builder_f` in
  `crates/hl-core/src/builder.rs`; the absence of a builder field is a typed answer (`VipWaiver`,
  `FeeStamp::waived`) that nothing else can produce in a release build, and the tests of all three
  crates check it. What you approve is unchanged: `0.005%` covers every tier. The core reads
  `referral` and `userFees` (the last 14 `dailyUserVlm` rows) off the trading thread at start and
  every 10 minutes and keeps them in `kerf-fee-tier.json`; the paper engine prices its simulated
  builder fee by the same rule. New: `GET /api/fee-tier`, `POST /api/referral/apply` (`setReferrer`
  through the approved agent, LIVE only, code `KERF` only, refused in words in PAPER or for an
  account bound to another code), `builder.vip_tier` in `hello`.
- Setup's Account & Mode, redesigned: one quiet strip that says what the desk is, three steps
  (Wallet, Trade-Only Agent, Go Live) as tiles with one status pill each and exactly one main
  button, every failure as one block that names the fix (with Retry where retrying is the fix),
  and a `VIP Fee Tier` card once an account is connected: the tier, KERF's fee now, the 14-day
  volume on a scale to $25M and $100M, the state of the referral code, `Apply Code KERF` while the
  account has none, the join link and the rules in words. Buttons are in sentence case.
- `Enable Read-Only Market Feeds` in Setup, Feeds & MCP: the reference feeds (Binance, Bybit, OKX,
  Coinbase), Perp Pulse and News-to-Trade can be switched on without a restart and without the
  command-line flag. The switch opens a dialog that says in three plain points what is read, lists
  the hosts and asks first; the choice is saved in `kerf.toml` (`reference_feeds`) and applied in
  place (the feeds start for the selected market, and turning it off drops them); until you agree
  the desk makes no request outside the two Hyperliquid hosts. `--allow-reference-feeds` still
  works and wins. `GET` and `POST /api/reference-feeds`; turning it on without `consent` answers
  `400 consent_required`.
- Names in X-Ray: a built-in list of 200 public vault and account names, compiled into the page
  from Hyperliquid's own public stats endpoints on 2026-12-01 (the page never fetches it); your own
  tags, kept in `kerf-prefs.json` (section `whale-tags`), come first.
- Where the desk keeps its files: `--config`, then the `KERF_CONFIG` variable, then a `kerf.toml`
  (or `hl-edge.toml`) next to the executable when that folder is no system or program folder and a
  file can really be written there, else your user folder (`%APPDATA%\kerf`,
  `~/Library/Application Support/kerf`, `$XDG_CONFIG_HOME/kerf` or `~/.config/kerf`). The working
  directory is never searched, so a shortcut that starts in `C:\Windows\System32` no longer fails
  on its first save. A config in a program folder is copied once into the user folder when that has
  none; key files are never copied (the log names them).
- A taken port says who holds it: a KERF desk of another config folder (where to reach it, QUIT
  ENGINE, `--bind`), a desk that is quitting (wait), or another program (the `netstat` or `lsof`
  line that finds it). `GET /api/health` also says whether the desk is `stopping`.
- Chart overlays, all off on a fresh profile and all one canvas layer each, none of them sends an
  order: Walls (the book's resting walls, in dollars or as a multiple of the median level, as runs
  while they last), Whale Liq (the liquidation prices of the positions X-Ray has read, one tag per
  wallet, nearest first), Ghost (a dashed lead-lag line of Binance's or Coinbase's price against
  Hyperliquid's, tagged with the gap in bps; it asks for the feeds' consent), Whales (bubbles for
  large prints, a click opens the dossier) and My Fills (your fills with their +5 s and +30 s
  markouts). With every overlay, a Live R:R box, the CVD pane and the OI + Funding pane on at
  1920x1080 a headless Chrome test measured 60.4 frames a second, no frame over 33 ms.
- Live R:R box on the chart: stretch it from the entry to the stop and the targets; an on-canvas
  panel shows the size, the risk, the R:R, the net P&L at your VIP tier, the average entry, the
  estimated liquidation (`liq ~`, Hyperliquid's published formula) and the fee rates; `EXECUTE`
  sends the entry with the exchange stop and take-profit ladder (at once in PAPER, after a
  confirmation in LIVE unless 1-click is unlocked; the Tilt Guard's lock refuses it).
- Drawing tools in one row of six (horizontal line or ray, trend line, zone, anchored VWAP,
  Measure, R:R) with `More` for the rest; the magnet (`M`, `Ctrl` turns it over for one gesture);
  Auto Key Levels (`L`: previous day's high and low, the Asia, London and New York ranges, POC /
  VAH / VAL); a CVD pane and one pane with open interest and funding.
- Drag-to-Modify: a dragged order line snaps to a candle's wick or body with the magnet or `Ctrl`;
  its plate shows the new price, the move in bps, the size, and the P&L after fees at the account's
  VIP tier (for a limit order against the position's entry when it closes or reduces it, its
  notional and fee when it opens); with 1-click locked a release asks first in the desk's own
  dialog, and `Esc` lets go and sends nothing.
- My Fills from the exchange: `GET /api/fills/history?coin=` returns the account's fills of the last
  30 days from `userFillsByTime` (paged, the newest 2,000 kept), merged with the session's fills
  without duplicates and cached for 60 s per account; the chart asks once when a market opens and
  again after 60 s, so entries, exits and markouts stay on the candles after a restart. Without an
  account, or when the read fails, it answers the session's fills with the reason.
- Crosshair Sync for two and four charts (a `Sync` button, `Alt+Y`); an info line in the chart's
  header (funding per hour, the countdown to the next hourly payment, 24 h volume, spread in bps);
  the position's quick buttons `BE`, `25%`, `50%`, `Flip` on the chart's entry line and in each
  positions row. `BE`'s tooltip previews the stop and the round-trip bps (`GET
  /api/positions/breakeven?coin=`, which sends nothing); `25%` and `50%` are a Chase Exit of that
  share (`fraction` on `POST /api/positions/chase-exit`) or a market reduce-only close when the
  switch next to `+IOC` says so; `Flip` is Reverse.
- Hotkeys: 66 actions (the 62 of the list below plus four more). New defaults: `M` toggles the
  magnet (it was `Alt+M`), `L` Auto Key Levels, `Alt+Y` Crosshair Sync, `Shift+A` and `Shift+D`
  Quick Close 25% and 50%; `Shift+E` (breakeven) and `Shift+R` (reverse) are as before.
- Execution Leak Audit in ANALYTICS: a folded section with one sentence (`Main leak this session:
  ...`) and, open, four cards for the range you chose: Maker vs taker fees, Adverse selection (the
  +5 s and +30 s markouts of maker fills), Funding impact, and Slippage & stop overrun. The main
  leak is the largest positive cost; a number the journal does not hold is a dash. Journal fills
  gain `decision_px` (the mid when a taker order was sent) and `trigger_px` (the trigger of a stop),
  which is why older fills show no slippage. `GET /api/analytics/tca?range=session|7d|30d|all`.
- A headless desk for bots: `kerf run --headless --api --paper` builds nothing for a page while none
  is attached, `--api` and `--mcp-server` switch the automation API and the MCP server on for one
  run without touching `kerf.toml`, the start banner names the token files (never a token), and
  `kerf attach [--print]` opens a page on the running desk. Intents (`POST /api/ext/v1/intents`:
  `smart_maker`, `chase_exit`, `scaled_ladder`, `twap`, idempotent by `client_id`, with `GET`
  and `DELETE /intents/{id}`), `POST /pause` and `/resume` (PAUSE BOTS), the stream topics `intent`
  and `bots`, and `bots` in `GET /state`. A `BOTS` chip in the top bar (only while a program has
  a task running or the API is on in a headless desk) lists the tasks, with `PAUSE BOTS` and
  `FLATTEN ALL`. `examples/extensions/kerf_client.py`, also copied in one click from Setup, Feeds &
  MCP, Quick Start.
- Crash Mode: when the market data of the trading feed surges (250 events a second and four times
  its slow baseline, held for 300 ms) the core pushes the secondary topics four times less often and
  the page repaints its secondary panels together at about 16 frames a second with the chart's heavy
  effects off; the order ticket, the top of the selected book, positions, orders and the emergency
  buttons are not slowed, and requests and exchange answers are handled before queued market data
  (a core test in a debug build: CANCEL ALL behind 40,000 queued book updates, answered after 2
  of them were handled). A `CRASH MODE` badge; Auto or Always off in Setup, Risk & Execution; `GET` and
  `POST /api/crash-mode`.
- The Anti-Snipe Shield: a `reference_move` rule trigger (a leading venue's price of BTC, ETH or
  another leader moved by a number of bps inside a window, judged when the quote arrives, not on the
  rules' one-second tick) and two actions, `cancel makers` (`alts`, `all` or the rule's market; never
  stops or take-profits) and `pause Smart Maker` (1 to 300 s). Three presets in Setup, Risk &
  Execution, all off, each an ordinary rule: BTC shock (Binance, 15 bps in 2 s), ETH shock (Binance,
  20 bps in 2 s), Coinbase lead (BTC, 12 bps in 1.5 s). They need the read-only market feeds and say
  so otherwise. In a debug build against the paper engine a leader's quote to the requests built
  took 3.4 to 6.4 ms.
- The Multi-Account Desk, in DESKS and only while two or more accounts are saved: one leader and 1 to
  7 followers, each sized by Equity % or a multiplier (`0.5x`, `1x`, `2x`, Custom 0.01x to 10x) with
  optional caps per trade and per position; a preview of what each follower would do with the
  leader's last fill and why a size is clipped or skipped; a shared daily loss limit for the group
  that stops copying, cancels every account's orders and, by default, flattens every account;
  FLATTEN ALL ACCOUNTS (two steps, also in the palette) with a per-account report; a follower must
  have its own verified agent, and the page says which account lacks what. Each follower's orders
  carry its own account's VIP tier. A sub-accounts block lists a master's sub-accounts with their
  equity and an `Add to Multi-Account Desk` button (`POST /api/copy/followers/add`;
  `POST /api/accounts/discover` rows gain `equity_usd`, `withdrawable_usd`, `in_group`). New
  routes: `POST /api/copy/preview`, `POST /api/copy/flatten-all`.
- The L2 Replay Lab: `kerf record --coin BTC --minutes 30` (or `Record L2` in a collapsed block of
  SCRIPTS / BACKTEST) records every book and best-price update and every trade the desk receives for one market into a versioned `.kl2` file
  (delta-coded frames with a CRC each, compressed with a Zstandard encoder written for KERF and
  checked against the in-tree decoder and a reference implementation; a truncated file is read to
  its last whole frame; writing never holds up the core; at most 240 minutes or 256 MiB a
  recording, 2 GiB a folder). `kerf replay <file>` replays it deterministically with an explicit
  queue model (trades eat the queue ahead of you first, cancellations split by a stated model, fill
  through, one-way latency, post-only refusals, fees at a tier) and reports the fill rate, the net
  P&L after fees, the drawdown, the +5 s and +30 s markouts and the lost cancel races, for the
  desk's real Smart Maker or a plain join; the panel can compare latencies 0, 50 and 200 ms. It is
  a model, not a promise of fills. `GET /api/l2/status|recordings|replay`, `POST
  /api/l2/record/start|stop`, `/recordings/delete`, `/open-folder`, `/replay/start|cancel`.
- At `/demo` the sandbox opens in a "wow" start: simulated Binance and Coinbase quotes for the
  Ghost line, Walls, Whale bubbles and a Live R:R box on the chart. `?wow=0` refuses it, `?wow=1`
  asks for it elsewhere, and a visitor's own saved choices win.
- Mainnet LIVE unlocked from the desk: Setup's Go Live step opens the lock behind a dialog that
  shows the account, its balance and the risk limits in force and wants two ticks and the word
  `LIVE`; the desk writes `allow_mainnet_live = true` into `kerf.toml` (atomically) and switches
  to LIVE without a restart. `Lock to PAPER` closes it again in one click. Only the desk's own
  page can ask for it (`POST /api/live/unlock`, `/api/live/lock`): the automation API, webhooks
  and MCP cannot. `kerf mainnet-live unlock | lock | status` does the same from a terminal, and
  the file can still be edited by hand.
- Setup's wallet step reads an address before it is saved: its role (master, sub-account, or an
  address that cannot trade) and its balance from Hyperliquid (`POST /api/accounts/preview`), and
  `Open config folder` shows where `kerf.toml` lives.
- Setup's Account & Mode is three steps, Wallet, Trade-Only Agent and Go Live. Each step has one
  status (Ready, Action needed, Locked, or Checking until Hyperliquid has answered) and the tab has
  one main button, the next thing to do. A bound account is a card (name, address with Copy, type,
  what is available) with Switch and Add account; the two approvals are one button, Approve in
  Wallet (1-Click), with the addresses and rates under Technical details. A desk without an
  account opens Setup by itself once, and `Skip & Try PAPER Mode` leaves it in PAPER. ADVANCED
  adds the saved accounts, the agent key, the fee tier, the mainnet lock as a switch, the start
  flags and the config folder. Risk & Execution and Feeds & MCP are rows, one line and one control
  each, with the long text under Details; a search hit inside a folded Details opens it.
- Order Entry reads in groups (order type and side, amount with the market's leverage, protection,
  execution) and ends in a summary that is always there: the size in coins and dollars, the margin
  at the market's leverage, the risk at the stop in dollars and in percent of equity (or "no stop:
  risk is the whole position"), and the fee line from the account's own tier, `Maker 1.50 +
  builder 0.50 = 2.00 bps vs Taker 4.50 bps -> save $0.25 (2.5 bps)`, which says so when the
  maker side is not cheaper. The button under it names the side, the size and the order type, and
  stays on screen with the summary when the panel is shorter than the form; a ladder, a Passive
  TWAP, a breakout entry and an iceberg keep their button in view the same way. Nothing in the
  ticket moves when a position opens or closes, a task starts or finishes, or a press is refused.
- A working Smart Maker or Chase Exit says what it does: `CHASING BID 60,664`, how often it
  re-quoted, what it has saved against a taker so far and what it would save fully filled, from
  the task's own numbers. The order it moves carries the tag `CHASING BID` / `CHASING ASK` in
  the book and the DOM, and every resting order of yours is marked at its price with its side
  and size.
- DOM and book: the row under the cursor is lit across its width with the depth to it, the
  imbalance (OBI) is a centred bar with both shares, and 1-click has two states that cannot be
  mistaken: `1-CLICK OFF` with a lock, where a click copies the price and sends nothing, and
  `1-CLICK ARMED · $100` in amber, where a row shows which side and size a click would send.
- X-Ray tape: one line a print, with a badge for what the account did (OPEN / ADD LONG or SHORT,
  REDUCE, CLOSE, FLIP, LIQ, VAULT), the size with a bar against the largest on the tape, size
  chips and a whales-only switch that are kept, Mirror and Fade on hover or focus, and the rows
  walked with the arrow keys. A click opens the wallet's dossier in place: each position on a
  scale from its liquidation price to its entry with the mark on it (amber under 10%, red under
  3%, or "no liq" for a well covered cross position), one line for an account that holds nothing,
  and Mirror and Fade that fill Order Entry with the market, the side and your own size and send
  nothing.
- The top bar shows the room left before a Tilt Guard limit, the day's loss against its limit and
  the losing streak against its count (calm, amber from 60%, red from 85%), and a click opens the
  guard's settings; a lock still takes its place and counts down.
- Command palette: Unlock Live Mode (it opens Setup's dialog and sends nothing itself), Lock to
  PAPER, Switch account, Toggle Tilt Guard, Reset chart and Flatten All (asks first) are commands;
  Home, End, PageUp and PageDown move through the rows, and a row that cannot run says why.
- Chart: the lines of orders, stops and take-profits stay on their price while the chart is
  panned, zoomed or its axes are dragged (the chart measures the distance of every line from its
  price at draw time; 0 px at display scales of 100%, 125% and 150%). A line that can be moved
  shows the row-resize cursor over a zone of 6 px (8 px at its grip), its plate follows with the
  price, the P&L after fees and the R:R, Esc puts it back and sends nothing, and a release sends
  exactly one move. The order a Smart Maker or a Chase Exit is moving carries the same
  `CHASING BID` / `CHASING ASK` tag on the chart as in the book, and follows each re-quote.
- CLEAN, SCALPER and ORDERFLOW fit the window they are opened in: under 880 px of height
  (1280x720, 1366x768, 1536x864) each has a compact arrangement in which the DOM has a column of
  its own with at least twelve rows of the ladder and the rest is tabs; the chart's controls are
  one row, and its drawing tools open over the chart when pressed.
- A chart that is moved by hand: drag anywhere on the pane to pan in time and price at once, the
  wheel zooms around the bar under the cursor (`Shift` pans, `Ctrl` zooms the price), the price
  and time axes are dragged to stretch their scale, a double click returns to Auto, and a small
  bar on every chart holds Auto, Fit, Reset (`Alt+R`) and Lock (the price-to-bar ratio). A card
  names the four gestures the first time a chart is shown.
- Trading on the chart: `Shift`+click rests a limit order at the clicked price, `Shift`+`Alt`+
  click a stop entry; orders, exchange stops and take-profits, take-profit rungs, waiting entries
  and the levels of a scaled grid are dragged by their lines, with a plate that shows the price,
  the size in coins and dollars, the distance from the last price and the estimated P&L after
  fees while the line is held.
- A workspace built by hand: every part of the desk is a panel that is dragged to split the
  screen or to join another as a tab, resized by its divider, maximised, popped out or closed;
  `+ Panel` adds one. `CLASSIC` (the four pages as before, the default), `CLEAN`, `SCALPER` and
  `ORDERFLOW` are built in; layouts are saved under names without a limit on their number,
  renamed, duplicated, exported and imported as JSON, and the screen comes back after a restart.
- Setup in five tabs (Account & Mode, Risk & Execution, Hotkeys, Workspace, Feeds & MCP) with a
  search over every setting and a Basic / Advanced switch.
- 62 actions with rebindable keys (Setup -> Hotkeys): a combination already taken is shown on both
  rows and saved only on Replace, the ones the browser or the system keeps are refused, and an
  action that sends an order cannot sit on a bare letter. New keys: timeframes on `1`..`6`, the
  chart's Auto / Fit / Reset / crosshair / magnet, market buy and sell, join the best bid or
  ask, cancel the last order, close 25 / 50 / 75 / 100 %, Chase Exit, breakeven, workspaces on
  `Alt+1`..`Alt+9`. `Shift+C` (Cancel all) works behind a dialog or a menu. The command palette
  (`Ctrl+K`) reaches every market, timeframe, workspace, chart layer, order action and setting.
- Four-hour candles; the chart, Bar Replay, the scripts and the MCP tool take `1m`, `5m`, `15m`,
  `30m`, `1h` and `4h`.
- One-click closes on every open position: `25%` `50%` `75%` `100%` at market and `Chase Exit`,
  with a `+IOC` switch for the escalating passive close. They replace the older close buttons and
  their Maker / Mkt / Chase switch of the positions table: one set of controls, each saying how
  it closes.
- Tilt Guard, off by default: a daily loss limit (dollars and / or percent of the day's starting
  account value) that locks new entries until the trading day ends, a limit on losing trades in a
  row that locks them for a cooldown, and a size limit after a losing trade that holds back an
  entry several times larger than the one that lost. Soft mode warns; hard mode refuses, and a
  running hard lock can be tightened but not lifted from the desk. It stands before every way of
  opening a position (the page, hotkeys, rules, scripts, the extensions API) and before no way of
  closing one. Kept in `kerf-tilt.json`, per network, mode and account, so a restart does not lift
  a lock.
- The dossier of an account: a click on a wallet or vault in X-Ray reads its positions on every
  dex with the exact liquidation price and the distance to it, and its fills of the last day,
  inside X-Ray's request budget (at most 240 weight a minute, kept for a minute). "Alert on next
  trade" says once when a watched account prints.
- CHASE EXIT (`POST /api/positions/chase-exit`): part or all of a position closed by a reduce-only
  Smart Maker that follows the touch and never goes to market. Market orders with a slippage cap
  (`POST /api/order/market`) and "cancel the last order" (`POST /api/orders/cancel-last`) for the
  trading hotkeys.
- The page's own settings (hotkeys, the chart's switches, Setup, the workspace) are kept by the
  desk in `kerf-prefs.json` with a version and shared by every window. Layouts can be renamed and
  are no longer limited to 24 (a layout holds 128 KiB, the file 16 MiB).
- The desk says which mode it is in and why: `mode`, `mode_reason` and `live_ready` in `hello` and
  in the answer of every switch; `/api/onboarding/account` takes `go_live` with `expect_network`.
- No-code rules: up to 32 rules, each watching one market with up to six triggers (price, book
  imbalance, VPIN, absorption, whale print, liquidation zone, funding, spread, P&L, position, UTC
  window, news) combined ALL or ANY, firing on the edge up to four actions (alert, Smart Maker,
  close, cancel, pause every rule) within a cooldown, fires an hour and dollars an hour; armed for
  live per rule; paused by CANCEL ALL, FLATTEN ALL and the dead man's switch (`kerf-rules.json`,
  `/api/rules*`).
- A local MCP server, read-only: six tools (market microstructure, order flow profile, whale
  activity, journal analytics, portfolio risk, and a KERF Script backtest only with
  `--mcp-allow-backtest` and read-only off), `POST /mcp` with a bearer token or `kerf --mcp` over
  stdio, an audit log of every call, off until switched on in Setup. Setup -> MCP has an
  Inspector: a tool's form from its input schema, the answer as a tree, through the same token
  and audit log.
- Cockpit modes CLEAN, SCALPER and ORDERFLOW (layout presets that give your own layout back),
  panel linking by colour across the charts, the order book card, the order entry and pop-out
  windows, and ON-EXCHANGE / LOCAL badges on every order, engine and chart level saying whether it
  keeps working with KERF closed.
- Keep Awake: the computer does not sleep under the desk on screen while it is on
  (`[keep_awake]` in kerf.toml, `POST /api/keep-awake`).
- CSV and Parquet bars imported into the Backtester and Bar Replay, with KERF's own Parquet reader
  and Zstandard decoder (`/api/import`, `"dataset"` on `/api/script/*`).
- Aggregated Perp Pulse with `--allow-reference-feeds`: the selected perp on Binance, Bybit and
  OKX (and Coinbase's spot pair) beside Hyperliquid - basis, funding per hour, open interest, 24 h
  volume, the median price, Hyperliquid's premium and share of open interest (`state.pulse`).
- News-to-Trade with `--allow-reference-feeds`: headlines from a program of the user's own on the
  signed webhook `POST /api/hook/v1/news`, shown with the rules they match (`state.news`).
- Order flow signals of every followed market, computed without allocating per update: a
  weighted book imbalance over the top ten levels, a fast VPIN (buckets of two seconds of the
  market's average volume, the last ten) and absorption at the touch (aggressive volume of at
  least twice what the level showed, absorbed while the price held). Shown with the order book and
  the chart; `state.micro`.
- Toxicity Guard for Smart Maker (off by default): one tick back while VPIN is high and the book
  leans against the order, off the book while VPIN is very high, back at once on an absorption of
  its own side. It ships off because the engine's simulation of informed flow measured no better
  markout with it (it gave up the milder fills at the end of each adverse move: the signals come
  after its worst first second); the comparison is `cargo test -p hl-engines toxicity --
  --nocapture`. `kerf bench` measures the decision with the guard on (p50 0.7 us).
- Adaptive Slice for Passive TWAP: slices sized as a share of the depth on the order's side near
  the mid and timed by the book's lean and the spread, never behind the even schedule and at most
  four times its pace (`pace_cap`, 1-20), so a deep book does not send the whole order at once.
- Open interest profile from the recording: new longs, new shorts, longs closing and shorts
  closing by price level (`GET /api/record/oi-profile`), drawn on the chart with the net long and
  short; 30-minute candles, so TPO sessions are drawn at once from Hyperliquid's own 30m candles
  on any timeframe.
- Whale filter on the tape (minimum print size) and the Whale VWAP on the chart from the recorded
  prints at or above that size; buy minus sell delta on VPVR and FRVP rows.
- X-Ray: who is behind the large prints. Hyperliquid's public trades name both accounts of every
  print; the desk sums the prints of one taker order, reads the taker's positions
  (`clearinghouseState`, from the same API host) and labels the order OPEN / ADD / CLOSE LONG or
  SHORT, FLIP / REVERSE or LIQUIDATION (estimated at once from the last read, confirmed by the next
  one). Watched wallets and vaults (HLP and its member accounts through `vaultDetails`) are read
  every minute and their position changes show even on markets the desk does not follow. The
  liquidation prices of the read positions form Liquidation Magnets: zones on the chart and the
  DOM with their notional, number of wallets and distance in bps. The reads have a budget of their
  own, at most 240 of the IP's 1,200 weight a minute (default 200), one at a time, paused after
  every HTTP 429 and whenever the desk's own requests met one; only the desk on screen scans.
  Settings and the watch list are kept per network in `kerf-xray.json`.
- KERF Script (`docs/kerf-script.md`): a small vectorized language for indicators and strategies,
  run by the desk over Hyperliquid's candles (up to 5,000 bars, kept and topped up per market),
  the settled hourly funding and the desk's own recording (delta, CVD, open interest, mark and
  oracle, which have no value where nothing was recorded). No I/O, operation and memory budgets,
  errors with line and column. 18 scripts come with it (RSI, MACD, Bollinger, Keltner, ATR,
  Supertrend, Donchian, Stochastic RSI, ADX, OBV, Z-Score, Session High/Low, OI/Price Divergence,
  Funding Extreme, Delta Divergence, Session VWAP, and the EMA Cross and RSI Reversion
  strategies). Scripts are `.kerf` files in `scripts/` next to the config, first line
  `// schema_version: 1`. The market data recording now also keeps each followed market's
  context (open interest, mark, oracle, funding) every 5 seconds.
- Backtests of a script's signals: fills at the next bar's open, the account's taker and builder
  fees and slippage on every fill, stops and targets from the bars' high and low (the stop first
  when a bar reaches both), funding at every hour held; trades, equity and drawdown, Net P&L, max
  drawdown, Sharpe, Sortino, profit factor, win rate, exposure; the trades as CSV.
- Strategies on the account, started one by one and only with three limits (largest position,
  trades an hour, loss at which it flattens and stops): evaluated on each bar that closed after
  the start, acting through Smart Maker, Scaled Entry or a capped IOC with the script's stop on the
  exchange, and Chase Close or FLATTEN. CANCEL ALL, FLATTEN ALL and QUIT stop them.
- Chart analysis from the desk's own data: FRVP (a dragged time range's recorded volume at
  price, buy/sell split, POC, value area 70%, how much of the range was recorded), anchored VWAP
  with ±1σ/±2σ bands, TPO sessions (letters or blocks, POC, value area, IB high/low, single
  prints, poor highs/lows, naked POCs as rays), footprint stacked imbalances, per-candle delta
  with its high and low, and a footprint table. Derivative panes from Hyperliquid only: open
  interest with its change, settled and predicted funding (bps/h, APR), spot-perp basis against
  the perp's spot pair, mark against oracle; the recorded ones say where the recording starts.
- Price alerts on sloped lines (a trend line, a channel's edge: the level moves with time) and on
  zones (a box: entering or leaving it), kept in the standing file like the others; any drawing
  sets them from its menu, and shows a bell while its alert waits.
- Drawing tools: Fibonacci retracement and extension, parallel channels, text notes, style
  templates, points that drag; the Long / Short R:R box sized from a risk in $ or % of equity by
  the order plan, whose Execute sends the entry with its stop and take-profit ladder.
- Synthetic charts of two markets (A / B, A - beta x B, perp against its spot pair) with the
  indicators, KERF Script and a z-score, and Open / Close pair from the chart for two perps.
- Bar Replay: a chart plays its history bar by bar (1x-20x, a bar at a time, from a picked bar
  or time) with a Replay Paper account of its own (market and limit orders, stop, take-profit
  ladder, the R:R tool), filled from the replayed bars only and apart from the journal.
- The website's `/demo` runs KERF Script with the same engine, built to WebAssembly
  (`crates/kerf-script-wasm`, kept as `ui/src/demo/scriptWasm.ts`; CI checks it matches the
  engine's sources). The site's Content-Security-Policy allows `'wasm-unsafe-eval'` for that
  (WebAssembly compilation only, no JavaScript eval); the desk's own page is unchanged.
- The desk's own window (Windows and macOS builds): the system webview (WebView2, WebKit)
  showing the desk's page, a tray icon (Show KERF, Open in browser, Cancel all orders, Quit KERF),
  closing to the tray, system notifications for the desk's critical alerts (a burst is one
  notification and a count), pop-out windows for the chart, the DOM ladder, positions, orders, the
  execution log, analytics and price alerts. A second launch brings the window to the front.
  `--browser` and `--headless` choose for one run, `[window]` in kerf.toml for every run;
  `--no-open` is the older name of `--headless`. Linux builds show the desk in the browser, so the
  binary needs no GTK or WebKit and runs on a server. On Windows the WebView2 Runtime installed in
  the system is found and started by a loader written in Rust (`vendor/webview2-com-sys`, replacing
  the crates.io `webview2-com-sys`, which links Microsoft's `WebView2LoaderStatic.lib` or
  `WebView2Loader.dll`): the binary carries no part of the WebView2 SDK, needs no DLL beside
  it, and a GNU-toolchain build has the window too. `kerf build-info` prints `window=native` or
  `window=browser`; `--no-default-features --features native-tls` builds without the window.
- Ctrl+K reaches every feature: tabs, forms, positions actions, bulk actions, layouts, pop-outs,
  accounts, risk controls (FLATTEN ALL still asks first); commands that cannot run say why; the
  last five used come first. Navigation hotkeys Alt+1..4 (tabs), Alt+A (analytics), Alt+L
  (layouts), Alt+P (pop out the chart), Ctrl+Alt+1..9 (switch to the n-th saved account).
- Named layouts (tab, charts and their markets, panels): saved next to the config in
  `kerf-layouts.json`, shared by the window, a browser and pop-outs; three built-in presets.
- Accounts overview: equity, margin, open positions, unrealized PnL and spot USDC of every saved
  account, read together; sub-accounts of the master listed and saved in one click.
- One-click onboarding: "Connect wallet & approve" saves the account, generates the agent and asks
  the wallet for both approvals, resuming after a failed step. Inside the desk's own window, which
  has no wallet extension, it opens Setup in the system browser.
- Signed webhook `POST /api/hook/v1/signals`: HMAC-SHA256 over "timestamp.body", a replay window
  (30 s by default, 5-300), no request older than the desk's start, idempotent through the
  `signal_id` book of `/signals`, 2 requests a second (bursts of 5), 64 KiB. Off by default; Setup
  shows curl, Python and Node examples. The automation stream has a new topic, `alert`.
- Market data recording: every trade of the markets the desk follows and their books once a
  second, in a ring of at most 64 MiB under `<config folder>/recording/<network>/`, written by a
  thread of its own that the core never waits for (what does not fit is dropped and counted).
- Charts on TradingView Lightweight Charts 5.3.0, bundled: timeframes, indicators, one, two or four
  charts, drawings, price alerts on the chart, orders from the chart. CVD, footprint, volume
  profile (VPVR) and the book heatmap are computed only from the local recording; the chart draws
  where the recording starts and leaves the time before it empty.
- `--allow-reference-feeds`: Binance and Coinbase public quotes of the selected perp, read-only,
  behind a gate of its own; the desk shows `REF-FEEDS: ON (READ-ONLY)`.
- ANALYTICS: equity curve, PnL calendar, metrics (win rate, profit factor, expectancy, maximum
  drawdown, best and worst day, Sharpe of active days, maker share), CSV and a copyable card.
- Scaled Entry Ladder: 2 to 20 levels, a Linear profile, limit (Gtc) or post-only levels, the
  exchange stop sized from the average fill, the bounds dragged on the chart.
- Risk-based sizing in the Smart Maker form: notional, size, dollar risk or percent of equity at a
  stop price, with fees, slippage buffer and leverage checked; Est. Max Loss, Required Margin and
  R:R before the order.
- Chase Close: 25, 50 or 100% of a position closed passively with reduce-only orders, escalating to
  a protected IOC once the market runs a set distance against it.
- 1-Click Reverse (Shift+R): a reduce-only IOC closes, the opposite position opens from what was
  actually closed, the stop optionally carried over.
- Iceberg orders: a display size, optional size randomization, the next slice only after the
  visible one is final.
- Breakout entries on Hyperliquid itself (EXCHANGE TRIGGER): a trigger order that opens the
  position on the exchange, besides the desk's own local trigger.
- Perp-Perp pairs: Dollar-Neutral or Beta-Ratio hedge, synchronized entry of both legs, the pair's
  ratio, z-score, combined funding and net PnL on its card.
- Bulk actions (close losers, close winners, trim 25 or 50%) and a basket of 2 to 6 markets with
  weights.
- Positions show margin, liquidation price, leverage, cross or isolated, and the auto-deleveraging
  index of Hyperliquid's documented formula with a rank among the account's profitable positions
  (the exchange does not publish its queue). A portfolio stress test moves every mark by -5, -10,
  -15, -25 and +15%.
- BOOK | DOM | TAPE: a vertical DOM ladder on the tick grid, orders placed and dragged in it.
- Agent keys in the system's credential store (Windows Credential Manager, macOS login keychain,
  Secret Service) or an encrypted vault (`kerf-keys.vault`, Argon2id and ChaCha20-Poly1305) on a
  machine without one; key files of older versions move there at start.
- The account's own fee tier (staking and referral discounts included) priced into every estimate.
- `schema_version` in kerf.toml, the standing files and the journal: an older file is moved on, a
  newer or damaged one is set aside and the desk starts without it, in paper mode.
- Several accounts at once in one KERF: switching account no longer waits for the engines to
  stop. A desk with work to finish keeps running in the background (engines, exchange stops, dead
  man's switch, journal) and comes back as it was when its account is shown again; desks of other
  saved accounts can be started in the background, at most 8 in all. The DESKS tab lists them with
  their mode, engines, equity and P&L.
- Copy / Lead: the fills of a leading desk mirrored on follower desks, sized by each follower's
  share of the leader's equity or a fixed ratio, the closing part reduce-only, clipped to each
  follower's largest order and position, a loss limit that takes a follower out, every follower
  independent of the others; off at every start.
- Auto-Breakeven after the first take-profit of the ladder, or at a profit in bps; breakeven is the
  entry beyond the round-trip fees at the account's rates plus an optional offset.
- Connect wallet from the desk's own window: the desk opens a one-time page in the system browser,
  where the wallet extension lives; the agent's key is generated and kept by the desk.
- Reference feeds tell a venue that does not list the market, a region the venue refuses (Binance's
  HTTP 451, then its market-data-only endpoint) and a connection that is down; `k` markets are
  compared with Binance's `1000X` perps. Open in TV opens the market on TradingView in the system
  browser.

### Changed
- The magnet's default key is `M` (it was `Alt+M`).
- Every place that printed KERF's fee as "0.2 / 0.5 bps" follows the account's tier now: the
  ticket's fee line, the chart's net P&L, the breakeven stop, the estimates and the paper engine
  read `builder_bps` from the core, and the Scorecard's hint says "at your VIP tier (0.0 to 0.5
  bps)". The README, the website and `docs/api-spec.md` state the schedule.
- The breakeven stop's entry fee is what the session's opening fills really paid when they explain
  the position (maker fills included); only otherwise it is the taker rate plus the builder fee, as
  before. The answer of `POST /api/positions/breakeven` gains `round_trip_bps` and `fee_tier`.
- Journal fill lines gain `decision_px` and `trigger_px` (both omitted when empty, so old and new
  files read the same; the CSV exports are unchanged).
- The messages in Setup, the rules and the news tab that told you to restart with
  `--allow-reference-feeds` point at the Setup switch instead.
- While the role of an address is unknown, the desk asks again every 10 s, also in PAPER (5 s in
  LIVE, as before).
- The positions table is drawn as a card per position when the panel it sits in is too narrow for
  it, and the book card's position line takes two rows instead of being cut off.
- The Multi-Account Desk's follower grid fits a 1280x720 window (its columns were forced to
  1,010 px in a 914 px panel).
- The desk's window links no part of Microsoft's WebView2 SDK: `vendor/webview2-com-sys` replaces
  the crates.io bindings and finds the installed WebView2 Runtime itself, so the Windows binary
  needs no `WebView2Loader.dll` and a GNU-toolchain build has the window too (the `shell-dll`
  feature is gone; `native-window`, on by default, can be left out for a browser-only binary).
- Links out of the desk (documentation, releases, the signing code, TradingView) are buttons that
  open the system browser through the window: the webview never connects to their hosts. The
  window also starts with speculative connections (preconnect, prefetch, prerender, DNS prefetch)
  switched off.
- Narrow screens: the top bar steps its words down to fit (the account address and every status
  chip stay whole), bottom tabs that do not fit go to a `More` menu with their counts, and the
  chart's study notes are one row of chips (14 px instead of about a third of the plot with every
  study on). Number formatting keeps one formatter per precision, which took 13% of the main
  thread while dragging a busy chart.
- Auto-BE's offset now goes beyond the fee breakeven instead of replacing it: a stop with an
  offset set earlier protects the fees more as well.
- One nonce source per signing key in the whole process: the cores of two accounts, sub-accounts
  traded by the same agent and the command-line helpers never hand out the same nonce.
- The binary carries all of this release in 10,389,504 bytes with the window and 9,927,168 bytes
  without it (Windows, GNU toolchain, the interface about 668 KB of it, gzip-compressed); the size
  work of this release (9,324,032 bytes before it, for 1.0.0's features) keeps it there. The media types
  of the interface's files come from a table of KERF's own instead of a crate. Signing and
  decision latency are unchanged.

### Fixed
- Setup's wallet badge could read `Checking` for 30 s or more: the desk read the role of the address,
  the role of the agent, the builder approval and the account mode one after the other, each with
  the HTTP client's 15 s allowance, and a read that failed was tried again only after a minute.
  They now run at once with a 5 s deadline each, a silent exchange is told as "Hyperliquid did not
  answer within 5 seconds, so this address could not be checked. It was not rejected", and a
  refusal is told as a refusal.
- A reconnect of the account's stream that came before the funding schedule had looked at the
  connection even once was taken for the first connection, so the funding payments of the gap were
  read only by the read 75 s after the next hour. A reconnect counted by the core is never the
  first (found by a mock-exchange test that failed in some runs when the machine was busy).
- The weekend countdown in the top bar stayed hidden at 1280 px once the chips that had crowded it
  out were gone: the chip and the bar judged the room at two different levels of the bar's own
  step-down. Both ask the same level now.
- Mock-exchange tests that acted on the mock the instant after asking the desk, and so failed on
  a busy machine in a release build, now wait for the condition they mean (a test change; the core
  was right in those).
- A `Shift`+click on the chart that only closed an open menu no longer places an order.
- A Scaled Entry grid moved on the chart lives under a new id, and a cancel sent with the id it
  had before the move answered success while the new grid stayed on the exchange (found on
  mainnet). Every id a ladder had now names the grid that works it: cancel, pull and move act on
  it and answer its current id. A cancel that arrived while a move was still waiting for the old
  entries to leave the book let the new grid start afterwards; the waiting move is now dropped
  with it, by CANCEL on a market too.
- A desk started without an account and bound later stayed in PAPER without the answer saying so
  (found on mainnet): the answer now carries the mode, its reason and whether LIVE is one switch
  away.
- A take-profit ladder could shrink its stop twice when an account snapshot and the fill it already
  held arrived in either order.
- Smart Maker could miss that the exchange dropped its builder code when a taker fill arrived
  before the answer to the modify.
- A HIP-3 Guard change sent between a start and the desk's first tick was judged by a guard that
  had not read the clock yet: under the AUTO weekend mode its answer left the user's own
  thresholds in force inside the window until the next tick. The guard now reads the clock first.
- CANCEL ALL could miss a limit order of the desk (a 1-click order, an order moved on the chart):
  one whose answer had come back but whose order-stream message had not, and one still on its way.
  The first is listed from its answer on, the second is canceled the moment it rests.
- The client order id's session tag was one for the whole process, set again by every new core:
  with two desks running, one tagged its orders with the other's session.

## 1.0.0

Spot markets, Spot-Perp Cash & Carry, the Execution Journal, stops and orders dragged on the
chart, the trade tape and Strict Zero-Overfill. `kerf.exe` still connects to the two Hyperliquid
API hosts and nothing else; the desk still has four tabs.

Run with real orders on Hyperliquid Testnet: `kerf verify-builder` saw 23 of 23 fills with the
exact builder fee, `batchModify` keeps the builder code, and a real `updateLeverage` and the
Exchange SL (placed, resized, moved by the Position Protector) were confirmed by the exchange.
Spot was traded live on testnet (PURR/USDC): a maker buy paid its fee in the token, a sell started
right after a fill waited for the wallet read, a sell larger than the wallet was refused before it
was sent, and the journal matched the exchange's fills to the cent. A carry's spot entry and its
unwind ran live on PURR, whose testnet perp book is empty; that showed the hedge bug listed under
Fixed. A carry with both legs open found no seller for its HYPE entry on testnet. It ran end to
end, entry to unwind, against a local mock of the exchange over real HTTP and WebSocket (part of
the test suite), reconciled to the cent.

Run with real funds on Hyperliquid Mainnet on 2026-11-27 (the release binary, a Unified account
of $24, a trade-only agent, every step through the UI): a Smart Maker entry in Strict
Zero-Overfill mode, an Exchange SL dragged on the chart, a 1-click order, CANCEL ALL, FLATTEN ALL
and a Cash & Carry on HYPE/USDC with both legs open, from Open carry to Unwind. All 8 fills in
the journal and both CSV exports matched the exchange's, and the carry card's PnL equalled the
change of the account to six decimals. The run showed the defects listed first under Fixed; each
scenario was run again on the fixed build. The run cost $0.69.

### Added
- Spot (HIP-1) markets: every USDC-quoted pair is loaded with the perps (`spotMetaAndAssetCtxs`,
  asset id 10000 + index, prices on the spot grid of 8 decimals less the size decimals). MARKETS
  has a `SPOT` segment; pairs show by name (`HYPE/USDC`) while the API keeps the coin
  (`@107`). The spot wallet (USDC and tokens, with what resting orders hold) is read with every
  account snapshot and shown in `state.spot`; paper mode has a wallet of its own with 10,000 USDC.
  Every spot order passes one gate in the core: never reduce-only, no exchange stop, and a sell
  never larger than the free tokens - there is no short on spot (a taker sell is cut down to what
  the wallet holds, a resting one that does not fit is refused). A spot buy pays its fee in the
  token it buys and no builder fee; the core converts that fee to dollars for the Scorecard and the
  journal. Leverage, ladders, the Passive TWAP, split orders, exchange stops and the protectors
  are refused on spot with the reason.
- Spot-Perp Cash & Carry. EDGE RADAR has a `SPOT-PERP CARRY` card: every spot pair linked to a
  validator perp of the same token (or the Unit-bridged one: `UBTC` to `BTC`) whose prices are
  within 5% (on testnet, where spot and perp prices are unrelated, by ticker alone, marked
  `testnet: by ticker`), with the basis, the perp's funding APR now and its average over the last
  day (Hyperliquid's settled hourly funding, `fundingHistory`, read at start and every hour for up
  to 24 linked perps; until it arrives the card says how far its own sampling got), the Net
  Entry Cost (both legs' fees and the perp's half spread) and the hours of funding that pay for the
  round trip, highest funding first. `OPEN CARRY` opens PAIRS / SPREAD in its `Spot-Perp Carry`
  mode: the spot is bought as a maker behind the anti-toxic shield and the same base quantity of
  the perp is shorted as soon as it fills. A preview (`POST /api/carry/preview`) checks the
  funds the way the account keeps them (standard: spot USDC for the spot leg and perps collateral
  for the margin; unified: one pool for both) and says which side is short and by how much.
  `Unwind Carry` sells the spot and buys the perp back; the Funding Guard closes it when the funding
  stays below its threshold; FLATTEN ALL asks whether to sell the spot leg too
  (`POST /api/flatten-all {"sell_spot": false}` closes only the perp short).
- Funding accounting. Live, the account's funding payments come from the `userFundings` stream
  (its snapshot after every (re)subscription included) and from `userFunding`, paged without gaps
  (500 rows a page, a page boundary inside one timestamp asked again from that timestamp, rows
  told apart by time and coin), read at start from where the last session's reads were complete,
  after every reconnect, 75 s after every hour, and when `cumFunding.sinceOpen` of a position
  differs from what was booked by more than a cent for 20 s; every read is optional traffic for
  the rate guard. Paper settles every open perp position at each hour boundary (UTC), `size x
  oracle x rate` at the market's own rate, each hour once also after the clock jumped. A payment
  is booked once whichever copy arrives first, after the fill stream has passed its hour, and is
  split between the pairs (carry and spread, both legs) by the size of their legs at that hour;
  the rest is the account's. Positive is received, negative paid, everywhere. The pair card shows
  `spread PnL`, `funding accrued`, `fees` (spot, perp and builder) and `net carry PnL`, with the
  realized funding APR next to the current one. The journal gets `funding` lines, both CSV
  exports `FUNDING` rows with `funding_usd` and `funding_rate`, and the journal table a Funding
  column counted in its net PnL. The sandbox settles a funding hour every simulated minute.
- Candle chart: the lines of the position's Exchange SL and TP and of the desk's own 1-click
  limit orders get a handle on the right and can be dragged. The line snaps to the market's tick
  and shows the new price, the distance from the entry in bps and %, and the PnL if it triggers.
  On release the move is checked first (a stop or take-profit that would trigger at once, a limit
  that would cross, no request budget left, stale data: refused, the line goes back), then sent:
  a stop is moved the usual way (the new stop placed first, the old one canceled once the new one
  is acknowledged), a limit order is canceled and placed again at the new price through the same
  certified fee path as every order, once its cancel is confirmed. `Esc` cancels a drag, and so
  does letting go off the chart. A stop moved by hand under Auto-BE / trailing drops the
  protector's move still on its way; to a looser level than the one the protector set, it ends
  the protection (which would pull it straight back). `POST /api/orders/move`.
- Take-profit ladder on the exchange stop: up to 4 rungs, each a price or a distance in % from the
  average entry and a share of the position (`tp_ladder` in `BracketConfig`, so every form, task,
  script and signal that attaches a stop takes it; `tp_pct` / `tp_px` keep working as a single
  take-profit). Each rung is its own reduce-only take-profit trigger on Hyperliquid. Sizes are cut
  on the lot grid cumulatively, so the rungs never add up to more than the position and a ladder
  of 100 % closes it to the last lot; shares under 100 % leave the rest under the stop. A rung
  under one lot or under the $10 minimum at the limit of its market order is refused when the
  ladder is set, with its size and value in the text. After a rung fills, the stop is resized to
  what is left (new stop first, the old one canceled once the new one rests) and the other rungs
  are re-cut cancel-first. A rung that fired is done, also when its market order filled only part
  of it. The chart draws each rung as its own line (`TP 2/3 30%`) that drags alone; x on a rung
  removes that rung only; the positions table and the stop badge show the ladder. Adoption after
  a restart recognises every rung of a position. CANCEL ALL keeps the rungs (protective
  reduce-only triggers, like the stop); FLATTEN ALL takes them with the position.
- Trailing stop: the distance in % (`trail_pct`), bps (`trail_bps`) or price units
  (`trail_usd`), an optional activation price (`activate_px`; with neither it and `activate_pct`,
  it trails from the first fresh mark), the minimum step and the 3 s cooldown as before. It moves
  the real exchange stop and only ever tightens it; it never sends a stop at or through the mark
  (the stop that rests stays). Its settings, the best mark and the last stop it set are kept in the
  standing file (section `protect`) and restored after a restart only onto the same market and
  side with a stop resting; anything else is dropped with a line in the execution log. A trail on
  a position whose only stop is a task's stop for part of it makes that stop cover the whole
  position instead of placing a second one. FLATTEN ALL ends it and clears what was kept.
- Candle chart: `VWAP` (anchored at the UTC day), `EMA 20` and `EMA 50`, computed in the browser
  from the candles already loaded, off by default and remembered per browser.
- ORDER BOOK card: `BOOK | TAPE`. The tape shows the last 200 prints of the selected market (time,
  price, size, notional; large prints marked, by your threshold or 5x the median) with the buy /
  sell delta of the last minute and five minutes. The core keeps the prints and the delta, bounded,
  from the trade stream it already follows.
- Execution Journal: every fill (fee, builder fee, realized PnL, markouts) and every finished task
  (saved against the taker, and for a TWAP against Hyperliquid's native TWAP) is appended to a
  JSONL file next to the config, one per network, mode and account, at most 8 MiB plus one rotated
  file. The Execution Scorecard has a `JOURNAL` mode: Session / 7D / 30D / All, a table per ticker
  and `Export CSV` (RFC 4180, CRLF, text cells guarded against formulas). `GET /api/journal`,
  `GET /api/journal.csv`.
- Account switcher in the header: every saved account and sub-account, with the account mode and
  free balances; keyboard navigation. A switch is refused while anything runs ("Stop active
  engines before switching account: ..."), and the account switched to starts from a fresh core:
  no position, order, balance or stream of the account before it.
- The network chosen in the header is remembered in `kerf.network` next to the config (kerf.toml
  itself is never rewritten by a switch): a paper start without `--network` comes up on it. A LIVE
  start without `--network` is refused while the header's last choice and kerf.toml disagree
  (`LIVE start refused: ...` names both and the command for each); when they agree, or with
  `--network`, it starts. A switch to the other network always comes up in PAPER (so does a switch
  of account or agent key): LIVE needs its own confirmation there.
- Approvals and LIVE: the confirm buttons carry a `TESTNET` / `MAINNET` badge, and the request says
  which network the page showed. Approve Agent, Approve Builder Fee and the switch to LIVE are
  refused (`network mismatch: ...`) when the page and the engine disagree; a signed approval is
  also checked against the engine's network, this desk's agent wallet and this build's builder at
  the published maximum fee before it is relayed. In-page confirmations replace the browser's.
- `kerf build-info`: what the binary carries (version, build kind, builder address, repository),
  for the release checks. It says `release build` only of a build the release gate lets through.
- HIP-3 Guard weekend mode: `OFF` (the calendar is ignored, as before), `ON` (WEEKEND STRICT until
  switched off) and `AUTO` (WEEKEND STRICT inside a weekly window in UTC, by default Friday 20:45
  to Sunday 22:15, and the user's own thresholds outside it). The switch happens on the first tick
  at or after a boundary, also after a sleep; a backward step of the clock under 5 minutes is not
  followed, so a boundary is never crossed twice. It goes through the same path as a change of
  settings: a new depth window restarts the depth baseline and its warm-up, and the switch alone
  ends no trip and starts none. A click on WEEKEND STRICT is the mode `ON`; STANDARD or SCALP
  clicked under `AUTO` inside the window change what comes back when it ends. kerf.toml keeps the
  user's own thresholds, never WEEKEND STRICT standing in for them; a file that holds WEEKEND
  STRICT's thresholds from an older version reads as `ON` over STANDARD. Each automatic switch
  writes an execution log line (what, why, until when) and an info notice without a sound; turning
  `AUTO` on or off, a new window and a start inside the window write the line only. The HIP-3 GUARD
  tab has the switch, the window editor and a countdown, which the top bar shows too while the
  mode is `AUTO`. `[guard] weekend_mode`, `weekend_start`, `weekend_end`; `POST /api/guard/weekend`;
  `state.guard.weekend`; a `guard` object in the automation API's `GET /state`.
- Strict Zero-Overfill (Smart Maker, `Execution tuning`; `zero_overfill` in `/api/chase/start`,
  `tasks/maker` and maker signals; a split order passes it to every venue). The order is moved in
  place (`batchModify`) only when even full fills of every order in doubt could not over-fill the
  task (an iceberg slice with room); every other re-price cancels, waits for the exchange's final
  status and places the rest, sized on it. An order whose final status is late keeps its unfilled
  size counted as filled until it reports (at most 10 s of unpaused time). Engine fuzzer, 10,000
  episodes per profile (atomic, paper, racy with trade prints, racy with streams stalling 3-6 s):
  no over-fill. It costs speed: two requests and a wait per re-price.
- Breakout Entry in SMART MAKER & LADDER: one order when the price crosses a level, up or down,
  buy or sell (the breakout pairs by default, the other two labelled as fades). A perp watches
  Hyperliquid's mark price, a spot pair its book mid; a level already crossed is refused. Two
  readings beyond the level in a row, at least 300 ms apart, confirm the cross (a single bad tick
  does not fire it). The order is an IOC capped 20 bps beyond the level by default (1-500 bps), or
  a resting GTC limit at that capped price whose remainder is canceled after 60 s; a price that
  gapped past the cap gets nothing beyond it, and the entry ends without chasing. Sized in USD,
  contracts or Max Risk, with an optional expiry, an optional exchange stop and take-profit armed
  on what fills, and optional Auto-BE / trailing that moves that same stop once it rests. The
  trigger is local: nothing rests on the exchange before the cross, and an entry fires only while
  the desk runs. CANCEL ALL, FLATTEN ALL, the dead man's switch, the HIP-3 Guard, the stale-data
  and rate guards, Max Risk (checked again at the cross) and the spot rules apply. Waiting entries
  survive a restart in a standing file next to the config: re-armed only if the price is still on
  their starting side, otherwise `missed while offline` with an alert, never fired late; one that
  had fired is never sent again. After a sleep or a clock change no reading counts for 2 s. The
  waiting level is a draggable dash-dot line on the candle chart, the entry a card among the
  working tasks, and the sandbox runs it too. `POST /api/entry/start`, `/preview`, `/cancel`,
  `/move`; `state.entries`; journal task kind `entry`.
- An interactive sandbox on the website, `/demo`: the desk's own interface (`ui/src`, unchanged)
  in the browser, on a simulated core (`ui/src/demo`) that speaks the desk's protocol over a
  seeded, generated market. The four tabs, market switching, the book and the tape, the candle
  chart with draggable SL / TP lines, Open carry and Unwind, Smart Maker with Strict
  Zero-Overfill, CANCEL ALL, FLATTEN ALL and the execution log all work; network, LIVE mode,
  accounts and the automation API answer "not available in the sandbox". The page has no wallet
  and, under the site's `connect-src 'none'`, makes no request to any host. The UI reaches its
  core through one seam in `ui/src/store.ts` (`DeskTransport`); the UI embedded in `kerf.exe`
  uses the browser's own WebSocket and fetch as before and carries none of the simulator.
- Browser tests of the UI (`ui/tests/visual.test.mjs`, headless Chrome or Edge over the DevTools
  protocol, no new dependencies): the layout of the four tabs at 1920x1080, 1536x864 and
  1280x720, the error boundaries (a failed panel, the emergency bar and its three switches, Try
  again) and FLATTEN ALL with an audio device that throws.
- `SECURITY.md` (the threat model, private vulnerability reporting, how to verify a download) and
  `CONTRIBUTING.md` (building, the tests, pull request rules).

### Changed
- The web UI is stored in the binary gzip-compressed (about a quarter of its size) and sent as it
  is to a browser that accepts gzip; a client that does not gets it unpacked. The desk no longer
  depends on `rust-embed`.
- EDGE RADAR: `net_exec_bps` ("Exec edge, net") now pays KERF's builder fee on both legs as well
  as the taker fee, each at its market's tier (0.2 bp growth mode, 0.5 bp elsewhere). The column
  reads 0.4 to 1.0 bp lower than before; a market that changes tier is repriced at once.
- A carry starts only on a fresh preview: after a change of size, a failed preview request or
  12 s without one, Open carry says why it waits instead of starting on old numbers.
- Order sizes show their cents below $100 ("$11.50", not "$12") in the summaries, buttons and
  toasts; the Smart Maker's size hint shows the size rounded down to the lot, as it is sent.
- Refusals of the exchange are shown with what to do next (minimum order value, margin, price
  too far from the oracle, reduce-only, post-only, builder fee not approved, unknown wallet, rate
  limit, order already gone), the exchange's own words on the second line.
- CANCEL ALL and FLATTEN ALL show "Canceling..." / "Flattening..." from the press until the
  answer and cannot be sent twice (button, Shift+C and the command palette share one state).
- Command-line errors say what is wrong and what to do: a `kerf.toml` that does not parse names
  its line, column and key; a locked or unreadable config is no longer taken for a missing one; a
  bind address that is not loopback names where it came from; an agent key file that is cut
  short, empty or not hex names the file and never repeats its content.
- A second start on a config folder whose desk does not answer, or whose `kerf.lock` another
  program holds, opens no browser and exits with an error that says which it is.
- `kerf doctor --network mainnet` runs: the same 21 requests as on testnet, signed for the mainnet
  signing domain by a key made for the run. No account knows that key, so every request is
  refused and nothing is placed; the refusal names the signer the exchange recovered. It used to
  stop with "doctor only runs against testnet".
- `kerf.log` is written next to the config whenever a desk is served, also when it is started
  with arguments (`kerf.exe run --network testnet`); from a terminal the lines go to both.
- Closing 25% or 50% of a position worth less than $10 at that share is refused before anything is
  sent, with what works instead (100% is accepted below $10). It used to answer `ok` and raise a
  critical alert when the exchange refused it.
- Execution Log: the tab counts the rows the table shows; the RESULT column fits `fee tier changed`
  and the other short statuses. A stop moved by the user reads `exchange stop moved by user`, by
  a protector `exchange stop moved by protector: Auto-BE` (or `Trailing`); a move whose position
  closed on the way reads `stop move aborted: position already closed`.
- Dead man's switch: off by default. The `DMS OFF` chip in the header turns it on after a warning:
  when it fires, Hyperliquid cancels every open order of the account, exchange stops included
  (`POST /api/dms {"on": true}`; every start, and every switch of mode, network or account, comes
  up with it off). The chip, its tooltip and the log say that `scheduleCancel` requires >= $1M of
  cumulative volume on the exchange; that refusal is logged once and nothing more is sent that
  session. Below that the local cancel-on-exit applies.
- Dragging a stop or take-profit line moves that order only (the request carries its `oid`);
  without an `oid` every stop of the position moves, as before.
- Exchange stops an earlier KERF session left on Hyperliquid are managed again. At start and with
  every re-sync, a reduce-only stop-loss or take-profit trigger of an earlier session that protects
  a position of the account is adopted as a stop of this session with an id of its own
  (`stop#<id>`; the stop-loss and take-profit of one earlier stop stay together). Its lines can be
  dragged, x removes it, BE and the protectors move it, CANCEL ALL keeps it, it shrinks after a
  partial close (never growing past the size it had), it is canceled with the position, and its
  fill closes it with the usual alert. Adopting sends nothing while the stop fits the position (one
  larger than what is left is resized, the smaller trigger first). A trigger with no position on its
  side is kept as it was (`earlier#<n>`, one alert) and adopted if such a position opens; an order
  adopted or removed once is never adopted again. An adopted stop holds up no switch of account,
  network or mode: the next session on the account adopts it again.
- The automation API's `/markets` lists perps by default, as in rc.5; `?type=spot` lists the
  spot pairs and `?type=all` both. Every entry has `kind`, `name`, `base`, `quote`,
  `carry_perp` and `px_max_decimals`.
- Live, a spot sell of a token that filled within the last 10 s waits until the wallet has been
  read again after that fill (an engine retries it; a sell by hand is answered `the spot balance
  is being read again after a fill`): Hyperliquid takes a spot buy's fee out of the tokens bought,
  so a sell sized from a wallet read before the fill could ask for tokens that are not there.
- A Cash & Carry whose perp hedge is refused for good (rejected, e.g. `Insufficient margin`; no
  liquidity after the retries; not sent, or no perp price, for 10 s) no longer stays one-legged
  until the user flattens it. It stops the entry and sells its spot back by itself: IOCs of what
  the leg holds down to the lot, within the hedge slippage and wider on each retry, never below
  the perp short still open (bought back too). It then shows `REVERTED`, with a Critical alert and
  an execution log line giving the net of the round trip (`hedge refused: spot sold back, pair
  reverted, net -$0.42`). When the spot cannot be sold back (worth less than $10 at the bid, no
  price to sell or buy back at for 10 s, not filled after 7 tries) the pair fails as before, its
  alert giving the exact dollars left unhedged and the remedy (`Unwind` on the card, or FLATTEN
  ALL). A spread whose hedge is refused fails at once, as before.
- Release checks: the source tree now carries the publisher's builder address and repository.
  CI, `release.yml`, `scripts/build.ps1 -Strict` and `scripts/build.sh --strict` check both in the
  source and ask the built binary what it carries. The refusal of a build without a valid address
  is proven with `KERF_BUILDER_ADDRESS`: it names the address a build must carry and can only
  refuse one, never change the address (`build.ps1 -SelfTest`, `build.sh --self-test`).
- Paper reports final order statuses as Hyperliquid's order stream does (filled, canceled - also
  the order a modify replaced -, reduceOnlyCanceled, refusals; with the filled size), after the
  answer and the fills of the request that ended the order. Smart Makers, pairs, split orders and
  Passive TWAPs wait for them in paper too, so paper runs the live path: a re-post follows the
  final status instead of a fixed 250 ms pause.

### Fixed
Seen in the live mainnet run:
- FLATTEN ALL, live: its second sweep (5 s after the press, for stragglers) closed again a
  position its first sweep had already closed, whenever the account snapshot it read was older
  than that fill - on mainnet the snapshot trailed a fill by 2.7 s. Hyperliquid refused the order
  ("Reduce only order would increase position"), a failed row in the log of a FLATTEN ALL that
  had worked. A market a sweep has sent a close for is now closed again only on a position read
  after that close; the sweep looks again every second until that snapshot is in, and after 15 s
  without one closes what it last saw (reduce-only, as before). The first sweep is unchanged.
- The account snapshot asked Hyperliquid for each dex, the rate limit and the spot wallet one
  after another (seven round trips on mainnet): positions and balances showed the account from
  before a fill for seconds. The requests now go out together; a live position is on screen with
  its fill.
- An exchange stop whose position closed canceled its triggers although Hyperliquid had removed
  them itself (`reduceOnlyCanceled` on the order stream): two requests refused as "never placed,
  already canceled, or filled". The stop now takes the stream's word, cancels nothing and shows
  "position closed"; a position the account still shows 5 s later gets its stop placed again.
- A pair or carry whose perp leg would open against a position the account already holds on that
  market was started, although positions net on Hyperliquid: the leg only made that position
  smaller, and the pair's reduce-only close was refused when it unwound. Such a pair is refused at
  start with the reason (a held position under $10 stops nothing).
- A sound that failed to play (an audio device gone mid-session) could stop FLATTEN ALL: the alarm
  is played before the request is sent. Cues can no longer throw into the action behind them.
- Seven truncated texts (the Edge Radar's headline cards, the summary line of Execution tuning)
  had no tooltip with the full text.

Trading core, paper exchange, desk and UI:
- An exchange stop the market gapped through (beyond the 10% its market order may fill within)
  fired, filled nothing and was ended by the exchange, and the desk said nothing: the position
  stayed without a stop, shown as "armed", until the next re-sync (up to 60 s). The order stream's
  final status now reaches the stop: a critical alert at once, and the stop is placed again after
  10 s. A stop canceled from another client comes back the same way.
- A trading socket that was connected but silent (a half-open connection, the first seconds after
  sleep) let the fill watermark run on by the clock: an IOC whose answer was lost was taken for
  unfilled after 2.5 s and sent again - for a hedge, a doubled short. The watermark now stops at
  the socket's last message.
- An account snapshot asked for after a fill but answered from the state before it shrank the
  stop to the old position until the next snapshot. A state older than the market's last fill (by
  the exchange's own clocks) no longer sizes a stop or proves a position closed.
- After a jump of the wall clock or a sleep, the first tick could post on a book hours old: the
  engines ran before the stale-data check. With the socket silent for 5 s the check runs first.
- A private key cut short (24 to 31 bytes) loaded as another wallet, padded with zeros. A key is
  32 bytes or it is refused.
- HIP-3 Guard: switching to a profile with another depth window compared the same calm book with
  the old window's baseline - a trip and canceled orders at the click, or a real collapse hidden.
  The depth baseline starts again with a new window. A longer warm-up chosen while a market was
  tripped disarmed the sensor that had tripped it; and the spread sensor counted its readiness by
  the depth series.
- Guard and radar passed on numbers that are none: `-0` for the depth of an empty window, `inf`
  and `NaN` from prices at the edge of f64 or a missing oracle. Such readings are dropped at the
  door ("no reading"), and an empty depth is a plain zero.
- The journal said nothing of a torn last record (power loss mid-write): it is skipped as before,
  and the log now names what was cut. A `kerf.log` that cannot be opened no longer turns the file
  log off in silence: the desk starts and says why there is no log.
- `kerf build-info` and `kerf bench` failed on a broken `kerf.toml` in the folder; one-shot
  commands printed an error twice and wrote colour codes into redirected output; `doctor` did
  not tell "not sent" from "signed wrongly".
- Double sends: the 25 / 50 / 100% close buttons took a second press before the first answer.
- Numbers: `-0.00` in prices and fees, an exponent in a ladder price, `NaN` in durations, and a
  price under 0.0001 lost its digits. A failed command from the palette showed as a green toast.
- The chart's last-price tag covered the axis label behind it; the start button moved under the
  pointer when the book-impact box changed height or a form error appeared above it.
- CANCEL ALL or FLATTEN ALL while a limit order was being moved from the chart placed the order
  again after the kill switch. The move is dropped now, and the exit drops it too; a switch of
  account, network or mode waits until the move is done.
- Live, a limit order moved from the chart could be placed again with more than it had left, when
  a fill reached the fill stream after the cancel's answer. The new order now waits for the order
  stream's own word on what was left (and is given up out loud after 5 s without it). A cancel
  without an answer no longer says the order "stays": it may be gone, and the desk re-syncs.
- BE after a take-profit was dragged to a price removed that take-profit; a refused protector
  move put back a take-profit dragged meanwhile. Both keep the take-profit as it is now.
- A stop moved by hand under a protector was judged against the loosest stop of the position
  instead of the protector's own; replacing the protector's move in flight counted as a refusal
  and stretched its back-off.
- A maker close of a position under $10 was offered and then refused; it is refused up front
  with the advice that works (100% at market).
- Finished tasks dismissed, pruned or stopped by QUIT ENGINE within the same second were missing
  from the journal. Paper journals were shared by every account; they are one per account now.
- An order left on the exchange by an earlier session (its exchange stop, a leftover) was taken
  for this session's task or stop with the same number, since task numbers start at 1 every
  session: removing the old stop disarmed this session's stop instead, its line could be dragged,
  and when it fired it stopped this session's task. Such orders now show as `earlier#<n>` (also
  in the automation API's `owner`), are canceled by themselves when removed, are never chart
  handles, and their fills reach no task of this session; an old stop-loss that fires raises a
  critical alert. CANCEL ALL, cancel-market and a guard trip cancel them, protective triggers
  excepted.
- The stop-loss fill of an earlier session that drew this session's tag (1 start in 255) stopped
  the task of this session with the same number. Only a leg the task's own stop placed stops it.
- A pair that failed with one leg unhedged (a spread's refused hedge, a carry that could not sell
  its spot back, an unwind leg that could not be closed) said so only on its card. It now raises a
  critical alert and writes the execution log, with what to do. FLATTEN ALL skipped such failed
  pairs, leaving a failed carry's spot unsold while the sweep bought back its perp: it closes them
  now.
- Paper: prints replayed after a reconnect, and the recent prints a new trade subscription
  starts with, filled paper orders placed after them (a whole order at once). Only prints newer
  than the last one seen, and not older than the order, fill now. A reduce-only order under $10
  was accepted in paper whatever its size; as live, it is accepted only when it closes the whole
  position.
- A rotation of the journal or of kerf.log that another program blocked (Windows `os error 32`, a
  viewer holding the file) emptied the full file and lost its records. The file is copied to `.1`
  and then emptied instead; the copy is owner-only like the original.
- Export Session CSV wrote a spot pair as its wire coin (`@107`), which a spreadsheet runs as a
  formula. It now has a `name` column, and every text cell goes through the same guard as the
  journal's export.
- Spot pairs were shown by their wire coin (`@107`) in the execution log, task events, alerts,
  refusals, toasts, the hotkeys' messages, HIP-3 Guard and the Pairs form; they read `HYPE/USDC`
  everywhere a person reads them now (`coin` fields keep the wire name). The HIP-3 Guard is
  refused on a spot pair (no oracle, no deployer), and so is a spread with a spot leg in the form.
- A private key pasted into an account field was repeated in the error message; address errors
  never repeat the input now.
- The header pushed its last controls (Setup, Quit, at 150% also the search and sound) off the
  screen at 1920, 1536 and 1280 px; it fits at each now, with long account names shortened. Task
  card headers wrap instead of pushing their buttons past the card, the Edge Radar table keeps a
  few rows on a short window (the panel scrolls as a whole, the bottom panel is shorter there), and
  long preset names, alerts and exchange errors no longer widen a form or cover the window.
- LIVE had no banner of its own, and before the engine's first word the header lit PAPER and
  TESTNET and offered both switches. LIVE now has a red strip naming the network; nothing is lit
  and no switch works until the engine says; the 1-click switch, the hotkeys' messages and the
  notes under the Ladder and Pairs buttons say PAPER or LIVE.
- Ctrl+K opened the command palette under an open confirmation (Go LIVE), where it took the
  focus and Enter ran a palette entry; it does nothing while a confirmation is open. Canceling an
  order and removing an exchange stop from the bottom panel failed silently; they show the error.
- The carry card's funding history was read twice for a perp linked from two spot pairs.
- Live, a Smart Maker could over-fill by up to 92% of its size when it moved an order with
  `batchModify` while that order was filling: the replacement gets the size the request named,
  not what was left. It now moves an order in place only when no fill can be on its way (not at
  the touch, no unexplained print at its price, no step back, the previous replaced order
  reported) or when a full fill of the old one could not over-fill; otherwise it cancels and places
  again, and a second modify waits for the first replaced order to report. An oversized order is
  canceled at once also during a rate-limit back-off. What is left is less than one order (at
  most one iceberg slice); the engine fuzzer enforces that bound.
- FLATTEN ALL said nothing about spot tokens it does not sell (tokens are not positions: a kept
  carry spot, a carry's spot after a restart, tokens bought by hand). Its answer lists them
  (`spot_left`) and its alert names them.
- FLATTEN ALL's two sweeps (1.2 s and 5 s) skipped every market a pair was still closing and never
  came back to it: the rest of a position there (bought by hand, say), and whatever a pair still
  held when its close took longer, stayed open with no alert. Such a market is now swept once its
  pair is done, never while the pair closes it (that would close its legs twice); pairs are
  followed for 30 s, and what they still hold then is raised as a critical alert. The sweep never
  sells spot tokens: a carry sells its own spot when FLATTEN ALL asked for that.
- A 1-click order (or an order moved from the chart) that the rate guard was holding after a
  push-back from Hyperliquid went out after CANCEL ALL, FLATTEN ALL, CANCEL MARKET or a guard
  trip's auto-cancel, and rested on the book. A kill switch now drops the held orders it covers
  (logged `dropped: ...`); held exits, stops and cancels still go out.
- Live, the re-sync read the account's fills from the session start (or the start of a gap) with
  one `userFillsByTime` request, and Hyperliquid answers at most 2,000 fills: in a long busy
  session a fill the stream missed after the first 2,000 was never applied, and every request grew
  heavier. It now reads from the newest fill the last complete read held, less a minute of overlap
  told apart by trade id (however few trade ids the desk still remembers), page after page while a
  page is full; a read with a page missing applies nothing and leaves the fills watermark where it
  was.
- After a reconnect the passive engines resumed on the first fresh book, before the fills of the
  outage were in, and could size their next order without them. Markets now stay stale (engines
  held, new orders refused) until the user stream's snapshot or a complete re-sync has brought
  those fills. A reconnect's re-sync answered after the socket had dropped again closed the new
  gap, and one that failed was not asked again: the gap stays open now until a complete re-sync
  asked for after the socket came back, and it is asked again every 10 s meanwhile.
- On a switch of account, network or mode the core being replaced could still push a state after
  the new core's first one: the account before the switch showed again for a moment and its alerts
  replayed with their sounds. It goes silent when the switch starts (and talks again if the new
  core cannot be started).
- The DMS chip kept showing `DMS: >=$1M VOL` after the switch was turned off; it shows `DMS OFF`,
  with the exchange's answer in its tooltip.
- A carry whose perp had no bid to sell into (an empty book, seen live on testnet) bought its spot
  and then waited in OPENING for ever, hedge never sent, with an unhedged gap shown as $0. The
  hedge now waits at most 10 s for a book (`no price on <perp> to hedge at`), then the spot is sold
  back and the pair shows `REVERTED`, or fails out loud if it cannot be sold (critical alert); a
  carry's gap is valued at the spot price, leg B's price or not, and at the side of the spot book
  that is left (else the entry price) when it has no mid, never at $0 while tokens are held.
- Paper: a message of several trade prints was applied to the paper book as a whole before the
  engines saw any of its fills, so a Smart Maker that re-priced on the first fill sized the
  replacement without the later ones and could over-fill when the book then crossed it. Prints
  are applied one at a time now, each one's fills handed to the engines before the next.
- A switch of account or agent key (ACCOUNT menu, onboarding) wrote kerf.toml or the agent key
  before it checked the engines on the locked core: a task started in between made the switch fail
  with the files already changed, and the next start came up on the account the desk never reached.
  The core is locked and checked first now; a refused switch leaves kerf.toml, the agent key and
  kerf.network byte for byte as they were, and a switch whose new core cannot start puts kerf.toml
  back, and the agent key too: a forced new key's predecessor byte for byte and owner-only, a first
  key removed (the replaced key used to be lost). A change of account that kerf.toml could
  not take still moved the desk's own config to it; now neither changes. A switch that waited for
  the engine while Quit engine came in went on with it; it stops there now.
- A second KERF on the same config folder ran a second desk when started on another port
  (`kerf run --bind 127.0.0.1:8788` next to a desk on 8787), both appending to the same kerf.log
  and journals; started on the same port it still opened kerf.log (and could rotate it under the
  running desk) before it found the port taken. One desk runs per config folder now: the desk holds
  `kerf.lock` in its folder, and a second start says `KERF is already running on port 8787 (PID
  1234)` (in a message box for kerf.exe), opens the running desk and exits before it opens kerf.log,
  a journal, the session file or kerf.network, or binds anything. A desk with its config in another
  folder runs alongside; the system releases the lock when a desk's process ends, so a crash never
  blocks the next start. `init` and `agent-new` (also `--force`), which write into the folder, are
  refused next to a running desk with the same message (a forced `agent-new` replaced the key under
  it) and hold the lock while they write; `doctor`, `bench`, `build-info`, `scan` and
  `verify-builder` take no lock.
- kerf.log and kerf.log.1 could grow past 8 MiB when two processes wrote the log (each counted only
  its own lines; the one whose file was rotated away kept writing into kerf.log.1). The size is read
  from the file before every line, a rotation by the other process is followed, files left over the
  limit are cut back to their newest lines at start, and a line longer than the limit is cut.
- `Ctrl+Break` and closing the console window of `kerf run` (or kerf.com) ended KERF at once: no
  cancel of its working orders, the dead man's switch left armed if it was on (when it fires it
  cancels every order of the account, exchange stops included), the session file left behind. A
  second `Ctrl+C` during the shutdown did the same. Both now take the Quit engine path, and the
  console is answered until KERF has stopped (Windows allows about 5 s after the window is closed);
  SIGTERM on Linux and macOS too. The journal is synced to disk when the desk stops. A Windows
  logoff or shutdown ended a desk the same way, a double-clicked kerf.exe (no console, no window)
  included: a hidden window (never shown, no taskbar button) now starts the same shutdown at
  WM_ENDSESSION and holds the session's end until the desk has stopped, at most 20 s.
- The first account snapshot of a LIVE start is taken before market discovery and read no perp
  dex, so a standard account's perps counted as empty (shown as Unified, its spot USDC offered as
  the margin of a carry's perp short) until the next snapshot. Every
  snapshot reads the validator dex now, and until Hyperliquid has said the account's mode the
  balances are read the conservative, standard way (nothing pooled on a guess).
- The Execution Journal's net PnL took a spot buy's fee off twice: Hyperliquid's realized PnL of the
  sale (`closedPnl`) already carries it, since the fee is kept in the token bought (seen live:
  buys of 2 and 3 PURR at 4.5343 paid 0.0008 and 0.0012 PURR, and the sale of 3 at 4.5794 came back
  with `closedPnl` 0.12985667 = 13.7382 - 22.6715 x 3 / 4.998). The fee is still listed; net takes
  it off once.
- FLATTEN ALL left the rest of a position on a market a pair was still closing (bought by hand,
  say) until the pair was done; that rest is swept at once now, while the pair closes its own leg.
- Markouts of a fill the desk learned of late (after an outage, from the re-sync) were measured at
  the price of the moment it arrived; a horizon already past then is left unmeasured (`late`) and
  kept out of the averages.
- Two browser tabs on one desk took the candle chart from each other (one switching market sent the
  other back to "loading"). Each tab keeps its own chart now.
- A render error in one panel blanked the whole desk, CANCEL ALL and FLATTEN ALL included. Every
  panel has its own error boundary now (the failing panel says what failed, the rest works), and a
  failing header is replaced by a bar with CANCEL ALL, FLATTEN ALL and QUIT ENGINE.
- Chart and book: a line moved just before switching market was drawn on the next market's chart;
  a late refusal of the previous chart ("unknown market ...") was shown on the next one; line names
  and off-chart tags were drawn on top of each other; a line let go off the chart was sent at the
  edge price (it now goes back to its order); an order at the entry price cut the book's ENTRY tag;
  another market's first book frame flashed size jumps; the 1-click note and the leverage popover
  of the previous market stayed after a market switch.
- Layout: WEEKEND STRICT overflowed its button; several table headers at 1280 px and the thin-book
  WATCH button were cut or spilled; a long reason in Setup's API activity log scrolled that box
  sideways; the DMS confirmation sentence was garbled.

Tests:
- The routed soak test depended on the speed of the machine: its engines share the desk's rate
  guard, which refills on the wall clock, and an optimized build finished the run before the split
  order was ever let through. The run is paced now, and counts the fills of tasks still working.

## 1.0.0-rc.5.1

Fixes to the engines of rc.5. No new features. At this release none of it had run with real
orders.

### Fixed
- Position Protector: a refused move of the exchange stop reached the protector only when its
  30 s wait for an answer ran out, if the stop it was to replace still rested. It now learns it
  with the exchange's answer (a refusal, an HTTP 429, a lost answer), backs off 3 s and more, and
  asks again; the reason is in the Execution Log. The stop that rests is managed at its own level
  again (a later resize used to try the refused level once more), and it is placed again if it
  is gone. A move that no stop was working on fails at once instead of waiting for the timeout.
  With no stop on the exchange, the log says so and the account's trigger orders are read again.
- Passive TWAP, catch-up mode: the resting order was pulled before the check whether an IOC
  could be sent at all, and re-posted at the back of the queue when it could not. Nothing is
  pulled now unless a venue works, the other side of its book is within the Price Guard and at
  least $10 is on offer within the IOC's limit; otherwise the order stays (`catch-up skipped`
  in the task's feed).
- Smart Maker: after a re-quote was acknowledged, the order's own size was taken out of the
  remembered book level even when that level was smaller than the order (a snapshot from before
  the order existed), so the level vanished and the order stepped a tick deeper with a second
  `batchModify`. And a snapshot formed before the move, arriving after it, showed the order at
  its old price: it was followed there and pulled back a snapshot later. A level that cannot
  hold the order is now left alone, and for one second after a move the old order is taken out
  of the level it left, once per snapshot.
- Smart Maker: an overflow in the re-quote throttle at the very end of the `u64` clock (debug
  builds only).
- `kerf bench`: the shield's retreat benchmark answers the commands the engine returns with an
  acknowledgement (it measured 1 retreat instead of 5,000 since rc.5).

## 1.0.0-rc.5

Engines for working a size over time and across HIP-3 deployers, and for moving an exchange stop
as a position gains. At this release none of it had run with real orders. `kerf.exe` still
connects to the two Hyperliquid API hosts and nothing else.

### Added
- Passive TWAP: works a size over 1 minute to 24 hours in post-only slices (at most 240; by
  default the duration divided by 20, each window between 15 s and 5 min). Optional randomization
  (release times +-20% of a window, slice sizes +-15%), a Price Guard, a Max Spread Guard
  (0.1-1,000 bps) and two modes: `strict_passive`, and `catch_up`, which takes what the schedule
  is behind by with IOC orders 80% into each window, never beyond the Price Guard. Stale data, the
  HIP-3 Guard, the Price Guard and the spread limit pause the clock; nothing is released in a
  burst afterwards. The size is fixed in contracts at the start. It has its own form, with a
  preview of the slicing and of the expected saving (the estimate assumes passive fills at the
  touch), and it is in the automation API: `POST /tasks/twap` and the `passive_twap` action of
  `/signals`.
- Smart Router: a Smart Maker or a Passive TWAP can be split across up to three listings of the
  same contract by different HIP-3 deployers (prices within 2%), by depth near the mid and by
  cost, under one budget. A share moves to another venue only after the giving venue confirmed
  its cut, so the venues together cannot fill more than the order. A venue that goes stale, is
  paused by the guard, leaves the Price Guard or fails gives its share to the others. An exchange
  stop is placed per deployer where a position opened. A script can split a TWAP only, and not
  while Allowed Markets is set (`403 coin_not_allowed`): a split may trade other deployers'
  listings.
- Venue Advisor: a chip (`Better venue: xyz:NVDA saves +4.8 bps ($48 on $100k)`) when a liquid
  listing of the same contract is at least 1.5 bps cheaper for a passive entry (its whole quote
  lower, not just a wider spread; maker + builder fee; next hourly funding).
- Position Protector: Auto-BE moves the exchange stop to breakeven once the position is a set
  percentage in profit (trigger 0.01-100%, offset 0-500 bps or the round-trip fees); the step
  trailing exchange stop follows the best mark (activation 0.01-100%, distance 0.05-50%, step
  5-500 bps, 20 by default). Both move real reduce-only trigger stops, never loosen one, move at
  most once per 3 s and wait while the request budget is low or the exchange pushed back. They
  watch Hyperliquid's mark price, the one its triggers fire on, and the Protect window shows it
  next to the trigger: it can sit a few bps off the middle of the book. At most 32 positions at
  once.
- `%` size buttons (`10% / 25% / 50% / 100%`, `/api/size-pct`): that share of the free margin at
  the market's leverage, 5% kept back for fees and slippage, per leg for a pair. Paper mode sizes
  from a simulated $100,000.
- Execution hotkeys, off by default (Setup): `Shift+B` / `Shift+S` start a Smart Maker buy / sell
  at the best bid / ask with the form's size, `Shift+X` closes 50% of the position as a maker,
  `Esc` cancels KERF's working orders on the current market through the new `/api/cancel-market`
  (exchange stops stay).
- Execution Scorecard: the line "Saved vs Native HL TWAP", the Passive TWAPs' fills against taking
  every slice at its start, net of every fee (`twap_saved_usd`, `twap_saved_bps`, `twap_usd` in
  the API).
- Automation API: `tasks.split` and `tasks.passive_twap` in `GET /state`; `POST tasks/twap` in the
  `endpoints` of `GET /capabilities`; `docs/openapi.yaml` and `docs/extensions.md` updated;
  `examples/extensions/python-passive-twap.py` added (run against a paper desk only).

### Changed
- Internal: a Smart Maker can be resized by an engine that owns it, and idles as a "standing"
  order while it has nothing to work. The Smart Router and the Passive TWAP are built on that.
- The catch-up IOC orders of a Passive TWAP are optional actions for the rate guard: they wait
  their turn like any new entry. A pair's hedge still always goes out.
- The other deployers' listings of the selected market are followed with full books, not just the
  top of the book, for the venue advisor and split orders.

### Fixed
- UI: the radar status line is no longer cut in the middle of a word.
- UI: spacing in the order book header.
- Smart Maker: after its own order was canceled or re-priced, the next price could come from a
  book snapshot that still showed that order. It was then posted next to its old price and pulled
  again once a book showed it alone, a wasted cancel and re-post. The stored top of book now drops
  the order as soon as it is gone.
- Smart Maker: a task whose exchange stop-loss fired kept working the rest of its size, so what it
  bought next was sold again by the re-armed stop. It now stops when its stop-loss fires; so do a
  split order and a Passive TWAP.

## 1.0.0-rc.4

Still four main tabs; everything new is inside them or in Setup. `kerf.exe` still connects to the
two Hyperliquid API hosts and nothing else (no CDN, no web fonts, no telemetry).

### Added
- Candles in Market Pulse (`PULSE | CANDLES`, `1m · 5m · 15m · 1h`): 360 candles from
  `candleSnapshot`, then the `candle` stream (pushed at most 4 times a second), on a plain canvas
  with volume, a crosshair with OHLCV, the last price and the desk's live levels (ENTRY, resting
  limit orders, exchange SL / TP; an off-scale level gets an edge tag). The Pairs tab can show
  leg A's candles instead of the spread.
- Favorites: starred markets stay on top of the market list, with a filter next to the search;
  remembered in the browser.
- Leverage and margin mode from the order book header (`10x · Cross`): a slider, `1x / 3x / 5x /
  10x / Max`, Cross / Isolated (Cross locked, with the reason, on isolated-only markets). Live it
  signs `updateLeverage` with the agent wallet (checked by `doctor`); paper applies it at once and
  $ risk sizing uses it.
- BE in the positions table: the exchange stop moves to the entry plus the round-trip fees,
  rounded toward profit. Refused, with the reason, while the position is not far enough in profit;
  an existing stop keeps its take-profit.
- Live tab title, `NVDA 130.65 · +$42.10 | KERF`, updated at most once a second.
- READY TO EXECUTE: until the first task runs, the workspace shows the order the form would place,
  its maker + builder fee against the taker fee, Shield and Exchange SL. In paper mode, Run $1,000
  Paper Demo starts a Smart Maker buy one tick inside the spread. The Pairs tab has its own preview.
- Toasts in the bottom-right corner for actions (order placed, leverage changed, stop moved to
  breakeven, token copied, favorites, extension rules) and for engine alerts.
- Automation API:
  - A Read-Only token (`kerf-ext-read.token`: every `GET` and the stream; any `POST` gets
    `403 insufficient_scope`) next to the Trade token (`kerf-ext.token`, the file rc.3 used, so
    existing scripts keep working). Copy and Rotate for each.
  - `POST /signals`, one idempotent entry point: `maker_buy`, `maker_sell`, `ladder`, `pair_open`,
    `close_position`, `cancel_all`, `flatten_all`, sized by `size_usd` or `max_risk_usd` + `sl_pct`,
    with `tp_pct` and a `source` tag for the execution log. A `signal_id` repeated within 10
    minutes gets the first answer back with `deduplicated: true`; the same id with another body is
    `409 signal_id_conflict`; a refused signal can be sent again.
  - `GET /markets` (tick and lot sizes, leverage, growth mode, ISO · ADL, fees, OI caps),
    `/scorecard` and `/candles` (the chart's candles or a short-lived cache).
  - Allowed Markets (empty = all); request buckets (reads 20/s, trading 5/s; `429` with
    `Retry-After`); one error envelope, `{"ok": false, "error": {"code", "message", "hint"}}`, with
    exact statuses for every refusal; a case-insensitive Bearer scheme.
  - Stream: `?topics=` filters, a WebSocket ping and a `heartbeat` message every 15 s, `ping` ->
    `pong`, a `session` message on a network or mode switch, `lagged` for a slow client (dropped
    after 10 s of back-pressure), at most 16 connections.
  - Setup -> Extensions & API: both tokens, Max Order USD, Allowed Markets, Test API Connection
    (run in-process through the real router, no socket), cURL / Python / Signal JSON snippets, and
    the API Activity Log of the last 20 requests with the reason for each refusal.
  - `docs/openapi.yaml` (OpenAPI 3.1); `docs/extensions.md` rewritten; `python-signal-bridge.py`
    updated, `telegram-alert-forwarder.py` and `tradingview-local-adapter.py` added. All
    standard-library Python, shipped in the release archive with the docs.
- Browser session for the desk's own API: a random secret made at every start, handed to the
  browser in the link KERF opens (`/?k=<secret>`) and kept as an HttpOnly, SameSite=Strict
  cookie. Without it the desk's endpoints answer `401` and the page asks you to start kerf.exe
  again; a second launch opens the running desk signed in. Details in `docs/api-spec.md`,
  section 9.

### Changed
- Layout: every module (MARKETS, ORDER BOOK, the form, the workspace, the execution log) is a card
  on a dark canvas. The order book shows as many levels as fit (4 at 1080p / 150%, 10 at 100%).
  Sans-serif for labels, monospace with tabular figures only for data. Green and red mean market
  direction only; lime marks the logo, the active main tab and the one primary action of a screen;
  everything else is graphite and white. 120 ms transitions.
- Plainer labels: Setup's network check reads "Network lock verified", the radar's funding card
  "High funding carry".
- The desk accepts an `Origin` only from its own page on its exact port (developer builds also
  accept the Vite dev server on port 5173).
- `kerf.toml` is saved atomically (a temporary file renamed over it). The agent key, the tokens,
  the session secret and `kerf.log` are readable by your account only (0600 on Linux and macOS, a
  protected ACL on Windows).
- Candle downloads caused by scripts share the desk's Hyperliquid budget: a burst of 10, then one
  every 5 s. Past that, `/candles` serves an older copy (`cache (stale)`) or answers `429`.
- Live, a Smart Maker or a pair leg whose order went away waits for the order's final status
  (`orderUpdates`: filled, canceled, marginCanceled, rejected) and the fills it reports before
  posting again, so a fill in transit can no longer over-fill the task.
- CANCEL ALL keeps the exchange stops that protect positions.
- Market metadata (growth mode, fees, margin flags, maximum leverage) is read again every 10
  minutes, so a deployer's change reaches the fee stamps without a restart.
- Once QUIT ENGINE or Ctrl+C starts the shutdown, nothing can open or add to a position
  (`KERF is shutting down: nothing new starts`); cancels and closes still run.
- `/signals` runs the task on its own: a client that gives up does not abort it, and a retry gets
  the first answer.
- Open streams check their token again: rotating it or switching the API off closes them at once
  (code 1008).

### Fixed
Trading core:
- Essential actions the rate guard held back (a click, a guard protection, a re-sync cleanup) were
  dropped; they are now queued (up to 256) and sent as soon as the guard allows.
- Account snapshots could overtake each other, and a partial read showed positions on unread dexes
  as flat. Snapshots now apply in request order, positions per dex, balances only from complete
  reads.
- A failed dead man's switch renewal or disarm while a deadline was armed waited 60 s, long enough
  for the switch to fire; it is now retried after 3 s.
- A pair stopped by CANCEL ALL (or by canceling its entry by hand) resumed when its market came
  back from stale data. A market back from stale data now resumes only once its engines have the
  fresh book.
- Markouts could be priced from a frozen book; they now use the exchange-wide mids when the
  market's own book cannot be trusted.
- An exchange stop refused as "reduce only order would increase position" right after a close
  raised a false alarm; the next account snapshot now decides. A stop alarm repeats at most once a
  minute.
- A re-sync answer requested before an order closed could bring that order back.
- A leverage read sent before a confirmed change overwrote it.
- Live orders for a vault or agent address as the active account are refused (they would land on
  another account than the one the desk watches).
- While the fill stream stalled (live, socket down), finished pairs never settled and piled up,
  each one in every state push, until the whole desk slowed down. At most 64 are kept now; the
  first to finish go first, each with a line in the execution log.

Paper exchange:
- Reduce-only orders could open or flip a position; what they can no longer reduce is now
  canceled, as on Hyperliquid, and the owning engine is told.
- One trade print could fill more than it left after the queue; it is now shared between our
  orders oldest first. The rest of a marketable limit order is no longer filled again by the
  liquidity it already took.
- A fired stop that finds no liquidity within its limit is reported and placed again.

Engines:
- Smart Maker: a refused or unanswered cancel is retried with a growing back-off and the order is
  not forgotten; waits are clamped, so a clock that steps back cannot freeze a chase.
- Exchange stops: refused or unanswered cancels are sent again, after the stop the position needs;
  stops no longer stack up while every placement goes unanswered; a leg found missing at a re-sync
  is placed again.
- Ladder: refused or unanswered cancels are retried; a re-sent level gets a fresh client id while
  late fills of the old one still count; a late fill of a stopped level gets its take-profit; no
  take-profit at or below zero.
- Pairs: late entry fills are hedged (or closed, if the pair has closed); a lost IOC answer is
  settled from the fill stream, counting fills that arrived while it was in flight; "try later"
  answers back off without using up an attempt; a hedge that cannot be sent for too long fails the
  pair; a NaN mid no longer sizes leg B at zero (which left leg A naked).
- HIP-3 Guard: one-sided books are handled; unusable settings (zero, negative, NaN, a warning above
  the trip level) are refused or replaced, with the reason logged; an oracle stop fires again for
  what its close left, never for a flat or flipped position.

API, app and UI:
- `L2Book::sweep` could panic on a decimal overflow with absurd book levels; it now stops the
  sweep there and skips levels without size or price.
- WebSocket upgrades accepted client messages of up to 64 MiB on the stream and the UI socket; now
  64 KiB.
- On Windows, a refused request with an unread body could reach the client as a connection reset
  instead of its 401 / 403 / 429; small bodies are now read first. The same went for the 413 of a
  body over 2 MiB; up to 16 MiB it is now read and thrown away before the answer.
- An rc.3 install with the API on had no Read-Only token until the API was switched off and on.
- The ladder's order count was not validated; outside 3-12 it is now refused.
- A browser far behind the desk's WebSocket feed grew the desk's memory; past 128 messages it is
  disconnected (code 1013) and reconnects with a fresh snapshot.
- An extension rule's cooldown could overflow; more than 7 days is refused.
- A hand-edited `max_order_usd` that is not a dollar amount switched the cap off; KERF now refuses
  to start.
- UI: hotkeys work on non-Latin keyboard layouts; alerts are not replayed after a reconnect;
  sounds and alert toasts work in a hidden tab; Guard thresholds are checked before Apply; a chart
  that appears after the first render gets its real width; rounded figures never show as `-0.0`.
- `tradingview-local-adapter.py` no longer answers TradingView with 200 when a mistyped `KERF_URL`
  hits the desk's page instead of the API.

### Tests
- About 500 tests, up from 288 (6 of them developer-only, 6 Windows-only). New: scoped tokens,
  signal idempotency, API guardrails, the error envelope, `updateLeverage`, breakeven stops,
  candles, the token migration, one regression test per fix above, and fuzz harnesses for the
  parsers, the core, the engines against a simulated exchange, pairs, the guard, the paper
  exchange and price rounding, plus penetration tests over real HTTP. `doctor` checks 20 request
  formats (`updateLeverage` x3 added).

## 1.0.0-rc.3

Still four screens. `kerf.exe` still connects to the two Hyperliquid API hosts and nothing else.

### Added
- Post-fill markouts at +5 s and +30 s for every fill (live `userFills`, paper fills):
  `(mid - fill) / fill` for a buy, mirrored for a sell, in bps and dollars. Two new columns in the
  execution log; the pending queue is bounded (512) and dropped checks are counted.
- Execution Scorecard behind SESSION FEE SAVINGS: maker vs taker fees saved (net of the builder
  fee), book impact saved, shield retreats with the share confirmed and the adverse selection
  avoided, average markouts, the KERF fee paid against the execution value. Export Session CSV
  (the journal keeps the last 5,000 fills).
- `Next funding MM:SS` in the radar header and on the pair chart; "Fees paid back in X.Xh of
  funding" on the pair form and open pairs when funding pays the pair.
- Funding-Flip Auto-Exit (Pairs, Execution tuning): when the net funding stays below a threshold
  (default 0% APR) for the sustain time (default 15 min), the pair closes itself (maker close,
  taker fallback) with an alert and a `funding_flip` event. Shorter dips do nothing.
- `ISO · ADL` badge for isolated-only markets (`onlyIsolated`, `marginMode` `noCross` /
  `strictIsolated`): HIP-3 backstop liquidators only take cross-margin markets, so a squeeze ends
  in auto-deleveraging. Open-interest caps from `perpDexs`: `CAP` at >= 90% of the cap,
  `OI STRESS` for crowded open interest with a wide basis or funding.
- Cross-Deployer Oracle Guard (HIP-3 Guard; on in WEEKEND STRICT): a market's oracle against the
  median oracle of the other deployers of the same asset; beyond 1.5% the guard trips with
  `DEPLOYER ORACLE ANOMALY`. Groups whose listings quote different units are never compared.
- Scaled Ladder Max Risk ($): with an exchange stop, the grid is sized so that the loss at the
  stop, every level filled and all fees included, stays within the dollar risk.
- Stealth Randomization (Smart Maker, with an iceberg slice): every slice varies by +-15% on the lot
  grid (never below $10) and the next one waits 100-400 ms.
- Account modes: Manual, Unified Account and Portfolio Margin, read with `userAbstraction`;
  Unified and Portfolio Margin balances from `spotClearinghouseState`. Setup and the account menu
  show the mode and the available balance.
- `verify-builder` checks, before any order, that the builder address is in standard (Manual) mode
  with at least 100 USDC of perps account value.
- Local automation API `/api/ext/v1`: capabilities, radar, state, tasks (maker, ladder, pair,
  guard), emergency cancel-all / flatten-all, and a WebSocket stream of `fill`, `markout`,
  `toxic_retreat`, `guard_trip`, `radar_signal`, `funding_flip`. Off by default, loopback only, a
  random 256-bit bearer token, browsers refused with 403. Tasks pass the extension cap
  (`max_order_usd`, $5,000 by default) and then the same path as the desk. A task's market is
  subscribed first and given up to 5 s of fresh data before the stale-data guard judges it.
- `*.kerf.json` modules in `extensions/`: radar rules (highlight, alert, `radar_signal`) and
  presets for pairs, ladders and Guard profiles, listed in Setup with on / off and Reload. Data
  only, size-limited, validated.
- `docs/extensions.md`, `examples/extensions/weekend-dislocation-alert.kerf.json` and
  `examples/extensions/python-signal-bridge.py`.

### Changed
- `TRADEMARK.md`: the KERF name, logo and official builds stay with the project, so forks
  (especially with another fee model) take another name and logo. The fee protection of official
  builds is unchanged.

### Tests
- 288 tests (282 in a release build), up from 252: markouts, the funding-flip guard, the
  cross-deployer oracle guard, ladder risk sizing, stealth slices, the scorecard, account modes,
  OI flags, extension modules, and the extension API end to end over real HTTP.

## 1.0.0-rc.2

Hardening for trading with real money. Every fix has its own regression test.

### Fixed
- Missed fills after a reconnect: the fill stream's snapshot on (re)subscribe was treated as old
  history, so a pair could stay unhedged, a Smart Maker over-fill and a stop keep its old size.
  The snapshot is now reconciled against the fills the engines have seen.
- A lost answer to a place, modify, hedge, close, ladder grid, take-profit or stop could double an
  order. The engine now clears it by client order id (or settles an IOC from the fill stream)
  before anything is re-posted.
- Client order ids restarted with every session, so a re-sync could take an earlier session's
  stop for a leftover. Every id now carries a session tag.
- A request KERF refused itself (rate guard, stale data) was handled like a lost answer; it is now
  a definite "not sent".
- A $10 order rounded down to the lot came out at $9.98 and was refused. It now gets one lot more,
  never beyond 110% of the request.
- An iceberg slice under the $10 minimum ended the task as "dust"; the smallest tradeable slice is
  now shown. Dust endings say what is left and what it is worth.
- At 1080p / 150% the header pushed CANCEL ALL, FLATTEN ALL, Setup and Quit off-screen. It now
  sizes itself with container queries; the risk controls always stay visible.
- Smart Maker id sets, the seen-fill set and stop legs had no cap; every buffer is now bounded.
- The log rotates while running (8 MiB, one previous file kept), not only at start-up.

### Added
- Re-sync after every reconnect and every minute while anything works on the exchange: open
  orders, positions and recent fills are read back; orphans and earlier sessions' leftovers are
  canceled, except their exchange stops and orders placed by hand; orders younger than 1.5 s are
  left alone.
- Stale data guard: no socket or book data for 5 s, a book that disagrees with the market's
  context, or a lost connection shows STALE DATA, blocks 1-click and pauses new entries (exits
  keep working).
- Rate guard: a token bucket (30 burst, 4/s) for optional actions, exponential backoff (1 -> 60 s)
  after a rate-limit answer, slower when the address budget runs low. Cancels, stops, hedges and
  reduce-only exits always go out.
- Prices across powers of ten (`9.9999 -> 10.000`, `99.999 -> 100.00`, `999.99 -> 1000.0`) checked
  on the exchange grid everywhere; NaN, infinite and negative inputs refused; the $10 minimum
  checked before signing.
- QUIT ENGINE and Ctrl+C say exactly what happens: KERF's working limit orders are canceled and
  the dead man's switch is disarmed; Exchange SL orders, positions and manual orders stay.
- Orders reach the exchange only as a `CertifiedOrderBatch` of `FeeStampedOrder`s. Release builds
  cannot change the fee or the builder address; the override is developer-only (debug, feature
  `dev-custom-builder`). A release build without `DEFAULT_BUILDER_ADDRESS` does not compile;
  `dev-allow-empty-builder` makes a labeled local test build. `release.yml` checks the address and
  refuses developer features.
- License: MIT with a Fee Integrity Condition (builds with the fee removed or redirected may not
  be distributed).
- Copy sanitized diagnostics (Setup, Ctrl+K) and Test reconnect (a 6-second outage drill).
- Soak test: 200,000 book updates through the whole core with a counting allocator (flat heap, no
  drift); `kerf bench` prints the same run.

### Changed
- Release profile: fat LTO, one codegen unit, stripped. The test suites also compile and run in
  release.
- Order book pushed at most every 40 ms, radar every second; the page caps its own renders. The
  radar, the forms and the log rows no longer re-render with unrelated updates.
- Fixed column widths in the radar tables and the header, so a changing digit never moves the
  layout. Inline reasons for refused input; sounds re-made as short mechanical clicks.

## 1.0.0-rc.1

The terminal is renamed to KERF - Microstructure Execution Desk.

### Added
- Name, mark (two planes split by a thin cut) and palette: graphite surfaces, one lime accent;
  green and red only for buy / sell, bids / asks and profit / loss.
- Binary `kerf` / `kerf.exe` with the icon and version information embedded (`build.rs` writes the
  resource file), and a console version `kerf.com`. Config `kerf.toml`, agent key
  `kerf-agent-<network>.key`; an older `hl-edge.toml` and `agent-<network>.key` are still read. The
  agent is approved under the name `kerf`.
- Attach Exchange Stop (Smart Maker, Ladder): a reduce-only stop-market trigger (`tpsl: "sl"`,
  optional take-profit) placed on Hyperliquid at the first fill, resized as the position grows
  (the new stop rests before the old one is canceled), removed when the position is gone.
- Set SL from the positions table; the stop follows the position's size.
- The dead man's switch is held off while an exchange stop is managed (`DMS: HELD FOR SL`), since
  `scheduleCancel` might cancel the stop too.
- Order book: your orders on their price rows with a cancel button, ENTRY / SL / TP markers, and a
  1-CLICK lock (off by default): left click posts a post-only order, right click cancels yours.
- Positions: 25% / 50% / 100% close buttons, Maker (reduce-only Smart Maker) or Mkt (reduce-only
  IOC).
- Sub-account switcher in the header, refused while anything runs; sub-accounts are traded by the
  master's agent with `vaultAddress`.
- Unit-mismatch guard in the radar: listings whose prices differ by more than 25% are kept out of
  the arb list, with a counter.
- Ctrl+K command palette; execution sounds (Web Audio) with a switch in the header.
- Setup in three steps (account / sub-account, the two approvals, a checklist before going live)
  under a runtime check of the network lock.

### Changed
- Forms keep only what starts a trade; the rest folds under Execution tuning with a one-line
  summary. Guard: STANDARD, WEEKEND STRICT and SCALP profiles, thresholds folded under Custom
  thresholds.
- Double-clicking `kerf.exe` starts mainnet in paper mode and opens the browser, without a console
  window; a second launch opens the running desk. Quit engine stops every task and exits.

## 0.3.0

### Added
- Edge Radar (first tab): every loaded market scanned live, each row with a one-line explanation
  of where the money comes from.
  - Cross-deployer arb: the same underlying on two deployers, measured against each venue's own
    oracle, so a structural gap between the oracles shows as "oracle basis" and is never passed
    off as an arb. Executable edge after both taker fees, net funding APR, growth mode of both
    legs. Open arb pair loads it into Pairs.
  - Oracle dislocation: mark - oracle in bps (amber > 10, red > 25), with funding, volume and open
    interest.
  - High funding carry: the hourly rate annualized, with the side that receives it.
  - Thin book / squeeze: spread against its own one-minute median, and depth imbalance.
  - Filters: all / HIP-3 only / crypto, and liquid only (>= $250k a day).
  - Runs on Hyperliquid's market-wide WebSocket streams on its own connection: no REST weight and
    no delay for the trading feed.
- Scaled Ladder: 3-12 post-only orders between two distances from the touch or two prices clicked
  in the book; flat, exponential or front-loaded sizes; one signed `order` request for the grid,
  one `cancel` to pull it. Auto-TP: a reduce-only limit at +X bps from each fill.
- Pairs chart: gap or beta-weighted spread, Z-score with a +-2 sigma band, net funding APR.
  One-click presets and the radar's top arbs.
- $ Risk Sizing in Smart Maker and Pairs: size from the dollar risk and the stop distance, fees
  included.
- Net exposure in the top bar and the positions panel; Cancel all (`Shift+C`) and Flatten all (two
  clicks). Hotkeys `Shift+C`, `Esc`, `?`.

### Fixed
- Dead man's switch: a refusal for lack of volume (accounts below $1M of cumulative volume) is not
  an error. The indicator shows `DMS: >=$1M VOL`, no further `scheduleCancel` is sent that session,
  and the local cancel-on-exit stays active.
- Paper exchange: a plain limit (GTC) order now rests whatever does not cross.
- Mids for every market come from `fastAssetCtxs` (before, only the first six HIP-3 dexs had live
  mids); contexts refresh about every 20 s over WebSocket instead of a REST poll a minute.

### Changed
- Order book depth heatbars; click a price to send it to the active field or copy it.
- Setup: one Approve builder fee (0.005% max) button with its status; the builder address moved
  under Advanced.

## 0.2.0

### Added
- Adaptive builder fee: 0.2 bps on HIP-3 growth-mode markets, 0.5 bps everywhere else, so a maker
  fill stays cheaper than a taker fill everywhere. The approval is capped at `0.005%`. Paper mode
  charges the same rates.
- Anti-Toxic Shield (Smart Maker, on by default): on a depth collapse on our side (-70% within
  500 ms), a 5:1 book imbalance against us, or an oracle tick against us, the order steps two ticks
  back for one second. Each retreat is later labeled *toxic move confirmed* or *false alarm*.
  About 100 ns per book update.
- Live book impact above the Start button: sweep VWAP, levels walked, impact in bps and the
  estimated cost of a market order in dollars.
- Maker close for pairs: leg A exits passively and every partial fill is mirrored on leg B; taker
  fallback after 20 s; a stop loss always closes as taker.
- Best-venue hint: the same underlying on other HIP-3 deployers, compared on growth mode and the
  60-second median spread.
- Dead man's switch: while a Smart Maker or Pairs task runs live, `scheduleCancel` is renewed
  every 10 s to now + 35 s, and disarmed when the tasks end. `DMS ARMED` in the top bar.
- Oracle-anchored stop (HIP-3 Guard): fires only when the oracle crosses the level.
- Host allow-list for every outgoing HTTP / WebSocket URL; redirects disabled. A
  Content-Security-Policy on the UI.
- `verify-builder`: a live testnet check of whether `batchModify` keeps the builder code.
- Release workflow on GitHub runners with `SHA256SUMS.txt` and build-provenance attestations.

### Fixed
- Engines count only fills of their own orders (by client order id); a timed-out maker close could
  count the finishing taker fill twice.
- The Smart Maker shield ignores the book while its own request is in flight.
- `scripts/build.ps1` works in Windows PowerShell 5.1 (native stderr no longer aborts the build).

### Changed
- Prices use the market's tick everywhere (`130.50`, never `130.5`); the header shows the real tick
  and lot.
- Live market pulse (spread, mark - oracle, depth imbalance within 10 bps; 5-minute window) on
  every tab.

## 0.1.0

First MVP: Maker Chase, Pairs, HIP-3 Guard, paper simulator on live data, EIP-712 signing checked
against the official SDK and the testnet API.

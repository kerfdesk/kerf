# Safety and recovery

- Re-sync. After every reconnect, and every minute while anything of ours works on the exchange,
  KERF reads back the open orders, positions and recent fills. Fills missed during the gap are
  applied (pairs re-hedge, stops resize), orphan orders are canceled and nothing is placed twice.
  Fills are read from where the last complete read ended, page by page, so a long busy session
  loses none; after a reconnect the engines wait until the fills of the outage are in.
  An order whose answer was lost in transit is cleared by client order id before anything is
  re-posted.
- Final order statuses. A Smart Maker or a pair leg whose order went away waits for the
  exchange's final status of that order (filled, canceled, marginCanceled, rejected) and the fills
  it reports before posting again, so a fill still in transit cannot over-fill the task. The
  paper exchange reports final statuses the same way, so paper runs the live path. The wait for a
  final status is bounded (2 s): if the order stream stalls longer, the fast mode goes on with
  the fills it has seen (Strict Zero-Overfill does not).
- Re-pricing. Live, the Smart Maker moves an order in place (`batchModify`) only while it chases
  a market moving away from it, or when even a full fill of the old order could not over-fill (an
  iceberg slice with room). At the touch, when the book moves toward the order, after an
  unexplained trade at its price, or before the order a modify replaced has reported, it cancels
  and places again. Residual risk: an order that fills in the instant before a `batchModify` lands
  can over-fill the task by less than one order - at most one iceberg slice, or the whole
  remaining size without one. In the engine fuzzer (10,000 live episodes with every in-flight race)
  that happened 6 times, the worst by 27.5% of the size (36 times and 91.9% before this rule).
  Paper applies every command and every trade print at once, its fills handed to the engines as
  they happen, so it has no such race.
- Strict Zero-Overfill (Smart Maker, `Execution tuning`, `zero_overfill` in the APIs). No
  `batchModify` unless full fills of every order in doubt could not over-fill (an iceberg slice
  with room); every other re-price cancels, waits for the final status and places the rest, sized
  on it. An order whose final status is late keeps its unfilled size counted as filled until it
  reports, its fills cover it, or 10 s of unpaused time have passed (the stale-data guard pauses
  the chase while the stream is down). Engine fuzzer, 10,000 episodes per profile (atomic, paper,
  racy with trade prints, racy with order and fill streams stalling 3-6 s): no over-fill. The
  fast mode in the same stalling profile over-filled 72 of 10,000 episodes, the worst by 156.6% of
  the size. Strict is slower to follow a moving market: two requests and a wait per re-price.
- Stale data guard. No book or socket data for 5 s, a book that disagrees with the market's own
  context, or a dropped connection: the order book shows STALE DATA, 1-click is blocked and every
  engine pauses new entries until the data is live again. Exits keep working.
- Breakout entries across stale data, sleeps and restarts. Readings on stale data, with the dead
  man's switch deadline passed, with the request budget low or with the account not yet verified
  do not count, and the cross is counted afresh afterwards. When the desk has not ticked for 5 s
  (the computer slept, the process was suspended) or its clock was set back, no reading counts
  for the next 2 s, whatever the socket hands over first, and no new entry is armed in that time.
  CANCEL ALL, FLATTEN ALL and cancel-market drop waiting entries and cancel a resting remainder
  and a resting exchange trigger; a HIP-3 Guard pause pulls an exchange trigger too; a dead man's
  switch that fired drops them all. Waiting entries are kept in
  `kerf-standing-<network>-<account>.json` next to the config (section `entries`), written before
  an entry is reported armed and again before its order leaves. After a restart one is armed
  again only if the first live price is still on its starting side; a level crossed while the
  desk was away ends it as `missed while offline` with an alert, never fired late. An expired one
  is dropped, and one that had fired comes back `interrupted` with an alert to check the position:
  its order is never sent twice. An exchange-trigger entry is not armed again: live, it follows
  the trigger it saved (the same client order id), and a re-sync that no longer finds it ends the
  entry as `interrupted`; on paper, whose exchange starts empty, a restart ends it as canceled
  and says so.
- Rate guard. A token bucket in front of every optional action (re-quotes, new entries), and the
  exchange's two limits kept apart. The wallet's quota (`userRateLimit`, one request per USDC
  traded) is charged per action, as Hyperliquid charges it: a batch of 20 orders costs 20. 15 % of
  the largest budget seen (300 to 5,000 actions) is the panic reserve, kept for CANCEL ALL,
  FLATTEN ALL and Anti-Snipe: Smart Maker, ladders and the copier are slowed at twice the reserve
  and paused at it. The IP address's limit (HTTP 429) has its own counters and its own push-back
  (1 -> 60 s); on a shared VPS address it can be another tenant's traffic, and the header and
  Diagnostics say which of the two it is. The desk's own share of that address's 1200 of weight a
  minute is small since 1.2.0: a dex the account has nothing on is read in turns every 30 s
  instead of with every snapshot, the role and the approvals every 5 minutes once they are in
  order, and a re-sync or a later round of the kill switch's check reads the dexes the desk works
  on ([docs/api-spec.md](api-spec.md) 3.3 has the table). Cancels, stops, hedges and reduce-only exits always go
  out; a click or a guard protection the guard holds back is queued and sent as soon as it allows.
- Kill switch barrier and check. CANCEL ALL, FLATTEN ALL and an Anti-Snipe action start a new
  panic epoch. Anything an older epoch decided that has not reached the exchange is dropped where
  orders are sent: a command of an engine that was running when the switch was pressed, a bot's
  intent or a copied order admitted before it (the copied order keeps the part that closes).
  CANCEL ALL and FLATTEN ALL also put the bots on PAUSE BOTS until you press RESUME BOTS: the
  automation API, and, on a desk where an agent may propose (MCP on, Read-only off), the queue of
  proposals, which they empty and which refuses a new proposal until then. Then the desk asks the exchange what is left - the open orders over REST, beside a fresh
  account snapshot - and cancels again whatever survived (an order placed or modified in the same
  instant), until an answer shows nothing left. The check never holds anything up: it runs beside
  the desk, its first look comes 200 ms after the exchange answered the last cancel of the press
  (every dex read at once), later looks follow only when something was left (250 ms, then longer),
  and after eight seconds it ends with what it knows. On mainnet, with three orders to cancel, the
  verdict came 0.5 s after the cancel was answered. Exchange stops and take-profits stay. The
  header shows `CANCEL ALL: verifying`, `sweeping`, `clean` or `N left`.
- FLATTEN ALL in two steps. Step 1: CANCEL ALL as above, then every position is closed with a
  reduce-only IOC bounded by the Flatten Slippage Cap - 3 % by default, 0.1 to 10 %, set in Setup
  -> Risk & Execution. `Capped IOC` uses that cap for every closing round; `Escalating IOC` goes
  2 % -> 5 % -> 10 %, each round only after the account was read again. Every cap is measured from
  the price at the first round, so a second round cannot follow a thin book down. Step 2: if the
  book did not take the whole position inside the cap, the desk says so and keeps saying so - a
  red `RESIDUAL POSITION REMAINS` with the size, read from the exchange after the last round -
  and one click on `FORCE FLATTEN (10% CAP)` closes the rest. A position is never left open
  silently, and never sold beyond a cap nobody chose. Every closing order of the run goes out
  without the builder code from its first request (a close must not spend a round trip on a
  fee), and `state.flatten.last.caps_pct` lists one cap per round sent.
- FLATTEN ALL before the account is read (1.2.2). FLATTEN ALL closes what Hyperliquid shows on
  the account - `clearinghouseState` of every dex - whoever opened it and whenever. A desk that
  has just gone LIVE may not have that answer yet. The run then does not wait for its next
  scheduled look: from the press on the account is asked for again every 2 s, and the first
  answer that arrives is acted on at once. The answer to the press says what the run found, not
  only what it cancelled: `closing` (with every close it sent), `flat` (the account was read
  after the press and holds nothing), `positions_open`, or - when Hyperliquid has not answered
  within 4 s - `unverified`: the positions are UNKNOWN, not closed. That one is never shown as a
  success: the page's message is red, and the automation API answers `503 account_unread`. A
  run that cannot read a dex for 20 s ends as `unverified` and says which.
- FLATTEN ALL while the IP address is rate limited (1.2.2). Hyperliquid's REST limit, 1200 of
  weight a minute, belongs to the IP address and is shared by every program behind it - on a
  VPN or another shared exit address, by every other user of that address too. A close
  the exchange answers with HTTP 429 never reached the book, so it does not spend one of the
  run's closing rounds: the round is given back, one close per market is kept on its way (the
  rate guard spaces them 1 to 10 s apart while the exchange pushes back), and no verdict is
  passed on a close that is still held, for up to 60 s after the press. A critical alert says
  what stops the close, and the answer to the press and `flatten` in the state carry the count
  as `refused_429`. A run that runs out of that minute ends with RESIDUAL POSITION REMAINS and
  says its closes were refused. What helps then is to stop whatever else polls Hyperliquid from
  this address and press FLATTEN ALL again; FORCE FLATTEN, a wider price cap, changes nothing
  about a request the exchange does not take.
- The closing price stays inside the exchange's corridor (1.2.0). Hyperliquid refuses an order
  priced too far from its mark / oracle (`Order price cannot be more than 80% away from the
  reference price`); in a flash crash the cap of a closing IOC, measured from a book that ran
  away, can lie outside, and the close is refused whole. Every closing IOC of FLATTEN ALL, FORCE
  FLATTEN and the protective closes is clamped inside that corridor before it is sent, from a
  reference the stream delivered in the last minute; one the exchange refuses for its price all
  the same is priced again and sent again (three times at most) instead of stopping in an error.
  `state.price_corridor` counts the clamps and the resends.
- FLATTEN ALL and the spot leg of a carry. A delta-neutral carry is long spot and short the
  perp: closing the perp alone would leave the account long that spot. With `Unwind spot carry
  legs` on (Setup -> Risk & Execution, the default; one checkbox in the confirmation, shown when
  there is such a leg) FLATTEN ALL sells the spot leg of every Cash & Carry pair opened in KERF
  and still active - the pair sells its own, after the cancellation of the spot orders that hold
  its balance is confirmed. Off, only its perp is closed and the alert names the spot left
  unhedged. Spot that is not a leg of such a pair is never sold, whatever the switch says
  (1.2.0): tokens you hold beside a perp short of the same asset - an investment next to a
  scalp, a carry built by hand, one from before a restart (pairs are not resumed) - stay, the
  short is closed, and the confirmation and the alert say that this spot is left without a
  hedge. (Up to 1.1.4 a heuristic sold such spot for the hedged quantity.)
- An exit caught by a network stall (1.2.0). A closing engine (Chase Exit, Chase + IOC, a
  reduce-only close) whose market data stalls, or whose request waits 5 s for its answer, while
  the position is open raises a critical alert and a banner with two one-click ways out:
  `Escalate to IOC` and `Flatten`. A Chase + IOC that may escalate finishes by itself: the
  moment the feed is back the distance is judged on the book as it stands and the rest goes out
  as a reduce-only IOC.
- A cancel answered, an order still listed. When the exchange has answered a cancel and the order
  stream has not closed the order 1.2 s later (a frame was lost), or the cancel was refused as
  "never placed, already canceled, or filled" for an order the desk still lists, the order leaves
  the list and the account's orders and fills are read over REST: no ghost order, and a fill
  nobody announced is counted once.
- Silent connection watchdog. Liveness is the protocol's own heartbeat, not market data: every
  two seconds each of the desk's three sockets sends `{"method":"ping"}` (so does the fourth, Top traders' live
  fills, while it runs) and Hyperliquid answers
  `{"channel":"pong"}`; a pong, like any other frame, counts as life. A quiet market - a HIP-3
  book on a weekend, an illiquid coin at night - is therefore never taken for a dead connection
  and its socket is never dropped. A socket that stays open and returns nothing at all, not even
  a pong, for five seconds is dropped and opened again (`STALE_FEED`), all three at once (the fourth is reopened on its own); in
  live mode the engines stay held until the open orders and the account have been read over REST
  after the reconnect; cancels and exits are never held. The second contour is a beacon: the
  trading socket also carries the best bid / offer of BTC (`bbo`, about eleven frames of 145
  bytes a second on mainnet), and pongs that come back while that stream has been silent for ten
  seconds are a stalled fan-out behind a healthy socket, handled the same way. The beacon is not
  `allMids`: its 26 KB frames would stand in front of the account's own events on that
  connection, and it pauses for more than ten seconds by itself.
- Session-tagged order ids. Every client order id carries this session's tag, so an earlier
  session's exchange stops are never mistaken for this session's leftovers or for its stops with
  the same number: the ones still protecting a position are adopted under a fresh id.
- Rounding. Prices are rounded on Hyperliquid's 5-significant-figure grid across every power of
  ten (`9.9999 -> 10.000`, `99.999 -> 100.00`, `999.99 -> 1000.0`). Orders below the $10 minimum
  are refused before they are signed, with the reason next to the field, and a remainder below
  $10 ends a task with a note instead of an error.
- Bounded memory. Every buffer has a hard cap, the market data recorder's queue included (what
  does not fit is dropped and counted). The test suite runs a 200,000-update soak test of
  the whole core with a counting allocator (flat heap, no drift). `kerf.log` rotates at 8 MiB and
  keeps one previous file; neither ever holds more than 8 MiB: the size is read from the file before
  every line, and what an earlier run left over the limit is cut back to its newest lines at start.
- Files. `kerf.toml` is written to a temporary file and renamed over the old one, so a crash never
  leaves half a config. The agent key lives in the system's credential store or the encrypted
  vault (see [Trust model](trust-model.md#trust-model)); a key file exists only when neither is available. The
  vault, a key file, the API tokens, the webhook secret, the browser-session secret and
  `kerf.log` are readable by your account only (mode 0600 on Linux and macOS, a protected ACL on
  Windows). A switch of account or agent key locks the engine and checks that nothing runs before
  it writes `kerf.toml` or the key: a refused switch leaves every file as it was, and one whose
  new engine cannot start puts the reference in `kerf.toml` and a replaced key file back as they
  were; a replaced key is deleted from its store only once the new one is in use. Every file the
  desk keeps next to the config (`kerf.toml`, the standing file, the journal, the vault, the
  layouts) carries a `schema_version`: an older one is read and moved on, a newer one is never
  interpreted, and a file that does not parse is set aside (`.bad`, `kerf.toml.bad-<ms>`) instead
  of stopping the desk or acting.
- Clean exit. Quit engine, Quit KERF in the tray menu, `Ctrl+C`, `Ctrl+Break` and closing the
  console window of `kerf run` (SIGTERM on Linux and macOS) take the same path: nothing new starts, the requests in progress
  finish, KERF's working limit orders are canceled (exchange stop-losses stay), the dead man's switch
  is disarmed and the journal is synced to disk. The console is answered until KERF has stopped, so
  a second `Ctrl+C` or a closed window does not cut the shutdown short; once the window is closed,
  Windows allows about 5 seconds before it ends the process. On Linux and macOS `SIGHUP` is not a
  stop but a request to read `kerf-theme.toml` and `kerf.toml` again ([Start](getting-started.md#start));
  only when the terminal the desk was started in has gone does it stop the desk, by this same
  path. Windows logging off or shutting down
  takes the same path, also for a double-clicked `kerf.exe` without a console: a hidden window
  (never shown, no taskbar button) holds the session's end until the desk has stopped, at most 20
  seconds; after about 5 seconds Windows names KERF as the program keeping the session open.
- One desk per config folder (see [Start](getting-started.md#start)): a second start on the same folder writes
  nothing there and shows the running desk.

- CANCEL ALL and FLATTEN ALL under a dialog. They stay usable while any dialog is open: the dark veil is cut open over
  them, they are not dimmed, a click reaches them (FLATTEN ALL still asks for its second click),
  and Tab reaches them after the dialog's own controls. The two dialogs that keep the veil whole
  are FLATTEN ALL's own question and Quit. The command palette (`Ctrl+K`) keeps them in its own
  Tab order, after its field.

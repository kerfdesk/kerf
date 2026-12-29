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
  the fills it has seen (Strict Zero-Overfill does not). An order whose answer was lost is not
  bounded, in either mode: KERF asks the exchange for its status by client order id and sends
  nothing in its place until it is told, with an alert after 5 s.
- Re-pricing. Live, the Smart Maker moves an order in place (`batchModify`) only while it chases
  a market moving away from it, or when even a full fill of the old order could not over-fill (an
  iceberg slice with room). At the touch, when the book moves toward the order, after an
  unexplained trade at its price, or before the order a modify replaced has reported, it cancels
  and places again. Residual risk: an order that fills in the instant before a `batchModify` lands
  can over-fill the task by less than one order - at most one iceberg slice, or the whole
  remaining size without one. A long run of the engine fuzzer, with every in-flight race, meets it in
  a few episodes of ten thousand.
  Paper applies every command and every trade print at once, its fills handed to the engines as
  they happen, so it has no such race.
- The next slice. Before it posts one, a Smart Maker waits up to 2 s for the final status of an
  order that a `batchModify` replaced, in both modes: that order may have filled whole on its way.
- Strict Zero-Overfill (Smart Maker, `Advanced execution`, or Setup -> Risk & Execution; `zero_overfill` in the APIs). No
  `batchModify` unless full fills of every order in doubt could not over-fill (an iceberg slice
  with room); every other re-price cancels, waits for the final status and places the rest, sized
  on it. An order whose final status is late keeps its unfilled size counted as filled until it
  reports, its fills cover it, or 10 s of unpaused time have passed (the stale-data guard pauses
  the chase while the stream is down). The engine fuzzer fails on any over-fill of this mode in its
  four profiles (atomic, paper, racy with trade prints, racy with order and fill streams stalling
  3-6 s). The fast mode does over-fill in the stalling profile, at worst by more than the size of the
  order. Strict is slower to follow a moving market: two requests and a wait per re-price.
- Stale data guard. No book or socket data for 5 s, a book that disagrees with the market's own
  context, or a dropped connection: the order book shows Stale data, 1-click is blocked and every
  engine pauses new entries until the data is live again. Exits keep working.
- Breakout entries across stale data, sleeps and restarts. Readings on stale data, with the dead
  man's switch deadline passed, with the request budget low or with the account not yet verified
  do not count, and the cross is counted afresh afterwards. When the desk has not ticked for 5 s
  (the computer slept, the process was suspended) or its clock was set back, no reading counts
  for the next 2 s, whatever the socket hands over first, and no new entry is armed in that time.
  Cancel all, Flatten all and cancel-market drop waiting entries and cancel a resting remainder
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
  the largest budget seen (300 to 5,000 actions) is the panic reserve, kept for Cancel all,
  Flatten all and Anti-Snipe: Smart Maker, ladders and the copier are slowed at twice the reserve
  (never later than at 2,000 left) and paused at it. The IP address's limit (HTTP 429) has its own counters and its own push-back
  (1 -> 60 s); on a shared VPS address it can be another tenant's traffic, and the header and
  Diagnostics say which of the two it is. The desk's own share of that address's 1200 of weight a
  minute is small since 1.2.0: a dex the account has nothing on is read in turns every 30 s
  instead of with every snapshot, the role and the approvals every 5 minutes once they are in
  order, and a re-sync or a later round of the kill switch's check reads the dexes the desk works
  on ([docs/api-spec.md](api-spec.md) 3.3 has the table). Cancels, stops, hedges and reduce-only exits always go
  out; a click or a guard protection the guard holds back is queued and sent as soon as it allows.
- Kill switch barrier and check. Cancel all, Flatten all and an Anti-Snipe action start a new
  panic epoch. Anything an older epoch decided that has not reached the exchange is dropped where
  orders are sent: a command of an engine that was running when the switch was pressed, a bot's
  intent or a copied order admitted before it (the copied order keeps the part that closes).
  Cancel all and Flatten all also pause the bots until you press Resume bots: the
  automation API, and, on a desk where an agent may propose (MCP on, Read-only off), the queue of
  proposals, which they empty and which refuses a new proposal until then. Then the desk asks the exchange what is left - the open orders over REST, beside a fresh
  account snapshot - and cancels again whatever survived (an order placed or modified in the same
  instant), until an answer shows nothing left. The check never holds anything up: it runs beside
  the desk, its first look comes 200 ms after the exchange answered the last cancel of the press
  (every dex read at once), later looks follow only when something was left (250 ms, then longer),
  and after eight seconds it ends with what it knows. `Clean` is said only when every dex asked has
  answered and no order sent before the press is still without an answer: one still on its way is
  canceled when it comes to rest. One whose answer was lost is looked for during 30 s and canceled if
  it turns up; as long as nothing is known of it, the check ends as `unverified`, not as `clean`.
  `Clean` speaks of the orders from before the press; one that another program places after it
  stays.
  What the dexes show is canceled as they answer; one that has not answered after four seconds is
  asked again, and one that stays silent ends the check as `unverified`, and the alert names it.
  Exchange stops and take-profits stay. The header shows `Cancel all: verifying`, `sweeping`,
  `unverified` or `N left`; a clean end is a line of the execution log. In Live a switch of
  network or mode is refused while a press is still at work, and has to be asked for again when it
  has ended: seconds as a rule, up to 20 s for Flatten all when a dex does not answer, up to 60 s
  when Hyperliquid refuses its closes (HTTP 429). A switch of account leaves the desk running in
  the background; it finishes there, and its place is free again once it holds no position.
- Flatten all in two steps. Step 1: Cancel all as above, then every position is closed with a
  reduce-only IOC bounded by the Flatten Slippage Cap - 3 % by default, 0.1 to 10 %, set in Setup
  -> Risk & Execution. `Capped IOC` uses that cap for every closing round; `Escalating IOC` goes
  2 % -> 5 % -> 10 %, each round only after the account was read again. Every cap is measured from
  the price at the first round, so a second round cannot follow a thin book down. Step 2: if the
  book did not take the whole position inside the cap, the desk says so and keeps saying so - a
  red `Residual position remains` with the size, read from the exchange after the last round -
  and one click on `Force flatten (10% CAP)` closes the rest. A position is never left open
  silently, and never sold beyond a cap nobody chose. A position you open while the run is still at
  work stays when its dex had been read without it since the press (a read asked at least five
  seconds after it); the run ends with `Opened after the press` and names it. One that appears
  earlier cannot be told from those of before the press and is closed. Every closing order of the
  run goes out without the builder code from its first request (a close must not spend a round
  trip on a fee), and `state.flatten.last.caps_pct` lists one cap per round sent.
- What the desk knows after the close. While Flatten all or Force flatten runs, the reads of the
  account go at once and do not wait behind the other reads of the minute. If a close was sent and
  the account could not be read after it, what is left is unknown: the alert says
  `FLATTEN ALL unverified`, with the size seen before the close, and the desk goes on asking. When
  the account is read, the alert goes away if the position is closed, or says
  `Residual position remains` with the size that is left. A stop that Hyperliquid took off as the
  position closed is not placed again before the account is read, for 30 s at most.
- Flatten all before the account is read (1.2.2). Flatten all closes what Hyperliquid shows on
  the account - `clearinghouseState` of every dex - whoever opened it and whenever. A desk that
  has just gone Live may not have that answer yet. The run then does not wait for its next
  scheduled look: from the press on the account is asked for again every 2 s, and the first
  answer that arrives is acted on at once. The answer to the press says what the run found, not
  only what it cancelled: `closing` (with every close it sent), `flat` (the account was read
  after the press and holds nothing), `positions_open`, or - when Hyperliquid has not answered
  within 4 s - `unverified`: the positions are UNKNOWN, not closed. That one is never shown as a
  success: the page's message is red, and the automation API answers `503 account_unread`. A
  run that cannot read a dex for 20 s ends as `unverified` and says which.
- Flatten all while the IP address is rate limited (1.2.2). Hyperliquid's REST limit, 1200 of
  weight a minute, belongs to the IP address and is shared by every program behind it - on a
  VPN or another shared exit address, by every other user of that address too. A close
  the exchange answers with HTTP 429 never reached the book, so it does not spend one of the
  run's closing rounds: the round is given back, one close per market is kept on its way (the
  rate guard spaces them 1 to 10 s apart while the exchange pushes back), and no verdict is
  passed on a close that is still held, for up to 60 s after the press. A critical alert says
  what stops the close, and the answer to the press and `flatten` in the state carry the count
  as `refused_429`. A run that runs out of that minute ends with Residual position remains and
  says its closes were refused. What helps then is to stop whatever else polls Hyperliquid from
  this address and press Flatten all again; Force flatten, a wider price cap, changes nothing
  about a request the exchange does not take.
- The closing price stays inside the exchange's corridor (1.2.0). Hyperliquid refuses an order
  priced too far from its mark / oracle (`Order price cannot be more than 80% away from the
  reference price`); in a flash crash the cap of a closing IOC, measured from a book that ran
  away, can lie outside, and the close is refused whole. Every closing IOC of Flatten all, Force
  flatten and the protective closes is clamped inside that corridor before it is sent, from a
  reference the stream delivered in the last minute; one the exchange refuses for its price all
  the same is priced again and sent again (three times at most) instead of stopping in an error.
  `state.price_corridor` counts the clamps and the resends.
- Flatten all and the spot leg of a carry. A delta-neutral carry is long spot and short the
  perp: closing the perp alone would leave the account long that spot. With `Unwind spot carry
  legs` on (Setup -> Risk & Execution, the default; one checkbox in the confirmation, shown when
  there is such a leg) Flatten all sells the spot leg of every Cash & Carry pair opened in KERF
  and still active - the pair sells its own, after the cancellation of the spot orders that hold
  its balance is confirmed. Off, only its perp is closed and the alert names the spot left
  unhedged. Spot that is not a leg of such a pair is never sold, whatever the switch says
  (1.2.0): tokens you hold beside a perp short of the same asset - an investment next to a
  scalp, a carry built by hand, one from before a restart (pairs are not resumed) - stay, the
  short is closed, and the confirmation and the alert say that this spot is left without a
  hedge. (Up to 1.1.4 a heuristic sold such spot for the hedged quantity.)
- A pair's leg closed by hand (1.3.0). If you close a leg of an open pair yourself (Close, Chase
  Exit, a hotkey, another client), the pair counts it as closed by that trade, says so and goes on
  with what is left; it does not make the leg up. With both legs closed the pair is over and sends
  nothing. On a market a bot holds too, what the bot holds by its own count is left out of the leg.
  The same holds while the pair is opening (its entry stops, and what it has not hedged yet it still
  hedges), while it is closing, and after it has failed with a leg left. Where two pairs hold one market
  nobody can say whose part the close took: a failed pair gives its leg first, then the newest one.
  The spot leg of a Cash & Carry counts too, by the balance of the token: tokens you held besides are
  taken as sold first. Not covered: a token of that leg sent away, or sold on another spot pair (for
  another quote token). Close such a pair on its card before you buy the token again.
  `Flatten all` closes the pairs itself.
- What a pair leaves below $10 (1.3.0). Hyperliquid refuses an order worth less than $10 unless it closes
  the whole position. When you or a bot hold the same market, the pair's last piece under $10 is only a part of
  it and cannot be sold. The closed pair says how much is left, and that no stop is on it: close it together
  with your own position, or cover both with one stop (`Cover all` in Positions).
- An exit caught by a network stall (1.2.0). A closing engine (Chase Exit, Chase + IOC, a
  reduce-only close) whose market data stalls, or whose request waits 5 s for its answer, while
  the position is open raises a critical alert and a banner with two one-click ways out:
  `Close` with the name of the market, and `Flatten all`. A Chase + IOC that may escalate finishes by itself: the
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
  trading socket also carries the best bid / offer of BTC (`bbo`, several small
  frames a second on mainnet), and pongs that come back while that stream has been silent for ten
  seconds are a stalled fan-out behind a healthy socket, handled the same way. The beacon is not
  `allMids`: its large frames would stand in front of the account's own events on that
  connection, and it pauses for more than ten seconds by itself.
- Session-tagged order ids. Every client order id carries this session's tag, so an earlier
  session's exchange stops are never mistaken for this session's leftovers or for its stops with
  the same number: the ones still protecting a position are adopted under a fresh id.
- A stop from before a restart (1.3.1). One that closed the whole position goes on closing all of it: what
  you add is covered within about a second of the fill, before KERF has read the account. What you add before
  KERF has read the open orders for the first time (seconds after the start, longer when Hyperliquid refuses or limits
  the reads) is not covered by itself: the stop then closes the size it had, the row shows how much that is, and
  `Cover all` covers the rest. One that closed a part keeps its size: `BE`, and `POST /api/positions/stop`
  without `cover`, move it and leave that size.
  The size is all KERF goes by: the stop of a task on its own part, when that part was all of the position as
  KERF was started, covers all of the position from then on, also what other tasks add.
  The same goes for a position you added to while KERF was closed: its stop covers a part now. The row shows how
  much the stop covers (such as `1.69 of 3.38`) and has `Cover all`; after it the stop follows the position's
  size. `"covered": false` in the answer to `cover` means that the stop closes all KERF knows of already; it
  follows the position from then on too. A stop placed on Hyperliquid's own site is never moved or resized.
- A stop whose answer was lost (1.3.1). When the connection drops while a stop is being placed or resized,
  KERF asks Hyperliquid about it by its client id and keeps it if it rests. With no word in 1.5 s it places
  another one first and takes the doubtful one off after that. One Hyperliquid said it did not have can still arrive
  later. If another stop rests by then, one of the two stays: the one that covers more of the position, or of two that
  cover the same the one at the price you asked for last. If none does, the late one is the stop from then on.
- Two stops for a moment (1.3.1). A stop is moved or resized by placing the new one first and canceling the old one
  once the new one rests, so the position is never without one. Two rest in between: about a second, and as long
  as the cancels do not get through when Hyperliquid does not answer. When the new one fires or is lost before the
  old one is off, the old one stays until another stop rests. All stops are reduce-only: two stops on the
  whole position never close more than the position. Two stops on a part of it can each close that part when the
  price reaches both in that time: a stop on 0.05 of a position of 0.1 can then close all 0.1.
- KERF closed in the middle of moving a stop (1.3.1). The next start keeps the stop asked for last and takes the older
  one off, when the client ids of the two show that one took the other's place, also when it learns of one of the two
  only at a later read of the open orders. Where the client ids do not show it nothing is taken off and both are
  shown: two stops on two parts, a stop set on Hyperliquid's own site, stops of an older
  version moved after a restart.
- A stop of another size or price that Hyperliquid refuses. The one that rests stays as it is, and the desk says why
  the new one was refused. In a crowded minute, or with too many open orders, KERF sends the new one again by itself.
  One refused for its price goes out again when the position or the stop changes next: until then what you added
  has no stop.
- A crowded minute. Hyperliquid limits the requests of an IP address in a minute. When your bots, or
  a second KERF on the same address, have used most of them, a Live desk reads the account later:
  - A size you have just added is covered within about a second of the fill, it does not wait for the account (1.3.1).
    After a start this begins with the first read of the open orders (above).
  - Right after a start: `Close`, `Set stop` and `BE` read the position ahead of everything else and wait up to 5 s for it
    (1.3.1). `Set stop` and `BE` wait for the open orders too: a stop from before the start may rest there, and a
    second one would stand beside it at another price. What could not be read is named in the answer, and nothing is
    sent. For a position that has no stop at all, set one on Hyperliquid's own site then, or close it: `Close` needs
    only the position, and `Flatten all` neither.
  - After a lost connection: new orders can be refused for up to a minute.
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
  leaves half a config; only when another program holds the file open is it rewritten in place. The agent key lives in the system's credential store or the encrypted
  vault (see [Trust model](trust-model.md#trust-model)); a key file exists only when neither is available. The
  vault, a key file, the API tokens, the webhook secret, the browser-session secret and
  `kerf.log` are readable by your account only (mode 0600 on Linux and macOS, a protected ACL on
  Windows); on a volume that keeps no permissions (FAT32, exFAT, some network shares) that cannot be done,
  and KERF writes a warning. A switch of account or agent key locks the engine and checks that nothing runs before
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
  stop but a request to read `kerf-theme.toml` and `kerf.toml` again ([Commands](commands.md#reloading-kerftoml-with-sighup));
  only when the terminal the desk was started in has gone does it stop the desk, by this same
  path. Windows logging off or shutting down
  takes the same path, also for a double-clicked `kerf.exe` without a console: a hidden window
  (never shown, no taskbar button) holds the session's end until the desk has stopped, at most 20
  seconds; after about 5 seconds Windows names KERF as the program keeping the session open.
- One desk per config folder (see [How the desk starts](commands.md#how-the-desk-starts)): a second start on the same folder writes
  nothing there and shows the running desk.

- Cancel all and Flatten all under a dialog. They stay usable while any dialog is open: the dark veil is cut open over
  them, they are not dimmed, a click reaches them (Flatten all still asks for its second click),
  and Tab reaches them after the dialog's own controls. The two dialogs that keep the veil whole
  are Flatten all's own question and Quit. The command palette (`Ctrl+K`) keeps them in its own
  Tab order, after its field.

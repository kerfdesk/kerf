# Changelog

## 1.3.1 - 2026-12-29

A release of fixes. What orders cost and how the desk looks did not change.

### Fixed

- A request of a bot for funding or candles of a range that ends before it starts closed KERF. It gets an empty list now. A
  damaged Parquet file or a broken price in KERF's own files no longer closes KERF either.
- `Flatten all` and `Cancel all` wait a few seconds for an order that was still on its way at the press and take it off, a
  bot's entry with its stop too. An account or a dex that does not answer is named.
- Copying: a close that could not be made is no longer forgotten after a minute. KERF tries until what it copied is closed,
  also after you stop copying, and tells you while it cannot. Two trades of a leader within a moment are both copied.
- The daily loss limit of a copy group counts a loss once, and goes on when one account does not answer.
- A stop on the whole position covers what you add within about a second. A stop on its way off no longer counts as a stop,
  and the old one stays until the new one rests, also after a lost connection or a restart.
- A bot cannot come past its position limit by a close and an open in one request or by an order of zero size, and what is
  left of its orders after a stop is taken off.
- With many bots KERF no longer falls behind: checking an order took longer with every order that rested. The number of
  bots stays at 16.
- What a program sent to one desk never starts on another, and what you did while its request waited counts.
- A take-profit of a ladder that you cancel stays off. The price limit of Smart Maker holds also while one side of the
  book is empty. Passive TWAP sends no slice under $10.
- A switch to Live, `Flatten all` and cancels no longer wait for candles that a script asked for.
- A strategy on a script decides on the position it has at that moment: it no longer misses its exit after a late fill, and
  a reverse that is late is not sent.

### Known limits

Old ones, in 1.3.0 too, unless the line says otherwise. They are next.

- `Quit` does not drop an entry that waits for its price or a grid that is being moved: the order can still go out, and
  nobody watches it. A position filled in the last moment can stay without its stop. Press `Cancel all` first (it also
  drops the entries that wait), then look at the open orders and at each position and its stop.
- `Force flatten` right after an entry can say that no position is open. `Flatten all` can end without a warning and leave a
  position open when the last read of the account is old, or when an order sent just before it fills later. Look at the
  position and press again.
- When the exchange's news of a fill is lost, an entry can stay without its stop, and KERF does not say so. When it is lost
  or late, closing a carry can sell spot coins you held before it. Look at the stop after an entry, and at your spot balance
  after closing a carry.
- A strategy that you stop with the close, or that its loss limit stops, can say "flattened" while an entry of it is still on
  its way. The entry can fill after that, and nobody watches it. The rest of a Smart Maker or Scaled entry can stay open
  after an exit too. Look at the position after the strategy ends.
- When a bot's entry sent together with its stop is filled in part and then canceled, Hyperliquid takes the stop off too.
  What filled has no stop until the bot or you set one.
- `Reverse` that closes only a part of the position says "reversed" and can leave a stop on the wrong side. Look at the
  position and its stop after a `Reverse` in a thin market.
- `Reverse` pressed twice in a row can leave two stops for one position: cancel the one you do not want. `Close` pressed
  while a `Reverse` is still on its way can fail with "no position on this market" for up to a minute when the news of a
  fill is lost. The stop stays on: press `Close` again, or close on Hyperliquid. Found in 1.3.1, not checked in 1.3.0.
- After a restart or a lost connection: an entry with a stop that was still waiting can fill and stay without its stop, and a
  bot's loss limit counts only when the first reads are done. Look at your positions and their stops after a start.
- Two closes of a share pressed at once (50% and 50%) can close more than asked in a minute with many requests.
- `Cover all` takes a take-profit alone for cover. Check that the position shows a stop.
- The stop of a bot that you removed stays on the exchange and can close a position you open on that market later. Cancel it
  when the bot's position is gone.
- Chaos can pass a bot that has died or stopped reading its orders after a refused request. Look at the bot's own log before
  you move it to Live.

## 1.3.0 - 2026-12-26

**Gateway check with real orders: passed.** On 2026-12-18 two bots, with their code unchanged (the address and the settings
of kerf.json), traded through a build of 1.3.0 made before the release candidate on one mainnet account at about $12 an
order: a CCXT quoter on ETH and Freqtrade on BTC. Each first passed its
checklist in the sandbox (an hour of PAPER and an hour of REPLAY with Chaos: 429s, lost and slow answers). In LIVE 71 orders
went out under their tokens' limits (69 from the bots, two the desk's closing orders at the stop) with 11 fills; the run
left the account flat. Orders that pay KERF nothing go out with its code at a fee of 0, and the
exchange refused none of them.

### The desk

- A new look on every screen: one font, clear panels, ordinary words. What can be pressed looks like a button, and a switch shows what is on.
- A line over the chart shows the market with its price, 24h change, funding, volume and spread. Press the name for the list of markets: search, classes, and your favorites on top.
- Every panel can stand in a window of its own, fill the screen or be hidden. `Panels` brings it back and lists what else can be added. Hiding a panel closes no position and cancels no order.
- The order ticket has Smart Maker, Market, Limit, TWAP and More in one row. The size is in dollars or in percent of buying power, with the amount in the coin beside it. The ticket shows what the order costs with Smart Maker and at market before you send it, and the Hyperliquid fee and the KERF fee on two lines.
- Limit is an order at a price of your own. The price follows the best one until you type yours or click it in the book.
- One click in the price or the size of an order takes the whole number, and what you type replaces it. A second click puts the cursor between the digits. A click on the name of the field or on the empty place beside it does the same. The layout `classic` keeps the old way.
- The ticket has one size for all its tabs: dollars, coins and risk carry over from Smart Maker to Limit, TWAP, Ladder, Breakout and Iceberg, and the button says the sum. Coins go to Limit as you typed them: 0.005 BTC stays 0.005 BTC at any price.
- A reload of the tab keeps the order form: the kind and the side of the order, the size, the stop, a ladder. The price of a limit order is the best one again. On another account or in another mode the form starts anew.
- In Paper the Liquidation of a position is an estimate, marked `~`: the price the ticket showed before the order. Paper itself liquidates nothing.
- An order's button sends what it said when you pressed it. If the market, the side, the size or the account has changed before you let it go, nothing is sent and the ticket says so. While Max or a percent of the account is being counted, the button waits.
- The chart has a daily timeframe, `1d`, on the desk, in a layout and in a window of its own; the key is 7. Indicators, Draw, Layers (walls, whales, the price of other venues) and Tools are menus over the chart.
- New keys: `F2`, `F3`, `F4` and `F8` are the modes, `F9` is the focus mode, `Alt+M` the markets, and `Alt+X`, `Alt+W`, `Alt+T`, `Alt+U`, `Alt+N` slide X-Ray, Whale Dossier, Top traders, Perp Pulse and News over the grid. The keys of 1.2.3 keep their places.
- The order book and the price ladder are drawn four times a second, so a row can be read and clicked. `Book refresh` in Setup -> Workspace has Live, every update. Orders use the live book either way.
- `Text size` in Setup -> Workspace is 12 to 15 px, for every window. `Reduce motion` beside it stills the flowing orders and the pulses.
- The order book and the price ladder keep their columns at any length of price.
- Two HIP-3 exchanges can list a market of the same name; the desk shows the exchange beside the symbol.
- A window opened from a view-only page is view-only too.
- One top bar with four modes (Trading, Review, Automation and, once the automation API is on, Bots), a shorter order ticket, drawers for the rest and a focus mode. The desk of 1.2.3 stays as the layout `classic`.
- One header on every screen and a status line under Trading. Review has four pages: Results (what you made, the calendar, which tool made it), Costs (where the money went and how the orders were filled), Journal (with the life of an order beside it) and Replay. Automation has four pages too: Rules, Strategies (a KERF Script, its test on history and its run, in three steps), AI assistant (connected once; what it may do, what waits for you, how its ideas did; the tools, the log and the token under For developers) and Basket. With Auto-confirm on, the page says what goes out by itself and up to how much. A working ladder is a card.
- One time on the desk: `Time` in Setup -> Workspace is Local (the clock of the computer, to start with) or UTC, for every table, page and tooltip. The head of a column names the clock (`Time, UTC+3`). Files, the days of Results and the hours of Costs stay in UTC.
- FLATTEN ALL asks for half a second of holding, or two clicks.
- A press that sends an order is one order: a double click, a second click on the same spot within half a second and a key held down send no second one. `Allow repeat clicks` in Setup -> Risk & Execution gives every click and press its order; a held key stays one press.
- With Reduce only on in the order entry, a 1-click order in the book, Join Best Bid and Ask and a limit order from the chart are reduce-only too. In a pop-out window the keys that enter work while the order entry is on the market the window shows; those that close, cancel or reverse act on the window's own market.
- Trading has a `Layout` button: the layouts with a picture each (the default is now called Standard), the density and the focus mode. Beside it `Panels` opens the gallery, with a line on what each panel is for, found by what you need. A `+` after the tabs of a group of panels adds one there, and every panel and page has a `?` that says what it shows and how to read it.
- The status line under every screen says five things: the link to Hyperliquid, stops armed, Tilt Guard, the Dead Man's Switch and the KERF fee. Refusals, reconnects and a request weight over 60% of the cap come there only when they happen; Desk Health has them always.
- Going Live names the account: its name, its short address and the network are in the question, and the desk refuses the switch if it trades another account by then. The account is compared while the desk holds the switch, so a desk that was moved to another account in the meantime stays in Paper, and a request to go Live that names no account is refused.
- The archive carries half an hour of the real BTC book, so Replay and a bot on Replay can be tried at once.
- A notice never covers the market's price; on a narrow window it stands in the chart.
- A list opened from the top bar stays in the window when a word comes up beside its button.
- The search opens the pages of Review by name: `journal`, `cost` or `fees` go straight to that page.
- Pairs in a narrow panel keeps its buttons: `Maker close` and `Taker close` of an open pair wrap onto a line of their own instead of standing past the edge.
- Setup, Account shows the Connect wallet wizard; the other ways in, the steps and the network are folded under it.
- Connect wallet takes the address from your wallet: `Connect in my browser` opens a page there, and there is nothing to paste. The page shows the account and what is on it before the first signature. Pasting an address still works.
- Connect wallet says what it waits for after a second, and after five seconds why. `Retry` stands there when asking Hyperliquid once more can help. The markets the desk has already read are not read again for the account you connect.
- A first start offers a one-minute tour once (how to buy, set a stop and close, then where the rest is); later it is in the `...` menu with What's new and the docs. The chips of the top bar say what they are and what a click does.
- At text size 15 the ticket's cost estimate, a ladder's working card, the Cost page, the cost of a fill in the Journal and the cards of the AI assistant page keep their words whole; in a narrow window the ticket's cost line stays whole and the margin goes under it; a TWAP's savings say `estimating` until the desk answers.
- The AI assistant page shows the text for an MCP client with the files' names only (`kerf.exe --mcp --config kerf.toml`), and Copy the text copies it with the full paths. Setup -> Theme names the theme file with `Open folder` beside it and its path in the tooltip; share mode shows no path of the computer there. Orders in flight takes the height of the window.

### What an order costs

- The ticket prices the order before it is sent: in dollars, with the time, the chance to fill and the range half of such orders land in. A press shows a market order, a Smart Maker and a Passive TWAP side by side.
- A filled order has a receipt: the estimate against what happened, and how much of the difference was the market's move.
- The Cost page of Review: fees, spread, slippage, funding and stop overruns by market and by hour. The price's move after a limit order filled stands apart, as a hint, in no sum. The top bar counts today's fees and what resting saved.
- `kerf cost reconcile --address 0x...` checks the fees of any account against Hyperliquid's schedule, fill by fill. MCP has `estimate_cost` and `explain_fill`.

### Execution and fees

- Smart Maker has an urgency: Passive, Normal, Urgent. "Take now" fills the rest of a working order at the market and keeps its stop.
- Smart Maker at urgency Normal rests one tick inside the spread where there is room and follows the best price; waiting at the best price is the option "Join the best price".
- Your own Smart Maker, split orders, passive closes, Scaled Ladder, Iceberg and pairs carry no KERF fee. The fee stays at up to 0.5 bps on the maker fills of Passive TWAP and of a Smart Maker started by a bot.
- In Live a leverage change waits while an algorithm has working orders: on Hyperliquid it lowers the priority of the account's orders until it is done. `Send anyway` lets it through.
- The wallet setup names an optional link for opening a Hyperliquid account with the code `KERF`.
- Passive TWAP works in two-minute slices that follow the best price, carries what is unfilled into the next slice and takes only what is left when the time is up; the old catch-up is the option "Strict schedule", and `"mode": "strict_passive"` still never takes.

### Bots

- A bot written for Hyperliquid's API can trade through KERF by changing the address it talks to. It gets a token with its own markets and order size, which a person moves from PAPER to REPLAY and to LIVE, and holds no key. Orders, cancels, modifies and entries with a stop and a target are supported; transfers are refused, and leverage changes only within what the token allows.
- A bot is told when something is not done: a request the desk does not pass on is refused with the reason, a canceled order is reported as canceled, and another builder's code on its orders is shown with its fee.
- The gateway is checked with the Python SDK, the TypeScript SDK, CCXT and Freqtrade, unchanged but for the address.
- The gateway repeats a refused cancel while the order rests, reports gaps in the market data and fills in the missed trades, keeps the bots' reads within a share of the request limit, and gives each fill a receipt.
- A bot's orders stay its own over a restart of KERF, a signed request sent twice is carried out once, and an exit is confirmed only after the exchange was asked what is left.
- `agent_key_file` may point at a file with the agent key kept elsewhere: KERF reads it where it is.
- Each bot has a firewall on its token: the most one order may be worth, the largest position on a market and on all of them, the daily loss, the price it may trade at, its hours, orders a minute, and what happens when it goes silent. A refusal names its rule. Each limit is your choice: `Set limits` stands under the steps of Connect a bot and on the bot's card, an empty field is no limit, and a token has no lifetime. What always stays: the key trades only, `Pause all` and `Stop all`, and the broker of the address's request weight.
- Three worlds, one address: PAPER (the live market, simulated fills with the exchange's latency, in a sandbox with no key when the desk trades LIVE or Chaos is on), REPLAY (a recorded hour of one market, at its pace) and LIVE. A person moves a bot; it leaves a world with nothing behind.
- Chaos: in the sandbox a bot meets a 429, a lost answer, a slow answer and a dropped socket. A checklist counts how it met them; moving to LIVE it is advice. The run-in (the first 20 fills with orders of at most $50) is a switch, on by default. Moving with the checklist open, or with the run-in off, is written in the bot's journal.
- The Bots mode (F8): every bot on one screen with its world, status, checklist and next step, its limits against what is used, protection, position, costs in bps and the journal of refusals. Stop in three ways, Start over, a new token, its markets. Orders in flight shows the bots' orders on the book as they go out, fill or are refused: each order a comet on a curve to its price, a ring and the filled size where it lands, the bots' fills on a tape that stands from the left while they fit (a new one slides in) and runs as a ring with no break once they do not (a pointer over it stops it). A lane carries at most six orders at a time and says how many more came, never skipping a refusal (whose tag at the gate is not overprinted by the lane's newer words); the counters count them all. Reduce motion (Setup, Workspace) or the system's setting stills all of it.
- Bots is three panels: the list, the card of one bot, and what the bots do. Connect a bot asks how your bot was made and gives the one thing it needs: a text for your AI, a file, or an address. With no bot yet, a sample bot trades in Paper.
- `Resume` of a bot its daily loss limit stopped asks first: what the bot lost today and how much more it can lose, for the loss is counted from zero again. After any other stop it goes on at the press.
- Orders in flight shows what a closing trade made: the result after fees, such as `+$10`, rises beside the book, and the head adds up what was made while you watch. With a bot in Live on the market it counts Live results only; otherwise it says simulated.
- `post` over the socket, as Hyperliquid has it.
- The bots' reads of `l2Book`, `allMids` and the recent part of `candleSnapshot` are answered from the desk's one socket in the format of the REST answer, and `fundingHistory` from the desk's copy until the next hour is paid; when the socket cannot answer, the read goes to REST. The bot's card and the IP WEIGHT tile show the reads from the socket and from REST.
- Read endpoints (Setup -> Feeds & MCP): addresses of the info API of your own (a node with `--serve-info`, a provider), each with a header, a key kept in the key store and a budget a minute; Test compares five of its answers with Hyperliquid's. A bot's market read the socket cannot answer goes there first; one that fails is left for 10 minutes. A bot's account reads and `/exchange` never go there; Test sends the endpoint the desk's public address once.
- A bot's orders and fills are its own in the journal, the order strip and the open orders: their `owner` is `bot#<id>`, not `manual`.
- The exchange's refusal of a bot's order (margin, the $10 minimum) goes to the bot, in its answer and its journal, and is not raised as a critical alert on the desk; a bot's exit that fails still is. The BOTS page's own reads are not counted in a bot's checklist.
- A person's stop of a bot outlives a restart of the desk, and the desk does not leave LIVE while a bot has an order or a position there. When the exchange limits the address, a person's orders and cancels go before the bots'. A bot whose loss of the day cannot be counted opens nothing, and a person is told. Removing a bot or renewing its token closes its sockets; a removed bot's position keeps its stops.
- An AI agent's proposals can meet the limits of a bot before they are queued (Setup -> Feeds & MCP, Limits of a bot); each of those limits is optional.
- One proposal waits on a market at a time, for all AI agents together.
- After Cancel all or Flatten all only a person lets bots and agents in again, with `Resume bots` on the desk; the automation API's `/resume` ends an ordinary pause.
- `sudo ./kerf server install` sets KERF up as a service on Linux with systemd, with an agent key of at most 30 days; `kerf bots new | list | checklist` from the console.
- Connect a bot, the quick start: docs/bots-quickstart.md and the site's page /bots.
- A bot's markets are picked from Hyperliquid's own list: search, the most traded as one-click chips, HIP-3 markets with their dex and spot pairs by name, a pasted list read name by name. A name that is no market is refused before the bot is made, and a market another bot of the same world trades is shown as taken.

### Risk

- Tilt Guard has two more limits: a number of trades a day and a closing time (UTC) that closes the desk, or only cancels the working orders. A guard that is on without a limit says so and offers the usual ones.
- On a HIP-3 market the ticket says whether the base market looks closed and how the spread compares with its usual, and shows the cost of the order on every deployer of the contract. The comparison works for market orders too.
- The ticket shows the estimated liquidation price after the order, and warns of a stop nearer than two spreads.
- A stop or a take-profit more than five times above the market price, or under a fifth of it, is refused with both prices in words, whoever sends it: you, a rule, a proposal or a bot.
- Copy: when the leader closes a part of its position, the follower closes the same part of what the copy opened, and a full close takes all of it. A position you opened yourself on that market stays. A copy that fills while KERF is closed, or as the desk changes its account, is still the copy's and closes with the leader. A position copied by an earlier version counts as your own: close it yourself.
- Copy: an account past its loss limit opens nothing more and still closes with the leader. The limit counts its trades too, so it holds in Paper.
- Dollar limits now read what an order is worth on the market, on every path; a kill switch and a pause hold over a restart and for everything on its way; PAPER refuses an order your balance cannot carry.

### Other

- The README is one page: what KERF is, how to start and what it costs. Who it is for, the first steps and going Live safely are in `docs/`.
- The docs can be read offline: every release has them as one PDF and as a zip.
- KERF Light, a light palette of KERF's own, and KERF Night, a dark one: eight starter palettes now, and KERF stays the default. A sale's side is a colour of its own that any theme can set (KERF Night does).
- The Linux binary needs glibc 2.31 or newer and no OpenSSL.
- L2 Replay: a large order no longer fills whole from a single trade through its price. The replay engine can keep an order's exact place in the queue from order-by-order data (the example `l4_history`).
- Windows: the console version is `kerf-cli.exe` now (it was `kerf.com`). In a terminal and in scripts type `kerf-cli` where you typed `kerf`.
- The largest order of the automation API (`max_order_usd`): a new installation has no cap, a `kerf.toml` that does not name one keeps the $5,000 of 1.2.3. Setup, Feeds & MCP shows the cap in force.
- A `kerf.toml` saved by 1.3.0 is not read by 1.2.3. The first time 1.3.0 saves its settings it keeps the file as it was, `kerf.toml.before-1.3.0` in the same folder: to go back, close KERF and give that file the name `kerf.toml`.

### Fixed

- A price picked on a chart or in the book goes only to a form of the same market. Before, with two charts of different markets open, it could land in the other market's form, and a size typed in coins is cleared when the market changes.
- A question asked on Paper closes when the desk goes Live or changes the account; it no longer sends the order there.
- A Scaled Ladder sized from its risk is never placed larger than the total on its button. The automation API has the same limit as `max_total_usd`.
- A leg of a pair closed by hand counts as closed for the pair too: it goes on with what is left, or ends, and leaves the next position on that market alone.
- A close, a Chase Close or a Reverse pressed right after a fill works with the position as that fill left it, without waiting for the next read of the account.
- When Hyperliquid's answer to a Reverse is lost, KERF asks what became of its orders before it goes on. If that stays unknown, it says so and asks you to look at the position on Hyperliquid.
- After a Reverse the new stop stays with the position, also when the exchange still answers with the account from before it.
- After Flatten all and Force flatten the account is read at once and does not wait behind the other reads. If it cannot be read after a close, the desk says `FLATTEN ALL unverified` until it can.
- Fills Hyperliquid made while KERF was closed, such as a stop that fired overnight, are in the journal, Results and the costs after the next Live start.
- A stop-entry on Hyperliquid that fired while KERF was closed gets its stop at the next Live start, also when many other trades followed.
- Smart Maker posts its next slice only after an order it moved has said what it filled. In Strict Zero-Overfill mode the total stays within the size you set.
- A market entry that was filled in part says how much of how much was filled, and that the rest was cancelled.
- When Hyperliquid refuses a request, the desk says so; it no longer says that the request was declined in the wallet.
- The Rules page opens with a Smart Maker rule that has no stop, and with an alert that has no text.
- Right after a Live start the desk says that it is reading your positions and orders, until Hyperliquid has answered. Before, it said `No open positions` and `FLAT` in those seconds, also when a position was open.
- After a lost connection an open chart reads the candles it missed. Before, they stayed missing until the chart was opened again.
- Share mode hides whole sizes on HIP-3 markets too, such as `2 xyz:NVDA`.
- Tilt Guard in Paper counts a daily limit in percent from the paper account.
- A program of your own that sends the desk a stop without its level, or with a misspelt field, is refused and told what to send; the stop that stands stays. Before, the answer was `ok` and the stop was taken off. The same check is on orders, closes, limits, rules and bots: a field the desk does not know is refused by name, and an order of a bot has to say whether it only reduces (`r`). The size of an order is given in one way: `size` and `usd` together are refused, with 0 in one of them too.

### Known limits

- A stop placed before KERF was restarted keeps the size it had. If you add to that position after the restart, the
  added part has no stop until you press `Cover all` in Positions. The button appears once KERF has read the new size,
  which can take up to a minute when requests are many. `BE` moves the stop but keeps its old size. (Fixed in 1.3.1.)
- Hyperliquid limits the requests of an IP address in a minute. When your bots, or a second KERF on the same address, have
  used most of them, on Live:
  - the stop can take up to a minute to cover a size you have just added. The stop for the size you had before stays on
    Hyperliquid all that time, and a stop sent with the order itself is placed at once (fixed in 1.3.1);
  - right after a start, `Close` and `Set stop` can answer `no position on this market` for up to a minute, until KERF
    has read the position. `Flatten all` works at once (fixed in 1.3.1);
  - after a lost connection, new orders can be refused for up to a minute.
- While a script or the statistics of a pair wait for candles in a minute crowded with requests, a switch to Live, of the
  account or of the network can take up to 90 s, and `Flatten all` and cancels from the desk wait with it. Stops on
  Hyperliquid stay. To act at once, use Hyperliquid's own site.
- KERF remembers every order your bots send for as long as it runs: about 20 MB of memory for every 100,000 orders, and
  up to 0.3 MB for each start of a bot with a new token. Trades take memory too: in one night with a bot and a pair
  trading it went from 39 to 97 MB. Restarting KERF frees it; on Live, the orders of the last 24 hours and those still
  open are read back. If a bot sends more than 100,000 orders a day, restart KERF once a day, best while no position is
  open.
- If the disk is full, KERF keeps working and says so once. Fills wait in memory (up to 20,000 journal records) and are
  written when there is room. If KERF is closed, crashes or is switched between Paper and Live or to another account before
  that, they are lost. Market data of that time is not recorded; the recording goes on by itself.
- On an account that trades on many HIP-3 dexes, Flatten all after a lost connection can use nearly all the requests
  Hyperliquid allows an IP address in a minute. If bots send many orders in the same minute, Hyperliquid can refuse some
  requests (HTTP 429). KERF repeats a refused close for up to 60 s after the press.

## 1.2.3 - 2026-12-11

**Acceptance run: passed.** On 2026-12-11 a release candidate was run with real orders on one mainnet account, at the
minimum sizes (ETH, about $12 an order; a Cash & Carry with an $11 spot leg). Agent proposals in LIVE: a proposal waits
for a person and nothing reaches the exchange before the press, an unanswered one expires and is not executed, PAUSE BOTS
clears the queue, the PAPER auto-confirm is not active in LIVE, the limits and the exit exemption hold. The 30 s
`expiresAfter` was accepted by the exchange on a post-only order, a Smart Maker re-price and a market order. Margin is
counted at the account's own leverage, the 1.2.2 regression set passed, and a two-leg carry opened and closed. The run
cost about $0.23 in all, left the account flat, and Hyperliquid answered no HTTP 429. Checked by eye: the palettes, the
theme file and the latency badge. Not walked in that run (held by the UI tests): TAPE grouping, the recording's size,
Connect your AI, and the optional late press on an expired card.

A release for three things. An AI agent, or a strategy, can now take part in trading without ever placing an order: it
proposes, you decide, on the desk's own page. The look of the desk is a theme file, with six built-in palettes and an
illustrated Theme Pack as a separate download, and share mode hides what identifies you so that the screen can be shown. And a first start now shows the live PAPER desk at once, on BTC, with no
dialog over it, with one door to LIVE and one button to connect an assistant. Beside them an agent can propose a theme
or a layout for you to apply. The desk can follow the best traders of Hyperliquid's leaderboard, which is off until you
switch it on. The tape is grouped by aggressor, the market data recording can grow to 20 GiB, the desk's market data
comes from a stream Hyperliquid documents, and the markets load in parallel at the start. The screens were worked over:
the desk ships its two typefaces and one type scale, the controls have heights from one scale, a position's close
buttons stand on its row, and the screens went through a review of the UI and a design review (see "Fixed" and
"Polish"). No strategy is changed, and a strategy in Trade mode does what it always did. Of the engines one is changed,
in one place: the bracket repeats a cancel until the exchange answers (under "Fixed"). The Shield chip has a new word.
Of the order paths, three change and are described below: an ordinary order carries an expiry (under "Market data, the
start and the order paths"), a margin estimate counts at the account's leverage, and an order with a price or a size
that is zero is refused before it is signed (both under "Fixed").

If you upgrade from 1.2.2, look first at "What looks different after the upgrade". The text is a pixel larger and set in
fonts the desk now ships. A position's close buttons are on its row. The order book's OBI and VPIN readouts are behind a
Pro switch, which is on for a settings folder that was used before. The Execution Log can open on orders and fills. The
last check before mainnet LIVE is a step of the Connect Wallet window. Top traders is off.

### Agent Proposals: an agent proposes, a person places the order

- **The rule.** An AI agent can only propose. A proposal is one order (with a reason in the agent's words) that waits on
  the desk; nothing is sent to the exchange until a person confirms it on the desk's own page. No MCP token,
  automation-API token or webhook reaches the routes that confirm or reject (`GET /api/proposals`,
  `POST /api/proposals/<id>/confirm`, `.../reject`, `POST /api/proposals/settings`, `GET /api/proposals/scorecard`): they
  need the browser session, like every route of the desk's own page. In LIVE nothing is ever confirmed by itself.
- **Two MCP tools, off by default.** `propose_order` (a Smart Maker order, a post-only limit at a price, or a Chase Exit
  of part or all of a position; a size in dollars; an optional exchange stop on a Smart Maker; an optional `ttl_seconds`
  from 5 to 300) and `get_proposals` (the status of the agent's own proposals: pending, executed, rejected, expired,
  cancelled or failed). They are offered only while MCP is on and `Read-only` in Setup -> Feeds & MCP is off. The server
  has eleven tools now (it had six): the six that read, these two, `get_agent_scorecard` (below), and `propose_theme`
  and `propose_layout` (see "An agent proposes a look"). Switching `Read-only` off offers the backtest and these tools.
- **What a confirm does.** A confirmed proposal goes through the same code as the order form's button for its method
  (stale data, PAUSE BOTS, Tilt Guard, the $10 minimum, the spot guards, margin, the 1-click lock for a limit order): a guard
  that would refuse the click refuses the proposal, and it shows as failed with the guard's words. A proposal is decided at
  most once.
- **Limits, changed from the desk page only.** Setup -> Feeds & MCP -> Agent proposals: $100 per proposal, $500 in any
  rolling hour, 10 waiting at once, one waiting per agent and market, and 45 s of waiting when the agent names no time
  (5 to 300 s; an agent's own time wins). A size above half the per-proposal limit needs two confirmations (two presses
  within 3 s, by key or by mouse). A refusal names the limit and its value. A Chase Exit is held to none of the two dollar
  limits and is not counted in the hour, so a limit can never leave you holding a position: it is capped to the position,
  starts a reduce-only order, still waits for you, and a position worth under $10 is refused (a passive close cannot rest
  under $10; close it at market). Each limit has a tooltip with its bounds and its default.
- **A notice under the header, and a PROPOSALS tab.** A proposal shows the agent's name, PAPER or LIVE, the side, the size in
  large type, the market, the method, the exchange stop if there is one, the agent's reason as plain text (clipped, with
  More), the estimated fee and slippage, a countdown, and two buttons, Confirm and Reject, each with its key. `Ctrl+Alt+O`
  confirms and `Ctrl+Alt+I` rejects the oldest waiting proposal (re-bindable in Setup -> Hotkeys). Confirm follows the
  `Execution hotkeys` switch like every key that sends an order; Reject always works; typing in a field never confirms.
  The notice covers no tab strip, no header, no order entry, no markets list and no positions panel, and it keeps off the
  right end of every chart in view (the last candle and the price tag) where the window has a free place, so the price
  stays visible while you decide. It stands over an open dialog, steps aside from it where there is room, and a press on it
  does not close a popover under it. The new PROPOSALS tab (after Positions, with the count of waiting ones) holds the
  waiting proposals and the history (time, agent, market, side, size, method, outcome, how long it took, what it became or
  why it was refused), with filters by agent and outcome; in a narrow panel the reason gives way first, then the key caps,
  then each proposal is a card, so that Confirm and Reject are never cut off. After a decision the notice leaves as one line
  that says what became of it ("Smart Maker started", "Not started: <the guard's words>", "Rejected", "Expired: not
  decided within 45 s", "Cancelled: by PAUSE BOTS").
- **Confirm is off, with the reason beside it, while the desk would refuse it:** PAUSE BOTS, stale data, a window without
  control, an expired proposal, a limit order while 1-click is locked, and while a FLATTEN ALL run is closing positions
  ("The desk is flattening ... The proposal still waits: confirm it again then").
- **The kill switches hold the queue.** PAUSE BOTS, CANCEL ALL and FLATTEN ALL cancel every waiting proposal. CANCEL ALL and
  FLATTEN ALL also put the bots on PAUSE BOTS (reason `kill_switch`) on a desk where an agent may propose (MCP on, Read-only
  off), even with the automation API off; a new proposal is then refused until RESUME BOTS, the one button as before.
- **PAPER only: auto-confirm.** `Auto-confirm in PAPER` (off by default) confirms agents' proposals at once in a PAPER desk,
  so an agent can be run and judged with nothing at risk. The core reads its own mode at the moment of confirming, twice:
  a LIVE desk never auto-confirms whatever the setting says, and its switch in Setup is dimmed and says "Never in LIVE". A
  header chip, AUTO-CONFIRM - PAPER, stands beside the mode switch while it is on.
- **Several agents, told apart.** `initialize` answers an `Mcp-Session-Id` header and the client sends it back; the agent's
  name is the name that session gave, so two assistants connected at once keep their own names in the proposals, the audit
  list and the scorecard. A request with no session id is still served, as "unknown (no session)". A session idle for 6 hours,
  or one a restarted desk does not know, answers 404 and the client connects again; `kerf --mcp` does that by itself. The
  desk keeps the 64 most recent sessions.
- **Everything is written down.** Every proposal call and every outcome (confirmed by whom, rejected, expired, cancelled by
  which action, executed with its task id, failed with the reason) is a line in `kerf-mcp-audit.jsonl` and in the Execution
  Log, and in Setup's list of the last 200 calls. `kerf-proposals.json` holds the limits, `kerf-proposals-log.json` the last
  300 finished proposals with their fills, markouts and shadow prices (money and size numbers come back exactly after a
  restart). A proposal that was still waiting when the desk was killed (a crash, a power loss, the task manager) is finished
  at the next start as "cancelled: the desk stopped before it was decided", with its audit row, and is never sent
  (`kerf-proposals-pending-<pid>-<core>.json` is what lets the next start know).
- **What an agent's words cannot do.** The agent's name is cleaned and cut to 40 characters, its reason to 280 characters of
  plain text; both are drawn as text, never as markup or a link.
- **The sandbox.** `/demo` has a simulated agent queue with the real core's rules, a "Send a test proposal" button in Setup,
  and the MCP Inspector's simulated server lists the same tools and names agents by session as the real one does.
- **The desk's log** has one line for every end of a proposal: which one, how it ended (executed, rejected, expired,
  cancelled, failed), who decided (a person on the desk's page, the PAPER auto-confirm, or nobody), in which mode and
  after how many seconds.
### Agent Scorecard

- **A mode of the Execution Scorecard.** The panel under Desk Health (its Fee savings row) has a new `Agents` mode beside
  `Scorecard` and `Journal`: one row per agent that proposed, with proposed, confirmed (by you, and by the PAPER
  auto-confirm), P&L after fees, with what is still open marked apart and labelled "open", and volume. A row opens to the full
  card: decisions, time to confirm and to reject (median and 90th percentile), what executed (fill ratio, fees, realized,
  markouts at +5 s and +30 s, slippage against the mid and against a limit price, in words: "better by 0.7 bps ($0.02)" or
  "worse by ...") and what did not.
- **PAPER and LIVE are never added together.** The mode switch shows one at a time (this desk's own first) and says when it
  is not the desk's, so that open positions cannot be priced. The range is Session, 24 h, 7 d or All (7 d by default,
  remembered). The desk keeps the last 300 decided proposals, and the page says so louder when a range reaches back past them.
- **A number that cannot be known is a dash with the reason in its tooltip, never a zero:** no fill yet, no price at the
  horizon, a closing fill the exchange did not report. Only the fills of the order each proposal started, and its exchange
  stop, are counted. A position closed another way is not valued: it is counted apart, as "Closed by its own exit" (the same
  agent's own Chase Exit proposal; its fills are in the figures) or "Closed elsewhere" (your click, a rule or another agent).
- **What a no was worth.** For a proposal that was rejected, expired or cancelled, the card shows what the proposed size
  would have made had it been filled at the mid at the decision, valued 30 s and 5 min later. The page says: "Shadow P&L
  ignores fees and slippage." A stale market or a restart leaves a dash.
- **Where else it is.** The automation API's `GET /api/ext/v1/scorecard` (read scope) also carries `agents`: every agent's card
  for the desk's mode over session, 24 h, 7 d and all. The desk page's own route is `GET /api/proposals/scorecard?range=&mode=`.
  An MCP tool, `get_agent_scorecard`, lets an agent read its OWN row, never another's; it does not trade.
- **Empty, it says how to fill it:** propose in PAPER with Auto-confirm on, or propose and confirm here, with a button to
  Setup; the PROPOSALS tab has an "Agent scorecard" button. Before the first fill the Execution Scorecard says "No fills yet"
  in a quiet line.

### Strategies that propose

- **Run as strategy has a Mode, Trade or Propose.** Trade is the default and does what it always did. In Propose the
  strategy places nothing: each order it would place is a proposal in the same queue, named `script:<name>`, with the signal,
  the bar's close and the script's plotted values as the reason, and you confirm or reject it like an agent's. The same
  limits, the same time to live, the same clearing by PAUSE BOTS / CANCEL ALL / FLATTEN ALL and the same scorecard row apply;
  in PAPER the auto-confirm can confirm it at once, in LIVE it always waits for you. A strategy is never taken for an
  assistant that has the same name: its audit rows say `script:<name>` and tool `script_proposal`.
- **What it can propose:** a Smart Maker entry (the script's `stop_loss_pct` becomes an exchange stop, fixed in price when it
  is proposed) and a Chase Exit of the whole position for the way out. A Scaled Entry, an IOC order, FLATTEN, a script with
  `take_profit_pct` and a stop of 50 % or more are refused at the start in Propose mode, with the reason, and the dialog
  dims them.
- **It follows what really happened.** A proposal that was rejected, expired, cancelled or refused leaves it flat and it
  asks again on a later signal, one proposal at a time; one you confirmed counts as working until its order ends. Stopping it
  takes back a proposal still waiting and cancels the order of one you confirmed. At its loss limit it stops and proposes a
  Chase Exit of the whole position (300 s of waiting) instead of flattening; CANCEL ALL / FLATTEN ALL stop it and take back
  what it asked for.
- **Starting a strategy needs the window that controls the desk** (`POST /api/script/strategy/start`, in both modes, with an
  optional `mode`: `"trade"` or `"propose"`); a window beside it is told so. Strategy cards say TRADES or PROPOSES, and the
  chip of a LIVE desk warns "place real orders" only for the strategies that place orders.

### Connect your AI

- **One place to switch an assistant on.** Desk Health has a new section, "AI assistants", with a `Connect your AI` row (its
  word says Off, Read-only or Can propose, and how many proposals wait); the command palette has "Connect your AI" and "Open
  agent scorecard"; Setup -> Feeds & MCP opens the same panel from its first card. The top bar has no new button.
- **One `Turn on` on a PAPER desk.** While MCP is off, a PAPER desk has a `Turn on` button that switches the MCP server on and
  lets an assistant propose in one press; the connection test then runs by itself and says the result in plain words first
  ("It works: an assistant can reach this desk, read it and propose orders. Each proposal waits for you ..."), with the
  technical line under it. A LIVE desk keeps the two explicit switches and has no combined button.
- **Three steps.** 1 Switch: `MCP server` and `May propose orders` (Setup's `Read-only` the other way round: the same two
  settings, so a switch pressed in one place is the other's state at once). 2 Copy: the ready `mcpServers` block for a
  desktop assistant (with this desk's config path); the HTTP form (URL and bearer token) is folded under "My assistant uses
  HTTP instead". The token shows only its first characters, is fetched for the one Copy and is never drawn on the page.
  3 Check: `Test connection` runs initialize and tools/list through the MCP Inspector's channel and says what the assistant
  can do (read the desk, run a backtest when allowed, propose an order that waits for your key, read its own proposals and
  scorecard row) and cannot (place, change or cancel an order; confirm or reject a proposal or change the limits; see
  another agent's proposals).
- **A test that fails says what to do:** MCP off (switch it on in step 1), the token changed (test again, rotate it in Setup),
  no MCP endpoint, no answer (check that KERF is running), or the desk's own words.
- **It ends with the paper offer** (run an agent in PAPER with auto-confirm, read its scorecard, then let it propose in LIVE
  under your confirmation) and a button to the `Auto-confirm in PAPER` switch, which stays in one place. Esc closes it and
  the keyboard goes back to the button that opened it.
- The MCP texts in Setup say what is true now: an agent can only propose, a person places the order.

### An agent proposes a look: a theme or a layout

- **The rule is the same: an agent proposes, a person applies.** Two more MCP tools, `propose_theme` (a theme in the
  structure of the theme file, a reason, an optional `ttl_seconds`) and `propose_layout` (a layout, a name, a reason). A
  proposal is checked at the call exactly as a theme you save from Setup, or a layouts file you import, is checked. An
  unknown key, a bad colour, a number out of range, a background picture that is a URL or a path, markup in a name or a
  layout the import would refuse is refused with the reason, and nothing is proposed. A file only warns about an unknown
  key and leaves it out; a proposal is refused for it, so that the agent is told what it got wrong. An agent cannot make
  the desk fetch an address or read a file outside the config folder.
- **A switch of its own.** `May propose themes and layouts` (Setup -> Feeds & MCP -> Agent proposals, on by default) can
  only take tools away: the two are offered only while MCP is on, `Read-only` is off and the switch is on. Switching it
  off leaves an agent's order proposals as they were; a look is never offered where orders are not.
- **What you see and press.** A card in the proposals notice and in the PROPOSALS tab shows the theme's swatches and
  name, or the layout's panels, the agent's reason as plain text and what this desk would not use of it, with `Preview`,
  `Apply` and `Reject` (a layout: `Apply` and `Reject`). `Preview` shows the theme on this page only and saves nothing; it
  ends with `Discard`, after a minute, or when the proposal runs out, and a background picture shows only after `Apply`.
  `Apply` writes the theme through the same save Setup uses, keeps the file you had as `kerf-theme.toml.bak` and repaints
  every window; `Undo` on the line that says it was applied (15 s, and later in the PROPOSALS tab) puts the earlier theme
  back while the file is still exactly the one the proposal wrote. A layout is saved as a new layout named after the agent
  and its title (`<agent>: <title>`), never over one of yours; you choose when to switch to it. There is no hotkey.
- **It is never an order and never applied by itself.** A look waits like an order's proposal (5 to 300 s, 45 by
  default) and counts toward the proposals that may wait, one for each agent and kind, but never toward the dollar
  limits, the hourly sum or the Agent Scorecard. PAUSE BOTS, CANCEL ALL and FLATTEN ALL clear it. `Auto-confirm in PAPER`
  never applies one. No MCP token, automation-API token or webhook reaches the routes that apply, undo or read a look
  (`GET /api/look-proposals/<id>`, `POST .../apply`, `POST .../undo`): they need the browser session. `get_proposals`
  lists an agent's looks beside its orders, each row with its `kind`.
- **Written down.** The Execution Log and `kerf-mcp-audit.jsonl` say which agent proposed it and who applied, rejected or
  undid it. The sandbox at `/demo` answers the same two tools and routes.
- **The MCP Inspector draws a JSON box for an argument that is a structure** (a theme, a layout) and says what the
  schema says of it, with its keys and the ones that are needed, under the box; JSON that does not parse is refused on
  the page with the parser's words, and every line names its argument ("theme is not valid JSON: ...", "coin is
  required", and for a flag "must be true or false").

### Themes

- **Six built-in palettes and an illustrated Theme Pack (3 themes, free download).** The palettes are in Setup -> Workspace -> Appearance.
  The pack is `KERF-Theme-Pack.zip`, a separate file on the release page and not a part of the binary: three looks with a
  picture behind translucent panels, Sakura Day (light pastel), Night Cat (night lavender and mint) and Unbothered (black
  with red and mint), under CC0-1.0. Copy a look's two files, `kerf-theme.toml` and its picture, into the config folder
  and the desk repaints within about a second. Every text colour of the three keeps 4.5:1 or more against its panel over
  every part of its picture, and the contrast audit the six palettes are held to finds nothing on them.
- **The look of the desk is a text file.** `kerf-theme.toml`, next to the config. Setup -> Workspace -> Appearance lists the
  default look and six starter palettes (Catppuccin Mocha, Tokyo Night, Gruvbox Dark, Nord, Rose Pine, Dracula), each with a
  swatch. A click writes the palette to the file and every window of the desk repaints at once, with no restart; `Back to
  default` puts the file away as `kerf-theme.toml.bak`. The six palettes also come as files in `examples/themes/`; their
  licences (all MIT) are in `THIRD_PARTY_NOTICES.md`. Every colour of the desk is now one named token
  (`ui/src/theme/tokens.css`), so a file can recolour the whole desk, the charts included.
- **Saving the file in any editor repaints the desk within about a second,** in every window, charts included: every
  colour of the desk and the chart, the fonts of numbers, labels and headings (Inter and JetBrains Mono, which the desk
  ships, or fonts installed on the computer; sizes are kept between 80 % and 125 % of the desk's own), corner radii, the
  gap between panels, the width, colour or two-colour gradient of panel borders, a background picture from the config
  folder with dimming, and animations and price flashes off. The desk starts in its own look with no flash of the default.
  A value that is wrong is left out, the Appearance card lists it with its line number, and the last good look stays.
- **The file is untrusted text.** The core validates every value (bounds, names, a font is a list of plain names, an image is
  a plain file name with the right first bytes, at most 8 MiB, the file at most 64 KiB) and sends the page only what passed;
  the page applies colours and numbers as values, never as text of a style sheet.
- **Guards.** A theme that would leave text under 3:1 on the main surfaces, or buy and sell colours that look alike, is
  applied and the card names the pair. If a theme would leave the words of CANCEL ALL or FLATTEN ALL under 4.5:1, those two
  buttons keep the desk's own colours. A theme whose primary colour (CONNECT WALLET, the logo, a switch that is on) looks like
  its sell or buy colour, or whose focus colour is too faint, gets a note in the card's list.
- **Four palettes changed their primary colour,** so that it is plainly told from FLATTEN ALL and from BUY (a distance of 0.13
  or more in OKLab): Catppuccin Mocha Mauve -> Lavender, Nord Aurora purple (nord15) -> Frost (nord9), Rose Pine Rose -> Iris,
  Gruvbox Dark bright aqua -> bright blue. Rose Pine's buy colour is one step lighter. The link chip's Lime dot keeps the
  colour it had.
- **Panel opacity and the blur behind the panels, off unless the file sets them.** `[panels] opacity` (0.5 to 1) makes
  the panels' background translucent, so a background picture shows through, and `[background] blur_px` (0 to 24, with a
  picture) blurs it. The blur needs the picture and an opacity below 1, and a gradient border is an opaque layer, so the
  Appearance card says when a file asks for something that cannot be seen. A background picture is visible in the gaps
  between the panels too.
- **The desk keeps its own frame rate.** When a theme with those effects arrives the desk draws the panels opaque for a second
  and counts its frames, puts the effects on, lets the browser settle for a second and counts for three. If it then runs under
  40 frames a second where it ran at 40 or more, or loses more than a third of a rate that was already under 40, it switches the
  effects off by itself, says so in a line under Setup -> Workspace -> Appearance and in one line of the page's log, and leaves
  them off until the theme file changes. Measured on Linux in headless Chrome at 1920x1080 without a GPU (the browser draws in
  software, load average 1.7), on the Clean and the Scalper workspaces over a picture: opacity alone costs nothing that shows
  (60 frames a second at rest and in a chart drag, as with no effect); with a blur of 8 px the desk ran at 44 to 48 frames a
  second at rest and 28 to 34 while the chart was dragged; with 24 px at 42 to 45 at rest and 25 to 31 in a drag. The check
  judges the page at rest, so a machine that holds 40 with a blur can fall lower while the chart is dragged. The order book's
  update, from the message to the frame that paints it, took a median of 45 to 46 ms with no effect, 44 to 45 ms with opacity, 51 to
  59 ms with 8 px and 55 to 62 ms with 24 px.
- **Routes (the desk's page only):** `GET`, `POST` and `DELETE /api/theme`, `GET /api/theme/background`.
- **DOM ladder bars are held to 4.5:1 for the figures on them.** The traded-volume bars (45 %) and the depth bars behind
  the bid and ask sizes (25 %) keep their strength in the default look. In a palette whose light text would not read on
  them, on any state of a row (the best bid or ask, a row with an order of yours, a row under the pointer), they step
  down to the largest strength that does: 12 % to 29 % for the volume bars and 12 % to 25 % for the depth bars in the
  six starters, so a starter palette's bars are fainter in calm rows than before. That strength follows from the theme's
  colours; it is not a key of the file.

### Share mode and layout files

- **Share mode hides what identifies you, so the screen can be shown.** The switch is the first row of Desk Health &
  Guardrails; the key is `Alt+V` (a new action, "Share mode", under Navigation: the desk has 69 hotkey actions now: 66 in
  1.2.2, the two proposal keys and this one), and the palette has "Turn share mode on / off". While it is on, a SHARE MODE chip stands in
  the header. Every address, hash, account name and file path is dots, and so, by default, is every balance, equity, margin,
  profit and loss, fee and size of yours, in the tables, tooltips, toasts, the log, the chart's labels and the title of the
  window. Prices, the book, the tape, the chart and market names stay.
- **What is hidden in the new places of this release:** the first characters of the MCP token (in Setup, in Connect your AI
  and in the copy blocks), the folder of your user name in the config path and the program's path, the theme file's path, the
  names of connected agents; the MCP Inspector hides the money and sizes of an answer by the name of the field and the
  account's address wherever it stands. A Copy button still copies the real text, and nothing on the screen shows it. Order
  numbers ("Order #1005", `oid 10023`) read as they are. The number fields of a stop's price, an order's price, the risk
  amount and the size fields of Replay, Backtest and the risk box show dots until you click into them; settings in basis
  points, seconds, counts or percent stay.
- **On the chart,** a label of your own level (an order, a ladder step, a chased order, a Replay Paper order, the P&L a past
  fill closed) is written the same way: its name and one part of dots (`BUY · •••`, `LADDER #2 · •••`, `CLOSED · •••`),
  where a ladder step and a closed fill were dots alone. A level with no size (ENTRY LONG, SL, TP, a ladder's START and END,
  an alert) keeps its name, and the price of every own level stays on the price axis. With share mode off the labels are as
  they were.
- **Show agent names.** A setting in the chip's panel, off by default. With it off an agent's name (an MCP client, the
  source of a proposal) is dots like an account's. With it on, the names your agents gave themselves stay on screen (the
  proposals notice and tab, the Agent Scorecard, the Execution Log, the MCP panels), but never as they came: an agent
  chooses its own name, so control characters are taken out, an address, a hash, a path of this computer or a long run
  of letters and digits that reads as a key inside it is written as dots, and a name longer than 32 characters is cut
  with an ellipsis. Nothing else changes: balances, sizes, addresses, the names of your accounts and the labels of the
  wallets you watch stay hidden, and a name that is also one of those stays hidden. With the setting off, every agent
  name is dots, including one that a card cut at 40 characters and one that held an address.
- **Options and a few edges.** `Hide balances, P&L and sizes` can be switched off (only who you are stays hidden, your
  result stays visible); `Show a KERF label in the corner` adds a small "KERF - kerfdesk.app" mark (off by default; it and
  Show agent names are kept in the browser). Share mode is not remembered: the desk starts with it off. It reaches pop-out windows (a window
  opened from a desk that has it on starts with it on, and the windows of one desk follow each other). `share=1` in the
  address of the page starts that page with it on (`share=identity`: amounts shown; `corner=1`: the label). CANCEL ALL,
  FLATTEN ALL and placing an order work as always; the ticket's size field shows what you type while it has the focus and
  dots otherwise. Like every desk key but `Ctrl+K`, `Alt+V` is silent while a text field has the focus; it is heard behind a
  dialog and in a pop-out. While it is off, share mode costs nothing: the watcher and its timer are put in when it is
  switched on and taken away when it is switched off.
- **A layouts file holds an arrangement and nothing else.** The Layouts menu has `Export layouts...` and `Import layouts...`
  beside `Manage layouts...`. Export is a dialog: tick what goes in (the screen as it is now and any saved layouts), `Include
  my drawings` (price levels and notes of the markets the layouts name; R:R boxes and alert links stay out) and, when the
  desk has a theme, `Include the theme`. The file is written from an allow-list (panels and their own settings, charts,
  timeframes, studies, panel links, density, the tape's settings, the bottom panel, the order book, the market): never an
  account, an address, a key, a path or a balance. A script goes by its name; its code is never in the file and never taken
  from one. The dialog says what a layouts file never holds.
- **Layouts remember more.** The density, the studies that are on, the panel links (which panels follow one market) and the
  tape's grouping and whale size are part of a layout now, so a posted layout gives the same screen on another desk. Layouts
  saved before apply as they did.
- **Import reviews before it keeps.** It reads a file from a picker (the manager still takes a dropped file) and opens the
  layouts manager on its review. A panel kind this KERF does not know is left out with its reason; scripts a file names are
  listed as not taken; a layout whose workspace is deeper than 10 levels or has more than 120 parts, a file nested deeper
  than 48 levels and a file with more than 200 layouts are refused with the reason. What is stored is the cleaned layout, not
  the file's own object. Drawings and the theme of a file are applied only when ticked after the review shows them (the theme
  through the core's own check, which keeps the old file as `kerf-theme.toml.bak`; a theme in a layout is the validated one,
  without its image or its file's path).
- **Desk Health & Guardrails is at most 62 % of the window tall** and scrolls inside itself (on a 720 px window thirteen rows
  lay over the bottom panel's tabs).

### The first start

- **The live PAPER desk at once, with no dialog.** A desk with no account, no agent key and never welcomed before shows
  the desk itself: the Connect Wallet wizard does not open over it. The lime CONNECT WALLET chip in the top bar is the
  one way in to a wallet. It happens once.
- **On BTC, in the CLEAN workspace.** A desk with no market picked opens on BTC, not on `xyz:NVDA`: the market a newcomer
  looks for first, with the deepest book, alive round the clock, and nothing of HIP-3 on the first screen. A venue without BTC
  falls to ETH, then `xyz:NVDA` and `xyz:XYZ100`; the market list opens on the Crypto tab with the HIP-3 tab and its counts
  beside it; a market you pick is never changed by the desk. When nothing of yours is saved yet the first start also puts the
  desk on the CLEAN workspace (the chart large, the order entry, the book and the positions); a saved workspace, or any page
  that is not the factory page, is never touched, and the CLEAN switch in the bar leaves it in one click. The sandbox of
  `/demo` opens on BTC too (`?coin=` asks for another market) and keeps its own first screen.
- **The market search finds every class.** While the search field has text it looks in every class (BTC is found from the
  HIP-3 tab); no class tab is lit then and their counts stay as they were; a class pressed after typing narrows the search to
  it, and clearing the text returns to the tab.
- **LIVE has one door.** The top bar's LIVE opens the Connect Wallet wizard while the wallet or the trading agent is
  missing (its tooltip says "Click to connect your wallet" or "Click to approve the trading agent"), and so does the
  palette's Unlock Live Mode while the mainnet lock is closed (its row says where it goes). The wizard stays open after
  the two approvals on a PAPER desk: its step Connected has `Go LIVE` and `Done`, and a line that says what Go LIVE
  opens (the last check, the next step of the same window: your account and limits, two ticks and the word LIVE) and
  that the trading key can place and cancel orders, never withdraw. A desk that is LIVE already still closes it. The
  fee's signature card says the most you approve from the desk's own number ("at most 0.5 bps"), or that the rate is not
  known yet.
- **A first order says what it does.** Until the session has its first order, the line under the Smart Maker button of a
  PAPER desk says "Press the button: a simulated order, nothing is sent." (a LIVE desk has no such line); Market Pulse says
  "Waiting for the first samples..." with a one-line hint instead of a bare fragment. The terms of the first screen have a
  hover explanation (Cross and Isolated, Tick / Lot / Max, Mark - Oracle, Spread, depth within 10 bps, funding of the same
  asset elsewhere, Margin, Perp pulse, the Feeds & MCP tab, HIP-3 Guard, OBI and VPIN in the chart legend, and the execution
  log's Engine, Action, Order / event, Decide and Sign columns); the empty log says what a markout is.
- **A first start explains its waiting states.** The empty Basket tab says what a basket is and offers `Name the first
  market`. The market list says what the core says of a list that is not whole: "Still reading the xyz dex.", and under
  the HIP-3 class "xyz: not loaded yet, retrying", or, once the core has given up, "xyz: not loaded - Refresh Markets
  reads it again" (that sentence wraps where the list is narrow).
- **`kerf --help` says how to start.** It begins with "run `kerf` with nothing after it" (PAPER mode, nothing is sent to the
  exchange), lists the commands a person uses and leaves out four testnet and development commands, `bench`,
  `approve-agent`, `approve-builder-fee` and `verify-builder`: they still run, the foot of the help names them, and
  `docs/commands.md` describes them. The `--config` option is a shorter paragraph, and the `--mcp` option says that an agent
  can propose an order that a person confirms on the desk and that no tool places one.
- **A market that is still loading is not a warning.** In the first seconds after the start the terminal says at INFO
  that a market has not shown its first book yet; a market that had data and lost it, or one still silent after 15 s,
  warns ("WARN <market>: market data stale - passive engines paused").
- **Two chips and a tooltip.** The ticket's Shield chip of a fresh desk says "Shield BOOK ONLY" (grey) in place of "Shield NO FEEDS": with
  the reference feeds off the Shield reads the Hyperliquid book alone and its rules cannot fire; a feed that was on and went
  down keeps "DEGRADED (feed down)" in amber. Perp Pulse without the read-only feeds is one short line, "Compare with other
  venues  Turn on", and the control opens Setup at the switch. The tooltip of the builder address in Setup points to
  `docs/fees.md` instead of the README.

### What looks different after the upgrade

A settings folder that 1.2.2 used keeps what it showed; a new one starts quieter. The first four bullets are the ones to
know before you open the desk.

- **Pro metrics: a switch.** The imbalance and VPIN strip under the order book card's title (OBI, VPIN, the bucket count
  and the ABS badge), the OBI and VPIN readout in the chart's legend and the reference quotes (`Reference`, `HL vs Ref
  (bps)`) are behind a `Pro metrics` switch: Setup -> Workspace -> Pro metrics, or `Toggle Pro metrics` in the command
  palette. A desk whose settings folder was used before starts with it on, so an upgrade takes no number away. A new
  settings folder starts with it off. Off, the readouts are not drawn and take no room (the order book gets their rows),
  and the switch works at once, with no reload. It changes what is on screen only: the core computes the same numbers,
  and the Toxicity Guard, the rules and the alerts that name OBI or VPIN keep their words. The `REF-FEEDS: ON` badge and
  the reference tags on the chart are not behind it, because they say that the desk reads other venues. The sandbox at
  `/demo` starts with it on.
- **The Execution Log can open on `Orders and fills`.** A new settings folder opens it on the lines of an order's life
  (place, modify, cancel, close, stop, protect, ladder, entry, flatten, copy and the rest), the fills, every line that
  failed or was refused, and the emergency lines. A strip over the table switches to `Everything` and says how many lines
  the view leaves out ("12 more lines hidden - show all"). A desk whose settings folder was used before keeps showing
  everything, and a choice you make is kept. The Alerts tab and the toasts are not touched.
- **The last check before mainnet LIVE is the last step of the Connect Wallet window, not a dialog of its own.** It shows
  the wallet and what it has available and the limits in force, each with an `Open` link to its setting, and wants two
  ticks and the typed word `LIVE`; its button, `Unlock & Go LIVE`, stays off until all three are there. `Go LIVE` on the
  Connected step walks on to it. The header's LIVE and the palette's Unlock Live Mode take a desk that is connected
  already straight to it, with no Setup in between, and Setup's `Unlock & Go Live on Mainnet` button opens the same step
  over Setup. The Advanced switch `Mainnet LIVE lock` opens it too, to open the lock and leave the desk in PAPER (the
  button then says `Unlock`). PAPER stays the default, nothing is sent before the two ticks and the word, Enter never
  answers it, and `Esc` and `Cancel` change nothing. The words of the check are the ones the dialog had.
- **The text is a pixel larger, in two fonts the desk ships.** Inter for text and JetBrains Mono for numbers are in the
  program and served by the desk itself (variable fonts, SIL Open Font License 1.1, 189 KB in all, which is what the
  program grows by). The layout does not depend on which fonts a machine has, the page loads no font from outside, and
  the first paint waits up to 1.5 s for them so that nothing swaps or jumps. The licences are in
  `THIRD_PARTY_NOTICES.md`. Sizes are six roles now, not pixels written where they are used: caption 10 px (capitals
  only), read 11 px (body text, hints, table values and buttons), value 12 px, title 13 px and two large sizes, 15 and
  20 px. What was 10 px body text is 11 px, so most of the desk reads a pixel larger. The Connect Wallet wizard keeps
  its prose at 12 px, and the charts' own labels on the canvas stay at 10, 9 and 8.5 px. A theme still chooses the
  families and a size within 80 % to 125 % of the desk's own. A test fails on any text size outside the six roles.
- **A position's close buttons are on its row.** The row in the Positions tab is one line of six controls, each 24 px
  high: `Close` (the whole position, outlined in red), `50%`, `Move SL` (`Set SL` while no stop rests), `BE`, `Protect`
  and `More`. The `More` popover holds the rest of what stood on the row's other lines: the `25%` and `75%` closes,
  `Chase Exit` with its `+IOC` switch, `Reverse`, `Keep stop` and the switch that makes the chart's 25 % and 50 %
  buttons close at market. Every action sends what it sent and asks what it asked; the 25 % and 75 % closes, Chase Exit
  and Reverse are two clicks now, where they were one. It was five lines of twelve controls, 16 px high. From three open
  positions each position is one line (market, side, size, P&L and its stop); a click on the line, or Enter or Space on
  its chevron, opens the details (entry, mark with the liquidation price, notional with margin, realized P&L, ADL rank
  and the exchange stop), which stay open while the tab is on screen. Where the panel is too narrow for the table the
  actions stand on a line under the numbers, and in a narrower one each position is a card. The table's heads are
  `Actions` and `P&L`. The order book card has one `Close 100%` button, with `Cancel chase` beside it while a Chase Exit
  works, where it had 25, 50, 75 and 100 %, Chase Exit and `+IOC`. With six positions open, at least four are in view
  with their Close at 1366x768 on the classic page; none were before (measured on the simulated desk).
- **The task cards stand whole.** The tasks under the chart's order entry and in a workspace ticket (CLEAN, SCALPER and
  ORDERFLOW) are measured in whole pixels and drawn as whole cards in a box of their own, with a row under it that says
  `+N more tasks` (a press brings the next card to the top) or `Back to the first task`. In a workspace ticket they
  stand above the MARGIN / FEES foot, which never covers one.
- **The order ticket keeps its BUY / SELL button and its Size field at every height of its frame.** The rule is the same
  in the CLEAN, SCALPER and ORDERFLOW tickets, and it is measured on the page, not set by a window size: the tasks give
  way first. Where the form needs the room for its whole Amount group (the Size field with its quick sizes), the box of
  cards folds to a row such as `2 tasks`, which opens on a press (with four tasks it folds at 1280x720 in all three
  workspaces); in a frame too short for the Size field beside the foot the tasks are not drawn in the ticket at all.
  Then the form scrolls and its lower edge fades over 8 px, so that a row it cuts does not look hidden. Last, the foot
  drops only the line under the button that says where the order goes. The button is whole and can be pressed in every
  frame from 240 px of height up (the heights tested, each with no task, one and four), and the Size field is whole, if
  need be by scrolling the form to it. The row of tasks stays open or folded until it is pressed. On the classic page at
  1280x720 the desk's banner (the view-only one) leaves the SIZE field in the order entry.

### The tape, the recording and the chart

- **TAPE by aggressor.** The prints of one aggressor at one moment are one row now (`Aggressor`, the new default; `Trade`
  keeps one row for every print). A grouped row shows the average price and how wide the sweep was, the number of fills
  (x5; a row of one fill says x1), the summed size and the notional; the large mark and the `Min` filter read the row's total.
  The delta, the 1 and 5 minute windows and the 200 prints the desk keeps are the same in both views, and the choice is kept
  in the browser. The core marks each print with a per-run salted hash of its taker, never the address, so the plain tape
  shows no address of anyone; a core of 1.2.2 sends none and the page shows one row per print.
- **The recording can be 20 GiB.** Setup -> Workspace -> Market data recording chooses the size of the ring for each
  network: 64 MiB (as before, the default), 1, 2, 5, 10 or 20 GiB (`[recording] mainnet_gb` / `testnet_gb` in `kerf.toml`,
  which keep the name they were first written with), taken up at once with no restart. It says what the size holds (about
  20 days of one busy market such as BTC at 2 GiB; BTC adds about 101 MiB a day), the free space of the drive, and refuses
  a size the drive cannot hold (the desk keeps 2 GiB free, or a twentieth of the ring when that is more). Lowering the
  size says what goes before anything is deleted and asks for a confirm. The ring is counted in powers of two, so the
  sizes are said in MiB and GiB everywhere: in Setup, in the core's own refusals, in the docs and on the site. Charts,
  heatmap, footprint, volume profile, Bar Replay trades and the recording status read only the part of the ring they ask
  for (a small `.idx` summary beside each segment), so they stay fast on a 20 GB ring; a 1.2.2 recording opens as it is.
  `GET /api/record/status` carries more fields; `POST /api/record/size` sets the size.
- **The REC chip.** It counts in GiB from a ring of 1 GiB or more ("REC 1.4/2 GiB"). A full ring is how a recording of a
  fixed size works, so it is a neutral chip that says how much history the ring keeps ("REC 3.2 d"); amber and red are
  for dropped records, a recorder error and a recorder that stopped. A full ring does not count on the Desk Health
  button.
- **A chart that has nothing to show says why.** A market with no candles in the window (a testnet market nobody traded)
  says "No trades on <market> in this window (MAINNET/TESTNET)." The first candle that prints fills the chart. While
  candles load, the note says what the chart waits for and, after about 8 s, that it is taking longer than usual and
  what to check. When candles do not arrive (the exchange refused, the download failed, or nothing came within 10 s) the
  chart says why and offers Retry; a late answer replaces the error. Changing the market or the timeframe goes back to
  loading and never shows the state of the one before. The same on further charts, spread charts and Bar Replay.
  `candles_init` carries `history` (`loading`, `ready` or `failed`) and `error`.
- **Latency is worded for the network a desk is on.** 250 to 400 ms to Hyperliquid is normal outside Asia and is neutral
  now. The header connection and the ORDER ENTRY badge say "High RTT" in amber from 600 ms and "Slow" from 1000 ms, with the
  figure that made the link slow (they turned amber at about 300 ms before). It warns and blocks nothing.
- **Order book and DOM** say "No bids", "No asks" or "No book yet" in the blank half of a market with one side or none.

### Top traders: the best by result, opt-in

- **Off until you switch it on, and what it then contacts.** Top traders follows the best traders of Hyperliquid's
  leaderboard by profit. It is switched on in Setup, in the Top view of X-Ray or with the chart's Top button (each opens
  the same dialog, which names the host and asks first) or with `--allow-top-traders`, which wins over the switch; the
  choice is `top_traders` in `kerf.toml`. Switching it off is one click that asks nothing. While it is on the desk
  contacts one more host, `stats-data.hyperliquid.xyz`, for one public file,
  `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`. That file is not part of Hyperliquid's documented API, and
  Hyperliquid can change or remove it without notice. It is about 39 MB, made once an hour; the desk asks for it every
  20 minutes as a conditional request, so a download happens about once an hour and a request for an unchanged file
  costs a few hundred bytes. Nothing of yours goes with the request: no key, no address, no cookie. The host has a gate
  of its own (`check_leaderboard_url`: that one address, `https` only, no redirect followed); the two-host allow-list is
  unchanged. Setup's connections card, the diagnostics that `Copy diagnostics` gathers and `hello.zero_trust` name the
  host while it is on.
- **Live fills use Hyperliquid's stream, inside an allowance that other programs share.** Once Top traders is on, 4 of
  the followed traders are also followed over Hyperliquid's public `userFills` stream, on a WebSocket of its own to the
  API host the desk already uses (the setting `live_max`, 0 to 8, says how many). A change is then listed within a
  fraction of a second at the fill's own price, and the next read does not list it again. Hyperliquid lets one IP
  address hold 10 unique users across user streams, and that allowance is shared with the person's other programs on the
  same address (a bot of their own, another tool), which the desk cannot see. So the desk counts its own accounts first
  and by default keeps at least three places free for the others: one desk follows 4 traders live and leaves 5 places,
  two desks 4 and 4. Asking for 5 to 8 is allowed and is warned about, with what it leaves ("Other programs on this IP
  address will have 1 streamed account left."): one place is then kept, and one desk gets 8 streams, two desks 7. A desk
  that starts takes its place from the streams at once, and with three desks running there is no connection to spare for
  the streams, so the traders are polled. If Hyperliquid refuses a subscription, answers HTTP 429 or the stream keeps
  dropping, every stream is given up and the traders are read by polling instead, inside the same budget. The reason is
  shown, and the next try is 10 minutes later, then 20, 40 and 60. A flood of fills passes a bounded queue that drops
  the oldest and counts them, and it waits behind CANCEL ALL, the exchange's answers and the account's own fills. `Live
  fills` can be switched off alone. In the Top view a status line under the strip says what the desk says of the streams
  (for example "4 of 4 live (the setting); the rest are read every 60 s: the exchange allows 10 streamed accounts per IP and
  this desk uses 5."), as the desk wrote it, with their state as a badge (LIVE, CONNECTING, IDLE, FALLBACK, UNAVAILABLE, OFF).
  It opens a dialog with the switch `Live fills` and `Live streams: up to`, 0 to 8 (0 reads "none: every trader is read
  once a minute"). A pick of 5 to 8 is not sent at once: the dialog first shows what it will leave other programs on the
  address, with the sentence the desk will report, and one press confirms it. The warning the desk reports for a setting above
  4 stays on screen under the status line, and a refusal of the desk is shown under the control.
- **What it shows.** The traders at the top of the leaderboard by profit over a day, a week (the default), a month or all
  time (20 by default, 1 to 50), and their open positions: market, side, size, entry, liquidation price, unrealized P&L
  and leverage. What they do with them is listed: a position opened, increased, reduced, closed or flipped. Each change is
  announced as an alert of the X-Ray kind (at most 6 a minute, 3 a minute per trader, the rest counted and said once in a
  line) and drawn on the chart of the market on screen as an entry and a liquidation line. An account is ranked only with
  a profit in the window, $10,000 or more in it and some trading in the last month. A name that reads like an e-mail
  address is not shown.
- **The Top view of X-Ray.** `Top` stands beside `Tape` and `Wallets` in the X-Ray card. A strip shows the state (OFF,
  LOADING, OK, STALE, NO DATA, NOT ON TESTNET), the window (24H, 7D, 30D, ALL), how many traders to follow, the alerts,
  Refresh and Switch off, and what it costs in one line. The traders are rows of two lines: rank, name (a tag of yours first,
  then the account's own name or the short address), result and return in the window, the two largest positions and the age of
  the read. A row opens to every position with its liquidation price and the distance to it, the leverage, cross or isolated,
  and the buttons Open dossier and Add to Watchlist. There is a filter for the market on screen and for a side, a sort (rank,
  result, exposure, size on the market) and a second list, Changes, newest first with a badge for each kind. Each state has
  its own words: off says what it is and what switching it on does and names the host; loading says the file is about 39 MB
  and the first ranking takes up to about 20 seconds; no data gives the desk's reason, the time of the last good read and the
  next try; stale dims the table under a banner that says why and from when; testnet says it is not there. In share mode the
  addresses are dots, and the traders' own names and the figures of other people stay.
- **Marks and fills in the list.** A trader followed live has a LIVE mark with the age of the last message of its stream; a
  trader that is only polled shows the age of its read. A change that came from a fill shows the exchange's own words ("Open
  Long", "Close Short"), the time of the fill and how many fills it sums.
- **On the chart and in the log.** The `Top` button of the chart's overlays (off by default) draws a line at each entry and a
  dashed line at each liquidation price of the ten best ranks on the market on screen, with the rank and name; lines closer
  than 5 bps are one line that says how many. With Top traders off, the first press asks with the same dialog. An alert of a
  top trader is captioned as an X-Ray alert, and its line in the Execution Log, opened, links to the trader's row.
- **One dialog asks first.** In the Top view, in Setup -> Feeds & MCP and from the chart's Top button. It names
  `stats-data.hyperliquid.xyz`, says the file is Hyperliquid's own leaderboard but not part of its documented API, that what is
  sent is a plain GET of that one file (no key, no address, no cookie, nothing about you), what it costs (40 request weight a
  minute of the 1,200), that with Live fills on, which is the default, the desk also holds one more WebSocket connection to
  Hyperliquid with a few public subscriptions, and that it can be switched off at any time. Nothing is requested before the
  confirm, and the focus starts on Cancel. Setup's connections card names the host while it is on.
- **A request budget of its own.** The positions are read one account at a time, 3 seconds apart: 40 of the IP address's
  1,200 weight a minute for 20 traders and for 50 (20 traders are each read once a minute, 50 once in 2.5 minutes),
  counted in the same meter as trading. A read is skipped while the process's minute is above 800 of 1,200, and paused
  after any HTTP 429. Only the validator dex is read, only on mainnet, only by the desk on screen.
- **When the file cannot be used** (the host cannot be reached, the file changes shape or passes 80 MiB), Top traders
  says "no data", names the reason and the time of the last good read, and asks again after 2 minutes, then 4, 8 and so
  on up to an hour. The ranking last read stays for up to 6 hours, marked stale. Nothing else of the desk is affected.
- **Settings and routes.** `kerf-top-traders.json` next to the config holds the count, the window, the alerts, live
  fills and how many are live (`live_max`: 4 unless chosen, and a file that does not have the key reads 4; anything but
  a whole number from 0 to 8 is refused and changes nothing; 0 follows none live). `GET /api/top-traders`, `POST
  /api/top-traders/config` and `GET` / `POST /api/top-traders/switch` (the switch needs `consent`) are routes of the
  desk's page only.
- **Measured,** on Linux, on a PAPER desk with mainnet public data and no key, with a release build. On a machine busy
  with other jobs (load average 24 to 72) the leaderboard (47,744 rows, 39.0 MB) was read and parsed in 16.4 s, the 20
  traders were listed after about 20 s and all 20 positions were read after about 75 s. Then there were 19 to 20 position
  reads and 38 to 40 weight a minute, with no HTTP 429. A run of 5 minutes with live fills (load 11 to 22) had 8
  streams acknowledged (the room was then 8; the default is 4 now), 900 fills and 80 events made from fills, none
  repeated, none dropped, no disconnect, and the position reads stayed at 38 to 40 weight a minute with the streams on
  and off. Windows was not measured.

### Market data, the start and the order paths

- **Market data from a stream Hyperliquid documents.** The contexts of every market on every dex (mark, oracle, mid,
  funding, open interest, volume, the previous day's price, and how fresh they are) come from one subscription, `pac` (a
  snapshot, then what changed every few seconds), instead of one `assetCtxs` subscription per dex, which Hyperliquid's
  WebSocket documentation does not list. When no frame of `pac` comes for a minute the desk reads the contexts over REST
  once a minute until it speaks again. `assetCtxs` is still asked for as an optional extra: from it the desk takes only
  the premium and the impact prices (the radar's premium column and the thin-book impact width), never a price, a
  funding rate or the freshness of data. If Hyperliquid removes it nothing breaks: kerf.log says once that premium and
  impact prices now come only from followed markets and REST reads, and those columns go blank for markets the desk does
  not follow.
- **The markets load in parallel at the start.** The desk reads the dex list, the main dex (BTC is among its markets)
  and the account's fee rates at the same time, shows the main dex and BTC's book the moment they are in, and lets the
  HIP-3 dexes and the spot markets join the list as they arrive, at most eight dexes at a time. The list is the same as
  the sequential read made, the requests and their weight against the exchange's request budget are the ones a start
  always made (at most 300 of 1,200 in the first minute, as before), and Refresh Markets reads in parallel the same way.
  A dex that does not answer is named in the market list's note ("Still reading the xyz dex"; the HIP-3 class lists it
  as not loaded), left out, and asked for again after 3, 10 and 30 seconds without holding the others back; after that
  Refresh Markets reads it again. Measured on Linux, release builds in PAPER, five fresh starts of each build one after
  the other, on a machine busy with other jobs (load average 6 to 8). The prices were in the market list after a median
  of 0.78 s (0.75 to 1.14 s) where the earlier build took 3.45 s (2.70 to 3.60 s). The first rows of the order book came
  after 1.23 s (3.75 s before) and the first live tick after 1.39 s (4.06 s before). A second pair of runs, at load 10
  to 17, gave 1.23 s against 3.98 s for the prices. Windows was not measured.
- **The desk keeps at most four idle connections to Hyperliquid.** The parallel start needs about ten connections at
  once, and the exchange speaks HTTP/1.1 only, so each read in flight together is a connection of its own. Four stay
  idle and the rest of a burst is closed as it comes back. The start is no slower (five starts of each setting,
  interleaved, on Linux with release builds at a load average of 10 to 17: the prices after a median of 1.12 s with four
  kept, 1.26 s with every one kept). A desk holds 7 connections once it has started (its 3 WebSockets and at most 4 idle
  HTTP ones), three desks 21, where an unbounded pool held about 39 to 45. Hyperliquid's limit of 10 connections per IP
  address is for WebSockets, so the 9 that three desks hold are as they were.
- **Ordinary orders carry an expiry in LIVE.** An order sent with `expiresAfter` is refused by Hyperliquid if it arrives
  later than that after it was signed, so a request held up in a queue cannot fill at a price the desk chose a minute
  ago (a PAPER desk sends nothing, so it has none). Tickets, Smart Maker quotes and modifies, ladder rungs, TWAP and
  iceberg slices, entries and copies that open now carry 30 s in Hyperliquid's own time (`expires_after_s` in
  `kerf.toml`, 0 turns it off). Cancels, CANCEL ALL, closes of any kind (reduce-only, or an order that reduces the
  position it meets), stops, FLATTEN ALL, the guard, carry and pair legs and leverage updates never carry one. A late
  order is refused with its own reason (`KERF expiry: ... not sent again by the desk`); two such refusals in a row
  switch the expiry off for the session and the log says so once: Hyperliquid documents that an action canceled for a
  stale `expiresAfter` consumes 5x the usual address-based rate limit, and the desk does not go on spending it. No
  expiry is sent when the exchange's clock has not been measured lately or differs from this machine's by more than 5 s.
- **PAPER starts on mainnet market data.** A double click, `kerf run` and `kerf run --headless` without `--network` come
  up in PAPER on mainnet whatever the network last picked in the header or `network` in `kerf.toml` say. `--network
  testnet` still gives PAPER on testnet; switching the header in a running desk still works for that session; a LIVE
  start follows `network` in `kerf.toml` and is still refused when the header disagrees. `kerf.log` says in one line
  where PAPER market data comes from.
- **A dead start market is traded away for BTC.** The default is BTC now (see "The first start"). If the market a desk
  comes up on is not BTC (BTC is not listed) and, a few seconds after its book answered, has no bid or no ask, a spread
  of 1,000 bps or more, or an empty candle history, the desk opens BTC and says why in the execution log and `kerf.log`
  (`start market xyz:NVDA has no two-sided book on testnet: opened BTC`). At the start only, once; it never moves a
  market you picked.
- **`SIGHUP` re-reads the theme and the settings that Setup changes live (Linux and macOS).** `kill -HUP <pid>`, or
  `ExecReload=/bin/kill -HUP $MAINPID` in a service, makes the running desk read `kerf-theme.toml` and `kerf.toml`
  again: the theme at once, and from `kerf.toml` what Setup also changes in the running desk, by the same calls. These
  are Keep Awake, the system notifications, the Guard's settings (the Guard may refuse them), a recording size that
  drops no recorded history, and the two switches that let the desk read from an outside host, the reference feeds and
  Top traders, but only when the file turns one off (the gate of the host shuts at once and its readers stop at the next
  tick; not while `--allow-reference-feeds` or `--allow-top-traders` holds it on, which is named). A file that turns one
  on is not the consent the desk asks for in Setup: the log names it and nothing new is read. Top traders' own settings
  are in `kerf-top-traders.json`, which a reload does not read. The keys that need a restart (the address, the network,
  PAPER or LIVE, the mainnet LIVE latch, the accounts and their keys, the builder, the markets to load, the order
  expiry, what the window does) are named in the log, each with its reason. The file is read and never written, a file
  that cannot be read changes nothing and is said, and a signal never switches PAPER and LIVE or the network. A desk
  whose terminal has gone (a closed window, a dropped ssh session) stops on `SIGHUP` the way Ctrl+C stops it; a desk
  started without a terminal (a service, `nohup`) always reloads. Windows has no such signal.

### Fixed

- **Brackets.** A cancel that reaches the exchange before its order no longer leaves a reduce-only stop or take-profit
  untracked.
- **Copying.** A copied close that Hyperliquid refuses with HTTP 429, or the desk's rate guard holds back, is sent again
  until it fills, the position is gone or 60 s have passed since the leader closed.
- **Orders.** An order whose price or size is zero, missing or out of range is refused before it is signed, in every
  mode.
- **Margin.** Margin estimates (the order ticket, the order plan, `$ Risk Sizing`, the size buttons, pairs) use the
  leverage the exchange names for the account; until it is read they say `leverage unread`.
- **Cash & Carry.** The perp's leverage is asked for after 3 s, 6 s, 12 s, 24 s, 48 s and then once a minute while the
  exchange does not answer.
- **Setup and dialogs.** Setup, the command palette, Desk Health, the Execution scorecard, the leverage popover, the
  market list and the chart's Tools and Draw menus take the keyboard when they open, keep Tab inside them and give it
  back to their button on Esc.
- **CANCEL ALL and FLATTEN ALL** stay in reach while any dialog is open (the veil is cut open over them and Tab reaches
  them), and the pop-out windows where orders are sent carry the pair in their header.
- **One press, one request.** CANCEL ALL, FLATTEN ALL (its second click too), BUY / SELL, the stuck-exit banner's
  buttons, the risk box's execute, the account switch, Refresh on the markets, the Shield's Resume and a dialog's
  confirm button send one request however fast they are pressed.
- **Focus.** Every control the keyboard reaches wears one 2 px ring in the look's focus colour, held to 3:1 on its
  surfaces in every palette; a button that waits keeps the focus.
- **Text size.** No text on the page is under 10 px; only the chart's own labels on its canvas (9 and 8.5 px) are
  smaller.
- **Fonts.** The layout holds with Inter and JetBrains Mono: the ticket's capsules, the tab strips, the Positions table,
  the TAPE filter row, the Book impact sizes, the Edge Radar and the X-Ray's intent filters keep every word whole.
- **Long names and narrow panels.** A long HIP-3 market name is cut in the middle, with the whole name on hover, where
  it shares a row with controls; a refused order's message stands above the MARGIN / RISK / FEES summary; Market Pulse's
  readings wrap; a table narrower than 1240 px leaves out columns instead of scrolling sideways.
- **Stale data** is one card on a solid surface at the top of the ladder, and a field that does not apply dims its input
  only.
- **Tab strips.** The bottom panel's strip keeps its last button, and Rules and News stay out of More at 1920 px with
  the PROPOSALS tab.
- **Contrast.** Realized P&L, the imbalance figures over the book's bar, the DOM ladder's figures over its bars, the red
  price of a large print, the Analytics calendar's days, the counts of the market classes and the hotkeys window's
  descriptions read at 4.5:1 or better.
- **Chart.** The first label of the time axis is not cut at the left edge, the TradingView credit reads at 4.5:1 in a
  strip under the volume bars, and the arrow tags of a level off the range stand under the legend and above the credit.
- **LIVE check.** The ticks, the word LIVE, `Back` and `Go LIVE` are in view together at 1280x720.
- **Alerts.** Auto, Up, Down and Set alert share one row, so Set alert stays in reach under a banner.
- **Buttons and columns.** A button that waits says "Sending..." without looking disabled; the execution log's TIME,
  Action and RESULT columns fit their text; the Order Book header keeps the market's name whole; the proposal notice
  shows both key caps or neither.
- **Setup.** A limit typed in Agent proposals and confirmed with Enter is saved once; the Scripts tab says once that the
  desk cannot be reached.
- **Smaller.** The Accounts window's Refresh keeps the keyboard focus; with Pro metrics off the order book's head closes
  up; the X-Ray dossier's Mirror and Fade buttons stand clear of the entry price; the ABS badge stands clear of the
  price; four cut texts carry a tooltip; the site's hero buttons wrap onto a second row at 640 to 1023 px.

### Polish

- **Control heights.** Every button, field, segmented control, list control and clicked chip has a height from one scale
  (32 px, 30 in compact density, 24 px and 20 px); tick-boxes, switches and small segments are 24 px rows and the
  chart's scale-bar buttons 28 x 24 px. On the classic page at 1366x768 the controls have two heights (24 and 32 px)
  where they had five.
- **One list control.** A button that opens a themed list with a menu's keys replaces the browser's own select in 15
  places.
- **Top bar.** 6 px between the islands and 10 px at its edges; the PAPER / LIVE group, the account button, CANCEL ALL,
  FLATTEN ALL and the icon buttons are one height (32 px); a confirm button is as wide as its question from the first
  click.
- **Dialogs.** The veil of every dialog is 80 % of the look's scrim colour; behind it CANCEL ALL and FLATTEN ALL are two
  openings of their own size with their rings drawn inside.
- **Setup -> Account & Mode** has one card for getting in: the Connect Wallet wizard's button, with the browser wallet
  and the pasted public address folded under "Without the wizard: a browser wallet or a public address"; the fold is
  open where no wallet can be reached (the sandbox).
- **The sandbox** says it is a sandbox in the chip in the top bar and on at most one simulated figure of a screen; a
  pop-out carries the same small SANDBOX chip.
- **Chart and panels.** The ORDERFLOW chart says where the recording starts on its info line ("recorded from 04:18");
  Market Pulse's trace is the quiet grey with only the last value bright; the Alerts hint about the price field is the
  button's tooltip; a banner under the top bar is 25 px high, 33 px with its button; Open in TV is a disabled button,
  with the reason in its tooltip, where the selected market has no TradingView chart.
- **Words.** A FILL line is white on a sell too, the word BUY or SELL of a log line carries the side colour, the X-Ray
  footer reads "Using 120 of 200 a minute, 0 waiting, 28 read, 0 rate-limited", and the note that this desk runs in a
  browser tab is one neutral sentence in Setup's Workspace tab.

### Known limits

- **Copying: followers.** At most 2 followers copy at once (three desks in one process, a leader and 2 followers; each
  desk holds 3 of the 10 WebSockets Hyperliquid allows an IP address). A copy with more followers switched on is refused
  at Start copying.
- **Copying: opens.** A copied open that is refused with HTTP 429 is not tried again; its log line says so.
- **Fills of a proposal** are attributed by the task of the session (engine ids restart at every start) and, for a limit
  order, by its client order id. After a restart the history, the fill totals and the shadow prices of finished
  proposals are kept, but new fills of an old proposal are not attributed, a markout that arrives after the desk stopped
  is lost, and a shadow horizon that fell due while the desk was off stays a dash.
- **Agent Scorecard.** A close by your hand, a rule or another agent is not valued (it is counted as "Closed
  elsewhere"), and the scorecard holds the last 300 finished proposals.
- **Pop-out windows** show no proposal notice and do not hear `Ctrl+Alt+O` / `Ctrl+Alt+I`; the notice and the keys
  belong to the desk page.
- **The chart library's axis font** is not themable.
- **Expired orders.** Hyperliquid does not document the words of its refusal of an expired order. The acceptance
  run saw one: a cancel signed with an expiry in the past was answered HTTP 200 with `Action already expired` and counted
  5 requests against the address. The desk takes a refusal that says "expire" or "stale" (and not "agent" or "wallet")
  for it; one worded otherwise is still refused by the exchange, and only the desk's own explanation and the count toward
  switching the expiry off are missed. Whether that extra cost is counted for each order of a batch or once was not
  tried.
- **A LIVE start is a heavy minute.** With an account, the first minute of a LIVE desk used about 1,030 of the 1,200
  request weight Hyperliquid allows an IP address (a PAPER start: at most 300), and the desk's own count passed 1,200
  once in the acceptance run with no HTTP 429. The count holds back only the reads that can wait (open orders of
  every dex, fee tier, history, Top traders); an order, a cancel and what they need are never held.
- **Top traders: a shared allowance.** Hyperliquid lets one IP address hold 10 unique users across user streams, shared
  with the person's other programs, which the desk cannot see. It counts its own accounts and by default keeps three
  places free (one place only at a `live_max` of 5 to 8, a choice it warns about); if the others hold more, a refused
  subscription turns every live stream off for at least 10 minutes. At a `live_max` of 5 to 8, two desks that start
  within the same 50 ms can reach 11 for that instant; at the default the three free places cover it.
- **Top traders: the file.** The ranking comes from a file Hyperliquid does not document and may change; Top traders
  then shows "no data" and nothing else is affected.
- **The parallel start** was measured on two machines: the 0.78 s median is five starts on one Linux machine under other
  jobs' load, and five starts of the final build on one Windows machine gave a median of 1.09 s (1.04 to 1.26 s) for the
  prices and 1.86 s for the first live tick. A program that reads the market list over the API in the first second of a
  start sees the markets read so far (the main dex first).
- **Exit chase on stale data.** An exit chase started on a market whose data is already stale is not told it is paused
  and quotes from the old book. A chase that exists when the market goes stale is paused, and a new entry needs live
  data.
- **An entry's stop covers what that entry still owns.** Two entries on one market that fire on the same reading in
  opposite directions net against each other; the position that is left can have no stop, the positions table shows it
  and the log says "closed meanwhile: no stop needed".
- **The position row.** From three open positions there is no button that opens every position at once; a panel resized
  across the width at which the actions move (about 810 and 1050 px) draws its rows again, which closes an open `More`
  or `Protect` popover.
- **Symbols.** A few symbols are not in the shipped fonts (arrows, box and block signs, stars and some mathematical
  signs); they are drawn in the system's own font. On Linux every one was checked and none is an empty box; Windows and
  macOS were not.
- **A desk of another account running in the background** starts its recorder at the size it had until that desk is
  restarted; the desk on screen takes a new size at once.
- **Platforms.** The first start was walked on Linux and, with the final build, on Windows. Not walked: macOS, the desk's own
  window (WebView2, WebKit), and, with a real wallet, the wallet steps past the address field, the Connected step with
  its Go LIVE button and the LIVE check that follows it (the last two are covered by browser tests on the simulated
  core). The macOS steps in the documents are not verified on a Mac, and the blue "Windows protected your PC" screen was
  not reproduced.
- **On screen, minor.** A few cut texts have no tooltip; the Analytics calendar shows the day numbers of neighbouring
  months; the classic page's order entry scrolls at 1280x720; the chart tool line scrolls sideways at 1366 px; a panel
  shown alone on a wide screen stretches its controls across the pane; the chart scale bar's row mode has four buttons
  that do not fit the gutter at 24 px and stay 13 px wide; the word FILLS of the X-Ray tape stands left of its x1 values
  in the SCALPER workspace; the `Protection` head of the ticket's form stands half faded under a task's card at 1280x720
  with one task; a workspace ticket at 1920x1080 has about 170 px of empty panel between the last form row and a task
  card, where the tasks stand at the foot on purpose.

### The site and the documents

- **The README is a short page now.** 106 lines: what KERF is, download, check it in 30 seconds, install without the browser
  warning, start, the first 5 minutes, going LIVE safely, Connect your AI, fees and trust, links and the licence. What it held
  besides moved to `docs/` word for word, one file for each subject (`docs/README.md` is the index): overview, getting
  started, commands, hotkeys, workspaces, features, safety and recovery, fees, trust model, the automation API, build, tests,
  layout, verification, releasing and themes. A script checked that every block of the old README is in the new README or in
  `docs/`, or is named as an edit, and that every relative link of the README, `docs/`, `SECURITY.md` and
  `CONTRIBUTING.md` resolves.
- **The texts say what the code now does.** README, `SECURITY.md` and the documents say that an agent can only propose
  and a person confirms on the desk's own page. They give the start rule of PAPER (mainnet market data), the first start
  (no dialog, BTC, CLEAN), the door to LIVE, the one `Turn on`, the 69 hotkeys, the eleven MCP tools, the recording
  size, the latency thresholds, the tape's grouping, themes, share mode and layout files, the position row, the Pro
  switch, the Execution Log's views, the LIVE check as a step of the wizard, the shipped fonts, Top traders and its
  host, what `SIGHUP` does with each key of `kerf.toml` (one table in `docs/commands.md`), and the connections a desk
  holds (3 WebSockets and at most 4 idle HTTP ones). `SECURITY.md` describes the proposal queue, the theme file and a
  layouts file as untrusted input, says that the binaries are not code-signed and what that means, and has the download
  names of this release.
- **`docs/api-spec.md`, `docs/extensions.md`, `docs/openapi.yaml`.** The new routes and fields (proposals, the Agent
  Scorecard in `GET /api/ext/v1/scorecard`, theme, record size, `pac`, the session id of MCP, strategy `mode`, candle
  history, the tape's grouping key, Top traders in 3.31 and in the network surface of section 7, the themes and layouts an
  agent proposes in 3.32), the kill-switch hold, `expiresAfter` (with Hyperliquid's own sentence on what a stale one
  costs), the `live_max` setting of Top traders' live streams with the table of streams and places left for other
  programs, and an "Upgrading from 1.2.2" section.
- **`docs/trust-model.md`, `docs/themes.md`, `docs/testing.md`, `THIRD_PARTY_NOTICES.md`.** The trust model names
  `stats-data.hyperliquid.xyz` as a second opt-in host, with its gate and what is sent to it. The themes page says what an
  agent's proposal may and may not do. The testing page has a section on the tests that measure time (`KERF_TIMED_TESTS`,
  `KERF_TEST_FUSE_SCALE`). The notices carry Inter and JetBrains Mono with the SIL Open Font License 1.1.
- **`kerf.example.toml`:** `expires_after_s`, `top_traders` (with its live streams), `[recording]` and the PAPER start rule.
- **`CONTRIBUTING.md`** says that a commit that changes only the site carries `[skip actions]`, never `[skip ci]`.
- **The site.** The Docs page has the eleven MCP tools, `--allow-top-traders` in its `kerf run` table, the session step,
  the proposal files, the guide's new "Agent proposals" entry, the 69 hotkeys with the two proposal keys and `Alt+V`,
  the start rule of PAPER in the CLI data, the first start without a dialog and the wizard that stays on Connected in
  the Quick start; the home page's MCP card says that an agent can propose and that you confirm, and two cards, "Agent
  Proposals & Scorecard" and "Themes & Share Mode", join the list; the release status says that this release has not had
  its run with real orders yet.

### Tests

- Rust, `cargo test --workspace --locked`: 2,450 tests pass (9 ignored). UI: 4,267 tests in 391
  files, and the frame-rate threshold apart in `npm run test:perf`. Website: 109.
  Tests that fail without the fixes above, by file:

- **Agent Proposals and the scorecard.** On the local exchange: `mock_proposals_tests` (nothing is sent with every switch on
  until the page confirms; the MCP, automation-API and webhook tokens get 401 on every route; the order at the exchange equals
  the hand-sent one for each method; expiry; LIVE with auto-confirm on stays pending), `mock_scorecard_tests`,
  `mock_script_proposals_tests`. In the core: `core_proposals_tests` (including a scan of the sources that face an agent or a
  hook for the names of the requests that decide a proposal), `agent_scorecard_tests`, `core_proposals_script_tests`; in
  `mcp_tools`, the test that fixes the list of the tools and the requests they may send. In the page: `v123-proposals`,
  `v123-agent-scorecard`, `v123-connect-ai`, with browser tests beside each.
- **The core fixes.** `core_feed_tests` (a desk on the local exchange that never serves `assetCtxs` is not stale and can
  place an order), `mock_expiry_tests`, `mock_margin_tests`, `mock_copy_tests` (the copied close refused with HTTP 429;
  ten accounts copying hold a bounded number of sockets), `mock_sockets_tests` (a burst of reads leaves only a few idle
  connections behind), `core_start_market_tests` (BTC first, then the list), `core_v123_start_tests` (no WARN for a
  market still loading), `core_numbers` (zero and missing numbers, table-driven), `mock_carry_leverage_tests`, and
  `the_help_starts_with_how_to_start` in `app.rs` (the way to start comes before the commands, four commands are left
  out of the list and named in its foot).
- **The page.** `v123-theme-*` and `theme_tests` (every value of the theme file; the six palette files and their primary
  colours), `v123-tape-group`, `v123-record-size`, `v123-chart-states-*`, `v123-rtt-*`, `v123-wide-fonts` (with the
  shipped fonts, and it asserts that exactly the two Latin files were fetched), `v123-fix-*` (keyboard, kill switches in
  pop-outs, the REC chip, the accounts focus), `v123-first-run` (a first start without a dialog, on CLEAN, never over a
  saved workspace; BTC first; the market search; the first-order line), `v123-first-screen-words` (a hover explanation
  for every term of the first screen), `v123-share-*` and `v123-layout-file` (share mode, the labels of own levels, the
  layouts file), `v123-focus-ring`, `v123-design-rows`, `v123-action-once` (three clicks in one tick send one request,
  which fails on a button without the lock), `v123-chart-edge-tags` (no tag meets the legend, the credit or another tag,
  at three window sizes in three workspaces with the Pro metrics on and off), `v123-no-tiny-text`, `v123-no-raw-colors`,
  `v123-type-roles` (a text size outside the six roles), `v123-no-native-select`, `v123-no-raw-checkbox` and
  `v123-no-raw-switch` (the guards on the source), and a visual gate (`npm test` / `npm run visual`) that walks the four
  workspaces, every bottom tab, Setup and the main dialogs and fails on a new overflow, cut text, overlap, covered
  CANCEL ALL / FLATTEN ALL or console error.
- **Fonts, controls and the screens.** `v123-fonts-shipped`, `v123-fonts-ready` and `v123-type-scale` (the shipped
  files, the wait for them, the scale as numbers); `v123-control-scale` (measures the real page, at two sizes and in
  compact density: no control, tick-box or switch under 24 px, no row of mixed heights), `v123-check` (every dialog and
  bar that holds a tick-box: the rows are 24 px, the dialog is whole, the row takes a click on its words),
  `v123-control-classes`, `v123-select`, `v123-setup-entry-card`; `v123-position-row` (a close on every row at four
  sizes in four workspaces, one line per position from three), `v123-task-box` and `v123-task-box-steady` (the ticket's
  button and Size field whole in frames of 240 to 340 px with no task, one and four, the fold rule over three workspaces
  and six window sizes, and a row of tasks that does not flip while the window is resized in steps of 2 px), `v123-pro`
  (the fresh and the used folder), `v123-log-view`, `v123-live-step` (nothing is sent before the two ticks and the
  word), `v123-empty-states`, `v123-focus-busy`, `v123-start-note`, `v123-clean-up`, `v123-chart-layers` and
  `v123-docs-position-row` (the docs say the new row).
- **Agents' looks.** `core_proposals_look_tests` (a look waits, writes nothing and is never applied by PAPER auto-confirm;
  the refusal is the theme validator's own), `mcp_look_tests` (fourteen hostile calls make nothing; the MCP token and
  another origin are refused on apply), the layout cases shared by the core and the page (`layout_proposal_cases.json`),
  `v123-look-proposals` and its browser test.
- **Top traders.** In `hl-core`: the host's gate, the streaming reader (3,000 damaged copies of a real sample of the
  file never panic) and the `userFills` watch; in `hl-engines`: the budget arithmetic (simulated for 10 minutes, never
  more than 20 reads, 40 weight, in any minute; period 60 s at 20 traders and 150 s at 50), the kinds of change and the
  one story from two sources; in `kerf`: `mock_top_traders_tests` (zero requests while off, the budget, a damaged file,
  a conditional request), `mock_top_live_tests` (real sockets to the mock; a flood of ten thousand fills waits behind
  CANCEL ALL and the drops are counted) and `ip_slots` (the allowance of streamed accounts and connections). The setting
  `live_max`: the streams and the places left for others are tested over every value from 0 to 8 and 0 to 3 desks (the
  exact warning, never fewer than three places left at the default, never a negative room), the default of 4 for a new
  desk and an older file, and a value that is not a whole number from 0 to 8 is refused by the route with HTTP 400.
- **The start and `SIGHUP`.** `discovery` (hl-core: the parts in any order make the sequential list),
  `core_discovery_tests`, `mock_discovery_tests` (the same list and the same weight as the sequential read, no more
  dexes at once than the cap, a dex that fails does not hold the rest) and `api_reload` (what a reload takes up and
  names, a gone terminal, a file that cannot be read; every setting of the default config, changed alone in a file, is
  named or taken up and none is left out; the two switches that open an outside host are taken up when a file turns them
  off and never when it turns them on).
- **The fuzzers.** The bracket's fault fuzzer: its two seeds are tests (`fuzz_tests`), with the mechanisms in `bracket`
  tests, and 30,000 episodes of it, 30,000 new ones and the clean-network fuzzer run without a violation. The core
  fuzzer counts fills exactly (a paper position is a decimal, its journal a float) and knows a spot exit chase on stale
  data from an entry, and the entry fuzzer owes a stop only for what an entry still owns; these three are changes of the
  fuzzers' own checks, and the product is unchanged by them. Long runs on the final binary: 300 seeds of 60,000 steps of
  the core, 60 seeds of 20,000 of the entries and of the funding, no violation. New variables split a long run:
  `FUZZ_FIRST_EPISODE`, `KERF_FUZZ_FIRST` and `KERF_FUZZ_SEED`.
- **Tests that measure time.** The tests that compare a time with a constant (CANCEL ALL behind 40,000 queued book
  updates, the chart's frame rate, the palette, the recorder's 10,000 trades a second) hold their stated numbers on the
  Linux gate machine (`KERF_TIMED_TESTS=1`) and, anywhere else, judge against a probe of how slow the machine is just
  now; the CANCEL ALL test counts, on every machine, that the request queued behind the flood finds no market data
  handled. `KERF_TEST_FUSE_SCALE` moves every fuse of the workspace. The browser driver of the tests gives every call a
  limit, so a stalled or killed browser ends a run instead of hanging it (`browser-driver`); the website's `npm test`
  runs four files at a time with a limit of five minutes for any test. `docs/testing.md` has the rules.
- **Open descriptors.** On Linux, with the usual limit of 1,024 open files and 12 test threads, the library tests of
  `kerf` peak at 480 to 510 open descriptors and the copy tests at 530 to 600, and the copy tests passed 20 runs in a
  row under extra load. A test that checks the stagger of copies now compares each copy with its due time instead of a
  gap that a loaded machine stretches.
- **The UI audit.** A walk of the page on the simulated core (2,020 scenes, four window sizes) sorts what it
  meets by severity; the final gate's run walked every scene and has no P0 and no P1 (P2: six texts cut with an ellipsis).
- **The site.** `website/tests` pin the 69 hotkeys (the Docs page counts the catalogue), the eleven MCP tools in the Docs data
  and in the sandbox's simulator, and the words of the MCP card.

## 1.2.2 - 2026-12-09

**Acceptance run: passed.** The acceptance run of this version with real orders on Hyperliquid
Mainnet (2026-12-09, 21:44 to 21:49 UTC, the minimum sizes of $11 to $12 an order) passed in
every part, on the fourth build of the day (a local build, SHA-256 `017bc991...c2cb3c`; the
binaries of a release are built by the release workflow from the same sources and have hashes
of their own).

What passed, by the desk's answers and the exchange's own records:

- An agent key nobody approved was refused LIVE, and the account's own key was accepted in its
  place.
- A 0.0079 ETH position (filled at 1506.0) was closed by a `chase_exit` intent. The `exits` it
  reports (1 fill, 0.0079 at 1505.8) are the fill the exchange lists.
- A Cash & Carry of 0.0073 UETH against the ETH perp under the Funding Guard. The preview
  counted the perp margin at 4x ($2.75 for a leg of $10.99) and said the leverage was the
  account's, read from Hyperliquid; 4x is what the exchange names for the account. Of the 139
  states the desk pushed while the legs were going on, 135 carried a funding reading and none a
  running window; the window started when both legs were on. The run does not wait for the 15
  minutes of a LIVE window: the pair was closed with FLATTEN ALL and the spot sold back (0.0073
  at 1505.2). The guard's own exit at the end of its window was run in PAPER on the same build:
  a 90 s window closed the pair 91.5 s after both legs were on, in the words "for 1 min 30 s".
- A ladder of two GTC limits 20 to 25 % below the market went out as one request. The journal's
  line says `Gtc`, the exchange held both as `Gtc`, and CANCEL ALL removed them unfilled.
- The emergency drill. A 0.0079 ETH long was opened on purpose (filled at 1503.9) and its desk
  left running, the way a run that died leaves it. The emergency command started a desk of its
  own, pressed FLATTEN ALL, and the position was closed (at 1503.4).
- The cost, by the exchange's fills: 8 fills, $0.0279 of fees and -$0.0082 of closed P&L,
  $0.0361 in all. At the end the account held no open order and no perp position. On the spot
  it holds 0.000094201 UETH, under the market's lot of 0.0001 (0.00009712 was there before the
  run, left by the day's earlier run): it cannot be sold, and it is an asset on the account,
  not a loss.
- The run has one account, so it does not reach copy trading: the fix of the third section
  below is checked by tests on the local exchange.

Three runs earlier the same day came before it; what they found is fixed below, each fix with a
regression test that failed before it. The first (the build `255e87a1...c0b8bc`) failed its
trading tests and its emergency drill: the desk paused its bots over the session's own order
and gave no reason, and FLATTEN ALL answered as taken while a 0.0083 ETH position was open,
which was closed by hand after 5 min 22 s (that run cost $0.017). The second (the build
`1007f6eb...3b84f6`) passed every part but the carry: the desk refused USOL against the SOL
perp, as it should with the spot more than 5 % away from the perp, and when the carry was
repeated on UETH the run's own funds check stopped it before any order and found the third
defect. The third (the build `f8818a23...26df0a`, 16:04 to 16:09 UTC) passed in every part
for $0.0473; the defect in copy trading was fixed after it, and the run was made again on the
build with that fix.

Beside those fixes, this version fixes the seven defects found by the live run of v1.2.1
(2026-12-08), each with a regression test that failed before its fix. The desk and the browser
demo get a way to report a bug that needs no backend and sends no telemetry: a GitHub Issue
Form, a "Report bug" link that fills it in, and "Copy diagnostics" over a wider sanitizer. A
chart's box can no longer take its panel down with React error #185, as the published demo's
Smart Maker & Ladder tab did. Four things are brought in line with Hyperliquid's documentation
(the second section below). After the first full pass of the acceptance run one more defect was
fixed, in copy trading (the third section below): v1.2.1 has it too, and the acceptance run
described above was made on the build with that fix. No strategy and no engine is changed otherwise; of the order paths,
FLATTEN ALL's closing run, the start of a LIVE session, the reading of a refused batch's answer
and a follower's copied close are, as described below.

### Fixes from the acceptance run of 2026-12-09

- **FLATTEN ALL pressed before the account is read closes what the first answer shows, and its
  answer says what it found.** FLATTEN ALL closes what Hyperliquid shows on the account
  (`clearinghouseState` of every dex), whoever opened it and whenever: that was so before and is
  unchanged. But a desk that has just gone LIVE has not read the account yet. Pressed in that
  moment, the first closing round saw no position, the next looks came 1.2 s and 5 s later
  whatever had arrived in between, and the answer to the press named only what was cancelled
  (`engines: 0, orders: 0`), which read as a success. Now:
  - the first account answer that arrives after the press is acted on at once, not at the next
    scheduled look (on the local exchange, with the account read held back at the press, the
    position is closed within 4 s of the press; the old code closed it 5.1 s after);
  - from the press on, an account that has not answered is asked for again every 2 s;
  - the answer to the press waits, 4 s at most, for the account to be read after the press and
    says what the run found. `state` is `closing` (with `closes`: every position a reduce-only
    close went out for), `flat` (read after the press, nothing there), `positions_open`, or
    `unverified`: Hyperliquid has not answered, so the positions are unknown, not closed.
    `unverified` is never shown as a success: the page's message is red and says so, and the
    automation API answers `503 account_unread`, with the same fields under `data`, from
    `POST /emergency/flatten-all` and from a `flatten_all` signal;
  - `GET /api/ext/v1/state` carries the run as `flatten`.
- **A LIVE desk's start-up check waits for the account and does not count the session's own
  orders, and a pause always says why.** The start-up check looks at what the account already
  held when the desk went LIVE (positions, resting orders, exchange stops) and, if there is
  anything, puts the automation API on PAUSE BOTS until someone has compared and resumed. It ran
  on a timer, three seconds after the switch, on whatever had been read by then, and it counted
  every resting order. A bot that sent an intent inside those three seconds had its own order
  counted as a find: the desk paused the bots, pulled the order, and said nowhere why. That is
  what stopped the run's first test (found in the code and reproduced by a test; the desk's own
  log of the run was not kept). Now the check is made when the account's positions on every dex
  and its open orders have actually been read, asks again while they have not, and does not
  count an order this session placed. Until it is made, an intent or a task that opens something
  answers `503 starting_up`; closes, cancels and FLATTEN ALL are never held. PAUSE BOTS always
  carries its reason, as `pause: {reason, text, since_ms}` with `reason` one of `requested`,
  `startup_check`, `kill_switch` or `agent_gone`: in the answers of `POST /pause` and
  `GET /intents`, in `bots.pause` of `GET /state`, in the `bots` event, at the end of the
  `message` of every `409 bots_paused`, in the `reason` of each intent it holds, in the alert,
  and on the page beside RESUME BOTS. `GET /intents` and `GET /state` carry the check itself as
  `startup`.
- **The recorder does not cut a late feed into frames of one record.** A frame of a `.kl2` file
  is closed a second after it was begun, and "begun" was read from the exchange's time of its
  first record against the local clock. With the feed more than a second behind the clock every
  record became a frame of its own, and a burst of more than 32 records at once overflowed the
  writer's queue: the rest of the burst was counted as `dropped` and lost. A frame is closed a
  second after its first record arrived now. No check of this version had counted a dropped
  record; this was found in the code while the two recorders' files were being compared.
- **A Cash & Carry counts the margin of its perp leg at the account's own leverage, read from
  Hyperliquid.** The desk read the account's leverage on a market (`activeAssetData`) only when
  the market was selected in the asset header, and after its own `updateLeverage`. A carry
  asked for neither: until one of them its preview and the check at START counted the short's
  margin at the ticket's default (10x, or the market's maximum when that is lower). The
  acceptance run's own funds check met it before the carry test sent anything: the account's
  leverage for ETH was 4x, a carry of UETH took $13.66 ($10.93 for the spot leg and $2.73 of
  margin) against the $12.27 the account held, short by $1.40, and the desk's preview, counting
  10x, called the funds enough. Started from the page, such a carry buys the spot, has the
  short refused by the exchange for margin, sells the spot back and ends REVERTED: no naked
  leg, but the fees and the spread of a round trip are paid for nothing (on the local exchange,
  $0.05 on a $100 leg). Now:
  - the preview and START of a carry ask for the account's leverage on the perp themselves, and
    again once the reading is a minute old (every 3 s at most while no answer comes);
  - LIVE, the margin is counted at a leverage Hyperliquid named in the last two minutes and at
    nothing else. Until there is one the preview answers `"leverage": null`,
    `"perp_margin_usd": null`, `"leverage_source": "unread"`, `"funds_ok": false` and a
    `reason` that says so (or why the read failed), and `POST /api/pairs/start` refuses the carry
    with the same sentence; nothing is sent;
  - the preview says whose leverage it is: `"leverage_source": "account"` and a line under the
    balances, "leverage 4x: the account's, read from Hyperliquid". PAPER counts the paper
    session's leverage as before (`"paper"`).

  What stays possible is a leverage lowered on Hyperliquid within the two minutes the desk
  trusts its reading: the refused hedge still ends in the same REVERTED, and a test holds that
  path with the exchange's own margin rule. The margin estimates of single-leg orders (the
  ticket, Smart Maker, `$ Risk Sizing`, signals of the automation API) are not changed in this
  version: on a market whose leverage the desk has not read they still count the default.

### Checked against Hyperliquid's documentation (2026-12-09)

The code was read against Hyperliquid's documentation as it stood on 2026-12-09 (rate limits,
error responses, optimizing latency). Four things are changed in this version, and the comments
of the code are corrected beside them (the last item); the rest of that list is planned for
1.2.3 and is not in this build.

- **FLATTEN ALL and the request limit of the IP address.** The REST budget is 1200 of weight a
  minute per IP address, shared by every program behind the address: the desk, a second desk,
  `kerf record`, a script that polls `/info`. The drill of 2026-12-09 ran into it: the runner's
  own polling got HTTP 429 two seconds after the press. Two things follow.
  - A read of the positions that is refused with HTTP 429 leaves that dex unread: the desk does
    not take "no answer" for "no position". With the fixes above the run asks again every 2 s
    from the press, closes what the first answer shows, and ends as `unverified` after 20 s
    without one. A test now presses FLATTEN ALL on a desk whose every read of the positions gets
    HTTP 429: the answer is `unverified`, the run stays open, and the position is closed when
    the exchange answers.
  - A close that is itself refused with HTTP 429 never reached the book. Before, such a refusal
    spent one of the run's two or three closing rounds like a close the book did not fill, and
    the run could end within seconds with "RESIDUAL POSITION REMAINS ... the book did not take
    it", not one order having reached the exchange. Now the round is given back, one close per
    market is kept on its way (the rate guard spaces them 1 to 10 s apart while the exchange
    pushes back), and no verdict is passed on a close that is still held. This lasts for 60 s
    after the press; a run that runs out of that time says its closes were refused, not that
    the book did not take them. The first refusal raises a critical alert that says what stops
    the close, and the answer to the press, `flatten.running` and `flatten.last` carry the count
    as `refused_429`.
- **One error for a whole batch is every order's answer.** Hyperliquid answers a batch it
  refuses at pre-validation (an order too far from the reference price, some tick checks) with
  one error for the whole payload, where it otherwise gives one status per order. The desk read
  the statuses by position: the first order of such a batch got the exchange's reason and every
  other one "unexpected status: None". One error for a batch of several orders or cancels is
  given to each of them now. Only an error is repeated: one "resting" or "filled" names one
  order and is never handed to a second.
- **At most 3 desks run at once, where it was 8.** Each desk holds three WebSocket connections
  for as long as it runs, and Hyperliquid allows an IP address 10: eight desks would have asked
  for 24. Three desks hold 9, which leaves one for `kerf record` or another tool. The refusal of
  a fourth desk, the DESKS tab (a line under Start in background, and the count's tooltip) and
  `GET /api/desks` (`max_desks_why`) say so. For the Multi-Account Desk this means the leader
  and 2 followers copy at a time: the settings still list up to 7 followers, and a copy with
  more than 2 switched on is refused at Start copying with the number of desks it needs. Shared
  connections, which lift this again, are planned for 1.2.3.
- **A Unified Account or Portfolio Margin account is told it has no mempool priority.**
  Hyperliquid's documentation says mempool prioritization works only for accounts in Standard
  mode and that latency-sensitive users should not use the two. The account menu in the header
  and the account's card in Setup say so for an account set to either. Words only: nothing in
  the trading changes, and an account that never chose a mode is not told anything (the
  documentation does not say where it stands).
- **Comments only: the 1200 a minute is the IP address's.** Comments in the core called it
  "the address's", which in this code reads as the account's. They say "the IP address's" now,
  and the one on the open-orders re-sync says why it matters: a second account does not bring a
  second budget.

### Copy trading: a follower left holding what its leader had closed

- **A follower's close is no longer cut to a late account snapshot.** A follower desk cut the
  closing part of a copied order to the position of its last account snapshot
  (`clearinghouseState`, read after every fill and every 5 s). The snapshot is behind the
  account for a moment after each of the follower's own fills, and for as long as the read is
  refused (HTTP 429: every desk is behind the same IP address). A close of the leader that
  reached the follower in that moment was skipped as "nothing to reduce", or dropped as "under
  $10 and not the whole position", and was not sent again: the follower kept a position, or a
  part of one, that its leader had closed. v1.2.1 has the same defect. Now:
  - the desk takes the position after each of its own fills from the fill itself (Hyperliquid
    stamps a fill with the position it started from), until a snapshot taken after that fill is
    in. A snapshot stamped less than 2 s after the fill that shows another position is not
    believed yet: a node that has not caught up with the fill answers so;
  - a copied order that is on its way counts: what a close already sent is about to take off is
    not closed a second time, and the position is not taken as settled until the order's fills
    have reached the desk (3 s after the exchange's answer at the latest);
  - the closing size the desk cannot send while the position is not settled, or while its market
    data is stale, is kept and sent as soon as it can be: reduce-only and never more than the
    desk then holds, as before. While a close is kept the account is read every second. After a
    minute the desk gives up and raises a critical alert that names the size. What is kept does
    not survive a restart of the desk.
- **A follower that still holds after its leader went flat is raised.** The copier's watch
  already raised a follower that stood on the other side of the market from its leader. It also
  raises one that still holds a position 15 s after its leader went flat on the market (`GROUP
  DIRECTION DESYNC: follower ... is still LONG ... while the leader is flat`): the DESKS tab
  lists it with the Align button, and both desks get the line. Nothing closes it by itself.
- **Not fixed yet: a close the exchange refuses with HTTP 429.** A copied close that reaches
  Hyperliquid and is refused with HTTP 429 is not sent again yet. 15 s after the leader is flat,
  the GROUP DIRECTION DESYNC line shows the follower that still holds the position, and Align
  closes it. Sending such a close again comes in the next release.
- Found by this version's own tests on the Windows runner of CI, where a copy test timed out
  waiting for a follower to be flat in two runs of two (a different test each time). It was not
  seen with real accounts: copy trading has not been run with real accounts.

### Fixes from the live run

- **REC records every update of the book.** The desk's recorder (REC, `/api/l2/record/start`)
  wrote the book once, when the recording began, and then trades only: 148 s of BTC held one
  book. The core's handler of a book update never handed it to the recorder. It records every
  update of the book the desk shows now (the `l2` book stream with every `bbo` laid over it), as
  `kerf record` does. Checked by content on a build of this version, on public mainnet data with no
  account and no order (2026-12-09): three minutes of BTC through REC and through `kerf record`
  at the same time, with Hyperliquid's own stream taken on a third connection as the witness.
  Neither file counts a dropped record. In the 170.6 s both files cover, their 1,543 trades are
  the same by trade id (none in one file only, none twice). Of the book records, 2,192 are the
  same in both files by time and content; 20 of REC's 2,212 and 21 of `kerf record`'s 2,213 are
  not. 19 on each side are the same book under the time of the neighbouring block (about 50 to
  70 ms away); the other 1 and 2 are a book the other file does not hold, one block aside. What
  differs is the exchange's own time in the message, not the time of arrival, and it is not the
  recorder's doing. `api.hyperliquid.xyz` answers from four addresses, and they do not stamp
  alike: a change of the best prices can carry one block's time on one address and the next
  block's on another. Measured the same day with a plain connection held to each address and no
  KERF in between: the two addresses the recorders were on differed from each other exactly as
  the two files did (2,193 of 2,228 book records the same, 35 on each side not), and each file
  was, record for record, the stream of its own address (2,228 of 2,228). Against the witness
  each file holds every trade id of the stream and no other (1,558 and 1,552 in their windows),
  and every book message of the stream left its book in the file. A `trades` subscription
  begins with the exchange's 30 or so latest prints, which are older than the recording and part
  of its count (1,604 and 1,614 trades in the whole files). The comparison of the two files was
  made again on a later build (the 3,527 trades of the 170.5 s both files cover the same by
  trade id, 2,212 of REC's 2,280 book records the same in both files, 49 of the other 68 the
  same book under another time and 19 a book the other file does not hold) and on the final
  build: the 1,966 trades of the 161.3 s both files cover are the same by trade id, all 2,181
  book records are the same in both files by time and content, and neither file counts a
  dropped record.
- **Two charts with the overlays on no longer take the chart panel down.** Switching to two
  charts with the five overlays on failed the panel three times of three, in the desk and in
  `/demo` with its "wow" start (the overlays are on there by default). The chart library calls
  back in the middle of the overlay layer's layout, and a chart that has no candle yet handed the
  layer an empty list between two of its reads. `chartOverlayLayer.layout` takes the candles, the
  timeframe and the Ghost quote once, at its start, and lays the whole frame out on those.
- **A `chase_exit` intent counts its fills.** The intent's `exits` stayed at zero although the
  exit had filled. A Chase Exit's fills are the intent's exits now (`exits.fills`, `exits.sz`,
  `exits.avg_px`) and are in its `filled_usd`, `avg_px` and `fees` like any fill of an intent;
  its `fill` events carry `"exit": true`.
- **`live_ready` is false for an account whose agent Hyperliquid has not approved.** A saved
  account with an agent key the exchange does not list said `agent_approved: false` next to
  `live_ready: true` and no blocker. The desk now says `live_ready: false` and names the reason
  in `live_blockers` and `mode_reason`: "the agent wallet is not approved on Hyperliquid yet
  (approve it in Setup, step 2, then Check status)". Setup shows the line under step 2 (Trade-Only
  Agent) with what to do, the palette's Go LIVE says it, and `/api/session` and `/api/live/unlock`
  with `go_live` refuse the switch to LIVE with the same words instead of going LIVE on an agent
  whose orders the exchange would refuse. An approval the exchange has not answered about blocks
  nothing; a switch of the account reads it once (5 s at most) before it answers.
- **Funding Guard counts its window from the moment both legs are on, and names it exactly.**
  The window ran from the first funding reading, while the legs were still being placed, and the
  reason of the exit said "for 2 min" for a 90 s window. Readings taken while the pair is opening
  start nothing now, and the reason says the window as it is set (`45 s`, `2 min`,
  `1 min 30 s`). The pair row's chip said `2m` for the same 90 s; it says `1.5m`.
- **The journal names the time in force a ladder was sent with.** The journal of a ladder of
  GTC limits said `Alo`: the line of a batch names the time in force the orders were sent with
  (`Gtc`, `Alo`, or both when a batch mixes them).
- **`read_ms` is how long the read took.** `read_ms` in the answer of `/api/markets/refresh` was
  the time of day the read ended at; it is how long the read took, in milliseconds.

### Found on the published demo

- **A chart's box can no longer take its panel down (React error #185).** On the published `/demo`
  of v1.2.1 the Smart Maker & Ladder tab failed at load three times with "Minified React error
  #185" (Maximum update depth exceeded), at 1366x768, 1280x720 and 800x600. All three stacks end in
  the box that tells a chart how tall it may be (`Fit` in `ChartDock.tsx`): it read its own height
  after every render and rendered again for each new one, before the paint, with no end when the
  height answers to the chart's. Forced (a box whose height goes back and forth by 8 px), v1.2.1
  fails with that very error at that very line. What sets it off in a visitor's browser was not
  found: 30 loads of 20 s, 546 window sizes, device scales from 0.9 to 1.75, visible and hidden
  scrollbars and a walk of the tab's controls never failed, on the published bundle or on this
  one, and the longest run of such renders seen was 6 against React's limit of 50. On the build of
  this release the load was repeated 90 times (30 at each of the three sizes, 20 s each) and the
  desk's own page was opened at four sizes: no panel failed, none was put up again, no box went
  unsettled. So this closes the way the tab failed, not a cause that was reproduced.
- **What changed.** The box takes at most four new heights before a paint. Past that the chart
  keeps the least of them, the box's observer has the next word a frame later, and one line with
  the heights goes to the console and into Copy diagnostics ("the room of a chart did not
  settle"), so that a report from the field names what the tests could not. A panel that still
  stops at an update loop is put up again once by itself, with a toast that says so and asks to
  check its fields. If it stops again inside a minute, its place is not left empty: the panel's
  card says it was restarted once and stopped again, and has a Restart panel button of its own.
  Any other failure leaves the card and its Try again as before. The header's stand-in with
  CANCEL ALL, FLATTEN ALL and QUIT is shown at once either way. The desk's page and the demo
  share this code.

### Report bug

- **A bug form instead of a blank issue.** `.github/ISSUE_TEMPLATE/bug_report.yml` is a GitHub
  Issue Form with five fields, each with its own id: `mode` (Browser demo, Paper, Testnet or
  Mainnet), `version` (the KERF version, the OS and the browser), `steps` and `expected`
  (required), and `diagnostics` (optional: the sanitized report, screenshots). Its head says not
  to paste keys, tokens, the `/?k=` sign-in link or wallet addresses. `config.yml` turns blank
  issues off and links to the private advisory for security reports.
- **Report bug.** In the Help dialog (the top bar's `?`), in Setup (Feeds & MCP, next to the
  diagnostics, and Account & Mode), in Ctrl+K, and on the strip above the browser demo. The top
  bar itself has no new control and is as wide as it was. The link is
  `https://github.com/kerfdesk/kerf/issues/new?template=bug_report.yml` with `mode` and `version`
  filled in, and it carries nothing else: no account, no error text, no report. GitHub fills an
  input from its id and leaves a dropdown alone (checked on the live form), so the mode is
  written inside `version` as well: `KERF 1.2.2 · Paper · Windows · Chrome 143`.
- **How it opens.** In the desk's own window the address goes over the window's IPC channel to
  the system browser, the way Docs and Releases do (the window refuses an outside navigation). In
  a browser tab it opens in a new tab with no opener; on the demo's strip it is a plain link
  (`target="_blank" rel="noopener noreferrer"`). Report bug makes no request of its own until it
  is pressed.
- **Copy diagnostics** is the existing "Copy sanitized diagnostics" of Setup and Ctrl+K, now also
  in the Help dialog and on the demo's strip. The page adds its own part under the desk's: the
  version, the mode (demo, paper or live), the size of the window, the user agent, the state of
  the WebSocket connection and the last ten errors and warnings of the page. In the demo the
  desk's part is the simulated desk's; it no longer counts fills and orders.

### The sanitizer, extended

- **What it cuts, out of every text of the report, error texts included:** an address (`0x` and
  40 hex digits; any `0x` run of 8 or more is shortened to `0x...`), any run of 64 or more hex
  digits with `0x` or without (a private key), the `k=` of any address (the `/?k=<secret>`
  sign-in link), a Bearer token, and what follows the name of a `*.token` or `*.secret` file (in
  any case of the name, quoted or not).
- **Amounts in an error's text are printed as `#`.** An error of the exchange can quote a
  balance, a size or an order id ("need $512.40, have $498.17"). A number after `$`, a number
  with a decimal part and a whole number of four or more digits become `#`; a status code or a
  short count stays. The report never held balances, positions, orders or the contents of a
  config, and now an error's text cannot bring one in either.
- **What a trace needs is not an amount.** The mask as first written took the column of a
  minified bundle's stack frame for one (`index-4821abcd.js:41:12873` became `:41:#`), and the
  port of the local desk and a version with it. Three things stay as they are: the line and the
  column after the name of a `.js`, `.mjs`, `.ts`, `.tsx` or `.rs` file (inside an address of
  such a file too), the port after `127.0.0.1` or `localhost`, and a version of exactly three
  numbers through dots (`1.2.2`). Everything else is masked as before: `$512.40`, `498.17`,
  `0.5`, a `12873` that is not a place in a file, the port of any other host, `1.2.3.4`, a
  number after `$` whatever follows it.
- **One set of rules, in the core and in the page.** The page cannot call the core's code in the
  demo, so the passes exist twice: `sanitize` and `mask_amounts` in the core, `sanitizeDiagnostics`
  and `maskAmounts` in the page (the desk's page and the demo share one file). Both are held to
  the same vectors, `crates/kerf/src/testdata/sanitize_vectors.json` and `amount_vectors.json`,
  so one cannot drift from the other. A client error is sanitized before it is cut to its
  300 characters, so a key the cut went through is not left as half a key.

### The site and the documents

- README: the three defects it listed under the 2026-12-08 run read "fixed in 1.2.2", the advice
  to record with `kerf record` until REC is fixed is gone, and Report bug, the Issue Form and
  what the report holds are described next to Copy sanitized diagnostics.
- `SECURITY.md` and `CONTRIBUTING.md` name the bug form and what must never be pasted into it.
- Sentences that said more than a test shows say what is checked: it is Report bug that "sends
  nothing by itself" (the desk talks to Hyperliquid's API all the time), every outgoing address
  of the engine "is checked against" the allow-list before it is used, and `/demo` makes no
  request "to a host other than the one that serves it".
- `docs/api-spec.md`, `docs/extensions.md` and `docs/openapi.yaml`: `live_ready` and the agent's
  line, `read_ms` as a duration, and the `exits` of a `chase_exit` intent.
- **The release archives carry `THIRD_PARTY_NOTICES.md`.** The notices of the bundled
  dependencies were in the repository and not in the archives a release publishes;
  `.github/workflows/release.yml` copies the file into each one, next to `LICENSE`.
- **The network lock is described as the allowlist it is.** README (Security) and the site: by
  default two hosts, `api.hyperliquid.xyz` and `api.hyperliquid-testnet.xyz`; the market-data
  hosts of Binance, Bybit, OKX and Coinbase only after you switch them on; News-to-Trade adds no
  host (your own program posts its headlines to the desk, which takes them only while the same
  switch is on); any other address is refused before it is opened. The Whale Dossier's price is
  "the exchange's own liquidation price (`liquidationPx`, as of the last read)" in the README as
  on the site, the two savings rows of the site's Economics say "base fee tier", and the block
  under the download buttons is headed "Release status".
- **The website lets Cloudflare Web Analytics through, and says that it has it.** The published
  site measures page views and load times with Cloudflare Web Analytics: Cloudflare adds the
  script to each page at its edge, it sets no cookies, and it is not in this repository. The site's
  Content-Security-Policy refused that script on every page and wrote the refusal to the
  console. `website/public/_headers` now names it: `script-src` gains
  `https://static.cloudflareinsights.com`, and `connect-src`, which was `'none'`, is
  `'self' https://cloudflareinsights.com` (the script reports to `/cdn-cgi/rum` on the site's
  own origin). Nothing else is opened: no inline script, no eval, no other host.
  `website/tests/analytics-csp.test.mjs` serves the built pages with the tag the published ones
  carry and sees the script run and report with no violation, while a script, a request and a
  socket of any other host are still refused; against a copy of the build with the old policy
  4 of its 5 tests fail. The texts
  follow: the sandbox strip said "Zero external requests", which is no longer true of the
  published page, and says "No exchange connection" with a note that names the analytics; the
  site's Security section, the README and `website/README.md` say that this is the website
  only and that the application has no telemetry. This changes the website, not the binary.

### Tests

- Rust, `cargo test --workspace --locked`: 2,073 tests pass (8 ignored). UI: 3,346 tests in 303
  files, and the frame-rate threshold apart in `npm run test:perf`. Website: 109.
- **Copy trading.** On the local exchange (`mock_copy_tests`), each failing on the code before
  the fix: a follower whose account reads get HTTP 429 from before its leader's entry until
  after the exit, a follower whose snapshot is 20 s late, the last close under $10 with the
  snapshot one close behind, a follower that had seen nothing of its entry when the close
  arrived, a follower whose exchange refuses its close (raised after 15 s). In the core
  (`core_copy`): the position after a fill of the stream and after a snapshot taken later, two
  fills of one millisecond in either order, a close on its way, what is owed and when it is
  dropped or said, a snapshot stamped just after a fill that does not show it.
- **A test that raced, not the desk.** The Anti-Snipe test on the local exchange
  (`mock_snipe_tests`) saved its rule as soon as the exchange held the plain limit order; on a
  loaded machine the desk had not had the order's answer yet, and the rule pulls the orders the
  desk has listed. The test now waits for the desk's own list. It failed once in this
  release's gate, and as often on the code before the copy fix (1 to 2 runs in 192 with 64
  copies at once).
- **The fixes of the acceptance run and of the documentation check fail their tests when they
  are switched off.** On the local exchange (`mock_v122_tests`): FLATTEN ALL pressed while the
  account read is held back, FLATTEN ALL while every read of the positions gets HTTP 429,
  FLATTEN ALL while its closes get HTTP 429, a ladder refused as a whole batch. In the core
  (`core_v122_tests`): the account asked again from the press on, the start-up check and the
  session's own order, one error for a batch, the round given back once. In the desks:
  `a_fourth_desk_is_refused_with_the_exchanges_connection_limit` (the limit of three, its
  reason in the refusal and in `GET /api/desks`, the copy refused with three followers on). In
  the recorder: `a_feed_behind_the_clock_keeps_its_frames_and_loses_nothing`. For the carry's leverage,
  `a_carry_waits_for_the_accounts_leverage_and_counts_its_margin_at_it` on the local exchange
  (the read refused, then answered at 2x with $12 in perps, then lowered behind a 10x reading)
  fails on the sources of the build before the fix, where the first preview already calls the
  funds enough; two tests of the core hold the sentences and the one- and two-minute marks. A
  control run
  switches the fixes off in the code (eight one-line changes), runs these 11 tests and puts the
  files back, compared by hash: 11 of 11 fail. In the page, `v122-hl-docs` holds the words of
  the mempool note and the modes it is shown for, `desks` and `desks-visual` the limit of three
  desks and its reason under the Start button, `v122-pause-flatten` the pause's reason and the
  red `unverified` answer.
- **Each of the seven fixes has a test that failed before it.** In the core and the engines:
  `core_v122_tests` (the recorder keeps every book update; `live_ready`, the agent's line and
  the LIVE switch; the batch line of the journal; `read_ms`),
  `a_chase_exit_intent_counts_its_fills_as_exits`, `funding_window_starts_when_both_legs_are_on`
  and `funding_flip_names_its_window_exactly`. In the page: `chart-overlays-two-charts` switches
  one chart to two with the five overlays on in a real browser, in the sandbox and in the demo's
  "wow" start (it failed three times of three before the fix), `chart-overlay-layer` takes the
  candles away in the middle of a layout, `live-ready-agent` holds Setup and the Go LIVE command
  to the core's words, and `carry` holds the Funding Guard chip.
- **The sanitizer and the report.** One test for each kind of secret in the core and in the page,
  the shared vectors on both sides, and on both sides a report made from a state with a balance,
  a position and a resting order that holds none of their numbers. `diagnostics-visual` presses
  Report bug and Copy diagnostics in a browser (the Help dialog, Setup, Ctrl+K; the window's IPC
  channel and a plain browser tab) and sees Report bug make no network request and Copy
  diagnostics make one, to the desk's own `/api/diagnostics`; `demo-report` presses the same on
  the demo's strip under the site's own policy, from a phone's width to a wide screen.
  The top bar's header-fit and layout tests at 1280x720 and the demo's "no request to another
  host" test pass unchanged.
- **The mask's exceptions.** Twelve vectors more in `amount_vectors.json` and two in
  `sanitize_vectors.json`, each exception with the neighbours that stay masked, read by the core
  and by the page. `diagnostics-dist-trace` makes the production bundle of `ui/dist` throw in a
  real browser and holds the `file:line:col` of the exception and of every frame of its stack
  through the sanitizer (two of its three tests and five vector tests fail without the
  exceptions).
- **The chart's box and the restart.** `fit-settle` holds the rule (a box that goes back and
  forth costs at most five renders) and the one restart. `smart-tab-sizes-visual` loads the desk
  of a clean profile and the demo's start at 1366x768, 1280x720, 800x600 and 1920x1080 in a
  browser that has never seen the page and sees no panel fail, then makes the chart's box go back
  and forth and makes the tab stop at an update loop: both fail on the code of v1.2.1, with the
  error of the published demo. The website's `demo-sizes` loads the built `/demo` at the same
  sizes under the site's own policy, on a fixed market and on the visit's own.
- **Speed is measured alone.** The chart's frame-rate threshold (40 frames a second with the
  overlays on) read 25.8 to 42.1 inside the full suite, where six test files run at once. It
  moved out of `npm test` into `npm run test:perf`, which runs by itself, one test at a time;
  `npm test` keeps the functional half (the overlays and the R:R box are drawn, frames are
  produced, the console is clean). The threshold is unchanged.
- **A mock-exchange test that depended on the load.** `builder_fee_survives_batch_modify` (and
  `lost_builder_fee_switches_to_cancel_and_replace`, which shares its steps) moved the mock's
  market as soon as the mock had the desk's request. Under load the desk's own answer came later:
  the desk still held the book from before, read the other trader's bid of its own order's size
  as that order alone in front, and stepped back before the test's taker arrived (10 failures in
  576 parallel runs). The tests wait for the desk's own acknowledgement before each step now and
  the other bid is of another size; no timeout was changed (0 failures in 576, and in 384 under
  32 busy workers).
- **Two mock exchanges on one port.** `refresh_markets_finds_a_listing_made_after_the_start`
  failed once in a whole run of the tests ("Hyperliquid's request budget is busy") and never
  alone. The process counts the last minute's request weight per host, a mock exchange's host is
  `127.0.0.1:<port>`, and the system does hand a port out again inside that minute (measured: up
  to 12,935 ports used in a minute of one run, of a ring of 16,384; in one run of two, 2 of the
  158 mocks got a port another mock had had less than a second before). Such a mock started with
  the earlier one's weight on its meter. The mocks of one process no longer share a port
  (`fresh_listener` in the test-only `mock_exchange.rs`); the meter and the desk are unchanged.
- **A frame between two feeds.** `signals-visual` waited for "two absorption badges in the book"
  and read them. The list of absorptions reaches the page at once and the book a frame later, so
  for one frame the new list is drawn on the rows of the book from before: two `bid` badges and
  no `ask`. A loaded machine read that frame once in a whole run of the suite (1 failure of 3,318;
  with the browser's processor slowed five times the frame is drawn in 14 rounds of 14). The test
  waits for a badge of each side now, in the book and in the ladder. The test and the page were
  the same in 1.2.1; the page is unchanged.
- **The test's own delay in a count of frames.** `chart-glue-visual` counted the frames from its
  own question "which frame is it" to the plate of a held line changing, and allowed three. That
  count held the frames that pass while the test sends the move: 0 to 2 of them, more on a slow
  machine, and once a fourth in a whole run (`4,1,2,1,1,2,1,1,2,1`). The page now notes the frame
  each move reaches it in, the lag is counted from there, and it is one frame at any speed (the
  browser's processor slowed 1, 3 and 5 times: `1,1,1,1,1,1,1,1,1,1` each time). The limit on the
  page's own lag is two frames, tighter than the three that had the sending inside. Test code
  only (`chart-lab.mjs`, `chart-glue-visual.test.mjs`).
- **A minute that has just begun.** `chart-analysis` (derivative panes) reads mark - oracle at
  the newest candle. The simulated clock starts at the time of day the test runs at, and when it
  stops in the first moments of a minute that candle has no sample of the recording yet: the pane
  says "—", which the test took for an error (once in a whole run). The test moves the clock on,
  25 s at a time, until the candle has a sample. Test code only.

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
  every address outside the two Hyperliquid hosts is refused before it is opened.
  `--allow-reference-feeds` still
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
  and, under the site's `connect-src 'none'`, makes no request to a host other than the one that
  serves it. The UI reaches its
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

Still four main tabs; everything new is inside them or in Setup. `kerf.exe` still checks every
outgoing address against the two Hyperliquid API hosts (no CDN, no web fonts, no telemetry).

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

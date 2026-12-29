# Features

## Markets and execution

- Spot markets. Every USDC-quoted spot pair (HIP-1) is in the market list under `Spot`, shown by name
  (`HYPE/USDC`). The Smart Maker and 1-click trade them; the spot wallet (USDC and tokens, with
  what resting orders hold) is read with the account, and paper mode has its own 10,000 USDC
  wallet. The core never sends a reduce-only spot order or a stop, and never sells more than the
  free tokens: there is no short on spot. A spot buy pays its fee in the token it buys and no
  builder fee.
- Passive TWAP. Works a size over 1 minute to 24 hours in post-only slices of two minutes, with a
  Price Guard, a Max Spread Guard and randomized slice times and sizes. A slice rests one tick
  inside the spread when there is room (at the best price when there is not) and moves with the
  best price, as the exchange's Chase order does. What it leaves unfilled goes into the next
  slice; only what is left when the time is up is taken, with IOC orders within the Price Guard.
  Two options, both off by default: "Strict schedule" takes what the schedule is behind by late
  in each slice, "Never take" leaves the rest unfilled.
  What this way of working an order was worth in the L2 Replay Lab, on days that were not used to
  choose it (7-11 December 2026, BTC and ETH, $100k to $500k over 10 and 30 minutes, about 650
  starts for each case, KERF's fee of 0.5 bps counted): cheaper than one taker order by 1.41 to
  1.49 bps on BTC and by 0.77 to 1.12 bps on ETH, and cheaper than the exchange's own TWAP by 1.43
  to 1.77 bps. Read it with care: it is recorded history, not live orders; it is an average over
  many orders, and on a single one the move of the price while it works is far larger; and it
  depends on how much the order itself moves the price: the figures count half of the estimated
  impact, with all of it the gain is 1.24 to 1.42 bps on BTC and 0.43 to 0.95 bps on ETH. It was
  measured without the Anti-Snipe Shield, which is therefore off here unless you switch it on.
  The size is fixed in contracts at the
  start, so the dollars traded move with the price. The savings estimate in the form assumes
  passive fills at the touch; what was really saved against taking every slice is the scorecard
  line "Saved vs Native HL TWAP". Adaptive Slice (off by default) sizes each slice from the book
  instead of the even schedule: a share (25% by default) of the passive depth within 10 bps of the
  mid, sooner when the book leans away from the order or the work is behind schedule, later when
  the spread is wide, between 5 s and 60 s apart, never less than the schedule needs to finish in
  time and, while it is on schedule, never more than four times its pace (Pace cap, 1-20x), so a deep book does not turn the
  TWAP into one order; Cancel all, Flatten all, the dead man's switch and the saved state treat it like any other
  TWAP.
- Scaled Entry Ladder. Two to 20 orders in one signed request between two prices: offsets in bps
  from the best bid or ask, or two prices clicked in the order book; at least $10 per order.
  Post-only, or plain GTC limits (post-only refuses a level the market has already reached; a
  plain limit fills there as a taker, at the taker fee). Size profiles: Flat; Linear (the order
  size grows in equal steps from the level nearest the market to the deepest); Wick hunter
  (exponential); Front-loaded. An optional reduce-only take-profit follows every fill, and
  Attach Exchange Stop rests a stop on Hyperliquid, at a price or at a percent distance from the
  average entry of what has filled. While the ladder works, its first and last unfilled levels
  are Ladder start and Ladder end lines on the candle chart. Dragging one pulls the unfilled
  levels, waits until they are off the book and lays what is left out again between the new ends,
  with the same profile, skew, take-profit, stop and time in force, in as many levels as the
  unfilled ones and the $10 minimum allow. `POST /api/ladder/move`.
- Risk-based sizing. The Smart Maker form takes its size in four ways: Notional $, Size (coins),
  Risk $ (the size that loses that many dollars if the stop-loss fills) and Risk % Eq. (that loss
  as a percent of the account's equity). The two risk modes need a stop-loss price. The loss per
  coin is the distance from the entry to the stop, plus the entry fee on the entry, plus the exit
  fee and a slippage buffer (5 bps) on the stop; the size is the risk divided by it, rounded down
  to the lot. A plan box under the fields (nothing is sent) shows the size, the est. max loss,
  the margin required at the leverage, the R:R when a take-profit price is set, the fees with the
  rates they use (the account's own once read, else the base rates) and warnings: below the $10
  minimum, margin not free, a stop about as far as the liquidation, a take-profit on the wrong
  side of the entry. A leverage above the market's maximum is refused. The Lev field only changes
  these numbers; the order uses the market's own leverage setting. Spot pairs have no risk
  modes. `POST /api/order/plan`.
- The ticket's summary. Order entry reads in groups (the order type and side, the amount with the
  market's leverage and margin mode, the protection, the execution) and ends in a summary that is
  always there, right above the one button: the size in coins and dollars, the margin at the
  market's leverage, the risk at the stop in dollars and in percent of equity (without a stop it
  says so: the risk is the whole position) and the fee line, `Maker 1.50 + builder 0.50 = 2.00 bps
  vs Taker 4.50 bps -> save $0.25 (2.5 bps)`, from the account's own rates and the builder fee of
  the market's kind; when the maker side is not cheaper it says that instead. (The new desk says the same shorter: what the
  order costs by a Smart Maker and at market, side by side, and the fees of its way.) That is the line of
  a Passive TWAP; your own Smart Maker, a Ladder, an Iceberg and a pair show the maker fee alone, and your own limit or market order says `Manual order: no KERF fee`
  (see [Fees](fees.md)). The button names the
  side, the size and the order type. Summary and button stay on screen when the panel is shorter
  than the form, and nothing in the ticket moves when a position opens or closes, a task starts or
  finishes, or a press is refused. The task cards give way first: where the form needs the room for
  its whole Amount group they fold to a row such as `2 tasks` (a press opens it), and in a frame too
  short for the Size field beside the foot they are not drawn in the ticket; then the form scrolls,
  and last the foot drops the line under the button that says where the order goes. The button and
  the Size field are never covered (tested down to a frame 240 px high). A working Smart Maker or
  Chase Exit card says which side it chases and where it rests, how often it re-quoted, and what it
  has saved against a taker so far and would save fully filled, from the task's own numbers.
- Iceberg. One large order of which the book shows one slice at a time, all at one price,
  post-only or as a plain limit, optionally reduce-only (not on spot). Total and Visible sizes,
  and a size variation of up to 50% per slice so the refills show no pattern. The next slice goes
  out only once the exchange has reported the final status of the one before, so what filled
  never exceeds the total. A post-only slice the market has crossed is refused by the exchange
  and tried again every second until it rests; any other refusal ends the iceberg; a remainder
  under $10 is folded into the slice before it; a lost answer is settled by client order id
  first. Cancel all, Flatten all, Stop All and the dead man's switch stop it, and after a restart
  it comes back stopped. At most 16 work at once. Unlike the Smart Maker's own iceberg slicing,
  which re-quotes at the best price, an Iceberg order rests at the one price you give it.
  `POST /api/iceberg/start`.
- Basket. Automation (`F4`) -> Basket sends 2 to 6 distinct markets at once, each long or
  short with a weight, a total in USD split by weight, as an IOC on every leg within a slippage cap
  of the touch (50 bps by default, 1-500) or as a Smart Maker on every leg. Every leg is checked
  before the first goes out (HIP-3 Guard, stale data, the $10 minimum, a spot sell within the
  free tokens) and the basket is refused whole if one leg would be. `POST /api/basket`.
- Breakout entry. A conditional order: buy when the price crosses a level upward, sell when it
  crosses one downward (the other two pairs are allowed and labelled as fades). A perp watches
  Hyperliquid's mark price, the one its own triggers and the desk's stops follow; a spot pair has
  no mark and watches the book mid. A level the price is already at or through is refused. With
  the local trigger (below) the cross counts once two readings in a row are beyond it at least
  300 ms apart (a reading back on the starting side, or 5 s without one, starts the count
  again); the mark arrives about once a second, so the order goes out 1-2 s after the cross. At
  the cross KERF sends one order, never
  priced from the market of the moment: an IOC with a limit 20 bps (1-500) beyond the level by
  default, or a resting GTC limit at that capped price whose remainder is canceled after 60 s (1 s
  to 24 h). When the price has gapped past the cap, the order still goes out at the capped price
  and takes only what is offered within it: an IOC then ends `unfilled - not chased`. The size is
  in USD, contracts or Max Risk ($ lost at the exchange stop, fees included), the expiry is
  optional, and an optional exchange stop and take-profit are armed on what fills (on part of an
  IOC, only that part; the rest is not chased). Optional Auto-BE or trailing is handed to the
  position once that stop rests and then moves that same stop. Max Risk, the HIP-3 Guard, a stop
  the price has already passed and the spot rules are checked again at the cross; a refusal
  there or by the exchange (margin, leverage, the $10 minimum, a rate limit) ends the entry with
  the reason and nothing is sent again. Two trigger modes, a switch in the form (the `trigger`
  field, `local` or `exchange`, in the API). This desk (the default) is local on purpose: nothing
  rests on Hyperliquid before the cross, so a desk that is not running can never open a position
  with nobody there to protect it - and an entry fires only while the desk runs. On Hyperliquid
  (perps with the IOC style; not for a spot pair or a resting limit) sends a stop-entry to the
  exchange at once: a market trigger at the level, not
  reduce-only, bounded by the same cap, that rests there and fires on the exchange's own mark
  whether KERF runs or not. The form says what that costs: the trigger fires even while KERF is
  closed, but the exchange stop is attached by KERF when it fills, so only while KERF runs; an
  entry that filled while KERF was closed gets its stop at the next Live start. The
  confirming readings do not apply; a level already crossed before the trigger could be placed
  ends the entry as `missed`; a resting trigger is not moved (cancel it and arm a new one). Its
  client order id is saved before it is sent, so after a restart the entry follows the same
  trigger, and a re-sync that no longer finds it ends the entry as `interrupted`. At most 16 wait
  at once. `POST /api/entry/start`; not in the automation API.
- Split routing and the venue advisor. On a contract listed by several HIP-3 deployers, a Smart
  Maker or a Passive TWAP can be split across up to three listings (prices within 2%) under one
  budget, so the venues together never fill more than the order. The venue advisor shows a
  `Better venue` chip when another listing is at least 1.5 bps cheaper for a passive entry: its
  whole quote lower (a bid that is lower only because the spread is wider does not count), maker plus
  builder fee, next hourly funding. For a market order it compares the average price the whole
  size pays in each book now and the taker fees, and passes over a book that does not hold it.
- The HIP-3 line of the ticket. On a HIP-3 market it says whether the base market looks closed
  and how wide the spread is against what is usual; a press opens who lists the market, the
  deployer's own note on it, the open interest against its cap, the fees, and every deployer of
  the contract with the cost of this order there. KERF has no calendar of trading hours, and
  Hyperliquid publishes none: it reads the oracle every 5 seconds, and when that moved in fewer
  than a third of the last five minutes' readings while the mark stands 10 bps or more from it
  (or did not move at all), the line says so. A thin market can look the same, so it is a
  warning, not a fact. "Usual" is the median spread of the hours this desk watched the market in
  the last seven days (`kerf-spreads.json`), and the line says how many hours that is. From 3x
  the usual the spread is a warning too. Nothing is held back here: the HIP-3 Guard does that.
- The ticket says where the position would be liquidated once the order is filled, in price,
  percent and dollars: an estimate from Hyperliquid's formula at the market's lowest margin tier.
  A stop nearer than two spreads is said under its field: the quote alone can fire it.
- Leverage and margin mode from the button that names them (`10x · Cross`): a slider,
  `1x / 3x / 5x / 10x / Max`, Cross locked on isolated-only HIP-3 markets. Live this sends
  `updateLeverage`; paper simulates it.
- `%` size buttons. `10%` / `25%` / `50%` / `100%` fill the size field with that share of the
  free margin at the market's leverage, with 5% kept back for fees and slippage. Paper mode sizes
  from the simulated account's equity ($10,000 at first), which the Equity tile shows on a desk with
  no wallet.
- While no task is working, a ladder, a TWAP, a breakout entry and an iceberg have a `Ready` line
  under the task cards: the order the form would place, its leverage and its fees. `Details` opens
  the whole Ready to execute summary (with its protection); the Smart Maker says the same in its
  form, above its button.
- Urgency. How hard a Smart Maker order presses for its fill, one of four settings. `Passive`
  rests until it is filled or canceled, follows the best price when that leaves, and never takes:
  the Smart Maker of 1.2, and what a request without `urgency` gets. `Normal` works as a maker
  for up to 60 s at the price Hyperliquid's own Chase order keeps: one tick inside the best price
  where the spread has room, at the best price otherwise, moved as that price moves; it takes what
  is left when the minute is up. An offset of your own goes first, and the Anti-Snipe Shield still
  steps it back. `Join the best price` in the form's `Execution` row (`join_best` in the API, off
  by default) makes it wait in the queue instead and step in front, at most every 5 s, only while
  the chance of a fill within 30 s is under 40 %. Your own Smart Maker carries no KERF fee.
  `Urgent` stands one tick in front of the touch (re-stepped at most every 2.5 s) and takes what is left after 15 s, or as soon as the mid has moved 2 bps away from the order.
  `Now` takes at once and rests nothing. A taking order is an IOC that reaches at most 5 bps past
  the best opposite price, never past the order's own Max chase and Price Guard; one that finds
  nothing there looks again every 250 ms, eight times, and then the task ends and says so; where
  the market is beyond the price the order may pay, the order rests at that limit instead. The
  order that takes is the task's own: the exchange stop and the take-profit it was started with
  are placed for what it fills as a taker too. A resting order can be taken by hand at any
  moment: `Take now` on its card, `Ctrl + Shift + M`, `POST /api/chase/take`. The Anti-Snipe Shield
  guards the resting order in every setting that has one. On the new desk the setting is in
  the ticket (Passive / Normal / Urgent; a desk starts on Normal), and a `Market` order
  with the form's stop on is a Smart Maker of urgency Now, since a plain market order carries no
  stop; the Classic layout sends no urgency. `urgency` is a field of `POST /api/chase/start`, of
  the `smart_maker` intent and the signed webhook, of the MCP's `propose_order` (`passive`,
  `normal` or `urgent`: a proposal never takes at once), and `urgency("normal")` in KERF Script.
- Fill forecast. For an order resting at a price the desk works out where it stands in the queue
  and the chance that it fills within 10, 30 and 60 s, from the size ahead of it, the rate of
  trades and cancels at that price over the last minute and the market's volatility. A Smart
  Maker's card shows it while the order works, the urgency settings act on it, and the ticket's
  estimate takes its time and its chance from it. The chance is a model's: fitted on recorded
  tapes of this exchange, then corrected by your own orders. Every finished Smart Maker order
  writes what the model said, and what happened, into the journal; the desk refits from the last
  30 days of them, and the tapes keep the say of 30 orders, so the first orders of an account move
  it little and a long record moves it far. Its four numbers are fitted, not set by hand. Review, Leak
  Audit has the chart `Fill forecast vs fact`: for every tenth of forecast, the share of the
  orders that did fill, at 10, 30 and 60 s. `GET /api/queue/fit`.
- Fast cancels. Every cancel of a resting order the desk sends carries Hyperliquid's `fast`
  flag (the exchange's docs name no drawback, and say cancels will be prioritised only with it).
  A trigger order cannot be canceled that way, so stops and take-profits are canceled the
  ordinary way, and Cancel all sends the two kinds as two actions. A fast cancel the exchange
  refuses is sent again at once without the flag.
- Nothing jumps the desk's own queue. On Hyperliquid an action that is not an order or a cancel
  (a leverage change, the referral code, an approval) puts every order and cancel of the account
  behind until it is committed. In Live the desk does not send one while an algorithm has working
  orders: it says what waits and why, and `Send anyway` lets such actions through for 30 s.
  `GET /api/priority`, `POST /api/priority/allow`.
- The builder code is checked, not assumed. When an algorithm moves an order with
  `batchModify`, the desk looks at the fills of the moved orders: one that carries no builder fee
  where it should switches every working algorithm to cancel + a new post-only order for the rest
  of the session, and the Execution strip says so.

## Order book, chart and tape

- Chart analysis from the desk's own data. FRVP: drag a time range to get its recorded volume at
  price (buy and sell), POC and the 70% value area, with how much of the range was recorded.
  Anchored VWAP from any candle with ±1σ and ±2σ bands. TPO sessions (UTC days in 30-minute
  periods, drawn at once from 400 of Hyperliquid's 30m candles whatever the chart's timeframe):
  POC, value area, IB high and low, single prints, poor highs and lows, and the naked POCs of
  earlier days. The footprint marks stacked imbalances (3 or more) and shows each candle's
  delta with its high and low, and a footprint table lists the candles' rows and totals.
  Derivative panes, from Hyperliquid only: open interest and its change, funding (settled hours
  and the predicted rate of the hour in progress, in bps/h and APR), the basis of a perp against
  its spot pair, mark against oracle. Whatever comes from the recording is drawn only where the
  desk recorded, and says from when.
- Synthetic charts of two markets (A / B, A - beta x B, the basis of a perp against its spot
  pair) with the indicators, KERF Script and a z-score on them.
- Price alerts on any drawing: a line, a trend line or a channel's edge (the level moves with
  the line), a box (entering or leaving it), Fibonacci levels.
- Order book. Your resting orders on their price rows (`BUY $250 x`, `SELL $1.2K x`, with an edge
  in the side's colour), the order a Smart Maker or a Chase Exit is moving tagged `CHASING BID` /
  `CHASING ASK`, the position's ENTRY, SL and TP levels, depth heatbars. The row under the cursor
  is lit across its width with the depth to it. 1-click has two states: `1-CLICK OFF` with a lock
  (the state at every start), where a click copies the price and sends nothing, and `1-CLICK ARMED
  · $100` in amber with its quick size, where a left click posts a post-only order of
  your own (a manual order: no KERF fee) and a right click cancels yours at that price, in paper mode too.
  With Reduce only on in the order entry that order is reduce-only; the form's exchange stop does not go
  with it, and the notice says so.
- DOM ladder. `Book | DOM | Tape` in the order book card: a vertical ladder on the market's tick
  grid around the mid, each row with the book's bid and ask size, your resting orders at that
  price, and the volume traded there (aggressive buys and sells) since the page began recording
  the market's tape, counted from the prints it was sent and never from candles. A click places
  or copies a price like the Book view (armed, the row says which side and size a click would
  send), and one of your own limit orders can be dragged to another row (it is moved like a limit
  order dragged on the chart).
- Trade tape. `Tape` in the same switch: the last 200 prints of the market (time,
  price, size, notional), large prints marked (your threshold, or 5x the median of the prints),
  and the buy / sell delta of the last minute and five minutes. A `Trade | Aggressor` switch
  chooses the rows: `Aggressor` (the default) makes the prints of one aggressor at one moment one
  row - the average price and how wide the sweep was, the number of fills (`x5`), the summed size
  and the notional, and the large mark and the `Min` filter read the row's total - and `Trade`
  keeps one row for every print. The delta and the 200 prints are the same in both; the choice
  is kept in the browser. The core tags each print with a per-run salted hash of its taker, never
  the address, so the plain tape shows no address of anyone. The card keeps its size.
- X-Ray. `X-Ray` in `Panels` (a tab of the order book card on the Classic layout), or `Alt + X`: the large taker orders of the market with the account behind
  each (Hyperliquid's trades name both sides) and what it did with its position: Open long / short, Add long / short,
  Close, Reduce, Flip, Liq, or Vault for a member of a watched
  vault. A print is one line: the badge of what the account did, its size with a bar against the
  largest on the tape, the price and the wallet; size chips (`$10K` to `$1M`, those under the
  desk's own scan limit are off and say so) and a WHALES switch narrow it, and the choice is kept.
  A label marked `est.` comes from the account's last read and the prints since; it is confirmed
  once the desk has read the position again.
  Mirror follows an order and Fade takes the other side, both through Smart Maker sized from a
  Risk $ with a stop on the exchange. WALLETS lists the watched wallets and vaults (HLP with its
  member accounts) and the large accounts found, with their position and liquidation price on the
  market. Liquidation Magnets draw where the read positions would be liquidated, on the chart and
  on the DOM's price scale (notional, wallets, distance in bps): they are the positions X-Ray has
  read, not the whole market. The reads come from the same Hyperliquid host under a budget of
  their own (at most 240 of the IP's 1,200 weight a minute, paused after any HTTP 429), so trading
  never waits for them.
- Whale Dossier. A click on any wallet or vault in X-Ray opens its dossier in place of the tape:
  every open perp position on every dex with its size in USD, entry, unrealized P&L, the
  exchange's own liquidation price (`liquidationPx`, as of the last read) and the distance to it
  in percent, drawn on a scale from the liquidation
  price to the entry with the mark on it (amber under 10%, red under 3%; "no liq" for a well
  covered cross position), then the account's trades of the last 24 hours and what X-Ray itself
  saw it do. An account that holds nothing says so in one line. Add to Watchlist, Alert on Next
  Trade (one alert when that account next prints on a market X-Ray follows), and Mirror and Fade
  on each position: they fill Order entry with the market, the side and your own size, and send
  nothing. The
  dossier is read inside X-Ray's own budget (weight 2 a dex for the positions, 20 plus 1 per 20
  fills for the trades, never past 240 a minute: the trades can arrive some seconds after the
  positions when the scanner is busy) and kept for a minute, so opening it again costs nothing.
- Top traders (opt-in). X-Ray sees who prints large orders; this is its counterpart by result: the
  traders at the top of Hyperliquid's leaderboard by profit over a day, a week (the default), a
  month or all time (20 by default, 1 to 50), their open positions (market, side, size, entry,
  liquidation price, unrealized P&L, leverage), and what they do with them: a position opened,
  increased, reduced, closed or flipped between two reads is an event in a list, an alert of the
  same kind as X-Ray's (at most 6 a minute, 3 a minute per trader and one a minute per trader and
  market, the rest counted and said once in a line), and the entry and liquidation price of the top traders on
  the market on screen are drawn on the chart with their rank and name (the `Top` button of the chart's
  overlays: a line at each entry, a dashed one at each liquidation price, for the ten best ranks, lines
  closer than 5 bps shown as one that says how many). The view is `Top` beside `Tape` and `Wallets` in
  the X-Ray card: the state (Off, Loading, OK, Stale, No data, Not on testnet), the window (24H, 7D, 30D,
  ALL), how many traders to follow, the alerts, a refresh and a switch off; the traders as two-line rows
  (rank, name, result and return in the window, the largest positions, the age of the read) that open to
  their positions with the liquidation price and its distance, the dossier and the watch list; a filter
  for the market on screen and for a side, a sort, and the list of changes. An alert of a top trader is
  captioned as an X-Ray alert, and its line in the Execution log, opened, links to the trader's row. It is
  off until you switch it on (Setup, Feeds & MCP, the `Switch on...` button of the Top view, the chart's
  `Top` button, or `--allow-top-traders`; each of the buttons asks first with one dialog that names the host,
  the file, what is sent and the budget, and switching off is one click that asks nothing), because the ranking comes from one
  public file that no other part of KERF reads: `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`
  (a static file, not Hyperliquid's API, about 39 MB on 2026-12-11, renewed about once an hour). Hyperliquid does not
  document that file and can change or remove it without notice; when it does, or when the host
  cannot be reached, Top traders says "no data", names the reason and the time of the last good
  read, and nothing else of the desk is affected (it asks again after 2 minutes, then 4, 8 and so
  on up to an hour; the ranking last read stays for up to 6 hours, marked stale). The file is asked
  for every 20 minutes as a conditional request, which the host answers with a few hundred bytes
  while the file is unchanged, so a download happens about once an hour while the feature is on.
  Nothing is sent to that host but the request for the file (no key, no address, no cookie).
  The positions come from `clearinghouseState` of Hyperliquid's API, one account at a time, a
  read every 3 seconds at most: 20 reads and 40 weight a minute whatever the number of traders
  (20 traders are each read once a minute, 50 once in 2.5 minutes), booked in the same request
  meter as trading, and skipped while the minute of the whole process is above 800 of the 1,200
  an IP address may use, after any HTTP 429 (paused for 30 s, doubling) and while the desk's own
  requests need the room. Only the validator dex is read (a read per HIP-3 dex would multiply the
  cost), only on mainnet, and only by the desk on screen. Accounts with less than $10,000 in them,
  with no profit in the window or no trading in the last month are left out of the ranking, and a
  name that reads like an e-mail address is not shown. The settings (count, window, alerts, live
  fills and how many are live) are kept in `kerf-top-traders.json` next to the config; the switch is `top_traders` in
  `kerf.toml`.
  Live fills. A position read once a minute shows a trade up to a minute late, so for a few of the
  traders the desk also follows their fills as they are made: Hyperliquid's public `userFills`
  stream of an address (the address is all it asks; nothing of yours goes with it). It is on by
  default once Top traders is on, and switches off alone with the setting "live fills". Which
  traders: the best ranked among those with a position on a market the desk follows, then among
  those with any, kept through changes of the ranking (a place goes to a better trader only after
  5 minutes). How many: 4 by default, and 8 at most by the setting `live_max` (0 to 8).
  Hyperliquid lets one IP address hold 10 unique users across user streams, and a trader's own bot or
  another program on the address needs places too, so the desk counts its own accounts first (every
  desk of the process follows one) and by default keeps at least three places free for the others:
  one desk 4 streams and 5 places left for them, two desks 4 and 4. A person who asks for 5 to 8 is
  warned what that leaves the others ("Other programs on this IP address will have 1 streamed
  account left.") and keeps one place: with 8, one desk 8 streams and two desks 7. A desk that starts
  takes its place from the streams at once. The streams have a WebSocket connection of their own,
  which exists only while there is something to follow and only while the desks and it
  fit in the 9 connections the desks may hold (with three desks running there is none to spare). A
  live change is listed and announced like a polled one, through the same limits, at the fill's own
  price and with the exchange's own words ("Open Long", "Close Short"); the poll that follows
  does not list it again, and the snapshot of old fills that follows every (re)subscription is
  never news. The traders without a stream are read once a minute as before, in the same 40 weight
  (a stream costs none), and the view says which are live and why not: one status line under the
  strip says what the desk says of the streams, as it wrote it ("3 of 4 live; the rest are read every
  60 s: the exchange allows 10 streamed accounts per IP and this desk uses 4"), with their state as a
  badge (Live, Connecting, Idle, Fallback, Unavailable, Off). It opens the settings, a dialog with the
  switch `Live fills` and `Live streams: up to` (0 to 8; 0 reads "none: every trader is read once a
  minute"); a pick of 5 to 8 is not sent at once, the dialog first shows what it will leave other
  programs on the address and one press confirms it, and the warning the desk reports for a setting
  above 4 stays under the status line. A trader followed live has a Live mark with the age of the last
  message of its stream, and a change that came from a fill shows the exchange's own words, the time
  of the fill and how many fills it sums. If the
  exchange refuses a subscription (another desk on the same address may hold the places), answers
  429, or the connection keeps dropping, all the streams are given up, the traders are polled, the
  reason is shown, and the next try is 10 minutes later, then 20, 40 and 60. A flood of fills is
  held in a bounded queue that drops the oldest and counts what it dropped, and waits behind
  everything the desk itself does (Cancel all included).
- Flow signals. The order book card's header shows, for the selected market, the weighted book
  imbalance (OBI: the top 10 levels a side, each weighted by its distance from the mid with a
  half-life of 5 bps, from -1 all asks to +1 all bids), VPIN (how one-sided the aggressive flow
  is over the last ten buckets of volume; a bucket is two seconds of the market's day volume, at
  least $1,000, and VPIN shows once five are full) and absorptions: aggressive volume into the
  best bid or ask of at least twice its largest shown size within 3 s while the price held and at
  least half the size stayed. Absorptions are marked on the book and DOM rows and as markers on the
  chart. All three are computed by the core from Hyperliquid's own book and trades, without
  allocating on the update path, in paper and in live mode (`state.micro`). What is drawn of them
  is the Pro switch's (Setup -> Workspace -> Pro metrics, or Toggle Pro metrics in the command
  palette): the imbalance and VPIN strip under the order book card's title, the OBI and VPIN readout
  in the chart's legend and the reference quotes are not drawn, and take no room, while it is off. A
  new settings folder starts with it off; a desk that was used before starts with it on, so an
  upgrade takes nobody's numbers away (the website's demo has no folder to be fresh, and starts with it on). It changes what is on screen only: the core computes the same
  numbers, and the Toxicity Guard, the rules and the alerts that name them keep their words.
- Whale filter and Whale VWAP. A minimum size on the tape (10K, 25K, 100K or any amount) hides the
  smaller prints of the 200 it holds; the same size draws the Whale VWAP on the chart: the
  volume-weighted price of the desk's recorded prints at or above it from the start of the UTC day,
  drawn only where the recording holds them.
- Open interest profile. Where open interest was added or taken out by price, from the desk's own
  recording: each change of open interest is put down as New Longs, New Shorts, Longs Closing or
  Shorts Closing by its sign and by which side was aggressive meanwhile, spread over the prices
  traded in that interval, with the net long and short in the legend and how much of the range the
  recording covers. `GET /api/record/oi-profile`.
- Delta on the volume profile. VPVR and FRVP rows show their buy minus sell volume where a row is
  at least 8 px tall.
- Candles. Market Pulse switches between PULSE and CANDLES (`1m · 5m · 15m · 1h`, from
  Hyperliquid's `candleSnapshot` and `candle` stream), drawn with TradingView's Lightweight Charts
  5.3.0 (Apache-2.0), bundled into the page: nothing is loaded from a CDN, the library's logo link
  is off and a plain-text credit takes its place ([THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)).
  Volume, a crosshair with OHLCV, and your live levels across the chart - the position's ENTRY,
  resting limit orders, the exchange SL / TP, the waiting Breakout level, Ladder start / end. The
  Pairs tab shows the spread by default and leg A's candles on demand. Indicators, off by default,
  are computed in the browser from the candles already loaded: `VWAP` (anchored at the UTC day),
  `EMA 20` and `EMA 50`, `SMA 20` and `SMA 50`, Bollinger Bands (20, 2) and `RSI 14` in a pane of
  its own.
- Charts, drawings, alerts. One, two or four charts at once (`Charts 1 | 2 | 4` in the chart's tools;
  the first follows the selected market, the others have a market and timeframe of their own).
  Drawing tools: a horizontal line, a trend line, a box, Fibonacci retracement (with 1.272 and
  1.618 when wanted) and extension, a parallel channel (with its middle line, extended right or
  both ways), text notes and the Long / Short R:R box; their points drag, style templates (color,
  width, dash, label) are named and set per tool, and the drawings are kept per market in this
  browser or window. The R:R box sizes from a risk in $ or % of equity through the order plan
  (size, margin, Est. Max Loss with fees, reward per target, up to four targets) and its Execute
  sends the entry with the stop and the take-profit ladder on the exchange: a Smart Maker at the
  touch, a capped level entry away from it, after a confirm or at once with 1-click unlocked.
  Price alerts: a right click on a price sets one (also from a drawn line); it watches the
  mark of a perp or the book mid of a spot pair, fires once as a critical alert (a system
  notification in the desk's window), is kept across restarts and listed in the Alerts tab;
  at most 64. The right-click menu also offers a buy or sell limit at that price (it opens the
  Smart Maker form with the price, or posts a post-only order when 1-click is unlocked) and opens
  the Breakout entry form with that level.
- Order flow from the desk's own recording. The `Flow` switch adds CVD (cumulative delta, in a
  pane of its own), Footprint (aggressive buying and selling at every price of every candle, drawn
  once the chart is zoomed in far enough), VPVR (volume profile of the visible range with the
  point of control and the 70% value area) and Heatmap (resting liquidity of the book behind the
  candles). They are computed only from trades and books the desk itself recorded, never from a
  candle's volume. The recorder keeps every public trade of the markets the desk follows and their
  books (20 levels, once a second) in a ring of segment files per network under
  `<config folder>/recording/<network>/`, in paper and in live mode: 64 MiB unless you choose
  1, 2, 5, 10 or 20 GiB in Setup -> Workspace -> Market data recording (`[recording] mainnet_gb` /
  `testnet_gb` in `kerf.toml`; taken up at once, no restart). In the week to 2026-12-09 one busy market
  such as BTC added about 101 MiB a day: at that pace 2 GiB holds about 20 days of it. It runs on a thread of its
  own behind a bounded queue and never blocks the core: what does not fit is dropped and counted
  (the top bar shows `REC <used>/<size>` and turns amber when records were dropped; a ring that
  is full is how a ring works and shows as neutral `REC 3.2 d`, the history it keeps). Where the
  desk was not recording (before the first record the ring holds, while it was closed, while the
  connection was down, or while a market was not followed) the views draw nothing, shade the gap,
  and mark on the chart where the local recording starts; they never fill it from candles. A
  restart or a lost connection leaves a hole in the coverage.
  `GET /api/record/status|trades|books|flow`.
- Reference quotes (opt-in). Switched on in Setup (Feeds & MCP, `Enable Read-Only Market Feeds`) or
  started with `--allow-reference-feeds`, the desk also reads the best
  bid and ask of the selected perp on Binance (`<COIN>USDT`) and Coinbase (`<COIN>-USD`) over
  their public WebSockets: read-only, no key, no account, no order. Only validator perps of
  Hyperliquid's own dex have a counterpart (no HIP-3 market, no spot pair, and the card says so).
  A `k` market (`kPEPE`, `kSHIB`, `kBONK`: a thousand tokens) is compared with Binance's USD-M perp
  `1000PEPEUSDT`, which quotes the same thousand tokens: the spot pair moves in steps of about
  30 bps at PEPE's price, coarser than the basis. A venue that does not list the asset shows "not
  listed", a region the venue refuses "region blocked" (Binance's HTTP 451 sends the desk to
  Binance's market-data-only endpoint first), a connection that dropped "reconnecting". The quotes
  show under the order book card's title while Pro metrics is on ("HL vs Ref (bps)"), as lines on
  the chart and with the basis in bps against Hyperliquid's mid. While it runs the header shows `Ref prices on
  (read-only)` and Setup lists the reference hosts contacted apart from the exchange's. It has a
  gate of its own: the two-host lock above is unchanged and refuses these hosts in every run
  without the option or the switch. The switch opens a dialog that says in three plain points
  what is read, lists the hosts and asks first (the focus starts on Cancel). Your choice is saved
  in `kerf.toml` as `reference_feeds = true | false` and applied in the running desk at once: the
  feeds start for the selected market, and turning it off drops them and closes their sockets;
  until you agree, every address outside the two Hyperliquid hosts is refused before it is
  opened. The command-line
  flag wins: while it is given the switch shows on and locked. `GET` and `POST /api/reference-feeds`
  (turning it on without `consent` is refused, `consent_required`). The Ghost line and the
  chart's other readers of these quotes follow the same switch.
- Aggregated Perp Pulse (opt-in, the same option). The selected perp on Binance (USD-M), Bybit
  (linear) and OKX (swap) beside Hyperliquid's own, and Coinbase's spot pair: price, basis in bps,
  funding per hour (from each venue's interval), open interest (Binance streams none) and 24 h
  volume, with the median price, Hyperliquid's premium against it, the other perps' funding
  weighted by their open interest, the total open interest and Hyperliquid's share. Read from the
  venues' public WebSockets (`fstream.binance.com` `/public` and `/market`, `stream.bybit.com`,
  `ws.okx.com`), never with a key. A venue that refuses the region shows "blocked" with the HTTP
  status. `state.pulse`.
- News-to-Trade (opt-in, the same option). A program of your own sends headlines to the desk,
  signed like the webhook (`POST /api/hook/v1/news`, `X-Kerf-Signature`); the News panel (`Alt + N`, a Labs module) shows them
  with the rules whose `news` trigger they match, and each has Buy / Sell buttons that open the
  Smart Maker form prefilled (they never send by themselves). The desk fetches no news itself; a
  headline trades only through a rule you armed, within its limits.
- Drag on the chart. The exchange SL and TP of the position and your 1-click limit orders get a
  handle on the right of their line (a waiting Breakout level and the two ends of a Scaled Entry
  Ladder are dragged too, as described above). Dragged, the line snaps to the tick and shows the
  new price, the distance from the entry in bps and %, and the PnL if it triggers; `Esc` cancels, and so does
  the pointer leaving the chart (nothing is sent and the line goes back to its order). While a line
  is held the price scale stands still (a chart on Auto is back on Auto when the line is let go).
  On release KERF checks that the order is still on the live order list (one filled or canceled
  during the drag is not moved: nothing is sent and a notice says so) and then the level (a stop or take-profit that would trigger at once against the mid
  or the exchange's mark, a limit that would cross the book, stale data, no request budget left:
  refused, and the line goes back). A stop is moved like Set SL (the new trigger first, the old
  one canceled once the new one rests); a limit order is canceled and placed again at the new
  price through the same certified fee path, once its cancel is confirmed. Moving the stop by hand
  under Auto-BE / trailing drops the protector's own move still on its way; moving it looser than
  a level the protector already set ends the protection, which would only pull it back.
- Favorites. Star a market to pin it on top of the market list; a filter next to the search
  shows only the starred ones.
- Market search and the start market. A desk with no market picked opens on BTC (then ETH,
  `xyz:NVDA`, `xyz:XYZ100`, the first of them that is listed); the market list opens on the class of
  the open market (Crypto). While the search field has text it looks in every class, so BTC is
  found from the HIP-3 tab: no class tab is lit then and the counts of the tabs stay as they were;
  a class pressed after typing narrows the search to it, and clearing the text returns to the tab.

- Moving the chart. Drag anywhere on the pane to pan in time and price at once (the first
  vertical movement switches that chart's price scale from Auto to manual, at the range on show);
  the wheel zooms time around the bar under the cursor, `Shift` + wheel pans, `Ctrl` + wheel zooms
  price; drag the price axis to stretch the price scale and the time axis to stretch the bars; a
  double click on the pane or on an axis returns to Auto. A small bar at the bottom right of every
  chart holds `Auto`, `Fit`, `Reset` (`Alt + R`) and `Lock` (the price-to-bar ratio: a time zoom
  scales the price range with it). A manual scale stays through new candles and study changes and
  goes back to Auto with a new market or timeframe. The first time a chart is shown a card names
  the four gestures; "Show chart tips" brings it back.
- Trading on the chart. `Shift` + click places a limit order at the clicked price on the passive
  side (buy below the last price, sell above), `Shift` + `Alt` + click a stop entry on the other
  side, with the Smart Maker form's size; a ghost line shows side, price and size while `Shift`
  is held. With 1-click trading armed the order goes out (a limit order is reduce-only while Reduce
  only is on in the order entry, and no stop entry is sent then), otherwise the form opens with the
  price. Resting orders, exchange SL and TP, take-profit rungs, waiting entries and the levels of
  a scaled grid are dragged by their lines; while a line is held its plate shows the price, the
  size in coins and USD, the distance from the last price in % and bps, and the estimated P&L
  after fees (for an entry: the average entry and size it would make). `Esc` lets go without
  sending. Dragging an end of a grid re-ranges it, dragging an inner level shifts the whole grid.

## Chart overlays, Live R:R and drag-to-modify

The chart's toolbar is Draw, Overlays, Panes, Flow, Studies, Replay and Charts. A fresh profile
shows nothing new: every overlay and pane below is off until you switch it on, the choices are
kept in the browser, and each overlay is one canvas layer fed from outside the page's render loop.
None of them sends an order.

- Overlays. Walls: the resting walls of the selected market's book (20 levels a side, what the
  book message carries), measured in dollars or as a multiple of the median level, drawn as a run
  for as long as a wall stays at its price while the chart is open; a popover sets the threshold.
  Whale Liq: the liquidation prices of the positions X-Ray has read, one tag per wallet carrying
  its name (see the names below), nearest first and capped, with tags at the chart's edge for the
  ones off the visible range. Ghost (lead-lag): a dashed line of Binance's or Coinbase's price of
  the same asset next to Hyperliquid's, tagged with the gap in bps; it needs the read-only market
  feeds, and its popover asks for the same consent Setup's switch does (nothing is requested
  before it). Whales: bubbles for the large prints X-Ray labelled, and a click opens the Whale
  Dossier card. My Fills: arrows for your own fills with their +5 s and +30 s markouts (the
  history is described below); a markout label is drawn only where it touches no other label and
  none of the tags on the price scale, and the tooltip of an arrow says its markouts when its label
  is left out.
- Live R:R box. A long or short box stretched on the chart from the entry to the stop and the
  targets. An on-canvas panel shows the size, the risk, the R:R, the net P&L at your VIP tier, the
  average entry, the estimated liquidation and the fee rates; the box has `EXECUTE`, flip and a
  close. The liquidation reads `liq ≈` and is an estimate: Hyperliquid's published formula, with
  maintenance margin at 1 / (2 x the market's maximum leverage) and, for a cross position, the
  account value less the other positions' maintenance margin; where the leverage of a market is
  not known it says `liq —`. When more than one position of the account stands on cross margin
  the estimate is marked as such (`≈ est., cross margin shared with N positions`): the account's
  value backs them all and moves with each. For a position that is open on the market the panel
  adds the exchange's own liquidation price (`liquidation_px` of the position state), which is not
  an estimate. The leverage and Cross or Isolated shown in the order entry are the account's, read
  from Hyperliquid (`activeAssetData`); the tooltip says whether they are the account's, this
  paper session's or the default. EXECUTE sends the entry with the stop and the take-profit ladder on
  the exchange, as the panel under the chart does: in Paper at once, in Live after a confirmation
  that shows the order's numbers unless 1-click is unlocked. The Tilt Guard's lock refuses it, and
  on a spot pair or in Bar Replay the box is only a drawing. The panel under the chart (risk in $
  or % of equity, entry, stop, targets, the numbers and its own `EXECUTE`) stands there while the
  box is selected: the chart gives it room out of its own height and keeps 340 px of candles, so
  at 1920x1080 nothing scrolls, and in a smaller window the centre column scrolls to it.
- Drawing tools. Draw shows six in one row (horizontal line or ray, trend line, zone, anchored
  VWAP, Measure, R:R) and `More` holds the rest. The magnet (`M`) snaps the crosshair and new
  drawings to a candle's open, high, low or close, and `Ctrl` turns it over for one gesture.
  Auto Key Levels (`L`) draws the previous day's high and low, the Asia (00-08 UTC), London
  (08-16) and New York (13-21) ranges, and POC / VAH / VAL of the visible range.
- Panes. CVD (from the desk's own recording, never from candles; the notes chip says so when the
  recording is off), OI + Funding in one pane, and Levels.
- Drag-to-Modify. A resting limit order, an exchange SL or TP, a take-profit rung or a waiting
  entry is dragged by its line. The line snaps to the tick, and to a candle's wick or body while
  the magnet (`M`) is on or `Ctrl` is held. Its plate shows the new price, the move in bps from
  where it was, the size, and the P&L after fees at the account's VIP tier: for a stop or
  take-profit what it would realize if it triggers, for a limit order the P&L of filling there
  against the position's entry when it closes or reduces it, and for an order that opens, its
  notional and fee. The cursor changes over a line that can be dragged. `Esc` lets go and sends
  nothing, and so does the pointer leaving the chart. The price scale stands still while the line is
  held, and an order that was filled or canceled during the drag is not moved (the order list is
  checked at the drop; a notice says why nothing was sent). On release, with 1-click trading unlocked the move goes out through the same route as
  before (`POST /api/orders/move`, which checks the level first); with it locked the desk's own
  dialog (never the browser's) asks first, with the move and the plate's numbers, and a No puts
  the line back.
- My Fills from the exchange. Opening a market asks `GET /api/fills/history?coin=` once, and again
  after 60 s while it stays open: the account's fills of the last 30 days from Hyperliquid
  (`userFillsByTime`, paged, newest 2,000 kept), merged with this session's fills without
  duplicates, so entries, exits and markouts stay on the candles after a restart. A fill from
  before this session shows what the exchange booked (direction, closed P&L, fee) instead of a
  markout. The answer is cached for 60 s per account, the read runs off the trading thread, and
  when it fails or there is no account (Paper) the overlay keeps the session's fills and says why.
- Crosshair Sync. With two or four charts on screen, the vertical time line of the crosshair
  follows the pointer on the other charts (the price line stays on the chart under the pointer).
  A `Sync` button in the chart tools exists only when more than one chart is shown; `Alt + Y`
  toggles it.
- Info line. The header of the active chart ends in one line: the funding rate per hour (signed,
  coloured), the countdown to the next hourly payment, the 24 h volume and the spread in bps, from
  data the page already has. When the chart is narrow it gives up items from the right (the spread
  first) and never wraps.
- Names in X-Ray. A wallet or vault shows, in order, your own tag, its watch-list label, a name
  from the built-in list, the desk's generic "whale", or its short address. The list has 200
  public vault and account names, compiled into the page from what Hyperliquid's own public stats
  endpoints (`stats-data.hyperliquid.xyz`, vaults and leaderboard) listed on 2026-12-01; the page
  never fetches it. Names that read like a private person's name are left out. Your tags
  (at most 500, 32 characters each) are kept in `kerf-prefs.json`, section `whale-tags`.

## Positions and stops

- Exchange stops. A stop attached to a task, or set from the positions table (Set SL), rests on
  Hyperliquid as a reduce-only trigger order, so it protects the position even if KERF closes or
  the internet drops. It is resized as the position grows or shrinks (the new stop goes out first,
  then the old one is canceled) and removed when the position is gone. `EXCHANGE SL ARMED` shows
  on the task card and in the order book. A stop-loss or take-profit an earlier KERF session left
  on Hyperliquid for a position you still hold is adopted at start and after every re-sync: it
  becomes a stop of this session with an id of its own (`stop#<id>`) and is dragged, resized,
  moved by BE and the protectors, kept by Cancel all and removed with the position like any other.
  It keeps the size it had (it shrinks with the position, never grows past that). One with no
  position on its side is left as it is (KERF never cancels it, you can) and adopted if such a
  position opens.
- One-click closes. Every open position has its row in the Positions tab: `Close` (the whole position), `Set stop` and
  `Protect` stand on the row itself; its three dots, the row's `More` popover, hold `25%`, `50%` and `75%`, which close that
  share at market, `BE`, `Reverse` and `Chase Exit` (on the Classic layout `50%` and `BE` stand on the row too): a reduce-only
  Smart Maker that follows the best bid or ask until the close is filled or you cancel it (while one works,
  `Cancel chase` stands on the row). The order book card of the market has one button, `Close 100%`. A Chase Exit
  never goes to market, so it pays no taker fee and takes no slippage - and it may not fill if
  the market runs away. The small `+IOC` switch next to it (off by default) turns the button
  into `Chase + IOC`, the Passive Chase Close below: the same passive close, which sends what is
  left as a reduce-only IOC once the book has run away by the threshold in the field beside it.
  These are the only close controls of a row: one set, each saying how it closes. A part worth
  under $10 cannot rest or be sent on Hyperliquid: those shares are greyed with the reason,
  `Close` (100%) always works. With 1-click trading locked each of them asks first, with the size and
  the estimated proceeds. Where the panel is too narrow for the table the row's actions stand on a line
  under its numbers, and under that width each position is a card. From three open positions each position is
  one line (market, side, size, P&L and its stop, then the row's actions); a click on the line, or Enter or Space on
  its chevron, opens the details (entry, mark with the liquidation price, notional with margin, realized,
  ADL rank and the exchange stop) and they stay open while the tab is on screen.
- Tilt Guard (Setup -> Risk & Execution; off by default). Five limits, each optional: a daily
  loss limit in dollars and / or percent of the day's starting account value, which locks new
  entries until the trading day ends; a number of losing trades in a row, which locks them for a
  cooldown; a size cap after a losing trade, which for a while holds back an entry several
  times larger than the one that lost; a number of trades a day (a trade is an opening on one market: an entry
  that waits is one already, and a basket or a pair is one on each market where it opens); and a closing time (UTC), when a
  hard guard presses Flatten all or, if you choose, only Cancel all (stops stay), and locks new
  entries until the day ends. KERF has to be running at that minute. A guard that is on without a
  limit says so, and one button fills in the usual ones (2% a day, a 30 min pause after 3 losses
  in a row, no larger size after a loss). `Soft` only warns; `Hard` refuses, the top bar counts the
  lock down, and the order forms say `LOCKED`. Before a lock the top bar shows the room left: the
  day's loss against its limit and the losing streak against its count (amber from 60% of a
  limit, red from 85%); a click on it opens these settings. It stands before every way of opening a position
  - forms, hotkeys, the chart, rules, scripts, the extensions API - and before no way of closing
  one: partial closes, Chase Exit, reduce-only orders, stops, Cancel all and Flatten all always
  work. A hard lock cannot be lifted from the desk: while it runs the settings can be tightened,
  not loosened. Orders already working when a lock begins keep working (Cancel all takes them
  off). Tilt Guard does not count fills made while KERF is closed, though the journal gets them at the
  next Live start. In Paper every start of KERF is a new
  account: the day's loss and the trades of the day count from zero again, a lock that is running stays.
- Positions. Next to its close controls every row has `Set stop` (`Move stop` while one rests; `Set SL` / `Move SL` on the Classic layout) and `Protect`; `Reverse` is in the row's `More` popover. A
  stop that closes the whole position covers what you add to it. After a restart of KERF too, except for what you add
  before KERF has read the open orders: the row then shows how much is covered, and `Cover all` covers the rest.
  A stop on a part of the position keeps its size, and so does `BE` on it: `Cover all` in the row makes it close the whole position. (The
  stop of a task that closed all of the position when KERF was started covers all of it from then on.) A
  partial close worth less than
  $10 is refused before anything is sent (Hyperliquid accepts a reduce-only order below $10 only
  when it closes the whole position); 100% goes through at any size. A sell of your own against a
  long is tied to it only with Reduce only on: without it, sells that together are larger than the
  position open a short with the rest (buys against a short, a long). BE moves (or sets) the
  exchange stop to the entry plus the round-trip fees, but only while the position is far enough
  in profit for that stop not to fire at once. Each row also shows the margin mode and leverage
  (`10x cross`), the margin the position holds, the liquidation price with its distance from the
  mark, and the ADL rank. Hyperliquid deleverages the users in profit with the highest index
  `(mark / entry) x (notional / account value)` first (a short's price ratio taken as
  `entry / mark`) and does not publish that queue, so the rank is an estimate from the documented
  formula: the order of your own positions in profit, 1 = deleveraged first.
- Quick buttons: `BE`, `25%`, `50%`, `Flip`. They sit in a small cluster at the right end of the
  position's entry line on the chart (shown when the pointer is near it); a row of the positions table has
  them in its `More` popover. `BE` moves the exchange stop to breakeven; its tooltip prints the stop price
  and the round-trip cost in bps the core sends with the position (`positions[].be`, 1.2.0: the
  very level a click sets, so the two cannot differ; `GET /api/positions/breakeven?coin=` gives
  the same preview and sends nothing). A refusal of BE is remembered for that position only and
  goes when it closes or reverses. The level
  uses the account's own exchange rates (the entry fee is what this session's opening fills
  really paid, KERF's fee included where a fill carried one, when they explain the position, else
  the taker rate; the way out is a stop, which pays the taker fee and no KERF fee). `25%` and `50%` close that share: by default as a Chase Exit
  (reduce-only, passive, never at market; `POST /api/positions/chase-exit` takes a `fraction`),
  or as a market reduce-only close (`POST /api/positions/close`) when the switch in the `More` popover of a
  position's row is flipped. `Flip` is Reverse and asks first unless 1-click is unlocked.
  `Ctrl + Alt + E`, `Ctrl + Alt + A` and `Ctrl + Alt + D` are the same three by key; Reverse has no default key.
- Passive Chase Close. `Chase + IOC` (Chase Exit with its `+IOC` switch on) closes the share
  passively with a reduce-only Smart Maker. Once the book runs against the position by the escalation threshold
  (30 bps by default, 2-500) from the touch the close started at, the chase is stopped and, when
  it is over, what it did not fill goes out as a reduce-only IOC within the 50 bps flatten cap,
  never larger than the position. Cancel all, Flatten all and Stop All drop the escalation with
  the chase. `POST /api/positions/chase-close`.
- 1-Click Reverse. Reverse on a row (or a key of your own: it has no default key, see [Hotkeys](hotkeys.md#hotkeys)) closes the position
  with a reduce-only IOC within a slippage cap (50 bps by default, at most 500) and then opens the
  other side with an IOC for the size the close actually filled, read from the fills and not from
  the request: a close that filled in part reverses that part, one that filled nothing reverses
  nothing, and less than $10 is not reopened. Each order is sent once, whatever happens to it.
  With `keep stop` on, the position's exchange stop and take-profit move to the new side at the
  same percent distances. It asks first unless 1-click is unlocked. One reverse per market at a time;
  Cancel all and Flatten all stop one that has not opened yet. If the answer to one of its orders is
  lost and no fill arrives, the desk asks Hyperliquid what became of the order. With no word on the
  close for 10 s the opposite order is not sent; with none on the opening for 60 s the desk says that
  it may have filled and that no stop was set for it. `POST /api/positions/reverse`.
- Bulk actions. Close losers, Close winners, Trim 25% and Trim 50% in the Positions tab's strip,
  each with a confirmation listing what it touches and a result dialog afterwards. They act on
  every perp position by its unrealized P&L (or the same share of each) like the close buttons
  would (a partial close under $10 is skipped for that market only); a leg of a running pair or
  carry and a market with a reverse or a chase close working are skipped, with the reason.
  `POST /api/positions/bulk`.
- Stress test. The Stress test tab moves every perp mark by -5, -10, -15, -25 and +15% (or by
  moves you type) and shows, per scenario, the P&L change, the account after the move, the cross
  equity and maintenance margin, their ratio and what would be liquidated, and the move at which
  the cross part would be liquidated. Maintenance margin is taken as half the initial margin at
  the market's maximum leverage (`notional / (2 x max leverage)`), as Hyperliquid documents it;
  cross positions share the equity outside the isolated ones, an isolated position stands on its
  own margin (read back from the exchange's liquidation price, on paper from the entry notional
  over the leverage). It is a linear estimate from the account's last read, not the exchange's
  liquidation engine. `POST /api/positions/stress`.
- Position protection. Auto-BE moves the exchange stop to breakeven by itself once the position
  is a set profit in percent or bps of the entry, or as soon as the first take-profit of its ladder
  fills, or whichever comes first. Breakeven is the entry beyond the round-trip fees at the
  account's own rates, plus an optional offset in bps; a breakeven stop that would sit on or past
  the mark (the market came back through it) waits until the mark leaves room. Step trailing
  follows the best mark at a set distance. Both move
  real reduce-only trigger stops on Hyperliquid and only ever tighten them. Trailing moves a stop
  at most once per 3 s and only by a step worth making (20 bps by default), so it lags a fast
  market on purpose. Both watch Hyperliquid's mark price, the one its triggers fire on; it can
  sit a few bps away from the middle of the book, and the Protect window shows it.
- Take-profit ladder. Instead of one take-profit, an exchange stop can carry up to 4 rungs: each
  a price or a distance from the entry and a share of the position (30 / 30 / 40, or 50 / 25 with
  the rest left to the stop). Every rung is its own reduce-only take-profit trigger on
  Hyperliquid, sized on the lot grid so the rungs never add up to more than the position. A rung
  that would be under the $10 minimum is refused when the ladder is set. After a rung fills the
  stop shrinks to what is left (the smaller stop is placed before the old one is canceled), and
  the other rungs are resized cancel-first, so the take-profits on the exchange never exceed the
  position. Drag a rung's line to move it alone; x on its order removes only that rung. Cancel
  all keeps the stop and its rungs; Flatten all closes the position and every leg goes with it.
- Trailing stop. The distance is set in %, bps or USD; it starts at once, at a profit or at an
  activation price. Each move needs the minimum step and the cooldown, so one position costs at
  most one placement and one cancel per 3 s, and the desk moves at most one stop per second over
  all positions (under 2 requests a second in the worst case; the rate guard holds a move when the
  budget runs low). A stop that would be at or through the mark is not sent: the one that rests
  stays, and a stop the market gaps through raises the usual alert. Dragging the stop while a
  trail runs: tighter, and the trail goes on from there; looser than the trail's own stop, and the
  trail is removed (it would pull the stop straight back). The trail's settings, best mark and
  last stop are written to `kerf-standing-<network>-<account>.json` next to the config (the best
  mark at most every 5 s) and put back after a restart, only onto the same market and side with a
  stop resting, and never looser than the stop found there.

## KERF Script, backtests and strategies

- KERF Script ([docs/kerf-script.md](kerf-script.md)): indicators and strategies written in
  a small vectorized language and run by the desk itself, over Hyperliquid's candles (up to
  5,000 bars), the settled hourly funding and the desk's own recording (delta, CVD, open interest,
  mark, oracle: no value where nothing was recorded). Automation (`F4`) -> Strategies holds
  the editor (errors with line and column), the 18 scripts that come with the desk, your own as
  `.kerf` files next to the config (import and export are those files), the inputs, and the
  plots on the chart (on the price or in a pane under it, markers, alerts raised on closed bars).
  The engine has no I/O at all and a budget of operations and memory.
- Backtests over the same bars: fills at the next bar's open, the account's taker fee (a
  backtest's orders take, and a taker order pays no KERF fee; a builder fee of your own can be set) and slippage on every fill, stops and targets from the bars' high and low (the stop first when a
  bar reaches both), funding at every hour held. Trades, equity, drawdown, Net P&L, max drawdown,
  Sharpe, Sortino, profit factor, win rate and exposure; the trades as CSV.
- Strategies on the account, only when you start one, and only with its three limits: the
  largest position, trades an hour, and the loss at which it flattens and stops. Evaluated once per
  bar that closed after it started, acting through Smart Maker, Scaled Entry or a capped IOC (the
  script's stop on the exchange) and Chase Close or a flatten, with every check the desk applies to
  its own orders. A strategy started in Propose mode places nothing: it proposes (below). Cancel all,
  Flatten all and Quit engine stop every strategy.
- Bar Replay on the chart: the history played bar by bar (1x-20x, a bar at a time) with a Replay
  Paper account of its own (market and limit orders, a stop, a take-profit ladder, the R:R tool),
  filled from the replayed bars only, apart from the journal and the analytics.
- Your own data in the Backtester and Bar Replay: import a CSV or Parquet file of bars (up to
  64 MiB and 200,000 bars, kept as `imports/<id>.json` next to the config, at most 32). Columns
  are found by name, any case: a time (`time`, `timestamp`, `date`, `datetime`, `open_time`,
  `t`, `ts`: unix seconds to nanoseconds by their size, or ISO 8601 in UTC), `open`, `high`,
  `low`, `close` (`o h l c`; a lone `price` or `close` makes flat bars), and when present
  `volume`, `buy_volume` / `sell_volume`, `oi`, `funding`. Rows that cannot be read are skipped
  and counted; a time given twice keeps its last row. Parquet is read by KERF's own reader (flat
  columns; PLAIN, dictionary, RLE and DELTA_BINARY_PACKED encodings; data pages v1 and v2; no
  compression, Snappy, GZIP or ZSTD with KERF's own Zstandard decoder), so a file from pandas,
  polars or DuckDB opens as it is. A backtest of an imported file uses the default fee rates and
  says so. `POST /api/import`, `GET /api/import`, `"dataset"` on `/api/script/*`.

## Rules, MCP and the desk

- No-code rules (Automation, `F4` -> Rules): a rule watches one market and, when its triggers turn true
  (ALL or ANY of up to six: price above / below, weighted book imbalance, VPIN, an absorption at
  the bid or ask, a whale print from X-Ray with its size, side and intent, a liquidation zone
  near the price, funding, spread, the position's P&L or side, a time window in UTC, a news
  headline, a move on a leading venue), fires up to four actions: an alert, a Smart Maker order
  (with an exchange stop), a close of part of the position, the market's cancel, Pause all rules,
  cancel makers, pause the Smart Maker (the last two are under
  [Crash Mode and the Anti-Snipe Shield](#crash-mode-and-the-anti-snipe-shield)). A rule fires on the edge,
  never on every tick, and only within its limits: a cooldown, fires in any 60 minutes, and the
  dollars its orders may send in any 60 minutes (required for a rule that orders). On a live desk
  a rule that is not armed for live alerts what it would have done instead. Orders go through the
  desk's own engines with every check they have. Pause all rules stops them all; Cancel all,
  Flatten all and the dead man's switch pause them too and say so. The matrix shows each trigger's
  live truth and reading, the fires this hour and the dollars sent. Kept in `kerf-rules.json`;
  `GET /api/rules`, `POST /api/rules/save|remove|enable|pause`.
- A local MCP server: an AI assistant on this machine can read the desk - a market's
  microstructure (OBI, VPIN, absorptions, the book), the recorded order flow and open interest
  profile, X-Ray's large orders and accounts, the trade journal's analytics, the portfolio's risk -
  and backtest a KERF Script. The server has thirteen tools. Eight read or compute: seven read the desk
  (two of them, `estimate_cost` and `explain_fill`, answer from the desk's one cost calculation:
  what an order would cost as a taker, as your own limit and as an algorithm's post-only order,
  and one fill of the journal taken apart),
  and the eighth, `run_script_backtest`, is off by default: it is offered only when the desk was
  started with `--mcp-allow-backtest` and Read-only (on by default) is switched off in Setup.
  Three belong to proposals and are offered only while Read-only is off: `propose_order`,
  `get_proposals` and `get_agent_scorecard`; two more, `propose_theme` and `propose_layout`, ask for a look of
  the desk and need the switch `May propose themes and layouts` (on unless you turn it off) as well (see
  [Themes](#themes)). An agent can only propose: no tool can place, change
  or cancel an order, and none can confirm, reject or change a proposal or its limits. A proposal
  waits on the desk until a person confirms it on the desk's own page, which no MCP token reaches
  (see [Agent proposals](#agent-proposals-the-agent-scorecard-and-connect-your-ai)). A test in
  `crates/kerf/src/mcp_tools.rs` fixes the list of the thirteen tools and the few requests of the core
  their code may send, and lets no tool that reads the desk take an order's size, side or price
  as an argument; the backtest reads candles and funding through the script API. Reading still
  hands data out:
  `analyze_trade_journal` and
  `get_portfolio_risk` answer with the account's own data (positions, P&L, the journal), a
  backtest's answer names the fee rates it charged (the account's own when the desk knows them),
  and the MCP client that asked passes the answer on to the model of its provider. KERF does not
  send these answers anywhere itself, it only answers the calls it gets; what reaches a model,
  and whose, is decided by the client you connect. Off until switched on in Setup -> Feeds & MCP; every call needs
  the token from `kerf-mcp.token` (rotate it there); every call is written to the audit log
  (`kerf-mcp-audit.jsonl`, also shown in Setup). Over HTTP at `POST http://127.0.0.1:8787/mcp`
  (Streamable HTTP, JSON answers, `Authorization: Bearer <token>`), or over stdio with
  `kerf --mcp --config <kerf.toml>` (with `--bind <address>` when the desk runs at another address
  than its config names), which Setup's copy button writes as a ready `mcpServers` block for an MCP
  client. Setup's Inspector calls a tool by hand: pick
  it, fill the form made from its input schema (refused on the page field by field when out of
  range; an argument that is a structure, such as a theme or a layout, is a JSON box that says
  under it what the schema says of it, and JSON that does not parse is refused with the parser's
  words, every line naming its argument: "theme is not valid JSON: ...", "coin is required"), run
  it and read the answer as a tree, with the time and size; the call goes through the same server,
  token and audit log as a client's.
- Keep Awake: Setup's switch keeps the computer from sleeping while the desk on screen runs (the
  screen too when asked), through `SetThreadExecutionState` on Windows, `caffeinate` on macOS and
  `systemd-inhibit` on Linux; the top bar shows it. Off by default, kept in kerf.toml.

- The Execution log shows `Orders and fills` in a new settings folder: the lines of an order's life
  (place, modify, cancel, close, move, stop, protect, trigger, batch, ladder, entry, ioc, reverse, bulk,
  basket, flatten, pair, copy), the fills, and every line that failed or was refused (a refusal of an
  order is part of the orders; a failed line of any engine is never left out; the emergency kinds - kill,
  panic, escalate, a stuck exit - always show). The desk's own notes (market list reads, the dead-man's
  switch, funding, the guards' notes, the automation API's housekeeping, the proposals' waiting lines)
  are behind the `Everything` choice, and the log says how many lines the view leaves out (`12 more lines
  hidden - show all`). A desk that was used before keeps showing everything until the choice is made;
  a saved choice is kept. The Alerts tab and the toasts are not affected.
- Markouts and the Scorecard. Every fill gets a post-fill markout at +5 s and +30 s in
  the execution log: green for a good entry, red for adverse selection, `...` while the timer
  runs. The Fee savings row of Desk Health opens the Scorecard: maker vs taker fees saved
  (net of the builder fee), book impact saved, the shield's retreats with the share the market
  confirmed and the adverse selection avoided, the average markouts, and the KERF fee paid next to
  the execution value. Export Session CSV writes every fill with its markouts. An `Agents` mode
  next to Scorecard and Journal is the Agent Scorecard (see
  [Agent proposals](#agent-proposals-the-agent-scorecard-and-connect-your-ai)).
- Execution Journal. Every fill (fee, builder fee, realized PnL, the mid when its order was sent
  and when its ticket was opened, the slippage against that mid, markouts at +1 s, +5 s and +30 s) and every finished task
  (saved against the taker, and for a TWAP against Hyperliquid's native TWAP) is appended to
  `kerf-journal-<network>-<account>.jsonl` next to the config
  (`kerf-journal-<network>-paper-<account>.jsonl` in paper mode), at most 8 MiB plus one rotated
  file, readable by your account only. The Scorecard's `JOURNAL` mode sums it per ticker for this
  session, 7 days, 30 days or everything, and `Export CSV` downloads the fills of that range
  (RFC 4180; a text cell that a spreadsheet would run as a formula gets a leading apostrophe).
  Fills Hyperliquid made while KERF was closed (a stop that fired overnight, a trade from another
  client) are written into it at the next Live start: those later than the last fill it holds,
  out of the newest 10,000 the exchange keeps. If they cannot all be read, the log says so and the
  next start reads the rest. They have the price, the size, the fee and the realized PnL, and no mid
  or markouts: KERF was not there to measure them.
- Funding. Live, every funding payment of the account is read from the `userFundings` stream and
  from `userFunding` (at start from where the last session's reads ended, after every reconnect,
  75 s after every hour, and when a position's `cumFunding` says one is missing), booked once
  whichever copy arrives first, and split between the pairs that held the position at that hour
  by the size of their legs; what they leave (a manual position, another task) is the account's.
  Paper settles its open perp positions at every hour boundary (UTC) at the market's own hourly
  rate on its oracle price. Each payment is a `funding` line in the journal, a `FUNDING` row per
  owner in both CSV exports (`funding_usd`, signed as the cash moved), a column of the journal
  table, and part of its net PnL: `sum(realized_pnl_usd) - sum(fee_usd) + sum(funding_usd)` of
  the perp rows is the change of the perps account value.
- Results. Review (`F3`) -> Results (`Alt+A`; the Analytics tab of the bottom panel on the Classic layout, also a pop-out) reads the Execution
  Journal of this network, mode and account for a range (this session, 7 days, 30 days, all
  time): the equity curve of the net P&L with its deepest fall marked, a calendar of UTC days,
  and the metrics: net, realized, fees, funding, volume, maker share, win rate, profit factor,
  average win and loss, expectancy, largest win and loss, max drawdown, best and worst day, and
  the Sharpe figure of the active days (the mean of their net over its standard deviation, times
  sqrt(365)). The net P&L of a fill is its realized P&L minus its fees (a spot buy's fee is in the
  tokens and is carried by the sale's realized P&L); a funding payment adds its USDC; unrealized
  P&L is not in it. A closing fill wins when its realized P&L beats its own fee. Days CSV saves the
  calendar, Fills CSV the fills of the range, and Copy card puts a stats card (range, net P&L, win
  rate, profit factor, max drawdown, fills, volume, network, mode) on the clipboard as an image
  drawn in the page; nothing is uploaded. `GET /api/analytics`.

## Agent proposals, the Agent Scorecard and Connect your AI

- The rule. An AI agent, or a KERF Script strategy started in Propose mode, can only propose. A
  proposal is one order with a reason in the agent's words; it waits on the desk, and nothing
  goes to the exchange until a person confirms it on the desk's own page. In Live nothing is
  ever confirmed by itself. The routes that confirm, reject or change the limits (`GET
  /api/proposals`, `POST /api/proposals/<id>/confirm`, `.../reject`, `POST
  /api/proposals/settings`, `GET /api/proposals/scorecard`) need the browser session, as every
  route of the desk's own page does: no MCP token, automation-API token or webhook reaches them,
  and the MCP tools have no way to name them (a test scans the code that faces an agent).
- What an agent can ask. `propose_order` takes a market, a side, a size in dollars, a method -
  `smart_maker` (a passive order that follows the touch, with an optional exchange stop),
  `limit` (a post-only order at a price) or `chase_exit` (a reduce-only passive close of part or
  all of a position) - a reason of at most 280 characters, and optionally `ttl_seconds` (5 to
  300). `get_proposals` reads the status of the agent's own proposals (pending, executed,
  rejected, expired, cancelled, failed), and `get_agent_scorecard` its own row of the Agent
  Scorecard; neither can decide anything. There is no market order: the three methods are the
  passive ones the desk already has.
- What a confirm does. It runs the same code as the order form's button for that method: stale
  data, Pause bots, Tilt Guard, the $10 minimum, the spot guards, margin and, for a limit order,
  the 1-click lock all apply, and a guard that would refuse the click refuses the proposal, which
  shows as failed with the guard's words. A proposal is decided at most once.
- Limits, set on the desk page only (Setup -> Feeds & MCP -> Agent proposals): $100 per proposal,
  $500 in any rolling hour, 10 waiting at once, one waiting per market (whatever name an agent gives itself), 45 seconds of
  waiting when the agent names no time (5 to 300; the agent's own time wins), and two presses
  for a size above half the per-proposal limit. A refusal names the limit and its value. A
  `chase_exit` is held to neither dollar limit and is not counted in the hour, so a limit can
  never leave you holding a position: it is capped to the position,
  starts a reduce-only order, still waits for you, and a position worth under $10 is refused (a
  passive close cannot rest under $10).
- The desk page. A notice under the header shows the agent (a strategy shows as "Strategy" with
  `script:<name>`), Paper or Live, side, size, market, method, the exchange stop, the reason
  (plain text), the estimated fee and slippage, a countdown, and Confirm and Reject with their
  keys (`Ctrl+Alt+O`, `Ctrl+Alt+I`; see [Hotkeys](hotkeys.md#hotkeys)). A size above the
  double-confirm limit needs two presses within 3 seconds, by key or by mouse ("Press again to
  confirm $80.00"). The notice stands over an open dialog (Setup, the Scorecard, the
  hotkey list) and steps aside from it where the window has room; a press on it does not close a
  popover such as the Scorecard; it covers no tab strip, header, order entry, markets
  list or positions panel, and it keeps off the right end of every chart in view (the last candle
  and the price tag on the price axis) where the window has a free place, so the price stays
  visible while you decide. When it is decided it leaves as one line that says what became of it
  ("Smart Maker started", "Not started: <the guard's words>", "Rejected", "Expired: not decided
  within 45 s", "Cancelled: by Pause bots"). Automation (`F4`) -> AI assistant lists what
  waits and the history with its outcomes, and filters by agent and outcome; in a narrow panel
  the reason gives way first, then the key chips (the keys stay in the tooltips), then each
  proposal becomes a card, so that Confirm and Reject are never cut off. Confirm is off, with
  the reason beside it, while the desk would refuse it (Pause bots, stale data, a window without
  control, a limit order while 1-click is locked, a Flatten all run still closing positions).
- Kill switches. Pause bots, Cancel all and Flatten all cancel every waiting proposal; Cancel all
  and Flatten all also hold the queue (a new proposal is refused) until Resume bots, whether or
  not the automation API is on, as long as an agent may propose. While a Flatten all run is
  closing positions nothing is confirmed, by you or by the auto-confirm.
- Auto-confirm in Paper. A switch in Setup (off by default) confirms proposals at once in a Paper
  desk, so an agent can run, and be judged, with nothing at risk; the header says
  `Auto-confirm - Paper` while it is on. A Live desk never auto-confirms: the core checks its own
  mode when it confirms, and Setup says "Never in Live".
- Agents are told apart by their MCP session (`Mcp-Session-Id`): two assistants connected at once
  keep their own names in the proposals, the audit and the scorecard. A client that sends no
  session id is served as "unknown (no session)". An agent's name and reason are untrusted text:
  cleaned, cut (40 and 280 characters) and drawn as text.
- What is written down. Every call and outcome is a line of `kerf-mcp-audit.jsonl` (also in
  Setup's list of the last 200 calls) and of the Execution log; `kerf-proposals.json` holds the
  limits and `kerf-proposals-log.json` the last 300 finished proposals with their fills. A
  proposal that was waiting when the desk was killed is finished at the next start as
  "cancelled: the desk stopped before it was decided" and is never sent.
- Agent Scorecard. The `Agents` mode of the Scorecard (the Fee savings row of Desk
  Health) has one row per agent: proposed, confirmed (by you, by the Paper auto-confirm), P&L
  after fees with what is still open marked apart, and volume; a row opens to its card: how long
  decisions took (median and 90th percentile), the fill ratio, fees, realized P&L, markouts at
  +5 s and +30 s, slippage against the mid and against a limit price, and, for proposals that
  were rejected, expired or cancelled, what the proposed size would have made had it been filled
  at the mid at the decision, valued 30 s and 5 min later (no fees, no slippage: the page says
  so). Only the fills of the order a proposal started, and its stop, are counted; a position
  closed another way is counted apart ("Closed by its own exit", "Closed elsewhere") and not
  valued. A number that cannot be known is a dash with the reason in its tooltip, never a zero.
  Paper and Live are never added together: the mode switch shows one at a time, this desk's own
  first. The range is Session, 24 h, 7 d (the default) or All. The desk keeps the last 300
  finished proposals. The same cards are in `GET /api/ext/v1/scorecard` (`agents`, read scope),
  in `GET /api/proposals/scorecard?range=session|24h|7d|all&mode=paper|live` for the page, and
  an agent reads its own with `get_agent_scorecard`.
- Strategies that propose. `Run as strategy` in KERF Script has a Mode, `Trade` (the default,
  as before) or `Propose`. In Propose the strategy places nothing: each order it would place is
  a proposal named `script:<name>`, with the signal, the bar's close and the plotted values as
  its reason. It can propose a Smart Maker entry (the script's `stop_loss_pct` becomes the
  exchange stop, fixed in price when proposed) and a Chase Exit of the whole position; a Scaled
  Entry, an IOC order, FLATTEN, `take_profit_pct` and a stop of 50 % or more are refused at the
  start in Propose mode, with the reason. The queue's limits, time to live, clearing and
  scorecard apply as for an agent; a rejected, expired or cancelled proposal leaves the strategy
  flat, and it asks again on a later signal. At its loss limit it stops and proposes a Chase
  Exit of the whole position instead of flattening. Starting a strategy needs the window that
  controls the desk.
- Connect your AI. Desk Health has a `Connect your AI` row (the
  command palette has it too, and Setup -> Feeds & MCP opens it from its first card). Three steps:
  switch `MCP server` and `May propose orders` (the same two settings as Setup's MCP switch and
  Read-only, the other way round; on a Paper desk with MCP off the first step is one `Turn on`
  button that switches the server on and lets an assistant propose, and then the test of step 3
  runs by itself; a Live desk keeps the two switches and has no combined button), copy the
  `mcpServers` block for a desktop assistant (the HTTP form, under "My assistant uses HTTP
  instead", is folded) or the HTTP form with its token (the token is never drawn on the page beyond its first characters;
  Copy fetches it for the clipboard), and `Test connection`, which runs initialize and
  tools/list through the Inspector's channel and says in words what the assistant can do and
  cannot, and what to do when the test fails. The panel ends with the paper offer: run an agent
  in Paper with auto-confirm, read its scorecard, then let it propose in Live under your
  confirmation.

## Accounts

- Account modes. Manual (standard), Unified Account and Portfolio Margin are detected
  (`userAbstraction`) and their collateral is read where each mode keeps it. Setup and the account
  menu show the mode and the available balance.
- Sub-accounts. Save several named accounts and switch between them from the account menu in the
  top bar (arrow keys and Enter work there too); it shows each account's role, the account mode and
  the free balances. A sub-account is traded by its master's agent (`vaultAddress`).
  `Ctrl+Alt+1` .. `Ctrl+Alt+9` switch to the saved account of that number.
- Several desks at once. Each account has a desk of its own, and several run in one KERF: a
  switch away from an account whose desk has work (a task, a guard watch, an exchange stop or a
  protector; or a part in the copy) leaves that desk running in the background with its engines,
  stops, dead man's switch, journal and standing file, and switching back brings the same desk to
  the front, in the mode it ran in. Once such a desk has no engine, bot, order or position left, it
  closes by itself and its place is free again; one that you started in the background, or that takes
  part in the copy, stays. While the desk on screen takes part in a copy that runs, its network, mode
  and agent key do not change: stop copying first. A desk with nothing to do stops on the switch, and the account
  switched to starts on a fresh desk of its own. The Desks tab lists every desk (mode, engines at
  work, equity, P&L, positions), starts a desk of another saved account in the background (in
  Paper: Live is confirmed on screen for each account) and stops one; the top bar shows how many run.
  At most 3 run at once (it was 8 before 1.2.2): each desk holds three WebSocket connections and
  Hyperliquid allows an IP address 10, so three desks hold 9 and one is left for `kerf record`
  or another tool; a fourth is refused with that reason. (Only WebSockets count against the 10.
  The desk's REST reads go over HTTP/1.1, one connection for each read in flight together, and it
  keeps at most four of them idle, so a started desk holds 7 connections to the host: 3 WebSockets
  and at most 4 idle HTTP ones.) A desk in the background says nothing
  to the page or the automation API
  and leaves the market data recording to the desk on screen; each desk tags its orders with a
  session tag of its own, and desks of one agent key share one nonce counter.
- Multi-Account Desk (Copy / Lead). The Desks tab, its palette entries and this block exist only
  while two or more accounts are saved: with one wallet none of it is on screen. One leading
  account and 1 to 7 followers in the settings, of which 2 copy at once since 1.2.2 (a follower
  that copies needs a desk and 3 desks run at a time: a copy with more switched on is refused at
  Start copying and says how many desks it needs), each through its own desk and its own
  trade-only agent; no key and
  no order leaves this machine except to Hyperliquid. Started by hand (off at every start of
  KERF), it mirrors every fill of the leader on the followers: the part that opened as an
  IOC within a slippage cap (30 bps by default), and a close as a reduce-only IOC of the same part
  of what the copy opened (the leader closes half of its position, the follower half of its copied
  one; a full close takes all of it, whatever either balance is by then). A position the follower's
  person opened on that market stays: a close by hand takes that part first, and the copy opens
  nothing against it (an account has one position on a market, so that would close it). Fills of
  one IOC burst go out as one order; an open under $10 waits for the next copy, a close under $10
  for the next close. Each follower gets its orders on its own, so one that refuses, lags or stops
  changes nothing for the others. One that lost more than its loss limit since copying started (by
  its equity or by its trades, so in Paper too) copies no new entries and still closes when the
  leader closes. The status lists what was copied, skipped and failed per follower, with the
  reasons.
  - A close that did not go through is owed (since 1.3.1). KERF sends it again until what it copied
    from that leader is closed, also after copying was stopped, by you or by a loss limit. After a
    minute it raises an alert, then tries every 30 s and repeats the alert every 10 minutes. While a
    desk owes a close, it is not stopped and does not change its account or mode. You can end it
    yourself: close the position by hand, or use FLATTEN ALL. What is left under $10 beside a
    position of your own is too small for Hyperliquid to close: KERF says so once and leaves it.
  - After a restart KERF still knows what it copied. It first reads the trades made while it was
    closed (Start copying asks you to wait for that), and goes on with a close it owes once the desk
    is in Live again. If Hyperliquid does not list all of those trades, or another version of KERF
    ran in between, KERF closes nothing it is not sure of and names the markets to check. A
    position copied by a version before 1.3.0 counts as your own, and the status says so.
  - Sizing per follower: Equity % (its share of the leader's equity) or a fixed multiplier, with
    the presets `0.5x`, `1x` and `2x` and Custom (0.01x to 10x); a cap per trade in dollars, a
    largest position and a loss limit can be combined with either.
  - Preview. For the leader's last fill, or an example, each follower's own desk works the order
    out as it would a real one and shows what it would do and why a size is clipped (by the cap or
    its own limits) or skipped (under the $10 minimum); nothing is sent.
  - One risk contour for the group: a shared daily loss limit over the leader and every follower
    (realized P&L after fees of the fills the desks saw since 00:00 UTC, plus unrealized). When it
    is crossed, copying stops, every account's resting orders are canceled and, unless that is
    switched off (it is on by default), every account is flattened; the reason is written to every
    desk's log and shown on the page. Until that is done, a switch of network, mode or agent key and the
    end of a desk are refused. A desk that does not answer does not stop the watch: the others
    are judged every second with the last figure of the silent one, and KERF names it to you. An answer
    that comes late counts from the next second on. After ten unanswered seconds a gain in that figure
    no longer covers a loss of the others; a loss in it still counts. What an account realized before
    00:00 UTC is not counted, whether its desk answers or not.
  - Flatten all accounts (two-step confirmation, also in the command palette) cancels and
    flattens every desk of the group in parallel, each through its own desk and guards, reports per
    account what happened and stops copying. An account that is slow or refuses holds up no other,
    and no copied order is sent after it. It includes followers that are switched off, and names an
    account of the group that has no desk running: nothing was closed there. An account is called flat
    only when Hyperliquid was asked for it after the press and answered; otherwise the report says that
    it is not known.
  - A follower is armed only when its agent key is on this machine and approved on the exchange (a
    Paper desk sends nothing and needs none): the page says which account lacks what and links to
    that account's Setup step. A copied order crosses the book, so it carries KERF's code at a fee of 0:
    a follower pays the exchange's fee alone.
  - Tested against the local mock exchange with a leader and three followers: a follower that
    refuses or lags, partial fills of the leader, the leader reducing while a follower holds less,
    reduce-only closes never opening, a close copied while the follower's account reads are
    refused or its snapshot is late, the group limit crossed in the middle of a burst of fills,
    Flatten all accounts while copies are in flight. Not run with real accounts.
  - A close is not cut to a late snapshot (since 1.2.2). A follower's desk takes its own fills from
    the stream at once and counts its copied orders still on their way, so a close that follows an
    entry within a moment, or comes while the follower's account reads are refused with HTTP 429,
    is copied in full. A close the desk cannot send yet is kept and sent when it sees the position.
    A follower that still holds a position 15 s after its leader went flat is listed on the Desks
    tab with an Align button that closes it.
- Sub-accounts block. When the account on screen is a master with sub-accounts, the Desks tab and
  Setup's Advanced section (Saved accounts and sub-accounts) list each one with its name, short
  address and equity (its perps wallet plus its spot USDC) and an `Add to Multi-Account Desk`
  button. It saves the account if it is not saved yet (it never switches the desk to it) and adds
  it as a follower that is switched off, at a fixed 1x with no cap. It is refused while copying
  runs, for a follower already in the desk, for the leader itself and past 7 followers, each with
  the reason. The balances are read off the trading thread (`subAccounts` with the states it
  carries, else `clearinghouseState` and `spotClearinghouseState`, each ended after 5 s); one that
  cannot be read shows no number. It is asked once per master, kept for 60 s, and hidden when there
  are no sub-accounts. `POST /api/copy/followers/add`.
- Accounts overview. Setup's Account step and the top bar's account menu list every saved account
  of the network (at most 20) with its value, margin in use, withdrawable, open positions,
  unrealized P&L and spot USDC, sortable, with a switch per row. All of them are read at the same
  time with `clearinghouseState` and `spotClearinghouseState` when the view opens and every 30 s
  while the page is visible; a figure the exchange did not give shows as missing, and an account
  that could not be read says why. The figures are those of the validator perps and spot USDC:
  HIP-3 dexes keep clearing states of their own, shown for the active account.
  `POST /api/accounts/overview`.
- Sub-account discovery. Find sub-accounts asks the exchange for the sub-accounts a master
  address owns (`subAccounts`) and saves them under names you can edit, one by one or all at once.
  Each row also carries the sub-account's equity and withdrawable USD (null when unread), whether
  it is saved and whether it is in the Multi-Account Desk. `POST /api/accounts/discover`.
- One nonce source per signing key. Every client signed by the same agent key in the process (the
  engine's, the cores of its sub-accounts, the paper core's throw-away key, the command-line
  helpers, the onboarding signatures) draws its nonces from one shared source, so two of them
  never send the same one: Hyperliquid refuses a nonce it has seen from that signer.

## VIP fee tier and the Execution Leak Audit

- Fee tier. KERF's builder fee follows the account's 14-day volume on Hyperliquid (the schedule
  is under [Fees](fees.md#fees)). Setup, Account & Mode shows it in a `VIP Fee Tier` card once an account
  is connected: the tier, what KERF's fee is now, the 14-day volume with a scale to $25M (Pro) and
  $100M (Desk), the state of the referral code `KERF` (Bound, Not bound, Another code, Cap reached,
  Not read), the link <https://app.hyperliquid.xyz/join/KERF> and the rules in words under `How the
  fee works`. `Apply Code KERF` appears only while the account has no code: it signs `setReferrer`
  with the approved agent (Live only; Paper refuses and says to switch to Live or use the link; any
  other code is refused; an account already bound to KERF sends nothing; one bound to another code
  is told so; the exchange's own refusal is shown in its words). The core reads the two numbers off
  the trading thread - `referral` (the code and the account's cumulative traded volume) and `userFees`
  (the last 14 `dailyUserVlm` rows) - when the desk starts and every 10 minutes (after a failure
  30 s, doubling to 10 minutes; a minute's rest after any HTTP 429), and keeps them in
  `kerf-fee-tier.json` next to the config. Numbers that were never read, or are older than 24 hours,
  count as Standard: the fee is charged rather than assumed away. Every order that carries the
  builder code (a post-only order of an algorithm, see [Fees](fees.md)), the paper engine's
  simulated builder fee and the estimates (the ticket's fee line, the R:R box, the breakeven stop)
  follow the tier; `GET /api/fee-tier`, `POST /api/referral/apply`; `hello` carries
  `builder.vip_tier`. The approval you give once is unchanged: 0.005% covers every tier.
- Execution Leak Audit. The results have a section under their toolbar, folded to one
  sentence for the range you chose (this session, 7 days, 30 days, all time): `Main leak this
  session: adverse selection after maker fills, $9.40 (1.04 bps)`, `No measurable leak` or `Not
  enough fills yet`. Open, it shows four cards worked out from the Execution Journal: Maker vs
  taker fees (fees paid, in bps of volume, the maker share, what the maker fills saved against the
  exchange's taker rate, `KERF fee saved` - KERF's fee at the Standard schedule minus the fee
  charged: your VIP tier's discount and the emergency closes, which carry no KERF fee - and what
  every fill would have cost as a Standard-tier taker), Adverse selection (the +5 s and +30 s
  markouts of the maker fills, as a cost), Funding impact (paid, received, net) and Slippage & stop overrun
  (a taker order's fill against the mid when it was sent; an exchange stop's fill against its
  trigger price). The main leak is the largest positive cost of the five; its card carries one line
  of advice, never a promise. A cost is a red minus, a saving a green plus. A number the journal
  does not hold is a dash, never a zero: journal lines gained `decision_px` and `trigger_px` in
  1.1.0, so slippage of older fills is not measured. A market the desk no longer knows is left
  out of the three savings figures. `GET /api/analytics/tca?range=session|today|7d|30d|all`.
- The estimate before the order. On the new desk the ticket's line under the size says what the
  order would cost the way it is about to be sent, when it would be done and how likely it is to
  fill as a maker, with the other way beside it: `Smart Maker ≈ $0.21 · ~25 s · 80% | taker $0.45`.
  It is an estimate, not a quote, and its tooltip says so and how it is made: the middle outcome
  (half of such orders cost less) of fees plus the price against the mid now, from the book, your
  fee rates and the last minute of the market's tape. A press on the line opens the three ways
  side by side - a taker order, a Smart Maker at the desk's urgency, a Passive TWAP over five
  minutes - each with dollars, bps, the time half of such orders are done within, the chance, and
  the range half of them land in (the quartiles); the way the ticket would send is marked, and the
  cheapest of those that keep the urgency's deadline is named `cheapest`. The time and the chance
  appear once the desk has read a minute of the market. The same three ways are the `outlook` of
  `POST /api/cost/estimate` and of the MCP tool `estimate_cost`.
- The receipt after the order. Every order the desk could estimate leaves its estimate in the
  journal, and its fills carry the estimate's id. `Receipt` on a fill of the Execution strip (and
  `GET /api/cost/receipt?est=`) puts the two next to each other: cost, bps, fees, price against
  the mid and time, by estimate and by fact, with the difference; how much of the price was the
  market's own move while the order waited (the price of the wait, which no estimate names ahead)
  and what the cost was apart from it; whether the cost landed inside
  the range the estimate gave; what a market order was estimated at then; and where the price was
  30 s after the fills. The Costs page of Review counts the receipts of its range together in one line -
  `Estimates against the fills: the middle miss is 0.2 bps over 143 orders; 52% landed inside the
  estimate's range` - so the estimate is held to its own record (`GET /api/cost/accuracy`).
- Today's counter. The top bar carries the day's result, after fees; its hint has the
  fees of the day's fills, and what the maker fills among them saved against the taker fee of the
  same size, after everything they paid. The day begins at 00:00 UTC unless you choose another
  hour (`Day starts` on the Costs page of Review); the journal's rows from before the session are
  counted too. `GET /api/cost/today?start_h=`.
- Costs, a page of Review (`F3`). For the day, the week or the month: what you paid to trade,
  in dollars and in bps of the volume, line by line - fees, the spread, slippage, funding, the
  overrun of stops, priority fees - with the largest part named, the same sum by market and by
  hour of the UTC day. Under the lines, apart and in no sum: where the price was 30 s after your
  limit orders filled, a hint about the moment and not a payment. (The file's `total_usd` leaves it
  out too; the route's `total_usd` adds it.) A line nothing was measured on is left out. `CSV` downloads it (`GET /api/analytics/leaks.csv`); `Share card` is the
  range in bps with the markets' names and nothing else - no dollars, no volume, no address, no
  account - and Share mode shows the whole page that way. `GET /api/analytics/leaks?range=today|7d|30d`.
- Slippage per trade. The Execution strip and the Execution Journal have a `Slip` column: the
  fill against the mid when its order was sent, in bps of the fill (a dash where the journal does
  not hold that mid). A press on the column's head sorts by it - the worst first, then the best,
  then the order of time again. Results, the journal and the audit have a `Today` range next
  to Session, 7D, 30D and All.
- An agent's proposal shows the same estimate. The card of a pending Smart Maker proposal
  carries the ticket's line for the order it asks for - the way, the cost in dollars and bps,
  the time, the chance, and a taker's cost beside it - made again from the market as it is while
  the card waits, so the person decides on the price of the decision before confirming.

## Headless desk, bots and intents

- A bot written for Hyperliquid's API (Freqtrade, CCXT, the SDKs) connects by its address, with no intents: [Connect a bot: the quick start](bots-quickstart.md), the reference [bots.md](bots.md). The Bots mode (F8) shows them.
- `kerf run --headless --api --paper` runs the desk with no window and no browser, for a server or
  a bot's machine. While no page is attached the core builds nothing for one, so an idle headless
  desk is its engines and market data. `kerf attach` opens a page on it, signed in, at any time.
- Intents. A program on this machine says what it wants, not how: `POST /api/ext/v1/intents` with
  `smart_maker`, `chase_exit`, `scaled_ladder` or `twap`, idempotent by its own `client_id`. The
  desk's own engine does it through the path of the button on the page, with every guard. `GET
  /intents` and `/intents/{id}` give the state, the filled size, the average price, the fees and
  the engine's last words; the stream carries `intent` and `bots` events.
- Pause bots. The bots chip in the top bar exists only while a program has a task running
  here, or the API is on in a headless desk. It lists the tasks (progress, the program's own id)
  and has `Pause bots` and `Flatten all`; both are in the command palette. A pause makes the
  API's tasks stop quoting and pull their resting orders (positions and exchange stops stay); new
  intents answer `409 bots_paused`; cancels, closes and Flatten all are never held. A scaled ladder
  cannot be put back once pulled, so the pause ends it. A pause always says why it is on - asked
  for, the start-up check found something on the account, the kill switch, or the agent wallet
  gone - beside Resume bots on the chip and as `pause` in the API (1.2.2).
- The guide, the routes and a standard-library Python client (`kerf_client.py`, also copied in one
  click from Setup, Feeds & MCP, Python starter client) are in [docs/extensions.md](extensions.md) and
  [docs/openapi.yaml](openapi.yaml).

## Crash Mode and the Anti-Snipe Shield

- Crash Mode. The core counts the book updates and prints of its trading feed per second against
  a slow baseline of its own. It enters at 250 events a second and at least four times the
  baseline, held for 300 ms (after 20 s of learning at the start of a session), and leaves when the
  rate has stayed under half of that for 8 s; after 15 minutes the rate that is left becomes the
  new baseline. While it is on, the core pushes the secondary topics (tape, candles, mids, the
  market list, the radar, the rules view) four times less often, and the page repaints the panels
  that are not on the order path together, about 16 times a second from one timer, with the chart's
  heavy effects (heat bands, bubbles, the ghost line, footprint redraws) off. The page enters the
  mode by itself too when its own frames stay slower than 70 ms for 3 s. What is not slowed: the
  selected market's top of book, positions, orders, the engines, the order ticket and the
  emergency buttons. Requests and the account's own streams are handled before queued market data,
  so a Cancel all is not queued behind a backlog of book updates (core test, debug build: 40,000
  queued book updates, then Cancel all, answered after 2 of them). A `Heavy data` badge shows in the
  top bar; Setup, Risk & Execution has Auto (the default) and Always off, which still measures the
  surge and slows nothing. `GET` and `POST /api/crash-mode`.
- Anti-Snipe Shield. A rule trigger, `reference_move`, fires when a leading venue's price (Binance,
  Coinbase, Bybit, OKX, or any of them) of a leader such as BTC or ETH moves by at least a number
  of bps (1 to 2,000) inside a window (100 ms to 30 s), up, down or either way. It is judged when
  the quote arrives, not on the rules' one-second tick, from the leader's extremes kept in 25 ms
  buckets; at most three leaders across the enabled rules. Two new actions: `cancel makers`
  (scope `alts`, every market but the leaders the rule names; `all`; or the rule's own market)
  pulls the desk's resting maker orders, a ladder's entries (its take-profits stay) and your plain
  limit orders, never a stop or take-profit; and `pause Smart Maker` for 1 to 300 s stops new
  quotes and pulls the resting ones, with positions and stops untouched, and ends by itself. The
  rules' usual limits apply (cooldown, fires an hour, live arming). Without the read-only market
  feeds the rule says `needs Read-Only Market Feeds` and never fires. Setup, Risk & Execution has
  three presets, all off, each an ordinary rule that Automation -> Rules lists and edits: BTC shock
  (Binance), 15 bps in 2 s, cancel the makers on every market and pause 10 s; ETH shock (Binance),
  20 bps in 2 s, cancel the makers on every market and pause 10 s; Coinbase lead (BTC), 12 bps in
  1.5 s, pause 5 s. Their cooldown is 10 s and they fire at most 30 times an hour. Binance is read
  from its USD-M futures `bookTicker` (`fstream.binance.com`), whose quotes carry the exchange's
  event time `E`: the window is counted on that clock, so a socket that stalled and hands over
  its backlog at once does not read as a fast move, and a real impulse right after a pause is
  read on its first quotes. A stream without an event time (Coinbase; Binance's spot pair when
  the futures host refuses the region) is judged by arrival and waits 250 ms after a hole in its
  own data. They have not met a real exchange, and a reaction in milliseconds on the
  desk is not a promise about where an order stands on the exchange's book.
- The Shield's status is one word from the core (1.2.0). The chip in the header of Order entry
  prints `state.shield`, worked out in one place from the feeds, the rule book, the pause and the
  leader feeds; the first of these that holds: `Shield BOOK ONLY` (the read-only market feeds are
  off, so the Shield reads the Hyperliquid book alone and its rules cannot fire; it said `Shield NO
  FEEDS` before 1.2.3), `Shield OFF` (no Anti-Snipe rule is on), `Shield PAUSED` (the rule book is paused: by
  Cancel all, Flatten all, the dead man's switch, a rule or you - one click on the chip, or
  `Resume` in the banner under the header, resumes it), `Shield DRY (alerts only)` (no rule is
  armed for a live desk), `Shield DEGRADED (fallback)` / `Shield DEGRADED (feed down)` (a leader
  a rule reads runs on the fallback stream, or is not live, with the reason), and `Shield ON`
  only when the feeds are direct and live, a rule is on, nothing is paused and the rule is armed.
  A preset's row prints the rule's own status (`DRY`, `PAUSED`, `ARMED`), so it cannot say
  `ARMED` under a chip that says `DRY`. The chip's tooltip and Setup -> Feeds & MCP print the
  host each leader is really connected to and the clock its quotes are judged by:
  `Leader BTC: fstream.binance.com · event time E · live`, or
  `Leader BTC fallback: stream.binance.com · local time · live`.
- A slow link is said. With a median exchange acknowledgement of 600 ms or more, or five pings
  of the trading socket in a row of 600 ms or more, an amber badge stands by the Shield chip, in
  the Smart Maker form and in the header's connection: `High RTT (~X ms): Anti-Snipe & Smart Maker
  need a low-latency VPS (< 50 ms) to beat CEX impulses`; from 1000 ms it says `Slow` in place
  of `High RTT`. 250 to 400 ms is normal for a desk outside Asia and is shown without a warning
  (it used to turn amber at about 300 ms). It warns; it blocks nothing.

## L2 Replay Lab

- Record. `Record` in Review (F3) -> Replay on the desk of 1.3; on the Classic layout, in a collapsed `L2 Replay Lab` block of its Scripts tab, or `kerf record --coin BTC --minutes 30`, writes every book and best-price
  update the desk receives for one market (the `l2` book feed, about every 550 ms on mainnet, and
  `bbo`, about every 80 ms: [docs/api-spec.md](api-spec.md) section 4) and every trade, not
  one book a second, into a `.kl2` file in `recordings/` next to the config. Public market data
  only: no account, no key. The format is versioned: a header (market,
  tick and lot size, network, start), frames of about a second or 64 KiB that each stand alone (the
  first book whole, later updates as differences) with a CRC-32 each, compressed with KERF's own
  Zstandard encoder (checked against the in-tree decoder and Python's `compression.zstd`), and an
  end frame with a summary. A truncated file is read up to its last whole frame and says so.
  Writing never holds up the core: frames pass a bounded queue to a writer thread, and one the
  queue refuses is dropped, counted and written into the next frame. One recording is capped at
  240 minutes or 256 MiB and the folder at 2 GiB; past that a new recording is refused in words and
  nothing is deleted behind your back. The panel lists recordings with market, length, size and
  drops, and can delete one or open the folder. The archive of a release carries half an hour
  of the real BTC book (`examples/recordings/BTC-sample.kl2`): while that folder stands beside the
  program it is in the list as `Sample`, so Replay and a bot on REPLAY can be tried at once. This is not the always-on recorder behind the
  Flow views (`recording/<network>/`, one book a second in a ring of 64 MiB or the size chosen in Setup).
- Replay. `kerf replay <file>` or the panel runs a deterministic simulation: no clock, no network,
  no randomness, so the same file and settings give the same numbers. What trades is the desk's
  real Smart Maker (as the desk configures it) or a plain post-only order joining the best price.
  An order joining a level stands behind the size shown there when it arrives; trades at that
  price eat the queue ahead of it first; size that leaves a level without a trade is a
  cancellation split between ahead of and behind your order by a stated model (`proportional` by
  default; `pessimistic` takes from behind you first and `optimistic` from ahead of you, shown for
  comparison); a trade or a book move through your price fills no more than the size that came
  through. Latency (one way, 50
  ms by default) delays every order, modify, cancel, answer and fill, so a cancel can lose the race
  to a fill; a post-only order that would cross is refused. Fees are those of a tier (standard,
  pro or desk, with the referral flag). The report gives the fill rate (orders and size), the net
  P&L after maker and builder fees marked to the last mid, the maximum drawdown, the +5 s and +30 s
  markouts of the fills in dollars and bps, the requotes, rejects and lost cancel races, and a
  table of the fills; `--json` for a program. The panel can run one tape at 0, 50 and 200 ms side
  by side.
- What it is not. The recording has no oracle, so the shield's oracle signal is not replayed, and
  the number of orders at a level is not recorded. A replay is a model of your settings on a
  recorded tape, not a promise of fills: how the real exchange orders a queue is not something it
  captures. It is a conservative L2 approximation, not L3 FIFO matching: it has the size at each
  price level and the public trades, not the orders one by one, so your place in a queue is
  estimated. An order is filled only when trades eat the queue ahead of it or the price trades
  through its level, so a touch that bounces first is not filled, and the fills that remain lean
  toward the ones the price keeps trading through. Only the pure fill-through queue (`pessimistic`,
  PESS.) makes the adverse-selection numbers (the markouts) an upper bound on toxicity, not a
  forecast. With the default (`proportional`, PROP.) and `optimistic` (OPT., for comparison only)
  the place in the queue is an estimate and the real adverse selection may be higher than shown.
  The panel says this in a note under its header and, under the markout bars, in the sentence of
  the queue model the result on screen was run with (not the one the control shows now); a result
  whose settings were changed after its run is marked `STALE` until they are put back or the
  replay is run again, and a line says the settings it was run with. Fills are partial against the
  tape (a print at the order's price fills it only with what reaches it past the queue ahead; a
  move through the price fills no more than the size that came through), so `Size filled` is an L2 estimate, not L3
  precision, and the panel says so under the numbers. Routes: `GET /api/l2/status`,
  `/recordings`, `/replay`; `POST /api/l2/record/start`, `/record/stop`, `/recordings/delete`,
  `/open-folder`, `/replay/start`, `/replay/cancel`.

## Desk controls

- Risk controls: Cancel all (`Ctrl+Shift+X`) and Flatten all in the top bar (hold it for half a second, or two clicks;
  with `Instant Flatten (no confirm)` on in Setup -> Risk & Execution, off by default, its key
  `Ctrl+Shift+F` flattens at once), the dead man's switch and the rate guard in Desk Health, and Quit engine in the `...` menu, which
  cancels KERF's working limit orders and disarms the dead man's switch but never touches Exchange
  SL orders, positions or orders you placed by hand. One exception: if an opening order of a bot could not be
  taken off, the switch, when it is on, stays armed, and it removes every open order of the account. `Ctrl+C` in the console does the same. The
  exchange-side dead man's switch (`scheduleCancel`) is off by default: its row in Desk Health (`DMS off` on the Classic layout's bar) turns it
  on for the session, after a warning that when it fires Hyperliquid removes ALL open orders of the
  account, including the protective exchange stop-losses and take-profits, which leaves a leveraged
  position unprotected. It requires >= $1M of cumulative volume on the exchange: below that
  Hyperliquid refuses it, the chip says so once, and only the local cancel-on-exit applies.
- The desk's own window. In the Windows and macOS builds the desk is shown in the system
  webview (WebView2, WebKit) with a tray icon, instead of a browser tab; the page is the one a
  browser gets, signed in the same way. The window is meant to reach nothing but the desk: a
  navigation or a new window to any other address is refused (see the known limitations for one
  caveat), an `https` link you click opens in the system browser, and every permission request of
  the page is denied. On Windows the webview is started with SmartScreen, translation, component
  updates, background networking, sync, pings and proxy detection switched off. Its data (the
  session cookie, the page's settings) lives in
  `kerf-webview/` next to the config. System notifications have three modes, chosen in Setup ->
  Workspace or in the header's Desk Health panel: `Off` (none; the toasts inside the desk stay),
  `Critical Only` (the default: a lost feed, a stuck exit, the Kill Switch, Flatten all, a guard
  trip, a fired price alert) and `All` (every alert and every fill). Each one is titled
  `KERF — <what happened>` (`KERF — Fill`, `KERF — Anti-Snipe Shield`, `KERF — Stuck Exit`) and
  carries the KERF logo. In `kerf.toml` the mode is the two older switches (`notifications`,
  `notify_fills`). On Windows the process and its notifications use the application id
  `KERF.ExecutionDesk`, registered for the current user with the name and the icon
  (`HKCU\Software\Classes\AppUserModelId\KERF.ExecutionDesk`), so Windows lists the sender as
  KERF in its notification settings. A desk shown in a browser tab or run headless sends no system
  notification. The tray menu is Show KERF, Open in browser, Cancel all orders and Quit KERF. Closing the window keeps the desk in the tray unless
  `close_to_tray = false`. These settings are the `[window]` section of `kerf.toml`; Setup says how
  the desk is shown and, when the window could not be made, why. A wallet extension lives in the
  browser, so in the window Connect wallet opens a one-time page of the desk in the system browser
  (`/connect-wallet`, valid once for ten minutes) where the wallet signs. A desk with no account yet takes
  the address from the wallet there: the page shows it with its balance before the first signature, and
  saves it with the press that asks for the signatures; the agent's key is
  generated and kept by the desk, and the window shows the account as soon as it is approved.
  A wait longer than a second is named on the page, and after five seconds it says why: the wallet has
  not answered, Hyperliquid has not, or the desk has used its share of requests for the minute and asks again
  in the seconds it shows. `Retry` is offered only where one more question to Hyperliquid can help.
  Links out of the desk (documentation, releases, TradingView) open in the system browser through
  the window; the webview itself connects only to the desk.
  A Linux build, `--browser`
  and `mode = "browser"` show the desk in the system browser. Details of what the window does and
  does not do: [SECURITY.md](../SECURITY.md).
- Ctrl+K command palette. Jump to any market the exchange lists or run any command of the desk, grouped
  by category with the hotkey of each: the modes and their pages, price alerts, the chart layout (1,
  2 or 4) and timeframe, the order book, the DOM ladder and the tape, the order forms (Smart Maker,
  Scaled Ladder, Passive TWAP, Iceberg, Breakout entry, Basket) on the selected market, Reverse,
  Close 25 / 50 / 100%, the bulk actions and the stress test, Cancel all and Flatten all (which asks
  first), layouts, pop-out windows, Setup, Unlock Live Mode (while the mainnet lock is closed; its row says
  where it goes: Connect wallet on the step that is missing, Setup on the step that is missing, or the
  last step of Connect wallet, which asks first; it sends nothing itself), Toggle Pro metrics, Lock to Paper, switch account, Toggle Tilt Guard, Reset chart, mute or test sounds, Test reconnect (a
  6-second market-data outage drill), Copy sanitized diagnostics, Report bug, quit. A command that
  cannot run on the selected market - the ladder on a spot pair - stays in the list with the
  reason. The last five commands used come first. Matching is fuzzy: letters in order, a word of
  the name, a keyword.
- Report bug and Copy diagnostics (the `...` menu of the top bar, Setup -> Feeds & MCP and
  Account & Mode, Ctrl+K, and the strip above the browser demo). Report bug opens the repository's bug form (a GitHub Issue Form,
  `.github/ISSUE_TEMPLATE/bug_report.yml`) in the system browser; its address carries the KERF
  version, the mode (Browser demo, Paper, Testnet or Mainnet) and the operating system and browser,
  and nothing of the account, of an error or of the report. Copy diagnostics puts a sanitized
  report on the clipboard to paste into the form: the version, the mode, the window's size, the
  user agent, the state of the connection and the last ten errors and warnings of the page.
  Report bug sends nothing by itself: no telemetry, no request to GitHub; the form opens in your
  browser only when you press it. The report never holds
  a key, a secret, a token, a wallet address, a balance, a position, an order or the contents of a
  config: addresses (`0x` and 40 hex digits), any run of 64 hex digits with `0x` or without, the
  `k=` of the sign-in link, Bearer tokens and what follows the name of a `*.token` or `*.secret`
  file are cut out of every text, error texts included, and the amounts an error quotes are printed
  as `#`. What a trace needs is not an amount and stays: the place in a source file
  (`index-4821abcd.js:41:12873`, `core.rs:9828:17`), the local desk's port (`127.0.0.1:8787`) and a
  version of three numbers (`1.2.2`). Vulnerabilities do not go into the form: the form's page links
  to the private advisory ([SECURITY.md](../SECURITY.md)).
- Layouts. `Layout -> Save layout as...` (`Alt+L` opens the layouts) saves the page as it is under a name: the
  main tab, the chart layout and each chart's market and timeframe, the bottom panel's tab and
  height, the market list, the order book view and the selected market. Applying a layout sets
  those and leaves alone whatever it does not hold; replacing and removing one asks first. They are
  kept next to the config (`kerf-layouts.json`; there is no limit on how many, a layout may be up to
  128 KiB and the file 16 MiB), shared by the desk's window, a browser and the pop-outs. Three built-in layouts (Execution, Pairs, Review) are not stored. A layout also keeps the
  density, the studies that are on, the panel links and the tape's grouping and whale size, and
  layouts travel as a file: see [Layout files](workspaces.md#layout-files).
- Pop-out windows. The window button in a panel's head opens that panel alone in a window of its own (`/?pop=chart&coin=BTC&interval=1m`,
  `pop=dom`, `positions`, `orders`, `log`, `analytics`, `alerts`), live, with the Paper or Live
  strip, the palette and the execution hotkeys. In the desk's own window it is a native window; in
  a browser it is a popup, and a blocked one is said so in a toast. The Smart Maker form lives on
  the desk page: a pop-out takes it from there, and until it has, its Ctrl+Alt+B and Ctrl+Alt+S say so
  instead of sending an order from a form nobody filled in. A pop-out where orders are sent or
  cancelled (the chart, the DOM ladder, Positions, Open orders, Order entry, Pairs / Spread and
  the Script strategies) carries Cancel all and Flatten all in its header, with the bar's words,
  colours and confirmations; a pop-out that only reads has none. A pop-out shows no agent
  proposal and does not hear its two keys: they belong to the desk page. The website's sandbox
  has no pop-outs.
- When the desk is opened in the system browser for a browser wallet to sign (`/#setup`), Setup
  opens by itself once.
- Execution hotkeys, off by default (a switch in Setup): see [Hotkeys](hotkeys.md#hotkeys).
- The keyboard and the focus ring. Setup takes the keyboard when it opens (on its search): Tab goes
  round its controls and does not reach the desk behind it, Esc closes it and gives the keyboard
  back to the Setup button, and the desk's hotkeys are silent behind it. The command palette holds
  Tab the same way (its field, then Cancel all and Flatten all). Desk Health, the Execution
  Scorecard, the leverage popover, the market list, the chart's Tools and the Draw menu take the
  keyboard when they open and give it back to their button on Esc. Every control the keyboard
  reaches wears one ring, 2 px in the look's focus colour (drawn inside a tab strip, a menu, a
  list or a table cell); a text field keeps its own border and glow, and the cards of the Connect
  wallet wizard wear the same ring. A button that sends something keeps the keyboard focus while
  its action is on its way (it is marked busy, not disabled), and Cancel all, Flatten all, BUY / SELL, the
  stuck-exit buttons and the confirm button of a dialog take a lock in the press itself: a second
  click, an Enter or a Space while the request is on its way sends nothing more.
- Type, fonts and the heights of controls. The desk ships its two typefaces and loads no font from
  anywhere: Inter for text and JetBrains Mono for numbers (variable fonts, SIL Open Font License
  1.1, the notices are in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)), served by the desk
  itself, so the layout is the same on every machine. Text sizes are six roles, not pixels written
  where they are used: caption 10 px (capitals only), read 11 px (body text, hints, table values and
  buttons), value 12 px, title 13 px and two large sizes, 15 and 20 px. No text of the page is under
  10 px, except the small labels the chart draws on its canvas (10, 9 and 8.5 px, laid out in canvas
  pixels). A few symbols (arrows, box and block signs, some mathematical signs) are not in the fonts
  and are drawn in the system's own. A button, a field, a segmented control or a clicked chip is
  32 px high (30 in compact density) or 24 px; a tick-box (the box, its words and the whole row are
  the target) and a switch (its track and its words) are 24 px rows; a list is the desk's own list
  control, with the keys of a menu, not the browser's.
- Sounds (Web Audio, nothing downloaded): short mechanical clicks, 15-35 ms each. One click on a
  fill, a soft double click on a toxic retreat, a triple click on a guard trip or Flatten all.
  On / off in the header, Test audio in Setup.
- The browser tab (or the window's title) shows `NVDA 130.65 · +$42.10 | KERF`, and every action
  confirms itself in a toast.
- Local Extensions & Automation API, off by default. Scripts on this computer (signal bots,
  TradingView bridges, Telegram notifiers, dashboards) read the radar, the markets and the desk,
  send idempotent signals, start KERF's engines and receive live events over
  `http://127.0.0.1:8787/api/ext/v1`, with a Read-Only or a Trade token, or through a signed
  webhook. `kerf.exe` itself still talks to Hyperliquid only (and to the reference hosts, if you
  agreed to the read-only market feeds). Declarative `*.kerf.json` modules add radar rules and
  presets. See [Extensions & API](extensions-api.md#extensions--api).

## Themes

- The look of the desk is a text file, `kerf-theme.toml`, next to `kerf.toml`. Setup -> Workspace
  -> Theme lists the default look and eight starter palettes (Catppuccin Mocha, Tokyo Night,
  Gruvbox Dark, Nord, Rose Pine, Dracula, KERF Light, KERF's own light page, and KERF Night, its dark one; the files are in
  `examples/themes/`, the licences of the six others, all MIT, in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)). A click writes the palette to the file
  and every window repaints at once; `Back to default` puts the file away as
  `kerf-theme.toml.bak`. Saving the file in any editor repaints the desk within about a second,
  charts included, and the desk starts in the look it holds, with no flash of the default. The
  reference of the file is [docs/themes.md](themes.md).
- An agent can propose a theme or a layout over MCP (`propose_theme`, `propose_layout`). The proposal is checked as a theme you
  save or a layouts file you import is, waits in the desk's queue like an order's, and is applied only by a click of yours: a theme is
  previewed on this page first (nothing saved), applied through the same save as Setup with the earlier file kept as
  `kerf-theme.toml.bak` and one click to undo; a layout is saved as a new layout of its own. It is never an order. See
  [docs/themes.md](themes.md).
- What a file can change: every colour of the desk and of the chart (by token name, in `[colors]`
  and `[chart]`), the fonts of numbers, labels and headings (`[fonts.numbers]`, `[fonts.labels]`,
  `[fonts.headings]`: a family of one to four fonts (Inter and JetBrains Mono, which the desk ships, or fonts
  installed on the computer), a size of 9 to 20
  px kept within 80 % to 125 % of the desk's own, a weight), corner radii and the gap between
  panels (`[shape]`), the width, colour or two-colour gradient of panel borders (`[borders]`), a
  background picture from the config folder with dimming (`[background]`: a `.png`, `.jpg`,
  `.jpeg` or `.webp` of at most 8 MiB), and animations and price flashes (`[effects]`). Every key
  is optional; a missing key keeps the default look. A minimal file:

  ```toml
  name = "Quiet desk"
  [colors]
  bid = "#a8e4a3"
  ask = "#f38ba8"
  [fonts.numbers]
  family = ["JetBrains Mono", "monospace"]
  size_px = 12.5
  ```

- The file is untrusted input. It is at most 64 KiB; the core checks every value against its
  bounds and sends the page only what passed; a value that is wrong is left out, the Theme
  card lists it with its line number, and the last good look stays. The page applies colours and
  numbers as values and builds font lists from plain names itself; nothing in the file is CSS
  text, and the picture is served by the desk (`GET /api/theme/background`) with a content
  type fixed by its extension, `nosniff`, no cache and a policy that allows nothing.
- Guards. A theme that would leave text under 3:1 on the main surfaces, or buy and sell colours
  that look alike, is applied and the card names the pair. If it would leave the words of Cancel
  all or Flatten all under 4.5:1, those two buttons keep the desk's own colours. In the starter
  palettes the primary colour (Connect wallet, the logo, a switch that is on) is told plainly from
  the sell and the buy colour, and the focus colour is held to 3:1 on the surfaces it lands on; a
  theme of your own whose primary looks like its sell or buy colour, or whose focus colour is too
  faint, gets a note in the card's list.
- Panels. Translucent panels (`panels.opacity`, 0.5 to 1) show the background picture through
  them, and a blur behind them (`background.blur_px`, 0 to 24 with a picture) blurs it. Both are off
  unless the file sets them, and a machine that cannot draw them at 40 frames a second does not
  have to: the desk counts its own frame rate after such a theme arrives and switches the effects
  off by itself when they cost it (a line in the Theme section and one in the log say so; they stay
  off until the file changes). See [docs/themes.md](themes.md). The routes are `GET`,
  `POST` and `DELETE /api/theme` and `GET /api/theme/background`, on the desk's page only.

## Share mode

- What it is for. Share mode hides what identifies you, so that the screen can be shown, recorded
  or streamed. The switch is the first row of Desk Health & Guardrails; the key is `Alt+V` (an
  action of Setup -> Hotkeys, under Navigation, that can be rebound) and the command palette has
  the row `Turn share mode on / off`. While it is on, a
  Share mode chip stands in the top bar.
- What is hidden. Every address, hash, account name and file path is written as dots, and so,
  by default, is every balance, equity, margin, profit and loss, fee and size of yours, in the
  tables, tooltips, toasts, the log, the chart's labels and the title of the window. Prices, the
  book, the tape, the chart and the names of markets stay. On the chart a label of your own level (an
  order, a ladder step, a chased order, a Replay Paper order, the P&L a past fill closed) is its
  name and one part of dots (`BUY · •••`, `LADDER #2 · •••`, `CLOSED · •••`); a level with no size
  (Entry long, SL, TP, a ladder's start and end, an alert) keeps its name, and the price of every
  own level stays on the price axis. The first characters of the MCP token
  (in Setup, in Connect your AI and in the copy blocks), the folder of your user name in the
  config path, the theme file's path and the names of connected agents are hidden too; the MCP
  Inspector hides the money and sizes of an answer by the name of the field and the account's
  address wherever it stands. Order numbers ("Order #1005", `oid 10023`) read as they are. The
  number fields of a stop's price, an order's price, the risk amount and the size fields show
  dots until you click into them; settings in basis points, seconds, counts or percent stay.
- The chip's settings. `Hide balances, P&L and sizes` can be switched off: only who you are stays
  hidden and your result stays visible. `Show a KERF label in the corner` adds a small `KERF -
  kerfdesk.app` mark (off by default; this setting is kept in the browser). `Show agent names`
  keeps the names your agents gave themselves on screen (an MCP client, the source of a proposal: in
  the proposals notice and tab, the Agent Scorecard, the Execution log, the MCP panels); it is off by
  default, so an agent's name is hidden like an account name, and this setting is kept in the
  browser too. An agent's name is whatever the agent chose, so it is never shown as it came: control
  characters are removed, an address, a hash, a path of this computer, or a long run of letters and
  digits that reads as a key or a token inside it is written as dots, and a name longer than 32
  characters is cut with an ellipsis. Nothing else changes: balances, sizes, addresses, the names
  of your accounts and the labels of the wallets you watch stay hidden, and a name that is also one
  of those stays hidden. `Turn off` ends it.
- Not remembered. The desk starts with share mode off, whatever it was when it was closed.
  `?share=1` in the address of the desk page starts that page with it on (`?share=identity`:
  on, amounts shown; `corner=1` adds the KERF label and `agents=1` shows the agents' names for that page). A pop-out window opened from a desk that has it on starts with it on, and
  the windows of one desk follow each other.
- Orders. Cancel all, Flatten all and placing an order work as always; the ticket's size field
  shows what you type while it has the focus and dots otherwise. The key works behind a dialog
  (Setup shows addresses) and in a pop-out; like every key it is silent while you type in a field.
- What it is not. Share mode changes how the page draws; it changes nothing the core does. The
  files, `kerf.log`, the automation API and the clipboard are not touched: a `Copy` button still
  copies the real text, and nothing on the screen shows it. The formatters of the page write a
  figure as dots where it becomes text, and a sweep of the page's text and canvases for
  addresses and for the names of your accounts and paths is a net under that; a name shorter
  than three characters is not looked for. Look at the screen before you share it.

# KERF Script

A small language for indicators and strategies over price bars. A script runs once over the
whole history: every value is a **series**, one number per bar, and a plain number stands for the
same value on every bar. A bar without a value (the first 13 bars of a 14-bar average, a bar the
recording does not cover) holds **no value**, written `na`.

The engine (`crates/kerf-script`) has no I/O of any kind: no network, no files, no clock. The desk
hands it bars and gets plots, alerts and strategy signals back; the website's `/demo` runs the same
engine built to WebAssembly (`crates/kerf-script-wasm`).

```
// RSI with its levels
input length = 14
let r = rsi(close, length)
plot_line("RSI", r, "#9353d3")
plot_line("Upper", 70, "#a3a3a3")
alert("RSI crosses above 70", crossover(r, 70))
```

## Statements

One per line (or separated by `;`). A line that ends with an operator, or is inside brackets,
continues on the next one. `//` starts a comment.

| Statement | |
| --- | --- |
| `input name = 14` | a number the desk lets you change without editing the script |
| `let name = expr` | a name for a value; a name is given once |
| `plot_line(name, series, color?)` | a line |
| `plot_histogram(name, series, color?)` | columns from zero |
| `plot_band(name, upper, lower, color?)` | two edges and the area between them |
| `plot_marker(name, condition, "up" \| "down", color?)` | a mark on each bar where the condition is true: up below the bar, down above it |
| `alert(name, condition)` | the desk raises an alert when the condition is true on a bar that just closed |
| `enter_long(c)`, `exit_long(c)`, `enter_short(c)`, `exit_short(c)` | strategy signals on the bars where `c` is true |
| `stop_loss_pct(x)`, `take_profit_pct(x)` | the strategy's stop and target, percent from the entry |
| `order_usd(x)` | the size of an entry ($10 or more) |
| `urgency("passive" \| "normal" \| "urgent" \| "now")` | how hard the strategy's Smart Maker entries press for their fill (the default: passive, a maker that never takes); see Urgency in [features.md](features.md) |
| `pane("price" \| "below")` | where the plots are drawn: on the price chart, or in a pane under it (the default) |

Colors are `"#rgb"`, `"#rrggbb"` or `"#rrggbbaa"`; without one each plot takes the next color of
the desk's palette.

## Expressions

`+ - * / %`, comparisons `< <= > >= == !=` (1 for true, 0 for false), `and`, `or`, `not`,
`cond ? a : b`, `x[n]` (the value `n` bars back; `n` a whole number or an input) and parentheses.
Division by zero gives no value. A comparison with no value gives no value; `and` is false when
either side is false and has no value when it cannot tell, `or` likewise. A signal, a marker or an
alert fires only where its condition is **true**, never where it has no value: the warm-up of an
average raises nothing, `not` included.

## Series

| Name | |
| --- | --- |
| `open high low close volume` | the bar (Hyperliquid's candles) |
| `hl2 hlc3 ohlc4` | the usual averages of the bar |
| `time` | the bar's open time, ms since 1970 (UTC) |
| `hour minute dayofweek day month year` | UTC calendar fields (`dayofweek` 1 = Monday ... 7 = Sunday) |
| `bar_index` | the bar's number from 0, counted from the first bar that is loaded. A running strategy reads the last 500 bars each time, so its newest bar always has the same number: count bars by the calendar fields there, not by `bar_index` |
| `buy_vol sell_vol delta cvd` | aggressive buying and selling in the bar, their difference, its running sum: from the desk's own recording only |
| `oi mark oracle` | open interest, mark and oracle price at the bar's close: from the desk's own recording only |
| `funding` | the hourly funding rate settled for the bar (Hyperliquid's `fundingHistory`; none for spot) |
| `tr` | the true range |
| `na` | no value |

The recorded series have no value outside what the recording covers (the desk records the markets
it follows while it runs; Setup -> Workspace -> Market data recording sets how much is kept): KERF never makes up flow it did not see.

## Functions

Windowed functions give no value until their window is full and while it holds a bar without a
value. Lengths are whole numbers of bars, 1 to 5,000.

| Function | |
| --- | --- |
| `sma(x, n)`, `ema(x, n)`, `wma(x, n)`, `rma(x, n)` | simple, exponential (seeded with the simple average), linearly weighted and Wilder's average |
| `stdev(x, n)`, `zscore(x, n)` | population standard deviation; distance from the average in standard deviations |
| `highest(x, n)`, `lowest(x, n)` (or `highest(n)` of `high`, `lowest(n)` of `low`), `sum(x, n)` | |
| `change(x, n = 1)`, `roc(x, n = 1)` | the difference to `n` bars back; the same in percent |
| `rising(x, n)`, `falling(x, n)` | true after `n` rises (falls) in a row |
| `crossover(a, b)`, `crossunder(a, b)` | `a` crossed above (below) `b` on this bar |
| `tr()`, `atr(n)` | true range and its Wilder average |
| `rsi(x, n)`, `stoch(x, high, low, n)` | Wilder's RSI; the stochastic oscillator |
| `adx(n)`, `plus_di(n)`, `minus_di(n)` | the directional movement index |
| `supertrend(factor, n)`, `supertrend_dir(factor, n)` | the Supertrend line and its direction (1 up, -1 down) |
| `vwap(x = hlc3)` | the volume-weighted average since the start of the UTC day |
| `cum(x)`, `fixnan(x)`, `nz(x, y = 0)`, `na(x)` | running sum; the last value carried over bars without one; `y` where there is no value; 1 where there is none |
| `valuewhen(c, x, k = 0)`, `barssince(c)` | `x` on the `k`-th most recent bar where `c` was true; bars since `c` was last true |
| `highest_since(x, c)`, `lowest_since(x, c)` | the extreme of `x` since the last bar where `c` was true (`highest_since(high, day != day[1])` is the day's high) |
| `abs sqrt log exp floor ceil sign`, `round(x, digits = 0)`, `pow(a, b)`, `max(a, b, ...)`, `min(...)`, `avg(...)` | |

## Limits

A script is at most 64 KiB and 512 statements; an expression nests at most 64 levels; it keeps at
most 256 named series, draws at most 32 plots and has at most 32 alerts and 32 inputs; it may
spend 400 operations per bar plus 10,000 (a run over 5,000 bars: two million). A script past a
limit stops with a message that says which; errors name the line and column.

## Files

Scripts are kept as plain text, `<config folder>/scripts/<name>.kerf`, the first line
`// schema_version: 1`. Import and export are those files: the desk lists any `.kerf` file put in
that folder, and refuses one of a newer schema with a note instead of guessing.

## Scripts that come with the desk

RSI, MACD, Bollinger Bands, Keltner Channels, ATR, Supertrend, Donchian Channels, Stochastic RSI,
ADX / DMI, OBV, Z-Score, Session High/Low, OI/Price Divergence, Funding Extreme, Delta Divergence,
Session VWAP, and two strategies to start from: EMA Cross and RSI Reversion
(`crates/kerf-script/src/library.rs`).

## Backtests

The signals of a script over the same bars, the closed ones only:

- a signal on a bar's close is filled at the **next bar's open**;
- every fill pays the taker fee and the builder fee (the account's own rates for that market, or
  custom ones) and the slippage, against the order;
- the stop and the target are checked against each bar's high and low; when one bar reaches both,
  the **stop** is taken (a bar does not show which came first, so the worse is assumed); a gap
  through a level fills at the open;
- at every hour boundary the position is held over it pays the notional times that hour's settled
  funding rate (a long pays a positive rate, a short receives it);
- one position at a time: an entry against it closes it and opens the other side; a position still
  open at the last bar is closed at its close.

The report: every trade (side, entry and exit time and price, size, P&L after fees and funding,
fees, funding, bars held, why it closed), the equity and the drawdown at each bar, and Net P&L,
gross P&L, fees, funding, max drawdown ($ and %), Sharpe and Sortino (per-bar returns of the
equity, annualized by the bar length), profit factor, win rate, trades, average time in a trade,
exposure and return. The trades download as CSV.

A backtest is history: it knows the bars' open, high, low and close, not the book, the queue or
the latency of a real order.

## Strategies on the account

A strategy runs a script against the account. It starts only when asked to, one by one, and only
with three limits: the largest position it may hold ($), the trades it may make in an hour, and the
loss from its best P&L at which it closes its position and stops (its P&L is what the fills of its market closed
since it started, less the fees they paid, with the funding booked meanwhile, plus what the open position is
worth: a trade its stop closed and the fees count in full). It is evaluated once per bar that
closed **after** it started (never on the forming bar, never on the history before its start), on a
perp with no position when it starts (a position there would be taken for its own), and
acts only through the desk's engines, with all their checks (the HIP-3 Guard, the $10 minimum,
reduce-only exits): Smart Maker, Scaled Entry or a capped IOC to enter (the script's stop and
target go on the exchange), Chase Close or FLATTEN to leave. Cancel all, Flatten all and Quit engine stop
every strategy. A script that fails on a new bar stops its strategy; it does not trade on a guess.

A bar is decided on the position there is once its candles are read. While an order of the strategy is still on its way, or,
with no position open, an entry it no longer wants is being cancelled, the bar waits for the next look, about two seconds
later, and is skipped when the next bar closes first. An exit does not wait for that: it closes what is known to be open, also
while the rest of an entry is being cancelled. An entry against the
position closes it first and enters when the position is gone; when that takes longer than one bar, the entry is skipped
and the next bar decides.

The stop and the target of an IOC entry go to the exchange with its first fill. If the exchange refuses the stop because the
price is already past it, the desk closes the position at once and says so in the strategy's actions; refused for another
reason, it is placed again, and the actions say so when that does not help.

Switching between Paper and Live, or to another account, is refused while a strategy runs: the answer names the strategy to
stop.

A strategy can be started in one of two modes. `Trade` is what is described above. In `Propose` it places nothing: each
order it would place is a proposal in the desk's queue, named `script:<name>`, which you confirm or reject on the desk
(the notice under the header, the AI assistant page of Automation, `Ctrl+Alt+O` / `Ctrl+Alt+I`); in Paper the `Auto-confirm in Paper` switch can
confirm it at once, in Live it always waits for you. It can propose a Smart Maker entry (the script's `stop_loss_pct`
becomes an exchange stop at a price fixed when it is proposed) and a Chase Exit of the whole position. A Scaled Entry, an IOC
entry, a FLATTEN exit, `take_profit_pct` and a `stop_loss_pct` of 50 % or more are refused at the start in Propose mode, with
the reason. A proposal that is rejected, expires or is cancelled leaves the strategy flat and it asks again on a later signal,
one at a time; at its loss limit it stops and proposes a Chase Exit of the whole position. The limits of the queue (a proposal's
size, the hour, the waiting ones) and the limits of the strategy apply together. Starting a strategy needs the window that
controls the desk.

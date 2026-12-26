// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The scripts that come with the desk.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Indicator,
    Strategy,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Builtin {
    pub id: &'static str,
    pub name: &'static str,
    pub kind: Kind,
    pub about: &'static str,
    pub source: &'static str,
}

const fn indicator(
    id: &'static str,
    name: &'static str,
    about: &'static str,
    source: &'static str,
) -> Builtin {
    Builtin {
        id,
        name,
        kind: Kind::Indicator,
        about,
        source,
    }
}

const fn strategy(
    id: &'static str,
    name: &'static str,
    about: &'static str,
    source: &'static str,
) -> Builtin {
    Builtin {
        id,
        name,
        kind: Kind::Strategy,
        about,
        source,
    }
}

const LIBRARY: [Builtin; 18] = [
    indicator(
        "rsi",
        "RSI",
        "Relative strength, 0 to 100, with overbought and oversold levels.",
        r##"// RSI: Wilder's relative strength index
input length = 14
input upper = 70
input lower = 30
let r = rsi(close, length)
plot_line("RSI", r, "#9353d3")
plot_line("Upper", upper, "#a3a3a3")
plot_line("Lower", lower, "#a3a3a3")
alert("RSI crosses above upper", crossover(r, upper))
alert("RSI crosses below lower", crossunder(r, lower))
"##,
    ),
    indicator(
        "macd",
        "MACD",
        "Fast EMA minus slow EMA, its signal line and the histogram between them.",
        r##"// MACD
input fast = 12
input slow = 26
input signal = 9
let macd = ema(close, fast) - ema(close, slow)
let sig = ema(macd, signal)
plot_histogram("Histogram", macd - sig, "#a3a3a3")
plot_line("MACD", macd, "#4f8cff")
plot_line("Signal", sig, "#f5a524")
alert("MACD crosses above signal", crossover(macd, sig))
alert("MACD crosses below signal", crossunder(macd, sig))
"##,
    ),
    indicator(
        "bollinger",
        "Bollinger Bands",
        "A moving average with bands a number of standard deviations away.",
        r##"// Bollinger Bands
pane("price")
input length = 20
input mult = 2
let basis = sma(close, length)
let dev = mult * stdev(close, length)
plot_band("Bands", basis + dev, basis - dev, "#4f8cff")
plot_line("Basis", basis, "#f5a524")
alert("Close above the upper band", crossover(close, basis + dev))
alert("Close below the lower band", crossunder(close, basis - dev))
"##,
    ),
    indicator(
        "keltner",
        "Keltner Channels",
        "An EMA with channels a multiple of the ATR away.",
        r##"// Keltner Channels
pane("price")
input length = 20
input mult = 2
input atr_length = 10
let mid = ema(close, length)
let range = atr(atr_length)
plot_band("Channel", mid + mult * range, mid - mult * range, "#06b7db")
plot_line("Middle", mid, "#06b7db")
"##,
    ),
    indicator(
        "atr",
        "ATR",
        "Average true range: the bar's typical size, smoothed.",
        r##"// ATR
input length = 14
plot_line("ATR", atr(length), "#f5a524")
"##,
    ),
    indicator(
        "supertrend",
        "Supertrend",
        "An ATR trailing line that flips with the trend.",
        r##"// Supertrend
pane("price")
input factor = 3
input length = 10
let line = supertrend(factor, length)
let dir = supertrend_dir(factor, length)
let turns_up = dir == 1 and dir[1] == -1
let turns_down = dir == -1 and dir[1] == 1
plot_line("Up trend", dir == 1 ? line : na, "#17c964")
plot_line("Down trend", dir == -1 ? line : na, "#f31260")
plot_marker("Turns up", turns_up, "up", "#17c964")
plot_marker("Turns down", turns_down, "down", "#f31260")
alert("Supertrend turns up", turns_up)
alert("Supertrend turns down", turns_down)
"##,
    ),
    indicator(
        "donchian",
        "Donchian Channels",
        "The highest high and lowest low of the window.",
        r##"// Donchian Channels
pane("price")
input length = 20
let top = highest(high, length)
let bottom = lowest(low, length)
plot_band("Channel", top, bottom, "#9353d3")
plot_line("Middle", (top + bottom) / 2, "#9353d3")
"##,
    ),
    indicator(
        "stoch_rsi",
        "Stochastic RSI",
        "The stochastic of RSI, smoothed into K and D.",
        r##"// Stochastic RSI
input rsi_length = 14
input stoch_length = 14
input k_smooth = 3
input d_smooth = 3
let r = rsi(close, rsi_length)
let k = sma(stoch(r, r, r, stoch_length), k_smooth)
let d = sma(k, d_smooth)
plot_line("K", k, "#4f8cff")
plot_line("D", d, "#f5a524")
plot_line("Upper", 80, "#a3a3a3")
plot_line("Lower", 20, "#a3a3a3")
alert("K crosses above D", crossover(k, d))
alert("K crosses below D", crossunder(k, d))
"##,
    ),
    indicator(
        "adx",
        "ADX / DMI",
        "Trend strength (ADX) and direction (+DI, -DI).",
        r##"// ADX and the directional indexes
input length = 14
input trend = 25
plot_line("ADX", adx(length), "#f5a524")
plot_line("+DI", plus_di(length), "#17c964")
plot_line("-DI", minus_di(length), "#f31260")
plot_line("Trend level", trend, "#a3a3a3")
"##,
    ),
    indicator(
        "obv",
        "OBV",
        "On-balance volume: volume added on up closes, taken away on down closes.",
        r##"// On-balance volume
input length = 20
let dir = close > close[1] ? 1 : close < close[1] ? -1 : 0
let obv = cum(dir * volume)
plot_line("OBV", obv, "#4f8cff")
plot_line("OBV EMA", ema(obv, length), "#f5a524")
"##,
    ),
    indicator(
        "zscore",
        "Z-Score",
        "How many standard deviations the close is from its average.",
        r##"// Z-Score of the close
input length = 20
input level = 2
let z = zscore(close, length)
plot_histogram("Z", z, "#4f8cff")
plot_line("Upper", level, "#a3a3a3")
plot_line("Lower", -level, "#a3a3a3")
alert("Z crosses above the level", crossover(z, level))
alert("Z crosses below the negative level", crossunder(z, -level))
"##,
    ),
    indicator(
        "session_hl",
        "Session High/Low",
        "The UTC day's high and low so far, and the previous day's.",
        r##"// Session high and low (UTC days)
pane("price")
let new_day = day != nz(day[1], -1)
let session_high = highest_since(high, new_day)
let session_low = lowest_since(low, new_day)
plot_line("Session high", session_high, "#17c964")
plot_line("Session low", session_low, "#f31260")
plot_line("Previous high", valuewhen(new_day, session_high[1]), "#a3a3a3")
plot_line("Previous low", valuewhen(new_day, session_low[1]), "#a3a3a3")
"##,
    ),
    indicator(
        "oi_divergence",
        "OI/Price Divergence",
        "Price and open interest moving apart over the window (open interest from the desk's recording).",
        r##"// Open interest against price
input length = 24
let price_pct = roc(close, length)
let oi_pct = roc(oi, length)
let price_up_oi_down = price_pct > 0 and oi_pct < 0
let price_down_oi_up = price_pct < 0 and oi_pct > 0
plot_line("Price %", price_pct, "#4f8cff")
plot_line("OI %", oi_pct, "#f5a524")
plot_marker("Price up, OI down", price_up_oi_down and not price_up_oi_down[1], "down", "#f31260")
plot_marker("Price down, OI up", price_down_oi_up and not price_down_oi_up[1], "up", "#17c964")
alert("Price up, OI down", price_up_oi_down and not price_up_oi_down[1])
alert("Price down, OI up", price_down_oi_up and not price_down_oi_up[1])
"##,
    ),
    indicator(
        "funding_extreme",
        "Funding Extreme",
        "The hourly funding rate in bps and how unusual it is against its own history.",
        r##"// Funding rate extremes
input length = 168
input level = 2
let bps = funding * 10000
let z = zscore(funding, length)
plot_histogram("Funding (bps/h)", bps, "#a3a3a3")
plot_line("Z", z, "#f5a524")
alert("Funding unusually high", crossover(z, level))
alert("Funding unusually low", crossunder(z, -level))
"##,
    ),
    indicator(
        "delta_divergence",
        "Delta Divergence",
        "New price extremes the cumulative delta does not confirm (delta from the desk's recording).",
        r##"// Cumulative delta against price
input length = 20
let price_high = high >= highest(high, length)
let price_low = low <= lowest(low, length)
let cvd_high = cvd >= highest(cvd, length)
let cvd_low = cvd <= lowest(cvd, length)
plot_line("CVD", cvd, "#4f8cff")
plot_marker("High without delta", price_high and not cvd_high, "down", "#f31260")
plot_marker("Low without delta", price_low and not cvd_low, "up", "#17c964")
alert("High without delta", price_high and not cvd_high)
alert("Low without delta", price_low and not cvd_low)
"##,
    ),
    indicator(
        "vwap",
        "Session VWAP",
        "The volume-weighted average price of the UTC day.",
        r##"// Session VWAP (UTC days)
pane("price")
plot_line("VWAP", vwap(), "#f5a524")
"##,
    ),
    strategy(
        "ema_cross",
        "EMA Cross",
        "Long when the fast EMA crosses above the slow one, short on the cross below.",
        r##"// EMA cross: always in the market, with a stop and a target
pane("price")
input fast = 9
input slow = 21
input stop = 2
input target = 4
let f = ema(close, fast)
let s = ema(close, slow)
plot_line("Fast EMA", f, "#17c964")
plot_line("Slow EMA", s, "#f31260")
enter_long(crossover(f, s))
enter_short(crossunder(f, s))
stop_loss_pct(stop)
take_profit_pct(target)
order_usd(100)
"##,
    ),
    strategy(
        "rsi_reversion",
        "RSI Reversion",
        "Long out of oversold, short out of overbought, out at the middle.",
        r##"// RSI reversion
input length = 14
input oversold = 30
input overbought = 70
input stop = 3
let r = rsi(close, length)
plot_line("RSI", r, "#9353d3")
plot_line("Oversold", oversold, "#a3a3a3")
plot_line("Overbought", overbought, "#a3a3a3")
enter_long(crossover(r, oversold))
exit_long(crossover(r, 50))
enter_short(crossunder(r, overbought))
exit_short(crossunder(r, 50))
stop_loss_pct(stop)
order_usd(100)
"##,
    ),
];

/// The scripts that come with the desk.
pub fn library() -> &'static [Builtin] {
    &LIBRARY
}

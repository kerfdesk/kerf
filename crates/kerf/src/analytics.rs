// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The ANALYTICS tab: the account's performance from the journal - the curve of its net P&L, a
//! calendar of its days, and the metrics of its closing fills.
//!
//! The net P&L of a fill is its realized P&L (Hyperliquid's `closedPnl`) minus its fees, except
//! the fee of a spot buy, which the tokens paid and the sale's realized P&L carries (see
//! `JournalRow::net_pnl_usd`); a funding payment adds its USDC. The unrealized P&L of what is
//! still open is not in it. Days are UTC days.
//!
//! WIN RATE, AVG WIN, AVG LOSS, EXPECTANCY and the profit factor are worked out on CLOSED TRADES,
//! not on closing fills' realized P&L alone. A closing fill (or the closing part of a fill that
//! flips a position) is one trade; its net is
//!
//! ```text
//! realized P&L  -  the fee of its closing part
//!               -  the entry fees of the open lots it closes   (FIFO, pro rata to the size closed)
//!               +  the funding accrued on those lots           (pro rata to the size closed)
//! ```
//!
//! so that the accounting identity holds exactly: the nets of the closed trades plus the costs
//! that are still on open lots (`open_costs_usd`) are the net P&L of the range, to the cent and
//! beyond. With nothing open at the start and at the end of the range `open_costs_usd` is zero and
//! the closed trades alone add up to the net P&L. A position that was already open before the range
//! has no entry fee in it (that fee was paid before), but the funding it accrued in the range goes to
//! the close that ends it; the funding of a position the journal never saw opened waits in
//! `open_costs_usd` until a close takes it. Spot fills are walked the same way: a buy carries no
//! cost (its fee was paid in the token and the sale's realized P&L has it), a sale closes the buys
//! FIFO, and a sale of tokens the journal never saw bought is a close with no lot behind it. As ever,
//! a spot sale is a trade only when it carries a realized P&L.

use crate::journal::{JournalData, JournalEntry, JournalFunding};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, VecDeque};

/// Points of the curve sent at most (the extremes of every stretch are kept).
const MAX_POINTS: usize = 2_000;
const DAY_MS: u64 = 86_400_000;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Day {
    /// `YYYY-MM-DD`, UTC
    pub date: String,
    pub start_ms: u64,
    pub net_usd: f64,
    pub realized_usd: f64,
    pub fees_usd: f64,
    pub funding_usd: f64,
    pub fills: u64,
    pub closing_fills: u64,
    pub volume_usd: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Metrics {
    pub net_usd: f64,
    pub realized_usd: f64,
    pub fees_usd: f64,
    pub funding_usd: f64,
    pub volume_usd: f64,
    pub maker_pct: Option<f64>,
    pub fills: u64,
    /// closed trades: closing fills (the closing part of a fill, for one that flips a position)
    pub closing_fills: u64,
    pub wins: u64,
    pub losses: u64,
    pub win_rate_pct: Option<f64>,
    /// gross won over gross lost by the closed trades, each net of its share of the entry fees and
    /// funding
    pub profit_factor: Option<f64>,
    pub avg_win_usd: Option<f64>,
    pub avg_loss_usd: Option<f64>,
    /// the average closed trade (net of its entry fees and funding)
    pub expectancy_usd: Option<f64>,
    pub largest_win_usd: Option<f64>,
    pub largest_loss_usd: Option<f64>,
    /// the nets of all the closed trades added up
    pub closed_net_usd: f64,
    /// What no closed trade carries: the entry fees and the funding of positions still open at the
    /// end of the range (and of funding the journal could not tie to a position), as cash flow,
    /// negative when it is money paid. Always `net_usd == closed_net_usd + open_costs_usd`.
    pub open_costs_usd: f64,
    /// the deepest fall of the curve from a peak, and when it ran
    pub max_drawdown_usd: f64,
    pub max_drawdown_from_ms: Option<u64>,
    pub max_drawdown_to_ms: Option<u64>,
    pub best_day: Option<Day>,
    pub worst_day: Option<Day>,
    pub active_days: u64,
    pub winning_days: u64,
    /// the mean over the standard deviation of the active days' net, times sqrt(365)
    pub sharpe_active_days: Option<f64>,
    /// 1.3.0: the closed trades that closed a long, and those that closed a short
    pub longs: SideLine,
    pub shorts: SideLine,
    /// 1.3.0: closing fills of a trigger order (a stop or a take-profit the exchange fired)
    pub stops_hit: u64,
    /// 1.3.0: the range by engine (the owner of the fills: `manual`, `chase`, a bot), the
    /// largest net first
    pub by_engine: Vec<EngineLine>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct SideLine {
    pub trades: u64,
    pub net_usd: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct EngineLine {
    /// the owner of the fills without its task number (`chase#4` is `chase`)
    pub engine: String,
    pub fills: u64,
    pub trades: u64,
    pub wins: u64,
    /// the net of its fills and of the trades they closed, as in the curve
    pub net_usd: f64,
    pub fees_usd: f64,
    pub volume_usd: f64,
    /// its fees over its volume
    pub cost_bps: Option<f64>,
    /// how long the size its trades closed had been open, size-weighted, when the journal saw
    /// it opened
    pub avg_hold_ms: Option<f64>,
    #[serde(skip)]
    hold_weight: f64,
    #[serde(skip)]
    hold_sum: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Analytics {
    pub from_ms: u64,
    pub to_ms: u64,
    /// `[t_ms, cumulative net]`, from the first record of the range
    pub curve: Vec<(u64, f64)>,
    pub days: Vec<Day>,
    pub metrics: Metrics,
}

/// One fill of an event: its notional, whether it was a maker, and the net of the trade it closed.
struct FillPart {
    notional: f64,
    maker: bool,
    trade: Option<Closed>,
    /// the owner without its task number
    engine: String,
    is_buy: bool,
    trigger: bool,
}

/// What a closing fill closed: the trade's net, and the size it closed with how long that size
/// had been open (only what the journal saw opened).
#[derive(Debug, Clone, Copy, Default)]
struct Closed {
    net: f64,
    /// size closed from lots with a time
    held_sz: f64,
    /// that size times the ms it was open
    held_sz_ms: f64,
}

/// One change of the net P&L.
struct Event {
    t_ms: u64,
    net: f64,
    realized: f64,
    fees: f64,
    funding: f64,
    fill: Option<FillPart>,
}

fn is_spot(coin: &str) -> bool {
    coin.starts_with('@') || coin.contains('/')
}

/// What the fee of a fill takes from the net P&L: all of it, except a spot buy's, which the
/// tokens paid.
fn charged(entry: &JournalEntry) -> f64 {
    let fill = &entry.fill;
    if fill.is_buy && is_spot(&fill.coin) {
        0.0
    } else {
        fill.cost().fees_usd()
    }
}

/// The engine a fill is counted under: `chase#4` is `chase`. The desk writes the fill of an order that one of its
/// tasks works as `engine#12` for every tool, with the tool beside it: that fill is its tool's (`twap`, `ladder`).
/// A line written before 1.3.0 has no tool and stays `engine`.
fn engine_of(fill: &crate::journal::JournalFill) -> String {
    if !fill.tool.is_empty() && fill.owner.starts_with("engine#") {
        return fill.tool.clone();
    }
    let owner = fill.owner.as_str();
    owner.split('#').next().unwrap_or(owner).to_string()
}

fn fill_event(entry: &JournalEntry, trade: Option<Closed>) -> Event {
    let fill = &entry.fill;
    let realized = fill.realized_pnl_usd.unwrap_or(0.0);
    Event {
        t_ms: fill.t_ms,
        net: realized - charged(entry),
        realized,
        fees: fill.cost().fees_usd(),
        funding: 0.0,
        fill: Some(FillPart {
            notional: fill.notional_usd,
            maker: fill.maker,
            trade,
            engine: engine_of(fill),
            is_buy: fill.is_buy,
            trigger: fill.trigger_px.is_some(),
        }),
    }
}

// the closed trades

/// A size that is open on a market, and what it carries: the entry fee of the fill that opened it
/// and the funding the position accrued, as cash flow (negative: paid).
struct Lot {
    rem: f64,
    cost: f64,
    /// when the fill that opened it was
    opened_ms: u64,
}

/// What is open on a market: lots of one side (`long`), the oldest first, and the funding that
/// arrived while the journal saw nothing open.
#[derive(Default)]
struct Book {
    lots: VecDeque<Lot>,
    long: bool,
    pending: f64,
}

/// What is too small to be a size against `scale`: the dust of adding decimals as floats.
const DUST: f64 = 1e-9;

impl Book {
    fn opposes(&self, buy: bool) -> bool {
        !self.lots.is_empty() && self.long != buy
    }

    /// Closes up to `size` of the oldest lots at `now`: (the size closed, the cost the closed
    /// shares carried, that size times the ms it was open).
    fn close(&mut self, size: f64, now: u64) -> (f64, f64, f64) {
        let (mut closed, mut cost, mut held) = (0.0, 0.0, 0.0);
        while let Some(lot) = self.lots.front_mut() {
            let want = size - closed;
            if want <= size * DUST {
                break;
            }
            // the oldest lot goes whole when what is wanted reaches it (its size, but for dust)
            let whole = want >= lot.rem * (1.0 - DUST);
            let take = if whole { lot.rem } else { want };
            let part = if whole {
                lot.cost
            } else {
                lot.cost * take / lot.rem
            };
            cost += part;
            closed += take;
            held += take * now.saturating_sub(lot.opened_ms) as f64;
            lot.cost -= part;
            lot.rem -= take;
            if whole {
                self.lots.pop_front();
            }
        }
        (closed, cost, held)
    }

    /// A funding payment goes to what is open, pro rata to the sizes; with nothing open it waits.
    fn fund(&mut self, usdc: f64) {
        let total: f64 = self.lots.iter().map(|lot| lot.rem).sum();
        if self.lots.is_empty() || total <= 0.0 {
            self.pending += usdc;
            return;
        }
        for lot in &mut self.lots {
            lot.cost += usdc * lot.rem / total;
        }
    }
}

/// The closed trades of a range, and what is left over.
#[derive(Default)]
struct Trades {
    /// by index in `JournalData::fills`: the trade that fill closed, if it closed one
    closed: HashMap<usize, Closed>,
    closed_net: f64,
    open_costs: f64,
}

/// Walks the journal's fills and funding in time order (the fills before the range only to know
/// what was open when it began) and closes trades: see the module's words. Nothing of the range's net
/// P&L is lost: every realized P&L, fee and funding payment of the range ends in a closed trade or in
/// `open_costs`.
fn round_trips(data: &JournalData, from_ms: u64, to_ms: u64) -> Trades {
    enum Item<'a> {
        Fill(usize, &'a JournalEntry),
        Funding(&'a JournalFunding),
    }
    let mut items: Vec<(u64, u8, Item)> = data
        .fills
        .iter()
        .enumerate()
        .filter(|(_, e)| e.fill.t_ms <= to_ms)
        .map(|(i, e)| (e.fill.t_ms, 0, Item::Fill(i, e)))
        .chain(
            data.funding
                .iter()
                .filter(|f| f.t_ms >= from_ms && f.t_ms <= to_ms)
                .map(|f| (f.t_ms, 1, Item::Funding(f))),
        )
        .collect();
    // the order of the analytics' events: by time, a fill before a payment of the same millisecond
    items.sort_by_key(|(t, kind, _)| (*t, *kind));

    let mut trades = Trades::default();
    let mut books: HashMap<&str, Book> = HashMap::new();
    let mut stray = 0.0;
    for (_, _, item) in items {
        let (index, entry) = match item {
            Item::Funding(payment) => {
                books
                    .entry(payment.coin.as_str())
                    .or_default()
                    .fund(payment.usdc);
                continue;
            }
            Item::Fill(index, entry) => (index, entry),
        };
        let fill = &entry.fill;
        let counted = fill.t_ms >= from_ms;
        let spot = is_spot(&fill.coin);
        let fee = if counted { charged(entry) } else { 0.0 };
        let realized = if counted {
            fill.realized_pnl_usd.unwrap_or(0.0)
        } else {
            0.0
        };
        // the exchange says it closed something whenever it reports a realized P&L
        let exchange_closes = fill.realized_pnl_usd.is_some_and(|r| r != 0.0);
        let size = fill.sz;
        if !(size.is_finite() && size > 0.0) {
            if counted && realized != 0.0 {
                trades.closed.insert(
                    index,
                    Closed {
                        net: realized - fee,
                        ..Closed::default()
                    },
                );
                trades.closed_net += realized - fee;
            } else {
                stray -= fee;
            }
            continue;
        }
        let book = books.entry(fill.coin.as_str()).or_default();
        // 1. what it closes of the lots the journal saw open
        let (mut closing, mut carried, mut held) = (0.0, 0.0, 0.0);
        if book.opposes(fill.is_buy) {
            (closing, carried, held) = book.close(size, fill.t_ms);
        }
        let held_sz = closing;
        let mut rest = size - closing;
        if rest <= size * DUST {
            rest = 0.0;
        }
        // 2. a close with no lot behind it: the exchange reports a realized P&L the journal can not
        //    tie to an open size (a position from before the journal, a sale of tokens it did not
        //    see bought). The funding that waited for such a position goes to it.
        let mut ghost = false;
        if rest > 0.0 && exchange_closes && (closing == 0.0 || spot) {
            closing += rest;
            rest = 0.0;
            ghost = true;
        }
        // the whole fee goes with the closing part when nothing is left to open
        let fee_closing = if rest > 0.0 {
            fee * closing / size
        } else {
            fee
        };
        // 3. the rest opens a lot (a spot sale that closes nothing cannot open one)
        if rest > 0.0 {
            let fee_opening = fee - fee_closing;
            if spot && !fill.is_buy {
                stray -= fee_opening;
            } else {
                if book.lots.is_empty() {
                    book.long = fill.is_buy;
                }
                book.lots.push_back(Lot {
                    rem: rest,
                    cost: -fee_opening,
                    opened_ms: fill.t_ms,
                });
            }
        }
        if closing > 0.0 && counted {
            let mut net = realized - fee_closing + carried;
            if ghost {
                net += std::mem::take(&mut book.pending);
            }
            if spot && !exchange_closes {
                // a spot sale the exchange gave no realized P&L is no trade (as it never was): what it
                // cost waits with the rest
                stray += net;
            } else {
                trades.closed.insert(
                    index,
                    Closed {
                        net,
                        held_sz,
                        held_sz_ms: std::mem::take(&mut held),
                    },
                );
                trades.closed_net += net;
            }
        }
    }
    trades.open_costs = stray
        + books
            .values()
            .map(|book| book.pending + book.lots.iter().map(|lot| lot.cost).sum::<f64>())
            .sum::<f64>();
    trades
}

/// `YYYY-MM-DD` of a UTC day number (days since 1970-01-01).
pub fn civil_date(days: i64) -> String {
    // Howard Hinnant's days_from_civil inverse
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

/// At most `max` points of the curve, the lowest and the highest of every stretch kept in order.
fn thin(curve: Vec<(u64, f64)>, max: usize) -> Vec<(u64, f64)> {
    if curve.len() <= max || max < 4 {
        return curve;
    }
    let stretch = curve.len().div_ceil(max / 2);
    let mut out = Vec::with_capacity(max + 1);
    for chunk in curve.chunks(stretch) {
        let low = chunk
            .iter()
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .copied()
            .unwrap_or_default();
        let high = chunk
            .iter()
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .copied()
            .unwrap_or_default();
        if low.0 <= high.0 {
            out.push(low);
            if high != low {
                out.push(high);
            }
        } else {
            out.push(high);
            out.push(low);
        }
    }
    if let Some(last) = curve.last() {
        if out.last() != Some(last) {
            out.push(*last);
        }
    }
    out
}

/// The analytics of the journal's records from `from_ms` to `to_ms`.
pub fn analytics(data: &JournalData, from_ms: u64, to_ms: u64) -> Analytics {
    let trades = round_trips(data, from_ms, to_ms);
    let mut events: Vec<Event> = data
        .fills
        .iter()
        .enumerate()
        .filter(|(_, e)| e.fill.t_ms >= from_ms && e.fill.t_ms <= to_ms)
        .map(|(i, e)| fill_event(e, trades.closed.get(&i).copied()))
        .chain(
            data.funding
                .iter()
                .filter(|f| f.t_ms >= from_ms && f.t_ms <= to_ms)
                .map(|f| Event {
                    t_ms: f.t_ms,
                    net: f.usdc,
                    realized: 0.0,
                    fees: 0.0,
                    funding: f.usdc,
                    fill: None,
                }),
        )
        .collect();
    events.sort_by_key(|e| e.t_ms);

    let mut metrics = Metrics::default();
    let mut days: BTreeMap<u64, Day> = BTreeMap::new();
    let mut curve = Vec::with_capacity(events.len());
    let (mut equity, mut peak, mut peak_ms) = (0.0f64, 0.0f64, None::<u64>);
    let (mut gross_win, mut gross_loss, mut maker_volume) = (0.0f64, 0.0f64, 0.0f64);
    let mut engines: HashMap<String, EngineLine> = HashMap::new();
    for event in &events {
        equity += event.net;
        curve.push((event.t_ms, equity));
        if equity > peak {
            peak = equity;
            peak_ms = Some(event.t_ms);
        }
        let fall = peak - equity;
        if fall > metrics.max_drawdown_usd {
            metrics.max_drawdown_usd = fall;
            metrics.max_drawdown_from_ms = Some(peak_ms.unwrap_or(from_ms));
            metrics.max_drawdown_to_ms = Some(event.t_ms);
        }
        metrics.net_usd += event.net;
        metrics.realized_usd += event.realized;
        metrics.fees_usd += event.fees;
        metrics.funding_usd += event.funding;
        let start = event.t_ms / DAY_MS * DAY_MS;
        let day = days.entry(start).or_insert_with(|| Day {
            date: civil_date((start / DAY_MS) as i64),
            start_ms: start,
            ..Day::default()
        });
        day.net_usd += event.net;
        day.realized_usd += event.realized;
        day.fees_usd += event.fees;
        day.funding_usd += event.funding;
        if let Some(FillPart {
            notional,
            maker,
            trade,
            ref engine,
            is_buy,
            trigger,
        }) = event.fill
        {
            let line = engines.entry(engine.clone()).or_insert_with(|| EngineLine {
                engine: engine.clone(),
                ..EngineLine::default()
            });
            line.fills += 1;
            line.net_usd += event.net;
            line.fees_usd += event.fees;
            line.volume_usd += notional;
            if let Some(closed) = trade {
                line.trades += 1;
                line.wins += u64::from(closed.net > 0.0);
                line.hold_weight += closed.held_sz;
                line.hold_sum += closed.held_sz_ms;
                // a buy that closes closes a short
                let side = if is_buy {
                    &mut metrics.shorts
                } else {
                    &mut metrics.longs
                };
                side.trades += 1;
                side.net_usd += closed.net;
                metrics.stops_hit += u64::from(trigger);
            }
            let trade = trade.map(|closed| closed.net);
            metrics.fills += 1;
            metrics.volume_usd += notional;
            day.fills += 1;
            day.volume_usd += notional;
            if maker {
                maker_volume += notional;
            }
            if let Some(outcome) = trade {
                metrics.closing_fills += 1;
                day.closing_fills += 1;
                if outcome > 0.0 {
                    metrics.wins += 1;
                    gross_win += outcome;
                    metrics.largest_win_usd =
                        Some(metrics.largest_win_usd.map_or(outcome, |w| w.max(outcome)));
                } else {
                    metrics.losses += 1;
                    gross_loss += -outcome;
                    metrics.largest_loss_usd =
                        Some(metrics.largest_loss_usd.map_or(outcome, |l| l.min(outcome)));
                }
            }
        }
    }
    let mut by_engine: Vec<EngineLine> = engines
        .into_values()
        .map(|mut line| {
            line.cost_bps =
                (line.volume_usd > 0.0).then(|| line.fees_usd / line.volume_usd * 10_000.0);
            line.avg_hold_ms = (line.hold_weight > DUST).then(|| line.hold_sum / line.hold_weight);
            line
        })
        .collect();
    by_engine.sort_by(|a, b| {
        b.net_usd
            .total_cmp(&a.net_usd)
            .then_with(|| a.engine.cmp(&b.engine))
    });
    metrics.by_engine = by_engine;
    metrics.closed_net_usd = trades.closed_net;
    metrics.open_costs_usd = trades.open_costs;
    let closing = metrics.closing_fills as f64;
    if metrics.closing_fills > 0 {
        metrics.win_rate_pct = Some(metrics.wins as f64 / closing * 100.0);
        metrics.expectancy_usd = Some((gross_win - gross_loss) / closing);
    }
    metrics.profit_factor = (gross_loss > 0.0).then(|| gross_win / gross_loss);
    metrics.avg_win_usd = (metrics.wins > 0).then(|| gross_win / metrics.wins as f64);
    metrics.avg_loss_usd = (metrics.losses > 0).then(|| -gross_loss / metrics.losses as f64);
    metrics.maker_pct =
        (metrics.volume_usd > 0.0).then(|| maker_volume / metrics.volume_usd * 100.0);
    let days: Vec<Day> = days.into_values().collect();
    metrics.active_days = days.len() as u64;
    metrics.winning_days = days.iter().filter(|d| d.net_usd > 0.0).count() as u64;
    metrics.best_day = days
        .iter()
        .max_by(|a, b| a.net_usd.total_cmp(&b.net_usd))
        .cloned();
    metrics.worst_day = days
        .iter()
        .min_by(|a, b| a.net_usd.total_cmp(&b.net_usd))
        .cloned();
    if days.len() >= 2 {
        let n = days.len() as f64;
        let mean = days.iter().map(|d| d.net_usd).sum::<f64>() / n;
        let sd = (days.iter().map(|d| (d.net_usd - mean).powi(2)).sum::<f64>() / (n - 1.0)).sqrt();
        metrics.sharpe_active_days = (sd > 0.0).then(|| mean / sd * 365f64.sqrt());
    }
    Analytics {
        from_ms,
        to_ms,
        curve: thin(curve, MAX_POINTS),
        days,
        metrics,
    }
}

/// The calendar as CSV: one row per day.
pub fn days_csv(analytics: &Analytics) -> String {
    let mut out = String::from(
        "date_utc,net_usd,realized_usd,fees_usd,funding_usd,fills,closing_fills,volume_usd\n",
    );
    for day in &analytics.days {
        out.push_str(&format!(
            "{},{:.6},{:.6},{:.6},{:.6},{},{},{:.2}\n",
            day.date,
            day.net_usd,
            day.realized_usd,
            day.fees_usd,
            day.funding_usd,
            day.fills,
            day.closing_fills,
            day.volume_usd
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{JournalFill, JournalFunding};

    fn fill(t_ms: u64, coin: &str, is_buy: bool, fee: f64, realized: Option<f64>) -> JournalEntry {
        JournalEntry {
            fill: JournalFill {
                t_ms,
                tid: t_ms,
                coin: coin.into(),
                name: coin.into(),
                owner: "manual".into(),
                is_buy,
                px: 10.0,
                sz: 10.0,
                notional_usd: 100.0,
                maker: is_buy,
                fee_usd: Some(fee),
                builder_fee_usd: None,
                realized_pnl_usd: realized,
                decision_px: None,
                trigger_px: None,
                open_px: None,
                spread_bps: None,
                est: None,
                fill_mid: None,
                kerf_free: false,
                tool: String::new(),
            },
            m1: None,
            m5: None,
            m30: None,
        }
    }

    fn funding(t_ms: u64, usdc: f64) -> JournalFunding {
        JournalFunding {
            t_ms,
            coin: "BTC".into(),
            name: "BTC".into(),
            usdc,
            szi: 1.0,
            rate: 0.0001,
            shares: Vec::new(),
        }
    }

    #[test]
    fn utc_days_by_the_calendar() {
        assert_eq!(civil_date(0), "1970-01-01");
        assert_eq!(civil_date(11_016), "2000-02-29");
        assert_eq!(civil_date(20_785), "2026-11-28");
        assert_eq!(civil_date(-1), "1969-12-31");
    }

    #[test]
    fn the_curve_the_days_and_the_metrics_by_hand() {
        let day = DAY_MS;
        let base = 20_000 * day;
        let data = JournalData {
            fills: vec![
                // day 1: open (fee 0.05), close +3 (fee 0.05), close -1 (fee 0.05)
                fill(base + 1_000, "BTC", true, 0.05, None),
                fill(base + 2_000, "BTC", false, 0.05, Some(3.0)),
                fill(base + 3_000, "ETH", false, 0.05, Some(-1.0)),
                // day 2: a spot buy pays its fee in kind, a losing close
                fill(base + day + 1_000, "@107", true, 0.04, None),
                fill(base + day + 2_000, "BTC", false, 0.1, Some(-2.5)),
            ],
            funding: vec![funding(base + day + 3_000, 0.25)],
            ..JournalData::default()
        };
        let a = analytics(&data, 0, u64::MAX);
        let m = &a.metrics;
        // net = 3 - 1 - 2.5 + 0.25 - (0.05 x 3 + 0.1), the spot fee in kind left out
        assert!(
            (m.net_usd - (3.0 - 1.0 - 2.5 + 0.25 - 0.25)).abs() < 1e-12,
            "{m:?}"
        );
        assert!((m.fees_usd - 0.29).abs() < 1e-12);
        assert_eq!((m.fills, m.closing_fills, m.wins, m.losses), (5, 3, 1, 2));
        assert!((m.win_rate_pct.unwrap() - 100.0 / 3.0).abs() < 1e-9);
        // won 2.9 (3 - its own fee 0.05 - the entry fee 0.05 of the lot it closed), lost 1.05 + 2.6
        assert!((m.profit_factor.unwrap() - 2.9 / 3.65).abs() < 1e-12);
        assert!((m.largest_win_usd.unwrap() - 2.9).abs() < 1e-12);
        assert!((m.largest_loss_usd.unwrap() + 2.6).abs() < 1e-12);
        // the identity: the closed trades and the costs still waiting add up to the net P&L (the
        // 0.25 of funding arrived while the journal saw nothing open on BTC)
        assert!(
            (m.closed_net_usd - (2.9 - 1.05 - 2.6)).abs() < 1e-12,
            "{m:?}"
        );
        assert!((m.open_costs_usd - 0.25).abs() < 1e-12, "{m:?}");
        assert!((m.closed_net_usd + m.open_costs_usd - m.net_usd).abs() < 1e-12);
        assert!((m.maker_pct.unwrap() - 40.0).abs() < 1e-9);
        assert_eq!(a.days.len(), 2);
        assert_eq!(a.days[0].date, civil_date(20_000));
        assert!((a.days[0].net_usd - (3.0 - 1.0 - 0.15)).abs() < 1e-12);
        assert_eq!(m.active_days, 2);
        assert_eq!(m.winning_days, 1);
        assert_eq!(m.best_day.as_ref().unwrap().date, a.days[0].date);
        // the curve: -0.05, +2.9, +1.85, +1.85, -0.75, -0.5
        let values: Vec<f64> = a
            .curve
            .iter()
            .map(|p| (p.1 * 100.0).round() / 100.0)
            .collect();
        assert_eq!(values, vec![-0.05, 2.9, 1.85, 1.85, -0.75, -0.5]);
        // the deepest fall: from +2.9 to -0.75
        assert!((m.max_drawdown_usd - 3.65).abs() < 1e-12);
        assert_eq!(m.max_drawdown_from_ms, Some(base + 2_000));
        assert_eq!(m.max_drawdown_to_ms, Some(base + day + 2_000));
        assert!(m.sharpe_active_days.is_some());
        let csv = days_csv(&a);
        assert!(csv.starts_with("date_utc,net_usd"));
        assert_eq!(csv.lines().count(), 3);
        // a range keeps what is inside it
        let first = analytics(&data, base, base + day - 1);
        assert_eq!((first.metrics.fills, first.days.len()), (3, 1));
        assert!(analytics(&JournalData::default(), 0, u64::MAX)
            .curve
            .is_empty());
    }

    /// Smart Maker, TWAP and Ladder of a real desk are all `engine#N` in the journal: each is counted under its
    /// tool, written beside the number. A line of an older journal, with no tool, stays `engine`.
    #[test]
    fn an_order_a_task_worked_is_counted_under_its_tool() {
        let with = |mut e: JournalEntry, owner: &str, tool: &str| {
            e.fill.owner = owner.into();
            e.fill.tool = tool.into();
            e
        };
        let trade = |at: u64, coin: &str, owner: &str, tool: &str, net: f64| {
            [
                with(fill(at, coin, true, 0.0, None), owner, tool),
                with(fill(at + 1_000, coin, false, 0.0, Some(net)), owner, tool),
            ]
        };
        let mut fills = Vec::new();
        fills.extend(trade(0, "BTC", "engine#1", "chase", 4.0));
        fills.extend(trade(10_000, "ETH", "engine#2", "twap", 3.0));
        fills.extend(trade(20_000, "SOL", "engine#3", "ladder", 2.0));
        fills.extend(trade(30_000, "ADA", "engine#4", "", 1.0));
        // (a tool is read beside the number of a task only: a hand's fill is the hand's)
        fills.extend(trade(40_000, "XRP", "manual", "twap", 0.5));
        let data = JournalData {
            fills,
            ..JournalData::default()
        };
        let m = analytics(&data, 0, u64::MAX).metrics;
        let rows: Vec<(&str, u32)> = m
            .by_engine
            .iter()
            .map(|l| (l.engine.as_str(), l.trades as u32))
            .collect();
        assert_eq!(
            rows,
            [
                ("chase", 1),
                ("twap", 1),
                ("ladder", 1),
                ("engine", 1),
                ("manual", 1)
            ]
        );
    }

    #[test]
    fn by_engine_long_short_and_stops_of_the_closed_trades() {
        let with = |mut e: JournalEntry, owner: &str, trigger: bool| {
            e.fill.owner = owner.into();
            e.fill.trigger_px = trigger.then_some(1.0);
            e
        };
        let data = JournalData {
            fills: vec![
                // chase opens a long at 0, closes it 60 s later +2 (a stop's fill)
                with(fill(0, "BTC", true, 0.1, None), "chase#3", false),
                with(fill(60_000, "BTC", false, 0.1, Some(2.0)), "chase#3", true),
                // manual opens a short, closes it 30 s later -1
                with(fill(100_000, "ETH", false, 0.1, None), "manual", false),
                with(fill(130_000, "ETH", true, 0.1, Some(-1.0)), "manual", false),
            ],
            ..JournalData::default()
        };
        let m = analytics(&data, 0, u64::MAX).metrics;
        assert_eq!(m.stops_hit, 1);
        assert_eq!((m.longs.trades, m.shorts.trades), (1, 1));
        assert!(
            (m.longs.net_usd - (2.0 - 0.2)).abs() < 1e-9,
            "{:?}",
            m.longs
        );
        assert!(
            (m.shorts.net_usd - (-1.0 - 0.2)).abs() < 1e-9,
            "{:?}",
            m.shorts
        );
        let names: Vec<&str> = m.by_engine.iter().map(|l| l.engine.as_str()).collect();
        assert_eq!(names, ["chase", "manual"], "the largest net first");
        let chase = &m.by_engine[0];
        assert_eq!((chase.fills, chase.trades, chase.wins), (2, 1, 1));
        assert!((chase.net_usd - 1.8).abs() < 1e-9);
        assert_eq!(chase.avg_hold_ms, Some(60_000.0));
        assert_eq!(m.by_engine[1].avg_hold_ms, Some(30_000.0));
        let total: f64 = m.by_engine.iter().map(|l| l.net_usd).sum();
        assert!(
            (total - m.net_usd).abs() < 1e-9,
            "the engines add up to the net"
        );
    }

    #[test]
    fn a_long_curve_is_thinned_with_its_extremes() {
        let curve: Vec<(u64, f64)> = (0..10_000u64)
            .map(|i| {
                (
                    i,
                    ((i as f64) / 300.0).sin() * 100.0 + if i == 4_321 { -500.0 } else { 0.0 },
                )
            })
            .collect();
        let thinned = thin(curve.clone(), MAX_POINTS);
        assert!(thinned.len() <= MAX_POINTS + 1, "{}", thinned.len());
        assert!(
            thinned.windows(2).all(|w| w[0].0 <= w[1].0),
            "in time order"
        );
        assert!(thinned.contains(&curve[4_321]), "the spike stays");
        assert_eq!(thinned.last(), curve.last());
    }
}

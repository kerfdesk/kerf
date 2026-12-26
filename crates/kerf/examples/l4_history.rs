// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The ways of an order on the history with order-by-order data: "An Open Book: Level 4 Order Book
//! Data from the Hyperliquid Exchange" (Zenodo 18184441, CC BY 4.0), BTC and ETH, December 2025.
//!
//! ```text
//! l4_history <folder with diffs/ and trades/> <first day> <last day> <plans.json> <out folder> [jobs]
//! l4_history tapes <folder of .kl2> - <plans.json> <out folder> [jobs]
//! l4_history <folder with diffs/ and trades/> <first day> <last day> l1 <out folder>
//! l4_history <folder with diffs/ and trades/> <first day> <last day> states <folder of moments>
//! ```
//!
//! The second form replays the same plans on our own recordings (the queue is then a model's:
//! plans with `exact` make no sense there).
//!
//! The third replays nothing: it writes the best prices by time (`<coin>-<day>-<hour>.l1`) and the
//! orders that came to the best price and stood there for 5 s (`.big`), to measure what the orders
//! of others do to the price.
//!
//! The fourth writes how the book stood at given moments: `<coin>.moments` (one time in ms a line,
//! rising) gives `<coin>.states`. A moment sees what came at its own millisecond or before it.
//!
//! Plans with `params.parent` are large orders worked over a set time (all plans of a file, or none):
//! they start every 11 minutes on both sides, the tape of an hour goes on into the next one until
//! the last of them is over, and the rows are those of `replay_large`.
//!
//! One pass over the hours in order keeps the book of every order; each hour of each market is then
//! replayed on its own for every plan. A folder of plans: `{ "<name>": { "params": {..}, "exact":
//! "off" | "prints" | "crossing", "delays": "<file>" } }`. Writes `<out>/<coin>-<day>-<hour>.csv`,
//! one row an order and plan. What an order had not filled when its time was up is priced as
//! taken from the book of that moment (`left_send`, `left_c5`: bps, the taker's fee included), so
//! a way that leaves orders unfilled is not judged by the easy ones only.
//!
//! The diffs carry no time. The exchange numbers the orders of all markets in one row, and the
//! trades of 250 markets say when an order of such a number came: that gives the time of every new
//! order, and the prints give the time of every fill. `clock` in the log is how far the two differ.

use anyhow::{anyhow, Context, Result};
use flate2::read::MultiGzDecoder;
use hl_engines::l2lab::{run, Market, Params, RunError, Strike, Tape};
use hl_engines::l2sim::{Event, ExactQueue};
use kerf::l2fmt::FileTape;
use kerf::l2run::market_of;
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};

const COINS: [(&str, u32, u32, u32); 2] = [("BTC", 0, 5, 1), ("ETH", 1, 4, 2)];
const LEVELS: usize = 20;
/// As often as the live feed and our own recordings show a book.
const BOOK_EVERY_MS: u64 = 160;
/// How far past the clock a print may be and still be the one that filled an order.
const PRINT_AHEAD_MS: u64 = 1_000;
/// A crossed book that lasts holds an order whose end the data does not show.
const CROSSED_MS: u64 = 2_000;

#[derive(Deserialize)]
struct Plan {
    #[serde(default)]
    params: Params,
    #[serde(default)]
    exact: String,
    #[serde(default)]
    delays: Option<PathBuf>,
}

#[derive(Deserialize)]
struct TradeLine<'a> {
    coin: &'a str,
    side: &'a str,
    time: &'a str,
    px: &'a str,
    sz: &'a str,
    #[serde(default)]
    hash: &'a str,
    #[serde(borrow)]
    side_info: Vec<SideInfo<'a>>,
}
#[derive(Deserialize)]
struct SideInfo<'a> {
    oid: u64,
    #[serde(default)]
    user: &'a str,
}

struct Print {
    t: u64,
    px: i64,
    sz: i64,
    buy: bool,
    /// the taker, when the trade is a part of a TWAP
    twap: Option<u64>,
}

/// (time, price, the taker buys)
type TradeAt = (u64, i64, bool);

/// The TWAPs under way, as the public trades show them: a trade without a hash is a part of one,
/// and the parts come every 30 s.
#[derive(Default)]
struct Twaps {
    /// (taker, it buys) -> its last part, when, how many in a row, and their USD
    last: HashMap<(u64, bool), (f64, u64, u32, f64)>,
    strikes: Vec<Strike>,
    /// (time, price, it buys) of every trade of a TWAP
    trades: HashSet<TradeAt>,
}

/// A TWAP is worth an order of ours once it has done this much.
const TWAP_USD: f64 = 100_000.0;

impl Twaps {
    fn on_trade(&mut self, t: u64, taker: u64, buy: bool, px: i64, usd: f64) {
        self.trades.insert((t, px, buy));
        let Some(part) = self.last.get_mut(&(taker, buy)) else {
            self.last.insert((taker, buy), (usd, t, 1, usd));
            return;
        };
        let since = t.saturating_sub(part.1);
        if since <= 1_500 {
            part.0 += usd;
            part.3 += usd;
        } else if (28_500..=31_500).contains(&since) {
            let usual = part.0;
            *part = (usd, t, part.2 + 1, part.3 + usd);
            if part.3 >= TWAP_USD {
                self.strikes.push(Strike {
                    known_ms: t,
                    due_ms: t + 30_000,
                    buy,
                    usd: usual,
                });
            }
        } else {
            *part = (usd, t, 1, usd);
        }
    }

    /// What concerns a tape of these moments.
    fn of(&self, from: u64, to: u64) -> (Arc<Vec<Strike>>, HashSet<TradeAt>) {
        let strikes = self.strikes.iter().copied();
        let trades = self.trades.iter().copied();
        (
            Arc::new(
                strikes
                    .filter(|s| (from..=to).contains(&s.due_ms))
                    .collect(),
            ),
            trades.filter(|t| (from..=to).contains(&t.0)).collect(),
        )
    }

    fn forget(&mut self, before: u64) {
        self.strikes.retain(|s| s.due_ms >= before);
        self.trades.retain(|t| t.0 >= before);
        self.last.retain(|_, p| p.1 >= before);
    }
}

/// `10^-decimals` units of a decimal text.
fn units(text: &str, decimals: u32) -> Option<i64> {
    let (whole, part) = text.split_once('.').unwrap_or((text, ""));
    let mut n: i64 = whole.parse().ok()?;
    let mut digits = part.bytes();
    for _ in 0..decimals {
        n = n * 10 + digits.next().map_or(0, |d| i64::from(d - b'0'));
    }
    digits.all(|d| d == b'0').then_some(n)
}

/// Milliseconds of `2025-12-01T00:59:59.833555433`.
fn millis(text: &str) -> Option<u64> {
    let n = |a: usize, b: usize| text.get(a..b)?.parse::<u64>().ok();
    let day = n(8, 10)?;
    let month = n(5, 7)?;
    // 2025-11-30 .. 2026-01-01: days from 2025-12-01, that is 20423 days of the epoch
    let days = match month {
        12 => 20_423 + day - 1,
        11 => 20_423 + day - 31,
        _ => 20_423 + 31 + day - 1,
    };
    let frac = text.get(20..23).map_or(Some(0), |f| f.parse().ok())?;
    Some((((days * 24 + n(11, 13)?) * 60 + n(14, 16)?) * 60 + n(17, 19)?) * 1_000 + frac)
}

/// The hours are fetched while the pass goes on: one that is not there yet is waited for.
fn lines(path: &Path) -> Result<BufReader<MultiGzDecoder<std::fs::File>>> {
    while !path.exists() {
        std::thread::sleep(std::time::Duration::from_secs(10));
    }
    let file = std::fs::File::open(path).with_context(|| path.display().to_string())?;
    Ok(BufReader::with_capacity(1 << 20, MultiGzDecoder::new(file)))
}

/// The prints by the maker's order, and when orders of which number came.
#[derive(Default)]
struct Prints {
    by_oid: HashMap<u64, VecDeque<Print>>,
    /// (order number, time), both rising
    clock: Vec<(u64, u64)>,
}

impl Prints {
    fn load(&mut self, path: &Path) -> Result<()> {
        let mut text = String::new();
        lines(path)?.read_to_string(&mut text)?;
        let mut seen: Vec<(u64, u64)> = Vec::new();
        for line in text.lines() {
            let Ok(row) = serde_json::from_str::<TradeLine>(line) else {
                continue;
            };
            let (Some(t), [a, b]) = (millis(row.time), row.side_info.as_slice()) else {
                continue;
            };
            seen.push((t, a.oid.max(b.oid)));
            let Some((_, _, sz_dec, px_dec)) = COINS.iter().find(|c| c.0 == row.coin) else {
                continue;
            };
            let (Some(px), Some(sz)) = (units(row.px, *px_dec), units(row.sz, *sz_dec)) else {
                continue;
            };
            let buy = row.side == "B";
            let taker = if buy { a } else { b }.user;
            let twap = (row.hash.len() > 2 && row.hash[2..].bytes().all(|c| c == b'0'))
                .then(|| u64::from_str_radix(taker.get(2..18).unwrap_or_default(), 16).ok())
                .flatten();
            // which of the two rested is told by the book: kept under both
            for oid in [a.oid, b.oid] {
                self.by_oid.entry(oid).or_default().push_back(Print {
                    t,
                    px,
                    sz,
                    buy,
                    twap,
                });
            }
        }
        seen.sort_unstable();
        for (t, oid) in seen {
            if self
                .clock
                .last()
                .is_none_or(|last| oid > last.0 && t >= last.1)
            {
                self.clock.push((oid, t));
            }
        }
        Ok(())
    }

    fn forget(&mut self, before: u64) {
        self.by_oid
            .retain(|_, v| v.back().is_some_and(|p| p.t >= before));
        let at = self.clock.partition_point(|c| c.1 < before);
        self.clock.drain(..at.saturating_sub(1));
    }

    /// When an order of this number came.
    fn time_of(&self, oid: u64) -> Option<u64> {
        let at = self.clock.partition_point(|c| c.0 < oid);
        let (after, before) = (self.clock.get(at)?, self.clock.get(at.checked_sub(1)?)?);
        let share = (oid - before.0) as f64 / (after.0 - before.0) as f64;
        Some(before.1 + ((after.1 - before.1) as f64 * share) as u64)
    }
}

#[derive(Default)]
struct Side {
    levels: BTreeMap<i64, i64>,
}

/// `[bid, its lots, ask, its lots]`
type Top = [i64; 4];

/// How long an order must stand at the best price to count as shown.
const STOOD_MS: u64 = 5_000;

/// The best prices by time, and the orders that came to them.
#[derive(Default)]
struct Look {
    /// what the last millisecond ended with, not written yet
    held: (u64, Top),
    written: (u64, Top),
    rows: String,
    /// order -> (time, bid, its size over the mean of the two best levels, inside the spread)
    came: HashMap<u64, (u64, bool, f64, bool)>,
    stood: String,
}

impl Look {
    fn top(&mut self, t: u64, top: Top) {
        if top == self.held.1 {
            return;
        }
        if t > self.held.0 {
            let ((at, now), (last, old)) = (self.held, self.written);
            if at > 0 && (now[0] + now[2] != old[0] + old[2] || at >= last + 100) {
                self.rows += &format!("{at},{},{},{},{}\n", now[0], now[1], now[2], now[3]);
                self.written = self.held;
            }
        }
        self.held = (t, top);
    }

    /// An order came: kept when it is at the best price and large, or one of a few small ones.
    fn came(&mut self, t: u64, oid: u64, before: Top, (buy, px, sz): (bool, i64, i64)) {
        let [bid, bid_sz, ask, ask_sz] = before;
        let (at_best, inside) = if buy {
            (px >= bid && px < ask, px > bid)
        } else {
            (px <= ask && px > bid, px < ask)
        };
        let level = (bid as f64 * bid_sz as f64 + ask as f64 * ask_sz as f64) / 2.0;
        let share = px as f64 * sz as f64 / level;
        if at_best && (share >= 0.5 || (share < 0.25 && oid.is_multiple_of(32))) {
            self.came.insert(oid, (t, buy, share, inside));
        }
    }

    fn gone(&mut self, t: u64, oid: u64) {
        if let Some((from, buy, share, inside)) = self.came.remove(&oid) {
            if t >= from + STOOD_MS {
                self.stood +=
                    &format!("{from},{},{share:.3},{}\n", u8::from(buy), u8::from(inside));
            }
        }
    }

    /// Writes the hour.
    fn cut(&mut self, t: u64, out: &Path, name: &str) -> Result<()> {
        let stood: Vec<u64> = self
            .came
            .iter()
            .filter(|(_, o)| t >= o.0 + STOOD_MS)
            .map(|(oid, _)| *oid)
            .collect();
        for oid in stood {
            self.gone(t, oid);
        }
        std::fs::write(
            out.join(format!("{name}.l1")),
            std::mem::take(&mut self.rows),
        )?;
        std::fs::write(
            out.join(format!("{name}.big")),
            std::mem::take(&mut self.stood),
        )?;
        Ok(())
    }
}

/// How many levels of a side the sums of a state take.
const DEEP: usize = 5;

/// The book at given moments, with what has come to the best prices up to then.
struct States {
    moments: std::iter::Peekable<std::vec::IntoIter<u64>>,
    /// the last best prices that did not cross, and since when they stand
    top: (u64, Top),
    /// the order flow at the best prices so far (Cont, Kukanov, Stoikov), price x lots
    flow: f64,
    /// the mean of the two best levels, price x lots, summed over ms
    level_ms: f64,
    rows: std::io::BufWriter<std::fs::File>,
}

impl States {
    fn open(folder: &Path, coin: &str) -> Result<Self> {
        let path = folder.join(format!("{coin}.moments"));
        let text = std::fs::read_to_string(&path).with_context(|| path.display().to_string())?;
        let moments: Vec<u64> = text.lines().map(str::parse).collect::<Result<_, _>>()?;
        if !moments.is_sorted() {
            return Err(anyhow!("{}: the moments must rise", path.display()));
        }
        let file = std::fs::File::create(folder.join(format!("{coin}.states")))?;
        Ok(Self {
            moments: moments.into_iter().peekable(),
            top: (0, [0; 4]),
            flow: 0.0,
            level_ms: 0.0,
            rows: std::io::BufWriter::new(file),
        })
    }

    fn level(&self) -> f64 {
        let [bid, bid_sz, ask, ask_sz] = self.top.1.map(|v| v as f64);
        (bid * bid_sz + ask * ask_sz) / 2.0
    }

    /// Writes the moments before `t`: the book has not changed since.
    fn until(&mut self, t: u64, sides: &[Side; 2]) -> Result<()> {
        while let Some(at) = self.moments.next_if(|m| *m < t) {
            if self.top.0 == 0 {
                continue;
            }
            let worth = |(px, sz): (&i64, &i64)| *px as f64 * *sz as f64;
            let bids: f64 = sides[1].levels.iter().rev().take(DEEP).map(worth).sum();
            let asks: f64 = sides[0].levels.iter().take(DEEP).map(worth).sum();
            let level_ms = self.level_ms + self.level() * at.saturating_sub(self.top.0) as f64;
            let [bid, bid_sz, ask, ask_sz] = self.top.1;
            writeln!(
                self.rows,
                "{at},{bid},{bid_sz},{ask},{ask_sz},{bids:.0},{asks:.0},{:.0},{level_ms:.0}",
                self.flow
            )?;
        }
        Ok(())
    }

    fn top(&mut self, t: u64, top: Top) {
        let (since, old) = self.top;
        if top == old {
            return;
        }
        if since > 0 {
            self.level_ms += self.level() * t.saturating_sub(since) as f64;
            self.flow += flow(old, top);
        }
        self.top = (t, top);
    }
}

/// What one change of the best prices says of the order flow: above zero, to buy.
fn flow(old: Top, new: Top) -> f64 {
    let worth = |px: i64, sz: i64, counts: bool| if counts { px as f64 * sz as f64 } else { 0.0 };
    worth(new[0], new[1], new[0] >= old[0])
        - worth(old[0], old[1], new[0] <= old[0])
        - worth(new[2], new[3], new[2] <= old[2])
        + worth(old[2], old[3], new[2] >= old[2])
}

/// One market as the pass goes over it.
struct Follow {
    coin: usize,
    /// oid -> (bid, price, size); the order they came in is the order of `rank`
    orders: HashMap<u64, (bool, i64, i64, u64)>,
    rank: u64,
    sides: [Side; 2],
    events: Vec<Event>,
    /// how many of `events` are the orders that rested when the hour began
    carried: usize,
    book_ms: u64,
    crossed_since: Option<u64>,
    purged: u64,
    dirty: bool,
    look: Option<Look>,
    states: Option<States>,
    twaps: Twaps,
}

impl Follow {
    /// The best of both sides, unless the book is crossed or empty.
    fn top(&self) -> Option<Top> {
        let (bid, ask) = (
            self.sides[1].levels.last_key_value()?,
            self.sides[0].levels.first_key_value()?,
        );
        (bid.0 < ask.0).then_some([*bid.0, *bid.1, *ask.0, *ask.1])
    }

    fn best(&self) -> (Option<i64>, Option<i64>) {
        (
            self.sides[1].levels.last_key_value().map(|l| *l.0),
            self.sides[0].levels.first_key_value().map(|l| *l.0),
        )
    }

    fn set(&mut self, t: u64, oid: u64, buy: bool, px: i64, sz: i64) {
        if let Some(states) = &mut self.states {
            states
                .until(t, &self.sides)
                .expect("the states are written");
        }
        let old = self.orders.get(&oid).copied();
        let (buy, px, was, rank) = old.unwrap_or_else(|| {
            self.rank += 1;
            (buy, px, 0, self.rank)
        });
        if old.is_none() && sz == 0 {
            return;
        }
        let before = self.look.as_ref().and_then(|_| self.top());
        let levels = &mut self.sides[usize::from(buy)].levels;
        let shown = levels.entry(px).or_insert(0);
        *shown += sz - was;
        if *shown <= 0 {
            levels.remove(&px);
        }
        if sz > 0 {
            self.orders.insert(oid, (buy, px, sz, rank));
        } else {
            self.orders.remove(&oid);
        }
        self.dirty = true;
        if self.states.is_some() {
            let top = self.top();
            if let (Some(states), Some(top)) = (&mut self.states, top) {
                states.top(t, top);
            }
            // the events are for a replay: there is none
            return;
        }
        let after = self.look.as_ref().and_then(|_| self.top());
        if let Some(look) = &mut self.look {
            if let Some(after) = after {
                look.top(t, after);
            }
            if let (None, Some(before)) = (old, before) {
                look.came(t, oid, before, (buy, px, sz));
            } else if sz == 0 {
                look.gone(t, oid);
            }
            // the events are for a replay: there is none
            return;
        }
        self.events.push(Event::Rest {
            t_ms: t,
            oid,
            buy,
            px,
            sz,
        });
    }

    /// Shows the book as it stood before what comes at `t`.
    fn show(&mut self, t: u64) {
        let crossed = matches!(self.best(), (Some(bid), Some(ask)) if bid >= ask);
        if crossed {
            let since = *self.crossed_since.get_or_insert(t);
            if t < since + CROSSED_MS {
                return;
            }
            // the oldest of the orders that cross is the one whose end was not seen
            while let (Some(bid), Some(ask)) = self.best() {
                if bid < ask {
                    break;
                }
                let oldest = self
                    .orders
                    .iter()
                    .filter(|(_, o)| if o.0 { o.1 >= ask } else { o.1 <= bid })
                    .min_by_key(|(_, o)| o.3)
                    .map(|(oid, o)| (*oid, o.0, o.1));
                let Some((oid, buy, px)) = oldest else { break };
                self.purged += 1;
                self.set(t, oid, buy, px, 0);
            }
        }
        self.crossed_since = None;
        if !self.dirty || t < self.book_ms + BOOK_EVERY_MS {
            return;
        }
        self.dirty = false;
        self.book_ms = t;
        let pair = |l: (&i64, &i64)| (*l.0, *l.1);
        self.events.push(Event::Book {
            t_ms: t,
            bids: self.sides[1]
                .levels
                .iter()
                .rev()
                .take(LEVELS)
                .map(pair)
                .collect(),
            asks: self.sides[0].levels.iter().take(LEVELS).map(pair).collect(),
        });
    }

    /// The events of the hour; the next hour starts with what rests now.
    fn cut(&mut self, t: u64) -> Vec<Event> {
        let mut rests: Vec<_> = self.orders.iter().map(|(oid, o)| (o.3, *oid, *o)).collect();
        rests.sort_unstable_by_key(|r| r.0);
        let start = rests
            .iter()
            .map(|(_, oid, (buy, px, sz, _))| Event::Rest {
                t_ms: t,
                oid: *oid,
                buy: *buy,
                px: *px,
                sz: *sz,
            })
            .collect();
        self.dirty = true;
        self.carried = rests.len();
        std::mem::replace(&mut self.events, start)
    }
}

struct Slice<'a>(&'a [Event], usize);
impl Tape for Slice<'_> {
    fn next_event(&mut self) -> Option<Event> {
        self.1 += 1;
        self.0.get(self.1 - 1).cloned()
    }
    fn progress(&self) -> f64 {
        0.0
    }
}

/// The same with the best prices of its own books, each `ms` before its moment (`Params::peek_ms`).
struct Peek<'a> {
    tape: Slice<'a>,
    quotes: VecDeque<Event>,
}
impl<'a> Peek<'a> {
    fn new(events: &'a [Event], ms: u64) -> Self {
        let quote = |e: &Event| match e {
            Event::Book { t_ms, bids, asks } => Some(Event::Reference {
                source: 0,
                t_ms: t_ms.saturating_sub(ms),
                bid: bids.first()?.0,
                ask: asks.first()?.0,
            }),
            _ => None,
        };
        Peek {
            tape: Slice(events, 0),
            quotes: events.iter().filter_map(quote).collect(),
        }
    }
}
impl Tape for Peek<'_> {
    fn next_event(&mut self) -> Option<Event> {
        let next = self.tape.0.get(self.tape.1).map(|e| e.t_ms());
        let due = |q: &mut Event| next.is_some_and(|t| q.t_ms() <= t);
        self.quotes
            .pop_front_if(due)
            .or_else(|| self.tape.next_event())
    }
    fn progress(&self) -> f64 {
        0.0
    }
}

/// `(price steps, lots)`, the best price first.
type Levels = [(i64, i64)];

/// The books of a tape by time: what closing the rest of an order would have cost.
struct Books<'a>(Vec<&'a Event>);
impl Books<'_> {
    fn at(&self, t: u64) -> Option<(&Levels, &Levels)> {
        let after = self.0.partition_point(|e| e.t_ms() <= t);
        match self.0.get(after.checked_sub(1)?)? {
            Event::Book { bids, asks, .. } if !bids.is_empty() && !asks.is_empty() => {
                Some((bids, asks))
            }
            _ => None,
        }
    }

    fn mid(&self, t: u64) -> Option<f64> {
        let (bids, asks) = self.at(t)?;
        Some((bids[0].0 + asks[0].0) as f64 / 2.0)
    }

    /// `usd` of an order that started at `from`, taken at `t`: its cost over the mid of
    /// the start, and over the mid 5 s after, in bps without fees. Past the levels of the book the
    /// last one is taken to hold the rest.
    fn close(&self, m: &Market, buy: bool, usd: f64, from: u64, t: u64) -> Option<(f64, f64)> {
        let (start, later) = (self.mid(from)?, self.mid(t + 5_000)?);
        let (bids, asks) = self.at(t)?;
        let side = if buy { asks } else { bids };
        let mut need = usd / (start / 10f64.powi(m.px_decimals as i32));
        let (mut got, mut paid) = (0.0, 0.0);
        for (i, (px, lots)) in side.iter().enumerate() {
            let mut take = (*lots as f64 / 10f64.powi(m.sz_decimals as i32)).min(need);
            if i + 1 == side.len() {
                take = need;
            }
            need -= take;
            got += take;
            paid += take * *px as f64;
            if need <= 0.0 {
                break;
            }
        }
        let sign = if buy { 1.0 } else { -1.0 };
        let over = |mid: f64| sign * (paid / got - mid) / start * 10_000.0;
        (got > 0.0).then(|| (over(start), over(later)))
    }
}

struct Job {
    market: Market,
    name: String,
    events: Vec<Event>,
    /// large orders start within the hour from this moment; the tape goes on past it
    from: u64,
    /// the parts of TWAPs to come, and the trades that were parts of one
    strikes: Arc<Vec<Strike>>,
    twaps: HashSet<TradeAt>,
}

/// 1 December 2025, 00:00 UTC.
const DAY_ONE_MS: u64 = 1_764_547_200_000;
const HOUR_MS: u64 = 3_600_000;
/// Large orders start this often, from the first day on.
const START_EVERY_MS: u64 = 660_000;
/// The engines read this much of a tape before its first large order.
const WARM_MS: u64 = 60_000;
/// The tape of an hour of starts goes on this long: the longest order and the markout after it.
const TAIL_MS: u64 = 33 * 60_000;

/// What the market did over a tape: the deviation of its moves a second (bps), and USD a second.
fn pace(job: &Job, books: &Books<'_>) -> (f64, f64) {
    let m = &job.market;
    let scale = 10f64.powi((m.px_decimals + m.sz_decimals) as i32);
    let (first, last) = (job.from, job.from + HOUR_MS);
    let mids: Vec<f64> = (first / 1_000..last / 1_000)
        .filter_map(|s| books.mid(s * 1_000))
        .collect();
    let moves: Vec<f64> = mids
        .windows(2)
        .map(|w| (w[1] / w[0] - 1.0) * 10_000.0)
        .collect();
    let square = moves.iter().map(|x| x * x).sum::<f64>() / moves.len().max(1) as f64;
    let usd: f64 = job
        .events
        .iter()
        .filter_map(|e| match e {
            Event::Trade { t_ms, px, sz, .. } if (first..last).contains(t_ms) => {
                Some(*px as f64 * *sz as f64 / scale)
            }
            _ => None,
        })
        .sum();
    (square.sqrt(), usd / (HOUR_MS / 1_000) as f64)
}

/// The large orders of an hour, worked as their plans say: one line an order.
fn replay_large(job: &Job, plans: &[(String, Params)], out: &Path) -> Result<()> {
    let market = &job.market;
    let books = Books(
        job.events
            .iter()
            .filter(|e| matches!(e, Event::Book { .. }))
            .collect(),
    );
    let trades: Vec<(u64, i64, f64)> = job
        .events
        .iter()
        .filter_map(|e| match e {
            Event::Trade { t_ms, px, sz, .. } => Some((*t_ms, *px, *sz as f64)),
            _ => None,
        })
        .collect();
    let end = books.0.last().map_or(0, |e| e.t_ms());
    let (sigma, usd_s) = pace(job, &books);
    let px_scale = 10f64.powi(market.px_decimals as i32);
    let sz_scale = 10f64.powi(market.sz_decimals as i32);
    let mut text = String::from(
        "plan,t_ms,side,filled,maker_usd,taker_usd,fees,price,mo30,tau_ms,end_ms,fills,s0,s5,s10,share,sigma,usd_s,tw_usd,tw_m5,rest_m5\n",
    );
    let first = (job.from + WARM_MS - DAY_ONE_MS).div_ceil(START_EVERY_MS);
    let last = (job.from + WARM_MS + HOUR_MS - DAY_ONE_MS).div_ceil(START_EVERY_MS);
    for (name, params) in plans {
        let time = params.parent.context("not a large order")?.duration_ms;
        // orders of one side never overlap in a run: as many runs as it takes
        let runs = time / START_EVERY_MS + 1;
        for phase in 0..runs {
            let mut params = params.clone();
            params.strikes = job.strikes.clone();
            params.arrivals = (first..last)
                .filter(|n| n % runs == phase)
                .map(|n| DAY_ONE_MS + n * START_EVERY_MS)
                .flat_map(|t| [(t, true), (t, false)])
                .collect();
            if params.arrivals.is_empty() {
                continue;
            }
            let report = run(
                market,
                &params,
                &mut Slice(&job.events, 0),
                &mut |_: f64| true,
            )
            .map_err(|e| anyhow!("{} {name}: {e}", job.name))?;
            for r in &report.execution.rounds_table {
                let (Some(start), Some(done)) = (books.mid(r.t_ms), r.fills.last()) else {
                    continue;
                };
                // every way alike: its whole time, and the markout after it, must be on the tape
                if r.t_ms + time + 35_000 > end {
                    continue;
                }
                let start = start / px_scale;
                let way = if r.side == "buy" { 1.0 } else { -1.0 };
                let size: f64 = r.fills.iter().map(|f| f.2).sum();
                let paid = r.fills.iter().map(|f| f.1 * f.2).sum::<f64>() / size;
                let tau = r
                    .fills
                    .iter()
                    .map(|f| f.2 * f.0.saturating_sub(r.t_ms) as f64)
                    .sum::<f64>()
                    / size;
                let after = books.mid(done.0 + 30_000).map(|m| m / px_scale);
                // the mean of the root of what the order had filled before each fill, USD, its
                // passive fills counted at 0, a half and 1: the shape of its own impact
                let mut shape = [0.0f64; 3];
                for (sum, weight) in shape.iter_mut().zip([0.0, 0.5, 1.0]) {
                    let (mut before, mut pending, mut at) = (0.0f64, 0.0f64, 0u64);
                    for (t, px, sz, taker) in &r.fills {
                        if *t != at {
                            before += pending;
                            (pending, at) = (0.0, *t);
                        }
                        *sum += sz / size * before.sqrt();
                        pending += px * sz * if *taker { 1.0 } else { weight };
                    }
                }
                // its passive fills against all that traded at their prices while it worked
                let mut at_prices: HashMap<i64, f64> = HashMap::new();
                for (_, px, sz, _) in r.fills.iter().filter(|f| !f.3) {
                    *at_prices.entry((px * px_scale).round() as i64).or_default() += sz;
                }
                let ours: f64 = at_prices.values().sum();
                let from = trades.partition_point(|t| t.0 < r.t_ms);
                let to = trades.partition_point(|t| t.0 <= done.0);
                let all: f64 = trades[from..to.max(from)]
                    .iter()
                    .filter(|t| at_prices.contains_key(&t.1))
                    .map(|t| t.2 / sz_scale)
                    .sum();
                // the passive fills that were a TWAP's part against the others: USD of the first,
                // and what the mid 5 s after says of the price of each kind (plus: paid too much)
                let mut kinds = [(0.0f64, 0.0f64); 2];
                for (t, px, sz, _) in r.fills.iter().filter(|f| !f.3) {
                    let Some(later) = books.mid(t + 5_000) else {
                        continue;
                    };
                    let key = (*t, (px * px_scale).round() as i64, r.side != "buy");
                    let (usd, over) = &mut kinds[usize::from(job.twaps.contains(&key))];
                    *usd += px * sz;
                    *over += px * sz * way * (px - later / px_scale) / start * 10_000.0;
                }
                let after5 = |(usd, over): (f64, f64)| {
                    if usd > 0.0 {
                        format!("{:.4}", over / usd)
                    } else {
                        String::new()
                    }
                };
                let usd = r.maker_usd + r.taker_usd;
                text += &format!(
                    "{name},{},{},{:.4},{:.0},{:.0},{:.4},{:.4},{},{tau:.0},{},{},{:.1},{:.1},{:.1},{:.3},{sigma:.4},{usd_s:.0},{:.0},{},{}\n",
                    r.t_ms,
                    r.side,
                    r.filled,
                    r.maker_usd,
                    r.taker_usd,
                    r.fees_usd / usd * 10_000.0,
                    way * (paid - start) / start * 10_000.0,
                    after.map_or(String::new(), |m| format!("{:.4}", way * (paid - m) / start * 10_000.0)),
                    done.0 - r.t_ms,
                    r.fills.len(),
                    shape[0],
                    shape[1],
                    shape[2],
                    if all > 0.0 { ours / all } else { 0.0 },
                    kinds[1].0,
                    after5(kinds[1]),
                    after5(kinds[0]),
                );
            }
        }
    }
    let path = out.join(format!("{}.csv", job.name));
    let part = out.join(format!("{}.part", job.name));
    std::fs::File::create(&part)?.write_all(text.as_bytes())?;
    std::fs::rename(part, path)?;
    Ok(())
}

fn replay(job: &Job, plans: &[(String, Params)], out: &Path) -> Result<()> {
    let market = &job.market;
    let books = Books(
        job.events
            .iter()
            .filter(|e| matches!(e, Event::Book { .. }))
            .collect(),
    );
    let end = books.0.last().map_or(0, |e| e.t_ms());
    let mut text = String::from(
        "plan,t_ms,side,filled,fill_ms,usd,taker_usd,fees,send,m5,m30,left_send,left_c5,each\n",
    );
    for (name, params) in plans {
        let mut tape: Box<dyn Tape> = match params.peek_ms {
            Some(ms) => Box::new(Peek::new(&job.events, ms)),
            None => Box::new(Slice(&job.events, 0)),
        };
        let report = match run(market, params, tape.as_mut(), &mut |_: f64| true) {
            Ok(report) => report,
            Err(RunError::Invalid(why)) => return Err(anyhow!("{} {name}: {why}", job.name)),
            Err(RunError::Cancelled) => return Err(anyhow!("stopped")),
        };
        if params.alo_priority_ms > 0 {
            // an ALO priority is paid again at every placement
            println!(
                "placed {name} {} orders {} moves {}",
                job.name, report.execution.rounds, report.orders.requotes
            );
        }
        let cell = |v: Option<f64>| v.map_or(String::new(), |v| format!("{v:.5}"));
        for r in &report.execution.rounds_table {
            let due = r.t_ms + params.round_every_ms;
            // its time, and the markout after it, must be on the tape: for every way alike
            if due + 35_000 > end {
                continue;
            }
            let at = params.delays.partition_point(|d| d[0] <= due);
            let out_ms = match params.delays.get(at.saturating_sub(1)) {
                Some(d) => d[1],
                None => params.latency_ms,
            };
            let left = (r.filled < 0.999)
                .then(|| {
                    let usd = params.size_usd * (1.0 - r.filled);
                    books.close(market, r.side == "buy", usd, r.t_ms, due + out_ms)
                })
                .flatten();
            let fee = market.taker_fee * 10_000.0;
            let usd = r.maker_usd + r.taker_usd;
            // every fill: time:price:size:taker
            let each: Vec<String> = r
                .fills
                .iter()
                .map(|(t, px, sz, taker)| format!("{t}:{px}:{sz}:{}", u8::from(*taker)))
                .collect();
            let bps = |v: f64| v / usd * 10_000.0;
            text += &format!(
                "{name},{},{},{:.4},{},{usd:.2},{:.2},{},{},{},{},{},{},{}\n",
                r.t_ms,
                r.side,
                r.filled,
                r.fill_ms.map_or(String::new(), |v| v.to_string()),
                r.taker_usd,
                cell((usd > 0.0).then(|| bps(r.fees_usd))),
                cell(r.shortfall_bps),
                cell(r.m5_usd.map(bps)),
                cell(r.m30_usd.map(bps)),
                cell(left.map(|l| l.0 + fee)),
                cell(left.map(|l| l.1 + fee)),
                each.join(" "),
            );
        }
    }
    let path = out.join(format!("{}.csv", job.name));
    let part = out.join(format!("{}.part", job.name));
    std::fs::File::create(&part)?.write_all(text.as_bytes())?;
    std::fs::rename(part, path)?;
    Ok(())
}

/// The text between `key` and the next quote (or comma, for a number).
fn field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let at = line.find(key)? + key.len();
    let rest = &line[at..];
    Some(&rest[..rest.find(['"', ',', '}'])?])
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [dir, first, last, plans, out] = args
        .get(..5)
        .map(|a| [&a[0], &a[1], &a[2], &a[3], &a[4]])
        .context("l4_history <folder> <first day> <last day> <plans.json> <out> [jobs]")?;
    let jobs: usize = args.get(5).map_or(Ok(8), |n| n.parse())?;
    let (dir, out) = (PathBuf::from(dir), PathBuf::from(out));
    std::fs::create_dir_all(&out)?;
    let (look, states) = (plans == "l1", plans == "states");
    let given: BTreeMap<String, Plan> = if look || states {
        BTreeMap::new()
    } else {
        serde_json::from_str(&std::fs::read_to_string(plans)?)?
    };
    let mut plans = Vec::new();
    for (name, plan) in given {
        let mut params = plan.params;
        params.exact = match plan.exact.as_str() {
            "prints" => ExactQueue::Prints,
            "crossing" => ExactQueue::Crossing,
            _ => ExactQueue::Off,
        };
        if let Some(path) = plan.delays {
            params.delays = serde_json::from_str(&std::fs::read_to_string(path)?)?;
        }
        plans.push((name, params.checked().map_err(|e| anyhow!(e))?));
    }
    let large = plans.first().is_some_and(|(_, p)| p.parent.is_some());
    let plans = Arc::new(plans);
    let (send, take) = mpsc::sync_channel::<Job>(2);
    let take = Arc::new(Mutex::new(take));
    let workers: Vec<_> = (0..jobs)
        .map(|_| {
            let (take, plans, out) = (take.clone(), plans.clone(), out.clone());
            std::thread::spawn(move || loop {
                let Ok(job) = take.lock().expect("the queue").recv() else {
                    return;
                };
                let work = if large { replay_large } else { replay };
                if let Err(error) = work(&job, &plans, &out) {
                    eprintln!("{}: {error}", job.name);
                }
            })
        })
        .collect();
    if dir.as_os_str() == "tapes" {
        let mut tapes: Vec<PathBuf> = std::fs::read_dir(first)?
            .map(|e| Ok(e?.path()))
            .collect::<Result<_>>()?;
        tapes.retain(|p| p.extension().is_some_and(|e| e == "kl2"));
        tapes.sort();
        for path in tapes {
            let mut tape = FileTape::open(&path).map_err(|e| anyhow!(e))?;
            let market = market_of(tape.header());
            let events = std::iter::from_fn(|| tape.next_event()).collect();
            let name = path.file_stem().context("a name")?.to_string_lossy().into();
            send.send(Job {
                market,
                name,
                events,
                from: 0,
                strikes: Arc::default(),
                twaps: HashSet::new(),
            })?;
        }
        drop(send);
        for worker in workers {
            worker.join().map_err(|_| anyhow!("a worker broke"))?;
        }
        println!("HISTORY-DONE");
        return Ok(());
    }
    let (first, last): (u32, u32) = (first.parse()?, last.parse()?);
    let file = |kind: &str, at: u32| {
        dir.join(format!("{kind}/202512{:02}-{:02}.gz", at / 24 + 1, at % 24))
    };
    let mut prints = Prints::default();
    let mut follow: Vec<Follow> = (0..COINS.len())
        .map(|coin| {
            let states = states
                .then(|| States::open(&out, COINS[coin].0))
                .transpose()?;
            Ok(Follow {
                coin,
                orders: HashMap::new(),
                rank: 0,
                sides: Default::default(),
                events: Vec::new(),
                book_ms: 0,
                crossed_since: None,
                purged: 0,
                dirty: false,
                carried: 0,
                look: look.then(Look::default),
                states,
                twaps: Twaps::default(),
            })
        })
        .collect::<Result<_>>()?;
    let from = (first - 1) * 24;
    if from > 0 && file("trades", from - 1).exists() {
        prints.load(&file("trades", from - 1))?;
    }
    prints.load(&file("trades", from))?;
    let mut now = 0u64;
    // the hour before, waiting for the start of this one: (its job, rests this one starts with)
    let mut waiting: Vec<Option<Job>> = COINS.iter().map(|_| None).collect();
    for at in from..last * 24 {
        if at + 1 < 31 * 24 {
            prints.load(&file("trades", at + 1))?;
        }
        let started = std::time::Instant::now();
        let mut reader = lines(&file("diffs", at))?;
        let mut line = String::new();
        let (mut rows, mut fills, mut unknown, mut odd) = (0u64, 0u64, 0u64, 0u64);
        let mut apart: Vec<i64> = Vec::new();
        loop {
            line.clear();
            if reader.read_line(&mut line)? == 0 {
                break;
            }
            let coin = field(&line, "\"coin\":\"").unwrap_or_default();
            let Some(which) = COINS.iter().position(|c| c.0 == coin) else {
                continue;
            };
            rows += 1;
            let (_, _, sz_dec, px_dec) = COINS[which];
            let (Some(oid), Some(side), Some(px)) = (
                field(&line, "\"oid\":").and_then(|v| v.parse::<u64>().ok()),
                field(&line, "\"side\":\""),
                field(&line, "\"px\":\"").and_then(|v| units(v, px_dec)),
            ) else {
                odd += 1;
                continue;
            };
            let buy = side == "B";
            let f = &mut follow[which];
            if let Some(sz) = field(&line, "\"new\":{\"sz\":\"") {
                let Some(sz) = units(sz, sz_dec) else {
                    odd += 1;
                    continue;
                };
                // a trigger that fired has an old number: the clock does not go back
                if let Some(t) = prints.time_of(oid) {
                    now = now.max(t);
                }
                f.show(now);
                f.set(now, oid, buy, px, sz);
                continue;
            }
            let left = match field(&line, "\"newSz\":\"") {
                Some(sz) => units(sz, sz_dec).unwrap_or(0),
                None => 0,
            };
            let Some((_, _, had, _)) = f.orders.get(&oid).copied() else {
                unknown += 1;
                continue;
            };
            // what left the order and was printed is a fill; the rest of it was canceled
            let mut gone = had - left;
            while gone > 0 {
                let Some(queue) = prints.by_oid.get_mut(&oid) else {
                    break;
                };
                // an owner may cut an order down where it stands: a print still to come is not it
                let due = |p: &Print| p.t <= now + PRINT_AHEAD_MS;
                let Some(print) = queue.pop_front_if(|p| due(p)) else {
                    break;
                };
                if print.px != px || print.buy == buy {
                    // it was the taker of that one, before it rested
                    continue;
                }
                if print.sz > gone {
                    queue.push_front(print);
                    break;
                }
                fills += 1;
                if fills.is_multiple_of(16) {
                    apart.push(print.t as i64 - now as i64);
                }
                now = now.max(print.t);
                f.show(now);
                gone -= print.sz;
                if let Some(taker) = print.twap.filter(|_| large) {
                    let usd = px as f64 * print.sz as f64 / 10f64.powi((px_dec + sz_dec) as i32);
                    f.twaps.on_trade(now, taker, print.buy, px, usd);
                }
                f.events.push(Event::Trade {
                    t_ms: now,
                    px,
                    sz: print.sz,
                    buy: print.buy,
                    tid: oid,
                });
            }
            f.show(now);
            f.set(now, oid, buy, px, left);
        }
        apart.sort_unstable();
        let p = |share: f64| {
            apart
                .get((apart.len() as f64 * share) as usize)
                .copied()
                .unwrap_or(0)
        };
        println!(
            "{}-{:02}: rows {rows} fills {fills} unknown {unknown} odd {odd} purged {}/{} clock ms p5 {} p50 {} p95 {} rest {}/{} {:.0} s",
            at / 24 + 1,
            at % 24,
            follow[0].purged,
            follow[1].purged,
            p(0.05),
            p(0.5),
            p(0.95),
            follow[0].orders.len(),
            follow[1].orders.len(),
            started.elapsed().as_secs_f64()
        );
        for f in &mut follow {
            let carried = f.carried;
            let events = f.cut(now);
            let name = format!("{}-{:02}-{:02}", COINS[f.coin].0, at / 24 + 1, at % 24);
            if let Some(look) = &mut f.look {
                look.cut(now, &out, &name)?;
                continue;
            }
            if let Some(states) = &mut f.states {
                states.rows.flush()?;
                continue;
            }
            if let Some(mut job) = waiting[f.coin].take() {
                let until = job.from + HOUR_MS + WARM_MS + TAIL_MS;
                let more = events[carried..].iter().take_while(|e| e.t_ms() <= until);
                job.events.extend(more.cloned());
                (job.strikes, job.twaps) = f.twaps.of(job.from, until);
                send.send(job)?;
            }
            if !out.join(format!("{name}.csv")).exists() {
                let (coin, asset_id, sz_decimals, px_decimals) = COINS[f.coin];
                let job = Job {
                    from: DAY_ONE_MS + u64::from(at) * HOUR_MS,
                    market: Market {
                        coin: coin.into(),
                        asset_id,
                        sz_decimals,
                        px_decimals,
                        spot: false,
                        growth_mode: false,
                        maker_fee: 0.000_15,
                        taker_fee: 0.000_45,
                        levels: LEVELS,
                    },
                    name,
                    events,
                    strikes: Arc::default(),
                    twaps: HashSet::new(),
                };
                if large {
                    waiting[f.coin] = Some(job);
                } else {
                    send.send(job)?;
                }
            }
        }
        prints.forget(now.saturating_sub(600_000));
        for f in &mut follow {
            f.twaps.forget(now.saturating_sub(2 * HOUR_MS));
        }
    }
    for (job, f) in waiting.into_iter().zip(&follow) {
        let Some(mut job) = job else { continue };
        (job.strikes, job.twaps) = f.twaps.of(job.from, u64::MAX);
        send.send(job)?;
    }
    drop(send);
    for worker in workers {
        worker.join().map_err(|_| anyhow!("a worker broke"))?;
    }
    println!("HISTORY-DONE");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_flow_at_the_best_prices() {
        let old = [100, 5, 101, 7];
        // more to buy at the same price, and less of it
        assert_eq!(flow(old, [100, 8, 101, 7]), 300.0);
        assert_eq!(flow(old, [100, 1, 101, 7]), -400.0);
        // the ask is taken and the next one is higher: to buy
        assert_eq!(flow(old, [100, 5, 102, 9]), 707.0);
        // the bid falls: what stood there is gone
        assert_eq!(flow(old, [99, 4, 101, 7]), -500.0);
    }

    #[test]
    fn a_twap_is_told_by_its_rhythm_once_it_is_large() {
        let mut twaps = Twaps::default();
        for part in 0..4u64 {
            // a part in two prints, and somebody who trades without the rhythm
            for t in [part * 30_000, part * 30_000 + 400] {
                twaps.on_trade(1_000_000 + t, 7, true, 100, 20_000.0);
            }
            twaps.on_trade(1_000_000 + part * 11_000, 8, true, 100, 90_000.0);
        }
        let due: Vec<(u64, f64)> = twaps.strikes.iter().map(|s| (s.due_ms, s.usd)).collect();
        // 100 000 is reached with the first print of the third part
        assert_eq!(due, [(1_090_000, 40_000.0), (1_120_000, 40_000.0)]);
        let (strikes, trades) = twaps.of(1_100_000, u64::MAX);
        assert_eq!((strikes.len(), trades.len()), (1, 0));
    }
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Whose position and whose money: the account of each bot on each of its markets.
//!
//! A market belongs to one bot. What the bot's own orders filled is its position `v`; what anybody else did there (a
//! trade by hand, another program, a liquidation) is `outside`, and `v + outside` is the position of the account, always.
//! An outside trade against the bot's position takes from it first: the bot cannot hold what the account does not. While
//! anything is outside, or once something was taken, the bot opens nothing there.
//!
//! The day starts at 00:00 UTC. What a bot made today is the cash of its fills, its fees and its funding since then, plus
//! what its position is worth now, less what it was worth at midnight. Nothing is rounded and nothing is guessed: while
//! the price of midnight is not known, the day's figure is not known either. No I/O here: `core_bot_ledger.rs` feeds it.

use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use std::collections::{HashMap, VecDeque};

pub const DAY_MS: u64 = 86_400_000;
/// The changes of a position that are kept to tell what it was at an earlier moment (funding).
const LOG: usize = 50_000;

fn float(x: Decimal) -> f64 {
    x.to_f64().unwrap_or(0.0)
}

/// Something that happened since the day of a row began.
#[derive(Debug, Clone, Copy)]
struct Entry {
    t: u64,
    /// the change of the position
    sz: Decimal,
    /// money in: the fill's, its fee, its funding
    cash: f64,
    fee: f64,
    funding: f64,
}

/// What happened since the day of a row began, with its sums: they are asked for before every order that opens, and a
/// bot may have made a hundred thousand fills today.
#[derive(Debug, Clone, Default)]
struct Today {
    all: Vec<Entry>,
    sz: Decimal,
    /// the money of the fills, less their fees, with the funding
    cash: f64,
    fee: f64,
    funding: f64,
}

impl Today {
    fn of(all: Vec<Entry>) -> Today {
        let mut today = Today::default();
        all.into_iter().for_each(|e| today.push(e));
        today
    }

    fn push(&mut self, e: Entry) {
        self.sz += e.sz;
        self.cash += e.cash - e.fee + e.funding;
        self.fee += e.fee;
        self.funding += e.funding;
        self.all.push(e);
    }
}

#[derive(Debug, Clone, Default)]
pub struct Row {
    /// what the bot holds
    pub v: Decimal,
    /// its average entry price; none while flat, and for a position whose beginning is not in the file
    pub entry: Option<f64>,
    /// what the account holds beside it
    pub outside: Decimal,
    /// somebody else's trade took from the bot's position: it opens nothing until a person lets it
    pub held: bool,
    /// the day this row counts (days since 1970, UTC)
    pub day: u64,
    /// the mark at its first moment; none: not known yet (a flat start needs none)
    pub mark0: Option<f64>,
    /// made before this day
    pub earned: f64,
    today: Today,
    log: VecDeque<(u64, Decimal)>,
}

impl Row {
    fn v0(&self) -> Decimal {
        self.v - self.today.sz
    }

    /// When the position the bot holds was opened (it last stood flat, or changed sides); 0: before what the row remembers.
    pub fn opened_ms(&self) -> u64 {
        let mut held = self.v;
        for (t, sz) in self.log.iter().rev() {
            let before = held - *sz;
            if before.is_zero() || before.is_sign_negative() != self.v.is_sign_negative() {
                return *t;
            }
            held = before;
        }
        0
    }

    /// When the bot's position last changed.
    pub fn changed_ms(&self) -> u64 {
        self.log.back().map_or(0, |(t, _)| *t)
    }

    /// What the bot held at that moment.
    fn v_at(&self, t: u64) -> Decimal {
        let after: Decimal = self
            .log
            .iter()
            .rev()
            .take_while(|(at, _)| *at > t)
            .map(|(_, sz)| *sz)
            .sum();
        self.v - after
    }

    /// The result of the day at this mark; none: a price it needs is missing.
    pub fn day_pnl(&self, mark: f64) -> Option<f64> {
        let worth = |size: Decimal, px: Option<f64>| {
            if size.is_zero() {
                Some(0.0)
            } else {
                px.filter(|p| *p > 0.0).map(|p| float(size) * p)
            }
        };
        Some(self.today.cash + worth(self.v, Some(mark))? - worth(self.v0(), self.mark0)?)
    }

    pub fn fees(&self) -> f64 {
        self.today.fee
    }

    pub fn funding(&self) -> f64 {
        self.today.funding
    }

    /// Does the row need the price of that midnight to begin the day?
    pub fn asks_mark(&self, day: u64) -> bool {
        self.day < day && !self.v_at_start(day).is_zero()
    }

    fn v_at_start(&self, day: u64) -> Decimal {
        let start = day * DAY_MS;
        self.v
            - self
                .today
                .all
                .iter()
                .filter(|e| e.t >= start)
                .map(|e| e.sz)
                .sum::<Decimal>()
    }

    /// Begins `day`: what came before goes to `earned`, at the mark of its midnight.
    fn roll(&mut self, day: u64, mark: Option<f64>) -> bool {
        if self.day >= day {
            return false;
        }
        let start = day * DAY_MS;
        let all = std::mem::take(&mut self.today).all;
        let (old, new): (Vec<Entry>, Vec<Entry>) = all.into_iter().partition(|e| e.t < start);
        let later: Decimal = new.iter().map(|e| e.sz).sum();
        let v = self.v;
        (self.today, self.v) = (Today::of(old), v - later);
        let Some(made) = self.day_pnl(mark.unwrap_or(0.0)) else {
            self.v = v;
            new.into_iter().for_each(|e| self.today.push(e));
            return false;
        };
        self.earned += made;
        (self.v, self.today, self.day) = (v, Today::of(new), day);
        self.mark0 = mark;
        true
    }

    /// The position, its entry price and the log of its changes.
    fn moved(&mut self, t: u64, sz: Decimal, px: Option<f64>) {
        let (before, after) = (self.v, self.v + sz);
        self.entry = if after.is_zero() {
            None
        } else if before.is_zero() || before.is_sign_positive() != after.is_sign_positive() {
            px
        } else if after.abs() > before.abs() {
            self.entry.zip(px).map(|(was, px)| {
                (was * float(before.abs()) + px * float(sz.abs())) / float(after.abs())
            })
        } else {
            self.entry
        };
        self.v = after;
        let at = self.log.iter().rposition(|(at, _)| *at <= t);
        self.log.insert(at.map_or(0, |i| i + 1), (t, sz));
        if self.log.len() > LOG {
            self.log.pop_front();
        }
    }

    fn change(&mut self, e: Entry, px: f64) {
        self.moved(e.t, e.sz, Some(px));
        let start = self.day * DAY_MS;
        if e.t >= start {
            self.today.push(e);
        } else {
            // a fill of yesterday that is heard of today: the position of midnight was another one
            self.earned += e.cash - e.fee + e.funding + float(e.sz) * self.mark0.unwrap_or(px);
            self.mark0 = self.mark0.or(Some(px));
        }
    }
}

/// What stopped a bot for the day, and from where its loss is counted after a person let it go on.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Stop {
    pub stopped: bool,
    /// the day `from` belongs to
    pub day: u64,
    /// the day's result when a person let it go on
    pub from: f64,
}

#[derive(Debug, Default)]
pub struct Book {
    rows: HashMap<(u32, String), Row>,
    stops: HashMap<u32, Stop>,
}

impl Book {
    pub fn row(&self, bot: u32, coin: &str) -> Option<&Row> {
        self.rows.get(&(bot, coin.to_string()))
    }

    /// How many (bot, market) rows hold a position.
    pub fn held_rows(&self) -> usize {
        self.rows.values().filter(|row| !row.v.is_zero()).count()
    }

    pub fn rows(&self, bot: u32) -> impl Iterator<Item = (&str, &Row)> {
        self.rows
            .iter()
            .filter(move |((b, _), _)| *b == bot)
            .map(|((_, coin), row)| (coin.as_str(), row))
    }

    pub fn keys(&self) -> Vec<(u32, String)> {
        self.rows.keys().cloned().collect()
    }

    /// The bots that are or were on a market.
    pub fn bots_on(&self, coin: &str) -> Vec<u32> {
        self.rows
            .keys()
            .filter(|(_, c)| c == coin)
            .map(|(bot, _)| *bot)
            .collect()
    }

    /// The row of a bot on a market, begun when there is none.
    pub fn open(&mut self, bot: u32, coin: &str, day: u64) -> &mut Row {
        self.rows
            .entry((bot, coin.to_string()))
            .or_insert_with(|| Row {
                day,
                ..Row::default()
            })
    }

    /// Puts back what a file told of the row's day.
    pub fn begin(&mut self, bot: u32, coin: &str, day: u64, mark0: Option<f64>, earned: f64) {
        let row = self.open(bot, coin, day);
        (row.day, row.mark0, row.earned) = (day, mark0, earned);
    }

    /// A change of the position before the row's day, whose money is in `earned` already.
    pub fn past(&mut self, bot: u32, coin: &str, t: u64, sz: Decimal, px: Option<Decimal>) {
        let row = self.open(bot, coin, t / DAY_MS);
        row.moved(t, sz, px.map(float));
    }

    /// A fill of the bot, or the part of somebody else's fill that its position paid for.
    pub fn fill(&mut self, bot: u32, coin: &str, t: u64, sz: Decimal, px: Decimal, fee: f64) {
        let e = Entry {
            t,
            sz,
            cash: float(-sz * px),
            fee,
            funding: 0.0,
        };
        self.open(bot, coin, t / DAY_MS).change(e, float(px));
    }

    /// What a fill of `sz` (signed) at `px` closes of the bot's own position, against the bot's own entry price and
    /// before the fee. None: the fill is on the side the bot holds (or the bot holds nothing), or the entry of what it
    /// holds is not known (a position whose beginning is not in the file). Asked before the fill changes the row.
    pub fn closes(&self, bot: u32, coin: &str, sz: Decimal, px: Decimal) -> Option<f64> {
        let row = self.row(bot, coin)?;
        if row.v.is_zero() || sz.is_zero() || row.v.is_sign_positive() == sz.is_sign_positive() {
            return None;
        }
        let closed = float(row.v.abs().min(sz.abs()));
        let side = if row.v.is_sign_positive() { 1.0 } else { -1.0 };
        Some((float(px) - row.entry?) * closed * side)
    }

    /// Somebody else changed the account's position by `sz`. Returns the part that came off the bot's own.
    pub fn outside(&mut self, bot: u32, coin: &str, sz: Decimal) -> Decimal {
        let Some(row) = self.rows.get_mut(&(bot, coin.to_string())) else {
            return Decimal::ZERO;
        };
        row.outside += sz;
        let against = !row.v.is_zero()
            && !row.outside.is_zero()
            && row.v.is_sign_positive() != row.outside.is_sign_positive();
        if !against {
            return Decimal::ZERO;
        }
        let eaten = if row.outside.abs() > row.v.abs() {
            -row.v
        } else {
            row.outside
        };
        row.outside -= eaten;
        row.held = true;
        eaten
    }

    /// A funding payment of the account: the part of it that is this bot's.
    pub fn funding(
        &mut self,
        bot: u32,
        coin: &str,
        t: u64,
        usdc: Decimal,
        szi: Decimal,
    ) -> Decimal {
        let Some(row) = self.rows.get_mut(&(bot, coin.to_string())) else {
            return Decimal::ZERO;
        };
        let v = row.v_at(t);
        if v.is_zero() || szi.is_zero() || v.is_sign_positive() != szi.is_sign_positive() {
            return Decimal::ZERO;
        }
        let part = if v.abs() >= szi.abs() {
            usdc
        } else {
            usdc * v / szi
        };
        if t >= row.day * DAY_MS {
            row.today.push(Entry {
                t,
                sz: Decimal::ZERO,
                cash: 0.0,
                fee: 0.0,
                funding: float(part),
            });
        }
        part
    }

    /// Begins the day on every row that can: returns the rows that did. `mark`: the price at its midnight.
    pub fn roll(
        &mut self,
        day: u64,
        mark: impl Fn(&str) -> Option<f64>,
    ) -> Vec<(u32, String, Option<f64>, f64)> {
        let mut begun = Vec::new();
        for ((bot, coin), row) in &mut self.rows {
            if row.roll(day, mark(coin)) {
                begun.push((*bot, coin.clone(), row.mark0, row.earned));
            }
        }
        begun
    }

    /// What the bot made today on all its markets; none while a price is missing or a market still counts yesterday.
    pub fn day_pnl(&self, bot: u32, day: u64, mark: impl Fn(&str) -> f64) -> Option<f64> {
        self.rows(bot)
            .map(|(coin, row)| (row.day >= day).then(|| row.day_pnl(mark(coin))).flatten())
            .sum()
    }

    /// What the bot made since it was made.
    pub fn all_pnl(&self, bot: u32, mark: impl Fn(&str) -> f64) -> Option<f64> {
        self.rows(bot)
            .map(|(coin, row)| Some(row.earned + row.day_pnl(mark(coin))?))
            .sum()
    }

    pub fn stop_of(&self, bot: u32) -> Stop {
        self.stops.get(&bot).copied().unwrap_or_default()
    }

    pub fn set_stop(&mut self, bot: u32, stop: Stop) {
        self.stops.insert(bot, stop);
    }

    /// What the bot lost today, counted from where a person let it go on.
    pub fn lost(&self, bot: u32, day: u64, pnl: f64) -> f64 {
        let stop = self.stop_of(bot);
        let from = if stop.day == day { stop.from } else { 0.0 };
        (from - pnl).max(0.0)
    }
}

#[cfg(test)]
#[path = "bot_ledger_tests.rs"]
mod tests;

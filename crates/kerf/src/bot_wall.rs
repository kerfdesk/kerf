// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The limits of a bot's token, held before an order of it is signed.
//!
//! An agent key of Hyperliquid has no limits of its own: what it signs is carried out. So the desk holds them. The
//! position is judged by the worst that the bot's own orders can make of it, not by what it is now: `max(v + ΣB, ΣS - v)`,
//! where `v` is what its fills left it with and `ΣB`, `ΣS` are its buys and sells that rest or are on their way. An order
//! that can only close is never held back, and neither is a cancel.
//!
//! [`Ledger`] keeps those orders from the moment they are let through to the moment all their fills are counted in `v`: an
//! order is not forgotten because it left the book, a fill may still be on its way. No I/O here: `core_bot_wall.rs` feeds it.

use hl_core::actions::Cloid;
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

/// An order the exchange no longer shows and nobody ended in words is kept this long: its fills may be on their way.
pub const GONE_MS: u64 = 5_000;
/// The fills of an order that ended are read until they are here; past this they are not coming.
const COUNTED_BY_MS: u64 = 600_000;
const MINUTE_MS: u64 = 60_000;
const DAY_MIN: u64 = 1_440;
/// The shortest silence that counts: libraries poll every few seconds, a strategy on candles does too.
const SILENCE_MIN_S: u32 = 30;

/// What is done with what the bot leaves behind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Leave {
    /// nothing
    Stay,
    /// its resting orders are canceled; the ones that only close (a stop) stay
    #[default]
    Cancel,
    /// and its position is closed
    Close,
}

/// A window of the week in UTC; `from` later than `to` runs over midnight and belongs to the day it begins.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hours {
    /// 1 = Monday ... 7 = Sunday; empty = every day
    #[serde(default)]
    pub days: Vec<u8>,
    /// `"HH:MM"`
    pub from: String,
    pub to: String,
}

fn minute_of(text: &str) -> Option<u64> {
    let (h, m) = text.split_once(':')?;
    let (h, m): (u64, u64) = (h.parse().ok()?, m.parse().ok()?);
    ((h < 24 && m < 60) || (h, m) == (24, 0)).then_some(h * 60 + m)
}

impl Hours {
    fn holds(&self, now_ms: u64) -> bool {
        let (Some(from), Some(to)) = (minute_of(&self.from), minute_of(&self.to)) else {
            return false;
        };
        let minutes = now_ms / MINUTE_MS;
        let (day, at) = (minutes / DAY_MIN, minutes % DAY_MIN);
        // 1970-01-01 was a Thursday
        let on =
            |day: u64| self.days.is_empty() || self.days.contains(&(((day + 3) % 7) as u8 + 1));
        if from < to {
            on(day) && (from..to).contains(&at)
        } else {
            (on(day) && at >= from) || (day > 0 && on(day - 1) && at < to)
        }
    }
}

/// The limits of one token. A number of 0 is "no limit": each is the person's choice, LIVE too.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Limits {
    /// the most the bot's position on one market may be worth, USD, with all its orders filled
    pub max_position_usd: f64,
    /// the same for all its markets together
    pub max_total_usd: f64,
    /// the most the bot may lose in a day (00:00 UTC): its fills, fees, funding and the change of what it holds
    pub max_day_loss_usd: f64,
    /// what is done with the rest when it did
    pub day_loss: Leave,
    /// the bot's own capital, told as its account value (0: the account's)
    pub capital_usd: f64,
    /// how far past the mark an order may take liquidity, basis points
    pub max_price_bps: f64,
    /// new orders and changes of orders in a minute
    pub max_orders_min: u32,
    /// when the bot may open; empty = always
    pub hours: Vec<Hours>,
    /// what is done when its hours end
    pub hours_end: Leave,
    /// no request for this long while it has orders or a position: the desk acts for it; 0 = off, none = not chosen
    pub silence_s: Option<u32>,
    pub silence: Leave,
    /// written by a build in which a 0 meant something else, and not saved by a person since: LIVE the token only
    /// closes until they are. A file that says nothing of it is such a file.
    #[serde(default = "unchecked")]
    pub unchecked: bool,
    /// a person chose NO LIMITS: every number is 0 because of that word, not because nobody looked
    pub no_limits: bool,
}

fn unchecked() -> bool {
    true
}

/// Why a token with unchecked limits opens nothing in LIVE.
pub const UNCHECKED: &str = "this token was made by a pre-release build: a person checks its limits and saves them in Bots (F8), until then it can only close";

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_position_usd: 0.0,
            max_total_usd: 0.0,
            max_day_loss_usd: 0.0,
            day_loss: Leave::Cancel,
            capital_usd: 0.0,
            max_price_bps: 200.0,
            max_orders_min: 120,
            hours: Vec::new(),
            hours_end: Leave::Stay,
            silence_s: None,
            silence: Leave::Cancel,
            unchecked: false,
            no_limits: false,
        }
    }
}

impl Limits {
    /// NO LIMITS, as a person chooses it.
    pub fn none() -> Limits {
        Limits {
            max_price_bps: 0.0,
            max_orders_min: 0,
            silence_s: Some(0),
            silence: Leave::Stay,
            no_limits: true,
            ..Limits::default()
        }
    }

    /// Is any limit of a person's set? (The defaults of a token made without a word on them, the
    /// price and the orders a minute, are the desk's.)
    pub fn any_set(&self) -> bool {
        let usual = Limits::default();
        self.max_position_usd > 0.0
            || self.max_total_usd > 0.0
            || self.max_day_loss_usd > 0.0
            || self.capital_usd > 0.0
            || (self.max_price_bps > 0.0 && self.max_price_bps != usual.max_price_bps)
            || (self.max_orders_min > 0 && self.max_orders_min != usual.max_orders_min)
            || !self.hours.is_empty()
            || self.silence_s.is_some_and(|s| s > 0)
    }

    /// Are they limits at all? Every limit is the person's choice (owner 19.12): none is required,
    /// LIVE neither; `_live` is kept for the callers that say which world it is for.
    pub fn check(&self, _live: bool) -> Result<(), String> {
        if self.no_limits && *self != Limits::none() {
            return Err("no_limits is a choice of its own: it goes with no other limit".into());
        }
        for (name, value) in [
            ("max_position_usd", self.max_position_usd),
            ("max_total_usd", self.max_total_usd),
            ("max_day_loss_usd", self.max_day_loss_usd),
            ("capital_usd", self.capital_usd),
            ("max_price_bps", self.max_price_bps),
        ] {
            if !value.is_finite() || value < 0.0 {
                return Err(format!("{name} is a number, 0 or more"));
            }
        }
        for h in &self.hours {
            let (from, to) = (minute_of(&h.from), minute_of(&h.to));
            if from.is_none() || to.is_none() || from == to {
                return Err(format!(
                    "the hours {}-{} are not two times of a day (HH:MM, UTC)",
                    h.from, h.to
                ));
            }
            if h.days.iter().any(|d| !(1..=7).contains(d)) {
                return Err("the days of the hours are 1 (Monday) to 7 (Sunday)".into());
            }
        }
        if let Some(s) = self.silence_s {
            if s != 0 && !(SILENCE_MIN_S..=86_400).contains(&s) {
                return Err(format!(
                    "silence_s is 0 (off) or {SILENCE_MIN_S} to 86400 seconds"
                ));
            }
        }
        Ok(())
    }

    pub fn open_at(&self, now_ms: u64) -> bool {
        self.hours.is_empty() || self.hours.iter().any(|h| h.holds(now_ms))
    }
}

/// An order that a limit held back: which one and why.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub rule: &'static str,
    pub text: String,
}

impl Refusal {
    pub fn new(rule: &'static str, text: impl Into<String>) -> Self {
        Refusal {
            rule,
            text: text.into(),
        }
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "limit {}: {}", self.rule, self.text)
    }
}

/// The rule a refusal names when a person stopped the bot in the desk.
pub const RULE_STOPPED: &str = "stopped";
/// The rule a refusal names when the desk keeps the bot off a market: somebody else holds a position there or
/// traded there, or the desk has not read the account's positions there yet.
pub const RULE_OUTSIDE: &str = "outside";

/// The rule a refusal names, read back from its words: the other way of [`Refusal`]'s `Display`. A program tells a
/// refusal by this name, never by the words after it, which are for a person and change.
pub fn rule_of(text: &str) -> Option<&str> {
    let (rule, _) = text.strip_prefix("limit ")?.split_once(':')?;
    let named = !rule.is_empty() && rule.chars().all(|c| c.is_ascii_lowercase() || c == '_');
    named.then_some(rule)
}

/// The rules the answer to a bot's action names: the refusal of the whole action (`response` is its words) and the
/// refusal of each order (`statuses[i].error`).
pub fn rules_in(answer: &serde_json::Value) -> Vec<&str> {
    let whole = answer["response"].as_str().and_then(rule_of);
    let each = answer["response"]["data"]["statuses"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| s["error"].as_str().and_then(rule_of));
    whole.into_iter().chain(each).collect()
}

/// An order of a bot whose fills are not all counted yet.
#[derive(Debug, Clone, PartialEq)]
struct Open {
    bot: u32,
    coin: String,
    is_buy: bool,
    /// what may still come out of it
    left: Decimal,
    filled: Decimal,
    /// the request it went out with, until the answer
    req_id: Option<u64>,
    gone_ms: Option<u64>,
    /// it ended; `left` is what has filled and is not counted yet
    ended: bool,
    /// it only reduces: it makes no position larger and is in no limit
    reduces: bool,
    /// it only reduces and may fill the moment it arrives
    takes: bool,
}

/// The new order, as the limits see it.
#[derive(Debug, Clone, Copy)]
pub struct Ask<'a> {
    pub bot: u32,
    pub coin: &'a str,
    pub is_buy: bool,
    pub sz: Decimal,
    /// the mark
    pub mark: f64,
    /// the price it would take liquidity at; none: it only rests
    pub reached: Option<f64>,
}

/// What the orders of a bot on one side of a market come to.
#[derive(Debug, Default)]
struct Side {
    /// may fill and makes a position larger, or did and is not counted yet
    working: Decimal,
    /// ended, not counted yet
    coming: Decimal,
    /// may still open
    opening: Decimal,
    /// only closes, sent, may have filled as it arrived
    closing: Decimal,
    /// [`Ledger::leaving`]
    leaving: Decimal,
}

impl Side {
    fn weigh(&mut self, o: &Open, comes: bool) {
        let left = if comes { o.left } else { -o.left };
        let on_its_way = o.takes && o.req_id.is_some();
        for (sum, counts) in [
            (&mut self.working, !o.reduces),
            (&mut self.coming, o.ended),
            (&mut self.opening, !o.ended && !o.reduces),
            (&mut self.closing, on_its_way),
            (&mut self.leaving, o.reduces && (o.ended || on_its_way)),
        ] {
            if counts {
                *sum += left;
            }
        }
    }
}

/// The orders of a bot on a market, added up.
#[derive(Debug, Default)]
struct Sums {
    orders: usize,
    buys: Side,
    sells: Side,
}

#[derive(Debug, Default)]
pub struct Ledger {
    /// changed in [`Ledger::put_in`], [`Ledger::take_out`] and [`Ledger::change`] only: the sums go with it
    open: HashMap<Cloid, Open>,
    /// `open` added up by bot and market: a limit is asked with every order, and a walk over all that rests took longer
    /// with every order at rest
    sums: HashMap<u32, HashMap<String, Sums>>,
    /// the orders that went out and have no answer, by request
    asked: HashMap<u64, Cloid>,
    /// the orders the next look has something to do about: they changed, or the book does not show them
    loose: HashSet<Cloid>,
    /// orders that are not kept out of the ledger any more: if they rest, they are counted again
    again: Vec<Cloid>,
    /// the last orders that ended, so that a late picture of the book does not bring them back
    ended: VecDeque<Cloid>,
    placed: HashMap<u32, VecDeque<u64>>,
    refused: HashMap<(u32, &'static str), u64>,
    /// what happened between each bot and the exchange, for the BOTS screen
    pub flow: crate::bot_flow::Flow,
}

impl Ledger {
    /// The most that may still be bought and sold by the bot's orders on a market. An order that is being moved and the
    /// one that takes its place both count until the first has ended: the exchange does not take a fill of the old order
    /// in the same moment off the new one, so both can fill.
    pub fn working(&self, bot: u32, coin: &str) -> (Decimal, Decimal) {
        let of = |is_buy| {
            self.side(bot, coin, is_buy)
                .map_or(Decimal::ZERO, |s| s.working)
        };
        (of(true), of(false))
    }

    fn side(&self, bot: u32, coin: &str, is_buy: bool) -> Option<&Side> {
        let sums = self.sums.get(&bot)?.get(coin)?;
        Some(if is_buy { &sums.buys } else { &sums.sells })
    }

    fn weigh(&mut self, cloid: &Cloid, o: &Open, comes: bool) {
        let markets = self.sums.entry(o.bot).or_default();
        if !markets.contains_key(&o.coin) {
            markets.insert(o.coin.clone(), Sums::default());
        }
        if let Some(sums) = markets.get_mut(&o.coin) {
            let side = if o.is_buy {
                &mut sums.buys
            } else {
                &mut sums.sells
            };
            side.weigh(o, comes);
            if comes {
                sums.orders += 1;
            } else {
                sums.orders -= 1;
            }
            if sums.orders == 0 {
                markets.remove(&o.coin);
            }
        }
        if let Some(req_id) = o.req_id {
            if comes {
                self.asked.insert(req_id, *cloid);
            } else if self.asked.get(&req_id) == Some(cloid) {
                self.asked.remove(&req_id);
            }
        }
    }

    fn put_in(&mut self, cloid: Cloid, o: Open) {
        self.take_out(&cloid);
        self.weigh(&cloid, &o, true);
        self.open.insert(cloid, o);
        self.loose.insert(cloid);
        #[cfg(test)]
        self.sums_hold();
    }

    fn take_out(&mut self, cloid: &Cloid) -> bool {
        let Some(o) = self.open.remove(cloid) else {
            return false;
        };
        self.weigh(cloid, &o, false);
        #[cfg(test)]
        self.sums_hold();
        true
    }

    /// Changes an order the ledger holds; whether anything is left of it.
    fn change(&mut self, cloid: &Cloid, change: impl FnOnce(&mut Open)) -> Option<bool> {
        let mut o = self.open.remove(cloid)?;
        self.weigh(cloid, &o, false);
        change(&mut o);
        self.weigh(cloid, &o, true);
        let more = o.left > Decimal::ZERO;
        self.open.insert(*cloid, o);
        self.loose.insert(*cloid);
        #[cfg(test)]
        self.sums_hold();
        Some(more)
    }

    /// What has filled on this side and is not counted in the position yet.
    pub fn coming(&self, bot: u32, coin: &str, is_buy: bool) -> Decimal {
        self.side(bot, coin, is_buy)
            .map_or(Decimal::ZERO, |s| s.coming)
    }

    /// The market of an order the ledger holds.
    pub fn coin_of(&self, cloid: &Cloid) -> Option<&str> {
        self.open.get(cloid).map(|o| o.coin.as_str())
    }

    /// What the bot's orders that have not ended may still open on this side.
    pub fn opening(&self, bot: u32, coin: &str, is_buy: bool) -> Decimal {
        self.side(bot, coin, is_buy)
            .map_or(Decimal::ZERO, |s| s.opening)
    }

    /// What the bot's own reduce-only orders on this side may have closed already: sent, able to fill as they arrive, not
    /// answered. One that rests is not in it: a stop and a target may both be as large as the position.
    pub fn closing(&self, bot: u32, coin: &str, is_buy: bool) -> Decimal {
        self.side(bot, coin, is_buy)
            .map_or(Decimal::ZERO, |s| s.closing)
    }

    /// What of the bot's position its reduce-only orders on this side are taking away: [`Self::closing`], and what an
    /// ended one filled that `v` has not counted yet. An order that turns the position round has no room of it.
    pub fn leaving(&self, bot: u32, coin: &str, is_buy: bool) -> Decimal {
        self.side(bot, coin, is_buy)
            .map_or(Decimal::ZERO, |s| s.leaving)
    }

    /// The bot's orders the book does not show and nobody has ended: on their way, or of an unknown fate. `waiting`:
    /// the requests counted elsewhere.
    pub fn unsettled(
        &self,
        bot: u32,
        resting: &HashSet<Cloid>,
        waiting: impl Fn(&Cloid, Option<u64>) -> bool,
    ) -> usize {
        self.open
            .iter()
            .filter(|(cloid, o)| o.bot == bot && !resting.contains(cloid))
            .filter(|(cloid, o)| !waiting(cloid, o.req_id))
            .count()
    }

    /// The largest position the bot's orders can still make of `v`.
    pub fn worst(&self, bot: u32, coin: &str, v: Decimal) -> Decimal {
        let (buys, sells) = self.working(bot, coin);
        (v + buys).max(sells - v)
    }

    pub fn coins(&self, bot: u32) -> HashSet<&str> {
        let markets = self.sums.get(&bot).into_iter().flat_map(HashMap::keys);
        markets.map(String::as_str).collect()
    }

    /// May this order go out? `v`: the bot's position there; `others_usd`: the worst of its other markets together.
    pub fn check(
        &mut self,
        limits: &Limits,
        ask: &Ask,
        v: Decimal,
        others_usd: f64,
        now: u64,
    ) -> Result<(), Refusal> {
        let held = self.judge(limits, ask, v, others_usd, now);
        if let Err(refusal) = &held {
            self.refuse(ask.bot, refusal.rule);
        }
        held
    }

    /// Counts an order that was held back.
    pub fn refuse(&mut self, bot: u32, rule: &'static str) {
        *self.refused.entry((bot, rule)).or_default() += 1;
        self.flow
            .pulse(bot, "refusal", "", None, Some(rule), hl_core::now_ms());
    }

    fn judge(
        &mut self,
        limits: &Limits,
        ask: &Ask,
        v: Decimal,
        others_usd: f64,
        now: u64,
    ) -> Result<(), Refusal> {
        if !limits.open_at(now) {
            return Err(Refusal::new(
                "hours",
                "outside the hours of this bot (UTC): only orders that close go out",
            ));
        }
        if limits.max_orders_min > 0 {
            let times = self.placed.entry(ask.bot).or_default();
            while times
                .front()
                .is_some_and(|t| now.saturating_sub(*t) >= MINUTE_MS)
            {
                times.pop_front();
            }
            if times.len() >= limits.max_orders_min as usize {
                let wait = times
                    .front()
                    .map_or(0, |t| MINUTE_MS.saturating_sub(now.saturating_sub(*t)));
                return Err(Refusal::new(
                    "orders_per_minute",
                    format!(
                        "{} new orders and changes in a minute are the most for this bot: the next in {} ms",
                        limits.max_orders_min, wait
                    ),
                ));
            }
        }
        if let (Some(px), true) = (ask.reached, limits.max_price_bps > 0.0 && ask.mark > 0.0) {
            let past = if ask.is_buy {
                px - ask.mark
            } else {
                ask.mark - px
            } / ask.mark
                * 1e4;
            if past > limits.max_price_bps + 1e-6 {
                return Err(Refusal::new(
                    "price",
                    format!(
                        "this order would trade as far as {px}, {past:.0} bps past the mark {}; {} bps are the most for this bot",
                        ask.mark, limits.max_price_bps
                    ),
                ));
            }
        }
        let before = self.worst(ask.bot, ask.coin, v);
        let (buys, sells) = self.working(ask.bot, ask.coin);
        // the side this order adds to: the other one is as it was
        let side = if ask.is_buy {
            v + buys + ask.sz
        } else {
            sells + ask.sz - v
        };
        let usd = |size: Decimal| size.to_f64().unwrap_or(f64::INFINITY) * ask.mark;
        let limit = limits.max_position_usd;
        if limit > 0.0 && usd(side) > limit + 1e-6 {
            return Err(Refusal::new(
                "max_position",
                format!(
                    "with all its orders filled the bot would hold ${:.2} of {}, above its ${limit:.2} limit",
                    usd(side),
                    ask.coin
                ),
            ));
        }
        let total = limits.max_total_usd;
        if total > 0.0 && side > before && others_usd + usd(side) > total + 1e-6 {
            return Err(Refusal::new(
                "max_total",
                format!(
                    "with all its orders filled the bot would hold ${:.2} on its markets together, above its ${total:.2} limit",
                    others_usd + usd(side)
                ),
            ));
        }
        Ok(())
    }

    /// The order goes out.
    pub fn sent(&mut self, cloid: Cloid, req_id: u64, ask: &Ask, now: u64) {
        self.placed.entry(ask.bot).or_default().push_back(now);
        self.put(cloid, req_id, ask, false, false);
    }

    /// An order that only reduces goes out: no limit counts it, but what it fills is the bot's from the answer on.
    /// `takes`: it may fill the moment it arrives.
    pub fn sent_reducing(&mut self, cloid: Cloid, req_id: u64, ask: &Ask, takes: bool) {
        self.put(cloid, req_id, ask, true, takes);
    }

    fn put(&mut self, cloid: Cloid, req_id: u64, ask: &Ask, reduces: bool, takes: bool) {
        self.put_in(
            cloid,
            Open {
                bot: ask.bot,
                coin: ask.coin.to_string(),
                is_buy: ask.is_buy,
                left: ask.sz,
                filled: Decimal::ZERO,
                req_id: Some(req_id),
                gone_ms: None,
                ended: false,
                reduces,
                takes,
            },
        );
    }

    /// A fill that `v` has counted.
    pub fn filled(&mut self, cloid: &Cloid, sz: Decimal) {
        let more = self.change(cloid, |o| {
            o.filled += sz;
            o.left -= sz;
        });
        if more == Some(false) {
            self.forget(cloid);
        }
    }

    /// The order ended with `filled` of it filled: what `v` has not counted of that is still to come.
    pub fn over(&mut self, cloid: &Cloid, filled: Decimal) {
        let more = self.change(cloid, |o| {
            o.left = filled - o.filled;
            o.ended = true;
            o.gone_ms = None;
            o.req_id = None;
        });
        if more == Some(false) {
            self.forget(cloid);
        }
    }

    /// The market of an order that ended and whose fills are not all counted.
    pub fn uncounted(&self, cloid: &Cloid) -> Option<String> {
        let order = self.open.get(cloid).filter(|o| o.ended)?;
        Some(order.coin.clone())
    }

    /// Forgets an order: it was never placed, or all its fills are counted.
    pub fn forget(&mut self, cloid: &Cloid) {
        if self.take_out(cloid) {
            self.ended.push_back(*cloid);
            if self.ended.len() > 4_096 {
                self.again.extend(self.ended.pop_front());
            }
        }
    }

    /// The order that went out with this request and has no answer yet.
    pub fn by_request(&self, req_id: u64) -> Option<Cloid> {
        self.asked.get(&req_id).copied()
    }

    /// What the orders of the bot that went out on this side and have no answer may open. `not`: orders that never get
    /// one, the reserves of the intents.
    pub fn on_its_way(
        &self,
        bot: u32,
        coin: &str,
        is_buy: bool,
        not: impl Fn(&Cloid) -> bool,
    ) -> Decimal {
        self.asked
            .values()
            .filter_map(|cloid| Some((cloid, self.open.get(cloid)?)))
            .filter(|(_, o)| o.bot == bot && o.is_buy == is_buy && !o.reduces && o.coin == coin)
            .filter(|(cloid, _)| !not(cloid))
            .map(|(_, o)| o.left)
            .sum()
    }

    /// The request was answered: from now the order is looked for on the book.
    pub fn answered(&mut self, cloid: &Cloid) {
        self.change(cloid, |o| o.req_id = None);
    }

    /// An order of the bot the ledger does not know (placed before KERF was started, or not seen for a while after a
    /// lost answer) counts as well; one that ended in words of the exchange does not come back.
    /// `filled`: what it had filled by then, counted in the position already.
    pub fn adopt(
        &mut self,
        cloid: Cloid,
        bot: u32,
        coin: &str,
        is_buy: bool,
        left: Decimal,
        filled: Decimal,
    ) {
        if self.open.contains_key(&cloid) || self.ended.contains(&cloid) {
            return;
        }
        self.put_in(
            cloid,
            Open {
                bot,
                coin: coin.to_string(),
                is_buy,
                left,
                filled,
                req_id: None,
                gone_ms: None,
                ended: false,
                reduces: false,
                takes: false,
            },
        );
    }

    /// The orders that may be adopted again although nothing changed on the book.
    pub fn again(&mut self) -> Vec<Cloid> {
        std::mem::take(&mut self.again)
    }

    /// What the exchange shows now. An order that is not there, not on its way and not ended in words is kept for
    /// [`GONE_MS`] more. `came_or_went`: the orders whose place on the book changed since the last look.
    pub fn look(
        &mut self,
        rests: impl Fn(&Cloid) -> bool,
        came_or_went: impl IntoIterator<Item = Cloid>,
        now: u64,
    ) {
        self.loose.extend(came_or_went);
        let mut gone = Vec::new();
        let open = &mut self.open;
        self.loose.retain(|cloid| {
            let Some(o) = open.get_mut(cloid) else {
                return false;
            };
            // what an ended order filled is in no position yet: it counts until its fills are here
            let patience = if o.ended { COUNTED_BY_MS } else { GONE_MS };
            if o.req_id.is_some() || (!o.ended && rests(cloid)) {
                o.gone_ms = None;
                return false;
            }
            if now.saturating_sub(*o.gone_ms.get_or_insert(now)) >= patience {
                gone.push(*cloid);
            }
            true
        });
        // not seen is no word of the exchange: an answer lost in a break may still bring the order back, and then it
        // counts again
        for cloid in gone {
            self.take_out(&cloid);
            self.again.push(cloid);
        }
    }

    /// The orders held back in this run, by rule.
    pub fn refusals(&self, bot: u32) -> HashMap<&'static str, u64> {
        self.refused
            .iter()
            .filter(|((b, _), _)| *b == bot)
            .map(|((_, rule), n)| (*rule, *n))
            .collect()
    }

    /// New orders and changes of the last minute.
    pub fn orders_min(&self, bot: u32, now: u64) -> usize {
        self.placed.get(&bot).map_or(0, |times| {
            times
                .iter()
                .filter(|t| now.saturating_sub(**t) < MINUTE_MS)
                .count()
        })
    }
}

/// The price an order takes liquidity at, at the worst; none: it only rests. What the visible book cannot fill is taken
/// to reach the order's own price.
pub fn reached(
    book: &hl_core::book::L2Book,
    is_buy: bool,
    sz: Decimal,
    px: Decimal,
    keeps_resting: bool,
) -> Option<f64> {
    let levels = if is_buy { &book.asks } else { &book.bids };
    let inside = |level: Decimal| if is_buy { level <= px } else { level >= px };
    let Some(first) = levels.first() else {
        // a book with nobody on the other side says nothing of the price
        return px.to_f64();
    };
    if !inside(first.px) {
        return None;
    }
    let sweep = book.sweep(is_buy, sz, Some(px));
    let blind = levels.last().is_some_and(|l| inside(l.px));
    let deepest = if !sweep.complete && (keeps_resting || blind) {
        px
    } else {
        sweep.worst_px
    };
    deepest.to_f64()
}

#[cfg(test)]
#[path = "bot_wall_tests.rs"]
pub(crate) mod tests;

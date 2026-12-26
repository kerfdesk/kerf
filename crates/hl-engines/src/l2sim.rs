// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The exchange of the L2 replay: a limit order book as the recording shows it, and the desk's own
//! orders resting in it. Pure and deterministic: whole numbers only (prices and sizes in the units
//! of the recording: price steps of `10^-px_decimals`, lots of `10^-sz_decimals`), no clock, no
//! randomness, no network. The same events give the same fills.
//!
//! What it models, and where it does not claim more:
//!
//! * Price-time priority. An order that arrives stands behind everything shown at its price at that
//!   moment (`ahead`). The recording never contains our orders, so the book it shows is the market
//!   without us; ours are kept on the side, with the size queued ahead and the size that joined
//!   behind.
//! * Trades. A print at our price eats the queue ahead of us first and only what is left of it
//!   reaches our order; a print through our price (a sell under our bid, a buy over our ask) fills
//!   what is left of the order, at its own price.
//! * Size that leaves a level without a trade is cancellations. They are split between ahead and
//!   behind by [`CancelModel`]: in proportion to the two by default, or all of them behind us (the
//!   position never improves: pessimistic) or all of them ahead (it improves as much as it can:
//!   optimistic, shown for comparison only). Size that appears is new orders and joins behind us.
//! * A book that moved through the order (the best ask at or under our bid) fills what is left.
//! * Post-only: an order that would cross on arrival is refused. A refused replacement leaves no
//!   order: the exchange cancels the old one first (104 of 104 such moves in the live run of 15.12).
//! * Size the book does not show in time (`unseen`, off by default): what must trade at the price
//!   before our order besides the queue shown, see [`Exchange::with_unseen`].
//!
//! * The two fills "of what is left" hold for an order that is small against what trades. With
//!   [`Exchange::with_fills_by_size`] (what a replay runs with) they fill no more than the print's
//!   size, or than the size of the book that crossed.
//!
//! With order-by-order data ([`Event::Rest`], [`Exchange::with_exact`]) the queue is not modelled
//! but kept: an order fills when a print reaches an order that came after it at its price, or goes
//! through its price, and by no more than that print's size.
//!
//! What it leaves out: our own orders never move the market (the tape is the tape without us), a
//! level deeper than the recording's window has an unknown queue (the size of the last level shown
//! stands in for it), and the recording holds no order-by-order data, so the position inside a
//! queue is a model, not a fact.

use crate::Cloid;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, VecDeque};

/// A price or size as whole units of `10^-decimals`; `None` where it is not a whole number of them
/// (or does not fit).
pub fn units_of(value: rust_decimal::Decimal, decimals: u32) -> Option<i64> {
    let (mantissa, scale) = (value.mantissa(), value.scale());
    let units: i128 = if scale <= decimals {
        mantissa.checked_mul(10i128.checked_pow(decimals - scale)?)?
    } else {
        let divisor = 10i128.checked_pow(scale - decimals)?;
        if mantissa % divisor != 0 {
            return None;
        }
        mantissa / divisor
    };
    i64::try_from(units).ok()
}

/// The number `units` of `10^-decimals` make.
pub fn decimal_of(units: i64, decimals: u32) -> rust_decimal::Decimal {
    rust_decimal::Decimal::new(units, decimals.min(28))
}

/// One thing the tape says, in the units of the recording.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The whole book after an update: best price first, at most the recording's window of levels
    /// a side, `(price steps, lots)`.
    Book {
        t_ms: u64,
        bids: Vec<(i64, i64)>,
        asks: Vec<(i64, i64)>,
    },
    /// Order-by-order data: what rests of one order of the market now (0: it is gone). A new one
    /// stands behind all others of its price. On such a tape a trade's `tid` is the maker's oid.
    Rest {
        t_ms: u64,
        oid: u64,
        buy: bool,
        px: i64,
        sz: i64,
    },
    /// A public print; `buy`: the buyer took the ask.
    Trade {
        t_ms: u64,
        px: i64,
        sz: i64,
        buy: bool,
        tid: u64,
    },
    /// A quote of another venue (`source` 0: Binance), rounded to price steps.
    Reference {
        t_ms: u64,
        source: u8,
        bid: i64,
        ask: i64,
    },
    /// The market data connection went down (`up` false) or came back.
    Gap { t_ms: u64, up: bool },
    /// Records the recorder could not keep before this point.
    Dropped { t_ms: u64, count: u64 },
}

impl Event {
    pub fn t_ms(&self) -> u64 {
        match self {
            Event::Book { t_ms, .. }
            | Event::Rest { t_ms, .. }
            | Event::Trade { t_ms, .. }
            | Event::Reference { t_ms, .. }
            | Event::Gap { t_ms, .. }
            | Event::Dropped { t_ms, .. } => *t_ms,
        }
    }
}

/// Where size that left a level without a trade is taken from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CancelModel {
    /// In proportion to the size ahead of us and behind us (the default).
    #[default]
    Proportional,
    /// Behind us first: our position improves only when nothing is left behind to cancel.
    Pessimistic,
    /// Ahead of us first: our position improves as much as the cancellations allow.
    Optimistic,
}

impl CancelModel {
    pub fn parse(text: &str) -> Option<CancelModel> {
        match text {
            "proportional" => Some(CancelModel::Proportional),
            "pessimistic" => Some(CancelModel::Pessimistic),
            "optimistic" => Some(CancelModel::Optimistic),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            CancelModel::Proportional => "proportional",
            CancelModel::Pessimistic => "pessimistic",
            CancelModel::Optimistic => "optimistic",
        }
    }
}

/// The market without us at one moment.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Book {
    pub bids: Vec<(i64, i64)>,
    pub asks: Vec<(i64, i64)>,
}

impl Book {
    pub fn side(&self, bids: bool) -> &[(i64, i64)] {
        if bids {
            &self.bids
        } else {
            &self.asks
        }
    }

    pub fn best_bid(&self) -> Option<i64> {
        self.bids.first().map(|l| l.0)
    }

    pub fn best_ask(&self) -> Option<i64> {
        self.asks.first().map(|l| l.0)
    }

    /// The size shown at a price (0 where there is no level).
    pub fn size_at(&self, bids: bool, px: i64) -> i64 {
        self.side(bids)
            .iter()
            .find(|l| l.0 == px)
            .map_or(0, |l| l.1)
    }

    /// Whether a level at `px` would be in the recording if it existed: a side that shows fewer
    /// levels than the window shows all of them, a full one shows down to its last.
    fn observable(&self, bids: bool, px: i64, window: usize) -> bool {
        let side = self.side(bids);
        if side.len() < window {
            return true;
        }
        match side.last() {
            None => true,
            Some(worst) if bids => px >= worst.0,
            Some(worst) => px <= worst.0,
        }
    }
}

/// How an order came to be filled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FillKind {
    /// The prints at its price went through the queue ahead of it.
    Queue,
    /// A print went through its price.
    Through,
    /// The book moved through its price.
    BookThrough,
    /// The order took liquidity itself (an IOC through the spread).
    Taker,
}

impl FillKind {
    pub fn name(self) -> &'static str {
        match self {
            FillKind::Queue => "queue",
            FillKind::Through => "through",
            FillKind::BookThrough => "book_through",
            FillKind::Taker => "taker",
        }
    }
}

/// One order of ours at the exchange.
#[derive(Debug, Clone, PartialEq)]
pub struct Order {
    pub oid: u64,
    pub cloid: Cloid,
    pub is_buy: bool,
    pub px: i64,
    /// the size it was placed with, and what is left of it
    pub sz: i64,
    pub left: i64,
    /// size that must trade at the price before this order does (the orders of ours placed
    /// earlier at the same price included)
    pub ahead: i64,
    /// size that joined the level after us and is still shown
    pub behind: i64,
    /// with order-by-order data: the orders that came up to this number are ahead
    pub place: u64,
    /// size taken to stand ahead besides the queue shown: only trades at the price use it up
    pub unseen: i64,
    /// what it was given of the size that stands across it now (fills by size)
    pub crossed: i64,
    pub arrived_ms: u64,
    pub ahead_at_arrival: i64,
}

/// A fill of one of our orders.
#[derive(Debug, Clone, PartialEq)]
pub struct SimFill {
    pub oid: u64,
    pub cloid: Cloid,
    pub is_buy: bool,
    /// always the order's own price
    pub px: i64,
    pub sz: i64,
    pub t_ms: u64,
    pub kind: FillKind,
    pub arrived_ms: u64,
    pub ahead_at_arrival: i64,
    /// what the order has filled in all, this fill included
    pub filled_total: i64,
    /// nothing is left of the order
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlaceError {
    /// no book has been seen yet
    NoBook,
    /// the order would cross on arrival (post-only); the best prices at that moment
    WouldCross {
        bid: Option<i64>,
        ask: Option<i64>,
    },
    Invalid(&'static str),
}

#[derive(Debug, Clone, PartialEq)]
pub enum ModifyError {
    /// the order is gone (filled or canceled): the request lost its race
    Missing,
    /// The replacement was refused. One that would cross takes the old order with it (`gone`).
    Refused {
        why: PlaceError,
        gone: Option<Box<Order>>,
    },
}

/// The queue told from order-by-order data, or modelled from the size shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ExactQueue {
    #[default]
    Off,
    /// Only prints fill. An order that came to rest across ours is let stand: it may have been
    /// post-only, and then the exchange would have refused it.
    Prints,
    /// An order that came to rest across ours trades with ours first, as one that is not post-only.
    Crossing,
}

/// Every order of the market, by price and by the order they came in.
#[derive(Default)]
struct ExactBook {
    crossing: bool,
    /// asks, bids: price -> place in the queue -> size
    sides: [BTreeMap<i64, BTreeMap<u64, i64>>; 2],
    /// oid -> (bid, price, place)
    at: HashMap<u64, (bool, i64, u64)>,
    last: u64,
    /// ours outbid every order this young at their price (`Exchange::with_alo_priority`)
    outbid_ms: u64,
    /// (when, place) of the orders that came within `outbid_ms`, oldest first
    young: VecDeque<(u64, u64)>,
}

impl ExactBook {
    fn best(&self, bids: bool) -> Option<i64> {
        let side = &self.sides[usize::from(bids)];
        if bids {
            side.last_key_value().map(|(px, _)| *px)
        } else {
            side.first_key_value().map(|(px, _)| *px)
        }
    }

    /// What stands at the price up to this place.
    fn size_at(&self, bids: bool, px: i64, place: u64) -> i64 {
        self.sides[usize::from(bids)]
            .get(&px)
            .map_or(0, |level| level.range(..=place).map(|(_, sz)| sz).sum())
    }

    /// The place an order of ours takes now: behind all, or in front of the young.
    fn place_now(&self, t_ms: u64) -> u64 {
        self.young
            .iter()
            .find(|(t, _)| t + self.outbid_ms > t_ms)
            .map_or(self.last, |(_, place)| place - 1)
    }

    /// Returns whether the order is a new one.
    fn rest(&mut self, oid: u64, buy: bool, px: i64, sz: i64, t_ms: u64) -> bool {
        if let Some((buy, px, place)) = self.at.get(&oid).copied() {
            let side = &mut self.sides[usize::from(buy)];
            if let Some(level) = side.get_mut(&px) {
                if sz > 0 {
                    level.insert(place, sz);
                    return false;
                }
                level.remove(&place);
                if level.is_empty() {
                    side.remove(&px);
                }
            }
            self.at.remove(&oid);
            return false;
        }
        if sz <= 0 {
            return false;
        }
        self.last += 1;
        if self.outbid_ms > 0 {
            while (self.young.front()).is_some_and(|(t, _)| t + self.outbid_ms <= t_ms) {
                self.young.pop_front();
            }
            self.young.push_back((t_ms, self.last));
        }
        self.at.insert(oid, (buy, px, self.last));
        self.sides[usize::from(buy)]
            .entry(px)
            .or_default()
            .insert(self.last, sz);
        true
    }
}

pub struct Exchange {
    exact: Option<ExactBook>,
    window: usize,
    model: CancelModel,
    unseen_join: f64,
    unseen_inside: f64,
    by_size: bool,
    book: Option<Book>,
    orders: BTreeMap<u64, Order>,
    next_oid: u64,
}

impl Exchange {
    /// `window`: the levels a side of the recording shows at most.
    pub fn new(model: CancelModel, window: usize) -> Exchange {
        Exchange {
            window: window.max(1),
            model,
            unseen_join: 0.0,
            unseen_inside: 0.0,
            by_size: false,
            exact: None,
            book: None,
            orders: BTreeMap::new(),
            next_oid: 1,
        }
    }

    /// Size the recording cannot show: `join` times the size shown at the price for an order that
    /// joins a level, `inside` times the size of the best level for one that improves the price
    /// (others see the new price and step in front of it). Calibrated on live orders.
    pub fn with_unseen(mut self, join: f64, inside: f64) -> Exchange {
        self.unseen_join = join.max(0.0);
        self.unseen_inside = inside.max(0.0);
        self
    }

    /// A print through an order, or a book that moved through it, fills it by no more than the size
    /// that came through, not whole.
    pub fn with_fills_by_size(mut self, on: bool) -> Exchange {
        self.by_size = on;
        self
    }

    /// Keeps the queue of every price order by order, from the tape's [`Event::Rest`].
    pub fn with_exact(mut self, queue: ExactQueue) -> Exchange {
        self.exact = (queue != ExactQueue::Off).then(|| ExactBook {
            crossing: queue == ExactQueue::Crossing,
            ..ExactBook::default()
        });
        self
    }

    /// Our orders pay the highest ALO priority of their moment: each stands in front of the orders
    /// of its price that came less than `ms` before it (the exchange sorts those by priority, 400 ms
    /// back). The ceiling of what that priority buys. Nothing without [`Self::with_exact`].
    pub fn with_alo_priority(mut self, ms: u64) -> Exchange {
        if let Some(exact) = self.exact.as_mut() {
            exact.outbid_ms = ms;
        }
        self
    }

    /// What rests of one order of the market now. Nothing without [`Self::with_exact`].
    pub fn on_rest(&mut self, oid: u64, buy: bool, px: i64, sz: i64, t_ms: u64) -> Vec<SimFill> {
        let Some(exact) = self.exact.as_mut() else {
            return Vec::new();
        };
        if !exact.rest(oid, buy, px, sz, t_ms) || !exact.crossing {
            return Vec::new();
        }
        let mut left = sz;
        let ours: Vec<(u64, i64)> = self
            .orders
            .values()
            .filter(|o| o.is_buy != buy && if buy { px >= o.px } else { px <= o.px })
            .map(|o| (o.oid, o.left))
            .collect();
        let mut fills = Vec::new();
        for (ours, rests) in ours {
            let take = left.min(rests);
            if take > 0 {
                left -= take;
                fills.push(self.fill(ours, take, FillKind::BookThrough, t_ms));
            }
        }
        fills
    }

    /// A print on a tape with order-by-order data: `maker` is the order it filled.
    fn on_exact_trade(
        &mut self,
        (px, sz): (i64, i64),
        buyer_aggressor: bool,
        maker: u64,
        t_ms: u64,
    ) -> Vec<SimFill> {
        let maker = self
            .exact
            .as_ref()
            .and_then(|x| x.at.get(&maker))
            .map(|(_, _, place)| *place);
        let reached: Vec<(u64, i64, FillKind)> = self
            .orders
            .values()
            .filter(|o| o.is_buy != buyer_aggressor)
            .filter_map(|o| {
                let through = if o.is_buy { px < o.px } else { px > o.px };
                let behind = px == o.px && maker.is_none_or(|place| place > o.place);
                match (through, behind) {
                    (true, _) => Some((o.oid, o.left, FillKind::Through)),
                    (_, true) => Some((o.oid, o.left, FillKind::Queue)),
                    _ => None,
                }
            })
            .collect();
        let mut left = sz;
        let mut fills = Vec::new();
        for (oid, rests, kind) in reached {
            let take = left.min(rests);
            if take > 0 {
                left -= take;
                fills.push(self.fill(oid, take, kind, t_ms));
            }
        }
        fills
    }

    /// The unseen size ahead of an order that arrives at `px` now.
    fn unseen_at(&self, is_buy: bool, px: i64) -> i64 {
        let Some((best, size)) = self.book.as_ref().and_then(|b| b.side(is_buy).first()) else {
            return 0;
        };
        let inside = if is_buy { px > *best } else { px < *best };
        let of = if inside {
            self.unseen_inside * *size as f64
        } else {
            let shown = self.book.as_ref().map_or(0, |b| b.size_at(is_buy, px));
            self.unseen_join * shown as f64
        };
        of.round() as i64
    }

    pub fn book(&self) -> Option<&Book> {
        self.book.as_ref()
    }

    /// Our orders, oldest first.
    pub fn orders(&self) -> impl Iterator<Item = &Order> {
        self.orders.values()
    }

    pub fn order(&self, oid: u64) -> Option<&Order> {
        self.orders.get(&oid)
    }

    pub fn find_cloid(&self, cloid: &Cloid) -> Option<u64> {
        self.orders
            .values()
            .find(|o| o.cloid == *cloid)
            .map(|o| o.oid)
    }

    /// The connection went down: what the book was is not known any more.
    pub fn forget_book(&mut self) {
        self.book = None;
    }

    /// The recording shows a new book: cancellations are told from what the level did, and an
    /// order the book has moved through is filled.
    pub fn on_book(&mut self, book: Book, t_ms: u64) -> Vec<SimFill> {
        let mut fills = Vec::new();
        if self.exact.is_some() {
            self.book = Some(book);
            return fills;
        }
        let oids: Vec<u64> = self.orders.keys().copied().collect();
        for oid in oids {
            let Some(order) = self.orders.get(&oid) else {
                continue;
            };
            let crossed = if order.is_buy {
                book.best_ask().is_some_and(|ask| ask <= order.px)
            } else {
                book.best_bid().is_some_and(|bid| bid >= order.px)
            };
            if crossed {
                let mut take = order.left;
                if self.by_size {
                    let across: i64 = book
                        .side(!order.is_buy)
                        .iter()
                        .filter(|(px, _)| {
                            if order.is_buy {
                                *px <= order.px
                            } else {
                                *px >= order.px
                            }
                        })
                        .map(|(_, sz)| *sz)
                        .sum();
                    take = take.min(across - order.crossed);
                }
                if take > 0 {
                    if let Some(order) = self.orders.get_mut(&oid) {
                        order.crossed += take;
                    }
                    fills.push(self.fill(oid, take, FillKind::BookThrough, t_ms));
                }
                continue;
            }
            if let Some(order) = self.orders.get_mut(&oid) {
                order.crossed = 0;
            }
            let Some(order) = self.orders.get(&oid) else {
                continue;
            };
            if !book.observable(order.is_buy, order.px, self.window) {
                continue;
            }
            let shown = book.size_at(order.is_buy, order.px);
            let model = self.model;
            if let Some(order) = self.orders.get_mut(&oid) {
                let tracked = order.ahead + order.behind;
                if shown < tracked {
                    let gone = tracked - shown;
                    // how much of it was ahead of us: within what can be there
                    let wanted = match model {
                        CancelModel::Proportional => {
                            (i128::from(gone) * i128::from(order.ahead) / i128::from(tracked))
                                as i64
                        }
                        CancelModel::Pessimistic => 0,
                        CancelModel::Optimistic => gone,
                    };
                    let from_ahead =
                        wanted.clamp((gone - order.behind).max(0), order.ahead.min(gone));
                    order.ahead -= from_ahead;
                    order.behind -= gone - from_ahead;
                } else {
                    order.behind += shown - tracked;
                }
            }
        }
        self.book = Some(book);
        fills
    }

    /// A public print. The orders it reaches are filled, in the order they were placed.
    pub fn on_trade(&mut self, px: i64, sz: i64, buyer_aggressor: bool, t_ms: u64) -> Vec<SimFill> {
        self.on_print(px, sz, buyer_aggressor, 0, t_ms)
    }

    /// [`Self::on_trade`] with the trade's id: the maker's order id on an order-by-order tape.
    pub fn on_print(
        &mut self,
        px: i64,
        sz: i64,
        buyer_aggressor: bool,
        tid: u64,
        t_ms: u64,
    ) -> Vec<SimFill> {
        let mut fills = Vec::new();
        if sz <= 0 {
            return fills;
        }
        if self.exact.is_some() {
            return self.on_exact_trade((px, sz), buyer_aggressor, tid, t_ms);
        }
        let oids: Vec<u64> = self.orders.keys().copied().collect();
        for oid in oids {
            let Some(order) = self.orders.get(&oid) else {
                continue;
            };
            // a buyer takes asks (our sells), a seller takes bids (our buys)
            if order.is_buy == buyer_aggressor {
                continue;
            }
            let through = if order.is_buy {
                px < order.px
            } else {
                px > order.px
            };
            if through {
                let take = if self.by_size {
                    order.left.min(sz)
                } else {
                    order.left
                };
                fills.push(self.fill(oid, take, FillKind::Through, t_ms));
                continue;
            }
            if px != order.px {
                continue;
            }
            let Some(order) = self.orders.get_mut(&oid) else {
                continue;
            };
            let used = sz.min(order.ahead);
            order.ahead -= used;
            let unseen = (sz - used).min(order.unseen);
            order.unseen -= unseen;
            let spill = sz - used - unseen;
            let take = spill.min(order.left);
            // what is left of the print goes on into the orders behind us
            let beyond = (spill - take).min(order.behind);
            order.behind -= beyond;
            if take > 0 {
                fills.push(self.fill(oid, take, FillKind::Queue, t_ms));
            }
        }
        fills
    }

    /// A fill of `sz` of an order (the order is gone when nothing is left).
    fn fill(&mut self, oid: u64, sz: i64, kind: FillKind, t_ms: u64) -> SimFill {
        let order = self.orders.get_mut(&oid).expect("an order of the exchange");
        let sz = sz.min(order.left);
        order.left -= sz;
        let done = order.left == 0;
        let fill = SimFill {
            oid,
            cloid: order.cloid,
            is_buy: order.is_buy,
            px: order.px,
            sz,
            t_ms,
            kind,
            arrived_ms: order.arrived_ms,
            ahead_at_arrival: order.ahead_at_arrival,
            filled_total: order.sz - order.left,
            done,
        };
        if done {
            self.remove(oid);
        }
        fill
    }

    /// Takes an order off the book; the orders of ours behind it at its price move up.
    fn remove(&mut self, oid: u64) -> Option<Order> {
        let order = self.orders.remove(&oid)?;
        for other in self.orders.values_mut() {
            if other.is_buy == order.is_buy && other.px == order.px && other.oid > order.oid {
                other.ahead = (other.ahead - order.left).max(0);
            }
        }
        Some(order)
    }

    /// What arrival at this moment would do to an order at `px`: the size queued ahead of it, or
    /// why it is refused. `skip`: an order of ours that is about to leave and counts for nothing.
    fn admit(
        &self,
        is_buy: bool,
        px: i64,
        sz: i64,
        skip: Option<u64>,
        t_ms: u64,
    ) -> Result<i64, PlaceError> {
        if px <= 0 || sz <= 0 {
            return Err(PlaceError::Invalid("a price and a size above zero"));
        }
        let Some(book) = &self.book else {
            return Err(PlaceError::NoBook);
        };
        let (bid, ask) = match &self.exact {
            Some(exact) => (exact.best(true), exact.best(false)),
            None => (book.best_bid(), book.best_ask()),
        };
        let crosses = if is_buy {
            ask.is_some_and(|ask| px >= ask)
        } else {
            bid.is_some_and(|bid| px <= bid)
        };
        if crosses {
            return Err(PlaceError::WouldCross { bid, ask });
        }
        // what is shown at the price, or the last level when the price is deeper than the window
        let side = book.side(is_buy);
        let shown = if let Some(exact) = &self.exact {
            exact.size_at(is_buy, px, exact.place_now(t_ms))
        } else if book.observable(is_buy, px, self.window) {
            book.size_at(is_buy, px)
        } else {
            side.last().map_or(0, |l| l.1)
        };
        let older: i64 = self
            .orders
            .values()
            .filter(|o| o.is_buy == is_buy && o.px == px && Some(o.oid) != skip)
            .map(|o| o.left)
            .sum();
        Ok(shown + older)
    }

    /// An order arrives. Post-only: one that would cross is refused.
    pub fn place(
        &mut self,
        is_buy: bool,
        px: i64,
        sz: i64,
        cloid: Cloid,
        t_ms: u64,
    ) -> Result<u64, PlaceError> {
        let ahead = self.admit(is_buy, px, sz, None, t_ms)?;
        let unseen = self.unseen_at(is_buy, px);
        let oid = self.next_oid;
        self.next_oid += 1;
        self.orders.insert(
            oid,
            Order {
                oid,
                cloid,
                is_buy,
                px,
                sz,
                left: sz,
                ahead,
                behind: 0,
                place: self.exact.as_ref().map_or(0, |x| x.place_now(t_ms)),
                unseen,
                crossed: 0,
                arrived_ms: t_ms,
                ahead_at_arrival: ahead,
            },
        );
        Ok(oid)
    }

    /// An order is canceled; `None` when it is not there any more (a fill, or an earlier cancel,
    /// got there first).
    pub fn cancel(&mut self, oid: u64) -> Option<Order> {
        self.remove(oid)
    }

    /// A modify arrives: the order is replaced by a new one that goes to the back of the queue at
    /// its price. A replacement that would cross is refused, and the old order is gone with it.
    pub fn modify(
        &mut self,
        oid: u64,
        px: i64,
        sz: i64,
        cloid: Cloid,
        t_ms: u64,
    ) -> Result<(u64, Order), ModifyError> {
        let Some(old) = self.orders.get(&oid) else {
            return Err(ModifyError::Missing);
        };
        let is_buy = old.is_buy;
        // checked as the order it becomes, without the old one, which is about to go
        if let Err(why) = self.admit(is_buy, px, sz, Some(oid), t_ms) {
            let gone = matches!(why, PlaceError::WouldCross { .. })
                .then(|| self.remove(oid).map(Box::new))
                .flatten();
            return Err(ModifyError::Refused { why, gone });
        }
        let gone = self.remove(oid).ok_or(ModifyError::Missing)?;
        let new = self
            .place(is_buy, px, sz, cloid, t_ms)
            .map_err(|why| ModifyError::Refused { why, gone: None })?;
        Ok((new, gone))
    }
}

#[cfg(test)]
#[path = "l2sim_tests.rs"]
mod tests;

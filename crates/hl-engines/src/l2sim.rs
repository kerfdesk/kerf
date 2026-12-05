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
//! * Post-only: an order that would cross on arrival is refused.
//!
//! What it leaves out: our own orders never move the market (the tape is the tape without us), a
//! level deeper than the recording's window has an unknown queue (the size of the last level shown
//! stands in for it), and the recording holds no order-by-order data, so the position inside a
//! queue is a model, not a fact.

use crate::Cloid;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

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
}

impl FillKind {
    pub fn name(self) -> &'static str {
        match self {
            FillKind::Queue => "queue",
            FillKind::Through => "through",
            FillKind::BookThrough => "book_through",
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModifyError {
    /// the order is gone (filled or canceled): the request lost its race
    Missing,
    Refused(PlaceError),
}

pub struct Exchange {
    window: usize,
    model: CancelModel,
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
            book: None,
            orders: BTreeMap::new(),
            next_oid: 1,
        }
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
                let (left, kind) = (order.left, FillKind::BookThrough);
                fills.push(self.fill(oid, left, kind, t_ms));
                continue;
            }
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
        let mut fills = Vec::new();
        if sz <= 0 {
            return fills;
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
                let left = order.left;
                fills.push(self.fill(oid, left, FillKind::Through, t_ms));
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
            let spill = sz - used;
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
    fn admit(&self, is_buy: bool, px: i64, sz: i64, skip: Option<u64>) -> Result<i64, PlaceError> {
        if px <= 0 || sz <= 0 {
            return Err(PlaceError::Invalid("a price and a size above zero"));
        }
        let Some(book) = &self.book else {
            return Err(PlaceError::NoBook);
        };
        let crosses = if is_buy {
            book.best_ask().is_some_and(|ask| px >= ask)
        } else {
            book.best_bid().is_some_and(|bid| px <= bid)
        };
        if crosses {
            return Err(PlaceError::WouldCross {
                bid: book.best_bid(),
                ask: book.best_ask(),
            });
        }
        // what is shown at the price, or the last level when the price is deeper than the window
        let side = book.side(is_buy);
        let shown = if book.observable(is_buy, px, self.window) {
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
        let ahead = self.admit(is_buy, px, sz, None)?;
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
    /// its price. A replacement that would cross is refused and the old order stays.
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
        self.admit(is_buy, px, sz, Some(oid))
            .map_err(ModifyError::Refused)?;
        let gone = self.remove(oid).ok_or(ModifyError::Missing)?;
        let new = self
            .place(is_buy, px, sz, cloid, t_ms)
            .map_err(ModifyError::Refused)?;
        Ok((new, gone))
    }
}

#[cfg(test)]
#[path = "l2sim_tests.rs"]
mod tests;

//! Paper exchange: simulates order execution locally against live market data.
//!
//! Lets the terminal be tried with no funds and no keys: the engines run exactly as they do live,
//! but their commands are answered here instead of by Hyperliquid.
//!
//! The model is conservative for resting orders:
//!
//! * A post-only order that would cross the live book is rejected, like the real `Alo`.
//! * A resting order joins the back of the queue: the size displayed at its price when it was
//!   placed must trade first. Real trade prints at that price eat the queue (one print never
//!   fills more than it leaves after the queue, and several of our orders there share that, the
//!   older first); a print through the price, or the live book crossing it, fills the order.
//! * An IOC order sweeps the live book up to its limit price and pays the taker fee. What a
//!   plain limit order leaves after its sweep rests, but the book crossing it cannot fill it
//!   again before a frame shows the book clear of its price: the paper sweep never removes the
//!   liquidity it took from the live book.
//! * A reduce-only order never opens or flips a position: whatever it can no longer reduce is
//!   canceled, as Hyperliquid does. Orders the exchange removes on its own like that (and fired
//!   stops that find nothing within their limit) are reported through [`PaperExchange::take_gone`].
//! * Every order that ends (filled, canceled, replaced by a modify, removed by the exchange) or
//!   is refused gets a final status with what it filled, as Hyperliquid's `orderUpdates` stream
//!   sends it ([`PaperExchange::take_finals`]); the desk hands them to the engines the way it
//!   hands them the live ones.
//! * Spot pairs trade against a wallet, not a position: a buy needs the USDC, a sell the tokens
//!   (nothing is ever sold short), and a resting order holds what it could spend. A buy pays its
//!   fee in the token it buys and no builder fee; a sell pays both in USDC. No reduce-only orders
//!   and no stops on spot.
//!
//! * Funding is settled on every open perp position at each hour boundary (UTC), as Hyperliquid
//!   does: `size x oracle x rate` at the market's own hourly rate, a long paying a positive one
//!   ([`PaperExchange::settle_funding`]). Hours the desk did not run through (the machine slept)
//!   are settled when it wakes, each once, at the rate and oracle price it has then.
//!
//! No latency, no own market impact, no hidden liquidity: paper results illustrate the mechanics,
//! they are not a performance forecast.

use hl_core::book::L2Book;
use hl_core::funding::FundingPayment;
use hl_core::px::{from_f64, to_f64};
use hl_core::ws::Trade;
use hl_engines::{Cloid, ExecCmd, ExecResult, Fill, RejectKind, Tif, Tpsl, MIN_ORDER_NOTIONAL};
use rust_decimal::Decimal;
use std::collections::{BTreeMap, HashMap};

/// USDC in the paper spot wallet when a session starts.
pub const PAPER_SPOT_USDC: f64 = 10_000.0;
/// Token amounts in the wallet keep this many decimals (a spot buy's fee is taken from what it
/// buys, so a balance is rarely a whole lot).
const SPOT_TOKEN_DECIMALS: u32 = 8;
/// A print's time is the exchange's clock, an order's this machine's: a print up to this much
/// older than the order may still fill it.
const PRINT_CLOCK_SLACK_MS: u64 = 2_000;
const HOUR_MS: u64 = 3_600_000;
/// Funding hours settled at once after the clock jumped (a week of sleep): a clock set years
/// ahead must not write a payment per hour of the difference.
const FUNDING_CATCH_UP_HOURS: u64 = 168;

/// A resting trigger order. It fires when the mid of the live book crosses the trigger price
/// (the exchange uses its mark price, which tracks the mid closely) and then sweeps the book as a
/// market order bounded by its limit price: reduce-only for a stop-loss or a take-profit, opening
/// for a stop-entry.
#[derive(Debug, Clone)]
pub struct PaperTrigger {
    pub oid: u64,
    pub coin: String,
    pub is_buy: bool,
    pub trigger_px: Decimal,
    pub limit_px: Decimal,
    pub sz: Decimal,
    pub tpsl: Tpsl,
    pub reduce_only: bool,
    pub cloid: Cloid,
    pub placed_ms: u64,
    /// The builder fee the order carries, as a fraction of notional: the rate it was placed
    /// with. An exchange stop-loss is an emergency close and goes without a builder code (as
    /// live), so its fill pays none - whatever the market's schedule says on the frame that
    /// fires it.
    pub builder: f64,
}

impl PaperTrigger {
    /// A stop closes a long (sells) once the price has fallen to it; a take-profit once it has
    /// risen to it - and the reverse for a short. A stop-entry follows the same rule: a buy "sl"
    /// fires on the way up, a buy "tp" on the way down.
    fn fires_at(&self, mid: Decimal) -> bool {
        match (self.tpsl, self.is_buy) {
            (Tpsl::Sl, false) | (Tpsl::Tp, true) => mid <= self.trigger_px,
            (Tpsl::Sl, true) | (Tpsl::Tp, false) => mid >= self.trigger_px,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PaperOrder {
    pub oid: u64,
    pub coin: String,
    pub is_buy: bool,
    pub px: Decimal,
    pub sz: Decimal,
    pub orig_sz: Decimal,
    pub cloid: Cloid,
    pub reduce_only: bool,
    pub placed_ms: u64,
    /// a spot order: it holds wallet funds while it rests
    pub spot: bool,
    /// displayed size at our price that must trade before we do
    queue_ahead: Decimal,
    /// false for what a marketable limit order left after its sweep: the live book still shows
    /// the liquidity it took, so the book crossing it fills nothing until a frame shows the book
    /// clear of its price (trade prints still fill it)
    fills_on_cross: bool,
}

#[derive(Debug, Clone, Default)]
pub struct PaperPosition {
    /// signed size: positive = long
    pub szi: Decimal,
    pub entry_px: f64,
    pub realized_pnl: f64,
    pub fees: f64,
    /// funding settled on the position: positive received, negative paid
    pub funding: f64,
}

/// Fee schedule of one market, as fractions of notional.
#[derive(Debug, Clone, Copy)]
pub struct PaperFees {
    pub taker: f64,
    pub maker: f64,
    pub builder: f64,
    /// the market is a spot pair (see the module notes)
    pub spot: bool,
}

/// Cap on removed-by-the-exchange orders kept for their owners (drained every frame)
const MAX_GONE: usize = 1_024;
/// Cap on final statuses kept for the desk (it drains them after every request and frame)
const MAX_FINALS: usize = 4_096;

/// The final status of one of our orders, as Hyperliquid's `orderUpdates` reports it: how it
/// ended and what it filled (original size minus remaining size).
#[derive(Debug, Clone, PartialEq)]
pub struct PaperFinal {
    pub cloid: Cloid,
    /// 0 for an order refused before it had one
    pub oid: u64,
    /// `filled`, `canceled` (also the order a modify replaced), `reduceOnlyCanceled`, or a
    /// refusal (`badAloPxRejected`, `minTradeNtlRejected`, `iocCancelRejected`, `rejected`).
    /// `triggered` is not final: a stop-entry fired and goes on as a market order.
    pub status: &'static str,
    pub filled: Decimal,
}

#[derive(Default)]
pub struct PaperExchange {
    next_oid: u64,
    next_tid: u64,
    orders: BTreeMap<u64, PaperOrder>,
    triggers: BTreeMap<u64, PaperTrigger>,
    positions: HashMap<String, PaperPosition>,
    /// client ids of orders the exchange removed on its own, for the engines that own them
    gone: Vec<Cloid>,
    /// final statuses not yet handed to the desk
    finals: Vec<PaperFinal>,
    /// the spot wallet: USDC, and tokens by the spot coin that trades them
    spot_usdc: Decimal,
    spot_tokens: BTreeMap<String, Decimal>,
    /// the last hour (since the epoch) whose funding was settled, or the one the session began in
    funding_hour: Option<u64>,
}

/// One balance of the paper spot wallet.
#[derive(Debug, Clone, PartialEq)]
pub struct SpotBalance {
    pub total: Decimal,
    /// what resting orders hold
    pub hold: Decimal,
}

impl SpotBalance {
    pub fn available(&self) -> Decimal {
        (self.total - self.hold).max(Decimal::ZERO)
    }
}

impl PaperExchange {
    pub fn new() -> Self {
        PaperExchange {
            next_oid: 1_000,
            next_tid: 1,
            spot_usdc: from_f64(PAPER_SPOT_USDC),
            ..Default::default()
        }
    }

    /// USDC in the spot wallet; resting spot buys hold their notional.
    pub fn spot_usdc(&self) -> SpotBalance {
        let hold = self
            .orders
            .values()
            .filter(|o| o.spot && o.is_buy)
            .map(|o| o.px * o.sz)
            .sum();
        SpotBalance {
            total: self.spot_usdc,
            hold,
        }
    }

    /// The token a spot coin trades; resting sells hold their size.
    pub fn spot_token(&self, coin: &str) -> SpotBalance {
        let hold = self
            .orders
            .values()
            .filter(|o| o.spot && !o.is_buy && o.coin == coin)
            .map(|o| o.sz)
            .sum();
        SpotBalance {
            total: self.spot_tokens.get(coin).copied().unwrap_or_default(),
            hold,
        }
    }

    /// Every token held or on order, by spot coin.
    pub fn spot_tokens(&self) -> Vec<(String, SpotBalance)> {
        let mut coins: Vec<&String> = self
            .spot_tokens
            .iter()
            .filter(|(_, total)| !total.is_zero())
            .map(|(coin, _)| coin)
            .collect();
        coins.extend(
            self.orders
                .values()
                .filter(|o| o.spot && !o.is_buy)
                .map(|o| &o.coin),
        );
        coins.sort();
        coins.dedup();
        coins
            .into_iter()
            .map(|coin| (coin.clone(), self.spot_token(coin)))
            .collect()
    }

    /// Why the wallet cannot back this spot order (`existing`: the order a modify replaces, whose
    /// hold is freed by it).
    fn spot_refusal(
        &self,
        coin: &str,
        is_buy: bool,
        px: Decimal,
        sz: Decimal,
        existing: Option<&PaperOrder>,
    ) -> Option<ExecResult> {
        let freed = |o: &PaperOrder| if is_buy { o.px * o.sz } else { o.sz };
        let freed = existing.map(freed).unwrap_or_default();
        let (need, free, what) = if is_buy {
            (px * sz, self.spot_usdc().available() + freed, "USDC")
        } else {
            (sz, self.spot_token(coin).available() + freed, "tokens")
        };
        (need > free).then(|| {
            ExecResult::rejected(format!(
                "Insufficient spot balance: {need} {what} needed, {free} available."
            ))
        })
    }

    /// A spot fill moves the wallet. A buy pays its fee in the token (it receives `sz - fee`) and
    /// no builder fee; a sell receives USDC less both fees.
    fn spot_fill(
        &mut self,
        coin: &str,
        is_buy: bool,
        px: Decimal,
        sz: Decimal,
        rate: f64,
        builder: f64,
    ) -> (f64, Option<Decimal>, f64) {
        let token = self.spot_tokens.entry(coin.to_string()).or_default();
        if is_buy {
            let fee_base = (sz * from_f64(rate))
                .round_dp(SPOT_TOKEN_DECIMALS)
                .max(Decimal::ZERO);
            *token += sz - fee_base;
            self.spot_usdc -= px * sz;
            (to_f64(fee_base * px), Some(fee_base), 0.0)
        } else {
            let notional = to_f64(px) * to_f64(sz);
            let builder_fee = notional * builder;
            let fee = notional * rate + builder_fee;
            *token = (*token - sz).max(Decimal::ZERO);
            self.spot_usdc += px * sz - from_f64(fee);
            (fee, None, builder_fee)
        }
    }

    pub fn orders(&self) -> impl Iterator<Item = &PaperOrder> {
        self.orders.values()
    }

    pub fn triggers(&self) -> impl Iterator<Item = &PaperTrigger> {
        self.triggers.values()
    }

    pub fn positions(&self) -> &HashMap<String, PaperPosition> {
        &self.positions
    }

    pub fn position(&self, coin: &str) -> Decimal {
        self.positions
            .get(coin)
            .map(|p| p.szi)
            .unwrap_or(Decimal::ZERO)
    }

    /// Settles the funding of every hour boundary the clock has passed since the last call, each
    /// once, on the positions open now. `market` gives a perp's hourly funding rate and oracle
    /// price; a market without them is not settled. The payments are stamped with the hour they
    /// belong to, signed like Hyperliquid's (negative: paid). The hour a session starts in is not
    /// settled for the time before it.
    pub fn settle_funding(
        &mut self,
        now_ms: u64,
        market: impl Fn(&str) -> Option<(f64, f64)>,
    ) -> Vec<FundingPayment> {
        let hour = now_ms / HOUR_MS;
        let Some(last) = self.funding_hour else {
            self.funding_hour = Some(hour);
            return Vec::new();
        };
        // a clock that stepped back settles nothing, and no hour twice once it is forward again
        if hour <= last {
            return Vec::new();
        }
        self.funding_hour = Some(hour);
        let first = (last + 1).max(hour.saturating_sub(FUNDING_CATCH_UP_HOURS - 1));
        let mut coins: Vec<String> = self
            .positions
            .iter()
            .filter(|(_, position)| !position.szi.is_zero())
            .map(|(coin, _)| coin.clone())
            .collect();
        coins.sort();
        let mut payments = Vec::new();
        for coin in coins {
            let Some((rate, oracle)) = market(&coin)
                .filter(|(rate, oracle)| rate.is_finite() && oracle.is_finite() && *oracle > 0.0)
            else {
                continue;
            };
            let Some(position) = self.positions.get_mut(&coin) else {
                continue;
            };
            let usdc = (-position.szi * from_f64(oracle) * from_f64(rate)).round_dp(6);
            if usdc.is_zero() {
                continue;
            }
            for settled in first..=hour {
                position.funding += to_f64(usdc);
                payments.push(FundingPayment {
                    time: settled * HOUR_MS,
                    coin: coin.clone(),
                    usdc,
                    szi: position.szi,
                    funding_rate: from_f64(rate),
                });
            }
        }
        payments.sort_by(|a, b| a.time.cmp(&b.time).then_with(|| a.coin.cmp(&b.coin)));
        payments
    }

    /// Client ids of the orders the exchange removed on its own since the last call: a
    /// reduce-only order with nothing left to reduce, a fired stop whose market order found
    /// nothing within its limit. Live mode learns the same at a re-sync.
    pub fn take_gone(&mut self) -> Vec<Cloid> {
        std::mem::take(&mut self.gone)
    }

    fn note_gone(&mut self, cloid: Cloid) {
        if self.gone.len() >= MAX_GONE {
            self.gone.remove(0);
        }
        self.gone.push(cloid);
    }

    /// Final statuses of the orders that ended or were refused since the last call, in order.
    pub fn take_finals(&mut self) -> Vec<PaperFinal> {
        std::mem::take(&mut self.finals)
    }

    fn note_final(&mut self, cloid: Cloid, oid: u64, status: &'static str, filled: Decimal) {
        if self.finals.len() >= MAX_FINALS {
            self.finals.remove(0);
        }
        self.finals.push(PaperFinal {
            cloid,
            oid,
            status,
            filled: filled.max(Decimal::ZERO),
        });
    }

    /// An order leaves the book with `left` of it unfilled.
    fn end_order(&mut self, order: &PaperOrder, status: &'static str, left: Decimal) {
        self.note_final(
            order.cloid,
            order.oid,
            status,
            order.orig_sz - left.max(Decimal::ZERO),
        );
    }

    /// Cancels a resting order or a stop by its id, with its final status; false if there is none.
    fn cancel_oid(&mut self, oid: u64) -> bool {
        if let Some(order) = self.orders.remove(&oid) {
            self.end_order(&order, "canceled", order.sz);
            true
        } else if let Some(trigger) = self.triggers.remove(&oid) {
            self.note_final(trigger.cloid, trigger.oid, "canceled", Decimal::ZERO);
            true
        } else {
            false
        }
    }

    /// How much an order on this side would still reduce the position (zero if it would open or
    /// add to one)
    fn reduce_room(&self, coin: &str, is_buy: bool) -> Decimal {
        let position = self.position(coin);
        if (position > Decimal::ZERO && !is_buy) || (position < Decimal::ZERO && is_buy) {
            position.abs()
        } else {
            Decimal::ZERO
        }
    }

    /// Fills up to `want` of a resting order at its own price, as a maker. A reduce-only order
    /// fills no more than the position it still reduces, and whatever it can no longer reduce is
    /// canceled (reported as gone), as Hyperliquid does.
    fn fill_resting(
        &mut self,
        oid: u64,
        want: Decimal,
        fees: PaperFees,
        now_ms: u64,
    ) -> Option<Fill> {
        let order = self.orders.get(&oid)?.clone();
        let mut take = want.min(order.sz).max(Decimal::ZERO);
        if order.reduce_only {
            take = take.min(self.reduce_room(&order.coin, order.is_buy));
        }
        let fill =
            (take > Decimal::ZERO).then(|| self.fill(&order, order.px, take, false, fees, now_ms));
        let left = order.sz - take;
        let nothing_to_reduce =
            order.reduce_only && self.reduce_room(&order.coin, order.is_buy).is_zero();
        if left <= Decimal::ZERO || nothing_to_reduce {
            self.orders.remove(&oid);
            if left > Decimal::ZERO {
                self.note_gone(order.cloid);
                self.end_order(&order, "reduceOnlyCanceled", left);
            } else {
                self.end_order(&order, "filled", Decimal::ZERO);
            }
        } else if let Some(resting) = self.orders.get_mut(&oid) {
            resting.sz = left;
        }
        fill
    }

    fn fill(
        &mut self,
        order: &PaperOrder,
        px: Decimal,
        sz: Decimal,
        crossed: bool,
        fees: PaperFees,
        now_ms: u64,
    ) -> Fill {
        let rate = if crossed { fees.taker } else { fees.maker };
        let (fee, fee_base, builder_fee) = if order.spot {
            self.spot_fill(&order.coin, order.is_buy, px, sz, rate, fees.builder)
        } else {
            let notional = to_f64(px) * to_f64(sz);
            let builder_fee = notional * fees.builder;
            let fee = notional * rate + builder_fee;
            self.apply_position(&order.coin, order.is_buy, sz, to_f64(px), fee);
            (fee, None, builder_fee)
        };
        let tid = self.next_tid;
        self.next_tid += 1;
        Fill {
            coin: order.coin.clone(),
            oid: order.oid,
            cloid: Some(order.cloid),
            tid,
            px,
            sz,
            is_buy: order.is_buy,
            fee: Some(fee),
            builder_fee: (builder_fee > 0.0).then_some(builder_fee),
            fee_base,
            crossed,
            time_ms: now_ms,
        }
    }

    fn apply_position(&mut self, coin: &str, is_buy: bool, sz: Decimal, px: f64, fee: f64) {
        let position = self.positions.entry(coin.to_string()).or_default();
        let signed = if is_buy { sz } else { -sz };
        position.fees += fee;
        let same_direction = position.szi.is_zero() || (position.szi > Decimal::ZERO) == is_buy;
        if same_direction {
            let old = to_f64(position.szi.abs());
            let add = to_f64(sz);
            position.entry_px = if old + add > 0.0 {
                (position.entry_px * old + px * add) / (old + add)
            } else {
                px
            };
            position.szi += signed;
        } else {
            let closing = sz.min(position.szi.abs());
            let direction = if position.szi > Decimal::ZERO {
                1.0
            } else {
                -1.0
            };
            position.realized_pnl += to_f64(closing) * (px - position.entry_px) * direction;
            position.szi += signed;
            if sz > closing {
                position.entry_px = px; // flipped: the excess opens a new position here
            }
        }
        if position.szi.is_zero() {
            position.entry_px = 0.0;
        }
    }

    pub fn execute(
        &mut self,
        cmd: &ExecCmd,
        book: Option<&L2Book>,
        fees: PaperFees,
        now_ms: u64,
    ) -> (ExecResult, Vec<Fill>) {
        let (result, fills) = self.apply(cmd, book, fees, now_ms);
        // An order the exchange refuses gets a final status too, with nothing filled. A request
        // that never got there (no market data) or that found its order gone ends nothing.
        if let (
            ExecCmd::Place { cloid, .. }
            | ExecCmd::Modify { cloid, .. }
            | ExecCmd::PlaceTrigger { cloid, .. },
            ExecResult::Rejected { kind, .. },
        ) = (cmd, &result)
        {
            let status = match kind {
                RejectKind::Blocked | RejectKind::Transport | RejectKind::MissingOrder => None,
                RejectKind::WouldCross => Some("badAloPxRejected"),
                RejectKind::MinNotional => Some("minTradeNtlRejected"),
                RejectKind::NoLiquidity => Some("iocCancelRejected"),
                _ => Some("rejected"),
            };
            if let Some(status) = status {
                self.note_final(*cloid, 0, status, Decimal::ZERO);
            }
        }
        (result, fills)
    }

    fn apply(
        &mut self,
        cmd: &ExecCmd,
        book: Option<&L2Book>,
        fees: PaperFees,
        now_ms: u64,
    ) -> (ExecResult, Vec<Fill>) {
        match cmd {
            ExecCmd::Place {
                coin,
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                cloid,
                ..
            } => {
                let Some(book) = book else {
                    return (
                        ExecResult::blocked("no market data for this market yet"),
                        Vec::new(),
                    );
                };
                // The exchange refuses a size or a price that is not positive, reduce-only or not.
                if let Some(refusal) = invalid_size_or_price(*sz, *px) {
                    return (refusal, Vec::new());
                }
                if fees.spot && *reduce_only {
                    return (
                        ExecResult::rejected("Spot orders cannot be reduce-only."),
                        Vec::new(),
                    );
                }
                if to_f64(*px) * to_f64(*sz) < MIN_ORDER_NOTIONAL && !*reduce_only {
                    return (
                        ExecResult::rejected("Order must have minimum value of $10."),
                        Vec::new(),
                    );
                }
                if fees.spot {
                    if let Some(refusal) = self.spot_refusal(coin, *is_buy, *px, *sz, None) {
                        return (refusal, Vec::new());
                    }
                }
                let mut sz = *sz;
                if *reduce_only {
                    let room = self.reduce_room(coin, *is_buy);
                    if room.is_zero() {
                        return (
                            ExecResult::rejected("Reduce only order would increase position."),
                            Vec::new(),
                        );
                    }
                    // Below $10 Hyperliquid takes a reduce-only order only when it closes the whole
                    // position (a 25% close under $10 is refused, a 100% close goes through).
                    if sz < room && to_f64(*px) * to_f64(sz) < MIN_ORDER_NOTIONAL {
                        return (
                            ExecResult::rejected("Order must have minimum value of $10."),
                            Vec::new(),
                        );
                    }
                    sz = sz.min(room);
                }
                let oid = self.next_oid;
                self.next_oid += 1;
                let order = PaperOrder {
                    oid,
                    coin: coin.clone(),
                    is_buy: *is_buy,
                    px: *px,
                    sz,
                    orig_sz: sz,
                    cloid: *cloid,
                    reduce_only: *reduce_only,
                    placed_ms: now_ms,
                    spot: fees.spot,
                    queue_ahead: book.size_at(*is_buy, *px),
                    fills_on_cross: true,
                };
                match tif {
                    Tif::Alo => {
                        if would_cross(book, *is_buy, *px) {
                            return (ExecResult::rejected(alo_reject(book)), Vec::new());
                        }
                        self.orders.insert(oid, order);
                        (ExecResult::Resting { oid }, Vec::new())
                    }
                    Tif::Ioc => {
                        let sweep = book.sweep(*is_buy, sz, Some(*px));
                        let Some(vwap) = sweep.vwap() else {
                            return (
                                ExecResult::rejected(
                                    "Order could not immediately match against any resting orders.",
                                ),
                                Vec::new(),
                            );
                        };
                        let fill = self.fill(&order, vwap, sweep.filled, true, fees, now_ms);
                        // what it could not take is canceled at once
                        self.end_order(
                            &order,
                            if sweep.filled >= sz {
                                "filled"
                            } else {
                                "canceled"
                            },
                            sz - sweep.filled,
                        );
                        (
                            ExecResult::Filled {
                                oid,
                                total_sz: sweep.filled,
                                avg_px: vwap,
                            },
                            vec![fill],
                        )
                    }
                    // A plain limit order: whatever is marketable takes liquidity, the rest
                    // rests at the limit like any other order (at the back of the queue).
                    Tif::Gtc => {
                        let sweep = book.sweep(*is_buy, sz, Some(*px));
                        let mut fills = Vec::new();
                        if let Some(vwap) = sweep.vwap() {
                            fills.push(self.fill(&order, vwap, sweep.filled, true, fees, now_ms));
                        }
                        let remaining = sz - sweep.filled;
                        if remaining > Decimal::ZERO {
                            // What rests sits behind the liquidity it just took, which the live
                            // book still shows: until a frame shows the book clear of its price,
                            // only trade prints fill it.
                            let fills_on_cross = !would_cross(book, *is_buy, *px);
                            self.orders.insert(
                                oid,
                                PaperOrder {
                                    sz: remaining,
                                    fills_on_cross,
                                    ..order
                                },
                            );
                            (ExecResult::Resting { oid }, fills)
                        } else {
                            let avg_px = sweep.vwap().unwrap_or(*px);
                            self.end_order(&order, "filled", Decimal::ZERO);
                            (
                                ExecResult::Filled {
                                    oid,
                                    total_sz: sweep.filled,
                                    avg_px,
                                },
                                fills,
                            )
                        }
                    }
                }
            }
            ExecCmd::Modify {
                oid, px, sz, cloid, ..
            } => {
                let Some(existing) = self.orders.get(oid).cloned() else {
                    return (
                        ExecResult::rejected("Cannot modify canceled or filled order"),
                        Vec::new(),
                    );
                };
                let Some(book) = book else {
                    return (
                        ExecResult::transport("no market data for this market yet"),
                        Vec::new(),
                    );
                };
                // The replacement is checked like a new order.
                if let Some(refusal) = invalid_size_or_price(*sz, *px) {
                    return (refusal, Vec::new());
                }
                let mut sz = *sz;
                if existing.reduce_only {
                    let room = self.reduce_room(&existing.coin, existing.is_buy);
                    if room.is_zero() {
                        return (
                            ExecResult::rejected("Reduce only order would increase position."),
                            Vec::new(),
                        );
                    }
                    if sz < room && to_f64(*px) * to_f64(sz) < MIN_ORDER_NOTIONAL {
                        return (
                            ExecResult::rejected("Order must have minimum value of $10."),
                            Vec::new(),
                        );
                    }
                    sz = sz.min(room);
                } else if to_f64(*px) * to_f64(sz) < MIN_ORDER_NOTIONAL {
                    return (
                        ExecResult::rejected("Order must have minimum value of $10."),
                        Vec::new(),
                    );
                }
                if existing.spot {
                    if let Some(refusal) =
                        self.spot_refusal(&existing.coin, existing.is_buy, *px, sz, Some(&existing))
                    {
                        return (refusal, Vec::new());
                    }
                }
                if would_cross(book, existing.is_buy, *px) {
                    return (ExecResult::rejected(alo_reject(book)), Vec::new());
                }
                // the replaced order ends with what it filled; the new one starts from nothing
                self.orders.remove(oid);
                self.end_order(&existing, "canceled", existing.sz);
                let new_oid = self.next_oid;
                self.next_oid += 1;
                self.orders.insert(
                    new_oid,
                    PaperOrder {
                        oid: new_oid,
                        px: *px,
                        sz,
                        orig_sz: sz,
                        cloid: *cloid,
                        placed_ms: now_ms,
                        queue_ahead: book.size_at(existing.is_buy, *px),
                        fills_on_cross: true,
                        ..existing
                    },
                );
                (ExecResult::Resting { oid: new_oid }, Vec::new())
            }
            // A trigger order is canceled by its id like any other order.
            ExecCmd::Cancel { oid, .. } => {
                if self.cancel_oid(*oid) {
                    (ExecResult::Canceled, Vec::new())
                } else {
                    (
                        ExecResult::rejected(
                            "Order was never placed, already canceled, or filled.",
                        ),
                        Vec::new(),
                    )
                }
            }
            // One `order` action with several orders: processed in sequence, answered with one
            // status per order, like the exchange does.
            ExecCmd::PlaceBatch {
                req_id,
                coin,
                asset,
                orders,
            } => {
                let mut results = Vec::with_capacity(orders.len());
                let mut fills = Vec::new();
                for order in orders {
                    let single = ExecCmd::Place {
                        req_id: *req_id,
                        coin: coin.clone(),
                        asset: *asset,
                        is_buy: order.is_buy,
                        px: order.px,
                        sz: order.sz,
                        tif: order.tif,
                        reduce_only: order.reduce_only,
                        cloid: order.cloid,
                    };
                    let (result, produced) = self.execute(&single, book, fees, now_ms);
                    results.push(result);
                    fills.extend(produced);
                }
                (ExecResult::Batch(results), fills)
            }
            ExecCmd::CancelBatch { cancels, .. } => {
                let results = cancels
                    .iter()
                    .map(|(_, oid)| {
                        if self.cancel_oid(*oid) {
                            ExecResult::Canceled
                        } else {
                            ExecResult::rejected(
                                "Order was never placed, already canceled, or filled.",
                            )
                        }
                    })
                    .collect();
                (ExecResult::Batch(results), Vec::new())
            }
            ExecCmd::PlaceTrigger {
                coin,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                reduce_only,
                cloid,
                ..
            } => {
                if fees.spot {
                    return (
                        ExecResult::rejected("Trigger orders are not available on spot."),
                        Vec::new(),
                    );
                }
                if let Some(refusal) = invalid_size_or_price(*sz, (*trigger_px).min(*limit_px)) {
                    return (refusal, Vec::new());
                }
                // Reduce-only: there must be a position on the other side to close.
                if *reduce_only && self.reduce_room(coin, *is_buy).is_zero() {
                    return (
                        ExecResult::rejected("Reduce only order would increase position."),
                        Vec::new(),
                    );
                }
                let oid = self.next_oid;
                self.next_oid += 1;
                self.triggers.insert(
                    oid,
                    PaperTrigger {
                        oid,
                        coin: coin.clone(),
                        is_buy: *is_buy,
                        trigger_px: *trigger_px,
                        limit_px: *limit_px,
                        sz: *sz,
                        tpsl: *tpsl,
                        reduce_only: *reduce_only,
                        cloid: *cloid,
                        placed_ms: now_ms,
                        builder: fees.builder,
                    },
                );
                (ExecResult::Resting { oid }, Vec::new())
            }
            ExecCmd::CancelByCloid { cloid, .. } => {
                let order = self
                    .orders
                    .iter()
                    .find(|(_, o)| o.cloid == *cloid)
                    .map(|(oid, _)| *oid);
                let trigger = self
                    .triggers
                    .iter()
                    .find(|(_, t)| t.cloid == *cloid)
                    .map(|(oid, _)| *oid);
                match order.or(trigger) {
                    Some(oid) => {
                        self.cancel_oid(oid);
                        (ExecResult::Canceled, Vec::new())
                    }
                    None => (
                        ExecResult::rejected(
                            "Order was never placed, already canceled, or filled.",
                        ),
                        Vec::new(),
                    ),
                }
            }
            ExecCmd::CancelByCloidBatch {
                req_id,
                coin,
                asset,
                cloids,
            } => {
                let results = cloids
                    .iter()
                    .map(|cloid| {
                        let single = ExecCmd::CancelByCloid {
                            req_id: *req_id,
                            coin: coin.clone(),
                            asset: *asset,
                            cloid: *cloid,
                        };
                        self.execute(&single, book, fees, now_ms).0
                    })
                    .collect();
                (ExecResult::Batch(results), Vec::new())
            }
        }
    }

    /// Fires the triggers the live mid has crossed: each sweeps the book as a market order
    /// (bounded by its limit price, reduce-only unless it is a stop-entry) and is removed. A
    /// stop-entry's owner hears `triggered` first, as on the exchange's order stream.
    fn fire_triggers(&mut self, book: &L2Book, fees: PaperFees, now_ms: u64) -> Vec<Fill> {
        let Some(mid) = book.mid().map(hl_core::px::from_f64) else {
            return Vec::new();
        };
        let due: Vec<u64> = self
            .triggers
            .values()
            .filter(|t| t.coin == book.coin && t.fires_at(mid))
            .map(|t| t.oid)
            .collect();
        let mut fills = Vec::new();
        // Several triggers of one position can fire on the same book (two rungs of a take-profit
        // ladder crossed in one move): each takes what the ones before it left, by side.
        let mut taken = [Decimal::ZERO; 2];
        for oid in due {
            let Some(trigger) = self.triggers.remove(&oid) else {
                continue;
            };
            let position = self.position(&trigger.coin);
            let reduces = (position > Decimal::ZERO && !trigger.is_buy)
                || (position < Decimal::ZERO && trigger.is_buy);
            if trigger.reduce_only && !reduces {
                // nothing left to close: the exchange drops it
                self.note_final(trigger.cloid, trigger.oid, "canceled", Decimal::ZERO);
                continue;
            }
            if !trigger.reduce_only {
                self.note_final(trigger.cloid, trigger.oid, "triggered", Decimal::ZERO);
            }
            let sz = if trigger.reduce_only {
                trigger.sz.min(position.abs())
            } else {
                trigger.sz
            };
            let side = usize::from(trigger.is_buy);
            let before = book.sweep(trigger.is_buy, taken[side], None);
            let reach = book.sweep(trigger.is_buy, taken[side] + sz, Some(trigger.limit_px));
            let sweep = hl_core::book::Sweep {
                filled: (reach.filled - before.filled).max(Decimal::ZERO),
                notional: (reach.notional - before.notional).max(Decimal::ZERO),
                ..reach
            };
            taken[side] += sweep.filled;
            let Some(vwap) = sweep.vwap() else {
                // Its market order found nothing within the limit: the exchange cancels it, and
                // the stop's owner must learn that the position is no longer protected.
                self.note_gone(trigger.cloid);
                self.note_final(trigger.cloid, trigger.oid, "canceled", Decimal::ZERO);
                continue;
            };
            let order = PaperOrder {
                oid: trigger.oid,
                coin: trigger.coin.clone(),
                is_buy: trigger.is_buy,
                px: vwap,
                sz,
                orig_sz: sz,
                cloid: trigger.cloid,
                reduce_only: trigger.reduce_only,
                placed_ms: trigger.placed_ms,
                spot: false,
                queue_ahead: Decimal::ZERO,
                fills_on_cross: true,
            };
            // the fee of the order as it was placed, not of the frame that fired it
            let stamped = PaperFees {
                builder: trigger.builder,
                ..fees
            };
            fills.push(self.fill(&order, vwap, sweep.filled, true, stamped, now_ms));
            self.end_order(
                &order,
                if sweep.filled >= sz {
                    "filled"
                } else {
                    "canceled"
                },
                sz - sweep.filled,
            );
        }
        fills
    }

    /// Ids of every resting paper order, for CANCEL ALL to sweep orphans. Exchange stops are not
    /// listed: CANCEL ALL keeps them, like live.
    pub fn order_ids(&self) -> Vec<(String, u64)> {
        self.orders
            .values()
            .map(|o| (o.coin.clone(), o.oid))
            .collect()
    }

    /// The live book moved: fire crossed triggers, fill resting orders it now crosses, tighten
    /// queue estimates.
    pub fn on_book(&mut self, book: &L2Book, fees: PaperFees, now_ms: u64) -> Vec<Fill> {
        let mut fills = self.fire_triggers(book, fees, now_ms);
        let oids: Vec<u64> = self
            .orders
            .values()
            .filter(|o| o.coin == book.coin)
            .map(|o| o.oid)
            .collect();
        for oid in oids {
            let Some(order) = self.orders.get_mut(&oid) else {
                continue;
            };
            if !would_cross(book, order.is_buy, order.px) {
                // Orders ahead of us that were canceled move us up the queue; a book clear of our
                // price lets a later crossing fill us.
                order.queue_ahead = order.queue_ahead.min(book.size_at(order.is_buy, order.px));
                order.fills_on_cross = true;
                continue;
            }
            if !order.fills_on_cross {
                continue;
            }
            let want = order.sz;
            fills.extend(self.fill_resting(oid, want, fees, now_ms));
        }
        fills
    }

    /// Real trade prints eat the queue ahead of our resting orders and fill what is left.
    pub fn on_trades(
        &mut self,
        trades: &[Trade],
        fees_of: impl Fn(&str) -> PaperFees,
        now_ms: u64,
    ) -> Vec<Fill> {
        let mut fills = Vec::new();
        for trade in trades {
            // "A" = a seller hit the bid, so resting buys may fill; "B" = resting sells may fill.
            let fills_buys = trade.side == "A";
            // At its own price the print first clears the displayed queue; what spills over goes
            // to our orders there oldest first, a younger one standing behind the older ones. So
            // each gets its spill minus what older ones already filled from this print (what
            // they filled, not what they were offered: a reduce-only order may take less).
            let mut filled_at_px = Decimal::ZERO;
            let oids: Vec<u64> = self
                .orders
                .values()
                .filter(|o| o.coin == trade.coin && o.is_buy == fills_buys)
                .map(|o| o.oid)
                .collect();
            for oid in oids {
                let Some(order) = self.orders.get_mut(&oid) else {
                    continue;
                };
                // A print from before the order was placed (the recent prints a new subscription
                // starts with, a replay) neither fills it nor eats the queue ahead of it.
                if trade.time.saturating_add(PRINT_CLOCK_SLACK_MS) < order.placed_ms {
                    continue;
                }
                let through = if order.is_buy {
                    trade.px < order.px
                } else {
                    trade.px > order.px
                };
                let want = if through {
                    order.sz
                } else if trade.px == order.px {
                    let spill = (trade.sz - order.queue_ahead).max(Decimal::ZERO);
                    order.queue_ahead = (order.queue_ahead - trade.sz).max(Decimal::ZERO);
                    (spill - filled_at_px).max(Decimal::ZERO).min(order.sz)
                } else {
                    Decimal::ZERO
                };
                if want <= Decimal::ZERO {
                    continue;
                }
                let fees = fees_of(&order.coin);
                if let Some(fill) = self.fill_resting(oid, want, fees, now_ms) {
                    if !through {
                        filled_at_px += fill.sz;
                    }
                    fills.push(fill);
                }
            }
        }
        fills
    }
}

/// The exchange's refusal of a size or a price that is not positive.
fn invalid_size_or_price(sz: Decimal, px: Decimal) -> Option<ExecResult> {
    if sz <= Decimal::ZERO {
        Some(ExecResult::rejected("Order has invalid size."))
    } else if px <= Decimal::ZERO {
        Some(ExecResult::rejected("Order has invalid price."))
    } else {
        None
    }
}

fn would_cross(book: &L2Book, is_buy: bool, px: Decimal) -> bool {
    if is_buy {
        book.best_ask().is_some_and(|ask| px >= ask.px)
    } else {
        book.best_bid().is_some_and(|bid| px <= bid.px)
    }
}

fn alo_reject(book: &L2Book) -> String {
    let side = |level: Option<&hl_core::book::Level>| {
        level
            .map(|l| l.px.to_string())
            .unwrap_or_else(|| "-".into())
    };
    format!(
        "Post only order would have immediately matched, bbo was {}@{}.",
        side(book.best_bid()),
        side(book.best_ask())
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_engines::{make_cloid, RejectKind};
    use serde_json::json;
    use std::str::FromStr;

    const FEES: PaperFees = PaperFees {
        taker: 0.00045,
        maker: 0.00015,
        builder: 0.0001,
        spot: false,
    };
    const SPOT: PaperFees = PaperFees {
        taker: 0.0007,
        maker: 0.0004,
        builder: 0.0001,
        spot: true,
    };

    fn d(s: &str) -> Decimal {
        Decimal::from_str(s).unwrap()
    }

    fn book(bid: &str, bid_sz: &str, ask: &str, ask_sz: &str) -> L2Book {
        L2Book::from_wire(json!({
            "coin": "ETH", "time": 1,
            "levels": [[{"px": bid, "sz": bid_sz, "n": 1}], [{"px": ask, "sz": ask_sz, "n": 1}]]
        }))
        .unwrap()
    }

    fn place(is_buy: bool, px: &str, sz: &str, tif: Tif, reduce_only: bool, seq: u64) -> ExecCmd {
        ExecCmd::Place {
            req_id: seq,
            coin: "ETH".into(),
            asset: 1,
            is_buy,
            px: d(px),
            sz: d(sz),
            tif,
            reduce_only,
            cloid: make_cloid(1, 0, seq),
        }
    }

    fn trade(side: &str, px: &str, sz: &str) -> Trade {
        Trade {
            coin: "ETH".into(),
            side: side.into(),
            px: d(px),
            sz: d(sz),
            time: 1,
            tid: 1,
            users: None,
        }
    }

    fn oid_of(result: &ExecResult) -> u64 {
        match result {
            ExecResult::Resting { oid } | ExecResult::Filled { oid, .. } => *oid,
            other => panic!("no oid in {other:?}"),
        }
    }

    #[test]
    fn alo_rests_or_is_rejected() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        let (result, fills) = paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 1),
            Some(&b),
            FEES,
            0,
        );
        assert!(matches!(result, ExecResult::Resting { .. }) && fills.is_empty());
        let (result, _) = paper.execute(
            &place(true, "2001", "1", Tif::Alo, false, 2),
            Some(&b),
            FEES,
            0,
        );
        assert!(
            matches!(
                result,
                ExecResult::Rejected {
                    kind: RejectKind::WouldCross,
                    ..
                }
            ),
            "{result:?}"
        );
        let (result, _) = paper.execute(
            &place(true, "2000", "0.001", Tif::Alo, false, 3),
            Some(&b),
            FEES,
            0,
        );
        assert!(matches!(
            result,
            ExecResult::Rejected {
                kind: RejectKind::MinNotional,
                ..
            }
        ));
        assert_eq!(paper.orders().count(), 1);
    }

    #[test]
    fn resting_order_waits_behind_the_queue() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 1),
            Some(&b),
            FEES,
            0,
        );

        // 3 ETH trade at our price: 5 were ahead of us, so nothing for us yet.
        assert!(paper
            .on_trades(&[trade("A", "2000", "3")], |_| FEES, 1)
            .is_empty());
        // Buyer-initiated prints never fill a resting buy.
        assert!(paper
            .on_trades(&[trade("B", "2001", "9")], |_| FEES, 1)
            .is_empty());
        // 2.4 more: the queue (2 left) is exhausted and 0.4 reaches us.
        let fills = paper.on_trades(&[trade("A", "2000", "2.4")], |_| FEES, 2);
        assert_eq!(fills.len(), 1);
        assert_eq!(
            (fills[0].sz, fills[0].px, fills[0].crossed),
            (d("0.4"), d("2000"), false)
        );
        let notional = 800.0;
        assert!((fills[0].fee.unwrap() - notional * (0.00015 + 0.0001)).abs() < 1e-9);
        assert!((fills[0].builder_fee.unwrap() - notional * 0.0001).abs() < 1e-9);
        // The rest fills on the next print at our price.
        let fills = paper.on_trades(&[trade("A", "2000", "5")], |_| FEES, 3);
        assert_eq!(fills[0].sz, d("0.6"));
        assert_eq!(paper.orders().count(), 0);
        assert_eq!(paper.position("ETH"), d("1"));
    }

    #[test]
    fn print_through_or_crossing_book_fills() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 1),
            Some(&b),
            FEES,
            0,
        );
        let fills = paper.on_trades(&[trade("A", "1999.5", "0.1")], |_| FEES, 1);
        assert_eq!(fills[0].sz, d("1"));
        assert_eq!(
            fills[0].px,
            d("2000"),
            "filled at our limit, not at the print"
        );

        paper.execute(
            &place(false, "2001", "1", Tif::Alo, false, 2),
            Some(&b),
            FEES,
            2,
        );
        assert!(paper
            .on_book(&book("2000.5", "5", "2001", "5"), FEES, 3)
            .is_empty());
        let fills = paper.on_book(&book("2001", "5", "2002", "5"), FEES, 4);
        assert_eq!((fills[0].sz, fills[0].is_buy), (d("1"), false));
        assert_eq!(paper.position("ETH"), d("0"));
        let position = &paper.positions()["ETH"];
        assert!(
            (position.realized_pnl - 1.0).abs() < 1e-9,
            "bought 2000, sold 2001"
        );
    }

    #[test]
    fn cancels_ahead_shorten_queue() {
        let mut paper = PaperExchange::new();
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 1),
            Some(&book("2000", "5", "2001", "5")),
            FEES,
            0,
        );
        // The level shrinks to 1 without trading: at most 1 can still be ahead of us.
        paper.on_book(&book("2000", "1", "2001", "5"), FEES, 1);
        let fills = paper.on_trades(&[trade("A", "2000", "1.5")], |_| FEES, 2);
        assert_eq!(fills[0].sz, d("0.5"));
    }

    #[test]
    fn ioc_sweeps_book_within_limit() {
        let mut paper = PaperExchange::new();
        let b = L2Book::from_wire(json!({
            "coin": "ETH", "time": 1,
            "levels": [[{"px":"2000","sz":"5","n":1}], [{"px":"2001","sz":"0.4","n":1},{"px":"2003","sz":"5","n":1}]]
        }))
        .unwrap();
        // Limit 2002: only the first level is reachable -> partial fill.
        let (result, fills) = paper.execute(
            &place(true, "2002", "1", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        assert_eq!(
            result,
            ExecResult::Filled {
                oid: oid_of(&result),
                total_sz: d("0.4"),
                avg_px: d("2001")
            }
        );
        assert!(fills[0].crossed);
        assert!((fills[0].fee.unwrap() - 800.4 * (0.00045 + 0.0001)).abs() < 1e-9);
        // Limit below the ask: nothing to match.
        let (result, _) = paper.execute(
            &place(true, "2000.5", "1", Tif::Ioc, false, 2),
            Some(&b),
            FEES,
            0,
        );
        assert!(matches!(
            result,
            ExecResult::Rejected {
                kind: RejectKind::NoLiquidity,
                ..
            }
        ));
    }

    #[test]
    fn reduce_only_never_opens_or_flips() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        let (result, _) = paper.execute(
            &place(false, "1990", "1", Tif::Ioc, true, 1),
            Some(&b),
            FEES,
            0,
        );
        assert!(
            matches!(result, ExecResult::Rejected { .. }),
            "flat: nothing to reduce"
        );
        paper.execute(
            &place(true, "2001", "0.3", Tif::Ioc, false, 2),
            Some(&b),
            FEES,
            0,
        );
        // Asked to sell 1, but only 0.3 is held.
        let (result, _) = paper.execute(
            &place(false, "1990", "1", Tif::Ioc, true, 3),
            Some(&b),
            FEES,
            0,
        );
        assert!(matches!(result, ExecResult::Filled { total_sz, .. } if total_sz == d("0.3")));
        assert_eq!(paper.position("ETH"), d("0"));
    }

    /// The recent prints a new trade subscription starts with happened before the order: they
    /// neither fill it nor eat its queue, while a print after it does (within the clock slack).
    #[test]
    fn earlier_prints_do_not_fill() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 1),
            Some(&b),
            FEES,
            100_000,
        );
        let at = |side: &str, px: &str, sz: &str, time: u64, tid: u64| Trade {
            coin: "ETH".into(),
            side: side.into(),
            px: d(px),
            sz: d(sz),
            time,
            tid,
            users: None,
        };
        // a minute old, through our price and at it: nothing
        assert!(paper
            .on_trades(
                &[
                    at("A", "1990", "3", 40_000, 1),
                    at("A", "2000", "9", 41_000, 2)
                ],
                |_| FEES,
                100_100
            )
            .is_empty());
        assert_eq!(
            paper.orders().next().unwrap().queue_ahead,
            d("5"),
            "the old print ate no queue"
        );
        // the exchange clock a second behind ours: still counts
        let fills = paper.on_trades(&[at("A", "1990", "0.1", 99_000, 3)], |_| FEES, 100_200);
        assert_eq!(fills.len(), 1);
        assert_eq!(fills[0].sz, d("1"));
    }

    /// Below $10 a reduce-only order is taken only when it closes the whole position, as on the
    /// exchange (live, a 25% close under $10 was refused and 100% went through).
    #[test]
    fn reduce_only_under_ten_dollars_must_close_everything() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2001", "0.01", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        let (result, _) = paper.execute(
            &place(false, "1990", "0.004", Tif::Ioc, true, 2),
            Some(&b),
            FEES,
            0,
        );
        assert!(
            matches!(
                result,
                ExecResult::Rejected {
                    kind: RejectKind::MinNotional,
                    ..
                }
            ),
            "{result:?}"
        );
        let (result, _) = paper.execute(
            &place(false, "1990", "0.006", Tif::Ioc, true, 3),
            Some(&b),
            FEES,
            0,
        );
        assert!(
            matches!(result, ExecResult::Filled { total_sz, .. } if total_sz == d("0.006")),
            "{result:?}"
        );
        // $8 left: a resting reduce-only order shrunk below the rest is refused, all of it is not
        let (result, _) = paper.execute(
            &place(false, "2002", "0.004", Tif::Alo, true, 4),
            Some(&b),
            FEES,
            0,
        );
        let oid = oid_of(&result);
        let modify = |sz: &str| ExecCmd::Modify {
            req_id: 5,
            coin: "ETH".into(),
            asset: 1,
            oid,
            is_buy: false,
            px: d("2002"),
            sz: d(sz),
            reduce_only: true,
            cloid: make_cloid(1, 0, 5),
        };
        let (result, _) = paper.execute(&modify("0.003"), Some(&b), FEES, 0);
        assert!(
            matches!(
                result,
                ExecResult::Rejected {
                    kind: RejectKind::MinNotional,
                    ..
                }
            ),
            "{result:?}"
        );
        paper.execute(
            &ExecCmd::Cancel {
                req_id: 6,
                coin: "ETH".into(),
                asset: 1,
                oid,
            },
            Some(&b),
            FEES,
            0,
        );
        let (result, _) = paper.execute(
            &place(false, "1990", "0.004", Tif::Ioc, true, 7),
            Some(&b),
            FEES,
            0,
        );
        assert!(
            matches!(result, ExecResult::Filled { total_sz, .. } if total_sz == d("0.004")),
            "{result:?}"
        );
        assert_eq!(paper.position("ETH"), d("0"));
    }

    #[test]
    fn stops_rest_then_close_on_cross() {
        let mut paper = PaperExchange::new();
        let stop = |seq: u64| ExecCmd::PlaceTrigger {
            req_id: seq,
            coin: "ETH".into(),
            asset: 1,
            is_buy: false,
            trigger_px: d("1990"),
            limit_px: d("1791"),
            sz: d("1"),
            tpsl: Tpsl::Sl,
            reduce_only: true,
            cloid: make_cloid(4, 7, seq),
        };
        let b = book("2000", "5", "2001", "5");
        let (result, _) = paper.execute(&stop(1), Some(&b), FEES, 0);
        assert!(
            matches!(result, ExecResult::Rejected { .. }),
            "reduce-only: nothing to protect yet"
        );
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 2),
            Some(&b),
            FEES,
            0,
        );
        assert!(matches!(
            paper.execute(&stop(3), Some(&b), FEES, 0).0,
            ExecResult::Resting { .. }
        ));
        assert_eq!(paper.triggers().count(), 1);
        assert!(
            paper
                .on_book(&book("1995", "5", "1996", "5"), FEES, 1)
                .is_empty(),
            "above the trigger: nothing happens"
        );
        let fills = paper.on_book(&book("1989", "5", "1990", "5"), FEES, 2);
        assert_eq!(
            fills.len(),
            1,
            "the mid crossed 1990: the stop fires as a market sell"
        );
        assert_eq!(
            (fills[0].px, fills[0].sz, fills[0].is_buy, fills[0].crossed),
            (d("1989"), d("1"), false, true)
        );
        assert_eq!(fills[0].cloid, Some(make_cloid(4, 7, 3)));
        assert_eq!(paper.position("ETH"), d("0"));
        assert_eq!(paper.triggers().count(), 0);

        // Cancel by client id.
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 4),
            Some(&b),
            FEES,
            3,
        );
        paper.execute(&stop(5), Some(&b), FEES, 3);
        let cancel = ExecCmd::CancelByCloid {
            req_id: 6,
            coin: "ETH".into(),
            asset: 1,
            cloid: make_cloid(4, 7, 5),
        };
        assert_eq!(
            paper.execute(&cancel, Some(&b), FEES, 4).0,
            ExecResult::Canceled
        );
        assert!(matches!(
            paper.execute(&cancel, Some(&b), FEES, 5).0,
            ExecResult::Rejected {
                kind: RejectKind::MissingOrder,
                ..
            }
        ));
    }

    #[test]
    fn gtc_takes_what_crosses_and_rests_rest() {
        let mut paper = PaperExchange::new();
        let b = L2Book::from_wire(json!({
            "coin": "ETH", "time": 1,
            "levels": [[{"px":"2000","sz":"5","n":1}], [{"px":"2001","sz":"0.4","n":1},{"px":"2003","sz":"5","n":1}]]
        }))
        .unwrap();
        // Below the ask: nothing crosses, so it simply rests (an IOC would be rejected).
        let (result, fills) = paper.execute(
            &place(true, "2000.5", "1", Tif::Gtc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        assert!(
            matches!(result, ExecResult::Resting { .. }) && fills.is_empty(),
            "{result:?}"
        );
        // Through the first ask level: 0.4 fills as a taker, 0.6 rests at 2002.
        let (result, fills) = paper.execute(
            &place(true, "2002", "1", Tif::Gtc, false, 2),
            Some(&b),
            FEES,
            0,
        );
        assert!(matches!(result, ExecResult::Resting { .. }));
        assert_eq!(
            (fills[0].sz, fills[0].px, fills[0].crossed),
            (d("0.4"), d("2001"), true)
        );
        let resting: Vec<_> = paper.orders().map(|o| (o.px, o.sz)).collect();
        assert!(resting.contains(&(d("2002"), d("0.6"))), "{resting:?}");
        // Entirely marketable: filled at once.
        let (result, fills) = paper.execute(
            &place(false, "2000", "2", Tif::Gtc, false, 3),
            Some(&b),
            FEES,
            0,
        );
        assert!(matches!(result, ExecResult::Filled { total_sz, .. } if total_sz == d("2")));
        assert_eq!(fills.len(), 1);
    }

    #[test]
    fn batches_answer_one_status_per_order() {
        use hl_engines::BatchOrder;
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        let order = |px: &str, seq: u64| BatchOrder {
            is_buy: true,
            px: d(px),
            sz: d("0.1"),
            tif: Tif::Alo,
            reduce_only: false,
            cloid: make_cloid(3, 0, seq),
        };
        let batch = ExecCmd::PlaceBatch {
            req_id: 1,
            coin: "ETH".into(),
            asset: 1,
            orders: vec![order("1999", 1), order("2001", 2), order("1998", 3)],
        };
        let (result, fills) = paper.execute(&batch, Some(&b), FEES, 0);
        assert!(fills.is_empty());
        let ExecResult::Batch(items) = result else {
            panic!("expected a batch result")
        };
        assert!(matches!(items[0], ExecResult::Resting { .. }));
        assert!(
            matches!(
                items[1],
                ExecResult::Rejected {
                    kind: RejectKind::WouldCross,
                    ..
                }
            ),
            "the crossing order alone is rejected"
        );
        assert!(matches!(items[2], ExecResult::Resting { .. }));
        assert_eq!(paper.orders().count(), 2);

        let (first, third) = (oid_of(&items[0]), oid_of(&items[2]));
        let cancels = ExecCmd::CancelBatch {
            req_id: 2,
            coin: "ETH".into(),
            cancels: vec![(1, first), (1, third), (1, 424242)],
        };
        let (result, _) = paper.execute(&cancels, Some(&b), FEES, 1);
        let ExecResult::Batch(items) = result else {
            panic!("expected a batch result")
        };
        assert_eq!(items[0], ExecResult::Canceled);
        assert_eq!(items[1], ExecResult::Canceled);
        assert!(matches!(
            items[2],
            ExecResult::Rejected {
                kind: RejectKind::MissingOrder,
                ..
            }
        ));
        assert_eq!(paper.orders().count(), 0);
    }

    #[test]
    fn modify_and_cancel_semantics() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        let (result, _) = paper.execute(
            &place(true, "1999", "1", Tif::Alo, false, 1),
            Some(&b),
            FEES,
            0,
        );
        let oid = oid_of(&result);
        let modify = ExecCmd::Modify {
            req_id: 2,
            coin: "ETH".into(),
            asset: 1,
            oid,
            is_buy: true,
            px: d("2000"),
            sz: d("0.8"),
            reduce_only: false,
            cloid: make_cloid(1, 0, 2),
        };
        let (result, _) = paper.execute(&modify, Some(&b), FEES, 1);
        let new_oid = oid_of(&result);
        assert_ne!(new_oid, oid, "a modify yields a new order id");
        let order = paper.orders().next().unwrap();
        assert_eq!((order.px, order.sz), (d("2000"), d("0.8")));

        // The old id is gone.
        let (result, _) = paper.execute(&modify, Some(&b), FEES, 2);
        assert!(matches!(
            result,
            ExecResult::Rejected {
                kind: RejectKind::MissingOrder,
                ..
            }
        ));
        let cancel = ExecCmd::Cancel {
            req_id: 3,
            coin: "ETH".into(),
            asset: 1,
            oid: new_oid,
        };
        assert_eq!(
            paper.execute(&cancel, Some(&b), FEES, 3).0,
            ExecResult::Canceled
        );
        assert!(matches!(
            paper.execute(&cancel, Some(&b), FEES, 4).0,
            ExecResult::Rejected {
                kind: RejectKind::MissingOrder,
                ..
            }
        ));
        assert_eq!(paper.orders().count(), 0);
    }

    /// The final statuses since the last call, as (client id, status, filled).
    fn finals(paper: &mut PaperExchange) -> Vec<(Cloid, &'static str, Decimal)> {
        paper
            .take_finals()
            .into_iter()
            .map(|f| (f.cloid, f.status, f.filled))
            .collect()
    }

    /// Every way a resting order ends gets one final status with what it filled, as Hyperliquid's
    /// order stream reports it: canceled after a partial fill, filled in full, replaced by a
    /// modify (the new order starts from nothing), canceled by client id. A cancel or a modify of
    /// an order that is gone ends nothing.
    #[test]
    fn resting_orders_end_with_final_status() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        let cloid = |seq| make_cloid(1, 0, seq);
        let first = oid_of(
            &paper
                .execute(
                    &place(true, "2000", "1", Tif::Alo, false, 1),
                    Some(&b),
                    FEES,
                    0,
                )
                .0,
        );
        assert!(finals(&mut paper).is_empty(), "resting: no final status");
        paper.on_trades(&[trade("A", "2000", "5.4")], |_| FEES, 1);
        paper.execute(
            &ExecCmd::Cancel {
                req_id: 2,
                coin: "ETH".into(),
                asset: 1,
                oid: first,
            },
            Some(&b),
            FEES,
            2,
        );
        assert_eq!(finals(&mut paper), vec![(cloid(1), "canceled", d("0.4"))]);
        // the same cancel again, and a modify of the gone order: nothing ends
        paper.execute(
            &ExecCmd::Cancel {
                req_id: 3,
                coin: "ETH".into(),
                asset: 1,
                oid: first,
            },
            Some(&b),
            FEES,
            3,
        );
        let modify = |oid, sz: &str, seq| ExecCmd::Modify {
            req_id: seq,
            coin: "ETH".into(),
            asset: 1,
            oid,
            is_buy: true,
            px: d("1999.5"),
            sz: d(sz),
            reduce_only: false,
            cloid: cloid(seq),
        };
        paper.execute(&modify(first, "1", 4), Some(&b), FEES, 4);
        assert!(finals(&mut paper).is_empty());

        // filled in full by the book crossing it
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 5),
            Some(&b),
            FEES,
            5,
        );
        paper.on_book(&book("1999", "5", "2000", "5"), FEES, 6);
        assert_eq!(finals(&mut paper), vec![(cloid(5), "filled", d("1"))]);

        // replaced by a modify after 0.3 filled; the replacement is a new order
        let resting = oid_of(
            &paper
                .execute(
                    &place(true, "2000", "1", Tif::Alo, false, 6),
                    Some(&b),
                    FEES,
                    7,
                )
                .0,
        );
        paper.on_trades(&[trade("A", "2000", "5.3")], |_| FEES, 8);
        let replaced = oid_of(
            &paper
                .execute(&modify(resting, "0.7", 7), Some(&b), FEES, 9)
                .0,
        );
        assert_eq!(finals(&mut paper), vec![(cloid(6), "canceled", d("0.3"))]);
        // canceled by client id
        let by_cloid = ExecCmd::CancelByCloid {
            req_id: 8,
            coin: "ETH".into(),
            asset: 1,
            cloid: cloid(7),
        };
        assert_eq!(
            paper.execute(&by_cloid, Some(&b), FEES, 10).0,
            ExecResult::Canceled
        );
        let last = paper.take_finals();
        assert_eq!(last.len(), 1);
        assert_eq!(
            (last[0].cloid, last[0].oid, last[0].status, last[0].filled),
            (cloid(7), replaced, "canceled", d("0"))
        );
    }

    /// Orders that never rest end at once: an IOC filled in full, an IOC filled in part (the rest
    /// is canceled), a GTC that crossed in full. Refused orders end with nothing filled; an order
    /// that never reached the exchange (no market data) ends nothing.
    #[test]
    fn immediate_and_refused_orders_get_a_final_status() {
        let mut paper = PaperExchange::new();
        let b = L2Book::from_wire(json!({
            "coin": "ETH", "time": 1,
            "levels": [[{"px":"2000","sz":"5","n":1}], [{"px":"2001","sz":"0.4","n":1},{"px":"2003","sz":"5","n":1}]]
        }))
        .unwrap();
        let cloid = |seq| make_cloid(1, 0, seq);
        paper.execute(
            &place(true, "2002", "0.3", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(true, "2002", "1", Tif::Ioc, false, 2),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(false, "2000", "2", Tif::Gtc, false, 3),
            Some(&b),
            FEES,
            0,
        );
        assert_eq!(
            finals(&mut paper),
            vec![
                (cloid(1), "filled", d("0.3")),
                (cloid(2), "canceled", d("0.4")),
                (cloid(3), "filled", d("2"))
            ]
        );
        paper.execute(
            &place(true, "2001", "1", Tif::Alo, false, 4),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(true, "2000", "0.001", Tif::Alo, false, 5),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(true, "1999", "1", Tif::Ioc, false, 6),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(false, "2010", "9", Tif::Alo, true, 7),
            Some(&b),
            FEES,
            0,
        );
        assert_eq!(
            finals(&mut paper),
            vec![
                (cloid(4), "badAloPxRejected", d("0")),
                (cloid(5), "minTradeNtlRejected", d("0")),
                (cloid(6), "iocCancelRejected", d("0")),
                (cloid(7), "rejected", d("0"))
            ]
        );
        let (result, _) =
            paper.execute(&place(true, "2000", "1", Tif::Alo, false, 8), None, FEES, 0);
        assert!(matches!(
            result,
            ExecResult::Rejected {
                kind: RejectKind::Blocked,
                ..
            }
        ));
        assert!(finals(&mut paper).is_empty(), "never got to the exchange");
    }

    /// A reduce-only remainder the exchange cancels, and the stops: canceled, fired and filled,
    /// fired without liquidity. Each gets its final status (a stop's says what its market order
    /// filled).
    #[test]
    fn exchange_removals_and_stops_get_a_final_status() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        paper.take_finals();
        paper.execute(
            &place(false, "2010", "1", Tif::Alo, true, 2),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(false, "1990", "0.6", Tif::Ioc, true, 3),
            Some(&b),
            FEES,
            1,
        );
        paper.on_trades(&[trade("B", "2011", "3")], |_| FEES, 2);
        assert_eq!(
            finals(&mut paper),
            vec![
                (make_cloid(1, 0, 3), "filled", d("0.6")),
                (make_cloid(1, 0, 2), "reduceOnlyCanceled", d("0.4"))
            ]
        );
        assert_eq!(paper.position("ETH"), d("0"));

        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 4),
            Some(&b),
            FEES,
            3,
        );
        paper.take_finals();
        let first = oid_of(&paper.execute(&stop(5), Some(&b), FEES, 3).0);
        paper.execute(
            &ExecCmd::Cancel {
                req_id: 6,
                coin: "ETH".into(),
                asset: 1,
                oid: first,
            },
            Some(&b),
            FEES,
            4,
        );
        assert_eq!(
            finals(&mut paper),
            vec![(make_cloid(4, 7, 5), "canceled", d("0"))]
        );
        paper.execute(&stop(7), Some(&b), FEES, 4);
        paper.on_book(&book("1989", "5", "1990", "5"), FEES, 5);
        let stops = finals(&mut paper);
        assert_eq!(stops, vec![(make_cloid(4, 7, 7), "filled", d("1"))]);
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 8),
            Some(&b),
            FEES,
            6,
        );
        paper.execute(&stop(9), Some(&b), FEES, 6);
        paper.take_finals();
        paper.on_book(&book("1700", "5", "1980", "5"), FEES, 7);
        assert_eq!(
            finals(&mut paper),
            vec![(make_cloid(4, 7, 9), "canceled", d("0"))]
        );
    }

    fn stop(seq: u64) -> ExecCmd {
        ExecCmd::PlaceTrigger {
            req_id: seq,
            coin: "ETH".into(),
            asset: 1,
            is_buy: false,
            trigger_px: d("1990"),
            limit_px: d("1791"),
            sz: d("1"),
            tpsl: Tpsl::Sl,
            reduce_only: true,
            cloid: make_cloid(4, 7, seq),
        }
    }

    /// A resting reduce-only order (a ladder take-profit, a reduce-only Smart Maker) never opens
    /// or flips a position: it fills what is left to reduce, the rest is canceled and its owner
    /// is told, as Hyperliquid's "reduceOnlyCanceled" would.
    #[test]
    fn resting_reduce_only_never_opens_or_flips() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(false, "2010", "1", Tif::Alo, true, 2),
            Some(&b),
            FEES,
            0,
        );
        // The long is closed by something else; the market then rallies through 2010.
        paper.execute(
            &place(false, "1990", "1", Tif::Ioc, true, 3),
            Some(&b),
            FEES,
            1,
        );
        assert!(paper
            .on_book(&book("2010", "5", "2011", "5"), FEES, 2)
            .is_empty());
        assert_eq!(paper.position("ETH"), d("0"));
        assert_eq!(paper.orders().count(), 0, "canceled");
        assert_eq!(paper.take_gone(), vec![make_cloid(1, 0, 2)]);
        // Partly closed elsewhere: a print through the order fills only what is left (0.4).
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 4),
            Some(&b),
            FEES,
            3,
        );
        paper.execute(
            &place(false, "2005", "1", Tif::Alo, true, 5),
            Some(&b),
            FEES,
            3,
        );
        paper.execute(
            &place(false, "1990", "0.6", Tif::Ioc, true, 6),
            Some(&b),
            FEES,
            4,
        );
        let fills = paper.on_trades(&[trade("B", "2006", "3")], |_| FEES, 5);
        assert_eq!(fills.iter().map(|f| f.sz).sum::<Decimal>(), d("0.4"));
        assert_eq!(paper.position("ETH"), d("0"));
        assert_eq!(
            paper.take_gone(),
            vec![make_cloid(1, 0, 5)],
            "the unfillable 0.6 is canceled"
        );
    }

    /// Two of our orders at the same price share a print: a print of 1 fills 1 between them.
    #[test]
    fn print_never_fills_more_than_its_size() {
        let mut paper = PaperExchange::new();
        let b = book("1999", "5", "2001", "5");
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 1),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 2),
            Some(&b),
            FEES,
            0,
        );
        let fills = paper.on_trades(&[trade("A", "2000", "1")], |_| FEES, 1);
        assert_eq!(fills.iter().map(|f| f.sz).sum::<Decimal>(), d("1"));
        assert_eq!(fills[0].oid, 1_000, "the older order first");
        // A print through the price still fills every order there in full.
        let fills = paper.on_trades(&[trade("A", "1999.5", "0.1")], |_| FEES, 2);
        assert_eq!(fills.iter().map(|f| f.sz).sum::<Decimal>(), d("1"));
    }

    /// What a marketable limit order leaves after its sweep rests behind the liquidity it took, so
    /// an unchanged book does not fill it again. Once the book is clear of its price a crossing
    /// fills it; a print through it fills it at any time.
    #[test]
    fn limit_remainder_not_refilled_by_taken_liquidity() {
        let mut paper = PaperExchange::new();
        let b = L2Book::from_wire(json!({
            "coin": "ETH", "time": 1,
            "levels": [[{"px":"2000","sz":"5","n":1}], [{"px":"2001","sz":"0.4","n":1},{"px":"2003","sz":"5","n":1}]]
        }))
        .unwrap();
        let (_, fills) = paper.execute(
            &place(true, "2002", "1", Tif::Gtc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        assert_eq!(fills[0].sz, d("0.4"));
        assert!(
            paper.on_book(&b, FEES, 1).is_empty(),
            "nobody offered the 0.6 at or below 2002"
        );
        assert!(
            paper
                .on_book(&book("2000", "5", "2003", "5"), FEES, 2)
                .is_empty(),
            "clear of 2002"
        );
        let fills = paper.on_book(&book("2000", "5", "2002", "5"), FEES, 3);
        assert_eq!(
            (fills[0].sz, fills[0].px, fills[0].crossed),
            (d("0.6"), d("2002"), false)
        );
        // A print through the remainder of another one fills it at once.
        paper.execute(
            &place(true, "2002", "1", Tif::Gtc, false, 2),
            Some(&b),
            FEES,
            4,
        );
        let fills = paper.on_trades(&[trade("A", "2001.5", "0.1")], |_| FEES, 5);
        assert_eq!(fills[0].sz, d("0.6"));
    }

    #[test]
    fn stop_canceled_by_order_id() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        let oid = oid_of(&paper.execute(&stop(2), Some(&b), FEES, 0).0);
        let cancel = ExecCmd::Cancel {
            req_id: 3,
            coin: "ETH".into(),
            asset: 1,
            oid,
        };
        assert_eq!(
            paper.execute(&cancel, Some(&b), FEES, 1).0,
            ExecResult::Canceled
        );
        assert_eq!(paper.triggers().count(), 0);
    }

    /// A stop-loss is an emergency close: the desk sends it without a builder code, so the fill
    /// of the fired stop pays the exchange's taker fee and nothing else - although the frame
    /// that fires it carries the market's schedule, builder fee included. A take-profit placed
    /// with the code pays it, as live.
    #[test]
    fn a_fired_stop_loss_pays_no_builder_fee() {
        let b = book("2000", "5", "2001", "5");
        let fired = book("1980", "5", "1981", "5");
        let open = |paper: &mut PaperExchange| {
            paper.execute(
                &place(true, "2001", "1", Tif::Ioc, false, 1),
                Some(&b),
                FEES,
                0,
            );
        };
        // as the desk places an emergency close: the schedule without the builder's part
        let bare = PaperFees {
            builder: 0.0,
            ..FEES
        };
        let mut paper = PaperExchange::new();
        open(&mut paper);
        paper.execute(&stop(2), Some(&b), bare, 0);
        assert_eq!(paper.triggers().next().unwrap().builder, 0.0);
        let fills = paper.on_book(&fired, FEES, 1);
        assert_eq!(fills.len(), 1, "the stop fired");
        assert_eq!((fills[0].px, fills[0].sz), (d("1980"), d("1")));
        assert_eq!(fills[0].builder_fee, None, "no builder fee on a stop-loss");
        assert!(
            (fills[0].fee.unwrap() - 1980.0 * FEES.taker).abs() < 1e-9,
            "the taker fee alone: {:?}",
            fills[0].fee
        );

        // a trigger placed with the builder code (a take-profit, a stop-entry) pays it
        let mut paper = PaperExchange::new();
        open(&mut paper);
        paper.execute(&stop(2), Some(&b), FEES, 0);
        let fills = paper.on_book(&fired, bare, 1);
        assert!((fills[0].builder_fee.unwrap() - 1980.0 * FEES.builder).abs() < 1e-9);
        assert!(
            (fills[0].fee.unwrap() - 1980.0 * (FEES.taker + FEES.builder)).abs() < 1e-9,
            "{:?}",
            fills[0].fee
        );
    }

    /// A fired stop whose market order finds nothing within its limit is canceled (as on
    /// Hyperliquid) and reported, so its owner knows the position is unprotected.
    #[test]
    fn fired_stop_without_liquidity_reported_gone() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(&stop(2), Some(&b), FEES, 0);
        // Gap down: the mid (1840) is through the trigger, the only bid (1700) below the limit.
        assert!(paper
            .on_book(&book("1700", "5", "1980", "5"), FEES, 1)
            .is_empty());
        assert_eq!(paper.position("ETH"), d("1"));
        assert_eq!(paper.triggers().count(), 0);
        assert_eq!(paper.take_gone(), vec![make_cloid(4, 7, 2)]);
        assert!(paper.take_gone().is_empty(), "reported once");
    }

    /// Zero or negative sizes and prices are refused, for reduce-only orders, modifies and stops
    /// as well; and a modify below $10 like a new order.
    #[test]
    fn non_positive_sizes_and_prices_refused() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        for (px, sz) in [("2010", "0"), ("2010", "-0.5"), ("0", "0.5"), ("-1", "0.5")] {
            for tif in [Tif::Alo, Tif::Gtc, Tif::Ioc] {
                let (result, fills) =
                    paper.execute(&place(false, px, sz, tif, true, 2), Some(&b), FEES, 0);
                assert!(
                    matches!(result, ExecResult::Rejected { .. }) && fills.is_empty(),
                    "{px} x {sz} {tif:?}: {result:?}"
                );
            }
        }
        let resting = oid_of(
            &paper
                .execute(
                    &place(true, "1999", "1", Tif::Alo, false, 3),
                    Some(&b),
                    FEES,
                    0,
                )
                .0,
        );
        let modify = |sz: &str| ExecCmd::Modify {
            req_id: 4,
            coin: "ETH".into(),
            asset: 1,
            oid: resting,
            is_buy: true,
            px: d("1999"),
            sz: d(sz),
            reduce_only: false,
            cloid: make_cloid(1, 0, 4),
        };
        for sz in ["0", "-1", "0.001"] {
            assert!(
                matches!(
                    paper.execute(&modify(sz), Some(&b), FEES, 1).0,
                    ExecResult::Rejected { .. }
                ),
                "modify to {sz}"
            );
        }
        let bad_stop = ExecCmd::PlaceTrigger {
            req_id: 5,
            coin: "ETH".into(),
            asset: 1,
            is_buy: false,
            trigger_px: d("1990"),
            limit_px: d("1791"),
            sz: d("0"),
            tpsl: Tpsl::Sl,
            reduce_only: true,
            cloid: make_cloid(4, 7, 5),
        };
        assert!(matches!(
            paper.execute(&bad_stop, Some(&b), FEES, 1).0,
            ExecResult::Rejected { .. }
        ));
        assert_eq!((paper.orders().count(), paper.triggers().count()), (1, 0));
        assert_eq!(paper.position("ETH"), d("1"));
    }

    /// Two of our buys behind the same displayed queue (5): a print of 6 clears the queue and
    /// leaves 1, which the older order takes; the younger one stands behind it.
    #[test]
    fn print_fills_only_what_is_left_after_queue() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 1),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(true, "2000", "1", Tif::Alo, false, 2),
            Some(&b),
            FEES,
            0,
        );
        let fills = paper.on_trades(&[trade("A", "2000", "6")], |_| FEES, 1);
        assert_eq!(
            fills.iter().map(|f| (f.oid, f.sz)).collect::<Vec<_>>(),
            vec![(1_000, d("1"))]
        );
        // The next print reaches the younger one (its queue is gone too).
        let fills = paper.on_trades(&[trade("A", "2000", "0.5")], |_| FEES, 2);
        assert_eq!(
            fills.iter().map(|f| (f.oid, f.sz)).collect::<Vec<_>>(),
            vec![(1_001, d("0.5"))]
        );
    }

    /// A reduce-only order that can fill less than the print offers (its position shrank) leaves
    /// the rest of the print to the next order at that price.
    #[test]
    fn capped_reduce_only_fill_leaves_rest_of_print() {
        let mut paper = PaperExchange::new();
        let b = book("2000", "5", "2001", "5");
        paper.execute(
            &place(true, "2001", "1", Tif::Ioc, false, 1),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(false, "2010", "1", Tif::Alo, true, 2),
            Some(&b),
            FEES,
            0,
        );
        paper.execute(
            &place(false, "2010", "1", Tif::Alo, false, 3),
            Some(&b),
            FEES,
            0,
        );
        // The long shrinks to 0.3 elsewhere; then buyers lift 1 at 2010.
        paper.execute(
            &place(false, "1990", "0.7", Tif::Ioc, true, 4),
            Some(&b),
            FEES,
            1,
        );
        let fills = paper.on_trades(&[trade("B", "2010", "1")], |_| FEES, 2);
        assert_eq!(
            fills.iter().map(|f| f.sz).collect::<Vec<_>>(),
            vec![d("0.3"), d("0.7")]
        );
        assert_eq!(
            paper.take_gone(),
            vec![make_cloid(1, 0, 2)],
            "the reduce-only remainder is canceled"
        );
    }

    fn spot_book(bid: &str, ask: &str) -> L2Book {
        L2Book::from_wire(json!({
            "coin": "@107", "time": 1,
            "levels": [[{"px": bid, "sz": "500", "n": 1}], [{"px": ask, "sz": "500", "n": 1}]]
        }))
        .unwrap()
    }

    fn spot_order(is_buy: bool, px: &str, sz: &str, tif: Tif, seq: u64) -> ExecCmd {
        ExecCmd::Place {
            req_id: seq,
            coin: "@107".into(),
            asset: 10_107,
            is_buy,
            px: d(px),
            sz: d(sz),
            tif,
            reduce_only: false,
            cloid: make_cloid(2, 0, seq),
        }
    }

    #[test]
    fn spot_buy_pays_its_fee_in_the_token() {
        let mut paper = PaperExchange::new();
        let b = spot_book("60.50", "60.52");
        let (result, fills) = paper.execute(
            &spot_order(true, "60.60", "10", Tif::Ioc, 1),
            Some(&b),
            SPOT,
            0,
        );
        assert!(matches!(result, ExecResult::Filled { total_sz, .. } if total_sz == d("10")));
        // 10 bought at 60.52 as a taker: 0.007 HYPE of fee, no builder fee on a spot buy
        assert_eq!(fills[0].fee_base, Some(d("0.007")));
        assert_eq!(fills[0].builder_fee, None);
        assert!((fills[0].fee.unwrap() - 0.007 * 60.52).abs() < 1e-9);
        assert_eq!(
            paper.spot_token("@107"),
            SpotBalance {
                total: d("9.993"),
                hold: d("0")
            }
        );
        assert_eq!(paper.spot_usdc().total, d("10000") - d("605.2"));
        assert_eq!(
            paper.position("@107"),
            d("0"),
            "spot is a balance, not a position"
        );
        assert!(paper.positions().is_empty());
    }

    #[test]
    fn spot_sell_never_goes_short() {
        let mut paper = PaperExchange::new();
        let b = spot_book("60.50", "60.52");
        let (result, _) = paper.execute(
            &spot_order(false, "60.40", "1", Tif::Ioc, 1),
            Some(&b),
            SPOT,
            0,
        );
        assert!(
            matches!(result, ExecResult::Rejected { .. }),
            "nothing to sell: {result:?}"
        );
        paper.execute(
            &spot_order(true, "60.60", "10", Tif::Ioc, 2),
            Some(&b),
            SPOT,
            0,
        );
        let (result, _) = paper.execute(
            &spot_order(false, "60.40", "10", Tif::Ioc, 3),
            Some(&b),
            SPOT,
            0,
        );
        assert!(
            matches!(result, ExecResult::Rejected { .. }),
            "the fee left 9.993: {result:?}"
        );
        let usdc = paper.spot_usdc().total;
        let (result, fills) = paper.execute(
            &spot_order(false, "60.40", "9.99", Tif::Ioc, 4),
            Some(&b),
            SPOT,
            0,
        );
        assert!(matches!(result, ExecResult::Filled { .. }), "{result:?}");
        // a sell pays the taker and the builder fee in USDC
        let notional = 9.99 * 60.50;
        assert!((fills[0].fee.unwrap() - notional * (0.0007 + 0.0001)).abs() < 1e-9);
        assert!((fills[0].builder_fee.unwrap() - notional * 0.0001).abs() < 1e-9);
        assert_eq!(fills[0].fee_base, None);
        assert!(
            (to_f64(paper.spot_usdc().total - usdc) - (notional - fills[0].fee.unwrap())).abs()
                < 1e-6
        );
        assert_eq!(paper.spot_token("@107").total, d("0.003"));
    }

    #[test]
    fn resting_spot_orders_hold_the_wallet() {
        let mut paper = PaperExchange::new();
        let b = spot_book("60.50", "60.52");
        // 160 at 60 holds 9,600 of the 10,000 USDC: a second 10 at 60 no longer fits
        let first = oid_of(
            &paper
                .execute(
                    &spot_order(true, "60", "160", Tif::Alo, 1),
                    Some(&b),
                    SPOT,
                    0,
                )
                .0,
        );
        assert_eq!(paper.spot_usdc().hold, d("9600"));
        let (result, _) = paper.execute(
            &spot_order(true, "60", "10", Tif::Alo, 2),
            Some(&b),
            SPOT,
            0,
        );
        assert!(matches!(result, ExecResult::Rejected { .. }), "{result:?}");
        // a modify frees the order's own hold first
        let modify = |px: &str, sz: &str| ExecCmd::Modify {
            req_id: 3,
            coin: "@107".into(),
            asset: 10_107,
            oid: first,
            is_buy: true,
            px: d(px),
            sz: d(sz),
            reduce_only: false,
            cloid: make_cloid(2, 0, 3),
        };
        assert!(
            matches!(
                paper.execute(&modify("60.1", "167"), Some(&b), SPOT, 1).0,
                ExecResult::Rejected { .. }
            ),
            "10,036.7 USDC"
        );
        assert!(
            matches!(
                paper.execute(&modify("60.1", "166"), Some(&b), SPOT, 1).0,
                ExecResult::Resting { .. }
            ),
            "9,976.6 of 10,000"
        );
        paper.on_trades(
            &[Trade {
                coin: "@107".into(),
                side: "A".into(),
                px: d("60"),
                sz: d("900"),
                time: 1,
                tid: 1,
                users: None,
            }],
            |_| SPOT,
            2,
        );
        assert_eq!(paper.spot_usdc().hold, d("0"), "filled: nothing held");
        // a resting sell holds its tokens
        let total = paper.spot_token("@107").total;
        assert_eq!(
            total,
            d("166") - d("0.0664"),
            "a maker buy pays 4 bps in the token"
        );
        paper.execute(
            &spot_order(false, "61", "100", Tif::Alo, 4),
            Some(&b),
            SPOT,
            3,
        );
        assert_eq!(paper.spot_token("@107").available(), total - d("100"));
        let (result, _) = paper.execute(
            &spot_order(false, "61.5", "70", Tif::Alo, 5),
            Some(&b),
            SPOT,
            3,
        );
        assert!(
            matches!(result, ExecResult::Rejected { .. }),
            "only 65.93 is free"
        );
        assert_eq!(paper.spot_tokens().len(), 1);
    }

    #[test]
    fn spot_refuses_reduce_only_and_stops() {
        let mut paper = PaperExchange::new();
        let b = spot_book("60.50", "60.52");
        paper.execute(
            &spot_order(true, "60.60", "10", Tif::Ioc, 1),
            Some(&b),
            SPOT,
            0,
        );
        let reduce = ExecCmd::Place {
            req_id: 2,
            coin: "@107".into(),
            asset: 10_107,
            is_buy: false,
            px: d("60.4"),
            sz: d("5"),
            tif: Tif::Ioc,
            reduce_only: true,
            cloid: make_cloid(2, 0, 2),
        };
        assert!(matches!(
            paper.execute(&reduce, Some(&b), SPOT, 0).0,
            ExecResult::Rejected { .. }
        ));
        let stop = ExecCmd::PlaceTrigger {
            req_id: 3,
            coin: "@107".into(),
            asset: 10_107,
            is_buy: false,
            trigger_px: d("59"),
            limit_px: d("50"),
            sz: d("5"),
            tpsl: Tpsl::Sl,
            reduce_only: true,
            cloid: make_cloid(4, 1, 3),
        };
        assert!(matches!(
            paper.execute(&stop, Some(&b), SPOT, 0).0,
            ExecResult::Rejected { .. }
        ));
        assert_eq!(paper.triggers().count(), 0);
    }
}

#[cfg(test)]
#[path = "paper_fuzz_tests.rs"]
mod fuzz_tests;

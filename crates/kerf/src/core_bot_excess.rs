// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a closed position leaves over the limits of its bot. An order that turns a position round has the room of that
//! position when it is sent: at a limit of 5 a bot that is short 5 may bid for 10. When something else closes the
//! position (a stop, a reduce-only order, an exit), the order goes on resting for the whole of its size, and its fill
//! would take the bot to twice its limit.
//!
//! Such an order is not refused: a bot that turns its position round with a resting order works so. The desk takes off
//! what the close left over the limit, with every trade of the bot that closes: whole orders on that side, the farthest
//! from the price first, of two at one price the younger. An intent is ended when the orders of the bot itself are not
//! enough. A stop of the position the bot still has goes last, when nothing else can: one that is not reduce-only counts
//! on its side like any order that opens. `kerfEvents` says which orders went and why.
//!
//! Only what the close added is taken off. A limit a person made smaller, or a price that moved, binds what the bot
//! sends from there on and takes nothing off, as before.

use super::*;

/// The look is paced: while something is over, the list of resting orders is read each time.
const LOOK_EVERY_MS: u64 = 100;

#[derive(Default)]
pub(crate) struct Excess {
    looked_ms: u64,
    /// (bot, market) -> the bot's position before the first trade that closed a part of it since the last look, and the
    /// most its orders could buy and sell then
    closed: HashMap<(u32, String), (Decimal, Decimal, Decimal)>,
    /// (bot, market, side) -> how far that side could go before the close: as far as that it may still go
    over: HashMap<(u32, String, bool), Decimal>,
    /// the sides where the intents of the bot are what is left over
    works: HashSet<(u32, String, bool)>,
    /// orders the bot was told are taken off, while they rest: a cancel that is refused goes again, the news does not
    told: HashSet<u64>,
}

impl Excess {
    /// Why an intent of a bot on this side of a market ends.
    pub(super) fn ends_a_work(&self, bot: u32, coin: &str, is_buy: bool) -> bool {
        !self.works.is_empty() && self.works.contains(&(bot, coin.to_string(), is_buy))
    }

    #[cfg(test)]
    pub(super) fn waits(&self) -> bool {
        !(self.closed.is_empty() && self.over.is_empty())
    }
}

/// How far the orders of one side can take a position of `v`.
fn reach(is_buy: bool, v: Decimal, buys: Decimal, sells: Decimal) -> Decimal {
    if is_buy {
        v + buys
    } else {
        sells - v
    }
}

/// The room a position of `v` gives to an order of this side that turns it round.
fn room(is_buy: bool, v: Decimal) -> Decimal {
    (if is_buy { -v } else { v }).max(Decimal::ZERO)
}

impl Core {
    /// A trade is about to close a part of the bot's position.
    pub(super) fn bot_excess_closing(&mut self, bot: u32, coin: &str) {
        let v = self.bot_v(bot, coin);
        let (buys, sells) = self.bots.wall.working(bot, coin);
        let key = (bot, coin.to_string());
        let closed = &mut self.bots.excess.closed;
        closed.entry(key).or_insert((v, buys, sells));
    }

    pub(super) fn bot_excess_tick(&mut self, now: u64) {
        if now.saturating_sub(self.bots.excess.looked_ms) < LOOK_EVERY_MS {
            return;
        }
        self.bot_excess_look(now);
    }

    /// What the closes since the last look left over the limits is taken off, and what is still over.
    pub(super) fn bot_excess_look(&mut self, now: u64) {
        let kept = &self.bots.excess;
        if (kept.closed.is_empty() && kept.over.is_empty()) || !self.bot_ready() {
            return;
        }
        self.bots.excess.looked_ms = now;
        // (after a start the ledger does not hold the orders that rest yet)
        self.bot_wall_look(now);
        for ((bot, coin), (was, buys0, sells0)) in std::mem::take(&mut self.bots.excess.closed) {
            let v = self.bot_v(bot, &coin);
            let (buys, sells) = self.bots.wall.working(bot, &coin);
            for is_buy in [true, false] {
                let closed = room(is_buy, was) - room(is_buy, v);
                let reaches = reach(is_buy, v, buys, sells);
                // an order that turned the position round itself is as much smaller as the position is
                let before = reach(is_buy, was, buys0, sells0).max(reaches - closed);
                if closed > Decimal::ZERO && reaches > before {
                    let over = &mut self.bots.excess.over;
                    over.entry((bot, coin.clone(), is_buy)).or_insert(before);
                }
            }
        }
        let mut told = std::mem::take(&mut self.bots.excess.told);
        told.retain(|oid| self.oid_rests(*oid));
        self.bots.excess.told = told;
        let over: Vec<_> = self.bots.excess.over.clone().into_iter().collect();
        for ((bot, coin, is_buy), before) in over {
            if !self.bot_excess_off(bot, &coin, is_buy, before, now) {
                let key = (bot, coin, is_buy);
                self.bots.excess.over.remove(&key);
                self.bots.excess.works.remove(&key);
            }
        }
    }

    /// Takes off what is over on this side. False: nothing is over.
    fn bot_excess_off(
        &mut self,
        bot: u32,
        coin: &str,
        is_buy: bool,
        before: Decimal,
        now: u64,
    ) -> bool {
        let (buys, sells) = self.bots.wall.working(bot, coin);
        let reaches = reach(is_buy, self.bot_v(bot, coin), buys, sells);
        if reaches <= before {
            return false;
        }
        let Some(grant) = self.bot_grant_here(bot) else {
            return false;
        };
        let (position, total) = (grant.limits.max_position_usd, grant.limits.max_total_usd);
        if position <= 0.0 && total <= 0.0 {
            return false;
        }
        let mark = self.bot_mark(coin);
        let others = match total > 0.0 {
            true => self.bot_others_usd(bot, coin).ok(),
            false => Some(0.0),
        };
        let (Some(others), true) = (others, mark > 0.0) else {
            return true; // no price to count by yet
        };
        let mut most = f64::INFINITY;
        if position > 0.0 {
            most = position;
        }
        if total > 0.0 {
            most = most.min((total - others).max(0.0));
        }
        let over = to_f64(reaches) * mark - most;
        if over <= 1e-6 {
            return false;
        }
        let over = px::from_f64(over / mark).min(reaches - before);
        // an exit takes off every order of the bot on its markets itself
        let mut exits = self.bots.exits.values();
        if exits.any(|e| {
            let mut named = e.coins.iter();
            e.bot == bot && (e.coins.is_empty() || named.any(|c| crate::bots::same_market(c, coin)))
        }) {
            return true;
        }
        let size = |o: &OrderView| o.sz.parse::<Decimal>().unwrap_or_default();
        let (going, mut rest): (Vec<OrderView>, Vec<OrderView>) = self
            .bot_exit_orders(bot, &[coin.to_string()])
            .into_iter()
            .filter(|o| o.coin == coin && o.is_buy == is_buy && !o.reduce_only)
            .filter(|o| !o.cloid.is_some_and(|c| self.bots.works.holds(&c)))
            .partition(|o| self.bot_cancel_waits(o.oid) || self.bot_taking_off(o.oid, now));
        let mut over = over - going.iter().map(size).sum::<Decimal>();
        if over <= Decimal::ZERO {
            return true;
        }
        let far = |o: &OrderView| {
            let at = o.trigger_px.as_ref().unwrap_or(&o.px).parse::<f64>();
            (at.unwrap_or(mark) - mark).abs()
        };
        let v = self.bot_v(bot, coin);
        let held = if is_buy {
            v < Decimal::ZERO
        } else {
            v > Decimal::ZERO
        };
        let stop = |o: &OrderView| held && o.tpsl.as_deref() == Some("sl");
        rest.sort_by(|a, b| {
            let first = stop(a).cmp(&stop(b)).then(far(b).total_cmp(&far(a)));
            first.then(b.oid.cmp(&a.oid))
        });
        // what may still go without the stop: an intent that ends, an order on its way that comes to rest
        let others = self.bots.wall.on_its_way(bot, coin, is_buy, |_| false);
        let mut off = Vec::new();
        for order in &rest {
            if over <= Decimal::ZERO || stop(order) && over <= others {
                break;
            }
            over -= size(order);
            if self.bots.excess.told.insert(order.oid) {
                off.push(self.bot_order_json(order));
            }
            self.bot_order_off(order, now);
        }
        // (an order on its way is looked at again when it rests)
        let reserve = |cloid: &Cloid| self.bots.works.reserves(cloid);
        let coming = self.bots.wall.on_its_way(bot, coin, is_buy, reserve);
        if over > coming {
            let key = (bot, coin.to_string(), is_buy);
            self.bots.excess.works.insert(key);
            self.bots.works.look_now();
        }
        if off.is_empty() {
            return true;
        }
        let side = if is_buy { "buy" } else { "sell" };
        tracing::info!(
            "bot {}: {} order(s) to {side} on {coin} are taken off: the position they would have turned round is closed, and they were over the limit without it",
            self.bot_name(bot),
            off.len()
        );
        let why = format!("the position of this bot that these orders to {side} would have turned round was closed by something else: with all of them filled the bot would hold more than its limit");
        self.bot_event(
            bot,
            &json!({ "event": "taken_off", "why": why, "closes": false, "coin": coin, "orders": off }),
        );
        true
    }
}

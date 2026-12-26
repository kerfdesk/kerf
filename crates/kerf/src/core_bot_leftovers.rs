// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot leaves resting when its position is gone: a stop, a target, the stop or target of an entry sent with them,
//! an order of an intent that only closes. The exchange counts an order that only reduces from the position of the
//! account, not from the bot's part of it: beside what a person holds on the same market it would trade the person's.
//!
//! So when a bot's account of a market is at zero and none of its orders can open there, the desk takes off what it
//! has resting there and says so in `kerfEvents` (`{"event":"leftovers"}`). They stay while an order of the bot that
//! opens rests, is on its way, waits for a book or is in doubt (its stop is the stop of what that order may open), while
//! an exit of the bot is at work, and for [`UNSURE_MS`] while the position of the account does not add up with the bot's
//! books (a fill of the bot may be on its way: its stop is not taken from under it). Nobody else's order is touched.
//!
//! A removed bot leaves its position with the stops of it, both the account's from then on. When the person has closed
//! that position the stops go as well: they would close what is opened on the market next.

use super::*;

/// The look is paced: the list of resting orders is read each time.
const LOOK_EVERY_MS: u64 = 100;
/// What still rests this long after its cancel went out is canceled again; an order of an engine that was told to stop
/// is the engine's to take off for this long.
const AGAIN_MS: u64 = 1_000;
/// A cancel with no answer for this long is not waited for.
const UNANSWERED_MS: u64 = 30_000;
/// While the position of the account is not the bot's books and what is outside of them, a fill may be on its way. What
/// does not add up for this long is somebody else's, as in the bot's account (`DRIFT_MS` there).
const UNSURE_MS: u64 = 10_000;

/// A market where nothing is left for the closing orders of a bot.
#[derive(Clone, Copy)]
struct Since {
    /// since when
    seen: u64,
    /// when its engines were first and last told to stop
    stopped: Option<(u64, u64)>,
}

#[derive(Default)]
pub(crate) struct Leftovers {
    looked_ms: u64,
    since: HashMap<(u32, String), Since>,
    /// order id -> when its cancel last went out
    sent: HashMap<u64, u64>,
    /// the orders the bot was told of
    told: HashSet<u64>,
    /// the cancels with no answer yet: request -> (order id, when it went out)
    flying: HashMap<u64, (u64, u64)>,
}

impl Core {
    /// Whether any order of a bot that only reduces rests, or an engine of a bot that only closes is at work: the cheap
    /// question before the look.
    pub(super) fn bot_closing_rests(&self) -> bool {
        let of_a_bot = |cloid: Option<Cloid>| cloid.is_some_and(|c| self.bot_owner(&c).is_some());
        let resting = match self.exec_mode {
            ExecMode::Live => self
                .live_orders
                .values()
                .any(|o| o.reduce_only && of_a_bot(o.cloid)),
            ExecMode::Paper => {
                let orders = &self.paper;
                orders
                    .orders()
                    .any(|o| o.reduce_only && of_a_bot(Some(o.cloid)))
                    || orders
                        .triggers()
                        .any(|t| t.reduce_only && of_a_bot(Some(t.cloid)))
            }
        };
        resting || !self.bot_works_closing().is_empty()
    }

    /// Whether nothing of the bot's own is left on this market for an order that only closes, and nothing of the bot
    /// can open there.
    fn bot_left_nothing(&self, bot: u32, coin: &str, resting: &[OrderView]) -> bool {
        // the desk keeps an account of the bot there, and it is at zero: its fills, and the answers whose fills are
        // still to come
        if !self.is_perp(coin) || self.bots.accounts.book.row(bot, coin).is_none() {
            return false;
        }
        if !self.bot_ledger(bot, coin).is_zero() && !self.bot_gone_and_closed(bot, coin) {
            return false;
        }
        // an order of the bot that opens: in the limits' ledger from the moment it leaves (on its way, resting, its
        // answer lost), on the book, waiting for a book, an intent at work
        let wall = &self.bots.wall;
        if !wall.opening(bot, coin, true).is_zero() || !wall.opening(bot, coin, false).is_zero() {
            return false;
        }
        let mine = |o: &&OrderView| {
            o.coin == coin && o.cloid.and_then(|c| self.bot_owner(&c)) == Some(bot)
        };
        if resting.iter().filter(mine).any(|o| !o.reduce_only) {
            return false;
        }
        // an action that waits for a book is in no ledger yet
        if self.bots.opens_in_flight(bot, coin) || self.bots.parked_of(bot) > 0 {
            return false;
        }
        if self.bot_doubt_opens(bot, coin) {
            return false;
        }
        let here = [coin.to_string()];
        if self.bot_works_open(bot, &here, true) {
            return false;
        }
        // an exit of the bot takes off what it was asked to; what it leaves is looked at when it has ended
        let named = |coins: &[String]| {
            coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin))
        };
        let mut exits = self.bots.exits.values();
        !exits.any(|e| e.bot == bot && named(&e.coins))
    }

    /// Once in [`LOOK_EVERY_MS`]: the markets where a bot has something resting that only closes and nothing left to
    /// close.
    pub(super) fn bot_leftovers_tick(&mut self, now: u64) {
        if now.saturating_sub(self.bots.leftovers.looked_ms) < LOOK_EVERY_MS {
            return;
        }
        self.bots.leftovers.looked_ms = now;
        self.bot_leftovers_look(now);
    }

    pub(super) fn bot_leftovers_look(&mut self, now: u64) {
        // a cancel nobody answered is not counted as on its way for ever
        let late: Vec<u64> = self
            .bots
            .leftovers
            .flying
            .iter()
            .filter(|(_, (_, sent))| now.saturating_sub(*sent) >= UNANSWERED_MS)
            .map(|(req_id, _)| *req_id)
            .collect();
        for req_id in late {
            self.bots.leftovers.flying.remove(&req_id);
            self.bot_wait_drop(req_id);
        }
        if !self.bot_ready() || !self.bot_closing_rests() {
            let kept = &mut self.bots.leftovers;
            kept.since.clear();
            kept.sent.clear();
            kept.told.clear();
            return;
        }
        let resting = self.orders_view();
        let mut markets: Vec<(u32, String)> = resting
            .iter()
            .filter(|o| o.reduce_only)
            .filter_map(|o| Some((self.bot_owner(&o.cloid?)?, o.coin.clone())))
            .chain(self.bot_works_closing())
            .collect();
        markets.sort();
        markets.dedup();
        markets.retain(|(bot, coin)| self.bot_left_nothing(*bot, coin, &resting));
        let shown: HashSet<u64> = resting.iter().map(|o| o.oid).collect();
        let kept = &mut self.bots.leftovers;
        kept.since.retain(|key, _| markets.contains(key));
        kept.sent.retain(|oid, _| shown.contains(oid));
        kept.told.retain(|oid| shown.contains(oid));
        for (bot, coin) in markets {
            self.bot_leftovers_take_off(bot, &coin, &resting, now);
        }
    }

    /// Whether the account's position says enough to take the bot's closing orders off a market, first seen as left behind
    /// at `seen`.
    pub(super) fn bot_leftovers_sure(&self, bot: u32, coin: &str, seen: u64, now: u64) -> bool {
        match self.bot_position_adds_up(bot, coin) {
            Some(true) => true,
            // At once in PAPER: the next position there may be opened within the time below. In LIVE a second read, asked
            // for after the first that lacked the position, has to lack it as well: one that is behind would take the
            // stop off a position that is still there.
            Some(false) if self.bot_gone_and_closed(bot, coin) => {
                self.bot_known_position(coin, seen).is_some()
            }
            Some(false) => now.saturating_sub(seen) >= UNSURE_MS,
            None => false,
        }
    }

    fn bot_leftovers_take_off(&mut self, bot: u32, coin: &str, resting: &[OrderView], now: u64) {
        let key = (bot, coin.to_string());
        let fresh = Since {
            seen: now,
            stopped: None,
        };
        let at = *self
            .bots
            .leftovers
            .since
            .entry(key.clone())
            .or_insert(fresh);
        if !self.bot_leftovers_sure(bot, coin, at.seen, now) {
            return;
        }
        let here = [coin.to_string()];
        // the engines first: one that goes on would put its order back
        let first = match at.stopped {
            Some((first, last)) if now.saturating_sub(last) < AGAIN_MS => first,
            stopped => {
                let first = stopped.map_or(now, |(first, _)| first);
                let told = Since {
                    stopped: Some((first, now)),
                    ..at
                };
                self.bots.leftovers.since.insert(key, told);
                self.bot_works_stop(bot, &here, false, now);
                // an order that only closes whose answer was lost is taken off when it turns out to rest
                self.bot_doubts_take_off(Some(bot), &here, false);
                first
            }
        };
        let mine: Vec<&OrderView> = resting
            .iter()
            .filter(|o| o.reduce_only && o.coin == coin)
            .filter(|o| o.cloid.and_then(|c| self.bot_owner(&c)) == Some(bot))
            .collect();
        let mut news = Vec::new();
        for order in mine {
            if self.bots.leftovers.told.insert(order.oid) {
                news.push(self.bot_order_json(order));
            }
            let kept = &self.bots.leftovers;
            let waits = kept.flying.values().any(|(oid, _)| *oid == order.oid)
                || kept
                    .sent
                    .get(&order.oid)
                    .is_some_and(|t| now.saturating_sub(*t) < AGAIN_MS);
            // an engine told to stop cancels its own order: the desk's cancel beside it would be refused
            let engines = order.cloid.is_some_and(|c| self.bots.works.holds(&c))
                && now.saturating_sub(first) < AGAIN_MS;
            if waits || engines {
                continue;
            }
            let Some(asset) = self.universe.get(&order.coin).map(|m| m.asset_id) else {
                continue;
            };
            let req_id = self.bot_cancel_leftover(order, asset);
            let kept = &mut self.bots.leftovers;
            kept.sent.insert(order.oid, now);
            kept.flying.insert(req_id, (order.oid, now));
        }
        if news.is_empty() {
            return;
        }
        news.sort_by_key(|o| o["oid"].as_u64());
        tracing::info!(
            "bot {}: {} order(s) on {coin} that only close are taken off: the bot holds nothing there",
            self.bot_name(bot),
            news.len()
        );
        self.bot_event(
            bot,
            &json!({ "event": "leftovers", "coin": coin, "orders": news,
                "why": "this bot holds nothing on this market and none of its orders can open there: an order that only closes would close what somebody else holds" }),
        );
    }

    /// The desk takes an order of a bot off (for `core_bot_oversize.rs` as well): its cancel, counted as on its way.
    pub(super) fn bot_order_off(&mut self, order: &OrderView, now: u64) {
        let Some(asset) = self.universe.get(&order.coin).map(|m| m.asset_id) else {
            return;
        };
        let req_id = self.bot_cancel_leftover(order, asset);
        let kept = &mut self.bots.leftovers;
        kept.sent.insert(order.oid, now);
        kept.flying.insert(req_id, (order.oid, now));
    }

    /// Whether a cancel of the desk's own for this order is on its way, or went out a moment ago.
    pub(super) fn bot_taking_off(&self, oid: u64, now: u64) -> bool {
        let kept = &self.bots.leftovers;
        let lately = |t: &u64| now.saturating_sub(*t) < AGAIN_MS;
        kept.flying.values().any(|(order, _)| *order == oid)
            || kept.sent.get(&oid).is_some_and(lately)
    }

    /// The answer to a cancel of a leftover. One that was refused while its order still rests goes out again at the
    /// next look after [`AGAIN_MS`].
    pub(super) fn bot_leftover_answer(&mut self, req_id: u64, result: &ExecResult) {
        let Some((oid, _)) = self.bots.leftovers.flying.remove(&req_id) else {
            return;
        };
        if let ExecResult::Rejected { message, .. } = result {
            tracing::debug!("the cancel of order {oid}, a bot's leftover, was refused: {message}");
        }
    }
}

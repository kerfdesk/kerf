// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The orders of a bot that only close and are together larger than what the bot holds: a stop set over 6 when the bot
//! has closed 2 of them since, two stops of 3 when 4 are left, a stop for each part it bought when it has sold some.
//! The exchange counts such an order from the position of the account, so beside what a person holds in the same
//! direction what is over would close the person's.
//!
//! So beside somebody else the stops of a bot on a market are together no larger than what the bot holds there, and
//! its targets are together no larger either: the two are counted apart, the price comes to one or to the other. What
//! is over is taken from one of them: one `modify` of it to what is left for it, and an order nothing is left for is
//! taken off. Which one depends on what made them too large. A trade (the bot closed a part, a stop of it filled,
//! somebody else came): the order farthest from the price, of two at one price the older. A new order of the bot
//! itself (it moves its stop by placing the new one first): the oldest, and the new one stays whole, whichever way
//! the bot moved it; the bot's own cancel of the old one then finds it gone, as it would on the exchange. An order that is made smaller answers to the
//! bot's client id and to the order id the bot was answered with as before. The bot hears of each in `kerfEvents`
//! (`{"event":"resized"}`; `"sz":"0"` and `"canceled":true` for an order that was taken off).
//!
//! The count is made again at once with every trade of the account and with every answer of the exchange to a bot,
//! not at the next look: there is no time in which two orders of a bot could be filled over what it holds. In LIVE an
//! order counts for what is left of it by the fills the desk has heard: the list of orders is written by another
//! stream, and may still show an order that has just filled.
//!
//! Where nobody else holds anything in that direction the orders are left alone: the exchange itself fills no more than
//! the position. They are left alone as well while the bot is changing one of them, while something of the bot is on
//! its way or in doubt on the market, and while a change of the desk's own has no answer: a second one is not sent
//! after it. A change the exchange refuses is told to the bot (`{"event":"resize_failed"}`) and to the person; that
//! order stays as it is, and what is over is taken from the next one.

use super::bot_ledger_desk::Room;
use super::bot_wall_desk::Fills;
use super::*;
use crate::bots::BotGrant;

/// The look is paced: the list of resting orders is read each time.
const LOOK_EVERY_MS: u64 = 100;
/// A change that did not happen is tried again no sooner than this.
const AGAIN_MS: u64 = 30_000;
/// While the position of the account is not the bot's books and what is outside of them, a fill may be on its way. What
/// does not add up for this long is somebody else's (as in `core_bot_leftovers.rs`).
const UNSURE_MS: u64 = 10_000;
/// How long the list of orders is given to show what a change came to, once the exchange has said.
const SHOWN_MS: u64 = 5_000;

/// A change of size the desk has sent.
struct Change {
    bot: u32,
    coin: String,
    /// the order it replaces, and that order as its bot knew it
    oid: u64,
    was: Value,
    to: Decimal,
    /// the client id of the smaller order
    cloid: Cloid,
    /// the answer was lost: the exchange is asked what became of the order
    lost: bool,
    /// when the exchange was heard on it (taken, or its fate known), with the list of orders still to show it
    heard_ms: Option<u64>,
}

/// The orders of one bot on one market that only close and fill on the same way of the price: the bot, the market, the
/// side of the orders, and whether they are its stops (its targets otherwise, a take-profit trigger among them).
type Group = (u32, String, bool, bool);

/// One order of a group, as large as it is about to be.
struct Counted<'a> {
    order: &'a OrderView,
    sz: Decimal,
    px: Decimal,
    /// a change of it is on its way, or did not happen a moment ago: not changed now
    fixed: bool,
}

#[derive(Default)]
pub(crate) struct Oversize {
    looked_ms: u64,
    /// since when the orders of a group are together larger than what their bot holds
    since: HashMap<Group, u64>,
    /// the markets where a trade was heard and the orders are not counted again yet, or are still too large: what is
    /// over there is taken from the farthest order, not from the oldest
    hurried: HashSet<String>,
    /// the closing orders of bots that rested at the last look (none yet: nothing has been looked at)
    known: Option<HashSet<u64>>,
    /// the closing orders that came since, while their kind is still too large with them: new orders of their bots.
    /// What is over there with no trade heard is taken from the oldest order, and these stay whole
    fresh: HashSet<u64>,
    /// LIVE: what was heard to fill of the orders of bots that the list still shows, by order id (a changed order
    /// has another id)
    filled: HashMap<u64, Decimal>,
    /// the orders the bot was told are taken off
    gone: HashSet<u64>,
    /// the changes with no end yet: request -> change
    flying: HashMap<u64, Change>,
    /// order id -> when a change of it did not happen, and why
    failed: HashMap<u64, (u64, String)>,
    /// order id -> the orders that have stood in its place since
    pub(super) moved: HashMap<u64, Vec<Cloid>>,
    /// the bots' own modifies on their way: request -> the order it is after
    pub(super) theirs: HashMap<u64, u64>,
    /// the order ids the order being prepared stands in place of: written down with it
    pub(super) replaces: Vec<u64>,
    /// the bot whose request was answered last
    answered: Option<u32>,
}

impl Oversize {
    /// The order under `cloid` stands in place of the order the bot knows as `oid`.
    pub(super) fn stands_for(&mut self, oid: u64, cloid: Cloid) {
        let heirs = self.moved.entry(oid).or_default();
        if !heirs.contains(&cloid) {
            heirs.push(cloid);
        }
    }

    /// A trade was heard on this market, and its count is still to come.
    #[cfg(test)]
    pub(super) fn trade_heard(&mut self, coin: &str) {
        self.hurried.insert(coin.to_string());
    }
}

const WHY: &str = "the orders of this bot that only close were together larger than what this bot holds on this market: beside what somebody else holds there, what was over would have closed theirs. After a trade it is taken from the order farthest from the price; after a new order of the bot, from its oldest one";

impl Core {
    /// The id an order of a bot rests under now: its own, or the id of the smaller order the desk put in its place.
    pub(super) fn bot_oid_now(&self, oid: u64, live: &[OrderView]) -> u64 {
        let Some(heirs) = self.bots.oversize.moved.get(&oid) else {
            return oid;
        };
        let heir = live
            .iter()
            .find(|o| o.cloid.is_some_and(|c| heirs.contains(&c)));
        heir.map_or(oid, |o| o.oid)
    }

    /// Once in [`LOOK_EVERY_MS`]: the orders of bots that only close and are larger than what their bot holds.
    pub(super) fn bot_oversize_tick(&mut self, now: u64) {
        if now.saturating_sub(self.bots.oversize.looked_ms) < LOOK_EVERY_MS {
            return;
        }
        self.bots.oversize.looked_ms = now;
        self.bot_oversize_look(now);
    }

    /// The exchange answered a request of a bot, and the list of orders is written: an order of the bot may rest that
    /// did not before, and its closing orders are counted again now. (Those of the other bots wait for the next look:
    /// with a hundred bots everybody's were counted with every answer to anybody.)
    pub(super) fn bot_oversize_answered(&mut self) {
        if let Some(bot) = self.bots.oversize.answered.take() {
            self.bot_oversize_count(Some(bot), now_ms());
        }
    }

    /// A trade of the account: what the closing orders of bots may close on its market has changed, and they are
    /// counted again now.
    pub(super) fn bot_oversize_fill(&mut self, fill: &Fill) {
        let of_a_bot = fill.cloid.is_some_and(|c| self.bot_owner(&c).is_some());
        if of_a_bot && self.exec_mode == ExecMode::Live {
            *self.bots.oversize.filled.entry(fill.oid).or_default() += fill.sz;
        }
        self.bots.oversize.hurried.insert(fill.coin.clone());
        self.bot_oversize_look(now_ms());
    }

    pub(super) fn bot_oversize_look(&mut self, now: u64) {
        self.bot_oversize_count(None, now);
    }

    /// The look at the orders of one bot, or of all of them.
    fn bot_oversize_count(&mut self, only: Option<u32>, now: u64) {
        // (the first look of all is at everybody's: it writes down what rested before)
        let only = only.filter(|_| self.bots.oversize.known.is_some());
        if !self.bot_ready() {
            return;
        }
        let kept = &self.bots.oversize;
        let idle = kept.flying.is_empty() && kept.moved.is_empty() && kept.theirs.is_empty();
        if idle && !self.bot_closing_rests() {
            let kept = &mut self.bots.oversize;
            kept.since.clear();
            kept.failed.clear();
            kept.hurried.clear();
            kept.gone.clear();
            kept.filled.clear();
            kept.fresh.clear();
            kept.known = Some(HashSet::new());
            return;
        }
        let answered: Vec<u64> = self
            .bots
            .oversize
            .theirs
            .keys()
            .filter(|req_id| !self.bot_waits_for(**req_id))
            .copied()
            .collect();
        for req_id in answered {
            self.bots.oversize.theirs.remove(&req_id);
        }
        self.bot_resizes_settle(now);
        let resting = self.bot_closing_orders(only);
        let mut kept = std::mem::take(&mut self.bots.oversize);
        kept.failed.retain(|oid, _| self.oid_rests(*oid));
        kept.gone.retain(|oid| self.oid_rests(*oid));
        kept.filled.retain(|oid, _| self.oid_rests(*oid));
        // an id is remembered while an order stands in its place, or may come to
        let coming: HashSet<Cloid> = kept.flying.values().map(|c| c.cloid).collect();
        kept.moved.retain(|_, heirs| {
            let mut heirs = heirs.iter();
            heirs.any(|c| coming.contains(c) || self.cloid_rests(c).is_some())
        });
        self.bots.oversize = kept;
        let mut groups: BTreeMap<Group, Vec<&OrderView>> = BTreeMap::new();
        for order in &resting {
            let Some(bot) = self.bot_counts(order) else {
                continue;
            };
            let stops = order.trigger_px.is_some() && order.tpsl.as_deref() != Some("tp");
            let group = (bot, order.coin.clone(), order.is_buy, stops);
            groups.entry(group).or_default().push(order);
        }
        let closing: HashSet<u64> = groups.values().flatten().map(|o| o.oid).collect();
        let kept = &mut self.bots.oversize;
        if let Some(known) = &kept.known {
            kept.fresh.extend(closing.difference(known));
        }
        let mut over: HashSet<Group> = HashSet::new();
        let mut still: HashSet<u64> = HashSet::new();
        for (group, orders) in &groups {
            if self.bot_oversize_group(group, orders, now) {
                over.insert(group.clone());
                still.extend(orders.iter().map(|o| o.oid));
            }
        }
        // while the desk itself is taking the entries of a bot off a market (somebody else traded there), what the
        // bot's stops are for is still changing: the count after it is no time of the bot's own either
        let exits = &self.bots.exits;
        let leaving = |coin: &String| {
            let named = |coins: &[String]| {
                coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin))
            };
            exits.values().any(|e| named(&e.coins))
        };
        let looked = |bot: u32| only.is_none_or(|only| only == bot);
        let kept = &mut self.bots.oversize;
        kept.since
            .retain(|group, _| !looked(group.0) || over.contains(group));
        if only.is_none() {
            kept.fresh.retain(|oid| still.contains(oid));
            kept.known = Some(closing);
        } else {
            kept.fresh
                .retain(|oid| still.contains(oid) || !closing.contains(oid));
            kept.known
                .iter_mut()
                .for_each(|known| known.extend(&closing));
        }
        // (every group that is over has its time)
        let since = &kept.since;
        kept.hurried
            .retain(|coin| since.keys().any(|group| &group.1 == coin) || leaving(coin));
    }

    /// The bot whose order this is, when the order is counted here. None: the desk keeps no account of the bot there,
    /// or the order is an engine's or an exit's (theirs to change).
    fn bot_counts(&self, order: &OrderView) -> Option<u32> {
        let cloid = order.cloid?;
        let bot = self.bot_owner(&cloid)?;
        let coin = order.coin.as_str();
        if !self.is_perp(coin) || self.bots.accounts.book.row(bot, coin).is_none() {
            return None;
        }
        if self.bots.works.holds(&cloid) || self.bots.exit_cloids.contains(&cloid) {
            return None;
        }
        Some(bot)
    }

    /// The stops of a bot on a market, or its targets: when they are together larger than what the bot holds beside
    /// somebody else and this is the moment, what is over is taken from the farthest of them. True while something is
    /// over that is not on its way off yet.
    fn bot_oversize_group(&mut self, group: &Group, orders: &[&OrderView], now: u64) -> bool {
        let (bot, coin, is_buy, stops) = (group.0, group.1.as_str(), group.2, group.3);
        // a stop is counted as the gate counts it when it is placed
        let fills = match stops {
            true => Fills::AtItsPrice,
            false => Fills::Resting,
        };
        let room = self.bot_reduce_room(bot, coin, is_buy, fills);
        // nobody else there: the exchange fills no more than the position
        if room.others.is_zero() {
            return false;
        }
        if room.own <= Decimal::ZERO {
            // The bot holds nothing there and can open nothing: the orders are leftovers (`core_bot_leftovers.rs`). A bot
            // that turned its position round, or has an order to do so, still has something on the market, and its old
            // stop would close what somebody else holds. What comes before its entry stays.
            let wall = &self.bots.wall;
            let gone =
                self.bot_ledger(bot, coin).is_zero() && wall.opening(bot, coin, is_buy).is_zero();
            if gone || !wall.opening(bot, coin, !is_buy).is_zero() {
                return false;
            }
        }
        let kept = &self.bots.oversize;
        let recent = |(at, _): &(u64, String)| now.saturating_sub(*at) < AGAIN_MS;
        let mut all: Vec<Counted> = Vec::new();
        for &order in orders {
            let oid = order.oid;
            let at = order.trigger_px.as_ref().unwrap_or(&order.px);
            let (Ok(sz), Ok(px)) = (order.sz.parse::<Decimal>(), at.parse::<Decimal>()) else {
                continue;
            };
            // what is left of it by the fills heard: the list may be behind them
            let sz = match (kept.filled.get(&oid), order.orig_sz.parse::<Decimal>()) {
                (Some(filled), Ok(whole)) => sz.min(whole - *filled),
                _ => sz,
            };
            if sz <= Decimal::ZERO {
                continue;
            }
            // on its way off, by its bot or by the desk: it closes nothing any more
            if self.bot_cancel_waits(oid) || self.bot_taking_off(oid, now) {
                continue;
            }
            // a change of the desk's own with no end yet: as large as it is made, and no second change after it
            let change = kept.flying.values().find(|c| c.oid == oid).map(|c| c.to);
            let fixed = change.is_some() || kept.failed.get(&oid).is_some_and(recent);
            all.push(Counted {
                order,
                sz: change.unwrap_or(sz),
                px,
                fixed,
            });
        }
        let sum: Decimal = all.iter().map(|c| c.sz).sum();
        if sum <= room.own.max(Decimal::ZERO) {
            return false;
        }
        // An order is as old as the first order it stands in place of: the smaller order the desk put in place of a
        // stop has a new number in LIVE, and by its number it was the bot's newest - the excess of the next order the
        // bot placed was then taken from a younger stop, and the oldest stayed whole.
        let age = |o: &OrderView| {
            let first = o.cloid.and_then(|c| {
                let stood = kept.moved.iter().filter(|(_, heirs)| heirs.contains(&c));
                stood.map(|(oid, _)| *oid).min()
            });
            first.map_or(o.oid, |first| first.min(o.oid))
        };
        // the orders the bot has just placed itself (an order the desk made smaller is no new order of the bot)
        let new: HashSet<u64> = orders
            .iter()
            .filter(|o| kept.fresh.contains(&o.oid) && age(o) == o.oid)
            .map(|o| o.oid)
            .collect();
        // no trade made them too large, and one of them is new: the bot placed it
        let placed = !kept.hurried.contains(coin) && !new.is_empty();
        let ages: HashMap<u64, u64> = orders.iter().map(|o| (o.oid, age(o))).collect();
        // the bot is changing one of them this moment: what that comes to is not known yet
        let theirs = orders
            .iter()
            .any(|o| kept.theirs.values().any(|oid| *oid == o.oid));
        let since = *self.bots.oversize.since.entry(group.clone()).or_insert(now);
        if theirs || self.bot_resize_waits(bot, coin, &room, since, now) {
            return true;
        }
        let Some(grant) = self.bot_grant_here(bot) else {
            return true;
        };
        // The bot placed one more: the oldest first, so that its new one stays whole. Otherwise (a trade made them too
        // large, or they were found so) the farthest from the price first: the price comes down to the stops of a long
        // and up to its targets.
        //
        // Both at once (the answer to a new order of the bot came while what a trade left over was still waiting to
        // be counted): the farthest first, and the order the bot has just placed last of all - it was taken as the
        // farthest when the bot had placed it beyond its other stops, in the moment after a trade.
        let low_first = stops != is_buy;
        all.sort_by(|a, b| {
            let far = match (placed, low_first) {
                (true, _) => std::cmp::Ordering::Equal,
                (false, true) => a.px.cmp(&b.px),
                (false, false) => b.px.cmp(&a.px),
            };
            let (a, b) = (a.order.oid, b.order.oid);
            let just_placed = new.contains(&a).cmp(&new.contains(&b));
            just_placed.then(far).then(ages[&a].cmp(&ages[&b]))
        });
        let mut over = sum - room.own.max(Decimal::ZERO);
        for one in all.iter().filter(|c| !c.fixed) {
            if over <= Decimal::ZERO {
                break;
            }
            let off = over.min(one.sz);
            over -= off;
            match one.sz - off {
                left if left.is_zero() => self.bot_oversize_off(bot, one.order, now),
                left => self.bot_oversize_to(&grant, one.order, left, now),
            }
        }
        // all of it is on its way off: what comes to be over after this is another matter, with its own time
        over > Decimal::ZERO
    }

    /// One `modify` of an order of a bot to the size that is left for it.
    pub(super) fn bot_oversize_to(
        &mut self,
        grant: &BotGrant,
        order: &OrderView,
        to: Decimal,
        now: u64,
    ) {
        let (bot, oid, coin) = (grant.id, order.oid, order.coin.as_str());
        let was = self.bot_order_json(order);
        match self.bot_resize_cmd(grant, order, to, now) {
            Err(error) => self.bot_resize_failed(bot, coin, oid, was, to, error, now),
            Ok((cmd, user_cloid, cloid)) => {
                let change = Change {
                    bot,
                    coin: coin.to_string(),
                    oid,
                    was,
                    to,
                    cloid,
                    lost: false,
                    heard_ms: None,
                };
                // before it leaves: PAPER answers within the call
                self.bots.oversize.flying.insert(cmd.req_id(), change);
                self.bot_resize_out(bot, cmd, user_cloid, now);
            }
        }
    }

    /// An order of a bot nothing is left for: taken off, and the bot is told once.
    fn bot_oversize_off(&mut self, bot: u32, order: &OrderView, now: u64) {
        self.bot_order_off(order, now);
        if !self.bots.oversize.gone.insert(order.oid) {
            return;
        }
        tracing::info!(
            "bot {}: its order {} on {} that only closes is taken off: its other orders there are as large as what the bot holds",
            self.bot_name(bot),
            order.oid,
            order.coin
        );
        let event = json!({ "event": "resized", "coin": order.coin, "was": self.bot_order_json(order),
            "sz": "0", "canceled": true, "why": WHY });
        self.bot_event(bot, &event);
    }

    /// Whether the orders of the bot on this market are to be left alone for now, large as they are.
    fn bot_resize_waits(&self, bot: u32, coin: &str, room: &Room, since: u64, now: u64) -> bool {
        // what the bot holds here is not settled: something of it is closing, may open, or is in doubt
        if !room.closing.is_zero()
            || self.bots.opens_in_flight(bot, coin)
            || self.bots.parked_of(bot) > 0
            || self.bot_doubt_opens(bot, coin)
        {
            return true;
        }
        let named = |coins: &[String]| {
            coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin))
        };
        if self
            .bots
            .exits
            .values()
            .any(|e| e.bot == bot && named(&e.coins))
        {
            return true;
        }
        // a fill of the bot may be on its way
        match self.bot_position_adds_up(bot, coin) {
            Some(true) => false,
            Some(false) => now.saturating_sub(since) < UNSURE_MS,
            None => true,
        }
    }

    /// The bot as the desk knows it in the world it trades in now.
    pub(super) fn bot_grant_here(&self, bot: u32) -> Option<BotGrant> {
        let mode = self.bot_world();
        let roster = self.bots.watch.roster.lock().ok()?;
        let listed = roster.iter().find(|g| g.id == bot && g.mode == mode);
        // (a sandbox has no list: the bot as its last request said it)
        let guest = self.bots.watch.guests.get(&bot);
        listed.or(guest.filter(|g| g.mode == mode)).cloned()
    }

    /// The same order with the size `to`, as one replace of it: checked and written down as an order the bot itself
    /// sends. Returns the command, the bot's client id and the desk's client id of the smaller order.
    fn bot_resize_cmd(
        &mut self,
        grant: &BotGrant,
        order: &OrderView,
        to: Decimal,
        now: u64,
    ) -> Result<(ExecCmd, Option<Cloid>, Cloid), String> {
        let market = self.universe.get(&order.coin);
        let asset = market
            .map(|m| m.asset_id)
            .ok_or("the desk does not know this market")?;
        let old = order.cloid;
        let own = old
            .and_then(|c| self.bots.cloids.get(&c))
            .and_then(|(_, own)| *own);
        let kind = match &order.trigger_px {
            Some(at) => json!({ "trigger": {
                "isMarket": !self.bot_limit_trigger(old),
                "triggerPx": at,
                "tpsl": order.tpsl.as_deref().unwrap_or("sl"),
            } }),
            None => json!({ "limit": { "tif": "Gtc" } }),
        };
        let mut wire = json!({ "a": asset, "b": order.is_buy, "p": order.px, "s": px::wire(to), "r": true, "t": kind });
        if let Some(own) = own {
            wire["c"] = json!(own.to_hex());
        }
        // the smaller order carries the builder's code the order was placed with
        self.bots.asks.common = super::bot_asks_desk::Extra {
            builder: self.bot_builder_of(old).cloned(),
            ..Default::default()
        };
        // it stands in place of this order, and of every order this one stood in place of
        let kept = &mut self.bots.oversize;
        let mut stood: Vec<u64> = kept
            .moved
            .iter()
            .filter(|(_, heirs)| old.is_some_and(|c| heirs.contains(&c)))
            .map(|(oid, _)| *oid)
            .collect();
        stood.push(order.oid);
        kept.replaces = stood.clone();
        let before = self.bots.next;
        let prepared = self.bot_prepare(grant, &wire, f64::INFINITY, now);
        self.bots.oversize.replaces.clear();
        let (cmd, user_cloid) = prepared?;
        let oid = order.oid;
        let (cmd, cloid) = match cmd {
            ExecCmd::Place {
                req_id,
                coin,
                asset,
                is_buy,
                px,
                sz,
                tif,
                reduce_only,
                cloid,
            } => {
                let cmd = ExecCmd::Modify {
                    req_id,
                    coin,
                    asset,
                    oid,
                    is_buy,
                    px,
                    sz,
                    reduce_only,
                    tif,
                    cloid,
                };
                (cmd, cloid)
            }
            ExecCmd::PlaceTrigger {
                req_id,
                coin,
                asset,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                tpsl,
                reduce_only,
                cloid,
            } => {
                let cmd = ExecCmd::ModifyTrigger {
                    req_id,
                    coin,
                    asset,
                    oid,
                    is_buy,
                    trigger_px,
                    limit_px,
                    sz,
                    tpsl,
                    reduce_only,
                    cloid,
                };
                (cmd, cloid)
            }
            _ => {
                self.bot_wall_unsent(grant.id, before);
                return Err("only a limit order or a trigger is made smaller".into());
            }
        };
        for oid in stood {
            self.bots.oversize.stands_for(oid, cloid);
        }
        Ok((cmd, user_cloid, cloid))
    }

    /// The answer to a request of a bot's order: of a change of the desk's own, or of the bot's own modify.
    pub(super) fn bot_resize_answer(&mut self, req_id: u64, result: &ExecResult, lost: bool) {
        self.bots.oversize.answered = self.bots.bot_of_req(req_id);
        self.bots.oversize.theirs.remove(&req_id);
        let Some(change) = self.bots.oversize.flying.get_mut(&req_id) else {
            return;
        };
        if lost {
            // the exchange is asked what became of it (`core_bot_doubt.rs`): until then nothing more is sent
            change.lost = true;
            return;
        }
        let now = now_ms();
        match result {
            ExecResult::Rejected { message, .. } => {
                let message = message.clone();
                if let Some(change) = self.bots.oversize.flying.remove(&req_id) {
                    let Change {
                        bot,
                        coin,
                        oid,
                        was,
                        to,
                        ..
                    } = change;
                    self.bot_resize_failed(bot, &coin, oid, was, to, message, now);
                }
            }
            ExecResult::Resting { oid } | ExecResult::Filled { oid, .. } if *oid != 0 => {
                let oid = *oid;
                if let Some(change) = self.bots.oversize.flying.remove(&req_id) {
                    // (one that rests takes the place of the old one in the list with this answer)
                    if matches!(result, ExecResult::Filled { .. }) {
                        self.live_orders.remove(&change.oid);
                        self.remember_closed(change.oid, now);
                    }
                    self.bot_resized(change, Some(oid));
                }
            }
            // taken: its id comes with the order itself
            _ => change.heard_ms = Some(now),
        }
    }

    /// The changes whose end the list of orders shows: one whose answer was lost, one taken with no id in the answer.
    fn bot_resizes_settle(&mut self, now: u64) {
        let open: Vec<u64> = self
            .bots
            .oversize
            .flying
            .iter()
            .filter(|(_, c)| c.lost || c.heard_ms.is_some())
            .map(|(req_id, _)| *req_id)
            .collect();
        for req_id in open {
            let Some(change) = self.bots.oversize.flying.get(&req_id) else {
                continue;
            };
            let (cloid, lost) = (change.cloid, change.lost);
            if let Some(oid) = self.cloid_rests(&cloid) {
                if let Some(change) = self.bots.oversize.flying.remove(&req_id) {
                    self.bot_resized(change, Some(oid));
                }
                continue;
            }
            // its fate is still asked for
            if lost && self.bots.doubts.contains_key(&cloid) {
                continue;
            }
            let Some(change) = self.bots.oversize.flying.get_mut(&req_id) else {
                continue;
            };
            let heard = *change.heard_ms.get_or_insert(now);
            if now.saturating_sub(heard) < SHOWN_MS {
                continue;
            }
            let Some(change) = self.bots.oversize.flying.remove(&req_id) else {
                continue;
            };
            let rests = self.oid_rests(change.oid);
            match (change.lost, rests) {
                // taken, and gone since (it filled, the bot took it off)
                (false, _) => self.bot_resized(change, None),
                (true, true) => {
                    let Change {
                        bot,
                        coin,
                        oid,
                        was,
                        to,
                        ..
                    } = change;
                    let error = "no answer came, and the exchange does not hold the smaller order";
                    self.bot_resize_failed(bot, &coin, oid, was, to, error.to_string(), now);
                }
                // the order is not there any more: nothing is larger than it should be
                (true, false) => {}
            }
        }
    }

    fn bot_resized(&mut self, change: Change, oid: Option<u64>) {
        tracing::info!(
            "bot {}: its order {} on {} that only closes is made smaller, to {}: the bot holds no more there",
            self.bot_name(change.bot),
            change.oid,
            change.coin,
            px::wire(change.to)
        );
        let mut event = json!({ "event": "resized", "coin": change.coin, "was": change.was,
            "sz": px::wire(change.to), "why": WHY });
        if let Some(oid) = oid {
            event["oid"] = json!(oid);
        }
        self.bot_event(change.bot, &event);
    }

    /// A change that did not happen: the order stays as it is, and the bot and the person are told, once for a reason.
    #[allow(clippy::too_many_arguments)]
    fn bot_resize_failed(
        &mut self,
        bot: u32,
        coin: &str,
        oid: u64,
        was: Value,
        to: Decimal,
        error: String,
        now: u64,
    ) {
        let before = self.bots.oversize.failed.insert(oid, (now, error.clone()));
        // the minute's weight is nearly spent: nothing was sent, it goes when there is room
        if error.starts_with("limit rate") || before.is_some_and(|(_, said)| said == error) {
            return;
        }
        let name = self.bot_name(bot);
        tracing::warn!(
            "bot {name}: its order {oid} on {coin} that only closes is larger than what the bot holds, and was not made smaller: {error}"
        );
        self.bot_event(
            bot,
            &json!({ "event": "resize_failed", "coin": coin, "order": was, "sz": px::wire(to), "error": error,
                "why": format!("{WHY}. KERF could not make it smaller and has left it as it is: make it smaller, or cancel it and place it again") }),
        );
        let market = self.display_name(coin);
        self.alert(
            AlertLevel::Critical,
            coin,
            format!("{name}: an order of this bot on {market} that only closes is larger than what the bot holds there, and KERF could not make it smaller ({error}). If it fills, it closes a part of what you hold on {market}."),
        );
    }
}

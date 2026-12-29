// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The orders at rest as the bots' rules ask about them with every order: whose is on which market, and does this one
//! rest. Kept up to date by what came and went ([`crate::noted`]), so that an order of one bot costs the same with ten
//! orders at rest and with thousands.

use super::*;
use std::collections::BTreeSet;

struct Resting {
    cloid: Cloid,
    coin: String,
    bot: Option<u32>,
    /// the client id the bot gave it, when it has another
    given: Option<Cloid>,
    reduce_only: bool,
}

/// An order at rest, as the limits read it.
struct Rest<'a> {
    cloid: Cloid,
    coin: &'a str,
    is_buy: bool,
    reduce_only: bool,
    sz: String,
    orig_sz: String,
}

#[derive(Default)]
pub(super) struct Rests {
    /// the list this was read from: PAPER's or the exchange's
    of: Option<ExecMode>,
    orders: HashMap<u64, Resting>,
    oids: HashMap<Cloid, Vec<u64>>,
    /// market -> the bots with orders at rest there, and how many
    on: HashMap<String, BTreeMap<u32, usize>>,
    of_bot: HashMap<u32, BTreeSet<u64>>,
    /// (bot, the client id the bot gave) -> its orders
    given: HashMap<(u32, Cloid), Vec<u64>>,
    /// orders of bots that only close
    closing: BTreeSet<u64>,
    /// orders the limits' ledger has not been told of since they came
    came: BTreeSet<u64>,
    /// the client ids that came or went since the ledger was last told
    moved: Vec<Cloid>,
}

fn take_out<K: std::hash::Hash + Eq>(lists: &mut HashMap<K, Vec<u64>>, key: &K, oid: u64) {
    if let Some(oids) = lists.get_mut(key) {
        oids.retain(|o| *o != oid);
        if oids.is_empty() {
            lists.remove(key);
        }
    }
}

impl Rests {
    fn drop_order(&mut self, oid: u64) {
        let Some(order) = self.orders.remove(&oid) else {
            return;
        };
        take_out(&mut self.oids, &order.cloid, oid);
        if let Some(bot) = order.bot {
            if let Some(given) = order.given {
                take_out(&mut self.given, &(bot, given), oid);
            }
            if let Some(orders) = self.of_bot.get_mut(&bot) {
                orders.remove(&oid);
                if orders.is_empty() {
                    self.of_bot.remove(&bot);
                }
            }
            self.closing.remove(&oid);
        }
        if let (Some(bot), Some(on)) = (order.bot, self.on.get_mut(&order.coin)) {
            if let Some(orders) = on.get_mut(&bot) {
                *orders -= 1;
                if *orders == 0 {
                    on.remove(&bot);
                }
            }
            if on.is_empty() {
                self.on.remove(&order.coin);
            }
        }
        self.came.remove(&oid);
        self.moved.push(order.cloid);
    }

    fn add_order(&mut self, oid: u64, order: Resting) {
        self.oids.entry(order.cloid).or_default().push(oid);
        if let Some(bot) = order.bot {
            let on = self.on.entry(order.coin.clone()).or_default();
            *on.entry(bot).or_default() += 1;
            self.came.insert(oid);
            self.of_bot.entry(bot).or_default().insert(oid);
            if let Some(given) = order.given {
                self.given.entry((bot, given)).or_default().push(oid);
            }
            if order.reduce_only {
                self.closing.insert(oid);
            }
        }
        self.moved.push(order.cloid);
        self.orders.insert(oid, order);
    }

    /// Whether an order of a bot with this client id rests.
    fn holds(&self, cloid: &Cloid) -> bool {
        let oids = self.oids.get(cloid).into_iter().flatten();
        let mut bots = oids.filter_map(|oid| self.orders.get(oid)?.bot);
        bots.next().is_some()
    }
}

impl Core {
    /// An order of the list that [`Core::orders_view`] shows. None: it does not rest, or has no client id (no bot's).
    fn rest_of(&self, oid: u64) -> Option<Rest<'_>> {
        if self.exec_mode == ExecMode::Live {
            let o = self.live_orders.get(&oid)?;
            return Some(Rest {
                cloid: o.cloid?,
                coin: &o.coin,
                is_buy: o.is_buy,
                reduce_only: o.reduce_only,
                sz: o.sz.clone(),
                orig_sz: o.orig_sz.clone(),
            });
        }
        if let Some(o) = self.paper.order(oid) {
            return Some(Rest {
                cloid: o.cloid,
                coin: &o.coin,
                is_buy: o.is_buy,
                reduce_only: o.reduce_only,
                sz: px::wire(o.sz),
                orig_sz: px::wire(o.orig_sz),
            });
        }
        let t = self.paper.trigger(oid)?;
        Some(Rest {
            cloid: t.cloid,
            coin: &t.coin,
            is_buy: t.is_buy,
            reduce_only: t.reduce_only,
            sz: px::wire(t.sz),
            orig_sz: px::wire(t.sz),
        })
    }

    /// The orders at rest as they are now.
    fn bot_rests(&self) -> std::cell::RefMut<'_, Rests> {
        let mut rests = self.bots.rests.borrow_mut();
        let mut listed = match self.exec_mode {
            ExecMode::Live => self.live_orders.changed(),
            ExecMode::Paper => self.paper.changed(),
        };
        // whose an order is may be known only after it came to rest
        let owners = self.bots.cloids.changed();
        let works = self.bots.works.cloids.changed();
        if listed.whole || owners.whole || works.whole || rests.of != Some(self.exec_mode) {
            listed.keys = rests.orders.keys().copied().collect();
            match self.exec_mode {
                ExecMode::Live => listed.keys.extend(self.live_orders.keys()),
                ExecMode::Paper => {
                    listed.keys.extend(self.paper.orders().map(|o| o.oid));
                    listed.keys.extend(self.paper.triggers().map(|t| t.oid));
                }
            }
            rests.of = Some(self.exec_mode);
        } else {
            for cloid in owners.keys.iter().chain(&works.keys) {
                listed
                    .keys
                    .extend(rests.oids.get(cloid).into_iter().flatten());
            }
        }
        listed.keys.sort_unstable();
        listed.keys.dedup();
        for oid in listed.keys {
            rests.drop_order(oid);
            if let Some(o) = self.rest_of(oid) {
                let order = Resting {
                    cloid: o.cloid,
                    coin: o.coin.to_string(),
                    bot: self.bot_owner(&o.cloid),
                    given: self.bots.cloids.get(&o.cloid).and_then(|(_, given)| *given),
                    reduce_only: o.reduce_only,
                };
                rests.add_order(oid, order);
            }
        }
        rests
    }

    /// The first bot with an order at rest on this market that `which` takes.
    pub(super) fn bot_resting_on(&self, coin: &str, which: impl Fn(&u32) -> bool) -> Option<u32> {
        let found = {
            let rests = self.bot_rests();
            let mut bots = rests.on.get(coin).into_iter().flat_map(BTreeMap::keys);
            bots.find(|bot| which(bot)).copied()
        };
        #[cfg(test)]
        if crate::bot_wall::tests::WALK_TOO.get() {
            let orders = self.orders_view();
            let on = orders.iter().filter(|o| o.coin == coin);
            let bots = on.filter_map(|o| self.bot_owner(&o.cloid?));
            let walked = bots.filter(|bot| which(bot)).min();
            assert_eq!(found, walked, "whose orders rest on {coin}");
        }
        found
    }

    /// An order as [`Core::orders_view`] shows it.
    fn order_view(&self, oid: u64) -> Option<OrderView> {
        let view = if self.exec_mode == ExecMode::Live {
            self.live_orders.get(&oid)?.clone()
        } else if let Some(o) = self.paper.order(oid) {
            OrderView {
                oid,
                coin: o.coin.clone(),
                is_buy: o.is_buy,
                px: px::wire(o.px),
                sz: px::wire(o.sz),
                orig_sz: px::wire(o.orig_sz),
                owner: owner_of_cloid(Some(&o.cloid.to_hex())),
                reduce_only: o.reduce_only,
                t_ms: o.placed_ms,
                trigger_px: None,
                tpsl: None,
                cloid: Some(o.cloid),
            }
        } else {
            let t = self.paper.trigger(oid)?;
            let kind = if t.tpsl == Tpsl::Sl { "sl" } else { "tp" };
            OrderView {
                oid,
                coin: t.coin.clone(),
                is_buy: t.is_buy,
                px: px::wire(t.limit_px),
                sz: px::wire(t.sz),
                orig_sz: px::wire(t.sz),
                owner: owner_of_cloid(Some(&t.cloid.to_hex())),
                reduce_only: t.reduce_only,
                t_ms: t.placed_ms,
                trigger_px: Some(px::wire(t.trigger_px)),
                tpsl: Some(kind.into()),
                cloid: Some(t.cloid),
            }
        };
        let mut view = [view];
        self.show_owners(&mut view);
        let [view] = view;
        Some(view)
    }

    /// These orders in the order of the whole list: PAPER's triggers come after its other orders.
    fn order_views(&self, mut oids: Vec<u64>) -> Vec<OrderView> {
        let paper = self.exec_mode == ExecMode::Paper;
        oids.sort_unstable_by_key(|oid| (paper && self.paper.order(*oid).is_none(), *oid));
        oids.dedup();
        oids.into_iter()
            .filter_map(|oid| self.order_view(oid))
            .collect()
    }

    /// A part of the list is what a walk over the whole of it finds.
    #[cfg(test)]
    fn same_as_walked(&self, found: &[OrderView], which: impl Fn(&OrderView) -> bool) {
        if crate::bot_wall::tests::WALK_TOO.get() {
            let walked: Vec<OrderView> = self.orders_view().into_iter().filter(which).collect();
            assert_eq!(format!("{found:?}"), format!("{walked:?}"));
        }
    }

    /// The orders of a bot at rest.
    pub(super) fn bot_orders_of(&self, bot: u32) -> Vec<OrderView> {
        let oids = self.bot_rests().of_bot.get(&bot).cloned();
        let found = self.order_views(oids.into_iter().flatten().collect());
        #[cfg(test)]
        self.same_as_walked(&found, |o| {
            o.cloid.and_then(|c| self.bot_owner(&c)) == Some(bot)
        });
        found
    }

    /// The orders at rest that only close: of one bot, or of all of them.
    pub(super) fn bot_closing_orders(&self, only: Option<u32>) -> Vec<OrderView> {
        let oids = {
            let rests = self.bot_rests();
            let of = |bot: u32| rests.of_bot.get(&bot).into_iter().flatten();
            match only {
                Some(bot) => of(bot)
                    .filter(|oid| rests.closing.contains(oid))
                    .copied()
                    .collect(),
                None => rests.closing.iter().copied().collect(),
            }
        };
        let found = self.order_views(oids);
        #[cfg(test)]
        self.same_as_walked(&found, |o| {
            let bot = o.cloid.and_then(|c| self.bot_owner(&c));
            o.reduce_only && bot.is_some_and(|bot| only.is_none_or(|only| only == bot))
        });
        found
    }

    /// Every order at rest that a bot may mean by these names, whoever it belongs to: by number, with what the desk
    /// put in its place, or by client id, the desk's or the one the bot gave.
    pub(super) fn bot_orders_named<'a>(
        &self,
        bot: u32,
        names: impl Iterator<Item = &'a Value>,
    ) -> Vec<OrderView> {
        let mut oids = Vec::new();
        #[cfg(test)]
        let (mut numbers, mut cloids) = (HashSet::new(), HashSet::new());
        {
            let rests = self.bot_rests();
            let of = |cloid: &Cloid| rests.oids.get(cloid).into_iter().flatten();
            for name in names {
                if let Some(oid) = name.as_u64() {
                    oids.push(oid);
                    let heirs = self.bots.oversize.moved.get(&oid).into_iter().flatten();
                    #[cfg(test)]
                    {
                        numbers.insert(oid);
                        cloids.extend(heirs.clone().copied());
                    }
                    oids.extend(heirs.flat_map(of));
                } else if let Some(cloid) = name.as_str().and_then(Cloid::from_hex) {
                    oids.extend(of(&cloid));
                    oids.extend(rests.given.get(&(bot, cloid)).into_iter().flatten());
                    #[cfg(test)]
                    {
                        cloids.insert(cloid);
                        let mine = self.bots.cloids.iter();
                        let mine = mine.filter(|(_, own)| **own == (bot, Some(cloid)));
                        cloids.extend(mine.map(|(c, _)| *c));
                    }
                }
            }
        }
        let found = self.order_views(oids);
        #[cfg(test)]
        self.same_as_walked(&found, |o| {
            numbers.contains(&o.oid) || o.cloid.is_some_and(|c| cloids.contains(&c))
        });
        found
    }

    /// Whether an order rests, whoever it belongs to.
    pub(super) fn oid_rests(&self, oid: u64) -> bool {
        match self.exec_mode {
            ExecMode::Live => self.live_orders.contains_key(&oid),
            ExecMode::Paper => self.paper.order(oid).is_some() || self.paper.trigger(oid).is_some(),
        }
    }

    /// The first order at rest with this client id.
    pub(super) fn cloid_rests(&self, cloid: &Cloid) -> Option<u64> {
        let oids = self.bot_rests().oids.get(cloid).cloned();
        Some(self.order_views(oids?).first()?.oid)
    }

    pub(super) fn orders_resting(&self) -> usize {
        match self.exec_mode {
            ExecMode::Live => self.live_orders.len(),
            ExecMode::Paper => self.paper.orders().count() + self.paper.triggers().count(),
        }
    }

    /// The market of the first trigger order at rest that `which` takes.
    pub(super) fn trigger_rests(&self, which: impl Fn(Option<&Cloid>) -> bool) -> Option<String> {
        match self.exec_mode {
            ExecMode::Live => {
                let mut orders = self.live_orders.values();
                let found = orders.find(|o| o.trigger_px.is_some() && which(o.cloid.as_ref()));
                found.map(|o| o.coin.clone())
            }
            ExecMode::Paper => {
                let mut triggers = self.paper.triggers();
                let found = triggers.find(|t| which(Some(&t.cloid)));
                found.map(|t| t.coin.clone())
            }
        }
    }

    /// Whether any order of a bot that only closes rests.
    pub(super) fn bot_closing_order_rests(&self) -> bool {
        !self.bot_rests().closing.is_empty()
    }

    /// The bots and markets with such orders.
    pub(super) fn bot_closing_markets(&self) -> BTreeSet<(u32, String)> {
        let rests = self.bot_rests();
        let orders = rests.closing.iter().filter_map(|oid| rests.orders.get(oid));
        orders
            .filter_map(|o| Some((o.bot?, o.coin.clone())))
            .collect()
    }

    /// Whether an order of the bot that opens rests on this market.
    pub(super) fn bot_opening_rests(&self, bot: u32, coin: &str) -> bool {
        let rests = self.bot_rests();
        let oids = rests.of_bot.get(&bot).into_iter().flatten();
        let mut orders = oids.filter_map(|oid| rests.orders.get(oid));
        orders.any(|o| o.coin == coin && !o.reduce_only)
    }

    /// Brings the ledger of working orders up to what the exchange shows.
    pub(super) fn bot_wall_look(&mut self, now: u64) {
        #[cfg(test)]
        let walk = self.bot_wall_walk(now);
        let again = self.bots.wall.again();
        let (came, moved) = {
            let mut rests = self.bot_rests();
            for cloid in again {
                let oids = rests.oids.get(&cloid).cloned().unwrap_or_default();
                rests.came.extend(oids);
            }
            let rests = &mut *rests;
            (
                std::mem::take(&mut rests.came),
                std::mem::take(&mut rests.moved),
            )
        };
        for oid in came {
            let Some(o) = self.rest_of(oid) else { continue };
            let Some(bot) = self.bot_owner(&o.cloid) else {
                continue;
            };
            // an order of an intent: the whole of the intent is in the ledger already
            if o.reduce_only || self.bots.works.holds(&o.cloid) {
                continue;
            }
            let left: Decimal = o.sz.parse().unwrap_or_default();
            let filled = (o.orig_sz.parse().unwrap_or(left) - left).max(Decimal::ZERO);
            let (cloid, coin, is_buy) = (o.cloid, o.coin.to_string(), o.is_buy);
            let wall = &mut self.bots.wall;
            wall.adopt(cloid, bot, &coin, is_buy, left, filled);
        }
        let rests = self.bots.rests.borrow();
        self.bots.wall.look(|cloid| rests.holds(cloid), moved, now);
        #[cfg(test)]
        if let Some(walk) = walk {
            walk.same(&self.bots.wall);
        }
    }

    /// The same look, worked by a walk over every order at rest and every order of the ledger.
    #[cfg(test)]
    fn bot_wall_walk(&self, now: u64) -> Option<crate::bot_wall::tests::Walk> {
        let mut walk = crate::bot_wall::tests::Walk::of(&self.bots.wall)?;
        let mut seen = HashSet::new();
        for o in &self.orders_view() {
            let Some((cloid, bot)) = o.cloid.and_then(|c| Some((c, self.bot_owner(&c)?))) else {
                continue;
            };
            seen.insert(cloid);
            if !o.reduce_only && !self.bots.works.holds(&cloid) {
                let left: Decimal = o.sz.parse().unwrap_or_default();
                let filled = (o.orig_sz.parse().unwrap_or(left) - left).max(Decimal::ZERO);
                walk.adopt(cloid, bot, &o.coin, o.is_buy, left, filled);
            }
        }
        walk.look(&seen, now);
        Some(walk)
    }
}

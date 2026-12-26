// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The accounts of the bots on the desk (`bot_ledger.rs` counts them): whose each fill is, what a bot made today and the
//! stop on its daily loss, and the market on which somebody else traded.

use super::bot_wall_desk::Fills;
use super::*;
use crate::bot_ledger::{Book, Stop, DAY_MS};
use crate::bot_memory::{BotFill, Mark};
use crate::bot_wall::Leave;
use crate::bots::{BotGrant, BotMode};
use hl_core::candles::Interval;
use rust_decimal::prelude::{FromPrimitive, ToPrimitive};

/// The position of the account and the sum of its parts may differ this long: a fill may still be on its way.
const DRIFT_MS: u64 = 10_000;
/// After this long of a position whose loss of the day cannot be told, a person is told.
const BLIND_TOLD_MS: u64 = 60_000;
/// The price of midnight is the mark when the desk looks within this; later it is read from the candles.
const MIDNIGHT_MS: u64 = 60_000;
const ASK_MARK_EVERY_MS: u64 = 15_000;
/// A mark that came longer than this before 00:00 UTC says nothing of the day that began then. (Every source of marks
/// is read more often than this: the slowest, the list of markets, every 10 minutes.)
const MARK_OLD_MS: u64 = 15 * 60_000;

#[derive(Default)]
pub(super) struct Accounts {
    pub(super) book: Book,
    /// the funding payments of the bots, each with its part of the account's
    pub(super) fundings: VecDeque<(u32, hl_core::funding::FundingPayment)>,
    /// when the position of a market last changed, and since when its parts do not add up
    changed: HashMap<String, u64>,
    /// when an order of a bot last made its position on a market smaller
    reduced: HashMap<(u32, String), u64>,
    drift: HashMap<(u32, String), u64>,
    asked_mark_ms: u64,
}

/// What a bot has on one side of a market for an order that only closes ([`Core::bot_reduce_room`]).
pub(super) struct Room {
    /// what others hold there, in the direction such an order closes
    pub(super) others: Decimal,
    /// what of the bot's own is being closed this moment
    pub(super) closing: Decimal,
    /// what such an order may be as large as
    pub(super) own: Decimal,
}

impl Core {
    pub(super) fn is_perp(&self, coin: &str) -> bool {
        self.universe.get(coin).is_none_or(|m| !m.is_spot())
    }

    /// The one bot a market belongs to now. The bot that is on it keeps it until it has left; with nobody on it, it
    /// is the bot's whose token names it. A bot whose token names no market has every market that is not named for
    /// another: one such bot has them all, and of several a market is nobody's until one of them trades there.
    pub(super) fn bot_of_market(&self, coin: &str) -> Option<BotGrant> {
        let on = self.bot_on_market(None, coin);
        // (the bots of this world as the desk knows them: in a sandbox, the ones it has heard of)
        let known = self.bot_watched();
        let here: Vec<&BotGrant> = known.iter().filter(|g| g.coin_allowed(coin)).collect();
        if let Some(on) = here.iter().find(|g| Some(g.id) == on) {
            return Some((*on).clone());
        }
        let named = here.iter().filter(|g| !g.coins.is_empty());
        if let Some(named) = named.min_by_key(|g| g.id) {
            return Some((*named).clone());
        }
        match here.as_slice() {
            [only] => Some((*only).clone()),
            _ => None,
        }
    }

    /// A bot that is on this market, other than `but`: it holds something there, an order of its rests or is on its
    /// way there, or an engine of its works there. Read from what the bots did and not from the list of tokens: a
    /// sandbox has no such list, and the rule holds there as well.
    ///
    /// A bot that was removed is on no market: what it left (a position, the stops that close it) is the account's
    /// from then on, and it held its market against every other bot, for as long as the position stood and over a
    /// restart of a LIVE desk. A desk knows the removed by its list of tokens; a sandbox, which has no list, by the
    /// word of the desk (`kerfRemoved`).
    pub(super) fn bot_on_market(&self, but: Option<u32>, coin: &str) -> Option<u32> {
        let listed: Option<HashSet<u32>> = self
            .bots
            .watch
            .roster
            .lock()
            .ok()
            .filter(|roster| !roster.is_empty())
            .map(|roster| roster.iter().map(|g| g.id).collect());
        let removed = |bot: &u32| {
            self.bots.gone.contains(bot) || listed.as_ref().is_some_and(|ids| !ids.contains(bot))
        };
        let other = |bot: &u32| Some(*bot) != but && !removed(bot);
        let holds = self.bots.net.iter();
        let mut holds = holds.filter(|((_, c), size)| c == coin && !size.is_zero());
        if let Some(((bot, _), _)) = holds.find(|((bot, _), _)| other(bot)) {
            return Some(*bot);
        }
        let orders = self.orders_view();
        let rests = orders.iter().filter(|o| o.coin == coin);
        let mut rests = rests.filter_map(|o| self.bot_owner(&o.cloid?));
        if let Some(bot) = rests.find(other) {
            return Some(bot);
        }
        let sent = self.bots.opening_in_flight();
        let mut sent = sent
            .iter()
            .filter(|bot| self.bots.opens_in_flight(**bot, coin));
        if let Some(bot) = sent.find(|bot| other(bot)) {
            return Some(*bot);
        }
        self.bot_works_on(coin).into_iter().find(other)
    }

    /// Why this bot's order does not go to this market, by the rule that a market is one bot's, or None. `closes`:
    /// the order only reduces. A bot is never kept from closing what it holds itself.
    pub(super) fn bot_market_refusal(
        &self,
        grant: &BotGrant,
        coin: &str,
        closes: bool,
    ) -> Option<String> {
        if closes && !self.bot_v(grant.id, coin).is_zero() {
            return None;
        }
        // (asked before the list is held: it reads the list itself)
        let on = self.bot_on_market(Some(grant.id), coin);
        // A sandbox has no list of tokens: there the bots are the ones it has heard of, by a request of theirs or by
        // the desk's read of their day. With the list alone a PAPER bot with no list of markets took the market
        // another bot's token names, on a LIVE desk, under Chaos and in REPLAY.
        let roster = self.bot_watched();
        if let Some(on) = on {
            let known = roster.iter().find(|g| g.id == on).map(|g| g.name.clone());
            let heard = self.bots.names.get(&on).cloned();
            let name = known.or(heard).unwrap_or_else(|| "another bot".into());
            return Some(format!(
                "limit markets: {} is {name}'s right now: a market is one bot's at a time, and {name} has a position or an order there. It is free when {name} has left it",
                self.display_name(coin)
            ));
        }
        // nobody else is on it. A list that names the market is ahead of a bot with no list, also where that bot
        // was on the market first: it closes there and opens nothing more
        if !grant.coins.is_empty() {
            return None;
        }
        let named = roster
            .iter()
            .find(|g| g.id != grant.id && !g.coins.is_empty() && g.coin_allowed(coin))?;
        Some(format!(
            "limit markets: {coin} belongs to {}: a market is one bot's",
            named.name
        ))
    }

    pub(super) fn bot_world(&self) -> BotMode {
        if crate::replay_tape::active().is_some() {
            return BotMode::Replay;
        }
        match self.exec_mode {
            ExecMode::Live => BotMode::Live,
            ExecMode::Paper => BotMode::Paper,
        }
    }

    /// Builds the accounts anew from the file of the bots and the account's funding.
    pub(super) fn bot_accounts_restore(&mut self) {
        let memory = &self.bots.memory;
        let mut book = Book::default();
        let mut size = memory.net();
        for fill in &memory.fills {
            *size.entry((fill.bot, fill.coin.clone())).or_default() -= fill.signed();
        }
        for ((bot, coin), m) in &memory.marks {
            book.begin(*bot, coin, m.day, m.mark, m.earned);
        }
        for ((bot, coin), base) in size {
            if !base.is_zero() {
                book.past(bot, &coin, 0, base, None);
            }
        }
        let mut fills: Vec<&BotFill> = memory.fills.iter().collect();
        fills.sort_by_key(|f| (f.t, f.tid));
        for f in fills {
            let began = memory.marks.get(&(f.bot, f.coin.clone())).map(|m| m.day);
            if began.is_some_and(|day| f.t < day * DAY_MS) {
                book.past(f.bot, &f.coin, f.t, f.signed(), Some(f.px));
            } else {
                book.fill(f.bot, &f.coin, f.t, f.signed(), f.px, f.fee);
            }
        }
        for ((bot, coin), (sz, held)) in &memory.outside {
            let row = book.open(*bot, coin, now_ms() / DAY_MS);
            (row.outside, row.held) = (*sz, *held);
        }
        for (bot, stop) in &memory.stops {
            book.set_stop(*bot, *stop);
        }
        // a person's stop outlives a restart of the desk
        self.bots
            .watch
            .by_person
            .extend(memory.persons.iter().copied());
        self.bots.accounts.book = book;
        self.bots.accounts.fundings.clear();
        for payment in self.bots.fundings.clone() {
            self.bot_funding_parts(&payment);
        }
    }

    /// A fill of a bot's order, counted once.
    pub(super) fn bot_account_fill(&mut self, bot: u32, fill: &Fill) {
        let t = if fill.time_ms > 0 {
            fill.time_ms
        } else {
            now_ms()
        };
        let sz = if fill.is_buy { fill.sz } else { -fill.sz };
        self.bots
            .accounts
            .changed
            .insert(fill.coin.clone(), now_ms());
        self.bot_account_take(bot, &fill.coin, t, sz, fill.px, fill.fee.unwrap_or(0.0));
    }

    fn bot_account_take(
        &mut self,
        bot: u32,
        coin: &str,
        t: u64,
        sz: Decimal,
        px: Decimal,
        fee: f64,
    ) {
        let book = &mut self.bots.accounts.book;
        book.fill(bot, coin, t, sz, px, fee);
        let Some(row) = book.row(bot, coin) else {
            return;
        };
        // a fill of an earlier day changes what that day left
        if t < row.day * DAY_MS {
            let mark = Mark {
                day: row.day,
                mark: row.mark0,
                earned: row.earned,
            };
            self.bots.memory.note_mark(bot, coin, mark);
        }
    }

    /// The part of a funding payment that is each bot's.
    pub(super) fn bot_funding_parts(
        &mut self,
        payment: &hl_core::funding::FundingPayment,
    ) -> Vec<(u32, hl_core::funding::FundingPayment)> {
        let accounts = &mut self.bots.accounts;
        let mut parts = Vec::new();
        for bot in accounts.book.bots_on(&payment.coin) {
            let usdc =
                accounts
                    .book
                    .funding(bot, &payment.coin, payment.time, payment.usdc, payment.szi);
            if usdc.is_zero() {
                continue;
            }
            let mut part = payment.clone();
            part.szi = if payment.usdc.is_zero() {
                payment.szi
            } else {
                payment.szi * usdc / payment.usdc
            };
            part.usdc = usdc;
            let at = accounts
                .fundings
                .iter()
                .rposition(|(_, p)| p.time <= part.time)
                .map_or(0, |i| i + 1);
            accounts.fundings.insert(at, (bot, part.clone()));
            if accounts.fundings.len() > bots_desk::MAX_FUNDINGS {
                accounts.fundings.pop_front();
            }
            parts.push((bot, part));
        }
        parts
    }

    // ---- somebody else on the market of a bot ----

    /// A fill of the account that no bot sent.
    pub(super) fn bot_foreign_fill(&mut self, fill: &Fill) {
        if !self.is_perp(&fill.coin) {
            return;
        }
        self.bots
            .accounts
            .changed
            .insert(fill.coin.clone(), now_ms());
        let Some(grant) = self.bot_of_market(&fill.coin) else {
            return;
        };
        if self.bots.accounts.book.row(grant.id, &fill.coin).is_none() {
            return;
        }
        let sz = if fill.is_buy { fill.sz } else { -fill.sz };
        self.bot_outside(&grant, &fill.coin, sz, fill.px, fill.tid, fill.time_ms);
    }

    fn bot_outside(
        &mut self,
        grant: &BotGrant,
        coin: &str,
        sz: Decimal,
        px: Decimal,
        tid: u64,
        t: u64,
    ) {
        let now = now_ms();
        let t = if t > 0 { t } else { now };
        let before = self.bot_kept_off(grant.id, coin);
        let eaten = self.bots.accounts.book.outside(grant.id, coin, sz);
        if !eaten.is_zero() {
            // the account's trade took from the bot's position: at its price, its fee is not the bot's
            self.bots.memory.note_fill(BotFill {
                tid,
                oid: 0,
                bot: grant.id,
                cloid: String::new(),
                coin: coin.to_string(),
                buy: eaten.is_sign_positive(),
                px,
                sz: eaten.abs(),
                crossed: false,
                fee: 0.0,
                builder_fee: 0.0,
                pnl: 0.0,
                t,
            });
            *self
                .bots
                .net
                .entry((grant.id, coin.to_string()))
                .or_default() += eaten;
            self.bot_account_take(grant.id, coin, t, eaten, px, 0.0);
        }
        self.bot_note_outside(grant.id, coin);
        let held = self.bot_kept_off(grant.id, coin);
        let outside = self.bot_outside_of(grant.id, coin);
        let v = self.bot_v(grant.id, coin);
        self.bot_event(
            grant.id,
            &json!({ "event": if held { "outside" } else { "outside_gone" }, "coin": coin,
                "szi": px::wire(sz), "position": px::wire(v), "outside": px::wire(outside) }),
        );
        if !held {
            return;
        }
        if !before {
            let name = self.display_name(coin);
            // A bot a person stopped opens nothing anywhere, and the person knows it: their own trade on its market
            // (a proposal they confirmed, an order by hand) is no alarm. It is told as a note, with what it means for
            // the day the bot is resumed. The count is the same either way: the trade is not the bot's.
            let stopped = self.bots.watch.by_person.contains(&grant.id) || grant.kept.by_person;
            if stopped {
                self.alert(
                    AlertLevel::Info,
                    coin,
                    format!("{}: a trade on {name} that is not this bot's. The bot is stopped; once resumed, it opens nothing on {name} until that position is closed.", grant.name),
                );
            } else {
                self.alert(
                    AlertLevel::Critical,
                    coin,
                    format!("{}: a trade on {name} that is not this bot's. The bot opens nothing there until you let it go on.", grant.name),
                );
            }
        }
        // what it has there to open with is canceled; its stops stay while it holds something
        let (reply, _) = oneshot::channel();
        let action = json!({ "type": "kerfExit", "coins": [coin], "flatten": false, "keep_reduce_only": !v.is_zero() });
        self.bot_exit(grant, &action, reply, now);
    }

    fn bot_note_outside(&mut self, bot: u32, coin: &str) {
        if let Some(row) = self.bots.accounts.book.row(bot, coin) {
            let (sz, held) = (row.outside, row.held);
            self.bots.memory.note_outside(bot, coin, sz, held);
        }
    }

    pub(super) fn bot_outside_of(&self, bot: u32, coin: &str) -> Decimal {
        self.bots
            .accounts
            .book
            .row(bot, coin)
            .map_or(Decimal::ZERO, |r| r.outside)
    }

    /// Is the bot kept from opening on this market because of somebody else's trade?
    pub(super) fn bot_kept_off(&self, bot: u32, coin: &str) -> bool {
        self.bots
            .accounts
            .book
            .row(bot, coin)
            .is_some_and(|r| r.held || !r.outside.is_zero())
    }

    /// The account's position there, when the desk knows it as of `since`.
    pub(super) fn bot_known_position(&self, coin: &str, since: u64) -> Option<Decimal> {
        if self.exec_mode == ExecMode::Live {
            let dex = hip3::split_coin(coin).0;
            if self.dex_requested_ms.get(dex).is_none_or(|t| *t <= since) {
                return None;
            }
        }
        Some(self.position_of(coin))
    }

    /// Whether the position of the account on a market is the bot's own by its ledger and what is outside of it, with
    /// nothing over: a fill the desk has not counted yet would show as a rest. `None` while the desk has not read the
    /// account on the market's dex.
    pub(super) fn bot_position_adds_up(&self, bot: u32, coin: &str) -> Option<bool> {
        let held = self.bot_known_position(coin, 0)?;
        Some(held == self.bot_ledger(bot, coin) + self.bot_outside_of(bot, coin))
    }

    /// A removed bot left a position, and the account holds nothing on that side any more: the person closed it. The
    /// count of the removed bot does not say so, because nobody's trade is taken off it once it is out of the list, so
    /// its stops stayed and would have closed what is opened there next. (A bot of the list: its count follows the
    /// account, see [`Self::bot_positions_agree`].)
    pub(super) fn bot_gone_and_closed(&self, bot: u32, coin: &str) -> bool {
        let left = self.bot_ledger(bot, coin);
        if left.is_zero() || self.bot_watched().iter().any(|g| g.id == bot) {
            return false;
        }
        // (LIVE: by a read of the account after the last fill there, not one that a fill may be missing from)
        let changed = self.bots.accounts.changed.get(coin).copied();
        self.bot_known_position(coin, changed.unwrap_or_default() + 2_000)
            .is_some_and(|held| held.is_zero() || (held > Decimal::ZERO) != (left > Decimal::ZERO))
    }

    /// The first order of a bot on a market: what the account holds there already is not the bot's. While the desk has
    /// not read the account on the market's dex (a HIP-3 dex nobody traded yet) the market is not opened: the dex is
    /// asked for and the order waits for it (see [`Self::bot_unread`]).
    pub(super) fn bot_account_open(&mut self, grant: &BotGrant, coin: &str, now: u64) {
        if self.bots.accounts.book.row(grant.id, coin).is_some() {
            return;
        }
        let perp = self.is_perp(coin);
        let held = if perp {
            match self.bot_known_position(coin, 0) {
                Some(held) => held,
                None => {
                    self.poll.touch(hip3::split_coin(coin).0, now);
                    return;
                }
            }
        } else {
            Decimal::ZERO
        };
        self.bots.accounts.book.open(grant.id, coin, now / DAY_MS);
        if !perp {
            return;
        }
        let others = held - self.bot_v(grant.id, coin);
        if !others.is_zero() {
            self.bots
                .accounts
                .book
                .open(grant.id, coin, now / DAY_MS)
                .outside = others;
            self.bot_note_outside(grant.id, coin);
        }
    }

    /// The position of the account is the bot's and what is outside of it: what does not add up for long is somebody
    /// else's (a trade while KERF was closed).
    fn bot_positions_agree(&mut self, grant: &BotGrant, now: u64) {
        let coins: Vec<String> = self
            .bots
            .accounts
            .book
            .rows(grant.id)
            .map(|(coin, _)| coin.to_string())
            .collect();
        for coin in coins {
            if !self.is_perp(&coin) {
                continue;
            }
            let key = (grant.id, coin.clone());
            let changed = self
                .bots
                .accounts
                .changed
                .get(&coin)
                .copied()
                .unwrap_or_default();
            let Some(held) = self.bot_known_position(&coin, changed + 2_000) else {
                continue;
            };
            let v = self.bot_v(grant.id, &coin);
            let rest = held - v - self.bot_outside_of(grant.id, &coin);
            if rest.is_zero() || now.saturating_sub(changed) < DRIFT_MS {
                self.bots.accounts.drift.remove(&key);
                continue;
            }
            let since = *self.bots.accounts.drift.entry(key.clone()).or_insert(now);
            if now.saturating_sub(since) < DRIFT_MS {
                continue;
            }
            let Some(px) = Decimal::from_f64(self.bot_mark(&coin)).filter(|px| !px.is_zero())
            else {
                continue;
            };
            self.bots.accounts.drift.remove(&key);
            // no fill names it: a number of our own, apart from the exchange's
            let tid = u64::MAX - now;
            self.bot_outside(grant, &coin, rest, px, tid, now);
        }
    }

    // ---- the day ----

    /// The mark of the desk, unless it is of the day before. After a night asleep or without a connection the price of
    /// 00:00 UTC can come before the first new mark: the evening's mark against it is a loss (or a gain) nobody had, and
    /// it stopped the bot and closed its position.
    fn bot_mark_of_day(&self, coin: &str, now: u64) -> Option<f64> {
        let heard = self.mark_ms.get(coin).copied().unwrap_or(self.started_ms);
        let start = now - now % DAY_MS;
        Some(self.bot_mark(coin)).filter(|px| *px > 0.0 && heard + MARK_OLD_MS >= start)
    }

    /// The mark at 00:00 UTC of this day, as far as the desk knows it.
    fn bot_midnight_mark(&self, coin: &str, now: u64) -> Option<f64> {
        let start = now - now % DAY_MS;
        if now - start < MIDNIGHT_MS {
            if let Some(px) = self.bot_mark_of_day(coin, now) {
                return Some(px);
            }
        }
        self.candle_cache
            .get(&(coin.to_string(), Interval::H1))
            .and_then(|(_, candles)| candles.iter().find(|c| c.t == start))
            .map(|c| c.o)
    }

    /// Begins the day of 00:00 UTC on every market of the bots that still counts the day before: once a second, and at
    /// every order that opens, which can come before the first look of the new day.
    pub(super) fn bot_day_begin(&mut self, now: u64) {
        let day = now / DAY_MS;
        let wanted: Vec<String> = self
            .bots
            .accounts
            .book
            .keys()
            .into_iter()
            .filter(|(bot, coin)| {
                self.bots
                    .accounts
                    .book
                    .row(*bot, coin)
                    .is_some_and(|r| r.asks_mark(day))
            })
            .map(|(_, coin)| coin)
            .collect();
        let marks: HashMap<String, f64> = wanted
            .iter()
            .filter_map(|coin| Some((coin.clone(), self.bot_midnight_mark(coin, now)?)))
            .collect();
        let missing: Vec<&String> = wanted.iter().filter(|c| !marks.contains_key(*c)).collect();
        if !missing.is_empty()
            && now.saturating_sub(self.bots.accounts.asked_mark_ms) >= ASK_MARK_EVERY_MS
        {
            for coin in missing {
                self.fetch_candles(coin, Interval::H1);
            }
            self.bots.accounts.asked_mark_ms = now;
        }
        let begun = self
            .bots
            .accounts
            .book
            .roll(day, |coin| marks.get(coin).copied());
        for (bot, coin, mark, earned) in begun {
            let mark = Mark { day, mark, earned };
            self.bots.memory.note_mark(bot, &coin, mark);
        }
    }

    /// A bot holds a position and its loss of the day cannot be told (no price, no mark of 00:00
    /// UTC): it opens nothing meanwhile, and after a minute of it a person is told once.
    fn bot_blind(&mut self, grant: &BotGrant, now: u64) {
        if !self
            .bots
            .accounts
            .book
            .rows(grant.id)
            .any(|(_, r)| !r.v.is_zero())
        {
            self.bots.watch.blind.remove(&grant.id);
            return;
        }
        let (since, told) = *self
            .bots
            .watch
            .blind
            .entry(grant.id)
            .or_insert((now, false));
        if !told && now.saturating_sub(since) >= BLIND_TOLD_MS {
            self.bots.watch.blind.insert(grant.id, (since, true));
            self.alert(
                AlertLevel::Critical,
                "",
                format!(
                    "{} holds a position and the desk cannot tell its loss of today (no price of its market): its daily loss limit of ${:.2} is not watched, it opens nothing until it is; close it from Bots (F8) if the market is gone",
                    grant.name, grant.limits.max_day_loss_usd
                ),
            );
        }
    }

    /// The account on this market's dex is not read yet, so what of it is somebody else's cannot be told.
    fn bot_unread(&self, bot: u32, coin: &str) -> Option<String> {
        (self.bots.accounts.book.row(bot, coin).is_none() && self.is_perp(coin)).then(|| {
            format!("the desk is still reading the account's positions on the dex of {coin}: ask again in a few seconds")
        })
    }

    /// What the bot made today; none while a price of it is not known.
    pub(super) fn bot_day_pnl(&self, bot: u32, now: u64) -> Option<f64> {
        self.bots.accounts.book.day_pnl(bot, now / DAY_MS, |coin| {
            self.bot_mark_of_day(coin, now).unwrap_or(0.0)
        })
    }

    /// What the desk's file says of a bot (`BotGrant::kept`), taken once, when the bot is first seen here: a person's
    /// stop, and - in a world that keeps no file of its own (PAPER, a sandbox: their account starts anew with the
    /// process) - what the bot had lost today and whether that stopped it. So a restart of the desk neither lets a
    /// stopped bot go on nor starts its loss of the day from zero.
    pub(super) fn bot_kept_seen(&mut self, grant: &BotGrant) {
        self.bot_guest_seen(grant);
        // PAUSE BOTS of the desk, heard in a world that is another process: what the pause takes off there
        if !grant.kept.pause_all || self.ext_flags.is_paused() {
            self.bots.watch.pause_heard.remove(&grant.id);
        } else if self.bots.watch.pause_heard.insert(grant.id) {
            self.bot_pause_pull_of(grant.id, now_ms());
        }
        if !self.bots.watch.kept_seen.insert(grant.id) {
            return;
        }
        let kept = &grant.kept;
        if kept.by_person && self.bots.watch.by_person.insert(grant.id) {
            // the page reads who stopped a bot from the bot's own events, and those start anew with the process
            self.bot_event(
                grant.id,
                &json!({ "event": "stopped", "by": "a person", "before_restart": true }),
            );
        }
        // LIVE keeps its fills and its stops in a file of its own, and counts the day from them
        if self.bots.memory.keeps() || !(kept.day_loss || kept.lost_usd > 0.0) {
            return;
        }
        if self.bots.accounts.book.stop_of(grant.id) == Stop::default() {
            self.bots.accounts.book.set_stop(
                grant.id,
                Stop {
                    stopped: kept.day_loss,
                    day: kept.day,
                    from: kept.lost_usd,
                },
            );
        }
    }

    /// Once a second, before the other looks at the bots: the new day, the positions, the loss of the day.
    pub(super) fn bot_accounts_tick(&mut self, grants: &[BotGrant], now: u64) {
        self.bot_day_begin(now);
        for grant in grants {
            self.bot_kept_seen(grant);
            self.bot_positions_agree(grant, now);
            if let Some(pnl) = self.bot_day_pnl(grant.id, now) {
                self.bots.wall.flow.sample(grant.id, pnl, now);
            }
            self.bot_day_loss_look(grant, now);
        }
    }

    /// Stops a bot that has lost its limit of the day by the prices the desk has now: looked at once a second, and at
    /// every order that opens (a second is enough for a fast bot to open far past the limit).
    pub(super) fn bot_day_loss_look(&mut self, grant: &BotGrant, now: u64) {
        let limit = grant.limits.max_day_loss_usd;
        if limit <= 0.0 || self.bots.accounts.book.stop_of(grant.id).stopped {
            return;
        }
        let Some(pnl) = self.bot_day_pnl(grant.id, now) else {
            self.bot_blind(grant, now);
            return;
        };
        self.bots.watch.blind.remove(&grant.id);
        let lost = self.bots.accounts.book.lost(grant.id, now / DAY_MS, pnl);
        if lost < limit {
            return;
        }
        self.bot_set_stop(
            grant.id,
            Stop {
                stopped: true,
                day: now / DAY_MS,
                from: 0.0,
            },
        );
        self.alert(
            AlertLevel::Critical,
            "",
            format!(
                "{} lost ${lost:.2} today, its limit is ${limit:.2}: it opens nothing until you let it go on",
                grant.name
            ),
        );
        self.bot_event(
            grant.id,
            &json!({ "event": "day_loss", "lost_usd": lost, "limit_usd": limit, "day_pnl_usd": pnl }),
        );
    }

    fn bot_set_stop(&mut self, bot: u32, stop: Stop) {
        self.bots.accounts.book.set_stop(bot, stop);
        self.bots.memory.note_stop(bot, stop);
    }

    /// What a stopped bot leaves on the market is taken off as its token says. Its orders that open are taken off
    /// whatever the token says: `day_loss: "stay"` is read from a file, and with it a bot stopped by the loss of its
    /// day left its resting entries in the book, to open after the stop. What only closes stays, and so does the
    /// position.
    pub(super) fn bot_stop_leave(&self, grant: &BotGrant) -> Leave {
        if self.bots.accounts.book.stop_of(grant.id).stopped {
            match grant.limits.day_loss {
                Leave::Stay => Leave::Cancel,
                said => said,
            }
        } else {
            Leave::Stay
        }
    }

    /// Why this bot may open nothing on this market now, by its own account.
    pub(super) fn bot_account_refusal(
        &self,
        grant: &BotGrant,
        coin: &str,
        now: u64,
    ) -> Option<(&'static str, String)> {
        let limit = grant.limits.max_day_loss_usd;
        if grant.mode == BotMode::Live && grant.limits.unchecked {
            return Some(("limits", crate::bot_wall::UNCHECKED.into()));
        }
        // the desk's file says so too (`BotGrant::kept`): it is read before the door opens, and a restart keeps it
        if self.bots.watch.by_person.contains(&grant.id) || grant.kept.by_person {
            return Some((
                crate::bot_wall::RULE_STOPPED,
                "this bot was stopped by a person in the desk: it opens nothing until a person resumes it there".into(),
            ));
        }
        if self.bots.accounts.book.stop_of(grant.id).stopped || grant.kept.day_loss {
            return Some((
                "day_loss",
                format!("this bot reached its daily loss limit of ${limit:.2}: a person lets it go on in the desk"),
            ));
        }
        if limit > 0.0 {
            if self
                .bots
                .accounts
                .book
                .rows(grant.id)
                .any(|(_, r)| r.asks_mark(now / DAY_MS))
            {
                return Some((
                    "day_loss",
                    "the desk is still reading what this bot's position was worth at 00:00 UTC, and cannot tell its loss of today: ask again in a few seconds".into(),
                ));
            }
            if self.bots.watch.blind.contains_key(&grant.id) {
                return Some((
                    "day_loss",
                    "the desk has no price of a market this bot holds and cannot tell its loss of today: it opens nothing until it can".into(),
                ));
            }
        }
        if let Some(text) = self.bot_unread(grant.id, coin) {
            return Some((crate::bot_wall::RULE_OUTSIDE, text));
        }
        if self.bot_kept_off(grant.id, coin) {
            let outside = self.bot_outside_of(grant.id, coin);
            let what = if outside.is_zero() {
                "somebody else traded on this market and changed this bot's position: a person lets it go on in the desk".to_string()
            } else {
                format!("the account holds {} of {coin} that is not this bot's: close it, a market is one bot's", px::wire(outside))
            };
            return Some((crate::bot_wall::RULE_OUTSIDE, what));
        }
        None
    }

    /// The bot's own trade changes what it holds.
    pub(super) fn bot_net_add(&mut self, bot: u32, coin: &str, signed: Decimal) {
        let key = (bot, coin.to_string());
        let net = self.bots.net.entry(key.clone()).or_default();
        let smaller = !net.is_zero() && net.is_sign_positive() != signed.is_sign_positive();
        *net += signed;
        if smaller {
            self.bots.accounts.reduced.insert(key, now_ms());
        }
    }

    /// Whether an order of the bot closed something here moments ago: answered so, or by its fill.
    fn bot_just_reduced(&self, bot: u32, coin: &str, is_buy: bool, now: u64) -> bool {
        let reduced = self.bots.accounts.reduced.get(&(bot, coin.to_string()));
        !self.bots.wall.coming(bot, coin, is_buy).is_zero()
            || reduced.is_some_and(|t| now.saturating_sub(*t) < DRIFT_MS)
    }

    /// What an order of the bot that only closes has to close on its side of a market: the bot's own part of the
    /// position, less what is being closed this moment, and for a trigger what its resting entries may still open.
    pub(super) fn bot_reduce_room(&self, bot: u32, coin: &str, is_buy: bool, fills: Fills) -> Room {
        let closes = |size: Decimal| (if is_buy { -size } else { size }).max(Decimal::ZERO);
        let others = closes(self.bot_outside_of(bot, coin));
        let held = closes(self.bot_ledger(bot, coin));
        // an exit closes all the bot holds
        let closing = match self.bot_closing(bot, &[coin.to_string()]) {
            true => held,
            false => self.bots.wall.closing(bot, coin, is_buy).min(held),
        };
        // a stop may come before the fill of its entry is heard
        let entries = match fills {
            Fills::AtItsPrice => self.bots.wall.opening(bot, coin, !is_buy),
            Fills::AtOnce | Fills::Resting => Decimal::ZERO,
        };
        Room {
            others,
            closing,
            own: held - closing + entries,
        }
    }

    /// A reduce-only order is counted by the exchange from the position of the account. Where somebody else holds a part
    /// of it, the bot closes its own part and no more: what its orders were answered to have filled is off it, and what is
    /// on its way to close it (an order of its own that may fill as it arrives, a close of its exit) is not closed twice.
    pub(super) fn bot_reduce_refusal(
        &mut self,
        grant: &BotGrant,
        coin: &str,
        is_buy: bool,
        sz: Decimal,
        fills: Fills,
        now: u64,
    ) -> Option<String> {
        self.bot_account_open(grant, coin, now);
        if let Some(text) = self.bot_unread(grant.id, coin) {
            return Some(text);
        }
        let Room {
            others,
            closing,
            own,
        } = self.bot_reduce_room(grant.id, coin, is_buy, fills);
        let closed = self.bot_just_reduced(grant.id, coin, is_buy, now);
        // nobody else is known there: the exchange counts it. But when all the bot had is closed or being closed this
        // moment, a trade of somebody else's may not be heard yet, and a second close would take from that
        let again = fills == Fills::AtOnce && own.is_zero() && (closed || !closing.is_zero());
        if (others.is_zero() && !again) || sz <= own {
            return None;
        }
        let mut text = format!(
            "reduce-only {} is more than the {} of {coin} this bot holds",
            px::wire(sz),
            px::wire(own)
        );
        if !closing.is_zero() {
            text += &format!(
                " ({} more is being closed already, that order has no answer yet)",
                px::wire(closing)
            );
        } else if closed {
            text += " (an order of its own has just closed)";
        }
        if !others.is_zero() {
            text += ": the rest of the account's position is not its own";
        }
        Some(text)
    }

    /// A person lets a bot go on: after its daily loss (counted anew from here) and after somebody else's trade.
    pub(super) fn bot_resume(&mut self, bot: u32) -> Result<Value, String> {
        let now = now_ms();
        self.bots.watch.by_person.remove(&bot);
        self.bots.memory.note_person(bot, false);
        let mut still = Vec::new();
        let coins: Vec<String> = self
            .bots
            .accounts
            .book
            .rows(bot)
            .filter(|(_, r)| r.held || !r.outside.is_zero())
            .map(|(coin, _)| coin.to_string())
            .collect();
        for coin in coins {
            let row = self.bots.accounts.book.open(bot, &coin, now / DAY_MS);
            row.held = false;
            if !row.outside.is_zero() {
                still.push(json!({ "coin": coin, "outside": px::wire(row.outside) }));
            }
            self.bot_note_outside(bot, &coin);
        }
        if self.bots.accounts.book.stop_of(bot).stopped {
            let Some(pnl) = self.bot_day_pnl(bot, now) else {
                return Err("the desk does not know this bot's result of today yet: try again in a few seconds".into());
            };
            self.bot_set_stop(
                bot,
                Stop {
                    stopped: false,
                    day: now / DAY_MS,
                    from: pnl.min(0.0),
                },
            );
        }
        self.bot_event(bot, &json!({ "event": "resumed", "still_outside": still }));
        Ok(json!({ "ok": true, "still_outside": still }))
    }

    /// The bot's money, for `kerfLimits`.
    pub(super) fn bot_money_view(&self, bot: u32, now: u64) -> Value {
        let book = &self.bots.accounts.book;
        let pnl = self.bot_day_pnl(bot, now);
        let (mut fees, mut funding) = (0.0, 0.0);
        for (_, row) in book.rows(bot).filter(|(_, r)| r.day >= now / DAY_MS) {
            fees += row.fees();
            funding += row.funding();
        }
        json!({ "pnl_usd": pnl, "fee_usd": fees, "funding_usd": funding,
            "lost_usd": pnl.map(|p| book.lost(bot, now / DAY_MS, p)),
            "stopped": book.stop_of(bot).stopped,
            "all_pnl_usd": book.all_pnl(bot, |coin| self.bot_mark(coin)) })
    }

    /// The positions a bot is told of: what its own orders left it, in the exchange's shape.
    pub(super) fn bot_positions(&self, bot: u32) -> Vec<PositionView> {
        let account = self.positions_view();
        let mut own: Vec<PositionView> = self
            .bots
            .net
            .iter()
            .filter(|((b, coin), v)| *b == bot && !v.is_zero() && self.is_perp(coin))
            .map(|((_, coin), v)| {
                let mark = self.bot_mark(coin);
                let size = v.to_f64().unwrap_or(0.0);
                let there = account.iter().find(|p| p.coin == *coin);
                let whole = there
                    .and_then(|p| p.szi.parse::<Decimal>().ok())
                    .unwrap_or_default();
                if let Some(p) = there.filter(|_| whole == *v) {
                    return p.clone();
                }
                let entry = self
                    .bots
                    .accounts
                    .book
                    .row(bot, coin)
                    .and_then(|r| r.entry)
                    .or(there.map(|p| p.entry_px))
                    .unwrap_or(mark);
                let lever = there
                    .and_then(|p| p.leverage)
                    .unwrap_or_else(|| self.leverage_of(coin).0.value);
                let notional = mark * size.abs();
                PositionView {
                    coin: coin.clone(),
                    szi: px::wire(*v),
                    entry_px: entry,
                    mark_px: Some(mark),
                    notional: Some(notional),
                    upnl: Some((mark - entry) * size),
                    realized: None,
                    realized_open: None,
                    margin_used: Some(notional / f64::from(lever.max(1))),
                    // the exchange's is of the whole position
                    liquidation_px: None,
                    leverage: Some(lever),
                    cross: there.and_then(|p| p.cross),
                    adl_index: None,
                    adl_rank: None,
                }
            })
            .collect();
        own.sort_by(|a, b| a.coin.cmp(&b.coin));
        own
    }
}

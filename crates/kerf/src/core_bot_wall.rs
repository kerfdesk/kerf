// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The limits of the bots' tokens on the desk: every order of a bot passes here before it is signed, and a bot that went
//! silent or whose hours ended is taken off the market. The rules themselves are in `bot_wall.rs`.

use super::bots_desk::num;
use super::*;
use crate::bot_wall::{reached, Ask, Leave, Limits, Refusal};
use crate::bots::BotGrant;
use hl_core::actions::Cloid;
use rust_decimal::prelude::ToPrimitive;

const LOOK_EVERY_MS: u64 = 1_000;
/// What is still there after this long (the exchange did not answer, say) is taken off again.
const AGAIN_MS: u64 = 3_000;

/// What the desk watches of the bots' lives.
#[derive(Default)]
pub(crate) struct Watch {
    /// the tokens of the desk (`bots.rs` keeps them)
    pub(super) roster: crate::bots::Roster,
    /// when a bot last asked for something over `/info` or `/exchange`: a socket's ping is not a word of its strategy
    heard: HashMap<u32, u64>,
    /// when the desk first looked at a bot that has asked for nothing since KERF started: its silence is counted
    /// from there. Kept apart from `heard`: the desk's own look is no request of the bot, and a page that read it as
    /// one said "Your bot is connected" of a bot nobody had started
    seen: HashMap<u32, u64>,
    /// bots taken off the market, and when that was last tried
    taken_off: HashMap<u32, u64>,
    pub(super) looked_ms: u64,
    /// bots a person stopped in the desk: they open nothing until a person resumes them
    pub(super) by_person: std::collections::HashSet<u32>,
    /// bots whose line of the desk's file (`BotGrant::kept`) this core has taken: once a bot, when it is first seen
    pub(super) kept_seen: std::collections::HashSet<u32>,
    /// the bots whose grant said "PAUSE BOTS holds" where this core's own flags do not (a sandbox): each had its
    /// resting entries taken off once for that pause
    pub(super) pause_heard: std::collections::HashSet<u32>,
    /// bots with a position whose loss of the day cannot be told: since when, and whether a person was told
    pub(super) blind: HashMap<u32, (u64, bool)>,
    /// when a person was last told of a bot's exit far past the mark
    far_told: HashMap<u32, u64>,
    /// this core is a sandbox's (`sandbox.rs`): a PAPER desk in a process of its own, with no file of tokens
    pub(super) sandbox: bool,
    /// a sandbox's bots: the ones that asked it, each with the rights of its last request (the desk that passes
    /// the requests on sends them with every one, and reads each bot's day once a second). Without them the look
    /// of every second went over an empty list there: a silent bot, the end of its hours and its loss of the day
    /// took nothing off a PAPER bot of a LIVE desk, a bot under Chaos or a REPLAY bot
    pub(super) guests: HashMap<u32, BotGrant>,
}

impl Watch {
    /// The watch of a desk that has just started: nothing heard and nothing seen of any bot.
    #[cfg(test)]
    pub(super) fn as_just_started(&mut self) {
        self.heard.clear();
        self.seen.clear();
        self.taken_off.clear();
        self.looked_ms = 0;
    }

    pub(super) fn new() -> Self {
        Watch {
            roster: crate::bots::roster(),
            sandbox: crate::sandbox::secret().is_some(),
            ..Watch::default()
        }
    }
}

/// An order of a bot as its limits read it.
pub(super) struct Wanted<'a> {
    pub(super) coin: &'a str,
    pub(super) spot: bool,
    pub(super) is_buy: bool,
    pub(super) sz: Decimal,
    pub(super) px: Decimal,
    /// `t` of the order
    pub(super) kind: &'a Value,
}

/// When an order can fill.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Fills {
    /// as it arrives
    AtOnce,
    /// when somebody comes to it
    Resting,
    /// a trigger: when its price is reached
    AtItsPrice,
}

/// The levels of a side in a whole book of the exchange.
const WHOLE_BOOK: usize = 20;

impl Core {
    /// What the bot's own fills left it with on a market.
    pub(super) fn bot_v(&self, bot: u32, coin: &str) -> Decimal {
        self.bots
            .net
            .get(&(bot, coin.to_string()))
            .copied()
            .unwrap_or_default()
    }

    pub(super) fn bot_mark(&self, coin: &str) -> f64 {
        self.universe
            .get(coin)
            .and_then(|m| m.ctx)
            .map(|c| c.mark_px)
            .filter(|px| *px > 0.0)
            .or_else(|| self.mid_of(coin))
            .unwrap_or(0.0)
    }

    /// What an order of `size` coins on `coin` is worth on the market: the one count of every dollar limit
    /// ([`crate::worth`]). None: the market has no price yet.
    pub(super) fn market_usd(&self, coin: &str, size: f64, order: Written) -> Option<f64> {
        crate::worth::order_usd(size, Some(self.bot_mark(coin)), order)
    }

    /// The most the bot's positions may come to on all its markets but one, USD; the market whose price nobody knows when
    /// there is one.
    pub(super) fn bot_others_usd(&self, bot: u32, but: &str) -> Result<f64, String> {
        let mut coins: HashSet<&str> = self.bots.wall.coins(bot);
        coins.extend(
            self.bots
                .net
                .keys()
                .filter(|(b, _)| *b == bot)
                .map(|(_, coin)| coin.as_str()),
        );
        coins
            .into_iter()
            .filter(|coin| *coin != but)
            .map(|coin| {
                let worst = self.bots.wall.worst(bot, coin, self.bot_v(bot, coin));
                let mark = self.bot_mark(coin);
                if mark <= 0.0 && !worst.is_zero() {
                    return Err(self.display_name(coin));
                }
                Ok(worst.to_f64().unwrap_or(f64::INFINITY) * mark)
            })
            .sum()
    }

    /// Whether the price limit would refuse an order only because the book shows too few levels to fill it.
    pub(super) fn bot_book_short(&self, limits: &Limits, coin: &str, wire: &Value) -> bool {
        let rests = match wire.pointer("/t/limit/tif").and_then(Value::as_str) {
            Some("Ioc") => false,
            Some("Gtc") => true,
            _ => return false,
        };
        let field = |k: &str| wire.get(k).and_then(super::bots_desk::decimal);
        let (Some(px), Some(sz), Some(book)) = (field("p"), field("s"), self.books.get(coin))
        else {
            return false;
        };
        let is_buy = wire.get("b").and_then(Value::as_bool).unwrap_or(false);
        let mark = self.bot_mark(coin);
        let shown = if is_buy { &book.asks } else { &book.bids }.len();
        shown < WHOLE_BOOK
            && limits.max_price_bps > 0.0
            && mark > 0.0
            && !book.sweep(is_buy, sz, Some(px)).complete
            && reached(book, is_buy, sz, px, rests)
                .is_some_and(|at| (at - mark).abs() / mark * 1e4 > limits.max_price_bps)
    }

    /// A reduce-only order is never held back by its price (it closes, and in a fall the mark runs too), but one that
    /// would trade past the token's price limit is told to a person, at most once a minute a bot: a stolen token could
    /// close into its thief's own orders on a thin book.
    pub(super) fn bot_exit_far(&mut self, grant: &BotGrant, wanted: &Wanted, now: u64) {
        let limit = grant.limits.max_price_bps;
        let mark = self.bot_mark(wanted.coin);
        let rests = match wanted.kind.pointer("/limit/tif").and_then(Value::as_str) {
            Some("Ioc") => false,
            Some("Gtc") => true,
            _ => return,
        };
        if limit <= 0.0 || mark <= 0.0 {
            return;
        }
        let Some(at) = self
            .books
            .get(wanted.coin)
            .and_then(|book| reached(book, wanted.is_buy, wanted.sz, wanted.px, rests))
        else {
            return;
        };
        let past = if wanted.is_buy { at - mark } else { mark - at } / mark * 1e4;
        if past <= limit + 1e-6 {
            return;
        }
        self.bot_event(
            grant.id,
            &json!({ "event": "exit_far", "coin": wanted.coin, "bps_past_mark": past.round(), "max_price_bps": limit }),
        );
        if self
            .bots
            .watch
            .far_told
            .get(&grant.id)
            .is_some_and(|t| now.saturating_sub(*t) < 60_000)
        {
            return;
        }
        self.bots.watch.far_told.insert(grant.id, now);
        self.alert(
            AlertLevel::Critical,
            "",
            format!(
                "{} closes {} as far as {at}, {past:.0} bps past the mark {mark} (its limit for opening is {limit:.0} bps): if this is not the bot, renew its token in Bots (F8)",
                grant.name, wanted.coin
            ),
        );
    }

    /// The limits of the token on an order that can open. It is in the ledger from [`Core::bot_wall_sent`] on.
    pub(super) fn bot_wall_check(
        &mut self,
        grant: &BotGrant,
        wanted: &Wanted,
        now: u64,
    ) -> Result<(), String> {
        let refuse = |core: &mut Core, rule: &'static str, text: &str| {
            core.bots.wall.refuse(grant.id, rule);
            Err(Refusal::new(rule, text).to_string())
        };
        if wanted.spot && grant.coins.is_empty() {
            return refuse(
                self,
                "markets",
                "a bot trades spot only on the pairs its token names",
            );
        }
        let mark = self.bot_mark(wanted.coin);
        if mark <= 0.0
            && grant
                .limits
                .max_position_usd
                .max(grant.limits.max_total_usd)
                > 0.0
        {
            return refuse(
                self,
                "max_position",
                "the desk has no price of this market yet, so it cannot tell what the order is worth",
            );
        }
        self.bot_account_open(grant, wanted.coin, now);
        self.bot_day_begin(now);
        self.bot_day_loss_look(grant, now);
        if let Some((rule, text)) = self.bot_account_refusal(grant, wanted.coin, now) {
            return refuse(self, rule, &text);
        }
        if let Some((rule, text)) = self.bot_broker_refusal(grant.id, now) {
            return refuse(self, rule, &text);
        }
        self.bot_wall_look(now);
        let others = if grant.limits.max_total_usd > 0.0 {
            match self.bot_others_usd(grant.id, wanted.coin) {
                Ok(usd) => usd,
                Err(coin) => {
                    self.bots.wall.refuse(grant.id, "max_total");
                    return Err(format!("limit max_total: the desk has no price of {coin} yet, where this bot holds something, so it cannot tell what all its markets come to"));
                }
            }
        } else {
            0.0
        };
        let takes = match wanted.kind.pointer("/limit/tif").and_then(Value::as_str) {
            Some("Ioc") => Some(false),
            Some("Gtc") => Some(true),
            // a post-only order takes nothing, a trigger nothing yet
            _ => None,
        };
        let ask = Ask {
            bot: grant.id,
            coin: wanted.coin,
            is_buy: wanted.is_buy,
            sz: wanted.sz,
            mark,
            reached: takes.and_then(|rests| {
                let book = self.books.get(wanted.coin)?;
                reached(book, wanted.is_buy, wanted.sz, wanted.px, rests)
            }),
        };
        // A position on the other side gives an order room to turn it round, but not the part that is being closed at
        // this moment: `[close 5, buy 10]` in one batch was counted as 5 and left 10.
        let mut v = self.bot_v(grant.id, wanted.coin);
        if !v.is_zero() && v.is_sign_negative() == wanted.is_buy {
            let left = if self.bot_closing(grant.id, &[wanted.coin.to_string()]) {
                Decimal::ZERO
            } else {
                let leaving = self.bots.wall.leaving(grant.id, wanted.coin, wanted.is_buy);
                (v.abs() - leaving).max(Decimal::ZERO)
            };
            v = if wanted.is_buy { -left } else { left };
        }
        self.bots
            .wall
            .check(&grant.limits, &ask, v, others, now)
            .map_err(|refusal| refusal.to_string())
    }

    pub(super) fn bot_wall_sent(
        &mut self,
        bot: u32,
        cloid: Cloid,
        req_id: u64,
        wanted: &Wanted,
        now: u64,
    ) {
        let ask = Ask {
            bot,
            coin: wanted.coin,
            is_buy: wanted.is_buy,
            sz: wanted.sz,
            mark: 0.0,
            reached: None,
        };
        self.bots.wall.sent(cloid, req_id, &ask, now);
        self.bots.wall.flow.pulse_with(
            bot,
            "order",
            wanted.coin,
            Some(wanted.is_buy),
            None,
            crate::bot_flow::Detail {
                px: Some(wanted.px.normalize().to_string()),
                sz: Some(wanted.sz.normalize().to_string()),
                maker: None,
                pnl: None,
            },
            now,
        );
        let m0 = self
            .bots
            .decided
            .get(&cloid)
            .copied()
            .or_else(|| self.books.get(wanted.coin).and_then(|b| b.mid()));
        let way = super::bot_costs_desk::Way::of(wanted.kind);
        let est_bps = self.bot_estimate_bps(wanted.coin, wanted.is_buy, wanted.sz, way, now);
        let sz = to_f64(wanted.sz);
        let new = super::bot_costs_desk::New {
            bot,
            coin: wanted.coin,
            way,
            is_buy: wanted.is_buy,
            sz,
            m0,
            now,
            est_bps,
        };
        self.bots.costs.sent(cloid, new);
    }

    /// A reduce-only order of the bot goes out: what it fills is off the bot's ledger from the answer on, not from the fill
    /// on (an exit asked for in between would sell it again, from what a person holds there). A trigger waits for its price
    /// and is known by its fill.
    pub(super) fn bot_wall_reduces(
        &mut self,
        bot: u32,
        cloid: Cloid,
        req_id: u64,
        wanted: &Wanted,
        fills: Fills,
    ) {
        if fills == Fills::AtItsPrice {
            return;
        }
        let ask = Ask {
            bot,
            coin: wanted.coin,
            is_buy: wanted.is_buy,
            sz: wanted.sz,
            mark: 0.0,
            reached: None,
        };
        let takes = fills == Fills::AtOnce;
        self.bots.wall.sent_reducing(cloid, req_id, &ask, takes);
    }

    /// When this order can fill, by the book of now; a book nobody has seen may have its price.
    pub(super) fn bot_fills(&self, wanted: &Wanted) -> Fills {
        let Some(limit) = wanted.kind.get("limit") else {
            return Fills::AtItsPrice;
        };
        let crosses = |book| reached(book, wanted.is_buy, wanted.sz, wanted.px, true).is_some();
        match limit.get("tif").and_then(Value::as_str) {
            Some("Alo") => Fills::Resting,
            Some("Gtc") if !self.books.get(wanted.coin).is_none_or(crosses) => Fills::Resting,
            _ => Fills::AtOnce,
        }
    }

    /// An order of a bot has ended: what it cost is written down with the mid of now.
    pub(super) fn bot_cost_end(&mut self, cloid: &Cloid, alo_refused: bool) {
        let mid = self
            .bots
            .costs
            .coin_of(cloid)
            .and_then(|coin| self.books.get(&coin).and_then(|b| b.mid()));
        // an order that ended this long ago is forgotten: whose it was stays in its cloid (`bot_owner`)
        if let Some(old) = self.bots.costs.ended(cloid, alo_refused, mid) {
            self.bots.cloids.remove(&old);
            self.bots.decided.remove(&old);
        }
    }

    /// Orders that were let through and then not sent after all: the numbers after `before`.
    pub(super) fn bot_wall_unsent(&mut self, bot: u32, before: u64) {
        for n in before + 1..=self.bots.next {
            let cloid = make_cloid(0, super::bots_desk::BOT_LEG, (u64::from(bot) << 48) | n);
            self.bots.wall.forget(&cloid);
        }
    }

    /// The answer to a request, before anybody else reads it.
    pub(super) fn bot_wall_answer(&mut self, req_id: u64, result: &ExecResult) {
        let Some(cloid) = self.bots.wall.by_request(req_id) else {
            return;
        };
        let first = match result {
            ExecResult::Batch(each) => each.first().unwrap_or(result),
            one => one,
        };
        // LIVE: the order stays in the count until the exchange says what became of it (`core_bot_doubt.rs`)
        if self.bot_answer_lost(first) {
            return;
        }
        match first {
            // a transport error is no word of the exchange: the order may be there
            ExecResult::Rejected { kind, .. } if *kind != hl_engines::RejectKind::Transport => {
                let alo = *kind == hl_engines::RejectKind::WouldCross;
                self.bots.wall.forget(&cloid);
                self.bot_cost_end(&cloid, alo);
            }
            // an order that rests in part is told as resting: this one has ended
            ExecResult::Filled { total_sz, .. } => {
                self.bots.wall.over(&cloid, *total_sz);
                self.bot_cost_end(&cloid, false);
                // its fill is on the stream in a moment; when it is not, it is read
                let coin = self.bots.wall.uncounted(&cloid);
                if let Some(coin) = coin.filter(|_| self.exec_mode == ExecMode::Live) {
                    let now = now_ms();
                    self.fills_expected(cloid, &coin, *total_sz, false, now + 2_000, now);
                }
            }
            _ => self.bots.wall.answered(&cloid),
        }
    }

    /// The end of an order in the words of the exchange or the simulator, with how much of it filled.
    pub(super) fn bot_wall_over(&mut self, cloid: &Cloid, status: &str, filled: Decimal) {
        if !matches!(status, "open" | "triggered") {
            self.bots.wall.over(cloid, filled);
            self.bot_cost_end(cloid, false);
        }
    }

    /// A word of the bot itself.
    pub(super) fn bot_heard(&mut self, bot: u32, now: u64) {
        self.bots.watch.heard.insert(bot, now);
    }

    /// When the bot last asked or sent anything (the page's reads do not count).
    pub(super) fn bot_last_heard(&self, bot: u32) -> Option<u64> {
        self.bots.watch.heard.get(&bot).copied()
    }

    /// Is anything there that would be taken off?
    fn bot_has_left(&self, bot: u32, leave: Leave) -> bool {
        let orders = || self.bot_exit_orders(bot, &[]);
        // a work between two quotes, or held by PAUSE BOTS, has no order on the book and brings one back
        match leave {
            Leave::Stay => false,
            Leave::Cancel => {
                orders().iter().any(|o| !o.reduce_only) || self.bot_works_open(bot, &[], true)
            }
            Leave::Close => {
                !orders().is_empty()
                    || self.bot_works_open(bot, &[], false)
                    || !self.bot_exit_open(bot, &[], None).is_empty()
            }
        }
    }

    /// The bots of this world the desk knows: the ones of its list of tokens, and in a sandbox, which has no list,
    /// the ones that asked it or that the desk asked it about. The look of every second goes over them, and so does
    /// the rule of whose market a market is.
    pub(super) fn bot_watched(&self) -> Vec<BotGrant> {
        let mode = self.bot_world();
        let mut grants: Vec<BotGrant> = self
            .bots
            .watch
            .roster
            .lock()
            .map(|all| all.iter().filter(|g| g.mode == mode).cloned().collect())
            .unwrap_or_default();
        let guests = self.bots.watch.guests.values();
        grants.extend(guests.filter(|g| g.mode == mode).cloned());
        grants.sort_by_key(|g| g.id);
        grants.dedup_by_key(|g| g.id);
        grants
    }

    /// The first of [`Self::bot_watched`] that `which` takes: for a question that comes with every order, which a list of
    /// a hundred tokens copied each time made a slow one.
    pub(super) fn bot_watched_find<T>(
        &self,
        which: impl Fn(&BotGrant) -> bool,
        read: impl Fn(&BotGrant) -> T,
    ) -> Option<T> {
        let mode = self.bot_world();
        let roster = self.bots.watch.roster.lock().ok();
        let all = roster.as_deref().map_or(&[][..], |all| all);
        let listed = all.iter().filter(|g| g.mode == mode);
        let guests = self.bots.watch.guests.values().filter(|g| g.mode == mode);
        // (a bot of the list and of the guests is the list's)
        let guests = guests.filter(|g| !all.iter().any(|of| of.mode == mode && of.id == g.id));
        let found = listed.chain(guests).filter(|g| which(g));
        found.min_by_key(|g| g.id).map(read)
    }

    /// A request came with these rights. A sandbox keeps them as what it knows of the bot; a desk has its list.
    pub(super) fn bot_guest_seen(&mut self, grant: &BotGrant) {
        if !self.bots.watch.sandbox || self.bots.gone.contains(&grant.id) {
            return;
        }
        // (a request admitted before the bot was moved to another world does not bring the old rights back)
        let known = self.bots.watch.guests.get(&grant.id);
        if known.is_none_or(|known| known.world_epoch <= grant.world_epoch) {
            self.bots.watch.guests.insert(grant.id, grant.clone());
        }
    }

    /// Whether a person removed this bot. A desk knows it by its list of tokens, a sandbox by the desk's word
    /// (`kerfRemoved`); a request the door let in before that may be read after it.
    pub(super) fn bot_removed(&self, bot: u32) -> bool {
        let roster = self.bots.watch.roster.lock();
        self.bots.gone.contains(&bot)
            || roster.is_ok_and(|all| !all.is_empty() && !all.iter().any(|g| g.id == bot))
    }

    /// The rights of a request as they are now: what a person changed while it was on its way, or waited for a book
    /// or a leverage, holds for it too. A bot the desk does not know is taken at its request's word.
    pub(super) fn bot_grant_now(&self, asked: BotGrant) -> BotGrant {
        self.bot_grant_here(asked.id).unwrap_or(asked)
    }

    /// Once a second: the bots that went silent and the ones whose hours ended.
    pub(super) fn bot_watch(&mut self, now: u64) {
        if now.saturating_sub(self.bots.watch.looked_ms) < LOOK_EVERY_MS || !self.bot_ready() {
            return;
        }
        self.bots.watch.looked_ms = now;
        let grants = self.bot_watched();
        self.bot_accounts_tick(&grants, now);
        for grant in grants {
            let watch = &mut self.bots.watch;
            // a bot that has said nothing since KERF started is counted from here
            let heard = match watch.heard.get(&grant.id) {
                Some(heard) => *heard,
                None => *watch.seen.entry(grant.id).or_insert(now),
            };
            let tried = watch.taken_off.get(&grant.id).copied();
            let patience = u64::from(grant.limits.silence_s.unwrap_or(0)) * 1_000;
            let silent = patience > 0 && now.saturating_sub(heard) >= patience;
            let closed = !grant.limits.open_at(now);
            let stopped = self.bot_stop_leave(&grant);
            let (why, leave) = if self.bot_has_left(grant.id, stopped) {
                ("day_loss", stopped)
            } else if silent && self.bot_has_left(grant.id, grant.limits.silence) {
                ("silence", grant.limits.silence)
            } else if closed && self.bot_has_left(grant.id, grant.limits.hours_end) {
                ("hours", grant.limits.hours_end)
            } else {
                continue;
            };
            // one try at a time: the next goes when the one before has ended with something left
            let trying = self.bots.exits.values().any(|e| e.bot == grant.id);
            if trying || tried.is_some_and(|t| now.saturating_sub(t) < AGAIN_MS) {
                continue;
            }
            self.bots.watch.taken_off.insert(grant.id, now);
            self.bot_take_off(&grant, why, leave, now);
        }
    }

    /// PAUSE BOTS, for the bots of the gateway: the orders a bot placed itself that open are taken off the book, as
    /// the entries of the desk's own tasks are. What only closes (its stops, targets and exits) stays with the
    /// position. Its engines are not ended: each pulls its own quote and waits for RESUME BOTS
    /// (`core_bot_works.rs`), so they are no part of this. A bot with no order of its own that opens is left as it is.
    pub(super) fn bot_pause_pull(&mut self, now: u64) {
        let mode = self.bot_world();
        let roster = self.bots.watch.roster.lock();
        let grants: Vec<BotGrant> = roster
            .map(|all| all.iter().filter(|g| g.mode == mode).cloned().collect())
            .unwrap_or_default();
        for grant in grants {
            self.bot_pause_pull_of(grant.id, now);
        }
    }

    /// PAUSE BOTS for one bot: its resting orders that open are taken off (see `bot_pause_pull`). The desk's core goes
    /// by its list of tokens; a sandbox, which is another process with no such list and flags of its own, hears of
    /// the pause with the bot's grant (`bot_kept_seen`) - there the entries of a paused PAPER bot went on resting.
    pub(super) fn bot_pause_pull_of(&mut self, bot: u32, now: u64) {
        let rests = self.bot_exit_orders(bot, &[]);
        let opens =
            rests.iter().any(|o| !o.reduce_only) || self.bots.opening_in_flight().contains(&bot);
        if !opens || self.bots.exits.values().any(|e| e.bot == bot) {
            return;
        }
        self.bot_event(
            bot,
            &json!({ "event": "taken_off", "why": "pause", "closes": false }),
        );
        // the rounds of an exit that keeps what only closes, without its first step (the works end)
        self.bot_exit_begin(bot, None, Vec::new(), false, true, now);
    }

    fn bot_take_off(&mut self, grant: &BotGrant, why: &str, leave: Leave, now: u64) {
        let close = leave == Leave::Close;
        let words = match why {
            "hours" => "its hours ended",
            "day_loss" => "its daily loss limit is reached",
            _ => "it has asked for nothing for too long",
        };
        tracing::warn!(
            "bot {}: {words}: its orders are canceled{}",
            grant.name,
            if close {
                " and its position is closed"
            } else {
                ", the ones that only close stay"
            }
        );
        self.bot_event(
            grant.id,
            &json!({ "event": "taken_off", "why": why, "closes": close }),
        );
        let (reply, _) = tokio::sync::oneshot::channel();
        let action = json!({ "type": "kerfExit", "flatten": close, "keep_reduce_only": !close });
        self.bot_exit(grant, &action, reply, now);
    }

    /// `kerfLimits`: the limits of the token and how much of them is used.
    pub(super) fn bot_limits_view(&mut self, grant: &BotGrant, now: u64) -> Value {
        self.bot_wall_look(now);
        let wall = &self.bots.wall;
        let mut coins: Vec<String> = wall.coins(grant.id).iter().map(|c| c.to_string()).collect();
        coins.extend(
            self.bots
                .net
                .iter()
                .filter(|((bot, _), v)| *bot == grant.id && !v.is_zero())
                .map(|((_, coin), _)| coin.clone()),
        );
        coins.sort();
        coins.dedup();
        let markets: Vec<Value> = coins
            .iter()
            .map(|coin| {
                let v = self.bot_v(grant.id, coin);
                let (buys, sells) = wall.working(grant.id, coin);
                let mark = self.bot_mark(coin);
                let usd = |size: Decimal| num(size.to_f64().unwrap_or(0.0) * mark);
                json!({ "coin": coin, "position": hl_core::px::wire(v), "buys": hl_core::px::wire(buys),
                    "sells": hl_core::px::wire(sells), "position_usd": usd(v),
                    "worst_usd": usd(wall.worst(grant.id, coin, v)),
                    "outside": hl_core::px::wire(self.bot_outside_of(grant.id, coin)), "held": self.bot_kept_off(grant.id, coin) })
            })
            .collect();
        json!({
            "limits": grant.limits,
            "coins": grant.coins,
            "max_order_usd": grant.max_order_usd,
            "max_leverage": grant.max_leverage,
            "open_now": grant.limits.open_at(now),
            "orders_min": wall.orders_min(grant.id, now),
            "markets": markets,
            "day": self.bot_money_view(grant.id, now),
            "insurance": self.bot_insurance_view(),
            "refused": wall.refusals(grant.id),
        })
    }
}

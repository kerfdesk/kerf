// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A bot's order whose answer was lost on the way (LIVE): the connection broke, the exchange's gateway said 502, no
//! answer in 30 s. The order may rest, may have filled, may never have arrived. The bot is told `unknown`, never
//! `rejected` (Hyperliquid's word for "not on the book"): a bot that believes it places the order again and holds
//! twice the size. The desk asks the exchange by the order's client id ([`super::order_fate_desk`]) and then says on
//! the bot's streams what the order is. Until then its size stays in the bot's limits, a cancel for it waits, and
//! `orderStatus` waits as well.

use super::bots_desk::{status_error, Sent};
use super::order_fate_desk::Word;
use super::*;
use crate::bots::BotGrant;

/// How long the bot's own `orderStatus` waits for the word.
const STATUS_WAIT_MS: u64 = 10_000;

pub(super) struct BotDoubt {
    pub(super) bot: u32,
    pub(super) req_id: u64,
    pub(super) reduce_only: bool,
    /// the order as the bot's `orderUpdates` shows it
    info: Value,
    /// the stop and the target sent with it: with no entry they are not there either (an entry that is there has them,
    /// and the exchange does not know them by their ids before it fills)
    children: Vec<(Value, Cloid)>,
    /// `orderStatus` of the bot for one of `children` (which): the question itself, asked again after the word on the
    /// entry
    child_askers: Vec<(usize, BotGrant, Value, Reply, u64)>,
    /// `orderStatus` of the bot itself, and when it asked
    askers: Vec<(Reply, u64)>,
    /// the bot leaves, or a person took everything off: it is canceled if it rests
    pub(super) take_off: bool,
}

/// A closing order of an exit whose answer was lost: it may have closed what it was sent for. Another one beside it would
/// take from what a person holds on the same market, so none is sent until the exchange has said what became of this
/// one - not by the exit it belongs to, nor by the next.
pub(super) struct CloseDoubt {
    bot: u32,
    exit: u64,
    req_id: u64,
    pub(super) coin: String,
    is_buy: bool,
}

/// The status of an order whose answer was lost.
pub(super) fn unknown_status(why: &str) -> Value {
    status_error(format!(
        "unknown: the exchange's answer was lost ({why}), the order may be there - check orderStatus by cloid; KERF does not send it again"
    ))
}

impl Core {
    /// Whether an answer says nothing of the order it is for. PAPER's exchange is in the desk: its words are never lost.
    pub(super) fn bot_answer_lost(&self, result: &ExecResult) -> bool {
        self.exec_mode == ExecMode::Live
            && matches!(result, ExecResult::Rejected { kind, .. } if *kind == RejectKind::Transport)
    }

    /// `legs`: the order, and the stop and target that went out with it.
    pub(super) fn bot_doubt(&mut self, req_id: u64, mut legs: Vec<(Value, Sent)>) {
        if legs.is_empty() {
            return;
        }
        let (info, sent) = legs.remove(0);
        let Some(bot) = self.bot_owner(&sent.cloid) else {
            return;
        };
        self.bots.doubts.insert(
            sent.cloid,
            BotDoubt {
                bot,
                req_id,
                reduce_only: sent.reduce_only,
                info,
                children: legs.into_iter().map(|(info, s)| (info, s.cloid)).collect(),
                child_askers: Vec::new(),
                askers: Vec::new(),
                take_off: false,
            },
        );
    }

    /// The answer to a closing order of an exit. True: the exit's notes say what is to be said of it.
    pub(super) fn bot_close_answer(
        &mut self,
        exit: u64,
        req_id: u64,
        coin: String,
        is_buy: bool,
        result: &ExecResult,
    ) -> bool {
        let cloid = super::bots_desk::close_cloid(req_id);
        let Some(bot) = self.bot_owner(&cloid) else {
            return false;
        };
        if self.bot_answer_lost(result) {
            if let Some(exit) = self.bots.exits.get_mut(&exit) {
                exit.note(format!(
                    "{coin}: the answer to a closing order was lost, the exchange is asked what became of it"
                ));
            }
            let doubt = CloseDoubt {
                bot,
                exit,
                req_id,
                coin,
                is_buy,
            };
            self.bots.closing.insert(cloid, doubt);
            return true;
        }
        match result {
            ExecResult::Filled { total_sz, .. } => {
                self.bot_closed(bot, exit, coin, is_buy, *total_sz)
            }
            ExecResult::Rejected { message, .. } if is_reduce_only_refusal(message) => {
                self.bot_close_refused(bot, exit, coin, is_buy);
                return true;
            }
            _ => {}
        }
        false
    }

    /// (D.6) The exchange refused a closing order of an exit as one that "would increase position". That used to be
    /// taken for "nothing is left there" on the spot, and the bot's count of the market was set to zero without a
    /// word: true when the bot's size was closed elsewhere, but the text alone does not say why, and the count was
    /// zeroed whatever the account held. Now no more closing orders are sent there by this exit, and the count is
    /// settled by what the account holds: by the simulator at once (PAPER, it is exact), and LIVE by the exchange's own
    /// answer, which the exit asks for next.
    fn bot_close_refused(&mut self, bot: u32, exit: u64, coin: String, is_buy: bool) {
        if self.bot_asks_exchange() {
            if let Some(at) = self.bots.exits.get_mut(&exit) {
                at.closes
                    .insert(coin.clone(), super::bots_desk::EXIT_CLOSES);
                at.refused.push((coin, is_buy));
                // what the exchange said of the account is of before this answer
                at.checked = false;
                at.held = None;
                return;
            }
        }
        // no exit is left to ask for it: the desk's own view of the account
        let held = self.position_of(&coin);
        self.bot_refusal_settled(bot, exit, &coin, is_buy, held);
    }

    /// What a refused closing order (`is_buy`: it was a buy) means for the bot's count of `coin`, the account holding
    /// `held` there. Nothing on the side the bot's size is on: that size is gone (closed elsewhere, or standing
    /// against a position of the other side), and it is said so. Something there: the refusal had another reason,
    /// and the count stays as it is.
    pub(super) fn bot_refusal_settled(
        &mut self,
        bot: u32,
        exit: u64,
        coin: &str,
        is_buy: bool,
        held: Decimal,
    ) {
        let ledger = self.bot_ledger(bot, coin);
        if ledger.is_zero() {
            return;
        }
        let nothing = if is_buy {
            held >= Decimal::ZERO
        } else {
            held <= Decimal::ZERO
        };
        let (name, size, there) = (
            self.display_name(coin),
            ledger.normalize(),
            held.normalize(),
        );
        let said = if nothing {
            self.bot_net_change(bot, coin, -ledger);
            format!(
                "{name}: the exchange has nothing there to close (the account holds {there}): the bot's {size} was closed elsewhere or stands against a position of the other side - it is not counted as the bot's any more, and nothing was sold or bought for it"
            )
        } else {
            format!(
                "{name}: the exchange refused the closing order as one that would increase the position, while the account holds {there} there: the bot's {size} is still counted as the bot's, and this exit sends no more closing orders there"
            )
        };
        if let Some(at) = self.bots.exits.get_mut(&exit) {
            at.note(said.clone());
        }
        self.bot_event(
            bot,
            &json!({ "event": "close_refused", "coin": coin, "szi": size.to_string(), "account": there.to_string(),
                "counted": !nothing, "text": said }),
        );
    }

    /// What a closing order of an exit took off the bot, in its ledger and in the report of its exit (of the exit at work
    /// now, when that one has ended).
    fn bot_closed(&mut self, bot: u32, exit: u64, coin: String, is_buy: bool, filled: Decimal) {
        if filled.is_zero() {
            return;
        }
        let signed = if is_buy { filled } else { -filled };
        let at = match self.bots.exits.contains_key(&exit) {
            true => Some(exit),
            false => {
                let named = |e: &super::bots_desk::Exit| {
                    e.coins.is_empty() || e.coins.iter().any(|c| crate::bots::same_market(c, &coin))
                };
                let mut mine = self.bots.exits.iter();
                mine.find(|(_, e)| e.bot == bot && named(e))
                    .map(|(id, _)| *id)
            }
        };
        if let Some(exit) = at.and_then(|id| self.bots.exits.get_mut(&id)) {
            exit.closed.push((coin.clone(), signed));
        }
        self.bot_net_add(bot, &coin, signed);
    }

    /// A closing order of the bot on these markets (none named: all) has no answer, or lost it.
    pub(super) fn bot_closing(&self, bot: u32, coins: &[String]) -> bool {
        let named = |coin: &str| {
            coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin))
        };
        self.bots
            .closing
            .values()
            .any(|d| d.bot == bot && named(&d.coin))
            || self.bots.closes_in_flight().any(|(req_id, coin)| {
                named(coin) && self.bot_owner(&super::bots_desk::close_cloid(req_id)) == Some(bot)
            })
    }

    /// The exchange's word on a closing order whose answer was lost. `false`: no such order.
    fn bot_close_word(&mut self, cloid: Cloid, word: &Word) -> bool {
        if !self.bots.closing.contains_key(&cloid) {
            return false;
        }
        let filled = match word {
            // an IOC does not rest: its end is still to come
            Word::Open => return true,
            Word::Over(filled) => *filled,
            Word::Unknown => Decimal::ZERO,
        };
        self.fates_forget(&cloid);
        if let Some(d) = self.bots.closing.remove(&cloid) {
            let now = now_ms();
            self.fills_expected(cloid, &d.coin, filled, true, now, now);
            self.bot_closed(d.bot, d.exit, d.coin, d.is_buy, filled);
        }
        true
    }

    /// A bot's name for a person.
    pub(super) fn bot_name(&self, bot: u32) -> String {
        let roster = self.bots.watch.roster.lock().ok();
        roster
            .and_then(|all| all.iter().find(|g| g.id == bot).map(|g| g.name.clone()))
            .unwrap_or_else(|| format!("bot {bot}"))
    }

    /// The bots' orders the exchange is asked about: (client id, market).
    pub(super) fn bot_doubts(&self) -> Vec<(Cloid, String)> {
        self.bots
            .doubts
            .iter()
            .map(|(cloid, d)| {
                let coin = d.info["coin"].as_str().unwrap_or_default();
                (*cloid, coin.to_string())
            })
            .chain(
                self.bots
                    .closing
                    .iter()
                    .map(|(cloid, d)| (*cloid, d.coin.clone())),
            )
            .collect()
    }

    /// The order in doubt a bot names, by the cloid it gave or KERF's own.
    fn bot_doubt_named(&self, bot: u32, wanted: Cloid) -> Option<Cloid> {
        let mut doubts = self.bots.doubts.iter().filter(|(_, d)| d.bot == bot);
        doubts
            .find(|(cloid, _)| self.bot_cloid_is(**cloid, wanted))
            .map(|(cloid, _)| *cloid)
    }

    /// The entry in doubt that a stop or a target the bot names went out with, and which of its children it is.
    fn bot_doubt_parent(&self, bot: u32, wanted: Cloid) -> Option<(Cloid, usize)> {
        let mut doubts = self.bots.doubts.iter().filter(|(_, d)| d.bot == bot);
        doubts.find_map(|(cloid, d)| {
            let mut children = d.children.iter();
            let child = children.position(|(_, child)| self.bot_cloid_is(*child, wanted))?;
            Some((*cloid, child))
        })
    }

    /// `wanted` names the order KERF sent as `sent`: by that id or by the one the bot gave it.
    fn bot_cloid_is(&self, sent: Cloid, wanted: Cloid) -> bool {
        let own = |(_, own): &(u32, Option<Cloid>)| *own == Some(wanted);
        sent == wanted || self.bots.cloids.get(&sent).is_some_and(own)
    }

    /// The request of an order in doubt: a cancel for it waits for the word.
    pub(super) fn bot_doubt_req(&self, bot: u32, wanted: Cloid) -> Option<u64> {
        let cloid = self.bot_doubt_named(bot, wanted)?;
        self.bots.doubts.get(&cloid).map(|d| d.req_id)
    }

    /// Whether an order of the bot that can open on this market has an answer that was lost.
    pub(super) fn bot_doubt_opens(&self, bot: u32, coin: &str) -> bool {
        let there = |d: &BotDoubt| {
            d.info["coin"]
                .as_str()
                .is_none_or(|c| crate::bots::same_market(c, coin))
        };
        let mut doubts = self.bots.doubts.values();
        doubts.any(|d| d.bot == bot && !d.reduce_only && there(d))
    }

    /// Orders in doubt that open are taken off if they turn out to rest: `bot` leaves these markets (none named: all),
    /// or, with no bot, a person took everything off.
    pub(super) fn bot_doubts_take_off(
        &mut self,
        bot: Option<u32>,
        coins: &[String],
        keep_closing: bool,
    ) {
        for d in self.bots.doubts.values_mut() {
            let coin = d.info["coin"].as_str().unwrap_or_default();
            let named = coins.is_empty() || coins.iter().any(|c| crate::bots::same_market(c, coin));
            if bot.is_none_or(|b| b == d.bot) && named && !(keep_closing && d.reduce_only) {
                d.take_off = true;
            }
        }
    }

    /// The bot asks `orderStatus` of an order in doubt: "unknown order" from the exchange would only say that it has not
    /// arrived yet, so the question waits for the word. Gives the reply back when the order is not in doubt.
    pub(super) fn bot_doubt_ask(
        &mut self,
        grant: &BotGrant,
        body: &Value,
        reply: Reply,
        now: u64,
    ) -> Option<Reply> {
        let wanted = body.get("oid").and_then(Value::as_str);
        let Some(wanted) = wanted.and_then(Cloid::from_hex) else {
            return Some(reply);
        };
        if let Some(cloid) = self.bot_doubt_named(grant.id, wanted) {
            if let Some(doubt) = self.bots.doubts.get_mut(&cloid) {
                doubt.askers.push((reply, now));
                return None;
            }
        }
        // the stop or the target of an entry in doubt: nobody knows of it before the word on the entry
        if let Some((entry, child)) = self.bot_doubt_parent(grant.id, wanted) {
            if let Some(doubt) = self.bots.doubts.get_mut(&entry) {
                let ask = (child, grant.clone(), body.clone(), reply, now);
                doubt.child_askers.push(ask);
                return None;
            }
        }
        Some(reply)
    }

    /// Questions of bots that have waited long enough: the exchange has not answered the desk either.
    pub(super) fn bot_doubts_tick(&mut self, now: u64) {
        for d in self.bots.doubts.values_mut() {
            let (late, wait): (Vec<_>, Vec<_>) = std::mem::take(&mut d.askers)
                .into_iter()
                .partition(|(_, since)| now.saturating_sub(*since) >= STATUS_WAIT_MS);
            d.askers = wait;
            let (late_children, wait): (Vec<_>, Vec<_>) = std::mem::take(&mut d.child_askers)
                .into_iter()
                .partition(|(.., since)| now.saturating_sub(*since) >= STATUS_WAIT_MS);
            d.child_askers = wait;
            let children = late_children.into_iter().map(|(.., reply, _)| reply);
            for reply in late.into_iter().map(|(reply, _)| reply).chain(children) {
                let _ = reply.send(Err(
                    "the exchange has not said yet what became of this order: ask again".into(),
                ));
            }
        }
    }

    /// The word on an order in doubt: from the exchange's `orderStatus` (`told`: its answer), its stream, or the answer
    /// itself come late. `false`: no such order is in doubt.
    pub(super) fn bot_doubt_word(&mut self, cloid: Cloid, word: &Word, told: &Value) -> bool {
        if self.bot_close_word(cloid, word) {
            return true;
        }
        let Some(doubt) = self.bots.doubts.remove(&cloid) else {
            return false;
        };
        self.fates_forget(&cloid);
        let mut row = doubt.info.clone();
        let place = &told["order"]["order"];
        let oid = place["oid"].as_u64();
        if let Some(oid) = oid {
            row["oid"] = json!(oid);
        }
        let mut result =
            ExecResult::rejected("Order was never placed, already canceled, or filled.");
        let status = match word {
            Word::Open => {
                self.bots.wall.answered(&cloid);
                if let Some(oid) = oid {
                    result = ExecResult::Resting { oid };
                }
                "open"
            }
            Word::Over(filled) => {
                self.bots.wall.over(&cloid, *filled);
                self.bot_cost_end(&cloid, false);
                if !place["sz"].is_null() {
                    row["sz"] = place["sz"].clone();
                }
                told["order"]["status"].as_str().unwrap_or("canceled")
            }
            Word::Unknown => {
                self.bots.wall.forget(&cloid);
                self.bot_cost_end(&cloid, false);
                "rejected"
            }
        };
        let answer = if *word == Word::Unknown {
            json!({ "status": "unknownOid" })
        } else {
            let mut shown = row.clone();
            let sent = super::bot_asks_desk::take_sent_as(&mut shown).or(Some(cloid));
            let shown = self.bot_order_whole(shown, sent, status);
            json!({ "status": "order", "order": { "order": shown, "status": status, "statusTimestamp": now_ms() } })
        };
        for (reply, _) in doubt.askers {
            let _ = reply.send(Ok(answer.clone()));
        }
        self.bot_say(doubt.bot, row.clone(), status);
        if *word == Word::Unknown {
            for (child, _) in &doubt.children {
                self.bot_say(doubt.bot, child.clone(), status);
            }
        }
        for (child, grant, body, reply, _) in doubt.child_askers {
            match (word, doubt.children.get(child)) {
                (Word::Unknown, _) => {
                    let _ = reply.send(Ok(json!({ "status": "unknownOid" })));
                }
                // it stands with its entry, and the exchange has no word on it before the entry fills
                (Word::Open, Some((row, sent))) => {
                    let mut row = row.clone();
                    let sent = super::bot_asks_desk::take_sent_as(&mut row).or(Some(*sent));
                    let shown = self.bot_order_whole(row, sent, "waitingForFill");
                    let _ = reply.send(Ok(json!({ "status": "order", "order": {
                        "order": shown, "status": "waitingForFill", "statusTimestamp": now_ms() } })));
                }
                _ => self.bot_info(grant, body, reply),
            }
        }
        let rests = matches!(result, ExecResult::Resting { .. });
        if rests && doubt.take_off && !self.bots.after_place.contains_key(&doubt.req_id) {
            // nobody waits for this cancel's answer: a slot of no group
            let coin = row["coin"].as_str().unwrap_or_default().to_string();
            if let Some(asset) = self.universe.get(&coin).map(|m| m.asset_id) {
                let entry = self.bots.after_place.entry(doubt.req_id).or_default();
                entry.push((0, 0, asset, coin));
            }
        }
        self.bot_after_place(doubt.req_id, &row, &result);
        true
    }

    /// The answer of a request the desk had given up on comes after all.
    pub(super) fn bot_doubt_answer(&mut self, req_id: u64, result: &ExecResult) {
        let cloid = super::bots_desk::close_cloid(req_id);
        let close = self.bots.closing.get(&cloid);
        if close.is_some_and(|d| d.req_id == req_id) {
            if !self.bot_answer_lost(result) {
                self.fates_forget(&cloid);
                if let Some(d) = self.bots.closing.remove(&cloid) {
                    self.bot_close_answer(d.exit, req_id, d.coin, d.is_buy, result);
                }
            }
            return;
        }
        let found = self
            .bots
            .doubts
            .iter()
            .find(|(_, d)| d.req_id == req_id)
            .map(|(cloid, d)| (*cloid, d.info.clone()));
        // of an entry sent with its stop and target, the entry's
        let result = match result {
            ExecResult::Batch(each) => each.first().unwrap_or(result),
            one => one,
        };
        let Some((cloid, info)) = found.filter(|_| !self.bot_answer_lost(result)) else {
            return;
        };
        let told = |status: &str, oid: u64, left: Value| json!({ "order": { "status": status, "order": { "oid": oid, "sz": left } } });
        let (word, told) = match result {
            ExecResult::Resting { oid } => (Word::Open, told("open", *oid, Value::Null)),
            ExecResult::Filled { oid, total_sz, .. } => {
                let all = super::bots_desk::decimal(&info["origSz"]).unwrap_or(*total_sz);
                let left = px::wire((all - *total_sz).max(Decimal::ZERO));
                (Word::Over(*total_sz), told("filled", *oid, json!(left)))
            }
            _ => (Word::Unknown, Value::Null),
        };
        self.bot_doubt_word(cloid, &word, &told);
    }
}

#[cfg(test)]
#[path = "core_bot_doubt_tests.rs"]
mod tests;

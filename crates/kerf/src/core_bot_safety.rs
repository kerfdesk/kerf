// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What stands between a bot and the two ways an account is hurt without a trade: orders left behind by a machine that
//! died, and an account that has spent its requests and cannot get out.
//!
//! `scheduleCancel` of a bot is answered `ok` only while the exchange itself holds the deadline. The desk keeps one such
//! deadline for the account and renews it; when it passes, every order of the account is canceled, stops included as far
//! as KERF knows. So it is not armed while a stop rests, and the bot is told. The time the bot asked for is kept here as
//! well, for its own orders only: that works for any account, as long as this program runs.
//!
//! The broker refuses opening orders of bots before the exchange would. Cancels and what only closes are never refused.

use super::*;
use crate::bots::BotGrant;
use serde_json::{json, Value};
use std::collections::HashMap;

/// The exchange's own rule for the time of a `scheduleCancel`.
const SOONEST_MS: u64 = 5_000;
/// How long a bot waits for the exchange's word on its `scheduleCancel`.
const ANSWER_MS: u64 = 5_000;
/// New orders of bots leave this share of the address's weight a minute to cancels and exits.
const WEIGHT_SHARE_PCT: u32 = 80;
/// The reduce-only orders and the cancels of bots leave this share of the weight to the person and the desk.
const EXIT_SHARE_PCT: u32 = 90;
/// An account in the unified or the portfolio margin mode has this many actions a day.
const ACTIONS_DAY: u64 = 50_000;
/// From a thousand open orders on the exchange refuses stops: opening orders of bots end before.
const OPEN_ORDERS: usize = 950;
/// A position of a bot without a stop for this long is told once.
const BARE_MS: u64 = 60_000;
/// By then the account has been read many times over, and that read names the triggers.
const MAX_TRIGGERS: usize = 5_000;
const LOOK_EVERY_MS: u64 = 1_000;
const SAVE_EVERY_MS: u64 = 60_000;
const DAY_MS: u64 = 86_400_000;

type Reply = tokio::sync::oneshot::Sender<Result<Value, String>>;

struct Schedule {
    grant: BotGrant,
    at: u64,
    /// the bot was told that the exchange holds it
    told: bool,
}

#[derive(Default)]
pub(crate) struct Safety {
    schedules: HashMap<u32, Schedule>,
    /// bots waiting for the exchange's word: (bot, since, the answer)
    waiters: Vec<(u32, u64, Reply)>,
    looked_ms: u64,
    /// the triggers the bots placed: the order stream does not say that an order is one
    pub(super) triggers: HashMap<Cloid, (Tpsl, Decimal)>,
    /// the day the counts below are of
    day: u64,
    /// actions of the account today, and the limiter's count they were read at
    actions: u64,
    seen: u64,
    saved_ms: u64,
    warned: bool,
    /// requests of each bot today
    requests: HashMap<u32, u64>,
    /// PAPER: every bot request of this session, and when the last one past the budget went
    pub(super) paper_requests: u64,
    paper_over_ms: u64,
    /// positions without a stop: since when, and whether the bot was told
    bare: HashMap<(u32, String), (u64, bool)>,
}

fn ok() -> Value {
    json!({ "status": "ok", "response": { "type": "default" } })
}

fn err(text: String) -> Value {
    json!({ "status": "err", "response": text })
}

/// PAPER: the requests an address may send before it has traded anything, and how often one goes
/// through once they are spent (Hyperliquid's numbers).
const PAPER_START_BUDGET: u64 = 10_000;
const PAPER_OVER_EVERY_MS: u64 = 10_000;

impl Core {
    pub(super) fn bot_note_trigger(&mut self, cloid: Cloid, tpsl: Tpsl, px: Decimal) {
        let triggers = &mut self.bots.safety.triggers;
        if triggers.len() >= MAX_TRIGGERS {
            triggers.clear();
        }
        triggers.insert(cloid, (tpsl, px));
    }

    /// The market of a stop of a bot that rests now.
    pub(super) fn bot_stop_rests(&self) -> Option<String> {
        if self.bots.cloids.is_empty() {
            return None;
        }
        self.trigger_rests(|cloid| cloid.is_some_and(|c| self.bot_owner(c).is_some()))
    }

    /// Whether bots give the dead man's switch something to guard: a time asked for, or orders that open.
    /// A trigger order of anybody on the account keeps them from arming it.
    pub(super) fn bots_need_switch(&self) -> bool {
        if self.bots.safety.schedules.is_empty() && self.bots.cloids.is_empty() {
            return false;
        }
        if self.trigger_rests(|_| true).is_some() {
            return false;
        }
        !self.bots.safety.schedules.is_empty()
            || self
                .orders_view()
                .iter()
                .any(|o| !o.reduce_only && o.cloid.is_some_and(|c| self.bot_owner(&c).is_some()))
    }

    /// Why the exchange holds no deadline for the bots; none: it does, or can.
    fn bot_insurance_off(&self) -> Option<String> {
        if !self.dms.enabled {
            return Some("the dead man's switch is off in the desk (it cancels every order of the account, so a person turns it on)".into());
        }
        if let Some(said) = &self.dms.unavailable {
            return Some(format!("scheduleCancel {DMS_REQUIREMENT}: {said}"));
        }
        let coin = self.trigger_rests(|_| true)?;
        Some(format!(
            "a stop rests on {coin}, and the exchange would cancel it with the other orders"
        ))
    }

    /// The insurance as receipts, `kerfLimits` and `kerfBudget` show it.
    pub(super) fn bot_insurance_view(&self) -> Value {
        let why = self.bot_insurance_off();
        json!({
            "armed": why.is_none() && self.dms.armed_until.is_some(),
            "until_ms": why.is_none().then_some(self.dms.armed_until).flatten(),
            "why": why,
        })
    }

    fn bot_not_armed(why: &str) -> Value {
        err(format!("not armed on the exchange: {why}. KERF cancels your orders itself at that time, but only while it runs"))
    }

    /// `scheduleCancel` of a bot.
    pub(super) fn bot_schedule(
        &mut self,
        grant: &BotGrant,
        action: &Value,
        reply: Reply,
        now: u64,
    ) {
        let time = match action.get("time") {
            None | Some(Value::Null) => {
                self.bots.safety.schedules.remove(&grant.id);
                let _ = reply.send(Ok(ok()));
                return;
            }
            Some(time) => time.as_u64(),
        };
        let Some(at) = time else {
            let _ = reply.send(Ok(err("time is a moment in milliseconds".into())));
            return;
        };
        if at < now + SOONEST_MS {
            let _ = reply.send(Ok(err(
                "Scheduled cancel time too early, must be at least 5 seconds from now.".into(),
            )));
            return;
        }
        let schedule = Schedule {
            grant: grant.clone(),
            at,
            told: false,
        };
        self.bots.safety.schedules.insert(grant.id, schedule);
        if let Some(why) = self.bot_insurance_off() {
            let _ = reply.send(Ok(Self::bot_not_armed(&why)));
            return;
        }
        self.bots.safety.waiters.push((grant.id, now, reply));
        self.dms_tick(now);
        self.bot_insurance_answers(now);
    }

    fn bot_insurance_answers(&mut self, now: u64) {
        if self.bots.safety.waiters.is_empty() {
            return;
        }
        let off = self.bot_insurance_off();
        for (bot, since, reply) in std::mem::take(&mut self.bots.safety.waiters) {
            let answer = if let Some(why) = &off {
                Self::bot_not_armed(why)
            } else if self.dms.armed_until.is_some_and(|until| until > now) {
                if let Some(s) = self.bots.safety.schedules.get_mut(&bot) {
                    s.told = true;
                }
                ok()
            } else if let Some(said) = self.dms.error.as_ref().filter(|_| !self.dms.inflight) {
                Self::bot_not_armed(said)
            } else if now.saturating_sub(since) >= ANSWER_MS {
                Self::bot_not_armed("the exchange has not answered")
            } else {
                self.bots.safety.waiters.push((bot, since, reply));
                continue;
            };
            let _ = reply.send(Ok(answer));
        }
    }

    pub(super) fn bot_safety_tick(&mut self, now: u64) {
        self.bot_insurance_answers(now);
        let due: Vec<u32> = self
            .bots
            .safety
            .schedules
            .iter()
            .filter(|(_, s)| s.at <= now)
            .map(|(bot, _)| *bot)
            .collect();
        for bot in due {
            if let Some(schedule) = self.bots.safety.schedules.remove(&bot) {
                self.bot_schedule_due(&schedule.grant, now);
            }
        }
        if now.saturating_sub(self.bots.safety.looked_ms) < LOOK_EVERY_MS {
            return;
        }
        self.bots.safety.looked_ms = now;
        self.bot_insurance_news();
        self.bot_count_actions(now);
        self.bot_bare_positions(now);
    }

    /// The time a bot asked for has come: its own orders go, its stops stay.
    fn bot_schedule_due(&mut self, grant: &BotGrant, now: u64) {
        let orders = self.bot_exit_orders(grant.id, &[]);
        // what is on its way, waits for a book, or is in doubt; it may be a stop too
        let coming = self.bots.orders_in_flight(grant.id)
            || self.bots.parked_of(grant.id) > 0
            || self.bots.doubts.values().any(|d| d.bot == grant.id);
        let nothing = orders.is_empty() && !coming && !self.bot_works_open(grant.id, &[], false);
        if grant.mode != self.bot_world() || nothing {
            return;
        }
        let stops = coming || orders.iter().any(|o| o.trigger_px.is_some());
        self.bot_event(
            grant.id,
            &json!({ "event": "taken_off", "why": "schedule_cancel", "closes": false }),
        );
        let (reply, _) = tokio::sync::oneshot::channel();
        let action = json!({ "type": "kerfExit", "flatten": false, "keep_reduce_only": stops });
        self.bot_exit(grant, &action, reply, now);
    }

    /// Tells a bot that the insurance it counts on went, or came back.
    fn bot_insurance_news(&mut self) {
        if self.bots.safety.schedules.is_empty() {
            return;
        }
        let view = self.bot_insurance_view();
        let armed = view["armed"] == true;
        if !armed && view["why"].is_null() {
            return; // between two words of the exchange
        }
        let mut told = Vec::new();
        for (bot, s) in self.bots.safety.schedules.iter_mut() {
            if s.told != armed {
                s.told = armed;
                told.push(*bot);
            }
        }
        for bot in told {
            let mut event = view.clone();
            event["event"] = json!("insurance");
            self.bot_event(bot, &event);
        }
    }

    /// The account's actions of the day, over a restart of KERF too.
    fn bot_count_actions(&mut self, now: u64) {
        if self.exec_mode != ExecMode::Live {
            return;
        }
        let sent = self.limiter.view(now).actions;
        let day = now / DAY_MS;
        let kept = self.bots.memory.actions;
        let safety = &mut self.bots.safety;
        if safety.day != day {
            let first = safety.day == 0;
            safety.day = day;
            safety.actions = if first && kept.0 == day { kept.1 } else { 0 };
            safety.requests.clear();
            safety.warned = false;
        }
        safety.actions += sent.saturating_sub(safety.seen);
        safety.seen = sent;
        let actions = safety.actions;
        let warn = !safety.warned && actions * 100 >= ACTIONS_DAY * 80;
        let save = now.saturating_sub(safety.saved_ms) >= SAVE_EVERY_MS && kept != (day, actions);
        if save {
            safety.saved_ms = now;
            self.bots.memory.note_actions(day, actions);
        }
        if warn && self.bot_actions_cap().is_some() {
            self.bots.safety.warned = true;
            self.alert(
                AlertLevel::Info,
                "",
                format!("{actions} of the account's {ACTIONS_DAY} actions a day are spent: at 95% the bots open nothing more until 00:00 UTC"),
            );
        }
    }

    fn bot_actions_cap(&self) -> Option<u64> {
        matches!(
            self.account_mode,
            hl_core::account::AccountMode::Unified | hl_core::account::AccountMode::PortfolioMargin
        )
        .then_some(ACTIONS_DAY)
    }

    /// Counts what a bot's action costs the address: each order, cancel or change is one.
    pub(super) fn bot_count_request(&mut self, bot: u32, action: &Value) {
        let n = ["orders", "cancels", "modifies"]
            .iter()
            .find_map(|k| action.get(*k).and_then(Value::as_array))
            .map_or(1, Vec::len);
        *self.bots.safety.requests.entry(bot).or_default() += n as u64;
        self.bots.costs.request(bot, n as u64);
    }

    /// PAPER, the address's request budget as Hyperliquid keeps it: 10 000 requests and one more
    /// for each dollar traded; past it one request in 10 s goes through, the others are refused
    /// with the exchange's words. Cancels have twice the room (at most 100 000 more).
    pub(super) fn bot_paper_budget(&mut self, kind: &str, now: u64) -> Option<String> {
        if self.exec_mode != ExecMode::Paper {
            return None;
        }
        // (all of the session: the fills the desk keeps are the last 5,000, and the requests are all of them)
        let traded = self.stats.volume_usd;
        let safety = &mut self.bots.safety;
        safety.paper_requests += 1;
        let used = safety.paper_requests;
        let allowed = PAPER_START_BUDGET + traded as u64;
        let room = if matches!(kind, "cancel" | "cancelByCloid") {
            (allowed * 2).min(allowed + 100_000)
        } else {
            allowed
        };
        if used <= room || now.saturating_sub(safety.paper_over_ms) >= PAPER_OVER_EVERY_MS {
            if used > room {
                safety.paper_over_ms = now;
            }
            return None;
        }
        Some(format!(
            "Too many cumulative requests sent ({used} > {allowed}) for cumulative volume traded ${traded:.2}. Place taker orders to free up 1 request per USD traded. (PAPER: the budget of the address as Hyperliquid keeps it)"
        ))
    }

    /// PAPER: that budget as `userRateLimit` tells it: (traded, used, the cap).
    pub(super) fn bot_paper_requests(&self) -> (f64, u64, u64) {
        let traded = self.stats.volume_usd;
        let used = self.bots.safety.paper_requests;
        (traded, used, PAPER_START_BUDGET + traded as u64)
    }

    /// Whether a reduce-only order or a cancel of a bot may go now. While the exchange refuses the
    /// address, what the desk still sends goes one at a time: the person's clicks and the desk's own
    /// protection take those places, and a bot asks again. A person's Stop (`kerfExit`) is not held.
    pub(super) fn bot_exit_refusal(&self, now: u64) -> Option<String> {
        if self.exec_mode != ExecMode::Live {
            return None;
        }
        if self.limiter.is_backing_off(now) {
            return Some("the exchange is refusing requests of this address for now, and what goes out first is the person's and the desk's own: ask again in a few seconds".into());
        }
        let cap = hl_core::client::ip_weight::cap();
        self.client.read_room(1, cap * EXIT_SHARE_PCT / 100).map(|wait| {
            format!("the last tenth of this minute's request weight is kept for the person and the desk: ask again in {wait} ms, or close with kerfExit, which always goes")
        })
    }

    /// Whether the account can afford another opening order of this bot.
    pub(super) fn bot_broker_refusal(&self, bot: u32, now: u64) -> Option<(&'static str, String)> {
        if self.exec_mode != ExecMode::Live {
            return None;
        }
        if self.limiter.is_backing_off(now) {
            return Some(("rate", "the exchange is refusing requests of this address for now: ask again in a few seconds".into()));
        }
        let cap = hl_core::client::ip_weight::cap();
        if let Some(wait) = self.client.read_room(1, cap * WEIGHT_SHARE_PCT / 100) {
            return Some(("weight", format!("the rest of this minute's request weight is kept for cancels and exits: ask again in {wait} ms")));
        }
        let budget = self.limiter.view(now);
        if let Some(left) = budget.budget_left {
            if left <= budget.reserve {
                return Some(("address_budget", format!("{left} requests are left to the address, and they are kept for cancels and exits (1 USDC traded earns 1 request)")));
            }
            let spent = self.bots.safety.requests.get(&bot).copied().unwrap_or(0);
            let traded = self
                .bots
                .memory
                .since(bot, now / DAY_MS * DAY_MS)
                .volume_usd;
            if left < hl_core::ratelimit::LOW_BUDGET && spent as f64 > traded {
                return Some(("address_budget", format!("{left} requests are left to the address, and this bot spends more than it earns today: {spent} requests for ${traded:.0} traded")));
            }
        }
        if let Some(cap) = self.bot_actions_cap() {
            let used = self.bots.safety.actions;
            if used * 100 >= cap * 95 {
                return Some(("actions_day", format!("{used} of the account's {cap} actions a day are spent, the rest is kept for cancels and exits until 00:00 UTC")));
            }
        }
        let open = self.live_orders.len();
        if open >= OPEN_ORDERS {
            return Some((
                "open_orders",
                format!(
                    "{open} orders are open on the account, and at 1000 the exchange refuses stops"
                ),
            ));
        }
        None
    }

    /// Positions of bots that have stood for a minute with less than their size under the bot's own stops. A stop of
    /// another bot, of the person or of another program on the same market is not this bot's protection (it is sized
    /// for somebody else's position and goes when that one closes), and a stop of a part leaves the rest bare.
    fn bot_bare_positions(&mut self, now: u64) {
        let open: Vec<(u32, String, Decimal)> = self
            .bots
            .net
            .iter()
            .filter(|((_, coin), v)| !v.is_zero() && !coin.starts_with('@'))
            .map(|((bot, coin), v)| (*bot, coin.clone(), *v))
            .collect();
        if open.is_empty() {
            self.bots.safety.bare.clear();
            return;
        }
        // (the bot, the market, the side its stop trades) -> the size its stops there cover
        let mut stops: HashMap<(String, String, bool), Decimal> = HashMap::new();
        for order in self.orders_view() {
            if order.tpsl.as_deref() == Some("sl") {
                let size = order.sz.parse::<Decimal>().unwrap_or_default();
                *stops
                    .entry((order.owner, order.coin, order.is_buy))
                    .or_default() += size;
            }
        }
        let bare: HashMap<(u32, String), (Decimal, Decimal)> = open
            .into_iter()
            .filter_map(|(bot, coin, net)| {
                let key = (format!("bot#{bot}"), coin.clone(), net < Decimal::ZERO);
                let covered = stops.get(&key).copied().unwrap_or_default();
                (covered < net.abs()).then_some(((bot, coin), (net.abs(), covered)))
            })
            .collect();
        self.bots
            .safety
            .bare
            .retain(|key, _| bare.contains_key(key));
        let mut tell = Vec::new();
        for (key, sizes) in bare {
            let (since, told) = self
                .bots
                .safety
                .bare
                .entry(key.clone())
                .or_insert((now, false));
            if !*told && now.saturating_sub(*since) >= BARE_MS {
                *told = true;
                tell.push((key, sizes));
            }
        }
        for ((bot, coin), (position, covered)) in tell {
            self.bot_event(
                bot,
                &json!({ "event": "no_stop", "coin": coin, "position": position.normalize().to_string(), "stops": covered.normalize().to_string() }),
            );
        }
    }

    /// `kerfBudget`: what is left of the account's allowances, and what this bot took of them.
    pub(super) fn bot_budget_view(&self, grant: &BotGrant, now: u64) -> Value {
        let (used, cap) = self.client.ip_weight();
        let budget = self.limiter.view(now);
        let safety = &self.bots.safety;
        let mut bare: Vec<&String> = safety
            .bare
            .keys()
            .filter(|(bot, _)| *bot == grant.id)
            .map(|(_, coin)| coin)
            .collect();
        bare.sort();
        json!({
            "weight_min": { "used": used, "cap": cap, "new_orders_to": cap * WEIGHT_SHARE_PCT / 100 },
            "address": { "left": budget.budget_left, "cap": budget.budget_cap, "kept_for_exits": budget.reserve },
            "actions_day": { "used": safety.actions, "cap": self.bot_actions_cap() },
            "open_orders": { "used": self.orders_resting(), "new_orders_to": OPEN_ORDERS },
            "bot": { "requests_day": safety.requests.get(&grant.id).copied().unwrap_or(0),
                "traded_day_usd": self.bots.memory.since(grant.id, now / DAY_MS * DAY_MS).volume_usd },
            "insurance": self.bot_insurance_view(),
            "scheduled_cancel_ms": safety.schedules.get(&grant.id).map(|s| s.at),
            "without_stop": bare,
            "refused_now": self.bot_broker_refusal(grant.id, now).map(|(rule, text)| format!("{rule}: {text}")),
        })
    }
}

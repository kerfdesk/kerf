// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a bot asks beside a plain order, answered honestly: either it is done, or the bot is told that it is not.
//!
//! * [`Extra`]: what an order of a bot carries that an order of the desk does not - another builder's code, a
//!   priority rate, its own `expiresAfter`, a trigger that becomes a limit order. It is kept beside KERF's cloid and
//!   put on the action where actions are assembled (`Core::build_action`), so an order sent again carries it too.
//! * how each order of a bot ended ([`Ended`]): a canceled order is "canceled" in `orderStatus`, not "unknown".
//! * the leverage of a market, within what the bot's token allows.
//! * the account's own `/info` questions: from the desk's state or, LIVE, from the exchange for the desk's account.
//!   A request that names a `user` never goes out with the address the bot wrote.

use super::bots_desk::{decimal, err, num, BOT_READ_SHARE_PCT, BUDGET_MARK};
use super::order_fate_desk::Word;
use super::*;
use crate::bot_memory::Kind;
use crate::bots::{BotGrant, ForeignBuilder};
use hl_core::actions::{BuilderWire, Grouping, OrderTypeWire};

/// Starts the error text of a question the desk does not answer and does not pass on.
pub(crate) const NOT_SERVED: &str = "not_served:";
/// How many ended orders of the bots are remembered.
const MAX_ENDED: usize = 2_000;
/// How long a change of leverage waits for the desk to read what is set now.
const LEVERAGE_WAIT_MS: u64 = 5_000;
/// The exchange gives no more speed past this priority rate (8 bps, in 1/100,000,000 of the notional): a larger one
/// only costs more, and a slip of the pen would cost the whole order.
const MAX_PRIORITY: u64 = 80_000;

/// The account questions that go to the exchange for the desk's own account (LIVE).
const FORWARDED: &[&str] = &[
    "userFees",
    "historicalOrders",
    "userAbstraction",
    "userDexAbstraction",
    "activeAssetData",
    "maxBuilderFee",
    "userRole",
    "portfolio",
];

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Extra {
    /// another builder's code: the address and its fee in tenths of a basis point
    pub(super) builder: Option<(String, u32)>,
    /// `grouping: {"p": ...}`
    pub(super) priority: u64,
    pub(super) expires_after: Option<u64>,
    /// `isMarket: false`: the trigger becomes a limit order
    pub(super) limit_trigger: bool,
    /// how long the gateway held the order for the bot's own rate of requests
    pub(super) waited_ms: u64,
}

/// The first reads of a bot (a library's list of markets, its candles) may go this much past the bots' share...
/// (RC7 20.12: Freqtrade's history of five pairs at its start is ~1000 weight, past the bots' share of 720)
const START_WEIGHT: u32 = 720;
/// ...in its first minute, and again after it has been away for this long...
/// (two minutes: what it spent in its first minute is still in the next minute's window)
const START_MS: u64 = 120_000;
const AWAY_MS: u64 = 10 * 60_000;
/// ...but never into what is left of the address's allowance for the desk's own orders and exits, nor so far that the
/// bot's first orders are refused (`bot_broker_refusal`).
const DESK_KEEPS: u32 = 300;
/// A bot in its first minute (its list of markets, its candles) and a light read of any bot (weight 2 at most: a book, an
/// account) go up to this much short of the allowance: 120 a minute still is a hundred orders and exits of the desk
/// (owner 20.12: no 429 to a bot that starts while the minute is not really busy).
const DESK_KEEPS_LIGHT: u32 = 120;

/// A bot's start: when it began, when it last asked, what it spent past the share.
#[derive(Debug, Clone, Copy)]
pub(super) struct Start {
    began: u64,
    last: u64,
    spent: u32,
}

/// An order of a bot that ended.
#[derive(Debug, Clone)]
pub(super) struct Ended {
    bot: u32,
    oid: u64,
    order: Value,
    status: String,
    t: u64,
}

pub(super) struct LeverageWait {
    grant: BotGrant,
    action: Value,
    reply: Reply,
    until_ms: u64,
}

/// What the bots' orders carry and how they ended.
#[derive(Default)]
pub(crate) struct Asks {
    /// what every order of the action being read carries
    pub(super) common: Extra,
    pub(super) extras: HashMap<Cloid, Extra>,
    ended: VecDeque<Ended>,
    /// PAPER: an order as it was sent, until it ends (the simulator's last word has only its ids)
    sent: HashMap<Cloid, Value>,
    /// the orders whose refusal was told, or is about to be told by the simulator: it comes with the answer and with
    /// the exchange's own word on the order, and a bot hears it once
    refused: VecDeque<Cloid>,
    leverage: Vec<LeverageWait>,
    starts: HashMap<u32, Start>,
    /// the weight of the bots' own reads that went to the exchange, of the last minute: (when, bot, weight, kind); the
    /// weight is the estimate until the answer is here, then what the read cost (owner 20.12, broker (a): [`BotWeight`])
    read_weight: VecDeque<(u64, u32, BotWeight, String)>,
    /// PAPER: what the latest orders were sent as, oldest first (LIVE, the file of the bots' orders has it)
    kinds: HashMap<Cloid, Kind>,
    kinds_of: VecDeque<Cloid>,
    /// the numbers of the spot pairs' tokens on the exchange, read out of its list once ([`Core::bot_token_index`])
    tokens: std::sync::Mutex<(HashMap<String, u64>, u64)>,
}

/// The weight of one read of a bot: counted at its estimate when it goes, made what it cost when its answer is here
/// (a candle read of a range before the market's first candle costs less than its estimate).
pub(super) type BotWeight = std::sync::Arc<std::sync::atomic::AtomicU32>;

/// Takes the desk's own mark off a row of an order: the KERF cloid it was sent under.
pub(super) fn take_sent_as(order: &mut Value) -> Option<Cloid> {
    let mark = order.as_object_mut()?.remove(super::bots_desk::SENT_AS)?;
    Cloid::from_hex(mark.as_str()?)
}

/// The answer of a bot's read is here: its weight in the bots' share is what it cost.
pub(super) fn settle_bot_weight(weight: &BotWeight, body: &Value, answer: &Result<Value, String>) {
    if let Ok(answer) = answer {
        let actual = hl_core::client::ip_weight::actual_weight_of("/info", body, answer);
        weight.store(actual, std::sync::atomic::Ordering::Relaxed);
    }
}

fn load(weight: &BotWeight) -> u32 {
    weight.load(std::sync::atomic::Ordering::Relaxed)
}

impl Asks {
    /// The bots' own reads of the last minute, in weight.
    pub(super) fn bot_weight(&mut self, now: u64) -> u32 {
        while self
            .read_weight
            .front()
            .is_some_and(|(at, _, _, _)| now.saturating_sub(*at) >= 60_000)
        {
            self.read_weight.pop_front();
        }
        self.read_weight.iter().map(|(_, _, w, _)| load(w)).sum()
    }

    /// One bot's own reads of the last minute, in weight.
    pub(super) fn bot_weight_of(&mut self, bot: u32, now: u64) -> u32 {
        self.bot_weight(now);
        self.read_weight
            .iter()
            .filter(|(_, b, _, _)| *b == bot)
            .map(|(_, _, w, _)| load(w))
            .sum()
    }

    /// A read of a bot went to the exchange.
    /// Its weight is the estimate until [`settle_bot_weight`] makes it what the read cost.
    pub(super) fn note_bot_weight(
        &mut self,
        now: u64,
        bot: u32,
        weight: u32,
        kind: &str,
    ) -> BotWeight {
        let weight = BotWeight::new(weight.into());
        self.read_weight
            .push_back((now, bot, weight.clone(), kind.to_string()));
        weight
    }

    /// What the bots' reads of the last minute went to: (kind, weight, requests), heaviest first.
    pub(super) fn bot_weight_by_kind(&self, now: u64) -> Vec<(String, u32, u32)> {
        let mut by: HashMap<&str, (u32, u32)> = HashMap::new();
        for (at, _, w, kind) in &self.read_weight {
            if now.saturating_sub(*at) < 60_000 {
                let e = by.entry(kind.as_str()).or_default();
                e.0 += load(w);
                e.1 += 1;
            }
        }
        let mut out: Vec<(String, u32, u32)> = by
            .into_iter()
            .map(|(k, (w, n))| (k.to_string(), w, n))
            .collect();
        out.sort_by_key(|k| std::cmp::Reverse(k.1));
        out
    }
}

fn ok_default() -> Value {
    json!({ "status": "ok", "response": { "type": "default" } })
}

fn not_served(kind: &str, why: &str) -> Result<Value, String> {
    Err(format!("{NOT_SERVED}`{kind}` {why}"))
}

/// The cloid an order command goes out under (the entry's, for a group).
fn cloid_of(cmd: &ExecCmd) -> Option<Cloid> {
    match cmd {
        ExecCmd::Place { cloid, .. }
        | ExecCmd::PlaceTrigger { cloid, .. }
        | ExecCmd::ModifyTrigger { cloid, .. }
        | ExecCmd::Modify { cloid, .. } => Some(*cloid),
        ExecCmd::PlaceTpsl { entry, .. } => Some(entry.cloid),
        _ => None,
    }
}

impl Core {
    // ---- what an order carries ----

    /// Reads what the whole `order` action carries. An error: nothing of it is sent.
    pub(super) fn bot_read_extras(
        &mut self,
        grant: &BotGrant,
        action: &Value,
    ) -> Result<(), String> {
        let expires_after = action.get("expiresAfter").and_then(Value::as_u64);
        let mut extra = Extra {
            waited_ms: action["kerfWaitedMs"].as_u64().unwrap_or(0),
            expires_after,
            ..Extra::default()
        };
        if let Some(p) = action.get("grouping").and_then(|g| g.get("p")) {
            let p = p
                .as_u64()
                .ok_or("the priority rate (`grouping.p`) is a whole number")?;
            if p > MAX_PRIORITY {
                return Err(format!(
                    "the priority rate {p} is above {MAX_PRIORITY} (8 bps of the notional): past it the exchange gives no more speed, KERF does not pass it"
                ));
            }
            extra.priority = p;
        }
        if let Some(builder) = action.get("builder").filter(|b| !b.is_null()) {
            let address = builder
                .get("b")
                .and_then(Value::as_str)
                .and_then(|b| Address::from_hex(b).ok())
                .ok_or("the builder (`builder.b`) is not an address")?;
            let fee = builder
                .get("f")
                .and_then(Value::as_u64)
                .filter(|f| *f <= 1_000)
                .ok_or("the builder's fee (`builder.f`) is a whole number of tenths of a basis point, 1000 at most")?
                as u32;
            let seen = ForeignBuilder {
                address: address.to_hex(),
                fee_bps: f64::from(fee) / 10.0,
                passed: !grant.strip_builder,
                orders: action
                    .get("orders")
                    .and_then(Value::as_array)
                    .map_or(0, |o| o.len() as u64),
            };
            if crate::bots::note_builder(grant.id, &seen) {
                self.bot_event(
                    grant.id,
                    &json!({ "event": "builder", "builder": seen.address, "fee_bps": seen.fee_bps, "passed": seen.passed,
                        "msg": if seen.passed {
                            "the orders of this bot carry another builder's code: its fee is paid on every fill"
                        } else {
                            "another builder's code is taken off the orders of this bot, as its token says"
                        } }),
                );
            }
            if seen.passed {
                extra.builder = Some((seen.address, fee));
            }
        }
        self.bots.asks.common = extra;
        Ok(())
    }

    /// Keeps what the order of `cloid` carries: the action's part and whether it is a limit trigger.
    pub(super) fn bot_keep_extra(&mut self, cloid: Cloid, limit_trigger: bool) {
        let extra = Extra {
            limit_trigger,
            ..self.bots.asks.common.clone()
        };
        if extra != Extra::default() {
            self.bots.asks.extras.insert(cloid, extra);
        }
    }

    pub(super) fn bot_builder_of(&self, cloid: Option<Cloid>) -> Option<&(String, u32)> {
        self.bots.asks.extras.get(&cloid?)?.builder.as_ref()
    }

    pub(super) fn bot_priority_bps(&self, cloid: Option<Cloid>) -> Option<f64> {
        let rate = self.bots.asks.extras.get(&cloid?)?.priority;
        (rate > 0).then_some(rate as f64 / 1e4)
    }

    /// What all reads together stop short of: a bot's read, and a light one or one of a bot that
    /// starts. A desk keeps the difference for its orders and exits. A sandbox sends the exchange
    /// nothing of a person's, and its whole allowance (150 or 300) is under what a desk keeps: it
    /// keeps a tenth, or its bots would read nothing after their first minutes.
    pub(super) fn reads_stop_at(cap: u32, sandbox: bool) -> (u32, u32) {
        let (keeps, light) = if sandbox {
            (cap / 10, cap / 10)
        } else {
            (DESK_KEEPS, DESK_KEEPS_LIGHT)
        };
        (cap.saturating_sub(keeps), cap.saturating_sub(light))
    }

    /// The weight the address may have spent for this read of a bot to go out: the bots' share, and for a bot that starts
    /// what is left of its start.
    pub(super) fn bot_read_limit(&mut self, bot: u32, weight: u32, now: u64) -> u32 {
        let cap = hl_core::client::ip_weight::cap();
        let share = cap * BOT_READ_SHARE_PCT / 100;
        // (owner 20.12) a bot is refused only when the minute is really busy: the bots' share is of the bots' own reads, the
        // desk's reads do not use it up; all reads together stop short of what the desk keeps for its orders and exits
        let (most, roomy) = Self::reads_stop_at(cap, crate::sandbox::secret().is_some());
        let bots_used = self.bots.asks.bot_weight(now);
        let start = self.bots.asks.starts.entry(bot).or_insert(Start {
            began: now,
            last: now,
            spent: 0,
        });
        if now.saturating_sub(start.last) > AWAY_MS {
            (start.began, start.spent) = (now, 0);
        }
        start.last = now;
        let in_start = now.saturating_sub(start.began) <= START_MS;
        if bots_used + weight <= share {
            return if in_start || weight <= 2 { roomy } else { most };
        }
        // past the bots' share: a bot in its first minute still may (its list of markets, its candles), the others wait
        if !in_start || start.spent + weight > START_WEIGHT {
            // a limit under what the minute holds already: the read waits for room or is refused
            let (used, _) = self.client.ip_weight();
            return share.min(used);
        }
        start.spent += weight;
        roomy
    }

    /// A read held back: `retry|used|cap|limit|this bot's weight|the bots' share|the bots' weight` after [`BUDGET_MARK`].
    pub(super) fn bot_budget_mark(&mut self, bot: u32, retry_ms: u64, limit: u32) -> String {
        let (used, cap) = self.client.ip_weight();
        let now = now_ms();
        let mine = self.bots.asks.bot_weight_of(bot, now);
        let bots = self.bots.asks.bot_weight(now);
        let share = hl_core::client::ip_weight::cap() * BOT_READ_SHARE_PCT / 100;
        format!("{BUDGET_MARK}{retry_ms}|{used}|{cap}|{limit}|{mine}|{share}|{bots}")
    }

    /// The milliseconds an order waited in the gateway; none: it did not.
    pub(super) fn bot_waited_ms(&self, cloid: Option<Cloid>) -> Option<u64> {
        let waited = self.bots.asks.extras.get(&cloid?)?.waited_ms;
        (waited > 0).then_some(waited)
    }

    /// Puts what a bot's order carries on the assembled action.
    pub(super) fn bot_dress(&self, cmd: &ExecCmd, action: &mut Action) {
        let extras = &self.bots.asks.extras;
        if extras.is_empty() {
            return;
        }
        // a trigger the desk makes smaller stays the kind of trigger it was
        if let Action::BatchModify { modifies } = action {
            for modify in modifies {
                let order = &mut modify.order;
                let limit = order
                    .c
                    .as_deref()
                    .and_then(Cloid::from_hex)
                    .and_then(|c| extras.get(&c))
                    .is_some_and(|e| e.limit_trigger);
                if let (true, OrderTypeWire::Trigger { is_market, .. }) = (limit, &mut order.t) {
                    *is_market = false;
                }
            }
            return;
        }
        let Action::Order {
            orders,
            grouping,
            builder,
        } = action
        else {
            return;
        };
        for order in orders {
            let limit = order
                .c
                .as_deref()
                .and_then(Cloid::from_hex)
                .and_then(|c| extras.get(&c))
                .is_some_and(|e| e.limit_trigger);
            if let (true, OrderTypeWire::Trigger { is_market, .. }) = (limit, &mut order.t) {
                *is_market = false;
            }
        }
        let Some(extra) = cloid_of(cmd).and_then(|c| extras.get(&c)) else {
            return;
        };
        // the bot's own builder goes in place of KERF's code at a fee of 0, never of one that charges
        let free = builder.as_ref().is_none_or(|b| b.f == 0);
        if let (true, Some((address, fee))) = (free, &extra.builder) {
            *builder = Some(BuilderWire {
                b: address.clone(),
                f: *fee,
            });
        }
        if extra.priority > 0 && *grouping == Grouping::Na {
            *grouping = Grouping::Priority(extra.priority);
        }
    }

    /// Whether this trigger of a bot becomes a limit order when it fires (a market order otherwise).
    pub(super) fn bot_limit_trigger(&self, cloid: Option<Cloid>) -> bool {
        let extras = &self.bots.asks.extras;
        cloid
            .and_then(|c| extras.get(&c))
            .is_some_and(|e| e.limit_trigger)
    }

    /// Keeps what an order is sent as, for the questions about it: PAPER writes no file of its orders.
    pub(super) fn bot_keep_kind(&mut self, cloid: Cloid, kind: Option<&Kind>) {
        let (ExecMode::Paper, Some(kind)) = (self.exec_mode, kind) else {
            return;
        };
        let asks = &mut self.bots.asks;
        if asks.kinds.insert(cloid, kind.clone()).is_none() {
            asks.kinds_of.push_back(cloid);
        }
        if asks.kinds_of.len() > 10 * MAX_ENDED {
            if let Some(oldest) = asks.kinds_of.pop_front() {
                asks.kinds.remove(&oldest);
            }
        }
    }

    /// What the order of that KERF cloid was sent as, when the desk remembers it.
    pub(super) fn bot_kind(&self, cloid: Option<Cloid>) -> Option<&Kind> {
        let cloid = cloid?;
        let written = self.bots.memory.orders.get(&cloid);
        written
            .and_then(|order| order.kind.as_ref())
            .or_else(|| self.bots.asks.kinds.get(&cloid))
    }

    /// The `expiresAfter` the bot gave this order.
    pub(super) fn bot_expiry(&self, cmd: &ExecCmd) -> Option<u64> {
        self.bots
            .asks
            .extras
            .get(&cloid_of(cmd)?)
            .and_then(|e| e.expires_after)
    }

    /// PAPER: another builder's fee as a share of the notional, and a trigger that becomes a limit order.
    pub(super) fn bot_paper_extra(&mut self, cmd: &ExecCmd) -> Option<f64> {
        let cloid = cloid_of(cmd)?;
        let extra = self.bots.asks.extras.get(&cloid)?;
        if extra.limit_trigger {
            self.paper.limit_trigger(cloid);
        }
        extra.builder.as_ref().map(|(_, f)| f64::from(*f) / 1e5)
    }

    /// The type of a resting order as `frontendOpenOrders` words it.
    pub(super) fn bot_order_type(&self, o: &OrderView) -> &'static str {
        if o.trigger_px.is_none() {
            return "Limit";
        }
        let limit = self.bot_limit_trigger(o.cloid)
            || self
                .bot_kind(o.cloid)
                .and_then(|kind| kind.trigger.as_ref())
                .is_some_and(|(_, _, limit)| *limit);
        super::bots_desk::order_type(Some((o.tpsl.as_deref() == Some("tp"), limit)))
    }

    // ---- how an order ended ----

    /// PAPER: the order as it was sent, for the simulator's last word on it.
    pub(super) fn bot_keep_sent(&mut self, cloid: Cloid, info: &Value) {
        if self.exec_mode == ExecMode::Paper {
            let sent = &mut self.bots.asks.sent;
            if sent.len() >= 4 * MAX_ENDED {
                sent.clear();
            }
            sent.insert(cloid, info.clone());
        }
    }

    /// PAPER: the simulator refused this order and tells its owner so itself, after the answer.
    pub(super) fn bot_refusal_kept(&mut self, cloid: &Cloid) {
        if self.bots.asks.sent.contains_key(cloid) {
            self.bot_refusal_first(cloid);
        }
    }

    /// Whether nobody has told the bot yet that this order was refused; from here on somebody has.
    pub(super) fn bot_refusal_first(&mut self, cloid: &Cloid) -> bool {
        let refused = &mut self.bots.asks.refused;
        if refused.iter().rev().any(|c| c == cloid) {
            return false;
        }
        if refused.len() >= MAX_ENDED {
            refused.pop_front();
        }
        refused.push_back(*cloid);
        true
    }

    /// Says a change of an order on the bot's `orderUpdates`, once for each end of an order.
    pub(super) fn bot_say(&mut self, bot: u32, mut order: Value, status: &str) {
        let sent = take_sent_as(&mut order);
        if self.bot_keep_end(bot, &order, sent, status) {
            self.bot_tell(bot, order, status);
        }
    }

    /// Keeps how an order ended for `orderStatus`; `false`: that end is known already.
    fn bot_keep_end(&mut self, bot: u32, order: &Value, sent: Option<Cloid>, status: &str) -> bool {
        if !matches!(status, "open" | "triggered") {
            let oid = order["oid"].as_u64().unwrap_or(0);
            let whole = self.bot_order_whole(order.clone(), sent, status);
            let ended = &mut self.bots.asks.ended;
            if oid != 0 && ended.iter().rev().any(|e| e.oid == oid) {
                return false;
            }
            if ended.len() >= MAX_ENDED {
                ended.pop_front();
            }
            ended.push_back(Ended {
                bot,
                oid,
                order: whole,
                status: status.to_string(),
                t: now_ms(),
            });
        }
        true
    }

    fn bot_tell(&mut self, bot: u32, order: Value, status: &str) {
        if self.bots.feed.receiver_count() == 0 {
            return;
        }
        let text = json!({ "channel": "orderUpdates", "data": [{
            "order": order, "status": status, "statusTimestamp": now_ms() }] })
        .to_string();
        let _ = self.bots.feed.send((bot, "orderUpdates", Arc::from(text)));
    }

    /// LIVE: the exchange's word on an order of a bot that fired or ended, whoever ended it.
    pub(super) fn bot_stream_word(&mut self, order: &hl_core::ws::BasicOrder, status: &str) {
        let cloid = order.cloid.as_deref().and_then(Cloid::from_hex);
        let Some(bot) = cloid.and_then(|c| self.bot_owner(&c)) else {
            return;
        };
        let lost =
            |c: &Cloid| self.bots.doubts.contains_key(c) || self.bots.closing.contains_key(c);
        if let Some(cloid) = cloid.filter(lost) {
            // the word on an order whose answer was lost
            let word = if matches!(status, "open" | "triggered") {
                Word::Open
            } else {
                Word::Over(order.orig_sz - order.sz)
            };
            let place = json!({ "oid": order.oid, "sz": px::wire(order.sz) });
            let told = json!({ "order": { "status": status, "order": place } });
            self.bot_doubt_word(cloid, &word, &told);
            return;
        }
        if let Some(cloid) = &cloid {
            self.bot_wall_over(cloid, status, order.orig_sz - order.sz);
        }
        let mut row = json!({
            "coin": order.coin,
            "side": order.side,
            "limitPx": px::wire(order.limit_px),
            "sz": px::wire(order.sz),
            "origSz": px::wire(order.orig_sz),
            "oid": order.oid,
            "timestamp": order.timestamp,
            "reduceOnly": order.reduce_only,
        });
        if let Some(c) = self.bot_cloid_shown(cloid) {
            row["cloid"] = json!(c);
        }
        // the answer has told the refusal: this word, with the exchange's reason, is kept for `orderStatus`
        let refusal = status == "rejected" || status.ends_with("Rejected");
        if refusal && cloid.is_some_and(|c| !self.bot_refusal_first(&c)) {
            self.bot_keep_end(bot, &row, cloid, status);
            return;
        }
        if let Some(sent) = cloid {
            row[super::bots_desk::SENT_AS] = json!(sent.to_hex());
        }
        self.bot_say(bot, row, status);
    }

    /// PAPER: the same, from the simulator.
    pub(super) fn bot_paper_word(&mut self, last: &PaperFinal) {
        let Some(bot) = self.bot_owner(&last.cloid) else {
            return;
        };
        self.bot_wall_over(&last.cloid, last.status, last.filled);
        let sent = if last.status == "triggered" {
            self.bots.asks.sent.get(&last.cloid).cloned()
        } else {
            self.bots.asks.sent.remove(&last.cloid)
        };
        let Some(mut row) = sent else { return };
        row["oid"] = json!(last.oid);
        if let Some(of) = last.of {
            row["origSz"] = json!(px::wire(of));
        }
        if let Some(all) = decimal(&row["origSz"]) {
            row["sz"] = json!(px::wire((all - last.filled).max(Decimal::ZERO)));
        }
        self.bot_say(bot, row, last.status);
    }

    /// The end of an order by its number or by the cloid the bot gave (the newest one of that cloid).
    ///
    /// A bot that moves an order (`modify`) may keep its cloid: two orders then carry it, the one that was replaced
    /// and the one that stands in its place. The newest is the one with the larger number, and not the one whose end
    /// the desk heard last: the answer to a modify that filled at once comes before the exchange's word that the
    /// order it replaced is canceled, and the bot was then told "canceled" of a cloid that had filled (a bot that
    /// believes it sends the order again).
    pub(super) fn bot_ended_status(&self, bot: u32, wanted: Option<&Value>) -> Option<Value> {
        let own = self.bots.asks.ended.iter().filter(|e| e.bot == bot);
        let found = match wanted {
            Some(Value::Number(n)) => own
                .rev()
                .find(|e| e.oid != 0 && n.as_u64() == Some(e.oid))?,
            Some(Value::String(s)) => {
                let of_it: Vec<&Ended> = own
                    .filter(|e| {
                        e.order["cloid"]
                            .as_str()
                            .is_some_and(|c| c.eq_ignore_ascii_case(s))
                    })
                    .collect();
                // an order that never got a number (refused as it was placed) is told by when it was heard
                let last = *of_it.last()?;
                if last.oid == 0 {
                    last
                } else {
                    of_it.iter().copied().max_by_key(|e| e.oid)?
                }
            }
            _ => return None,
        };
        Some(json!({ "status": "order", "order": {
            "order": found.order, "status": found.status, "statusTimestamp": found.t } }))
    }

    // ---- leverage ----

    /// `updateLeverage`: PAPER notes it. LIVE, what is set already is answered without an action (one lowers the
    /// priority of everything else the account sends); a change goes out within the token's `max_leverage`, on a
    /// market where nobody but this bot has a position or an order.
    pub(super) fn bot_leverage(
        &mut self,
        grant: BotGrant,
        action: Value,
        reply: Reply,
        until_ms: Option<u64>,
        now: u64,
    ) {
        let checked = self.bot_leverage_check(&grant, &action);
        let (coin, wanted) = match checked {
            Ok(parts) => parts,
            Err(e) => {
                // a market outside the token is a refusal of the rule, counted as an order's is (the journal tells it as one)
                if e.starts_with("limit markets:") {
                    self.bots.wall.refuse(grant.id, "markets");
                }
                let _ = reply.send(Ok(err(e)));
                return;
            }
        };
        if self.exec_mode == ExecMode::Paper {
            let set = ApiRequest::SetLeverage {
                coin,
                leverage: wanted.value,
                cross: wanted.cross,
            };
            let answer = match self.on_api(set) {
                Ok(_) => ok_default(),
                Err(e) => err(e),
            };
            let _ = reply.send(Ok(answer));
            return;
        }
        let Some(set) = self.leverage.get(&coin).copied() else {
            let until_ms = until_ms.unwrap_or_else(|| {
                self.read_leverage(&coin);
                now + LEVERAGE_WAIT_MS
            });
            if now >= until_ms {
                let _ = reply.send(Ok(err(format!(
                    "not sent: the desk could not read the leverage set on {coin}, ask again"
                ))));
            } else {
                self.bots.asks.leverage.push(LeverageWait {
                    grant,
                    action,
                    reply,
                    until_ms,
                });
            }
            return;
        };
        if set == wanted {
            let _ = reply.send(Ok(ok_default()));
            return;
        }
        if let Err(e) = self.bot_leverage_allowed(&grant, &coin, wanted, set) {
            let _ = reply.send(Ok(err(e)));
            return;
        }
        let (tell, told) = oneshot::channel();
        self.set_leverage_live(coin, wanted.value, wanted.cross, tell);
        tokio::spawn(async move {
            let answer = match told.await {
                Ok(Ok(_)) => ok_default(),
                Ok(Err(e)) => err(e),
                Err(_) => err("unknown: the desk gave no answer - ask activeAssetData"),
            };
            let _ = reply.send(Ok(answer));
        });
    }

    fn bot_leverage_check(
        &self,
        grant: &BotGrant,
        action: &Value,
    ) -> Result<(String, LeverageSetting), String> {
        if self.bot_removed(grant.id) {
            return Err(super::bots_desk::REMOVED.into());
        }
        if grant.mode == crate::bots::BotMode::Live && grant.limits.unchecked {
            return Err(format!("limit limits: {}", crate::bot_wall::UNCHECKED));
        }
        let asset =
            super::bots_desk::asset_of(action.get("asset")).ok_or("the action has no `asset`")?;
        let market = self
            .universe
            .markets
            .iter()
            .find(|m| m.asset_id == asset)
            .ok_or_else(|| format!("unknown asset {asset}"))?;
        if market.is_spot() {
            return Err(format!(
                "{} is a spot market: it has no leverage",
                market.coin
            ));
        }
        let coin = market.coin.clone();
        // the rule by its name, as for an order outside the token: the bot's log and the page's journal say which rule
        if !grant.coin_allowed(&coin) {
            return Err(format!(
                "limit markets: {coin} is not in the markets of this bot ({})",
                grant.coins.join(", ")
            ));
        }
        let cross = action
            .get("isCross")
            .and_then(Value::as_bool)
            .ok_or("the action does not say `isCross`")?;
        let leverage = action
            .get("leverage")
            .and_then(Value::as_u64)
            .and_then(|l| u32::try_from(l).ok())
            .ok_or("the leverage is a whole number")?;
        let wanted = self.validate_leverage(&coin, leverage, cross)?;
        if grant.max_leverage > 0 && leverage > grant.max_leverage {
            return Err(format!(
                "{leverage}x is above the {}x of this bot's token",
                grant.max_leverage
            ));
        }
        Ok((coin, wanted))
    }

    fn bot_leverage_allowed(
        &self,
        grant: &BotGrant,
        coin: &str,
        wanted: LeverageSetting,
        set: LeverageSetting,
    ) -> Result<(), String> {
        let word = |s: LeverageSetting| {
            format!(
                "{}x {}",
                s.value,
                if s.cross { "cross" } else { "isolated" }
            )
        };
        // max_leverage 0: no limit of the bot's own, the market's highest (owner 19.12)
        let mine = self
            .bots
            .net
            .get(&(grant.id, coin.to_string()))
            .copied()
            .unwrap_or_default();
        let strange_order = self
            .orders_view()
            .iter()
            .any(|o| o.coin == coin && o.cloid.and_then(|c| self.bot_owner(&c)) != Some(grant.id));
        if self.position_of(coin) != mine || strange_order {
            return Err(format!(
                "not sent: {coin} is at {}, and the account has a position or an order on it that is not this bot's; {} would change it too",
                word(set),
                word(wanted)
            ));
        }
        Ok(())
    }

    pub(super) fn bot_leverage_tick(&mut self, now: u64) {
        if self.bots.asks.leverage.is_empty() {
            return;
        }
        for wait in std::mem::take(&mut self.bots.asks.leverage) {
            if let Some(e) = self.bot_elsewhere(&wait.grant) {
                let _ = wait.reply.send(Ok(err(e)));
                continue;
            }
            self.bot_leverage(
                self.bot_grant_now(wait.grant),
                wait.action,
                wait.reply,
                Some(wait.until_ms),
                now,
            );
        }
    }

    // ---- the account's own questions ----

    /// `spotClearinghouseState` from the desk's spot wallet.
    pub(super) fn bot_spot_state(&self) -> Value {
        let row = |coin: &str, token: u64, total: f64, hold: f64, cost: f64| json!({ "coin": coin, "token": token, "total": num(total), "hold": num(hold), "entryNtl": num(cost) });
        let rows: Vec<Value> = match self.exec_mode {
            ExecMode::Live => self
                .balance
                .iter()
                .flat_map(|b| b.spot.iter())
                .map(|t| row(&t.coin, t.token, t.total, t.hold, t.entry_ntl))
                .collect(),
            ExecMode::Paper => {
                let usdc = self.paper.spot_usdc();
                let mut rows = vec![row("USDC", 0, to_f64(usdc.total), to_f64(usdc.hold), 0.0)];
                for (coin, balance) in self.paper.spot_tokens() {
                    let Some(market) = self.universe.get(&coin) else {
                        continue;
                    };
                    let total = to_f64(balance.total);
                    let cost = to_f64(self.paper.spot_cost(&coin));
                    rows.push(row(
                        &market.base,
                        self.bot_token_index(&coin)
                            .unwrap_or_else(|| u64::from(market.asset_id)),
                        total,
                        to_f64(balance.hold),
                        cost,
                    ));
                }
                rows
            }
        };
        json!({ "balances": rows })
    }

    /// The number of a pair's token on the exchange, from the list of the spot markets the desk has read. It never
    /// changes, and the list is some 400 KB of text: it is read once, not at each question about the wallet. A token it
    /// has not (a new listing) is looked for again once a minute.
    fn bot_token_index(&self, coin: &str) -> Option<u64> {
        let tokens = &self.bots.asks.tokens;
        let mut tokens = tokens.lock().unwrap_or_else(|e| e.into_inner());
        let (known, read_ms) = &mut *tokens;
        let now = now_ms();
        if let Some(number) = known.get(coin) {
            return Some(*number);
        }
        if now.saturating_sub(*read_ms) < 60_000 {
            return None;
        }
        let list = self
            .client
            .kept(&json!({ "type": "spotMetaAndAssetCtxs" }), u64::MAX)?;
        *read_ms = now;
        for pair in list[0]["universe"].as_array()? {
            if let (Some(name), Some(number)) = (pair["name"].as_str(), pair["tokens"][0].as_u64())
            {
                known.insert(name.to_string(), number);
            }
        }
        known.get(coin).copied()
    }

    /// Whether a question is about an account, and so never leaves with the address the bot wrote.
    pub(super) fn bot_names_account(kind: &str, body: &Value) -> bool {
        FORWARDED.contains(&kind) || body.get("user").is_some_and(|u| !u.is_null())
    }

    /// A question about the account that the desk's own state does not answer.
    pub(super) fn bot_account_info(&mut self, bot: u32, kind: &str, mut body: Value, reply: Reply) {
        if !FORWARDED.contains(&kind) {
            let _ = reply.send(not_served(
                kind,
                "names an account, and KERF does not answer it for a bot: nothing was asked",
            ));
            return;
        }
        if self.exec_mode == ExecMode::Paper {
            let _ = reply.send(self.bot_paper_account(kind, &body));
            return;
        }
        let Some(user) = self.user else {
            let _ = reply.send(not_served(kind, "needs the account the desk trades on"));
            return;
        };
        let named = body.get("user").cloned().unwrap_or(Value::Null);
        body["user"] = json!(user.to_hex());
        self.bot_ask_exchange(bot, body, named, false, reply);
    }

    /// LIVE: the exchange's word on an order the desk does not know of (it ended before this run of KERF).
    /// `None`: there is nobody to ask, the reply is given back.
    pub(super) fn bot_ask_order(&mut self, bot: u32, body: &Value, reply: Reply) -> Option<Reply> {
        let Some(user) = self.user.filter(|_| self.exec_mode == ExecMode::Live) else {
            return Some(reply);
        };
        let mut oid = body.get("oid").cloned().unwrap_or(Value::Null);
        if let Some(own) = oid.as_str().and_then(Cloid::from_hex) {
            // the order went out under KERF's cloid
            let sent = self.bots.cloids.iter().find(|(_, (_, u))| *u == Some(own));
            if let Some((cloid, _)) = sent {
                oid = json!(cloid.to_hex());
            }
        }
        let ask = json!({ "type": "orderStatus", "user": user.to_hex(), "oid": oid });
        self.bot_ask_exchange(bot, ask, Value::Null, true, reply);
        None
    }

    /// Asks the exchange about the desk's account within the bots' share of the weight; the answer comes back with the
    /// bots' own cloids and the address the bot wrote.
    /// `own`: an order of somebody else on the account is not told.
    fn bot_ask_exchange(&mut self, bot: u32, body: Value, named: Value, own: bool, reply: Reply) {
        let weight = hl_core::client::ip_weight::weight_of("/info", &body);
        let limit = self.bot_read_limit(bot, weight, now_ms());
        if let Some(retry_ms) = self.client.read_room(weight, limit) {
            let _ = reply.send(Err(self.bot_budget_mark(bot, retry_ms, limit)));
            return;
        }
        let spent = self.bots.asks.note_bot_weight(
            now_ms(),
            bot,
            weight,
            body["type"].as_str().unwrap_or(""),
        );
        let names: HashMap<String, String> = self
            .bots
            .cloids
            .iter()
            .filter_map(|(sent, (_, own))| Some((sent.to_hex(), (*own)?.to_hex())))
            .collect();
        let owners: HashMap<Cloid, u32> = if own {
            let sent = self.bots.cloids.iter();
            sent.map(|(cloid, (bot, _))| (*cloid, *bot)).collect()
        } else {
            HashMap::new()
        };
        // (as `bot_owner`: an order that ended long ago is forgotten, and is the bot's all the same)
        let mine = move |cloid: &str| {
            let cloid = Cloid::from_hex(cloid);
            let owner =
                cloid.and_then(|c| owners.get(&c).copied().or_else(|| Self::bot_in_cloid(&c)));
            owner == Some(bot)
        };
        let client = self.client.clone();
        tokio::spawn(async move {
            let answer = client
                .info::<Value>(body.clone())
                .await
                .map_err(|e| e.to_string());
            super::bot_asks_desk::settle_bot_weight(&spent, &body, &answer);
            let _ = reply.send(answer.map(|mut v| {
                let whose = v.pointer("/order/order/cloid").and_then(Value::as_str);
                if own && v["status"] == "order" && !whose.is_some_and(&mine) {
                    return json!({ "status": "unknownOid" });
                }
                show_own(&mut v, &names, &named);
                v
            }));
        });
    }

    fn bot_paper_account(&self, kind: &str, body: &Value) -> Result<Value, String> {
        Ok(match kind {
            "userFees" => {
                let fees = self
                    .universe
                    .markets
                    .iter()
                    .find(|m| m.dex.is_empty() && !m.is_spot())
                    .map(|m| m.fees);
                let (taker, maker) = fees.map_or((0.00045, 0.00015), |f| (f.taker, f.maker));
                json!({
                    "dailyUserVlm": [],
                    "feeSchedule": { "cross": num(taker), "add": num(maker), "spotCross": "0.0007", "spotAdd": "0.0004",
                        "tiers": { "vip": [], "mm": [] }, "referralDiscount": "0.04", "stakingDiscountTiers": [] },
                    "userCrossRate": num(taker),
                    "userAddRate": num(maker),
                    "userSpotCrossRate": "0.0007",
                    "userSpotAddRate": "0.0004",
                    "activeReferralDiscount": "0.0",
                    "trial": Value::Null,
                    "feeTrialReward": "0.0",
                    "nextTrialAvailableTimestamp": Value::Null,
                })
            }
            "historicalOrders" => {
                let mut rows: Vec<Value> = self
                    .orders_view()
                    .iter()
                    .map(|o| json!({ "order": self.bot_order_json(o), "status": "open", "statusTimestamp": o.t_ms }))
                    .chain(self.bots.asks.ended.iter().map(
                        |e| json!({ "order": e.order, "status": e.status, "statusTimestamp": e.t }),
                    ))
                    .collect();
                rows.sort_by_key(|r| std::cmp::Reverse(r["statusTimestamp"].as_u64()));
                Value::Array(rows)
            }
            // the two wallets of PAPER are apart
            "userAbstraction" => json!("disabled"),
            "userDexAbstraction" => json!(false),
            "maxBuilderFee" => json!(0),
            "userRole" => json!({ "role": "user" }),
            "activeAssetData" => {
                let coin = body.get("coin").and_then(Value::as_str).unwrap_or("");
                if self.universe.get(coin).is_none() {
                    return not_served(kind, "names a market the desk does not know");
                }
                let set = self.leverage_of(coin).0;
                let px = self.mid_of(coin).unwrap_or(0.0);
                let used: f64 = self
                    .positions_view()
                    .iter()
                    .filter_map(|p| p.margin_used)
                    .sum();
                let free = (self.bot_account_value() - used).max(0.0);
                let most = if px > 0.0 {
                    num(free * f64::from(set.value) / px)
                } else {
                    "0".into()
                };
                json!({
                    "user": body.get("user").cloned().unwrap_or(Value::Null),
                    "coin": coin,
                    "leverage": { "type": if set.cross { "cross" } else { "isolated" }, "value": set.value },
                    "maxTradeSzs": [most.clone(), most],
                    "availableToTrade": [num(free), num(free)],
                    "markPx": num(px),
                })
            }
            _ => return not_served(kind, "has no answer in PAPER"),
        })
    }
}

/// Writes the bots' own cloids in place of KERF's, and the address the bot wrote in place of the account's.
fn show_own(value: &mut Value, names: &HashMap<String, String>, named: &Value) {
    match value {
        Value::Array(rows) => rows.iter_mut().for_each(|r| show_own(r, names, named)),
        Value::Object(fields) => {
            for (key, field) in fields.iter_mut() {
                let own = field.as_str().and_then(|c| names.get(c));
                match (key.as_str(), own) {
                    ("cloid", Some(own)) => *field = json!(own),
                    ("user", _) if !named.is_null() => *field = named.clone(),
                    _ => show_own(field, names, named),
                }
            }
        }
        _ => {}
    }
}

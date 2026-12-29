// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Orders of an unknown fate. A request got no answer (the connection broke, HTTP 5xx, a timeout): the order may rest,
//! may have filled, may never have arrived. The fills say nothing of it, they can be late together with the answer. So
//! the desk asks the exchange what became of the order by its client id (`orderStatus`) and hands the word to whoever
//! waits for it; until the word is there nothing is sent in its place. With no word for a while the person is told.
//!
//! "The exchange does not know this order" is a word only when the request has had time to arrive.
//!
//! When the word is that the order filled, its fills are read until they are here: the exchange stop that follows an
//! order is sized by them, and the read after the lost answer may have failed too.
//!
//! A read of the open orders that does not name an order an engine has resting is no word either: the node that
//! answered may be behind. The order counts as resting, and nothing is placed beside it, until the exchange says how
//! it ended. The same goes for an order no engine owns (a person's, a bot's, one placed elsewhere): it stays on the page
//! and in the limits of its bot.

use super::*;

/// How often one order is asked about, and how often once it has been asked [`OFTEN`] times.
const ASK_EVERY_MS: u64 = 700;
const ASK_SLOWLY_MS: u64 = 3_000;
const OFTEN: u32 = 12;
/// A request on its way when its answer was lost has arrived by now, or never will.
const ARRIVES_MS: u64 = 2_000;
/// With no word for this long the person is told.
const TELL_MS: u64 = 5_000;
const LOOK_EVERY_MS: u64 = 100;
/// How often the fills of an order that the exchange says filled are read, and how often after [`OFTEN`] reads.
const READ_FILLS_MS: u64 = 2_000;
const READ_FILLS_SLOWLY_MS: u64 = 15_000;
/// Fills nobody has told of for this long are not coming.
const READ_FILLS_FOR_MS: u64 = 600_000;
/// An order the exchange said rests, and does not know for this long, is not there. (A node that is behind does not
/// know a young order.)
const FORGOTTEN_MS: u64 = 10_000;
/// An order that is over is told of to its engine once its fills are here, or after this long.
const FILLS_FIRST_MS: u64 = 30_000;
/// The most questions on their way at once: a question weighs 2 of the 1,200 a minute, and after a break of the
/// connection a whole ladder may be asked about.
const ASK_AT_ONCE: usize = 8;

/// What the exchange says an order filled and its fills have not shown yet.
struct Unseen {
    coin: String,
    /// its answer was lost; otherwise the exchange answered or told what it filled
    lost: bool,
    filled: Decimal,
    since_ms: u64,
    read_ms: u64,
    reads: u32,
    told: bool,
}

/// An order an engine has resting that a read of the open orders did not name.
struct Missing {
    owner: Owner,
    coin: String,
    /// the exchange said that it is over, and when: its fills are waited for
    over: Option<(Decimal, u64)>,
}

/// An order of the account that no engine has resting, and that a read of the open orders did not name.
struct Stray {
    since_ms: u64,
    asked_ms: u64,
    asking: bool,
    asked: u32,
    unknown: u32,
}

struct Doubt {
    coin: String,
    /// it is one of [`Fates::missing`], not one without an answer
    missing: bool,
    since_ms: u64,
    asked_ms: u64,
    asking: bool,
    asked: u32,
    /// "unknown order", times in a row
    unknown: u32,
    told: bool,
}

#[derive(Default)]
pub(super) struct Fates {
    open: HashMap<Cloid, Doubt>,
    unseen: HashMap<Cloid, Unseen>,
    missing: HashMap<Cloid, Missing>,
    /// by the exchange's order id
    strays: HashMap<u64, Stray>,
    looked_ms: u64,
}

/// The order a question was about.
#[derive(Debug, Clone, Copy)]
enum Asked {
    Cloid(Cloid),
    Oid(u64),
}

pub struct OrderFate {
    order: Asked,
    asked_ms: u64,
    /// none: the question was not answered either
    answer: Option<Value>,
}

/// What the exchange says of an order.
#[derive(Debug, PartialEq)]
pub(super) enum Word {
    Open,
    /// it is over; what it filled
    Over(Decimal),
    Unknown,
}

/// How long after the last question the next one goes, after `asked` of them.
fn ask_every(asked: u32) -> u64 {
    if asked < OFTEN {
        ASK_EVERY_MS
    } else {
        ASK_SLOWLY_MS
    }
}

/// `orderStatus` read; none: words this desk does not know.
fn word_of(answer: &Value) -> Option<Word> {
    if answer["status"] == "unknownOid" {
        return Some(Word::Unknown);
    }
    let told = &answer["order"];
    let size = |key: &str| {
        let text = told["order"][key].as_str()?;
        Decimal::from_str(text).ok()
    };
    match told["status"].as_str()? {
        "open" | "triggered" | "waitingForFill" | "waitingForTrigger" => Some(Word::Open),
        "filled" => size("origSz").map(Word::Over),
        // canceled, marginCanceled, scheduledCancel, rejected, iocCancelRejected, ...
        ended if ended.contains("ancel") || ended.ends_with("ejected") => Some(Word::Over(
            (size("origSz")? - size("sz")?).max(Decimal::ZERO),
        )),
        _ => None,
    }
}

/// The market of an order of a task that works several deployers: each venue trades under its own number, which
/// its orders carry. Every such order was named by the task's first market, so a split's order on `io:NVDA` that
/// got no answer was said to the person as an order on `xyz:NVDA`.
fn venue_coin(venues: &[(u32, &str)], cloid: &Cloid) -> String {
    let of_it = parse_cloid(cloid).and_then(|(id, _, _)| venues.iter().find(|(v, _)| *v == id));
    of_it
        .or(venues.first())
        .map(|(_, coin)| coin.to_string())
        .unwrap_or_default()
}

impl Core {
    /// The orders somebody waits for the exchange's word on.
    fn orders_in_doubt(&self) -> Vec<(Cloid, String)> {
        let mut out = Vec::new();
        for chase in self.chases.values().filter(|c| !c.is_terminal()) {
            let coin = chase.coin();
            out.extend(chase.unknown_orders().into_iter().map(|c| (c, coin.into())));
        }
        for pair in self.pairs.values() {
            let coin = |cloid: Cloid| (cloid, pair.coin_of(&cloid).to_string());
            out.extend(pair.unknown_orders().into_iter().map(coin));
        }
        for iceberg in self.icebergs.values().filter(|i| !i.is_terminal()) {
            let coin = &iceberg.config().coin;
            let of = |cloid: Cloid| (cloid, coin.clone());
            out.extend(iceberg.unknown_orders().into_iter().map(of));
        }
        for owner in self.task_owners() {
            let Some(task) = self.task_ref(owner).filter(|t| !t.is_terminal()) else {
                continue;
            };
            let venues = task.venues();
            let unknown = task.unknown_orders().into_iter();
            out.extend(unknown.map(|c| (c, venue_coin(&venues, &c))));
        }
        for entry in self.entries.map.values().filter(|e| !e.is_terminal()) {
            let of = |cloid: Cloid| (cloid, entry.coin().to_string());
            out.extend(entry.unknown_orders().into_iter().map(of));
        }
        for reverse in self.reverses.values().filter(|r| !r.is_terminal()) {
            let of = |cloid: Cloid| (cloid, reverse.coin().to_string());
            out.extend(reverse.unknown_orders().into_iter().map(of));
        }
        for stop in self.brackets.values() {
            let of = |cloid: Cloid| (cloid, stop.coin().to_string());
            out.extend(stop.unknown_orders().into_iter().map(of));
        }
        out.extend(self.copy_doubts());
        out.extend(self.bot_doubts());
        out
    }

    /// A read of the open orders did not name an order that its engine has resting.
    pub(super) fn order_missing(&mut self, owner: Owner, cloid: Cloid) {
        let coin = self
            .live_orders
            .values()
            .find(|o| o.cloid == Some(cloid))
            .map(|o| o.coin.clone())
            .or_else(|| self.owner_coin(owner))
            .unwrap_or_default();
        self.fates.missing.entry(cloid).or_insert(Missing {
            owner,
            coin,
            over: None,
        });
    }

    /// A read of the open orders did not name an order of the account that no engine has resting.
    pub(super) fn order_strayed(&mut self, oid: u64, now: u64) {
        self.fates.strays.entry(oid).or_insert(Stray {
            since_ms: now,
            asked_ms: 0,
            asking: false,
            asked: 0,
            unknown: 0,
        });
    }

    /// Asks the exchange about the orders of [`Fates::strays`]; one that left the list (its end came on the stream, it
    /// was canceled) is not asked about.
    fn strays_tick(&mut self, now: u64) {
        let live = &self.live_orders;
        self.fates.strays.retain(|oid, _| live.contains_key(oid));
        let asking = self.fates.strays.values().filter(|s| s.asking).count();
        let mut ask = Vec::new();
        for (oid, stray) in &mut self.fates.strays {
            let every = ask_every(stray.asked);
            if stray.asking || now.saturating_sub(stray.asked_ms) < every {
                continue;
            }
            if asking + ask.len() >= ASK_AT_ONCE {
                break;
            }
            stray.asking = true;
            stray.asked_ms = now;
            stray.asked += 1;
            ask.push(*oid);
        }
        for oid in ask {
            self.ask_order_fate(Asked::Oid(oid), now);
        }
    }

    /// The exchange's word on an order of [`Fates::strays`].
    fn stray_word(&mut self, oid: u64, asked_ms: u64, answer: Option<Value>, now: u64) {
        let Some(stray) = self.fates.strays.get_mut(&oid) else {
            return;
        };
        stray.asking = false;
        let told = answer.unwrap_or_default();
        let filled = match word_of(&told) {
            None => return,
            Some(Word::Open) => {
                self.fates.strays.remove(&oid);
                self.rested_ms.insert(oid, now);
                return;
            }
            Some(Word::Over(filled)) => filled,
            Some(Word::Unknown) => {
                stray.unknown += 1;
                if stray.unknown < 2 || asked_ms.saturating_sub(stray.since_ms) < FORGOTTEN_MS {
                    return;
                }
                Decimal::ZERO
            }
        };
        self.fates.strays.remove(&oid);
        let Some(order) = self.live_orders.remove(&oid) else {
            return;
        };
        self.remember_closed(oid, now);
        self.state_dirty = true;
        let Some(cloid) = order.cloid else {
            return;
        };
        self.bot_order_ended(Some(&cloid.to_hex()), now);
        if self.bot_owner(&cloid).is_some() {
            self.bot_wall_over(&cloid, "ended", filled);
            self.fills_expected(cloid, &order.coin, filled, false, now, now);
        }
    }

    fn owner_coin(&self, owner: Owner) -> Option<String> {
        match owner {
            Owner::Chase(id) => self.chases.get(&id).map(|c| c.coin().to_string()),
            Owner::Ladder(id) => self.ladders.get(&id).map(|l| l.coin().to_string()),
            Owner::Bracket(id) => self.brackets.get(&id).map(|b| b.coin().to_string()),
            Owner::Iceberg(id) => self.icebergs.get(&id).map(|i| i.coin().to_string()),
            Owner::Entry(id) => self.entries.map.get(&id).map(|e| e.coin().to_string()),
            Owner::Pair(id) => self.pairs.get(&id).map(|p| p.coins()[0].to_string()),
            _ => self
                .task_ref(owner)
                .and_then(|t| t.venues().first().map(|(_, coin)| coin.to_string())),
        }
    }

    /// The missing orders the exchange is still to be asked about. One its engine no longer has resting (its end came
    /// on the stream, it is being canceled) is not asked about; one that is over goes to its engine with its fills.
    fn orders_missing(&mut self, now: u64) -> Vec<(Cloid, String)> {
        if self.fates.missing.is_empty() {
            return Vec::new();
        }
        let resting: HashSet<Cloid> = self.engines_resting().into_iter().map(|(_, c)| c).collect();
        self.fates
            .missing
            .retain(|cloid, _| resting.contains(cloid));
        let over: Vec<(Cloid, Owner, Decimal, u64)> = self
            .fates
            .missing
            .iter()
            .filter_map(|(cloid, m)| m.over.map(|(filled, at)| (*cloid, m.owner, filled, at)))
            .collect();
        for (cloid, owner, filled, at) in over {
            // the fills of an entry that fired while KERF was closed come with the read of that time, and its stop with
            // them: told before that its order is gone, it would end without one
            let coming = self.missed_fills.reading()
                && matches!(owner, Owner::Entry(id) if self.entries.map.get(&id).is_some_and(|e| e.is_adopted()));
            let waited = now.saturating_sub(at) >= FILLS_FIRST_MS && !coming;
            if self.fills_seen(&cloid) >= filled || waited {
                self.fates.missing.remove(&cloid);
                self.engine_order_gone(owner, cloid, now);
            }
        }
        self.fates
            .missing
            .iter()
            .filter(|(_, m)| m.over.is_none())
            .map(|(cloid, m)| (*cloid, m.coin.clone()))
            .collect()
    }

    /// What the fills this desk has seen of an order come to.
    fn fills_seen(&self, cloid: &Cloid) -> Decimal {
        self.fill_journal
            .iter()
            .filter(|f| f.hl.cloid == Some(*cloid))
            .map(|f| px::from_f64(f.sz))
            .sum()
    }

    /// The exchange says an order filled `filled`: its fills are read from `read_ms` on until they are here.
    pub(super) fn fills_expected(
        &mut self,
        cloid: Cloid,
        coin: &str,
        filled: Decimal,
        lost: bool,
        read_ms: u64,
        now: u64,
    ) {
        if filled <= self.fills_seen(&cloid) {
            return;
        }
        self.fates.unseen.entry(cloid).or_insert(Unseen {
            coin: coin.to_string(),
            lost,
            filled,
            since_ms: now,
            read_ms: read_ms.saturating_sub(READ_FILLS_MS),
            reads: 0,
            told: false,
        });
    }

    /// Asks the exchange about each order in doubt, one question at a time for each.
    pub(super) fn order_fates_tick(&mut self, now: u64) {
        if now.saturating_sub(self.fates.looked_ms) < LOOK_EVERY_MS {
            return;
        }
        self.fates.looked_ms = now;
        self.unseen_fills_tick(now);
        self.strays_tick(now);
        let mut doubts: Vec<(Cloid, String, bool)> = self
            .orders_in_doubt()
            .into_iter()
            .map(|(cloid, coin)| (cloid, coin, false))
            .collect();
        let missing = self.orders_missing(now);
        doubts.extend(missing.into_iter().map(|(cloid, coin)| (cloid, coin, true)));
        if doubts.is_empty() {
            self.fates.open.clear();
            return;
        }
        let wanted: HashSet<Cloid> = doubts.iter().map(|(cloid, ..)| *cloid).collect();
        self.fates.open.retain(|cloid, _| wanted.contains(cloid));
        let mut room =
            ASK_AT_ONCE.saturating_sub(self.fates.open.values().filter(|d| d.asking).count());
        let (mut ask, mut tell) = (Vec::new(), Vec::new());
        for (cloid, coin, missing) in doubts {
            let doubt = self.fates.open.entry(cloid).or_insert_with(|| Doubt {
                coin,
                missing,
                since_ms: now,
                asked_ms: 0,
                asking: false,
                asked: 0,
                unknown: 0,
                told: false,
            });
            if !doubt.told && now.saturating_sub(doubt.since_ms) >= TELL_MS {
                doubt.told = true;
                tell.push((doubt.coin.clone(), cloid, doubt.missing));
            }
            let every = ask_every(doubt.asked);
            if room > 0 && !doubt.asking && now.saturating_sub(doubt.asked_ms) >= every {
                room -= 1;
                doubt.asking = true;
                doubt.asked_ms = now;
                doubt.asked += 1;
                ask.push(cloid);
            }
        }
        for (coin, cloid, missing) in tell {
            if missing {
                let text = format!("an order on {} is not in Hyperliquid's list of open orders, and the exchange has not said what became of it for {} s: it counts as resting, and nothing is sent in its place until it does. Look at the open orders and the position on Hyperliquid (client id {})", self.display_name(&coin), TELL_MS / 1_000, cloid.to_hex());
                self.alert(AlertLevel::Critical, &coin, text);
                continue;
            }
            let (whose, then) = match self.bot_owner(&cloid) {
                Some(bot) if self.bots.closing.contains_key(&cloid) => (
                    format!("a closing order of {}", self.bot_name(bot)),
                    "the exit waits, and no second closing order is sent until it does",
                ),
                Some(bot) => (
                    format!("an order of {}", self.bot_name(bot)),
                    "the bot was told so, and the order's size stays in its limits until it does",
                ),
                None if self.stop_with_leg(&cloid).is_some() => (
                    "an exchange stop".to_string(),
                    "another one is placed, and this one is taken off once that one rests",
                ),
                None => (
                    "an order".to_string(),
                    "nothing is sent in its place until it does",
                ),
            };
            let text = format!("{whose} on {} got no answer, and the exchange has not said what became of it for {} s: {then}. Look at the open orders and the position on Hyperliquid (client id {})", self.display_name(&coin), TELL_MS / 1_000, cloid.to_hex());
            self.alert(AlertLevel::Critical, &coin, text);
        }
        for cloid in ask {
            self.ask_order_fate(Asked::Cloid(cloid), now);
        }
    }

    /// Reads the account's fills again until those of the orders that filled are here.
    fn unseen_fills_tick(&mut self, now: u64) {
        if self.fates.unseen.is_empty() {
            return;
        }
        let mut seen: HashMap<Cloid, Decimal> = HashMap::new();
        for fill in &self.fill_journal {
            if let Some(cloid) = fill.hl.cloid.filter(|c| self.fates.unseen.contains_key(c)) {
                *seen.entry(cloid).or_default() += px::from_f64(fill.sz);
            }
        }
        self.fates.unseen.retain(|cloid, order| {
            seen.get(cloid).is_none_or(|sz| *sz < order.filled)
                && now.saturating_sub(order.since_ms) < READ_FILLS_FOR_MS
        });
        let (mut read, mut tell) = (false, Vec::new());
        for (cloid, order) in &mut self.fates.unseen {
            let every = if order.reads < OFTEN {
                READ_FILLS_MS
            } else {
                READ_FILLS_SLOWLY_MS
            };
            if now.saturating_sub(order.read_ms) >= every {
                order.read_ms = now;
                order.reads += 1;
                read = true;
            }
            if !order.told && now.saturating_sub(order.since_ms) >= TELL_MS {
                order.told = true;
                tell.push((order.coin.clone(), order.filled, *cloid, order.lost));
            }
        }
        if read {
            self.request_resync_working("an order filled, and its fills are not here");
        }
        for (coin, filled, cloid, lost) in tell {
            let start = if lost { "got no answer; " } else { "is over: " };
            let text = format!("an order on {} {start}Hyperliquid says it filled {}, and its fills have not reached this desk for {} s: they are read again and again, the order keeps its place in the limits, and until they are here no stop follows them. Look at the position on Hyperliquid (client id {})", self.display_name(&coin), px::wire(filled), TELL_MS / 1_000, cloid.to_hex());
            self.alert(AlertLevel::Critical, &coin, text);
        }
    }

    fn ask_order_fate(&mut self, order: Asked, now: u64) {
        let tx = self.tx.clone();
        let told = move |answer| {
            let _ = tx.send(CoreMsg::OrderFate(OrderFate {
                order,
                asked_ms: now,
                answer,
            }));
        };
        if let (ExecMode::Paper, Asked::Cloid(cloid)) = (self.exec_mode, order) {
            // PAPER's exchange is here: what is not on its book is over with the fills it gave
            let rests = self.paper.orders().any(|o| o.cloid == cloid)
                || self.paper.triggers().any(|t| t.cloid == cloid);
            if rests {
                return told(Some(json!({ "order": { "status": "open" } })));
            }
            let filled: Decimal = self
                .fill_journal
                .iter()
                .filter(|f| f.hl.cloid == Some(cloid))
                .map(|f| px::from_f64(f.sz))
                .sum();
            let sizes = json!({ "origSz": px::wire(filled), "sz": "0" });
            return told(Some(
                json!({ "order": { "status": "filled", "order": sizes } }),
            ));
        }
        let Some(user) = self.user.filter(|_| !self.offline) else {
            return told(None);
        };
        let client = self.client.clone();
        tokio::spawn(async move {
            let oid = match order {
                Asked::Cloid(cloid) => json!(cloid.to_hex()),
                Asked::Oid(oid) => json!(oid),
            };
            let ask = json!({ "type": "orderStatus", "user": user.to_hex(), "oid": oid });
            told(client.info_urgent::<Value>(ask).await.ok());
        });
    }

    /// The exchange's answer about an order in doubt.
    pub(super) fn on_order_fate(&mut self, fate: OrderFate) {
        let now = now_ms();
        let cloid = match fate.order {
            Asked::Cloid(cloid) => cloid,
            Asked::Oid(oid) => return self.stray_word(oid, fate.asked_ms, fate.answer, now),
        };
        let Some(doubt) = self.fates.open.get_mut(&cloid) else {
            return;
        };
        doubt.asking = false;
        let Some(word) = fate.answer.as_ref().and_then(word_of) else {
            return;
        };
        if doubt.missing {
            return self.missing_word(cloid, fate, word, now);
        }
        let filled = match word {
            Word::Open => {
                doubt.unknown = 0;
                let told = fate.answer.unwrap_or_default();
                if !self.bot_doubt_word(cloid, &word, &told) {
                    self.route_order_open(cloid, now);
                }
                return;
            }
            Word::Over(filled) => filled,
            Word::Unknown => {
                doubt.unknown += 1;
                let arrived = fate.asked_ms.saturating_sub(doubt.since_ms) >= ARRIVES_MS;
                if doubt.unknown < 2 || !arrived {
                    return;
                }
                Decimal::ZERO
            }
        };
        let coin = doubt.coin.clone();
        self.fates.open.remove(&cloid);
        let told = fate.answer.unwrap_or_default();
        if !self.bot_doubt_word(cloid, &word, &told) {
            self.fills_expected(cloid, &coin, filled, true, now, now);
            self.copy_word(&cloid, filled);
            if let Some(id) = self.stop_with_leg(&cloid) {
                let arrived = !matches!(word, Word::Unknown);
                let commands = self
                    .brackets
                    .get_mut(&id)
                    .map(|b| b.on_order_final(cloid, arrived, now))
                    .unwrap_or_default();
                self.run_cmds(Owner::Bracket(id), commands);
            }
            self.route_order_final(cloid, filled, now);
            self.unseen_fills_tick(now);
        }
    }

    /// The exchange's word on an order that a read of the open orders did not name.
    fn missing_word(&mut self, cloid: Cloid, fate: OrderFate, word: Word, now: u64) {
        let told = fate.answer.unwrap_or_default();
        let Some(doubt) = self.fates.open.get_mut(&cloid) else {
            return;
        };
        let filled = match word {
            // a trigger that fired: its end is still to come, or has not reached the node that answers
            Word::Open if told["order"]["status"] == "triggered" => {
                doubt.unknown = 0;
                return self.entry_trigger_fired(&cloid, now);
            }
            Word::Open => {
                self.fates.open.remove(&cloid);
                self.fates.missing.remove(&cloid);
                let order = order_view_from_wire(&told["order"]["order"]);
                if order.oid != 0 && order.cloid == Some(cloid) {
                    self.order_rests(order.oid, order, now);
                }
                return;
            }
            Word::Over(filled) => filled,
            Word::Unknown => {
                doubt.unknown += 1;
                let waited = fate.asked_ms.saturating_sub(doubt.since_ms);
                if doubt.unknown < 2 || waited < FORGOTTEN_MS {
                    return;
                }
                Decimal::ZERO
            }
        };
        let coin = doubt.coin.clone();
        self.fates.open.remove(&cloid);
        let Some(missing) = self.fates.missing.get_mut(&cloid) else {
            return;
        };
        missing.over = Some((filled, now));
        let owner = missing.owner;
        let oids: Vec<u64> = self
            .live_orders
            .values()
            .filter(|o| o.cloid == Some(cloid))
            .map(|o| o.oid)
            .collect();
        for oid in oids {
            self.live_orders.remove(&oid);
            self.remember_closed(oid, now);
        }
        self.bot_order_ended(Some(&cloid.to_hex()), now);
        self.fills_expected(cloid, &coin, filled, false, now, now);
        // the engines that hear the last word of the order stream hear this one the same way; the others (a ladder, an
        // exchange stop) hear that the order is gone when its fills are here, and so does an entry of an earlier run
        let adopted = matches!(owner, Owner::Entry(id) if self.entries.map.get(&id).is_some_and(|e| e.is_adopted()));
        if !adopted {
            self.route_order_final(cloid, filled, now);
        }
        self.state_dirty = true;
        self.unseen_fills_tick(now);
        self.orders_missing(now);
    }

    /// The word on an order came another way.
    pub(super) fn fates_forget(&mut self, cloid: &Cloid) {
        self.fates.open.remove(cloid);
    }

    /// The exchange stop that placed this order.
    fn stop_with_leg(&self, cloid: &Cloid) -> Option<u32> {
        let (id, _, _) = parse_cloid(cloid)?;
        self.brackets
            .get(&id)
            .is_some_and(|b| b.owns(*cloid))
            .then_some(id)
    }

    /// The stops whose placement got no answer and that rest, as the order stream or a read of the open orders shows,
    /// those among them that Hyperliquid first said it did not have.
    pub(super) fn unsure_stops_tick(&mut self, now: u64) {
        let resting: Vec<Cloid> = self
            .brackets
            .values()
            .flat_map(|b| b.unknown_orders().into_iter().chain(b.late_orders()))
            .filter(|cloid| self.live_orders.values().any(|o| o.cloid == Some(*cloid)))
            .collect();
        for cloid in resting {
            self.route_order_open(cloid, now);
        }
    }

    /// An order in doubt rests on the book: whoever waits for the word takes it off, a stop keeps it.
    fn route_order_open(&mut self, cloid: Cloid, now: u64) {
        if let Some(id) = self.stop_with_leg(&cloid) {
            let commands = self
                .brackets
                .get_mut(&id)
                .map(|b| b.on_order_open(cloid, now))
                .unwrap_or_default();
            return self.run_cmds(Owner::Bracket(id), commands);
        }
        if let Some(id) = self.entry_holding(&cloid) {
            return self.entry_order_open(id, &cloid, now);
        }
        let Some((id, _, _)) = parse_cloid(&cloid) else {
            return;
        };
        let (owner, commands) = if let Some(chase) = self.chases.get_mut(&id) {
            (Owner::Chase(id), chase.on_order_open(&cloid, now))
        } else if let Some(pair) = self.pairs.get_mut(&id) {
            (Owner::Pair(id), pair.on_order_open(&cloid, now))
        } else if let Some(iceberg) = self.icebergs.get_mut(&id) {
            (Owner::Iceberg(id), iceberg.on_order_open(&cloid, now))
        } else if let Some(owner) = self.task_of_engine(id) {
            let commands = self
                .task_mut(owner)
                .map(|t| t.on_order_open(&cloid, now))
                .unwrap_or_default();
            (owner, commands)
        } else {
            return;
        };
        self.run_cmds(owner, commands);
        self.drain_notes();
    }
}

#[cfg(test)]
impl Core {
    /// The orders the exchange is being asked about because a read did not name them: of an engine, and the others.
    pub(super) fn orders_asked_about(&mut self) -> (Vec<Cloid>, Vec<u64>) {
        self.fates.looked_ms = 0;
        self.order_fates_tick(now_ms());
        let missing = self.fates.missing.keys().copied().collect();
        (missing, self.fates.strays.keys().copied().collect())
    }

    /// The exchange says the same of every one of those orders, asked `after_ms` after the read that lacked it.
    pub(super) fn exchange_says_of_the_missing(&mut self, after_ms: u64, answer: Value) {
        let (missing, strays) = self.orders_asked_about();
        for cloid in missing {
            self.exchange_says(cloid, after_ms, answer.clone());
        }
        for oid in strays {
            let since = self.fates.strays[&oid].since_ms;
            self.on_order_fate(OrderFate {
                order: Asked::Oid(oid),
                asked_ms: since + after_ms,
                answer: Some(answer.clone()),
            });
        }
    }

    /// Questions on their way: about the orders of an unknown fate and the missing ones, and about the others.
    pub(super) fn questions_on_their_way(&self) -> (usize, usize) {
        (
            self.fates.open.values().filter(|d| d.asking).count(),
            self.fates.strays.values().filter(|s| s.asking).count(),
        )
    }

    /// The exchange's answer to a question asked `after_ms` after the desk began to wait for one.
    pub(super) fn exchange_says(&mut self, cloid: Cloid, after_ms: u64, answer: Value) {
        let since = self.fates.open[&cloid].since_ms;
        self.on_order_fate(OrderFate {
            order: Asked::Cloid(cloid),
            asked_ms: since + after_ms,
            answer: Some(answer),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_order_of_a_split_is_named_by_the_market_it_is_on() {
        let venues = [(4, "xyz:NVDA"), (5, "io:NVDA")];
        let on = |engine: u32| venue_coin(&venues, &hl_engines::make_cloid(engine, 0, 7));
        assert_eq!(
            (on(4), on(5)),
            ("xyz:NVDA".to_string(), "io:NVDA".to_string())
        );
        // (an order under a number that is no venue's is the task's, said by its first market as before)
        assert_eq!(on(9), "xyz:NVDA");
        assert_eq!(venue_coin(&[], &hl_engines::make_cloid(4, 0, 7)), "");
    }

    #[test]
    fn the_exchanges_words_are_read_as_they_are() {
        let d = |text: &str| Decimal::from_str(text).unwrap();
        let told = |status: &str, orig: &str, left: &str| {
            json!({ "status": "order", "order": { "status": status,
            "statusTimestamp": 1, "order": { "coin": "ETH", "oid": 7, "origSz": orig, "sz": left } } })
        };
        assert_eq!(word_of(&told("open", "2", "2")), Some(Word::Open));
        assert_eq!(
            word_of(&told("filled", "2", "0.0")),
            Some(Word::Over(d("2")))
        );
        assert_eq!(
            word_of(&told("canceled", "2", "0.5")),
            Some(Word::Over(d("1.5")))
        );
        assert_eq!(
            word_of(&told("iocCancelRejected", "2", "2")),
            Some(Word::Over(d("0")))
        );
        assert_eq!(
            word_of(&json!({ "status": "unknownOid" })),
            Some(Word::Unknown)
        );
        // words this desk does not know are no word: it asks again
        for odd in [
            Value::Null,
            json!({}),
            json!({ "status": "order" }),
            told("canceled", "x", "1"),
            told("somethingNew", "1", "1"),
        ] {
            assert_eq!(word_of(&odd), None, "{odd}");
        }
    }
}

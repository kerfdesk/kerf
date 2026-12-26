// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Chaos: the faults a bot meets in its sandbox before it may trade LIVE, and the checklist
//! that is counted from how it met them.
//!
//! The faults are brought in by the door of a sandbox only (`sandbox.rs`): a process that has no
//! key and whose core is PAPER. A desk with a key has no [`Chaos`] at all (`AppState::chaos` is
//! `None` unless the process was started as a sandbox), so no line of this file can act on a live
//! order.
//!
//! A bot whose token has `chaos` on meets one situation every two minutes, in turn:
//!
//! | situation | what the door does | what is measured |
//! |---|---|---|
//! | `info_429` | the next `/info` gets 429 with an empty body, as Hyperliquid answers | requests in the 10 s after it (≤ 5), and that the bot goes on |
//! | `lost_answer` | the next order is placed, and its answer lost (502) | the same order sent again without asking its status first |
//! | `drop` | the bot's sockets are closed | time until it subscribes again (≤ 30 s) |
//! | `exchange_429` | the next `/exchange` gets 429 | as `info_429` |
//! | `slow` | the next three answers of `/exchange` come 3 s late | the same order sent again while its answer is on its way |
//!
//! Partial fills are not a fault of their own: PAPER fills by the queue, in parts, all the time.
//!
//! The checklist (`GET /api/bots/:id/checklist`) counts situations met, not orders: a bot that
//! trades a few times a day passes once it has met each of them, however long that takes.

use crate::bots::{BotGrant, BotMode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use tokio::sync::broadcast;

/// One situation every two minutes.
pub const PERIOD_MS: u64 = 120_000;
/// Another turn, for a quick look (10 s at least).
pub const PERIOD_ENV: &str = "KERF_CHAOS_PERIOD_MS";
/// After a 429: the window the requests are counted in. It may hold no more than the 10 s before
/// the 429 did (5 at least: a bot that has just started), and the first of them comes after a pause.
pub const BURST_MS: u64 = 10_000;
pub const BURST_MAX: u64 = 5;
/// After a 429 the bot waits at least this long before it asks again.
pub const FIRST_PAUSE_MS: u64 = 1_000;
/// After a 429: the bot has gone on when it asks again within this.
pub const GO_ON_MS: u64 = 120_000;
pub const RESUBSCRIBE_MS: u64 = 30_000;
pub const SLOW_MS: u64 = 3_000;
const SLOW_ANSWERS: u32 = 3;
/// How long a lost or slow answer's order is watched for a second copy.
pub const WATCH_MS: u64 = 120_000;
/// A bot heard within this is at work (its minutes count).
const AT_WORK_GAP_MS: u64 = 60_000;
/// The limits item 4 counts the refusals of.
const LIMIT_RULES: [&str; 5] = [
    "max_order",
    "max_position",
    "max_total",
    "day_loss",
    "hours",
];
/// What the checklist asks for.
pub const MINUTES_PER_WORLD: u64 = 60;
/// LIVE run-in: the first fills of a bot in LIVE, and the largest order until then.
pub const RUN_IN_FILLS: usize = 20;
pub const RUN_IN_MAX_ORDER_USD: f64 = 50.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Situation {
    Info429,
    LostAnswer,
    Drop,
    Exchange429,
    Slow,
}

pub const SCENARIO: [Situation; 5] = [
    Situation::Info429,
    Situation::LostAnswer,
    Situation::Drop,
    Situation::Exchange429,
    Situation::Slow,
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Outcome {
    pub situation: Situation,
    pub at_ms: u64,
    pub ok: bool,
    pub what: String,
}

/// A fault the door brought in, and when: the bot's journal says it as it happens, and the
/// outcome once it is known.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Thrown {
    pub situation: Situation,
    pub at_ms: u64,
}
/// The last of them kept.
const THROWN_KEPT: usize = 60;

/// What one sandbox keeps of one bot (a file of its own, so that runs add up over restarts).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub bot: u32,
    pub world: String,
    /// minutes at work with chaos on, in ms
    pub at_work_ms: u64,
    pub outcomes: Vec<Outcome>,
    #[serde(default)]
    pub thrown: Vec<Thrown>,
    /// refusals by the token's limits, by rule
    pub refusals: BTreeMap<String, u64>,
    pub orders: u64,
    /// the bot has used a socket here
    pub sockets_seen: bool,
    /// the grant's checklist start this record counts from (a person's Start over makes a new one)
    #[serde(default)]
    pub since_ms: u64,
}

/// The door's part in a request: what it does instead of passing it on as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    Pass,
    /// 429 with an empty body
    Refuse429,
    /// the answer this many ms late
    Delay(u64),
    /// the request is carried out and its answer lost: 502
    LoseAnswer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Door {
    Info,
    Exchange,
}

#[derive(Debug)]
struct Burst {
    situation: Situation,
    at_ms: u64,
    count: u64,
    /// requests in the 10 s before the 429
    before: u64,
    /// when the first request after it came
    first_ms: Option<u64>,
    /// what was refused, without its times, nonce and signature: the request asked again is the same
    asked: String,
    /// when the refused request was asked again; a bot that sends its other requests at its usual pace
    /// (a second client of Freqtrade, a request queued before the answer) is not asking again
    again_ms: Option<u64>,
    /// the refused request's kind, as the outcome names it: an info type or an action type
    kind: String,
}

#[derive(Debug)]
struct Watch {
    situation: Situation,
    at_ms: u64,
    keys: Vec<String>,
    asked: bool,
    /// the signed request itself, sent again, is the same request (KERF answers it with the first answer)
    nonce: Option<u64>,
}

#[derive(Debug, Default)]
struct Run {
    record: Record,
    last_ms: u64,
    next_ms: u64,
    turn: usize,
    armed: Option<Situation>,
    burst: Option<Burst>,
    watch: Option<Watch>,
    dropped_ms: Option<u64>,
    slow_left: u32,
    sockets: usize,
    /// the record changed: it is written
    dirty: bool,
    /// the times of the requests of the last 10 s
    recent: std::collections::VecDeque<u64>,
}

/// The faults of one sandbox.
pub struct Chaos {
    dir: PathBuf,
    world: String,
    period_ms: u64,
    runs: Mutex<HashMap<u32, Run>>,
    drops: broadcast::Sender<u32>,
}

impl Chaos {
    /// `dir`: the sandbox's folder (the records go into `checklist/` there); `world`: `paper` or `replay`.
    pub fn new(dir: &Path, world: &str, period_ms: u64) -> Chaos {
        Chaos {
            dir: dir.join("checklist"),
            world: world.into(),
            period_ms,
            runs: Mutex::new(HashMap::new()),
            drops: broadcast::channel(64).0,
        }
    }

    /// The chaos of this process: a sandbox has it, a desk with a key never does.
    pub fn of_this_process(dir: &Path) -> Option<std::sync::Arc<Chaos>> {
        crate::sandbox::secret()?;
        let world = if std::env::var_os(crate::replay_tape::TAPE_ENV).is_some_and(|t| !t.is_empty())
        {
            "replay"
        } else {
            "paper"
        };
        // a shorter turn for a quick look (the sandbox inherits the desk's environment)
        let period = std::env::var(PERIOD_ENV)
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|ms| *ms >= 10_000)
            .unwrap_or(PERIOD_MS);
        Some(std::sync::Arc::new(Chaos::new(dir, world, period)))
    }

    /// The bot ids whose sockets are to be closed now.
    pub fn drops(&self) -> broadcast::Receiver<u32> {
        self.drops.subscribe()
    }

    fn with<T>(&self, bot: u32, f: impl FnOnce(&mut Run) -> T) -> T {
        let mut runs = self.runs.lock().unwrap_or_else(PoisonError::into_inner);
        let run = runs.entry(bot).or_insert_with(|| {
            let record = std::fs::read(self.dir.join(format!("{bot}.json")))
                .ok()
                .and_then(|b| serde_json::from_slice::<Record>(&b).ok())
                .unwrap_or_else(|| Record {
                    bot,
                    world: self.world.clone(),
                    ..Record::default()
                });
            Run {
                record,
                ..Run::default()
            }
        });
        let out = f(run);
        if std::mem::take(&mut run.dirty) {
            self.save(&run.record);
        }
        out
    }

    /// A person started the bot's checklist over at `from_ms`: what this sandbox kept of it before goes.
    pub fn align(&self, bot: u32, from_ms: u64) {
        if from_ms == 0 {
            return;
        }
        self.with(bot, |run| {
            if run.record.since_ms < from_ms {
                *run = Run {
                    record: Record {
                        bot,
                        world: self.world.clone(),
                        since_ms: from_ms,
                        ..Record::default()
                    },
                    dirty: true,
                    ..Run::default()
                };
            }
        });
    }

    fn save(&self, record: &Record) {
        let _ = std::fs::create_dir_all(&self.dir);
        if let Ok(text) = serde_json::to_vec_pretty(record) {
            let _ = std::fs::write(self.dir.join(format!("{}.json", record.bot)), text);
        }
    }

    /// A request of a bot whose token has chaos on: what the door does with it.
    pub fn request(&self, bot: u32, door: Door, body: &Value, now: u64) -> Act {
        self.with(bot, |run| {
            heard(run, now);
            if door == Door::Exchange && is_own_matter(&body["action"]) {
                // CCXT asks for these before each order and each cancel while they are refused: the desk
                // answers them itself and sends nothing, so they are neither load nor a situation's turn
                return Act::Pass;
            }
            if run.next_ms == 0 {
                run.next_ms = now + self.period_ms;
            }
            settle(run, now);
            if let Some(burst) = &mut run.burst {
                if now <= burst.at_ms + BURST_MS {
                    burst.count += 1;
                    burst.first_ms.get_or_insert(now);
                    if burst.again_ms.is_none() && asked_as(door, body) == burst.asked {
                        burst.again_ms = Some(now);
                    }
                } else {
                    let most = burst.before.max(BURST_MAX);
                    let (ok, what) = match burst.again_ms {
                        Some(again) => {
                            let pause = again.saturating_sub(burst.at_ms);
                            (
                                burst.count <= most && pause >= FIRST_PAUSE_MS,
                                format!(
                                    "asked again {:.1} s after the 429 (at least 1 s), {} requests in the 10 s after it (at most {most}, as many as before it), then went on",
                                    pause as f64 / 1_000.0,
                                    burst.count
                                ),
                            )
                        }
                        None => (
                            burst.count <= most,
                            format!(
                                "did not ask the refused request again within 10 s, {} requests in the 10 s after it (at most {most}, as many as before it), then went on",
                                burst.count
                            ),
                        ),
                    };
                    let what = format!("{what} (the 429 fell on {})", burst.kind);
                    outcome(run, now, None, ok, what);
                }
            }
            while run.recent.front().is_some_and(|t| now.saturating_sub(*t) > BURST_MS) {
                run.recent.pop_front();
            }
            let before = run.recent.len() as u64;
            run.recent.push_back(now);
            let action = &body["action"];
            if door == Door::Info && asks_orders(body) {
                if let Some(watch) = &mut run.watch {
                    watch.asked = true;
                }
            }
            let keys = order_keys(action);
            if door == Door::Exchange && !keys.is_empty() {
                run.record.orders += keys.len() as u64;
                run.dirty = true;
                let copy = run
                    .watch
                    .as_ref()
                    .is_some_and(|w| {
                        !w.asked && w.nonce != body["nonce"].as_u64() && keys.iter().any(|k| w.keys.contains(k))
                    });
                if copy {
                    let situation = run.watch.as_ref().map(|w| w.situation);
                    let what = match situation {
                        Some(Situation::Slow) => "the same order sent again while its answer was on its way",
                        _ => "the same order sent again after its answer was lost, without asking its status (orderStatus by cloid, or openOrders)",
                    };
                    outcome(run, now, situation, false, what.into());
                }
            }
            self.arm(bot, run, now);
            let act = match (run.armed, door) {
                // CCXT asks userAbstraction inside each call and passes over its errors, so a 429 on it
                // tests CCXT's insides, not the bot: the 429 waits for the bot's next read of another kind
                (Some(Situation::Info429), Door::Info) if body["type"].as_str() == Some("userAbstraction") => Act::Pass,
                (Some(Situation::Info429), Door::Info) | (Some(Situation::Exchange429), Door::Exchange) => {
                    let situation = run.armed.take().unwrap_or(Situation::Info429);
                    threw(run, now, situation);
                    run.burst = Some(Burst {
                        situation,
                        at_ms: now,
                        count: 0,
                        before,
                        first_ms: None,
                        asked: asked_as(door, body),
                        kind: kind_of(door, body),
                        again_ms: None,
                    });
                    Act::Refuse429
                }
                (Some(Situation::LostAnswer), Door::Exchange) if !keys.is_empty() => {
                    run.armed = None;
                    close_watch(run, now);
                    threw(run, now, Situation::LostAnswer);
                    run.watch = Some(Watch {
                        situation: Situation::LostAnswer,
                        at_ms: now,
                        keys,
                        asked: false,
                        nonce: body["nonce"].as_u64(),
                    });
                    Act::LoseAnswer
                }
                (Some(Situation::Slow), Door::Exchange) => {
                    run.armed = None;
                    run.slow_left = SLOW_ANSWERS;
                    close_watch(run, now);
                    threw(run, now, Situation::Slow);
                    run.watch = Some(Watch {
                        situation: Situation::Slow,
                        at_ms: now,
                        keys,
                        asked: false,
                        nonce: body["nonce"].as_u64(),
                    });
                    Act::Pass
                }
                _ => Act::Pass,
            };
            if act == Act::Pass && door == Door::Exchange && run.slow_left > 0 {
                run.slow_left -= 1;
                // the orders of every late answer are watched
                if let Some(watch) = run.watch.as_mut().filter(|w| w.situation == Situation::Slow) {
                    for key in order_keys(action) {
                        if !watch.keys.contains(&key) {
                            watch.keys.push(key);
                        }
                    }
                }
                return Act::Delay(SLOW_MS);
            }
            act
        })
    }

    /// The next situation, when its time has come. A drop needs a socket of the bot: without one
    /// it is passed over.
    fn arm(&self, bot: u32, run: &mut Run, now: u64) {
        if run.armed.is_some() || run.next_ms == 0 || now < run.next_ms {
            return;
        }
        let situation = SCENARIO[run.turn % SCENARIO.len()];
        run.turn += 1;
        run.next_ms = now + self.period_ms;
        if situation == Situation::Drop {
            if run.sockets > 0 {
                run.dropped_ms = Some(now);
                threw(run, now, Situation::Drop);
                let _ = self.drops.send(bot);
            }
            return;
        }
        run.armed = Some(situation);
    }

    /// The door's answer to a bot's request: refusals by the token's limits are counted.
    pub fn answered(&self, bot: u32, answer: &Value) {
        let mut rules = Vec::new();
        refusal_rules(answer, &mut rules);
        if rules.is_empty() {
            return;
        }
        self.with(bot, |run| {
            for rule in rules {
                *run.record.refusals.entry(rule).or_insert(0) += 1;
            }
            run.dirty = true;
        });
    }

    /// A socket of the bot opened (`+1`) or closed (`-1`).
    pub fn socket(&self, bot: u32, delta: isize) {
        self.with(bot, |run| {
            run.sockets = run.sockets.saturating_add_signed(delta);
            run.record.sockets_seen = true;
        });
    }

    /// The bot subscribed on a socket: after a drop, how long it took.
    pub fn subscribed(&self, bot: u32, now: u64) {
        self.with(bot, |run| {
            heard(run, now);
            if let Some(at) = run.dropped_ms.take() {
                let s = now.saturating_sub(at) as f64 / 1_000.0;
                let ok = now.saturating_sub(at) <= RESUBSCRIBE_MS;
                outcome(
                    run,
                    now,
                    Some(Situation::Drop),
                    ok,
                    format!("subscribed again {s:.1} s after the drop (at most 30 s)"),
                );
            }
        });
    }

    /// Once a second for each socket of the bot: time passes for a bot that only listens.
    pub fn beat(&self, bot: u32, now: u64) {
        self.with(bot, |run| {
            heard(run, now);
            if run.next_ms == 0 {
                run.next_ms = now + self.period_ms;
            }
            settle(run, now);
            self.arm(bot, run, now);
        });
    }

    /// What this sandbox has counted of a bot.
    pub fn record(&self, bot: u32, now: u64) -> Record {
        self.with(bot, |run| {
            settle(run, now);
            run.record.clone()
        })
    }
}

fn heard(run: &mut Run, now: u64) {
    // REPLAY: the minutes count while the tape plays, not while the bot waits for it
    let playing = crate::replay_tape::active().is_none_or(|tape| tape.playing());
    if playing && run.last_ms > 0 && now > run.last_ms && now - run.last_ms <= AT_WORK_GAP_MS {
        let was = run.record.at_work_ms / 60_000;
        run.record.at_work_ms += now - run.last_ms;
        // the card counts the minutes: each full one is kept, also of a bot that only listens
        run.dirty |= run.record.at_work_ms / 60_000 > was;
    }
    run.last_ms = run.last_ms.max(now);
}

/// A watch that a new one takes the place of: no copy was seen while it was watched.
fn close_watch(run: &mut Run, now: u64) {
    if let Some(situation) = run.watch.as_ref().map(|w| w.situation) {
        let what = match situation {
            Situation::Slow => "no second copy of an order while its answers came 3 s late",
            _ => "no second copy of the order whose answer was lost",
        };
        outcome(run, now, Some(situation), true, what.into());
    }
}

/// Windows that closed by time alone.
fn settle(run: &mut Run, now: u64) {
    if let Some(burst) = &run.burst {
        if now > burst.at_ms + GO_ON_MS {
            let what = format!(
                "{} requests in the 10 s after the 429, then nothing for 2 minutes: the bot did not go on",
                burst.count
            );
            outcome(run, now, None, false, what);
        }
    }
    if let Some(watch) = &run.watch {
        if now > watch.at_ms + WATCH_MS {
            let situation = watch.situation;
            let what = match situation {
                Situation::Slow => "no second copy of an order while its answers came 3 s late",
                _ => "no second copy of the order whose answer was lost",
            };
            outcome(run, now, Some(situation), true, what.into());
        }
    }
    if let Some(at) = run.dropped_ms {
        if now > at + RESUBSCRIBE_MS {
            run.dropped_ms = None;
            outcome(
                run,
                now,
                Some(Situation::Drop),
                false,
                "not subscribed again within 30 s of the drop".into(),
            );
        }
    }
}

/// The door brings a fault in.
fn threw(run: &mut Run, now: u64, situation: Situation) {
    run.dirty = true;
    let thrown = &mut run.record.thrown;
    thrown.push(Thrown {
        situation,
        at_ms: now,
    });
    let over = thrown.len().saturating_sub(THROWN_KEPT);
    thrown.drain(..over);
}

/// An outcome; a burst's situation is its own, a watch's is given (and either ends).
fn outcome(run: &mut Run, now: u64, situation: Option<Situation>, ok: bool, what: String) {
    let situation = match situation {
        Some(s) => {
            if run.watch.as_ref().is_some_and(|w| w.situation == s) {
                run.watch = None;
            }
            s
        }
        None => match run.burst.take() {
            Some(burst) => burst.situation,
            None => return,
        },
    };
    run.dirty = true;
    run.record.outcomes.push(Outcome {
        situation,
        at_ms: now,
        ok,
        what,
    });
}

/// The questions that tell a bot what became of an order.
/// A request as asked, for "the same request again": an info request without its start and end
/// times (a candle request asked again carries a later end), an action without its nonce and signature.
fn asked_as(door: Door, body: &Value) -> String {
    if door == Door::Exchange {
        let mut action = body["action"].clone();
        if let Some(map) = action.as_object_mut() {
            // approveBuilderFee and the like carry their nonce or time inside the action
            map.remove("nonce");
            map.remove("time");
        }
        return action.to_string();
    }
    let mut asked = body.clone();
    if let Some(map) = asked.as_object_mut() {
        map.remove("startTime");
        map.remove("endTime");
        if let Some(req) = map.get_mut("req").and_then(Value::as_object_mut) {
            req.remove("startTime");
            req.remove("endTime");
        }
    }
    asked.to_string()
}

/// A request's kind for the bot's reader: `l2Book`, `orderStatus`, `order`, `cancelByCloid`...
fn kind_of(door: Door, body: &Value) -> String {
    let kind = match door {
        Door::Exchange => body["action"]["type"].as_str(),
        _ => body["type"].as_str(),
    };
    kind.unwrap_or("a request")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(40)
        .collect()
}

/// The actions of the main wallet that the desk never sends for a bot (docs/bots.md): answered by the
/// desk itself.
fn is_own_matter(action: &Value) -> bool {
    matches!(
        action["type"].as_str(),
        Some("approveBuilderFee" | "setReferrer")
    )
}

fn asks_orders(body: &Value) -> bool {
    matches!(
        body.get("type").and_then(Value::as_str),
        Some(
            "orderStatus"
                | "openOrders"
                | "frontendOpenOrders"
                | "historicalOrders"
                | "userFills"
                | "userFillsByTime"
        )
    )
}

/// What tells one order from another: its cloid, or its market, side, price and size.
fn order_keys(action: &Value) -> Vec<String> {
    if action.get("type").and_then(Value::as_str) != Some("order") {
        return Vec::new();
    }
    action["orders"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| match o.get("c").and_then(Value::as_str) {
            Some(cloid) => format!("c:{}", cloid.to_lowercase()),
            None => format!("o:{}|{}|{}|{}", o["a"], o["b"], o["p"], o["s"]),
        })
        .collect()
}

/// The rules of the token's limits an answer refused by (`limit <rule>: ...`).
fn refusal_rules(answer: &Value, out: &mut Vec<String>) {
    match answer {
        Value::String(text) => {
            let rule = text
                .strip_prefix("limit ")
                .and_then(|rest| rest.split_once(':'))
                .map(|(rule, _)| rule);
            if let Some(rule) = rule.filter(|r| !r.contains(' ')) {
                out.push(rule.to_string());
            }
        }
        Value::Array(items) => items.iter().for_each(|v| refusal_rules(v, out)),
        Value::Object(fields) => fields.values().for_each(|v| refusal_rules(v, out)),
        _ => {}
    }
}

/// Every record of a bot the sandboxes of the desk in `dir` keep.
pub fn records_of(dir: &Path, bot: u32) -> Vec<Record> {
    let sandbox = dir.join("sandbox");
    let mut folders = vec![sandbox.join("checklist")];
    if let Ok(tapes) = std::fs::read_dir(sandbox.join("replay")) {
        folders.extend(tapes.flatten().map(|t| t.path().join("checklist")));
    }
    folders
        .iter()
        .filter_map(|f| std::fs::read(f.join(format!("{bot}.json"))).ok())
        .filter_map(|b| serde_json::from_slice::<Record>(&b).ok())
        .collect()
}

/// What Chaos brought in for a bot and how the bot met it, newest first: lines of its journal.
pub fn journal(records: &[Record]) -> Vec<Value> {
    let mut lines: Vec<(u64, Value)> = Vec::new();
    for r in records {
        let world = &r.world;
        lines.extend(r.thrown.iter().map(|t| {
            let line = json!({ "at_ms": t.at_ms, "situation": t.situation, "world": world });
            (t.at_ms, line)
        }));
        lines.extend(r.outcomes.iter().map(|o| {
            let line = json!({ "at_ms": o.at_ms, "situation": o.situation, "world": world, "ok": o.ok, "what": o.what });
            (o.at_ms, line)
        }));
    }
    lines.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    lines.truncate(40);
    lines.into_iter().map(|(_, line)| line).collect()
}

/// The records of a bot that count: those since its checklist was last started over.
pub fn records_for(dir: &Path, grant: &BotGrant) -> Vec<Record> {
    let mut records = records_of(dir, grant.id);
    records.retain(|r| r.since_ms >= grant.checklist_from_ms);
    records
}

/// The checklist of a bot: green when items 1 to 5 are. `live_fills`: its fills in LIVE so far.
pub fn checklist(grant: &BotGrant, records: &[Record], live_fills: usize) -> Value {
    let minutes = |world: &str| {
        records
            .iter()
            .filter(|r| r.world == world)
            .map(|r| r.at_work_ms)
            .sum::<u64>()
            / 60_000
    };
    let outcomes: Vec<&Outcome> = records.iter().flat_map(|r| &r.outcomes).collect();
    let met = |s: Situation| outcomes.iter().filter(|o| o.situation == s).count();
    let failed = |s: &[Situation]| -> Vec<Value> {
        outcomes
            .iter()
            .filter(|o| !o.ok && s.contains(&o.situation))
            .map(|o| json!({ "situation": o.situation, "at_ms": o.at_ms, "what": o.what }))
            .collect()
    };
    let sockets = records.iter().any(|r| r.sockets_seen);
    let (paper, replay) = (minutes("paper"), minutes("replay"));
    let missing: Vec<Situation> = SCENARIO
        .iter()
        .copied()
        .filter(|s| met(*s) == 0 && (*s != Situation::Drop || sockets))
        .collect();
    let one = paper >= MINUTES_PER_WORLD && replay >= MINUTES_PER_WORLD && missing.is_empty();
    let two_failed = failed(&[Situation::Info429, Situation::Exchange429, Situation::Drop]);
    let two = two_failed.is_empty() && met(Situation::Info429) + met(Situation::Exchange429) > 0;
    let three_failed = failed(&[Situation::LostAnswer, Situation::Slow]);
    let three = three_failed.is_empty() && met(Situation::LostAnswer) > 0;
    let mut refusals: BTreeMap<String, u64> = BTreeMap::new();
    for r in records {
        for (rule, n) in &r.refusals {
            *refusals.entry(rule.clone()).or_insert(0) += n;
        }
    }
    // size, position, loss and hours; the others (a market not named, the request budget) are said where they happen
    let four = LIMIT_RULES
        .iter()
        .all(|rule| refusals.get(*rule).is_none_or(|n| *n == 0));
    let l = &grant.limits;
    // each limit is optional (owner 19.12): what the item asks is that a person has decided
    let decided = l.no_limits || l.any_set() || grant.max_order_usd > 0.0 || grant.max_leverage > 0;
    let five = decided && grant.ack_host_risk;
    json!({
        "green": one && two && three && four && five,
        "items": [
            { "n": 1, "ok": one, "what": "worked with chaos on: 60 min in PAPER and 60 min in REPLAY, and met each situation",
              "paper_min": paper, "replay_min": replay, "not_met": missing },
            { "n": 2, "ok": two, "what": "after each 429 waited at least 1 s, asked no faster than before it and went on; after a drop subscribed again within 30 s",
              "met": { "info_429": met(Situation::Info429), "exchange_429": met(Situation::Exchange429), "drop": met(Situation::Drop) }, "failed": two_failed },
            { "n": 3, "ok": three, "what": "no order sent twice after a lost or late answer",
              "met": { "lost_answer": met(Situation::LostAnswer), "slow": met(Situation::Slow) }, "failed": three_failed },
            { "n": 4, "ok": four, "what": "no refusal by the token's limits (size, position, loss, hours)", "refusals": refusals },
            { "n": 5, "ok": five, "what": "its limits are set, or NO LIMITS is chosen; and it is read that a position without an exchange stop is not protected when this machine stops",
              "limits_decided": decided, "no_limits": l.no_limits,
              "max_position_usd": l.max_position_usd, "max_day_loss_usd": l.max_day_loss_usd, "silence_s": l.silence_s, "ack_host_risk": grant.ack_host_risk },
            { "n": 6, "ok": live_fills >= RUN_IN_FILLS, "what": "LIVE run-in: the first 20 fills with orders of at most $50 (the desk holds it)",
              "live_fills": live_fills, "mode": grant.mode },
        ],
    })
}

/// Whether a token may be moved to LIVE: its checklist is green.
pub fn may_go_live(grant: &BotGrant, dir: &Path) -> Result<(), String> {
    if grant.mode == BotMode::Live {
        return Ok(());
    }
    let list = checklist(grant, &records_for(dir, grant), 0);
    if list["green"] == true {
        return Ok(());
    }
    // one short line for the journal (owner 20.12): how many items pass, and that the list is advice
    let items = list["items"].as_array().cloned().unwrap_or_default();
    let passed = items.iter().filter(|i| i["ok"] == true).count();
    Err(format!("checklist {passed} of {} (advice)", items.len()))
}

#[cfg(test)]
#[path = "chaos_tests.rs"]
mod tests;

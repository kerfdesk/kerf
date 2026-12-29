// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the gateway remembers of the bots' LIVE orders over a restart of KERF.
//!
//! The exchange keeps a bot's order while KERF is closed; the desk has to know afterwards whose it is.
//! One file per account next to the config (`kerf-bots-orders-<network>-<account>.jsonl`), one line per
//! record, written before the order is sent:
//!
//! * `order`: KERF's cloid, the bot, the cloid the bot gave, the market, the mid it was decided at;
//! * `fill`: a fill of such an order with its size, fee and realized PnL, from which the bot's own position
//!   and its day are counted again;
//! * `day`, `outside`, `stop`: what a bot's position was worth at 00:00 UTC, what the account held beside it, and
//!   whether its daily loss has stopped it;
//! * `request`: the nonce and the hash of a signed request, so one sent twice is not carried out twice.
//!
//! Past a size the file is written anew without what is not needed any more. A thread of its own does that, from the
//! file: the trading thread goes on writing to the old one, and at the end adds what was written meanwhile and puts the
//! new one in its place. Until that moment the old file has every line, so KERF may end or die at any point of it.
//!
//! The bot's id is in KERF's cloid as well (`bot_of_cloid`): an order is told to be a bot's even when the
//! file is lost. PAPER orders die with the process and are not written.

use crate::bot_ledger::Stop;
use hl_core::actions::Cloid;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;

const DAY_MS: u64 = 86_400_000;
/// An order that ended is kept this long (a late fill, a late `orderStatus`).
const KEEP_ENDED_MS: u64 = DAY_MS;
/// An order nothing more was heard of is kept this long.
const KEEP_OPEN_MS: u64 = 60 * DAY_MS;
/// The fills of the bots are kept this long one by one; older ones are in `net`.
const KEEP_FILLS_MS: u64 = 7 * DAY_MS;
/// A signed request is remembered this long.
const KEEP_REQUESTS_MS: u64 = DAY_MS;
/// The file is written anew, without what is not needed any more, past this size.
const COMPACT_AT: u64 = 16 * 1024 * 1024;
/// What the file does not have any more leaves the memory in portions of this many records a tick.
const FORGET_AT_ONCE: usize = 500;
/// The new file is put in place of the old one this many times, once a tick: another program may hold the old one.
const PLACE_TRIES: u32 = 30;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Order {
    pub cloid: String,
    pub bot: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own: Option<String>,
    pub coin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mid: Option<f64>,
    /// the closing order of an exit
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub exit: bool,
    /// another builder's code the order went out with
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builder: Option<String>,
    /// the order ids this order stands in place of: the desk made an order of the bot smaller, and the bot knows it
    /// by the id it was answered with
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub was: Vec<u64>,
    /// what kind of order it is, for the questions about it; none in a file of an earlier version
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<Kind>,
    pub t: u64,
}

/// What an order was sent as.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Kind {
    /// `Alo`, `Gtc` or `Ioc`; none: a trigger
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tif: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reduce: bool,
    /// a trigger: is it a target (`tp`), its price, and whether it becomes a limit order
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger: Option<(bool, String, bool)>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BotFill {
    pub tid: u64,
    pub oid: u64,
    pub bot: u32,
    pub cloid: String,
    pub coin: String,
    pub buy: bool,
    #[serde(deserialize_with = "hl_core::px::bounded")]
    pub px: Decimal,
    #[serde(deserialize_with = "hl_core::px::bounded")]
    pub sz: Decimal,
    #[serde(default)]
    pub crossed: bool,
    /// in USD where the fee is in USDC
    #[serde(default)]
    pub fee: f64,
    #[serde(default)]
    pub builder_fee: f64,
    #[serde(default)]
    pub pnl: f64,
    pub t: u64,
}

impl BotFill {
    pub fn signed(&self) -> Decimal {
        if self.buy {
            self.sz
        } else {
            -self.sz
        }
    }
}

/// How a day of a bot began on a market.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Mark {
    /// days since 1970, UTC
    pub day: u64,
    /// the mark at its first moment
    pub mark: Option<f64>,
    /// what the bot had made there before it
    pub earned: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "lowercase")]
enum Line {
    Schema {
        v: u32,
    },
    Order(Order),
    /// the order of that cloid ended
    End {
        cloid: String,
        t: u64,
    },
    Fill(BotFill),
    Request {
        bot: u32,
        key: String,
        t: u64,
    },
    /// what the fills dropped from the file had left a bot with
    Net {
        bot: u32,
        coin: String,
        #[serde(deserialize_with = "hl_core::px::bounded")]
        sz: Decimal,
    },
    /// every fill up to this moment is in the file
    Read {
        t: u64,
    },
    Day {
        bot: u32,
        coin: String,
        day: u64,
        #[serde(default)]
        mark: Option<f64>,
        earned: f64,
    },
    Outside {
        bot: u32,
        coin: String,
        #[serde(deserialize_with = "hl_core::px::bounded")]
        sz: Decimal,
        held: bool,
    },
    Stop {
        bot: u32,
        stopped: bool,
        day: u64,
        from: f64,
    },
    /// a person stopped the bot in the desk (true) or let it go on (false)
    Person {
        bot: u32,
        stopped: bool,
    },
    /// the actions of the account on a day
    Actions {
        day: u64,
        n: u64,
    },
}

fn day_line(bot: u32, coin: &str, m: &Mark) -> Line {
    Line::Day {
        bot,
        coin: coin.to_string(),
        day: m.day,
        mark: m.mark,
        earned: m.earned,
    }
}

fn stop_line(bot: u32, stop: &Stop) -> Line {
    Line::Stop {
        bot,
        stopped: stop.stopped,
        day: stop.day,
        from: stop.from,
    }
}

/// What a bot's fills made since a moment.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct BotDay {
    pub fills: u64,
    pub volume_usd: f64,
    pub fee_usd: f64,
    pub realized_usd: f64,
}

#[derive(Debug, Default)]
pub struct BotMemory {
    /// none: nothing is written (PAPER, an offline core)
    path: Option<PathBuf>,
    file: Option<std::fs::File>,
    size: u64,
    /// Not written anew again below this size: what the last time had to keep may be more than `COMPACT_AT` by itself.
    compact_at: u64,
    /// KERF's cloid -> the order
    pub orders: HashMap<Cloid, Order>,
    ended: HashMap<Cloid, u64>,
    pub fills: VecDeque<BotFill>,
    tids: HashSet<u64>,
    base: HashMap<(u32, String), Decimal>,
    pub marks: HashMap<(u32, String), Mark>,
    /// what the account held beside a bot, and whether the bot waits for a person there
    pub outside: HashMap<(u32, String), (Decimal, bool)>,
    pub stops: HashMap<u32, Stop>,
    /// bots a person stopped: they stay stopped across a restart until a person resumes them
    pub persons: HashSet<u32>,
    /// (day, actions of the account on it)
    pub actions: (u64, u64),
    /// the signed requests of earlier runs of KERF
    old_requests: HashSet<(u32, String)>,
    requests: VecDeque<(u32, String, u64)>,
    /// every fill up to this moment is in `fills` (0: nothing was written yet)
    pub read_to_ms: u64,
    pub problem: Option<String>,
    /// lines that could not be written and are in the memory only: they go before the next one that can
    missed: Vec<u8>,
    /// the file is being written anew
    rewrite: Option<Rewrite>,
    /// it is written, and stands beside the old one
    ready: Option<Ready>,
    /// orders the new file does not have
    leaving: Vec<Cloid>,
    /// something the file does not have any more may still be in the memory
    forgetting: bool,
}

#[derive(Debug)]
struct Rewrite {
    /// how much of the old file it reads
    upto: u64,
    stop: Arc<AtomicBool>,
    task: JoinHandle<std::io::Result<(PathBuf, Vec<Cloid>)>>,
}

#[derive(Debug)]
struct Ready {
    file: PathBuf,
    /// how much of the old file is in it
    upto: u64,
    tries: u32,
    dropped: Vec<Cloid>,
}

impl Drop for BotMemory {
    /// Nothing is waited for: the old file has every line. What was written beside it goes, now or at the next start.
    fn drop(&mut self) {
        if let Some(rewrite) = self.rewrite.take() {
            rewrite.stop.store(true, Ordering::Relaxed);
        }
        if let Some(ready) = self.ready.take() {
            let _ = std::fs::remove_file(ready.file);
        }
    }
}

/// The new file, beside the old one: the first `upto` bytes of it without what is not needed any more. And the orders
/// it leaves out.
fn written_anew(
    path: &Path,
    upto: u64,
    now_ms: u64,
    stop: &AtomicBool,
) -> std::io::Result<(PathBuf, Vec<Cloid>)> {
    let ended = || std::io::Error::from(std::io::ErrorKind::Interrupted);
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(upto)
        .read_to_end(&mut bytes)?;
    let mut memory = BotMemory::default();
    memory.read(&bytes);
    drop(bytes);
    if stop.load(Ordering::Relaxed) {
        return Err(ended());
    }
    let dropped = memory.prune(now_ms);
    let file = crate::config::write_beside(path, &memory.whole(), true)?;
    if stop.load(Ordering::Relaxed) {
        let _ = std::fs::remove_file(&file);
        return Err(ended());
    }
    Ok((file, dropped))
}

/// Removes what a rewrite left beside the file when KERF died in it.
fn remove_leftovers(path: &Path) {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return;
    };
    let begins = format!(".{}.", name.to_string_lossy());
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(&begins) && name.ends_with(".tmp") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

impl BotMemory {
    pub fn open(path: &Path, now_ms: u64) -> Self {
        let path = path.to_path_buf();
        let mut memory = BotMemory::default();
        memory.path = Some(path.clone());
        match std::fs::read(&path) {
            Ok(bytes) => {
                remove_leftovers(&path);
                memory.read(&bytes);
                memory.old_requests = memory
                    .requests
                    .iter()
                    .map(|(bot, key, _)| (*bot, key.clone()))
                    .collect();
                memory.compact(now_ms);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                memory.problem = Some(format!(
                    "the bots' order file {} could not be read: {e}",
                    path.display()
                ));
            }
        }
        memory
    }

    fn read(&mut self, bytes: &[u8]) {
        // a line cut by a crash is the last one; the others are read all the same
        for line in String::from_utf8_lossy(bytes).lines() {
            if let Ok(line) = serde_json::from_str::<Line>(line) {
                self.take(line);
            }
        }
    }

    fn take(&mut self, line: Line) {
        match line {
            Line::Schema { .. } => {}
            Line::Order(order) => {
                if let Some(cloid) = Cloid::from_hex(&order.cloid) {
                    self.orders.insert(cloid, order);
                }
            }
            Line::End { cloid, t } => {
                if let Some(cloid) = Cloid::from_hex(&cloid) {
                    self.ended.insert(cloid, t);
                }
            }
            Line::Fill(fill) => {
                if self.tids.insert(fill.tid) {
                    self.fills.push_back(fill);
                }
            }
            Line::Request { bot, key, t } => self.requests.push_back((bot, key, t)),
            Line::Net { bot, coin, sz } => {
                *self.base.entry((bot, coin)).or_default() += sz;
            }
            Line::Read { t } => self.read_to_ms = self.read_to_ms.max(t),
            Line::Day {
                bot,
                coin,
                day,
                mark,
                earned,
            } => {
                self.marks.insert((bot, coin), Mark { day, mark, earned });
            }
            Line::Outside {
                bot,
                coin,
                sz,
                held,
            } => {
                self.outside.insert((bot, coin), (sz, held));
            }
            Line::Stop {
                bot,
                stopped,
                day,
                from,
            } => {
                self.stops.insert(bot, Stop { stopped, day, from });
            }
            Line::Person { bot, stopped } => {
                if stopped {
                    self.persons.insert(bot);
                } else {
                    self.persons.remove(&bot);
                }
            }
            Line::Actions { day, n } => self.actions = (day, n),
        }
    }

    /// Whether the orders of bots are written to a file.
    pub fn keeps(&self) -> bool {
        self.path.is_some()
    }

    /// Writes what is in the memory already: a line that cannot be written now goes with the next one that can.
    fn keep(&mut self, line: &Line) {
        if self.write(line).is_err() {
            if let Ok(bytes) = serde_json::to_vec(line) {
                self.missed.extend(bytes);
                self.missed.push(b'\n');
            }
        }
    }

    fn write(&mut self, line: &Line) -> Result<(), String> {
        let Some(path) = self.path.clone() else {
            return Ok(());
        };
        let mut bytes = serde_json::to_vec(line).map_err(|e| e.to_string())?;
        bytes.push(b'\n');
        let done = (|| -> std::io::Result<()> {
            if self.file.is_none() {
                let mut file = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)?;
                let _ = crate::config::restrict_to_owner(&path);
                self.size = file.metadata()?.len();
                // a new file starts with its version; a line cut by a crash is closed first
                let head = if self.size == 0 {
                    serde_json::to_vec(&Line::Schema { v: 1 }).unwrap_or_default()
                } else {
                    Vec::new()
                };
                file.write_all(&[head, b"\n".to_vec()].concat())?;
                self.file = Some(file);
            }
            if let Some(file) = self.file.as_mut() {
                // (a part of these may be in the file from the last time: each of them may stand there twice)
                if !self.missed.is_empty() {
                    crate::disk::put(file, &path, &self.missed)?;
                    self.size += self.missed.len() as u64;
                    self.missed.clear();
                }
                crate::disk::put(file, &path, &bytes)?;
            }
            Ok(())
        })();
        match done {
            Ok(()) => {
                self.size += bytes.len() as u64;
                self.problem = None;
                Ok(())
            }
            Err(e) => {
                self.file = None;
                let text = format!("{} could not be written: {e}", path.display());
                self.problem = Some(text.clone());
                Err(text)
            }
        }
    }

    /// Notes an order before it is sent. An error means the file does not have it.
    pub fn note_order(&mut self, cloid: Cloid, order: Order) -> Result<(), String> {
        if !self.keeps() {
            return Ok(());
        }
        self.write(&Line::Order(order.clone()))?;
        self.orders.insert(cloid, order);
        Ok(())
    }

    pub fn note_end(&mut self, cloid: Cloid, now_ms: u64) {
        if self.orders.contains_key(&cloid) && !self.ended.contains_key(&cloid) {
            self.ended.insert(cloid, now_ms);
            self.keep(&Line::End {
                cloid: cloid.to_hex(),
                t: now_ms,
            });
        }
    }

    /// Notes a fill; false when it was known already.
    pub fn note_fill(&mut self, fill: BotFill) -> bool {
        if !self.keeps() || !self.tids.insert(fill.tid) {
            return false;
        }
        self.keep(&Line::Fill(fill.clone()));
        self.fills.push_back(fill);
        true
    }

    /// Whether this fill has been counted, in this run or an earlier one.
    pub fn knows(&self, tid: u64) -> bool {
        self.tids.contains(&tid)
    }

    pub fn note_read(&mut self, to_ms: u64) {
        if self.keeps() && to_ms > self.read_to_ms && !self.orders.is_empty() {
            self.read_to_ms = to_ms;
            self.keep(&Line::Read { t: to_ms });
        }
    }

    pub fn note_mark(&mut self, bot: u32, coin: &str, m: Mark) {
        if self.keeps() {
            self.marks.insert((bot, coin.to_string()), m);
            self.keep(&day_line(bot, coin, &m));
        }
    }

    pub fn note_outside(&mut self, bot: u32, coin: &str, sz: Decimal, held: bool) {
        let key = (bot, coin.to_string());
        if self.keeps() && self.outside.get(&key) != Some(&(sz, held)) {
            self.outside.insert(key, (sz, held));
            self.keep(&Line::Outside {
                bot,
                coin: coin.to_string(),
                sz,
                held,
            });
        }
    }

    pub fn note_stop(&mut self, bot: u32, stop: Stop) {
        if self.keeps() {
            self.stops.insert(bot, stop);
            self.keep(&stop_line(bot, &stop));
        }
    }

    pub fn note_person(&mut self, bot: u32, stopped: bool) {
        if self.keeps() {
            if stopped {
                self.persons.insert(bot);
            } else {
                self.persons.remove(&bot);
            }
            self.keep(&Line::Person { bot, stopped });
        }
    }

    pub fn note_actions(&mut self, day: u64, n: u64) {
        self.actions = (day, n);
        if self.keeps() {
            self.keep(&Line::Actions { day, n });
        }
    }

    /// Notes a signed request. False: an earlier run of KERF took the same one.
    pub fn note_request(&mut self, bot: u32, key: &str, now_ms: u64) -> bool {
        if !self.keeps() {
            return true;
        }
        if self.old_requests.contains(&(bot, key.to_string())) {
            return false;
        }
        self.requests.push_back((bot, key.to_string(), now_ms));
        self.keep(&Line::Request {
            bot,
            key: key.to_string(),
            t: now_ms,
        });
        true
    }

    /// What the bots' own fills left them with, by bot and market.
    pub fn net(&self) -> HashMap<(u32, String), Decimal> {
        let mut net = self.base.clone();
        for fill in &self.fills {
            *net.entry((fill.bot, fill.coin.clone())).or_default() += fill.signed();
        }
        net.retain(|_, size| !size.is_zero());
        net
    }

    pub fn since(&self, bot: u32, from_ms: u64) -> BotDay {
        let mut day = BotDay::default();
        for fill in self.fills.iter().filter(|f| f.bot == bot && f.t >= from_ms) {
            day.fills += 1;
            day.volume_usd += (fill.px * fill.sz).to_string().parse().unwrap_or(0.0);
            day.fee_usd += fill.fee;
            day.realized_usd += fill.pnl;
        }
        day
    }

    /// Where the read of the fills made while KERF was closed starts; none: no order of a bot is known.
    pub fn read_from_ms(&self) -> Option<u64> {
        let first = self.orders.values().map(|o| o.t).min()?;
        Some(self.read_to_ms.max(first))
    }

    /// Called by the trading thread: a rewrite is begun, looked at and put in place here, and none of it is waited for.
    pub fn tick(&mut self, now_ms: u64) {
        if self.rewrite.as_ref().is_some_and(|r| r.task.is_finished()) {
            self.rewritten();
        }
        if self.ready.is_some() {
            self.place();
        } else if self.forgetting {
            self.forget(now_ms);
        } else if self.rewrite.is_none() && self.size > COMPACT_AT.max(self.compact_at) {
            self.rewrite(now_ms);
        }
    }

    fn rewrite(&mut self, now_ms: u64) {
        let Some(path) = self.path.clone() else {
            return;
        };
        let stop = Arc::new(AtomicBool::new(false));
        let begun = std::fs::metadata(&path).and_then(|now| {
            let (upto, stop) = (now.len(), stop.clone());
            std::thread::Builder::new()
                .name("kerf-bots-orders".into())
                .spawn(move || written_anew(&path, upto, now_ms, &stop))
                .map(|task| (upto, task))
        });
        match begun {
            Ok((upto, task)) => self.rewrite = Some(Rewrite { upto, stop, task }),
            Err(e) => self.not_rewritten(&e),
        }
    }

    fn rewritten(&mut self) {
        let Some(rewrite) = self.rewrite.take() else {
            return;
        };
        let broke = |_| Err(std::io::Error::other("its thread broke off"));
        match rewrite.task.join().unwrap_or_else(broke) {
            Ok((file, dropped)) => {
                self.ready = Some(Ready {
                    file,
                    upto: rewrite.upto,
                    tries: 0,
                    dropped,
                });
            }
            Err(e) => self.not_rewritten(&e),
        }
    }

    /// Adds what was written to the old file since, and puts the new one in its place.
    fn place(&mut self) {
        let (Some(path), Some(mut ready)) = (self.path.clone(), self.ready.take()) else {
            return;
        };
        let added = (|| -> std::io::Result<u64> {
            let mut old = std::fs::File::open(&path)?;
            old.seek(SeekFrom::Start(ready.upto))?;
            let mut since = Vec::new();
            old.read_to_end(&mut since)?;
            let mut new = std::fs::OpenOptions::new().append(true).open(&ready.file)?;
            new.write_all(&since)?;
            ready.upto += since.len() as u64;
            Ok(new.metadata()?.len())
        })();
        let size = match added {
            Ok(size) => size,
            Err(e) => {
                let _ = std::fs::remove_file(&ready.file);
                return self.not_rewritten(&e);
            }
        };
        self.file = None;
        ready.tries += 1;
        match crate::disk::rename(&ready.file, &path) {
            Ok(()) => {
                self.size = size;
                // it doubles first: a line is written anew a time or two, however much a day holds
                self.compact_at = 2 * size;
                self.leaving = ready.dropped;
                self.forgetting = true;
            }
            Err(_) if ready.tries < PLACE_TRIES => self.ready = Some(ready),
            Err(e) => {
                let _ = std::fs::remove_file(&ready.file);
                self.not_rewritten(&e);
            }
        }
    }

    /// The old file stays as it is, with every line. Not tried again before it has doubled.
    fn not_rewritten(&mut self, e: &std::io::Error) {
        self.compact_at = 2 * self.size;
        if let Some(path) = &self.path {
            self.problem = Some(format!("{} could not be written anew: {e}", path.display()));
        }
    }

    /// Whether nothing is asked about this order any more.
    fn order_is_over(&self, cloid: &Cloid, now_ms: u64) -> bool {
        match (self.ended.get(cloid), self.orders.get(cloid)) {
            (Some(at), _) => now_ms.saturating_sub(*at) >= KEEP_ENDED_MS,
            (None, Some(order)) => now_ms.saturating_sub(order.t) >= KEEP_OPEN_MS,
            (None, None) => true,
        }
    }

    /// Fills before this moment are kept as what they left a bot with. A fill not read yet can only be younger than the
    /// last complete read.
    fn fills_from(&self, now_ms: u64) -> u64 {
        now_ms
            .saturating_sub(KEEP_FILLS_MS)
            .min(self.read_to_ms.saturating_sub(DAY_MS))
    }

    /// A portion of what the file does not have any more.
    fn forget(&mut self, now_ms: u64) {
        let mut left = FORGET_AT_ONCE;
        while left > 0 {
            let Some(cloid) = self.leaving.pop() else {
                break;
            };
            left -= 1;
            if self.order_is_over(&cloid, now_ms) {
                self.orders.remove(&cloid);
                self.ended.remove(&cloid);
            }
        }
        let cut = self.fills_from(now_ms);
        while left > 0 && self.fills.front().is_some_and(|f| f.t < cut) {
            left -= 1;
            if let Some(fill) = self.fills.pop_front() {
                self.tids.remove(&fill.tid);
                *self.base.entry((fill.bot, fill.coin.clone())).or_default() += fill.signed();
            }
        }
        let old = |r: &(u32, String, u64)| now_ms.saturating_sub(r.2) >= KEEP_REQUESTS_MS;
        while left > 0 && self.requests.front().is_some_and(old) {
            left -= 1;
            self.requests.pop_front();
        }
        if left > 0 {
            self.leaving = Vec::new();
            self.base.retain(|_, size| !size.is_zero());
            self.outside.retain(|_, (sz, held)| *held || !sz.is_zero());
            self.forgetting = false;
        }
    }

    /// Drops what is not needed any more; the orders it dropped.
    fn prune(&mut self, now_ms: u64) -> Vec<Cloid> {
        let over: Vec<Cloid> = self
            .orders
            .keys()
            .copied()
            .filter(|cloid| self.order_is_over(cloid, now_ms))
            .collect();
        for cloid in &over {
            self.orders.remove(cloid);
        }
        let orders = &self.orders;
        self.ended.retain(|cloid, _| orders.contains_key(cloid));
        let cut = self.fills_from(now_ms);
        let (old, kept): (Vec<BotFill>, Vec<BotFill>) =
            self.fills.drain(..).partition(|f| f.t < cut);
        for fill in old {
            self.tids.remove(&fill.tid);
            *self.base.entry((fill.bot, fill.coin.clone())).or_default() += fill.signed();
        }
        self.fills = kept.into();
        self.base.retain(|_, size| !size.is_zero());
        self.requests
            .retain(|(_, _, t)| now_ms.saturating_sub(*t) < KEEP_REQUESTS_MS);
        self.outside.retain(|_, (sz, held)| *held || !sz.is_zero());
        over
    }

    /// All of it, as the file begins.
    fn whole(&self) -> Vec<u8> {
        let mut lines = vec![Line::Schema { v: 1 }];
        lines.extend(self.base.iter().map(|((bot, coin), sz)| Line::Net {
            bot: *bot,
            coin: coin.clone(),
            sz: *sz,
        }));
        if self.read_to_ms > 0 {
            lines.push(Line::Read { t: self.read_to_ms });
        }
        lines.extend(self.marks.iter().map(|((b, c), m)| day_line(*b, c, m)));
        lines.extend(self.stops.iter().map(|(b, s)| stop_line(*b, s)));
        lines.extend(self.persons.iter().map(|b| Line::Person {
            bot: *b,
            stopped: true,
        }));
        if self.actions.0 > 0 {
            let (day, n) = self.actions;
            lines.push(Line::Actions { day, n });
        }
        lines.extend(
            self.outside
                .iter()
                .map(|((bot, coin), (sz, held))| Line::Outside {
                    bot: *bot,
                    coin: coin.clone(),
                    sz: *sz,
                    held: *held,
                }),
        );
        let mut orders: Vec<&Order> = self.orders.values().collect();
        orders.sort_by(|a, b| (a.t, &a.cloid).cmp(&(b.t, &b.cloid)));
        lines.extend(orders.into_iter().cloned().map(Line::Order));
        lines.extend(self.ended.iter().map(|(cloid, t)| Line::End {
            cloid: cloid.to_hex(),
            t: *t,
        }));
        lines.extend(self.fills.iter().cloned().map(Line::Fill));
        lines.extend(self.requests.iter().map(|(bot, key, t)| Line::Request {
            bot: *bot,
            key: key.clone(),
            t: *t,
        }));
        let mut bytes = Vec::new();
        for line in &lines {
            bytes.extend(serde_json::to_vec(line).unwrap_or_default());
            bytes.push(b'\n');
        }
        bytes
    }

    /// Drops what is not needed any more and writes the file anew, all at once: at the start, before anything trades.
    fn compact(&mut self, now_ms: u64) {
        let Some(path) = self.path.clone() else {
            return;
        };
        self.prune(now_ms);
        let bytes = self.whole();
        self.file = None;
        let was = std::mem::replace(&mut self.size, bytes.len() as u64);
        // it doubles first: a line is written anew a time or two, however much a day holds
        self.compact_at = 2 * self.size;
        if let Err(e) = crate::config::write_atomically(&path, &bytes, true) {
            // still the old size: not tried again at every tick either
            self.compact_at = 2 * was.max(self.size);
            // the old file stays as it was: nothing is lost by it
            self.problem = Some(format!("{} could not be written: {e}", path.display()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::str::FromStr;

    fn size_of(text: &str) -> Decimal {
        Decimal::from_str(text).unwrap()
    }

    fn file() -> PathBuf {
        let d = std::env::temp_dir().join(format!("kerf-bot-memory-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&d).unwrap();
        d.join("bots.jsonl")
    }

    fn cloid(n: u8) -> Cloid {
        Cloid([n; 16])
    }

    fn order(n: u8, bot: u32, t: u64) -> Order {
        Order {
            cloid: cloid(n).to_hex(),
            bot,
            own: Some(cloid(n + 100).to_hex()),
            coin: "ETH".into(),
            mid: Some(2_000.0),
            exit: false,
            builder: None,
            was: Vec::new(),
            kind: None,
            t,
        }
    }

    fn fill(tid: u64, n: u8, buy: bool, sz: &str, t: u64) -> BotFill {
        BotFill {
            tid,
            oid: tid,
            bot: 1,
            cloid: cloid(n).to_hex(),
            coin: "ETH".into(),
            buy,
            px: size_of("2000"),
            sz: size_of(sz),
            crossed: false,
            fee: 0.01,
            builder_fee: 0.0,
            pnl: 0.5,
            t,
        }
    }

    #[test]
    fn what_was_written_is_read_back_and_a_cut_line_costs_only_itself() {
        let d = file();
        let now = 100 * DAY_MS;
        let mut m = BotMemory::open(&d, now);
        m.note_order(cloid(1), order(1, 1, now)).unwrap();
        assert!(m.note_fill(fill(7, 1, true, "0.3", now)));
        assert!(!m.note_fill(fill(7, 1, true, "0.3", now)), "once only");
        assert!(m.note_request(1, "5:aa", now));
        drop(m);
        let mut file = std::fs::OpenOptions::new().append(true).open(&d).unwrap();
        file.write_all(b"{\"k\":\"order\",\"clo").unwrap();
        drop(file);

        let mut m = BotMemory::open(&d, now + 1);
        assert_eq!(m.orders[&cloid(1)], order(1, 1, now));
        assert_eq!(m.net()[&(1, "ETH".to_string())], size_of("0.3"));
        assert!(
            !m.note_request(1, "5:aa", now + 1),
            "taken before the restart"
        );
        assert!(
            m.note_request(2, "5:aa", now + 1),
            "another bot's is another"
        );
        assert!(m.note_request(1, "6:aa", now + 1));
        m.note_order(cloid(2), order(2, 1, now + 1)).unwrap();
        drop(m);
        let m = BotMemory::open(&d, now + 2);
        assert_eq!(
            m.orders.len(),
            2,
            "what is written after a cut line is read"
        );
        assert!(m.problem.is_none());
    }

    #[test]
    fn old_records_go_and_the_position_they_made_stays() {
        let d = file();
        let start = 100 * DAY_MS;
        let mut m = BotMemory::open(&d, start);
        m.note_order(cloid(1), order(1, 1, start)).unwrap();
        m.note_order(cloid(2), order(2, 1, start)).unwrap();
        m.note_fill(fill(1, 1, true, "0.5", start));
        m.note_end(cloid(1), start);
        m.note_read(start + 20 * DAY_MS);
        m.note_fill(fill(2, 2, false, "0.2", start + 20 * DAY_MS));
        drop(m);
        let later = start + 20 * DAY_MS + 1;
        let m = BotMemory::open(&d, later);
        assert!(!m.orders.contains_key(&cloid(1)), "ended long ago");
        assert!(
            m.orders.contains_key(&cloid(2)),
            "never heard to have ended"
        );
        assert_eq!(m.fills.len(), 1);
        assert_eq!(m.net()[&(1, "ETH".to_string())], size_of("0.3"));
        // and once more from the file just written
        let m = BotMemory::open(&d, later);
        assert_eq!(m.net()[&(1, "ETH".to_string())], size_of("0.3"));
        assert_eq!(m.since(1, start + DAY_MS).fills, 1);
    }

    /// Ticks until the file is written anew, in its place, and what it does not have has left the memory.
    fn tick_until_done(m: &mut BotMemory, now: u64) {
        for _ in 0..3_000 {
            m.tick(now);
            if m.rewrite.is_none() && m.ready.is_none() && !m.forgetting {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("it was never written anew: {:?}", m.problem);
    }

    /// The requests of a day long past, more than a file has before it is written anew.
    fn fill_up(m: &mut BotMemory, then: u64) {
        let long = "a".repeat(1024 * 1024);
        for n in 0..17 {
            assert!(m.note_request(1, &format!("{n}:{long}"), then));
        }
    }

    fn beside(d: &Path) -> usize {
        std::fs::read_dir(d.parent().unwrap()).unwrap().count() - 1
    }

    /// The trading thread does not write the file anew: it goes on writing its lines, and none of them is lost or there
    /// twice, whether KERF dies before the new file is in place or after.
    #[test]
    fn what_is_written_while_the_file_is_written_anew_is_in_it() {
        let d = file();
        let now = 100 * DAY_MS;
        let mut m = BotMemory::open(&d, now);
        m.note_order(cloid(1), order(1, 1, now - DAY_MS)).unwrap();
        m.note_order(cloid(2), order(2, 1, now - 3 * DAY_MS))
            .unwrap();
        m.note_end(cloid(2), now - 2 * DAY_MS);
        assert!(m.note_fill(fill(1, 1, true, "0.3", now - 5)));
        fill_up(&mut m, now - 2 * DAY_MS);
        let was = std::fs::metadata(&d).unwrap().len();
        m.tick(now);
        assert!(m.rewrite.is_some(), "a thread of its own does it");
        assert!(std::fs::metadata(&d).unwrap().len() >= was, "not yet");
        // nothing is put in place but by a tick: all of this comes in between
        m.note_order(cloid(3), order(3, 2, now)).unwrap();
        assert!(m.note_fill(fill(2, 3, false, "0.1", now + 1)));
        m.note_end(cloid(1), now + 2);
        m.note_person(7, true);
        m.note_person(7, false);
        m.note_person(8, true);
        let whole = |m: &BotMemory, what: &str| {
            assert!(m.orders.contains_key(&cloid(1)), "{what}");
            assert!(m.orders.contains_key(&cloid(3)), "{what}");
            assert_eq!(m.ended.get(&cloid(1)), Some(&(now + 2)), "{what}");
            assert_eq!(m.fills.len(), 2, "{what}");
            assert_eq!(m.persons, HashSet::from([8]), "{what}: in their order");
        };
        let copy = d.with_file_name("copy.jsonl");
        std::fs::copy(&d, &copy).unwrap();
        whole(&BotMemory::open(&copy, now), "died before it was in place");
        std::fs::remove_file(&copy).unwrap();

        tick_until_done(&mut m, now);
        whole(&m, "in the memory");
        assert!(!m.orders.contains_key(&cloid(2)) && m.requests.is_empty());
        let text = std::fs::read_to_string(&d).unwrap();
        assert!(text.len() < 10_000, "{} bytes", text.len());
        for once in ["\"tid\":1,", "\"tid\":2,", "\"bot\":8,"] {
            assert_eq!(text.matches(once).count(), 1, "{once} in {text}");
        }
        assert_eq!(beside(&d), 0, "nothing is left beside it");
        m.note_order(cloid(4), order(4, 1, now + 3)).unwrap();
        drop(m);
        let m = BotMemory::open(&d, now + 4);
        whole(&m, "after it was in place");
        assert!(m.orders.contains_key(&cloid(4)));
        let _ = std::fs::remove_dir_all(d.parent().unwrap());
    }

    /// Another program holds the file: it is tried for a while with what was written in between, and given up with the
    /// old file whole. What a dead KERF left beside the file goes at the next start.
    #[test]
    fn a_file_that_cannot_be_put_in_place_leaves_the_old_one() {
        for let_go in [true, false] {
            let d = file();
            let dir = d.parent().unwrap().to_path_buf();
            let now = 100 * DAY_MS;
            let mut m = BotMemory::open(&d, now);
            fill_up(&mut m, now - 2 * DAY_MS);
            crate::disk::refuse(&dir, true, false);
            m.tick(now);
            for _ in 0..3_000 {
                if m.ready.is_some() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
                m.tick(now);
            }
            assert!(m.ready.is_some(), "written, and not in place yet");
            for tid in 1..=5 {
                assert!(m.note_fill(fill(tid, 1, true, "0.1", now + tid)));
                m.tick(now);
            }
            if let_go {
                crate::disk::refuse(&dir, false, false);
            }
            for _ in 0..PLACE_TRIES + 5 {
                m.tick(now);
            }
            assert!(m.rewrite.is_none() && m.ready.is_none());
            let size = std::fs::metadata(&d).unwrap().len();
            assert_eq!(size < COMPACT_AT, let_go, "{size}");
            assert_eq!(m.problem.is_some(), !let_go, "{:?}", m.problem);
            assert_eq!(beside(&d), 0);
            assert!(m.note_fill(fill(6, 1, true, "0.1", now + 6)));
            let text = std::fs::read_to_string(&d).unwrap();
            for tid in 1..=6 {
                assert_eq!(text.matches(&format!("\"tid\":{tid},")).count(), 1, "{tid}");
            }
            drop(m);
            std::fs::write(dir.join(".bots.jsonl.0a1b2c3d.tmp"), "half").unwrap();
            assert_eq!(BotMemory::open(&d, now).fills.len(), 6);
            assert_eq!(beside(&d), 0);
            crate::disk::refuse(&dir, false, false);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// The memory lets go of a day of orders in portions, and a bot's position is the same at every moment of it.
    #[test]
    fn what_is_not_needed_leaves_the_memory_in_portions() {
        let d = file();
        let now = 100 * DAY_MS;
        let mut m = BotMemory::open(&d, now);
        let count = 3 * FORGET_AT_ONCE;
        for n in 0..count {
            let mut id = [0u8; 16];
            id[..8].copy_from_slice(&(n as u64).to_le_bytes());
            let mut one = order(1, 1, now - 3 * DAY_MS);
            one.cloid = Cloid(id).to_hex();
            m.note_order(Cloid(id), one).unwrap();
            m.note_end(Cloid(id), now - 2 * DAY_MS);
        }
        for tid in 1..=700 {
            assert!(m.note_fill(fill(tid, 1, true, "0.1", now - 20 * DAY_MS + tid)));
        }
        m.note_read(now);
        fill_up(&mut m, now - 2 * DAY_MS);
        let net = m.net();
        let mut kept = count + 700 + 17;
        let mut portions = 0;
        m.tick(now);
        while m.rewrite.is_some() || m.ready.is_some() || m.forgetting {
            std::thread::sleep(std::time::Duration::from_millis(2));
            m.tick(now);
            assert_eq!(m.net(), net);
            let left = m.orders.len() + m.fills.len() + m.requests.len();
            assert!(kept - left <= FORGET_AT_ONCE, "{kept} -> {left}");
            portions += usize::from(left < kept);
            kept = left;
        }
        assert_eq!((kept, portions), (0, 5));
        assert!(m.ended.is_empty() && m.tids.is_empty());
        drop(m);
        assert_eq!(BotMemory::open(&d, now).net(), net);
        let _ = std::fs::remove_dir_all(d.parent().unwrap());
    }

    /// A line that found no room is in the memory only; it goes to the file with the next one that is written.
    #[test]
    fn a_line_that_found_no_room_is_written_with_the_next_one() {
        let d = file();
        let dir = d.parent().unwrap().to_path_buf();
        let mut m = BotMemory::open(&d, 1);
        m.note_order(cloid(1), order(1, 1, 1)).unwrap();
        crate::disk::leave_room(&dir, Some(0));
        m.note_end(cloid(1), 2);
        m.note_person(3, true);
        assert!(m.note_order(cloid(2), order(2, 1, 2)).is_err());
        crate::disk::leave_room(&dir, None);
        m.note_order(cloid(3), order(3, 1, 3)).unwrap();
        assert!(m.missed.is_empty());
        drop(m);
        let m = BotMemory::open(&d, 4);
        assert_eq!(m.ended.get(&cloid(1)), Some(&2));
        assert!(m.persons.contains(&3) && m.orders.contains_key(&cloid(3)));
        assert!(!m.orders.contains_key(&cloid(2)), "it was refused");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The memory this process takes, in MB (Linux; elsewhere 0).
    fn taken_mb() -> u64 {
        let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        let kb = status.lines().find_map(|l| l.strip_prefix("VmRSS:"));
        kb.and_then(|l| l.split_whitespace().next()?.parse::<u64>().ok())
            .map_or(0, |kb| kb / 1024)
    }

    /// What the trading thread waits for while the file is written anew: its longest tick, and its longest order.
    #[test]
    #[ignore = "a measurement: run it alone, on a release build"]
    fn measure_the_trading_thread_while_the_file_is_written_anew() {
        for mb in [16u64, 32, 16, 32, 16, 32] {
            let d = file();
            let now = 100 * DAY_MS;
            let mut m = BotMemory::open(&d, now);
            m.compact_at = mb * 1024 * 1024;
            let mut n = 0u64;
            let mut one = |m: &mut BotMemory, t: u64| {
                n += 1;
                let mut id = [0u8; 16];
                id[..8].copy_from_slice(&n.to_le_bytes());
                let mut order = order(1, 1, t);
                order.cloid = Cloid(id).to_hex();
                m.note_order(Cloid(id), order).unwrap();
                Cloid(id)
            };
            // half of it is over
            while m.size <= mb * 1024 * 1024 {
                let over = one(&mut m, now - 3 * DAY_MS);
                m.note_end(over, now - 2 * DAY_MS);
                one(&mut m, now);
            }
            let (mut tick, mut write, mut ticks) = (0.0f64, 0.0f64, 0);
            let (before, mut most) = (taken_mb(), 0);
            let begun = std::time::Instant::now();
            loop {
                let at = std::time::Instant::now();
                m.tick(now);
                tick = tick.max(at.elapsed().as_secs_f64() * 1e3);
                ticks += 1;
                most = most.max(taken_mb());
                if m.rewrite.is_none() && m.ready.is_none() && !m.forgetting {
                    break;
                }
                let at = std::time::Instant::now();
                one(&mut m, now);
                write = write.max(at.elapsed().as_secs_f64() * 1e3);
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            println!(
                "MEASURE {mb} MB, {} orders left: longest tick {tick:.2} ms, longest order {write:.2} ms, {ticks} ticks, {:.0} ms in all; memory {before} MB before, {most} at most, {} after",
                m.orders.len(),
                begun.elapsed().as_secs_f64() * 1e3,
                taken_mb()
            );
            if mb == 32 {
                std::thread::sleep(std::time::Duration::from_secs(60));
                println!("MEASURE a minute later {} MB", taken_mb());
            }
            let _ = std::fs::remove_dir_all(d.parent().unwrap());
        }
    }

    /// A busy day of LIVE can be larger than `COMPACT_AT` by itself, with nothing in it to drop yet. The file is then
    /// written anew once, not at every tick of the trading thread.
    #[test]
    fn a_day_that_does_not_fit_is_not_written_anew_at_every_tick() {
        let d = file();
        let now = 100 * DAY_MS;
        let mut m = BotMemory::open(&d, now);
        let long = "a".repeat(1024 * 1024);
        for n in 0..17 {
            assert!(m.note_request(1, &format!("{n}:{long}"), now));
        }
        m.tick(now);
        assert!(m.rewrite.is_some(), "past the size: written anew");
        tick_until_done(&mut m, now);
        for n in 0..5 {
            m.note_person(n, true);
            m.tick(now + 50);
            assert!(m.rewrite.is_none(), "tick {n}: written anew once more");
        }
        // what is not needed any more still goes: a day later, once the file has doubled
        for n in 17..35 {
            assert!(m.note_request(1, &format!("{n}:{long}"), now + DAY_MS));
        }
        tick_until_done(&mut m, now + DAY_MS);
        assert_eq!(m.requests.len(), 18, "the first day is gone");
        let _ = std::fs::remove_dir_all(d.parent().unwrap());
    }

    #[test]
    fn a_folder_that_cannot_be_written_is_an_error_of_the_order() {
        let d = file().join("gone").join("bots.jsonl");
        let mut m = BotMemory::open(&d, 1);
        assert!(m.note_order(cloid(1), order(1, 1, 1)).is_err());
        assert!(m.orders.is_empty() && m.problem.is_some());
        // PAPER keeps nothing and refuses nothing
        let mut paper = BotMemory::default();
        assert!(paper.note_order(cloid(1), order(1, 1, 1)).is_ok());
        assert!(paper.note_request(1, "1:a", 1) && paper.note_request(1, "1:a", 1));
    }

    /// Sizes and prices no market has: the first sum with one overflows, and that ends the program at
    /// every start until the file is gone.
    #[test]
    fn a_line_of_no_possible_size_is_not_read_back() {
        let d = file();
        let now = 100 * DAY_MS;
        let huge = "79228162514264337593543950335";
        let mut m = BotMemory::open(&d, now);
        assert!(m.note_fill(fill(1, 1, true, "0.3", now)));
        drop(m);
        let mut lines = vec![
            Line::Fill(fill(2, 2, true, huge, now)),
            Line::Fill(fill(3, 3, true, "1", now)),
            Line::Net {
                bot: 1,
                coin: "ETH".into(),
                sz: size_of(huge),
            },
            Line::Net {
                bot: 1,
                coin: "ETH".into(),
                sz: size_of(huge),
            },
            Line::Outside {
                bot: 1,
                coin: "ETH".into(),
                sz: size_of(huge),
                held: true,
            },
        ];
        if let Line::Fill(fill) = &mut lines[1] {
            fill.px = size_of(huge);
        }
        let mut f = std::fs::OpenOptions::new().append(true).open(&d).unwrap();
        for line in &lines {
            writeln!(f, "{}", serde_json::to_string(line).unwrap()).unwrap();
        }
        drop(f);
        let m = BotMemory::open(&d, now);
        assert_eq!(m.net()[&(1, "ETH".to_string())], size_of("0.3"));
        assert_eq!(m.since(1, 0).fills, 1);
        assert!(m.outside.is_empty());
    }
}

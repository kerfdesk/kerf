// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! REPLAY 1×: a recording of one market (`*.kl2`, `l2fmt.rs`) plays into the core of a sandbox at
//! the pace it was recorded, in place of the exchange's book and prints of that market. The core
//! does not know the difference: PAPER fills its orders against the tape as it fills them against
//! the live market. Everything the bot reads of the market comes from the same tape: `/info`
//! (`l2Book`, `allMids`, `recentTrades`, `candleSnapshot`) and the socket (`l2Book`, `bbo`,
//! `trades`, `candle`, `allMids`), or the bot would see today's prices in one and the tape's in
//! the other.
//!
//! Time: every stamp is the tape's time + Δ, and Δ is a whole number of steps, the least that
//! puts the tape's start at or after the moment the sandbox started. At 1× the bot's clock, the
//! desk's clock and the stamps agree, and a bot's "stale data" check stays quiet. The step is a
//! person's choice ([`TapeStart`]): five minutes (the tape starts within them, and candles of 1m
//! and 5m close where they should), or an hour (it starts at the minute of the hour it was
//! recorded at, and candles up to 1h do). Before the tape starts the bot reads the candles of the hours before it: the
//! exchange's own, moved by Δ (a strategy that needs 200 candles has them on a one-hour tape).
//!
//! What the tape does not hold is said, not made up: one order a level (`n` = 1), zero hashes and
//! users, the market's context (funding, open interest, mark) is the live one. Another market is
//! refused with the reason, never answered with live prices.

use crate::core::CoreMsg;
use hl_core::book::{L2Book, Level};
use hl_core::ws::{Trade, WsEvent, WsMessage};
use hl_core::ws_hub::{HubEvent, HubFrame};
use hl_engines::l2lab::Tape as _;
use hl_engines::l2sim::Event;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use tokio::sync::{broadcast, mpsc};

/// The recording a sandbox plays (set by the desk that starts it).
pub const TAPE_ENV: &str = "KERF_SANDBOX_TAPE";
/// When that recording starts to play ([`TapeStart`]'s word).
pub const START_ENV: &str = "KERF_SANDBOX_TAPE_START";
pub const HOUR_MS: u64 = 3_600_000;
/// The prints `recentTrades` answers with, as many as the exchange gives.
const RECENT: usize = 10;
/// The prints kept for a bot that asks what it missed.
const KEPT_TRADES: usize = 2_000;
/// The candles the tape builds, as Hyperliquid names them; longer ones come from the exchange only.
const INTERVALS: [(&str, u64); 11] = [
    ("1m", 60_000),
    ("3m", 180_000),
    ("5m", 300_000),
    ("15m", 900_000),
    ("30m", 1_800_000),
    ("1h", HOUR_MS),
    ("2h", 2 * HOUR_MS),
    ("4h", 4 * HOUR_MS),
    ("8h", 8 * HOUR_MS),
    ("12h", 12 * HOUR_MS),
    ("1d", 24 * HOUR_MS),
];
const ZERO_HASH: &str = "0x0000000000000000000000000000000000000000000000000000000000000000";
const ZERO_USER: &str = "0x0000000000000000000000000000000000000000";

/// When a recording starts to play once a bot is moved to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TapeStart {
    /// within five minutes: right for candles of 1m and 5m
    #[default]
    Soon,
    /// at the minute of the hour it was recorded at, up to an hour: right for candles up to 1h
    Hour,
}

impl TapeStart {
    pub fn step_ms(self) -> u64 {
        match self {
            TapeStart::Soon => 5 * 60_000,
            TapeStart::Hour => HOUR_MS,
        }
    }

    pub fn word(self) -> &'static str {
        match self {
            TapeStart::Soon => "soon",
            TapeStart::Hour => "hour",
        }
    }

    /// The word of [`START_ENV`].
    pub fn named(word: &str) -> TapeStart {
        match word {
            "hour" => TapeStart::Hour,
            _ => TapeStart::Soon,
        }
    }
}

/// The least whole number of `step_ms` that puts a tape that started at `start_ms` at or after `now`.
pub fn delta_for(start_ms: u64, now: u64, step_ms: u64) -> u64 {
    now.saturating_sub(start_ms).div_ceil(step_ms) * step_ms
}

fn interval_ms(name: &str) -> Option<u64> {
    INTERVALS
        .iter()
        .find(|(n, _)| *n == name)
        .map(|(_, ms)| *ms)
}

#[derive(Debug, Clone)]
struct Candle {
    open: Decimal,
    high: Decimal,
    low: Decimal,
    close: Decimal,
    volume: Decimal,
    n: u64,
}

#[derive(Default)]
struct Played {
    book: Option<L2Book>,
    trades: VecDeque<Value>,
    /// (interval, open time) → candle, desk time
    candles: BTreeMap<(&'static str, u64), Candle>,
    /// the stamp of the last event played (desk time)
    last_ms: u64,
    /// why the tape stopped, once it has
    ended: Option<String>,
    seq: HashMap<String, u64>,
}

/// The tape a sandbox plays.
pub struct Tape {
    pub coin: String,
    pub file: PathBuf,
    pub delta_ms: u64,
    /// when it starts and when it was recorded to end, desk time (0: not known)
    pub start_ms: u64,
    pub end_ms: u64,
    px_decimals: u32,
    sz_decimals: u32,
    played: Mutex<Played>,
    frames: broadcast::Sender<HubEvent>,
}

/// What the tape answers to a bot's question of `/info`.
#[derive(Debug, PartialEq)]
pub enum Answer {
    /// the answer, from the tape
    Now(Value),
    /// a refusal with its reason
    No(String),
    /// ask the exchange this (the candles before the tape, in the exchange's time) and give its
    /// rows to [`Tape::candles_with`]
    Before(Value),
    /// not the tape's: the desk answers as it would
    Pass,
}

static ACTIVE: OnceLock<Arc<Tape>> = OnceLock::new();

/// The tape this process plays, if it is a REPLAY sandbox.
pub fn active() -> Option<Arc<Tape>> {
    ACTIVE.get().cloned()
}

/// Plays the tape the desk that started this sandbox named, if it named one: from now on the
/// core gets that market from it. Called once, at the start of the sandbox.
pub fn start_if_asked(core: mpsc::UnboundedSender<CoreMsg>) {
    let Some(file) = std::env::var_os(TAPE_ENV)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
    else {
        return;
    };
    if crate::sandbox::secret().is_none() {
        tracing::warn!("a tape is played only by a sandbox of a desk: {TAPE_ENV} is ignored");
        return;
    }
    let start = TapeStart::named(&std::env::var(START_ENV).unwrap_or_default());
    match open(&file, hl_core::now_ms(), start) {
        Ok((tape, reader)) => {
            let tape = Arc::new(tape);
            if ACTIVE.set(tape.clone()).is_ok() {
                tracing::info!(
                    "REPLAY: {} plays {} from {} (the tape's time + {} min)",
                    tape.coin,
                    file.display(),
                    tape.start_ms,
                    tape.delta_ms / 60_000
                );
                let _ = std::thread::Builder::new()
                    .name("kerf-tape".into())
                    .spawn(move || tape.play(reader, &core, &mut |ms| sleep_until(ms)));
            }
        }
        Err(e) => tracing::error!("REPLAY: the tape {} cannot be played: {e}", file.display()),
    }
}

fn sleep_until(desk_ms: u64) {
    let now = hl_core::now_ms();
    if desk_ms > now {
        std::thread::sleep(std::time::Duration::from_millis(desk_ms - now));
    }
}

/// Opens a recording to play from `now`.
pub fn open(
    file: &Path,
    now: u64,
    start: TapeStart,
) -> Result<(Tape, crate::l2fmt::FileTape), String> {
    let reader = crate::l2fmt::FileTape::open(file)?;
    let header = reader.header().clone();
    if header.market.is_empty() || header.start_ms == 0 {
        return Err("the recording names no market or no start".into());
    }
    let info = crate::l2fmt::inspect(file).ok();
    let delta_ms = delta_for(header.start_ms, now, start.step_ms());
    let end_ms = info
        .as_ref()
        .map(|i| i.end_ms)
        .filter(|ms| *ms > 0)
        .map_or(0, |ms| ms + delta_ms);
    let (frames, _) = broadcast::channel(4_096);
    let tape = Tape {
        coin: header.market.clone(),
        file: file.to_path_buf(),
        delta_ms,
        start_ms: header.start_ms + delta_ms,
        end_ms,
        px_decimals: header.px_decimals,
        sz_decimals: header.sz_decimals,
        played: Mutex::new(Played::default()),
        frames,
    };
    Ok((tape, reader))
}

impl Tape {
    fn played(&self) -> std::sync::MutexGuard<'_, Played> {
        self.played.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether the market is playing now: started and not ended.
    pub fn playing(&self) -> bool {
        let played = self.played();
        played.book.is_some() && played.ended.is_none()
    }

    /// Where the tape is, for the bot's card: when it starts and ends (desk time), whether it
    /// plays, and why it has ended.
    pub fn progress(&self) -> Value {
        let ended = self.played().ended.clone();
        json!({ "coin": self.coin, "start_ms": self.start_ms, "end_ms": self.end_ms, "playing": self.playing(), "ended": ended })
    }

    /// The frames of the tape's streams, in the words of the hub (`l2Book:BTC`, `trades:BTC`,
    /// `bbo:BTC`, `candle:BTC:1m`, `allMids`).
    pub fn frames(&self) -> broadcast::Receiver<HubEvent> {
        self.frames.subscribe()
    }

    /// Whether the tape serves a bot's subscription; `Err` says why not.
    pub fn serves(&self, sub: &Value) -> Result<(), String> {
        let kind = sub.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "allMids" {
            return Ok(());
        }
        let coin = sub.get("coin").and_then(Value::as_str).unwrap_or("");
        if coin != self.coin {
            return Err(self.not_here(coin));
        }
        match kind {
            "trades" | "bbo" => Ok(()),
            "l2Book" if sub["fast"] == true || sub.get("nSigFigs").is_some_and(|v| !v.is_null()) => Err(
                "on a tape the book is as it was recorded: subscribe to l2Book without fast or nSigFigs".into(),
            ),
            "l2Book" => Ok(()),
            "candle" => match sub.get("interval").and_then(Value::as_str).and_then(interval_ms) {
                Some(_) => Ok(()),
                None => Err("a tape builds candles of 1m to 1d".into()),
            },
            _ => Err(format!(
                "REPLAY: the tape has no `{kind}` (the market's context is not recorded)"
            )),
        }
    }

    fn not_here(&self, coin: &str) -> String {
        format!(
            "REPLAY: {coin} is not on the tape: this sandbox plays {} only",
            self.coin
        )
    }

    /// Before the tape starts, or after it ended: what to tell a bot that asks for the market.
    fn not_playing(&self, now: u64) -> Option<String> {
        let played = self.played();
        if let Some(why) = &played.ended {
            return Some(format!(
                "REPLAY: the tape of {} has ended ({why})",
                self.coin
            ));
        }
        (played.book.is_none()).then(|| {
            format!(
                "REPLAY: the tape of {} starts in {} s (at {} ms); its candles before that can be read now",
                self.coin,
                self.start_ms.saturating_sub(now).div_ceil(1_000),
                self.start_ms
            )
        })
    }

    /// The tape's answer to a question of `/info`.
    pub fn info(&self, kind: &str, body: &Value, now: u64) -> Answer {
        let coin = body.get("coin").and_then(Value::as_str).unwrap_or("");
        match kind {
            "l2Book" if coin != self.coin => Answer::No(self.not_here(coin)),
            "l2Book" => match self.not_playing(now) {
                Some(why) => Answer::No(why),
                None => Answer::Now(self.played().book.as_ref().map_or(Value::Null, book_data)),
            },
            "allMids" => Answer::Now(match self.played().book.as_ref().and_then(mid_text) {
                Some(mid) => json!({ (self.coin.clone()): mid }),
                None => json!({}),
            }),
            "recentTrades" if coin != self.coin => Answer::No(self.not_here(coin)),
            "recentTrades" => {
                let played = self.played();
                let rows: Vec<Value> = played.trades.iter().rev().take(RECENT).cloned().collect();
                Answer::Now(Value::Array(rows.into_iter().rev().collect()))
            }
            "candleSnapshot" => self.candle_question(&body["req"]),
            _ => Answer::Pass,
        }
    }

    fn candle_question(&self, req: &Value) -> Answer {
        let coin = req.get("coin").and_then(Value::as_str).unwrap_or("");
        if coin != self.coin {
            return Answer::No(self.not_here(coin));
        }
        let Some(interval) = req.get("interval").and_then(Value::as_str) else {
            return Answer::No("candleSnapshot names an interval".into());
        };
        let from = req.get("startTime").and_then(Value::as_u64).unwrap_or(0);
        let to = req
            .get("endTime")
            .and_then(Value::as_u64)
            .unwrap_or(u64::MAX);
        if from < self.start_ms {
            // the hours before the tape, from the exchange, in its own time
            let mut earlier = req.clone();
            earlier["startTime"] = json!(from.saturating_sub(self.delta_ms));
            earlier["endTime"] = json!(to.min(self.start_ms).saturating_sub(self.delta_ms));
            return Answer::Before(json!({ "type": "candleSnapshot", "req": earlier }));
        }
        if interval_ms(interval).is_none() {
            return Answer::No("a tape builds candles of 1m to 1d".into());
        }
        Answer::Now(Value::Array(self.tape_candles(interval, from, to)))
    }

    /// The candles of the tape itself (desk time) in `[from, to]`.
    fn tape_candles(&self, interval: &str, from: u64, to: u64) -> Vec<Value> {
        let Some((name, _)) = INTERVALS.iter().find(|(n, _)| *n == interval) else {
            return Vec::new();
        };
        let played = self.played();
        played
            .candles
            .range((*name, 0)..=(*name, u64::MAX))
            .filter(|((_, open), _)| *open + interval_ms(name).unwrap_or(0) > from && *open <= to)
            .map(|((_, open), c)| candle_row(&self.coin, name, *open, c))
            .collect()
    }

    /// The exchange's candles before the tape, moved by Δ, then the tape's own from its start:
    /// the answer to a `candleSnapshot` whose start is before the tape.
    pub fn candles_with(&self, earlier: Value, body: &Value) -> Value {
        let req = &body["req"];
        let interval = req["interval"].as_str().unwrap_or("");
        let to = req["endTime"].as_u64().unwrap_or(u64::MAX);
        let step = interval_ms(interval).unwrap_or(0);
        let mut rows: Vec<Value> = earlier
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                let mut row = row.clone();
                let t = row["t"].as_u64()? + self.delta_ms;
                // a candle the tape itself has begun is the tape's
                if step > 0 && t + step > self.start_ms {
                    return None;
                }
                row["t"] = json!(t);
                row["T"] = json!(row["T"].as_u64().unwrap_or(0) + self.delta_ms);
                Some(row)
            })
            .collect();
        if to >= self.start_ms {
            rows.extend(self.tape_candles(interval, self.start_ms, to));
        }
        Value::Array(rows)
    }

    /// Plays the tape to its end: each event at its time + Δ (`wait` sleeps until then), to the
    /// core and to the bots' sockets.
    pub fn play(
        &self,
        mut reader: crate::l2fmt::FileTape,
        core: &mpsc::UnboundedSender<CoreMsg>,
        wait: &mut dyn FnMut(u64),
    ) {
        while let Some(event) = reader.next_event() {
            let t = event.t_ms() + self.delta_ms;
            wait(t);
            if core.is_closed() {
                return;
            }
            match event {
                Event::Book { bids, asks, .. } => self.play_book(t, &bids, &asks, core),
                Event::Trade {
                    px, sz, buy, tid, ..
                } => self.play_trade(t, px, sz, buy, tid, core),
                _ => {}
            }
        }
        let why = match reader.damage() {
            Some(damage) => damage.to_string(),
            None if reader.complete() => "the recording ends here".to_string(),
            None => "the recording was not finished".to_string(),
        };
        tracing::info!("REPLAY: the tape of {} has ended: {why}", self.coin);
        self.played().ended = Some(why);
    }

    fn level(&self, (px, sz): (i64, i64)) -> Level {
        Level {
            px: Decimal::new(px, self.px_decimals),
            sz: Decimal::new(sz, self.sz_decimals),
            n: 1,
        }
    }

    fn play_book(
        &self,
        t: u64,
        bids: &[(i64, i64)],
        asks: &[(i64, i64)],
        core: &mpsc::UnboundedSender<CoreMsg>,
    ) {
        let book = L2Book {
            coin: self.coin.clone(),
            time_ms: t,
            bids: bids.iter().map(|l| self.level(*l)).collect(),
            asks: asks.iter().map(|l| self.level(*l)).collect(),
        };
        let level = |l: Option<&Level>| {
            l.map_or(
                Value::Null,
                |l| json!({ "px": l.px.to_string(), "sz": l.sz.to_string(), "n": l.n }),
            )
        };
        let bbo = json!({ "coin": self.coin, "time": t, "bbo": [level(book.bids.first()), level(book.asks.first())] });
        let mid = mid_text(&book);
        self.say("l2Book", "l2Book", book_data(&book));
        self.say("bbo", "bbo", bbo);
        if let Some(mid) = mid {
            self.say(
                "allMids",
                "allMids",
                json!({ "mids": { (self.coin.clone()): mid } }),
            );
        }
        {
            let mut played = self.played();
            played.book = Some(book.clone());
            played.last_ms = t;
        }
        let _ = core.send(CoreMsg::Tape(WsMessage {
            event: WsEvent::Book(book),
            recv_at: std::time::Instant::now(),
        }));
    }

    fn play_trade(
        &self,
        t: u64,
        px: i64,
        sz: i64,
        buy: bool,
        tid: u64,
        core: &mpsc::UnboundedSender<CoreMsg>,
    ) {
        let (px, sz) = (
            Decimal::new(px, self.px_decimals),
            Decimal::new(sz, self.sz_decimals),
        );
        let side = if buy { "B" } else { "A" };
        let row = json!({ "coin": self.coin, "side": side, "px": px.to_string(), "sz": sz.to_string(),
            "time": t, "hash": ZERO_HASH, "tid": tid, "users": [ZERO_USER, ZERO_USER] });
        let mut changed = Vec::new();
        {
            let mut played = self.played();
            played.trades.push_back(row.clone());
            while played.trades.len() > KEPT_TRADES {
                played.trades.pop_front();
            }
            played.last_ms = t;
            for (name, ms) in INTERVALS {
                let open = t / ms * ms;
                let candle = played.candles.entry((name, open)).or_insert(Candle {
                    open: px,
                    high: px,
                    low: px,
                    close: px,
                    volume: Decimal::ZERO,
                    n: 0,
                });
                candle.high = candle.high.max(px);
                candle.low = candle.low.min(px);
                candle.close = px;
                candle.volume += sz;
                candle.n += 1;
                changed.push((name, candle_row(&self.coin, name, open, candle)));
            }
        }
        self.say("trades", "trades", json!([row]));
        for (name, candle) in changed {
            self.say(&format!("candle:{}:{name}", self.coin), "candle", candle);
        }
        let _ = core.send(CoreMsg::Tape(WsMessage {
            event: WsEvent::Trades(vec![Trade {
                coin: self.coin.clone(),
                side: side.into(),
                px,
                sz,
                time: t,
                tid,
                users: None,
            }]),
            recv_at: std::time::Instant::now(),
        }));
    }

    /// A frame of one of the tape's streams to the bots' sockets.
    fn say(&self, key: &str, channel: &str, data: Value) {
        if self.frames.receiver_count() == 0 {
            return;
        }
        let key = match key {
            "l2Book" | "bbo" | "trades" => format!("{key}:{}", self.coin),
            other => other.to_string(),
        };
        let seq = {
            let mut played = self.played();
            let n = played.seq.entry(key.clone()).or_insert(0);
            *n += 1;
            *n
        };
        let value = json!({ "channel": channel, "data": data });
        let frame = HubFrame {
            key,
            seq,
            heard_ms: hl_core::now_ms(),
            text: Arc::from(value.to_string()),
            value,
        };
        let _ = self.frames.send(HubEvent::Frame(Arc::new(frame)));
    }

    /// The live socket's event with the tape's market taken out: the tape is that market here.
    /// `false`: nothing is left of it.
    pub fn hides(&self, event: &mut WsEvent) -> bool {
        match event {
            WsEvent::Book(book) => book.coin == self.coin,
            WsEvent::Trades(trades) => {
                trades.retain(|t| t.coin != self.coin);
                trades.is_empty()
            }
            WsEvent::Mids { mids, .. } => {
                mids.remove(&self.coin);
                false
            }
            _ => false,
        }
    }

    /// What the bots' page and `kerfReplay` show of the tape.
    pub fn view(&self, now: u64) -> Value {
        let played = self.played();
        json!({
            "coin": self.coin,
            "file": self.file.file_name().map(|n| n.to_string_lossy().to_string()),
            "delta_h": self.delta_ms / HOUR_MS,
            "start_ms": self.start_ms,
            "end_ms": (self.end_ms > 0).then_some(self.end_ms),
            "starts_in_s": self.start_ms.saturating_sub(now).div_ceil(1_000),
            "played_to_ms": (played.last_ms > 0).then_some(played.last_ms),
            "ended": played.ended,
            "not_recorded": "one order a level (n = 1); zero hashes and users; the market's context (funding, open interest, mark) is live",
        })
    }
}

/// The middle of the best prices as the exchange writes a mid: a decimal, no trailing zeros.
fn mid_text(book: &L2Book) -> Option<String> {
    let (bid, ask) = (book.bids.first()?.px, book.asks.first()?.px);
    Some(((bid + ask) / Decimal::TWO).normalize().to_string())
}

fn book_data(book: &L2Book) -> Value {
    let side = |levels: &[Level]| -> Vec<Value> {
        levels
            .iter()
            .map(|l| json!({ "px": l.px.to_string(), "sz": l.sz.to_string(), "n": l.n }))
            .collect()
    };
    json!({ "coin": book.coin, "time": book.time_ms, "levels": [side(&book.bids), side(&book.asks)] })
}

fn candle_row(coin: &str, name: &str, open: u64, c: &Candle) -> Value {
    let ms = interval_ms(name).unwrap_or(0);
    json!({ "t": open, "T": open + ms - 1, "s": coin, "i": name, "o": c.open.to_string(),
        "c": c.close.to_string(), "h": c.high.to_string(), "l": c.low.to_string(),
        "v": c.volume.to_string(), "n": c.n })
}

#[cfg(test)]
#[path = "replay_tape_tests.rs"]
pub(crate) mod tests;

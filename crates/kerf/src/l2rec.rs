// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Recording the L2 book and the tape of one market into a file of its own (`l2fmt.rs`): every
//! update of the book the desk receives, not one a second, and every public trade, and with the
//! reference feeds on the quotes of Binance for the same asset. What `recorder.rs` keeps for the
//! chart (a ring of text segments, one book a second) stays as it is; this is the finer thing the
//! replay needs, made on request, for one market at a time.
//!
//! Writing never holds up the core. The desk's side ([`L2Recorder`]) delta-encodes into a buffer it
//! reuses and, about once a second, hands the finished frame to a writer thread through a bounded
//! queue with `try_send`; the thread compresses it, checks it and writes it. A frame the queue has
//! no room for is dropped and counted, and the count is written into the next frame, so the file
//! says where it has holes. A recording stops by itself at its duration cap or its size cap, and
//! the folder has a cap that refuses a new recording instead of deleting an old one.

use crate::l2fmt::{
    self, FileWriter, FrameEncoder, FrameStats, Header, Info, Summary, EXTENSION, FRAME_BYTES,
    FRAME_MS,
};
use hl_core::book::L2Book;
use hl_core::ws::Trade;
use hl_engines::BoundedSet;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// The folder of recordings inside the desk's data folder.
pub const SUBDIR: &str = "recordings";
pub const DEFAULT_MINUTES: u64 = 30;
pub const MAX_MINUTES: u64 = 240;
/// One recording stops at this size.
pub const MAX_RECORDING_BYTES: u64 = 256 * 1024 * 1024;
/// A new recording is refused while the folder holds this much.
pub const MAX_FOLDER_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Frames waiting for the writer; one more is dropped.
const QUEUE_FRAMES: usize = 32;
/// The writer looks at its queue this often. It never waits on the queue itself: a thread that
/// waits there is woken by the sender, and the wake-up would cost the core a system call.
const POLL_MS: u64 = 20;
const SEEN_TIDS: usize = 4_096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_bytes: u64,
    pub max_ms: u64,
    pub folder_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_bytes: MAX_RECORDING_BYTES,
            max_ms: MAX_MINUTES * 60_000,
            folder_bytes: MAX_FOLDER_BYTES,
        }
    }
}

/// What the writer thread tells the desk.
#[derive(Default)]
struct Shared {
    bytes: AtomicU64,
    /// frames the producer could not hand over, and the records in them
    lost_records: AtomicU64,
    done: AtomicBool,
    summary: Mutex<Summary>,
    error: Mutex<Option<String>>,
    /// why the recording ended, said by whoever ended it
    reason: Mutex<String>,
    /// the file reached its size cap
    size_cap: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

struct Frame {
    raw: Vec<u8>,
    stats: FrameStats,
}

/// A recording that is being made.
struct Active {
    coin: String,
    path: PathBuf,
    encoder: FrameEncoder,
    tx: Option<SyncSender<Frame>>,
    writer: Option<JoinHandle<()>>,
    shared: Arc<Shared>,
    started_ms: u64,
    limits: Limits,
    seen: BoundedSet<u64>,
    /// the Binance symbol whose quotes are recorded, and the factor to this market's price units
    reference: Option<(String, f64)>,
    /// records lost in frames the queue refused, to be written into the next frame
    owed: u64,
    /// what the frame being built already says was lost: it goes back to owed if this frame is lost too
    carried: u64,
    /// when the frame being built got its first record, by this machine's clock (None: it is empty)
    frame_since_ms: Option<u64>,
}

/// A recording that has ended (or is writing its last frames).
struct Ended {
    path: PathBuf,
    shared: Arc<Shared>,
    reason: String,
}

/// What the desk is asked to do about the recording.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum L2Op {
    Status,
    /// coin: the market (the one on the chart when not given)
    Start {
        coin: Option<String>,
        minutes: u64,
    },
    Stop,
}

/// What the page is told of the recording.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Status {
    pub on: bool,
    pub coin: Option<String>,
    pub file: Option<String>,
    pub started_ms: Option<u64>,
    pub elapsed_ms: u64,
    pub max_ms: u64,
    pub bytes: u64,
    pub max_bytes: u64,
    pub books: u64,
    pub trades: u64,
    pub reference: u64,
    /// records that were not kept: a full queue, or a number the format cannot hold
    pub dropped: u64,
    pub frames: u32,
    /// the recording has ended and its last frames are being written
    pub finishing: bool,
    pub error: Option<String>,
    /// how the last recording of this session ended
    pub last: Option<String>,
}

/// The desk's side of a recording: cheap calls that put records into the frame being built. Off
/// (nothing is recorded) until [`L2Recorder::start`].
#[derive(Default)]
pub struct L2Recorder {
    active: Option<Active>,
    ended: Option<Ended>,
}

impl L2Recorder {
    pub fn new() -> L2Recorder {
        L2Recorder::default()
    }

    pub fn is_on(&self) -> bool {
        self.active.is_some()
    }

    /// The market being recorded.
    pub fn coin(&self) -> Option<&str> {
        self.active.as_ref().map(|a| a.coin.as_str())
    }

    /// The file being written, or still being finished (it must not be deleted).
    pub fn busy_file(&self) -> Option<String> {
        let name = |path: &Path| path.file_name().map(|n| n.to_string_lossy().into_owned());
        if let Some(active) = &self.active {
            return name(&active.path);
        }
        self.ended
            .as_ref()
            .filter(|e| !e.shared.done.load(Ordering::Relaxed))
            .and_then(|e| name(&e.path))
    }

    /// Starts recording into `dir`. `header` names the market, the network and the units; the file
    /// name and the start time are made here.
    pub fn start(
        &mut self,
        dir: &Path,
        header: Header,
        minutes: u64,
        limits: Limits,
        now_ms: u64,
    ) -> Result<PathBuf, String> {
        self.start_with_queue(dir, header, minutes, limits, now_ms, QUEUE_FRAMES)
    }

    /// [L2Recorder::start] with the room the writer's queue has given (the tests make it small).
    fn start_with_queue(
        &mut self,
        dir: &Path,
        header: Header,
        minutes: u64,
        limits: Limits,
        now_ms: u64,
        queue: usize,
    ) -> Result<PathBuf, String> {
        self.check_free(minutes)?;
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("cannot make the folder {}: {e}", dir.display()))?;
        let held = folder_bytes(dir);
        if held >= limits.folder_bytes {
            return Err(format!(
                "the folder of recordings holds {} MiB, at its cap of {} MiB: delete a recording first",
                held >> 20,
                limits.folder_bytes >> 20
            ));
        }
        let path = unique_path(dir, &header.market, &header.network, now_ms);
        self.begin(path, header, minutes, limits, now_ms, queue)
    }

    /// Starts recording into a file of the caller's choosing (kerf record --out): the folder cap
    /// does not apply, and an existing file is not overwritten.
    pub fn start_to(
        &mut self,
        path: &Path,
        header: Header,
        minutes: u64,
        limits: Limits,
        now_ms: u64,
    ) -> Result<PathBuf, String> {
        self.check_free(minutes)?;
        if path.exists() {
            return Err(format!(
                "{} exists already: give another name",
                path.display()
            ));
        }
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("cannot make the folder {}: {e}", parent.display()))?;
        }
        self.begin(
            path.to_path_buf(),
            header,
            minutes,
            limits,
            now_ms,
            QUEUE_FRAMES,
        )
    }

    fn check_free(&self, minutes: u64) -> Result<(), String> {
        if let Some(active) = &self.active {
            return Err(format!(
                "a recording of {} is running: stop it first",
                active.coin
            ));
        }
        if self.busy_file().is_some() {
            return Err("the last recording is still being written: try again in a moment".into());
        }
        if !(1..=MAX_MINUTES).contains(&minutes) {
            return Err(format!("a recording is 1 to {MAX_MINUTES} minutes"));
        }
        Ok(())
    }

    fn begin(
        &mut self,
        path: PathBuf,
        mut header: Header,
        minutes: u64,
        limits: Limits,
        now_ms: u64,
        queue: usize,
    ) -> Result<PathBuf, String> {
        let max_ms = (minutes * 60_000).min(limits.max_ms);
        header.start_ms = now_ms;
        header.max_bytes = limits.max_bytes;
        header.max_minutes = max_ms / 60_000;
        let writer = FileWriter::create(&path, &header)
            .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
        let shared = Arc::new(Shared::default());
        shared.bytes.store(writer.bytes(), Ordering::Relaxed);
        let (tx, rx) = sync_channel(queue.max(1));
        let (thread_shared, cap) = (shared.clone(), limits.max_bytes);
        let handle = std::thread::Builder::new()
            .name("kerf-l2-recorder".into())
            .spawn(move || write_loop(rx, writer, thread_shared, cap))
            .map_err(|e| format!("cannot start the writer: {e}"))?;
        self.ended = None;
        self.active = Some(Active {
            coin: header.market.clone(),
            path: path.clone(),
            encoder: FrameEncoder::new(&header),
            tx: Some(tx),
            writer: Some(handle),
            shared,
            started_ms: now_ms,
            limits: Limits { max_ms, ..limits },
            seen: BoundedSet::new(SEEN_TIDS),
            reference: None,
            owed: 0,
            carried: 0,
            frame_since_ms: None,
        });
        Ok(path)
    }

    /// A book of the market recorded (every update the desk gets for it).
    pub fn on_book(&mut self, book: &L2Book, now_ms: u64) {
        let Some(a) = self.active.as_mut() else {
            return;
        };
        if book.coin != a.coin {
            return;
        }
        a.settle_debt(now_ms);
        let t = if book.time_ms > 0 {
            book.time_ms
        } else {
            now_ms
        };
        a.encoder.book(t, &book.bids, &book.asks);
        a.seal_if_full(now_ms);
    }

    pub fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        let Some(a) = self.active.as_mut() else {
            return;
        };
        if trade.coin != a.coin || !a.seen.insert(trade.tid) {
            return;
        }
        a.settle_debt(now_ms);
        let t = if trade.time > 0 { trade.time } else { now_ms };
        a.encoder
            .trade(t, trade.px, trade.sz, trade.side == "B", trade.tid);
        a.seal_if_full(now_ms);
    }

    /// The quotes of this Binance symbol are recorded from now on, scaled by `scale` to the
    /// market's price units.
    pub fn follow_reference(&mut self, symbol: String, scale: f64) {
        if let Some(a) = self.active.as_mut() {
            a.reference = Some((symbol, scale));
        }
    }

    /// A quote of a Binance symbol (kept when it is the one followed).
    pub fn on_reference_quote(&mut self, symbol: &str, bid: f64, ask: f64, now_ms: u64) {
        let Some(a) = self.active.as_mut() else {
            return;
        };
        let Some((followed, scale)) = &a.reference else {
            return;
        };
        if followed != symbol {
            return;
        }
        let (bid, ask) = (bid * *scale, ask * *scale);
        a.settle_debt(now_ms);
        a.encoder.reference(now_ms, 0, bid, ask);
        a.seal_if_full(now_ms);
    }

    /// The market data connection went down or came back.
    pub fn on_connection(&mut self, up: bool, now_ms: u64) {
        let Some(a) = self.active.as_mut() else {
            return;
        };
        a.settle_debt(now_ms);
        a.encoder.connection(now_ms, up);
    }

    /// Called every tick of the desk: frames are closed on their age, and a recording that has
    /// reached its duration or size cap (or whose writer failed) is ended. Answers why, when it
    /// ended one.
    pub fn tick(&mut self, now_ms: u64) -> Option<String> {
        let a = self.active.as_mut()?;
        a.seal_if_due(now_ms);
        let why = if lock(&a.shared.error).is_some() {
            Some("error")
        } else if a.shared.size_cap.load(Ordering::Relaxed) {
            Some("size cap")
        } else if now_ms.saturating_sub(a.started_ms) >= a.limits.max_ms {
            Some("duration cap")
        } else {
            None
        }?;
        self.stop(why, now_ms);
        Some(why.to_string())
    }

    /// Ends the recording: the frame being built goes to the writer, which finishes the file (the
    /// desk does not wait for it).
    pub fn stop(&mut self, reason: &str, now_ms: u64) {
        let Some(mut a) = self.active.take() else {
            return;
        };
        a.settle_debt(now_ms);
        a.seal();
        *lock(&a.shared.reason) = reason.to_string();
        // the writer finishes what it was handed, then sees the queue closed
        a.tx = None;
        // (a thread that is finishing is not joined here: it ends by itself)
        drop(a.writer.take());
        self.ended = Some(Ended {
            path: a.path.clone(),
            shared: a.shared.clone(),
            reason: reason.to_string(),
        });
    }

    /// Where the recording stands.
    pub fn status(&self, now_ms: u64) -> Status {
        let (shared, coin, file, started, max_ms, max_bytes) = match (&self.active, &self.ended) {
            (Some(a), _) => (
                Some(&a.shared),
                Some(a.coin.clone()),
                a.path.file_name().map(|n| n.to_string_lossy().into_owned()),
                Some(a.started_ms),
                a.limits.max_ms,
                a.limits.max_bytes,
            ),
            (None, Some(e)) => (
                Some(&e.shared),
                None,
                e.path.file_name().map(|n| n.to_string_lossy().into_owned()),
                None,
                0,
                0,
            ),
            _ => (None, None, None, None, 0, 0),
        };
        let summary = shared.map(|s| lock(&s.summary).clone()).unwrap_or_default();
        let lost = shared.map_or(0, |s| s.lost_records.load(Ordering::Relaxed));
        let finishing = self.active.is_none()
            && self
                .ended
                .as_ref()
                .is_some_and(|e| !e.shared.done.load(Ordering::Relaxed));
        Status {
            on: self.active.is_some(),
            coin,
            file,
            started_ms: started,
            elapsed_ms: started.map_or(0, |s| now_ms.saturating_sub(s)),
            max_ms,
            bytes: shared.map_or(0, |s| s.bytes.load(Ordering::Relaxed)),
            max_bytes,
            books: summary.books,
            trades: summary.trades,
            reference: summary.reference,
            dropped: summary.dropped.max(lost),
            frames: summary.frames,
            finishing,
            error: shared.and_then(|s| lock(&s.error).clone()),
            last: self.ended.as_ref().map(|e| format!("ended: {}", e.reason)),
        }
    }

    /// Waits for the writer to finish the file (the command line and the tests; the desk does not).
    pub fn wait(&mut self) {
        if let Some(ended) = &self.ended {
            while !ended.shared.done.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    /// The summary the file ended with.
    pub fn summary(&self) -> Option<Summary> {
        self.ended.as_ref().map(|e| lock(&e.shared.summary).clone())
    }
}

impl Active {
    /// What an earlier frame lost is written into this one before anything else.
    fn settle_debt(&mut self, now_ms: u64) {
        if self.owed > 0 {
            self.encoder.dropped(now_ms, self.owed);
            self.carried += self.owed;
            self.owed = 0;
        }
    }

    fn seal_if_full(&mut self, now_ms: u64) {
        if self.encoder.len() >= FRAME_BYTES {
            self.seal();
        } else {
            self.seal_if_due(now_ms);
        }
    }

    /// A frame is sealed a second after its first record was put into it. Both ends of that second
    /// are read from this machine's clock: the records carry the exchange's times, and measured
    /// against those a feed that runs a second behind (or a clock a second ahead) made every
    /// record a frame of its own - a burst of more than the queue holds then lost records.
    fn seal_if_due(&mut self, now_ms: u64) {
        if self.encoder.is_empty() {
            self.frame_since_ms = None;
            return;
        }
        let since = *self.frame_since_ms.get_or_insert(now_ms);
        if now_ms.saturating_sub(since) >= FRAME_MS {
            self.seal();
        }
    }

    /// The frame being built goes to the writer; the queue has no room for it: it is lost, and
    /// counted.
    fn seal(&mut self) {
        self.frame_since_ms = None;
        let Some((raw, stats)) = self.encoder.take() else {
            return;
        };
        let records = stats.books + stats.trades + stats.reference + stats.gaps;
        let Some(tx) = &self.tx else {
            return;
        };
        match tx.try_send(Frame { raw, stats }) {
            Ok(()) => self.carried = 0,
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                // the records in it are lost, and so is the word of what was lost before
                let lost = records.max(1);
                self.owed += lost + std::mem::take(&mut self.carried);
                self.shared.lost_records.fetch_add(lost, Ordering::Relaxed);
            }
        }
    }
}

fn write_loop(rx: Receiver<Frame>, mut writer: FileWriter, shared: Arc<Shared>, cap: u64) {
    let mut failed = false;
    'outer: loop {
        std::thread::sleep(Duration::from_millis(POLL_MS));
        loop {
            match rx.try_recv() {
                Ok(frame) => {
                    if failed {
                        continue;
                    }
                    if let Err(error) = writer.data(&frame.raw, &frame.stats) {
                        *lock(&shared.error) = Some(format!("the recording stopped: {error}"));
                        failed = true;
                        continue;
                    }
                    shared.bytes.store(writer.bytes(), Ordering::Relaxed);
                    *lock(&shared.summary) = writer.summary.clone();
                    if writer.bytes() >= cap {
                        shared.size_cap.store(true, Ordering::Relaxed);
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => break 'outer,
            }
        }
    }
    let reason = if failed {
        format!("error: {}", lock(&shared.error).clone().unwrap_or_default())
    } else {
        lock(&shared.reason).clone()
    };
    let reason = if reason.is_empty() {
        "stopped".into()
    } else {
        reason
    };
    if !failed {
        match writer.finish(&reason) {
            Ok(summary) => *lock(&shared.summary) = summary,
            Err(error) => {
                *lock(&shared.error) = Some(format!(
                    "the end of the recording could not be written: {error}"
                ))
            }
        }
    }
    shared.done.store(true, Ordering::Relaxed);
}

// ---- the folder ----

/// The date and time of `ms` (UTC) as `20261201-153012`.
pub fn stamp_of(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil date from days since 1970-01-01 (Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!(
        "{year:04}{month:02}{day:02}-{:02}{:02}{:02}",
        rem / 3_600,
        rem % 3_600 / 60,
        rem % 60
    )
}

/// A file name made of a market's name: letters, digits, `_` and `-` only.
fn safe(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

/// `BTC-mainnet-20261201-153012.kl2` in `dir`, or the same with a number when it exists.
pub fn unique_path(dir: &Path, market: &str, network: &str, now_ms: u64) -> PathBuf {
    let base = format!("{}-{}-{}", safe(market), safe(network), stamp_of(now_ms));
    let mut path = dir.join(format!("{base}.{EXTENSION}"));
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{base}-{n}.{EXTENSION}"));
        n += 1;
    }
    path
}

fn recording_files(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.extension().is_some_and(|x| x == EXTENSION) && p.is_file())
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

/// What the recordings of the folder take.
pub fn folder_bytes(dir: &Path) -> u64 {
    recording_files(dir)
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum()
}

/// The recordings that come with KERF, for a person who has none yet: `examples/recordings` beside the
/// program, where the archive of a release puts them. `None` when the program stands alone.
pub fn samples_dir() -> Option<PathBuf> {
    let dir = std::env::current_exe()
        .ok()?
        .parent()?
        .join("examples")
        .join(SUBDIR);
    dir.is_dir().then_some(dir)
}

/// The samples a folder does not hold a recording of the same name for.
pub fn samples(samples: Option<&Path>, dir: &Path) -> Vec<Info> {
    samples
        .map(list)
        .unwrap_or_default()
        .into_iter()
        .filter(|info| !dir.join(&info.name).exists())
        .collect()
}

/// A recording by its name: one of the folder, or else a sample that comes with KERF.
pub fn find(dir: &Path, samples: Option<&Path>, name: &str) -> Result<PathBuf, String> {
    resolve(dir, name).or_else(|error| {
        samples
            .and_then(|samples| resolve(samples, name).ok())
            .ok_or(error)
    })
}

/// The recordings of the folder, the newest first. A file that is no recording (or is damaged
/// at its very start) is listed with what is wrong with it.
pub fn list(dir: &Path) -> Vec<Info> {
    let mut infos: Vec<Info> = recording_files(dir)
        .iter()
        .map(|path| match l2fmt::inspect(path) {
            Ok(info) => info,
            Err(problem) => Info {
                name: path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                market: String::new(),
                network: String::new(),
                source: String::new(),
                start_ms: 0,
                end_ms: 0,
                duration_ms: 0,
                bytes: std::fs::metadata(path).map_or(0, |m| m.len()),
                books: 0,
                trades: 0,
                reference: 0,
                gaps: 0,
                dropped: 0,
                complete: false,
                problem: Some(problem),
                streams: Vec::new(),
                format_version: 0,
            },
        })
        .collect();
    infos.sort_by(|a, b| {
        b.start_ms
            .cmp(&a.start_ms)
            .then_with(|| b.name.cmp(&a.name))
    });
    infos
}

/// A recording of the folder by its file name, which names nothing but a file there.
pub fn resolve(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let plain = !name.is_empty()
        && name.len() <= 200
        && !name.contains(['/', '\\', ':'])
        && !name.starts_with('.')
        && Path::new(name).extension().is_some_and(|x| x == EXTENSION);
    if !plain {
        return Err("that is not the name of a recording".into());
    }
    let path = dir.join(name);
    if !path.is_file() {
        return Err(format!("there is no recording {name}"));
    }
    Ok(path)
}

pub fn delete(dir: &Path, name: &str) -> Result<(), String> {
    let path = resolve(dir, name)?;
    std::fs::remove_file(&path).map_err(|e| format!("cannot delete {name}: {e}"))
}

/// The header of a recording of `market` made now.
pub struct Market<'a> {
    pub coin: &'a str,
    pub network: &'a str,
    pub source: &'a str,
    pub asset_id: u32,
    pub sz_decimals: u32,
    pub spot: bool,
    pub growth_mode: bool,
    pub maker_fee: f64,
    pub taker_fee: f64,
    pub reference: bool,
}

pub fn header_of(m: &Market<'_>) -> Header {
    let grid = if m.spot {
        hl_core::px::Grid::spot(m.sz_decimals)
    } else {
        hl_core::px::Grid::perp(m.sz_decimals)
    };
    let px_decimals = grid.max_px_decimals();
    let mut streams = vec!["book".to_string(), "trades".to_string()];
    if m.reference {
        streams.push("reference:binance".into());
    }
    Header {
        app: format!("kerf {}", env!("CARGO_PKG_VERSION")),
        market: m.coin.to_string(),
        network: m.network.to_string(),
        source: m.source.to_string(),
        asset_id: m.asset_id,
        px_decimals,
        sz_decimals: m.sz_decimals,
        tick_size: Header::step_text(px_decimals),
        lot_size: Header::step_text(m.sz_decimals),
        levels: crate::recorder::BOOK_LEVELS as u32,
        spot: m.spot,
        growth_mode: m.growth_mode,
        maker_fee: m.maker_fee,
        taker_fee: m.taker_fee,
        streams,
        ..Header::default()
    }
}

#[cfg(test)]
#[path = "l2rec_tests.rs"]
mod tests;

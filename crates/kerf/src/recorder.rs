// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The local recording of the market data the desk receives: every public trade of the markets
//! it follows and their order books once a second, kept on disk in a ring of segment files of at
//! most [`RING_BYTES`] per network. The chart's delta, footprint, volume profile and heatmap are
//! built from it and from nothing else: they show what was recorded here, from the first record
//! the ring still holds, with the stretches nobody recorded left empty.
//!
//! Writing never holds up the core. Records go to a writer thread through a bounded channel; one
//! that does not fit is dropped and counted ([`SyncSender::try_send`]). The writer appends lines
//! to the current segment, starts a new one past [`SEGMENT_BYTES`] and deletes the oldest once the
//! ring is over its limit.
//!
//! The ring can be many gigabytes (the desk's setting, up to 20 GiB). Nothing a question asks of it
//! walks all of it: every segment has a small summary (`recorder_index.rs`: the markets it holds,
//! from when to when, who was covered), a read opens only the segments that can hold what it
//! wants, and the status of the recording is the writer's own counters.
//!
//! A segment is text, one record per line, the first line its header:
//!
//! ```text
//! {"k":"schema","schema_version":1}
//! S <t_ms>                               the desk started recording (a new session)
//! R <t_ms>                               the same session goes on in a new segment
//! F <coin> <t_ms> <1|0>                  the desk starts / stops following the market
//! C <t_ms> <1|0>                         the market data connection came back / went down
//! H <t_ms>                               the session is alive (every 10 s)
//! T <coin> <t_ms> <px> <sz> <B|A> <tid>  a trade (B: the buyer took the ask)
//! L <coin> <t_ms> <bids> <asks>          a book: px:sz,px:sz,... best first, "-" for a side
//! D <t_ms> <count>                       records dropped since the last D line
//! ```
//!
//! A market is covered from its `F 1` (or `C 1`) to its `F 0`, `C 0`, the last sign of life of
//! its session, or now while the desk records.

use hl_core::book::L2Book;
use hl_core::ws::Trade;
use hl_engines::BoundedSet;
use rust_decimal::Decimal;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// Disk the recording of one network may use unless the desk is set to more.
pub const RING_BYTES: u64 = 64 * 1024 * 1024;
/// The most the setting allows: 20 GiB.
pub const RING_BYTES_MAX: u64 = 20 * 1024 * 1024 * 1024;
/// A segment is closed past this size.
pub const SEGMENT_BYTES: u64 = 4 * 1024 * 1024;
/// Records waiting for the writer; more are dropped.
pub const QUEUE: usize = 65_536;
/// A followed market's book is recorded at most this often.
pub const BOOK_EVERY_MS: u64 = 1_000;
/// Levels of each side of a recorded book.
pub const BOOK_LEVELS: usize = 20;
/// A followed market's context is kept this often.
pub const CONTEXT_EVERY_MS: u64 = 5_000;
const HEARTBEAT_MS: u64 = 10_000;
const FLUSH_MS: u64 = 250;
/// Trade ids remembered to record a trade delivered twice only once (a resubscription replays).
const SEEN_TIDS: usize = 65_536;
/// What one read hands back at most.
pub const MAX_TRADES: usize = 200_000;
pub const MAX_BOOKS: usize = 20_000;
const HEADER: &str = "{\"k\":\"schema\",\"schema_version\":1}";
const EXTENSION: &str = "rec";

#[path = "recorder_index.rs"]
mod index;
pub use index::segment_bytes_for;

#[path = "recorder_size.rs"]
pub mod size;

pub enum Record {
    /// A trade; `coin` is the number its market was given by a [`Record::Name`] before (a trade
    /// carries nothing the queue would have to allocate).
    Trade {
        coin: u32,
        t_ms: u64,
        px: Decimal,
        sz: Decimal,
        buy: bool,
        tid: u64,
    },
    Book {
        coin: String,
        t_ms: u64,
        bids: Vec<(Decimal, Decimal)>,
        asks: Vec<(Decimal, Decimal)>,
    },
    Follow {
        coin: String,
        t_ms: u64,
        on: bool,
    },
    Connection {
        t_ms: u64,
        up: bool,
    },
    /// The market's context: open interest, mark and oracle prices, the hourly funding rate.
    Context {
        coin: String,
        t_ms: u64,
        oi: f64,
        mark: f64,
        oracle: f64,
        funding: f64,
    },
    /// The number trades of this market carry from now on (not a line of the recording).
    Name {
        id: u32,
        coin: String,
    },
}

/// What the writer has done, shared with the desk.
#[derive(Default)]
pub struct Stats {
    pub written: AtomicU64,
    pub dropped: AtomicU64,
    pub bytes: AtomicU64,
    pub segments: AtomicU64,
    /// the start of the oldest segment kept (0: none)
    pub first_ms: AtomicU64,
    /// the size the ring is to have and the size of the segments it is cut into: the desk changes
    /// them while it records, the writer takes them up at its next look (0: as it was started)
    pub ring_target: AtomicU64,
    pub segment_target: AtomicU64,
    pub error: Mutex<Option<String>>,
    /// nothing is recorded now because the disk has no room
    pub disk_full: AtomicBool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RecordStatus {
    pub on: bool,
    pub dir: String,
    pub written: u64,
    pub dropped: u64,
    pub bytes: u64,
    pub ring_bytes: u64,
    pub segments: u64,
    pub first_ms: Option<u64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub ring_bytes: u64,
    pub segment_bytes: u64,
    pub queue: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            ring_bytes: RING_BYTES,
            segment_bytes: SEGMENT_BYTES,
            queue: QUEUE,
        }
    }
}

impl Limits {
    /// The limits of a ring of `ring_bytes`: its segments are cut to the size that keeps their
    /// number (and what a read has to list) in the low thousands at 20 GiB.
    pub fn for_ring(ring_bytes: u64) -> Limits {
        Limits {
            ring_bytes,
            segment_bytes: segment_bytes_for(ring_bytes),
            ..Limits::default()
        }
    }
}

/// The desk's side of the recording: cheap calls that hand records to the writer.
pub struct Recorder {
    tx: Option<SyncSender<Record>>,
    writer: Option<JoinHandle<()>>,
    stats: Arc<Stats>,
    dir: PathBuf,
    limits: Limits,
    seen: BoundedSet<u64>,
    last_book: HashMap<String, u64>,
    last_context: HashMap<String, u64>,
    followed: BTreeSet<String>,
    /// the numbers the writer knows the markets by
    coin_ids: HashMap<String, u32>,
}

/// Recording folders a recorder of this process writes now. One process can run several desks
/// (one per account) on the same network: only the desk on screen records, and this keeps two
/// writers out of one folder whatever the order of a switch.
static IN_USE: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

impl Recorder {
    /// A recorder that records nothing (offline desks, tests).
    pub fn off() -> Recorder {
        Recorder {
            tx: None,
            writer: None,
            stats: Arc::new(Stats::default()),
            dir: PathBuf::new(),
            limits: Limits::default(),
            seen: BoundedSet::new(SEEN_TIDS),
            last_book: HashMap::new(),
            last_context: HashMap::new(),
            followed: BTreeSet::new(),
            coin_ids: HashMap::new(),
        }
    }

    pub fn start(dir: PathBuf, now_ms: u64) -> Recorder {
        Recorder::start_with(dir, Limits::default(), now_ms)
    }

    pub fn start_with(dir: PathBuf, limits: Limits, now_ms: u64) -> Recorder {
        let mut recorder = Recorder::off();
        recorder.dir = dir.clone();
        recorder.limits = limits;
        if !lock(&IN_USE).insert(dir.clone()) {
            *lock(&recorder.stats.error) = Some(format!(
                "the market data recording is off here: another desk of this process writes {}",
                dir.display()
            ));
            return recorder;
        }
        let ring = match Ring::open(&dir, limits, now_ms) {
            Ok(ring) => ring,
            Err(error) => {
                let text = format!("the market data recording is off: {error}");
                tracing::warn!("{text}");
                *lock(&recorder.stats.error) = Some(text);
                lock(&IN_USE).remove(&dir);
                return recorder;
            }
        };
        ring.publish(&recorder.stats);
        recorder
            .stats
            .ring_target
            .store(limits.ring_bytes, Ordering::Relaxed);
        recorder
            .stats
            .segment_target
            .store(limits.segment_bytes, Ordering::Relaxed);
        let (tx, rx) = sync_channel(limits.queue.max(1));
        let stats = recorder.stats.clone();
        let spawned = std::thread::Builder::new()
            .name("kerf-recorder".into())
            .spawn(move || write_loop(rx, ring, stats));
        match spawned {
            Ok(handle) => {
                recorder.tx = Some(tx);
                recorder.writer = Some(handle);
            }
            Err(error) => {
                *lock(&recorder.stats.error) =
                    Some(format!("the market data recording is off: {error}"));
                lock(&IN_USE).remove(&dir);
            }
        }
        recorder
    }

    pub fn is_on(&self) -> bool {
        self.tx.is_some()
    }

    /// The ring's size, changed while the desk records: growing raises the cap, shrinking has the
    /// writer delete the oldest segments at its next look. The segments of a ring whose size was
    /// set by [`Limits::for_ring`] follow it (older ones stay as they are cut).
    pub fn set_ring_bytes(&mut self, ring_bytes: u64) {
        let ring_bytes = ring_bytes.clamp(1, RING_BYTES_MAX);
        let follows = self.limits.segment_bytes == segment_bytes_for(self.limits.ring_bytes);
        self.limits.ring_bytes = ring_bytes;
        if follows {
            self.limits.segment_bytes = segment_bytes_for(ring_bytes);
        }
        self.stats.ring_target.store(ring_bytes, Ordering::Relaxed);
        self.stats
            .segment_target
            .store(self.limits.segment_bytes, Ordering::Relaxed);
    }

    pub fn ring_bytes(&self) -> u64 {
        self.limits.ring_bytes
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn send(&self, record: Record) {
        let Some(tx) = &self.tx else { return };
        match tx.try_send(record) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                self.stats.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// The writer's number for `coin`, given to it first if it has none: `None` when the queue
    /// had no room for that (the trade is then dropped and counted).
    fn coin_id(&mut self, coin: &str) -> Option<u32> {
        if let Some(id) = self.coin_ids.get(coin) {
            return Some(*id);
        }
        let tx = self.tx.as_ref()?;
        let id = self.coin_ids.len() as u32;
        let name = Record::Name {
            id,
            coin: coin.to_string(),
        };
        tx.try_send(name).ok()?;
        self.coin_ids.insert(coin.to_string(), id);
        Some(id)
    }

    /// A public trade (one of a followed market's).
    pub fn trade(&mut self, trade: &Trade) {
        if self.tx.is_none()
            || !self.followed.contains(&trade.coin)
            || trade.px <= Decimal::ZERO
            || trade.sz <= Decimal::ZERO
            || !self.seen.insert(trade.tid)
        {
            return;
        }
        let Some(coin) = self.coin_id(&trade.coin) else {
            self.stats.dropped.fetch_add(1, Ordering::Relaxed);
            return;
        };
        self.send(Record::Trade {
            coin,
            t_ms: trade.time,
            px: trade.px,
            sz: trade.sz,
            buy: trade.side == "B",
            tid: trade.tid,
        });
    }

    /// A book of a followed market: kept once a second.
    pub fn book(&mut self, book: &L2Book, now_ms: u64) {
        if self.tx.is_none() || !self.followed.contains(&book.coin) {
            return;
        }
        if self
            .last_book
            .get(&book.coin)
            .is_some_and(|at| now_ms.saturating_sub(*at) < BOOK_EVERY_MS)
        {
            return;
        }
        self.last_book.insert(book.coin.clone(), now_ms);
        let side = |levels: &[hl_core::book::Level]| -> Vec<(Decimal, Decimal)> {
            levels
                .iter()
                .take(BOOK_LEVELS)
                .map(|l| (l.px, l.sz))
                .collect()
        };
        let t_ms = if book.time_ms > 0 {
            book.time_ms
        } else {
            now_ms
        };
        self.send(Record::Book {
            coin: book.coin.clone(),
            t_ms,
            bids: side(&book.bids),
            asks: side(&book.asks),
        });
    }

    /// The context of a followed market (`activeAssetCtx`): kept every [`CONTEXT_EVERY_MS`].
    pub fn context(
        &mut self,
        coin: &str,
        oi: f64,
        mark: f64,
        oracle: f64,
        funding: f64,
        now_ms: u64,
    ) {
        if self.tx.is_none() || !self.followed.contains(coin) {
            return;
        }
        if !(oi.is_finite() && mark.is_finite() && oracle.is_finite() && funding.is_finite()) {
            return;
        }
        if self
            .last_context
            .get(coin)
            .is_some_and(|at| now_ms.saturating_sub(*at) < CONTEXT_EVERY_MS)
        {
            return;
        }
        self.last_context.insert(coin.to_string(), now_ms);
        self.send(Record::Context {
            coin: coin.to_string(),
            t_ms: now_ms,
            oi,
            mark,
            oracle,
            funding,
        });
    }

    /// The markets whose trades and books the desk receives now.
    pub fn follow<'a>(&mut self, coins: impl IntoIterator<Item = &'a String>, now_ms: u64) {
        let now: BTreeSet<String> = coins.into_iter().cloned().collect();
        if self.tx.is_none() || now == self.followed {
            return;
        }
        for coin in now.difference(&self.followed) {
            self.send(Record::Follow {
                coin: coin.clone(),
                t_ms: now_ms,
                on: true,
            });
        }
        for coin in self.followed.difference(&now) {
            self.send(Record::Follow {
                coin: coin.clone(),
                t_ms: now_ms,
                on: false,
            });
            self.last_book.remove(coin);
            self.last_context.remove(coin);
        }
        self.followed = now;
    }

    /// The market data connection went down (nothing arrives) or came back.
    pub fn connection(&mut self, up: bool, now_ms: u64) {
        if up {
            // what was missed while it was down is not in the recording
            self.last_book.clear();
        }
        self.send(Record::Connection { t_ms: now_ms, up });
    }

    /// Is the recording stopped now for want of room on the disk?
    pub fn disk_full(&self) -> bool {
        self.stats.disk_full.load(Ordering::Relaxed)
    }

    pub fn status(&self) -> RecordStatus {
        let first = self.stats.first_ms.load(Ordering::Relaxed);
        RecordStatus {
            on: self.is_on(),
            dir: self.dir.display().to_string(),
            written: self.stats.written.load(Ordering::Relaxed),
            dropped: self.stats.dropped.load(Ordering::Relaxed),
            bytes: self.stats.bytes.load(Ordering::Relaxed),
            ring_bytes: self.limits.ring_bytes,
            segments: self.stats.segments.load(Ordering::Relaxed),
            first_ms: (first > 0).then_some(first),
            error: lock(&self.stats.error).clone(),
        }
    }

    /// Stops the writer once it has written what it was handed (tests, shutdown).
    pub fn finish(&mut self) {
        self.tx = None;
        if let Some(writer) = self.writer.take() {
            let _ = writer.join();
            // the folder is free for the next desk to record
            lock(&IN_USE).remove(&self.dir);
        }
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        self.finish();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The file of the segment being written.
struct Segment {
    file: File,
    path: PathBuf,
}

impl Write for Segment {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        crate::disk::put(&mut self.file, &self.path, bytes)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

/// The segment files on disk, oldest first, and the one being written.
struct Ring {
    dir: PathBuf,
    limits: Limits,
    segments: VecDeque<(PathBuf, u64)>,
    /// the bytes of `segments` (kept, so that nothing adds up the folder at every write)
    closed_bytes: u64,
    current: Option<(BufWriter<Segment>, PathBuf)>,
    current_bytes: u64,
    /// what the segment being written holds: it becomes the segment's summary file when it closes
    live: index::SegSummary,
    seq: u64,
}

fn segment_name(start_ms: u64, seq: u64) -> String {
    format!("rec-{start_ms:013}-{seq:06}.{EXTENSION}")
}

fn segment_start(path: &Path) -> Option<u64> {
    let name = path.file_stem()?.to_str()?;
    name.strip_prefix("rec-")?.split('-').next()?.parse().ok()
}

/// The segments of a recording folder, oldest first.
fn segments_in(dir: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| {
                    p.extension().is_some_and(|x| x == EXTENSION) && segment_start(p).is_some()
                })
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

impl Ring {
    fn open(dir: &Path, limits: Limits, now_ms: u64) -> std::io::Result<Ring> {
        fs::create_dir_all(dir)?;
        index::remove_orphans(dir);
        let segments: VecDeque<(PathBuf, u64)> = segments_in(dir)
            .into_iter()
            .map(|p| {
                let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                (p, size)
            })
            .collect();
        let seq = segments
            .back()
            .and_then(|(p, _)| p.file_stem()?.to_str()?.rsplit('-').next()?.parse().ok())
            .map_or(0, |s: u64| s + 1);
        let closed_bytes = segments.iter().map(|(_, size)| size).sum();
        let mut ring = Ring {
            dir: dir.to_path_buf(),
            limits,
            segments,
            closed_bytes,
            current: None,
            current_bytes: 0,
            live: index::SegSummary::new(),
            seq,
        };
        ring.start_segment(now_ms, 'S')?;
        Ok(ring)
    }

    fn total(&self) -> u64 {
        self.closed_bytes + self.current_bytes
    }

    fn publish(&self, stats: &Stats) {
        stats.bytes.store(self.total(), Ordering::Relaxed);
        stats
            .segments
            .store(self.segments.len() as u64 + 1, Ordering::Relaxed);
        let first = self
            .segments
            .front()
            .and_then(|(p, _)| segment_start(p))
            .unwrap_or(0);
        stats.first_ms.store(first, Ordering::Relaxed);
    }

    /// The oldest segments go while the ring is over its size; the one being written stays.
    fn trim(&mut self) {
        while self.total() > self.limits.ring_bytes {
            let Some((oldest, size)) = self.segments.pop_front() else {
                break;
            };
            self.closed_bytes = self.closed_bytes.saturating_sub(size);
            let _ = fs::remove_file(&oldest);
            index::forget(&oldest);
        }
    }

    /// The ring's size and its segments' changed (the desk's setting, while it records).
    fn set_limits(&mut self, ring_bytes: u64, segment_bytes: u64) {
        self.limits.ring_bytes = ring_bytes;
        self.limits.segment_bytes = segment_bytes.max(1);
        self.trim();
    }

    /// The summary of the segment being written, as it is now.
    fn seal(&self) -> index::SegSummary {
        let mut sealed = self.live.sealed();
        sealed.bytes = self.current_bytes;
        sealed
    }

    /// A new segment, its header and its first line (`S` for a session, `R` going on).
    fn start_segment(&mut self, now_ms: u64, kind: char) -> std::io::Result<()> {
        // written out before it is let go: a segment whose end cannot be written is still the current one
        self.flush()?;
        if let Some((_, path)) = self.current.take() {
            // its summary goes beside it before the next segment exists: a reader that sees the next one finds it
            index::write_sidecar(&path, &self.seal());
            self.closed_bytes += self.current_bytes;
            self.segments.push_back((path, self.current_bytes));
        }
        let path = self.dir.join(segment_name(now_ms, self.seq));
        self.seq += 1;
        let file = File::create(&path)?;
        let segment = Segment {
            file,
            path: path.clone(),
        };
        self.current = Some((BufWriter::with_capacity(64 * 1024, segment), path));
        self.current_bytes = 0;
        self.live = index::SegSummary::new();
        self.append(HEADER)?;
        self.append(&format!("{kind} {now_ms}"))?;
        self.trim();
        Ok(())
    }

    fn append(&mut self, line: &str) -> std::io::Result<()> {
        let Some((current, _)) = self.current.as_mut() else {
            return Ok(());
        };
        current.write_all(line.as_bytes())?;
        current.write_all(b"\n")?;
        self.current_bytes += line.len() as u64 + 1;
        self.live.note(line);
        Ok(())
    }

    fn write(&mut self, line: &str, now_ms: u64) -> std::io::Result<()> {
        if self.current_bytes + line.len() as u64 + 1 > self.limits.segment_bytes {
            self.start_segment(now_ms, 'R')?;
        }
        self.append(line)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self.current.as_mut() {
            Some((current, _)) => current.flush(),
            None => Ok(()),
        }
    }

    /// A write failed: the segment ends where the disk stopped taking it. What was not written of it is let go, and
    /// its summary with it (a read counts the file itself).
    fn give_up(&mut self) {
        let Some((current, path)) = self.current.take() else {
            return;
        };
        // taken apart, or dropping it would try to write once more
        let _ = current.into_parts();
        self.current_bytes = 0;
        self.live = index::SegSummary::new();
        let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if size == 0 {
            let _ = fs::remove_file(&path);
            return;
        }
        self.closed_bytes += size;
        self.segments.push_back((path, size));
    }

    /// Tries to record again after [`Ring::give_up`]: a new session, for nobody knows what was missed. It says
    /// whether the desk is connected and which markets it follows, as a start does.
    fn resume(
        &mut self,
        now_ms: u64,
        up: bool,
        followed: &BTreeSet<String>,
    ) -> std::io::Result<()> {
        let begun = self.begin_again(now_ms, up, followed);
        if begun.is_err() {
            // a start of nothing: a full disk must not collect one of these at every try
            if let Some((current, path)) = self.current.take() {
                let _ = current.into_parts();
                let _ = fs::remove_file(&path);
                self.current_bytes = 0;
            }
        }
        begun
    }

    fn begin_again(
        &mut self,
        now_ms: u64,
        up: bool,
        followed: &BTreeSet<String>,
    ) -> std::io::Result<()> {
        self.start_segment(now_ms, 'S')?;
        self.append(&format!("C {now_ms} {}", u8::from(up)))?;
        for coin in followed {
            self.append(&format!("F {coin} {now_ms} 1"))?;
        }
        self.flush()
    }

    /// The desk stops recording: what is written is flushed and its summary is kept, so the next
    /// start reads nothing of it.
    fn close(&mut self) -> std::io::Result<()> {
        self.flush()?;
        if let Some((_, path)) = &self.current {
            index::write_sidecar(path, &self.seal());
        }
        Ok(())
    }
}

fn book_side(levels: &[(Decimal, Decimal)]) -> String {
    if levels.is_empty() {
        return "-".into();
    }
    levels
        .iter()
        .map(|(px, sz)| format!("{}:{}", hl_core::px::wire(*px), hl_core::px::wire(*sz)))
        .collect::<Vec<_>>()
        .join(",")
}

/// The line of a record (none for a name, or a trade of a market without one).
fn line_of(record: &Record, names: &[String]) -> Option<String> {
    Some(match record {
        Record::Trade {
            coin,
            t_ms,
            px,
            sz,
            buy,
            tid,
        } => format!(
            "T {} {t_ms} {} {} {} {tid}",
            names.get(*coin as usize)?,
            hl_core::px::wire(*px),
            hl_core::px::wire(*sz),
            if *buy { "B" } else { "A" }
        ),
        Record::Book {
            coin,
            t_ms,
            bids,
            asks,
        } => format!("L {coin} {t_ms} {} {}", book_side(bids), book_side(asks)),
        Record::Follow { coin, t_ms, on } => format!("F {coin} {t_ms} {}", u8::from(*on)),
        Record::Connection { t_ms, up } => format!("C {t_ms} {}", u8::from(*up)),
        Record::Context {
            coin,
            t_ms,
            oi,
            mark,
            oracle,
            funding,
        } => format!("X {coin} {t_ms} {oi} {mark} {oracle} {funding}"),
        Record::Name { .. } => return None,
    })
}

/// After a failed write the writer tries again this often.
const RESUME_MS: u64 = if cfg!(test) { 200 } else { 5_000 };

/// The writer looks at the queue this often. It never waits on the queue itself: a thread that
/// waits there must be woken by the sender, and that wake-up would cost the core a system call.
const POLL_MS: u64 = 10;

fn write_loop(rx: Receiver<Record>, ring: Ring, stats: Arc<Stats>) {
    let now = hl_core::now_ms();
    let mut writer = Writer {
        ring,
        stats,
        names: Vec::new(),
        up: false,
        followed: BTreeSet::new(),
        dropped_written: 0,
        unflushed: 0,
        last_flush: now,
        last_beat: now,
        stopped_at: None,
    };
    loop {
        std::thread::sleep(Duration::from_millis(POLL_MS));
        let mut batch: Vec<Record> = Vec::new();
        let done = loop {
            match rx.try_recv() {
                Ok(record) => batch.push(record),
                Err(TryRecvError::Empty) => break false,
                Err(TryRecvError::Disconnected) => break true,
            }
        };
        let now = hl_core::now_ms();
        let written = writer.turn(batch, now, done);
        if let Err(error) = written {
            writer.stop(error, now);
        }
        if done {
            return;
        }
    }
}

/// The recorder's thread: what it writes to, and what it must know to begin again after a failed write.
struct Writer {
    ring: Ring,
    stats: Arc<Stats>,
    names: Vec<String>,
    up: bool,
    followed: BTreeSet<String>,
    dropped_written: u64,
    /// records handed to the segment since it was last flushed: a failed write loses them
    unflushed: u64,
    last_flush: u64,
    last_beat: u64,
    /// the last write failed at this time: nothing is recorded until one works again
    stopped_at: Option<u64>,
}

impl Writer {
    /// One look at the queue: what came is written. An error is the first write that failed.
    fn turn(&mut self, batch: Vec<Record>, now: u64, done: bool) -> std::io::Result<()> {
        // the desk changed the ring's size: growing is the new cap, shrinking deletes the oldest segments now
        // (which may be the very room a full disk is short of, so it is taken up while nothing is recorded too)
        let (ring_cap, segment_cap) = (
            self.stats.ring_target.load(Ordering::Relaxed),
            self.stats.segment_target.load(Ordering::Relaxed),
        );
        if ring_cap > 0
            && (ring_cap != self.ring.limits.ring_bytes
                || segment_cap != self.ring.limits.segment_bytes)
        {
            self.ring.set_limits(ring_cap, segment_cap);
            self.ring.publish(&self.stats);
        }
        if let Some(at) = self.stopped_at {
            if done || now.saturating_sub(at) >= RESUME_MS || now < at {
                self.resume(now);
            }
        }
        let mut failed = None;
        for record in batch {
            self.learn(&record);
            let Some(line) = line_of(&record, &self.names) else {
                continue;
            };
            if self.stopped_at.is_some() || failed.is_some() {
                self.stats.dropped.fetch_add(1, Ordering::Relaxed);
            } else if let Err(error) = self.ring.write(&line, now) {
                self.stats.dropped.fetch_add(1, Ordering::Relaxed);
                failed = Some(error);
            } else {
                self.stats.written.fetch_add(1, Ordering::Relaxed);
                self.unflushed += 1;
            }
        }
        if let Some(error) = failed {
            return Err(error);
        }
        if self.stopped_at.is_some() {
            return Ok(());
        }
        let dropped = self.stats.dropped.load(Ordering::Relaxed);
        if dropped > self.dropped_written {
            let missed = dropped - self.dropped_written;
            self.ring.write(&format!("D {now} {missed}"), now)?;
            self.dropped_written = dropped;
        }
        if done || now.saturating_sub(self.last_beat) >= HEARTBEAT_MS {
            self.last_beat = now;
            self.ring.write(&format!("H {now}"), now)?;
        }
        if done || now.saturating_sub(self.last_flush) >= FLUSH_MS {
            self.last_flush = now;
            self.ring.flush()?;
            self.unflushed = 0;
            self.ring.publish(&self.stats);
        }
        if done {
            self.ring.close()?;
        }
        Ok(())
    }

    /// What a new session begins with is kept up to date whether or not anything can be written.
    fn learn(&mut self, record: &Record) {
        match record {
            Record::Name { id, coin } => {
                let id = *id as usize;
                if self.names.len() <= id {
                    self.names.resize(id + 1, String::new());
                }
                self.names[id] = coin.clone();
            }
            Record::Connection { up, .. } => self.up = *up,
            Record::Follow { coin, on: true, .. } => {
                self.followed.insert(coin.clone());
            }
            Record::Follow {
                coin, on: false, ..
            } => {
                self.followed.remove(coin);
            }
            _ => {}
        }
    }

    /// A write failed: the recording stands until one works again. Said once, not at every try.
    fn stop(&mut self, error: std::io::Error, now: u64) {
        self.ring.give_up();
        self.ring.publish(&self.stats);
        self.stopped_at = Some(now);
        let lost = std::mem::take(&mut self.unflushed);
        self.stats.written.fetch_sub(lost, Ordering::Relaxed);
        self.stats.dropped.fetch_add(lost, Ordering::Relaxed);
        self.stats
            .disk_full
            .store(crate::disk::is_full(&error), Ordering::Relaxed);
        let text = format!(
            "the market data recording stopped: {error}. It is tried again every few seconds"
        );
        let mut said = lock(&self.stats.error);
        if said.is_none() {
            tracing::warn!("{text}");
        }
        *said = Some(text);
    }

    fn resume(&mut self, now: u64) {
        match self.ring.resume(now, self.up, &self.followed) {
            Ok(()) => {
                self.stopped_at = None;
                self.last_beat = now;
                *lock(&self.stats.error) = None;
                self.stats.disk_full.store(false, Ordering::Relaxed);
                self.ring.publish(&self.stats);
                tracing::info!("the market data recording goes on: it can be written again");
            }
            Err(error) => self.stop(error, now),
        }
    }
}

/// When the desk recorded a market: intervals in time order, ends inclusive.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Coverage {
    pub intervals: Vec<(u64, u64)>,
    /// the first record the ring holds for the market
    pub first_ms: Option<u64>,
}

/// The trades of a market between two times, as recorded.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TradesRead {
    pub coin: String,
    pub from_ms: u64,
    pub to_ms: u64,
    /// `[t_ms, px, sz, "B" | "A"]`
    pub trades: Vec<(u64, f64, f64, &'static str)>,
    pub coverage: Coverage,
    /// records dropped (queue full) within the range: the data has holes there
    pub dropped: u64,
    pub truncated: bool,
}

/// The books of a market between two times, at most one per `step_ms`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BooksRead {
    pub coin: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub step_ms: u64,
    pub books: Vec<BookRead>,
    pub coverage: Coverage,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BookRead {
    pub t_ms: u64,
    pub bids: Vec<(f64, f64)>,
    pub asks: Vec<(f64, f64)>,
}

fn parse_side(text: &str) -> Vec<(f64, f64)> {
    if text == "-" {
        return Vec::new();
    }
    text.split(',')
        .filter_map(|level| {
            let (px, sz) = level.split_once(':')?;
            Some((px.parse().ok()?, sz.parse().ok()?))
        })
        .collect()
}

/// Builds the coverage of one market while the lines are walked.
#[derive(Default)]
struct CoverageWalk {
    following: bool,
    connected: bool,
    open_since: Option<u64>,
    alive_ms: u64,
    intervals: Vec<(u64, u64)>,
    first_ms: Option<u64>,
}

impl CoverageWalk {
    fn covered(&self) -> bool {
        self.following && self.connected
    }

    fn update(&mut self, was: bool, t_ms: u64) {
        match (was, self.covered()) {
            (false, true) => self.open_since = Some(t_ms),
            (true, false) => {
                if let Some(since) = self.open_since.take() {
                    self.intervals.push((since, t_ms));
                }
            }
            _ => {}
        }
    }

    /// a new session: the last one ended at its last sign of life
    fn session(&mut self, t: u64) {
        let was = self.covered();
        self.following = false;
        self.connected = false;
        if was {
            if let Some(since) = self.open_since.take() {
                self.intervals.push((since, self.alive_ms.max(since)));
            }
        }
        self.alive_ms = t;
    }

    fn alive(&mut self, t: u64) {
        self.alive_ms = self.alive_ms.max(t);
    }

    fn connection(&mut self, t: u64, up: bool) {
        let was = self.covered();
        self.connected = up;
        self.alive(t);
        self.update(was, t);
    }

    /// the desk started or stopped following the market this walk is about
    fn follow(&mut self, t: u64, on: bool) {
        let was = self.covered();
        self.following = on;
        self.alive(t);
        self.update(was, t);
    }

    fn first(&mut self, t: u64) {
        if self.first_ms.is_none() {
            self.first_ms = Some(t);
        }
    }

    /// One line of the recording (the summaries of `recorder_index.rs` drive the same methods).
    #[cfg(test)]
    fn line(&mut self, coin: &str, line: &str) {
        let mut parts = line.split(' ');
        let kind = parts.next().unwrap_or_default();
        let number = |s: Option<&str>| s.and_then(|s| s.parse::<u64>().ok());
        match kind {
            "S" => {
                if let Some(t) = number(parts.next()) {
                    self.session(t);
                }
            }
            "R" | "H" => {
                if let Some(t) = number(parts.next()) {
                    self.alive(t);
                }
            }
            "C" => {
                let (t, up) = (number(parts.next()), parts.next());
                if let (Some(t), Some(up)) = (t, up) {
                    self.connection(t, up == "1");
                }
            }
            "F" => {
                if parts.next() != Some(coin) {
                    return;
                }
                let (t, on) = (number(parts.next()), parts.next());
                if let (Some(t), Some(on)) = (t, on) {
                    self.follow(t, on == "1");
                }
            }
            "T" | "L" | "X" => {
                let this = parts.next() == Some(coin);
                if let Some(t) = number(parts.next()) {
                    self.alive(t);
                    if this {
                        self.first(t);
                    }
                }
            }
            _ => {}
        }
    }

    /// `live_until`: now, while the desk records; the last sign of life otherwise.
    fn finish(mut self, live_until: Option<u64>) -> Coverage {
        if let Some(since) = self.open_since.take() {
            let end = live_until.unwrap_or(self.alive_ms).max(since);
            self.intervals.push((since, end));
        }
        Coverage {
            intervals: self.intervals,
            first_ms: self.first_ms,
        }
    }
}

/// The trades of `coin` recorded between `from_ms` and `to_ms`, at most `limit` (the newest are
/// kept when there are more), with the market's coverage. `live_until`: now while the desk records.
pub fn read_trades(
    dir: &Path,
    coin: &str,
    from_ms: u64,
    to_ms: u64,
    limit: usize,
    live_until: Option<u64>,
) -> std::io::Result<TradesRead> {
    let limit = limit.clamp(1, MAX_TRADES);
    let mut trades: VecDeque<(u64, f64, f64, &'static str)> = VecDeque::new();
    let mut truncated = false;
    let kinds = index::Kinds {
        trades: true,
        ..index::Kinds::default()
    };
    let (walk, dropped) = index::scan(dir, coin, from_ms, to_ms, kinds, false, |line| {
        let mut parts = line.split(' ');
        match parts.next() {
            Some("T") if parts.next() == Some(coin) => {
                let fields: Vec<&str> = parts.collect();
                let [t, px, sz, side, ..] = fields.as_slice() else {
                    return;
                };
                let (Ok(t), Ok(px), Ok(sz)) = (t.parse::<u64>(), px.parse(), sz.parse()) else {
                    return;
                };
                if t < from_ms || t > to_ms {
                    return;
                }
                if trades.len() >= limit {
                    trades.pop_front();
                    truncated = true;
                }
                trades.push_back((t, px, sz, if *side == "B" { "B" } else { "A" }));
            }
            _ => {}
        }
    })?;
    let mut trades: Vec<_> = trades.into();
    // a resubscription can bring a print older than the last one recorded
    trades.sort_by_key(|t| t.0);
    Ok(TradesRead {
        coin: coin.to_string(),
        from_ms,
        to_ms,
        trades,
        coverage: walk.finish(live_until),
        dropped,
        truncated,
    })
}

/// The books of `coin` recorded between `from_ms` and `to_ms`, one per `step_ms` at most (the
/// first of each step), at most `limit` (the newest kept).
pub fn read_books(
    dir: &Path,
    coin: &str,
    from_ms: u64,
    to_ms: u64,
    step_ms: u64,
    limit: usize,
    live_until: Option<u64>,
) -> std::io::Result<BooksRead> {
    let limit = limit.clamp(1, MAX_BOOKS);
    let step_ms = step_ms.max(BOOK_EVERY_MS);
    let mut books: VecDeque<BookRead> = VecDeque::new();
    let mut truncated = false;
    let mut last_step: Option<u64> = None;
    let kinds = index::Kinds {
        books: true,
        ..index::Kinds::default()
    };
    let (walk, _) = index::scan(dir, coin, from_ms, to_ms, kinds, false, |line| {
        let mut parts = line.split(' ');
        if parts.next() != Some("L") || parts.next() != Some(coin) {
            return;
        }
        let (Some(Ok(t)), Some(bids), Some(asks)) = (
            parts.next().map(str::parse::<u64>),
            parts.next(),
            parts.next(),
        ) else {
            return;
        };
        if t < from_ms || t > to_ms {
            return;
        }
        let step = t / step_ms;
        if last_step == Some(step) {
            return;
        }
        last_step = Some(step);
        if books.len() >= limit {
            books.pop_front();
            truncated = true;
        }
        books.push_back(BookRead {
            t_ms: t,
            bids: parse_side(bids),
            asks: parse_side(asks),
        });
    })?;
    Ok(BooksRead {
        coin: coin.to_string(),
        from_ms,
        to_ms,
        step_ms,
        books: books.into(),
        coverage: walk.finish(live_until),
        truncated,
    })
}

/// Bars of one flow read at most.
pub const MAX_BARS: usize = 5_000;

/// Buy and sell size by price bucket.
type Levels = BTreeMap<i64, (f64, f64)>;

/// The aggressive buying and selling of one bar, in coins and in USD, and by price level.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct FlowBar {
    /// the bar's open time
    pub t_ms: u64,
    pub buy: f64,
    pub sell: f64,
    pub buy_usd: f64,
    pub sell_usd: f64,
    pub trades: u64,
    /// `[level, buy, sell]`, the level the lower edge of its price bucket (empty without buckets)
    pub levels: Vec<(f64, f64, f64)>,
}

/// The recorded trade flow of a market in bars: what the chart's delta (CVD), footprint and
/// volume profile are drawn from.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FlowRead {
    pub coin: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub interval_ms: u64,
    /// the price bucket of the levels (0: no levels)
    pub bucket: f64,
    pub bars: Vec<FlowBar>,
    /// the whole range by level: `[level, buy, sell]`, lowest first
    pub profile: Vec<(f64, f64, f64)>,
    pub coverage: Coverage,
    pub dropped: u64,
    pub truncated: bool,
}

/// The trade flow of `coin` between `from_ms` and `to_ms` in bars of `interval_ms`, and by
/// `bucket` of price when it is above zero.
pub fn read_flow(
    dir: &Path,
    coin: &str,
    from_ms: u64,
    to_ms: u64,
    interval_ms: u64,
    bucket: f64,
    live_until: Option<u64>,
) -> std::io::Result<FlowRead> {
    let interval_ms = interval_ms.max(1_000);
    let bucket = if bucket.is_finite() && bucket > 0.0 {
        bucket
    } else {
        0.0
    };
    let mut bars: BTreeMap<u64, (FlowBar, Levels)> = BTreeMap::new();
    let mut profile: Levels = BTreeMap::new();
    let mut truncated = false;
    let kinds = index::Kinds {
        trades: true,
        ..index::Kinds::default()
    };
    let (walk, dropped) = index::scan(dir, coin, from_ms, to_ms, kinds, false, |line| {
        let mut parts = line.split(' ');
        match parts.next() {
            Some("T") if parts.next() == Some(coin) => {
                let fields: Vec<&str> = parts.collect();
                let [t, px, sz, side, ..] = fields.as_slice() else {
                    return;
                };
                let (Ok(t), Ok(px), Ok(sz)) =
                    (t.parse::<u64>(), px.parse::<f64>(), sz.parse::<f64>())
                else {
                    return;
                };
                if t < from_ms || t > to_ms {
                    return;
                }
                let open = t / interval_ms * interval_ms;
                if !bars.contains_key(&open) && bars.len() >= MAX_BARS {
                    truncated = true;
                    return;
                }
                let (bar, levels) = bars.entry(open).or_insert_with(|| {
                    (
                        FlowBar {
                            t_ms: open,
                            ..FlowBar::default()
                        },
                        BTreeMap::new(),
                    )
                });
                let buy = *side == "B";
                bar.trades += 1;
                if buy {
                    bar.buy += sz;
                    bar.buy_usd += sz * px;
                } else {
                    bar.sell += sz;
                    bar.sell_usd += sz * px;
                }
                if bucket > 0.0 {
                    let key = (px / bucket + 1e-9).floor() as i64;
                    for map in [&mut *levels, &mut profile] {
                        let level = map.entry(key).or_default();
                        if buy {
                            level.0 += sz;
                        } else {
                            level.1 += sz;
                        }
                    }
                }
            }
            _ => {}
        }
    })?;
    let level = |key: i64| (key as f64 * bucket * 1e9).round() / 1e9;
    let bars = bars
        .into_values()
        .map(|(mut bar, levels)| {
            bar.levels = levels
                .into_iter()
                .map(|(key, (buy, sell))| (level(key), buy, sell))
                .collect();
            bar
        })
        .collect();
    Ok(FlowRead {
        coin: coin.to_string(),
        from_ms,
        to_ms,
        interval_ms,
        bucket,
        bars,
        profile: profile
            .into_iter()
            .map(|(key, (buy, sell))| (level(key), buy, sell))
            .collect(),
        coverage: walk.finish(live_until),
        dropped,
        truncated,
    })
}

/// The market context recorded in one bar: the last sample of the bar.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct ContextBar {
    /// the bar's open time
    pub t_ms: u64,
    pub oi: f64,
    pub mark: f64,
    pub oracle: f64,
    pub funding: f64,
}

/// The recorded context of a market in bars (open interest, mark, oracle, funding).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ContextRead {
    pub coin: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub interval_ms: u64,
    pub bars: Vec<ContextBar>,
    pub coverage: Coverage,
    pub truncated: bool,
}

/// The context of `coin` between `from_ms` and `to_ms`, one sample per bar of `interval_ms` (the
/// last one inside the bar).
pub fn read_context(
    dir: &Path,
    coin: &str,
    from_ms: u64,
    to_ms: u64,
    interval_ms: u64,
    live_until: Option<u64>,
) -> std::io::Result<ContextRead> {
    let interval_ms = interval_ms.max(1_000);
    let mut bars: BTreeMap<u64, ContextBar> = BTreeMap::new();
    let mut truncated = false;
    let kinds = index::Kinds {
        context: true,
        ..index::Kinds::default()
    };
    let (walk, _) = index::scan(dir, coin, from_ms, to_ms, kinds, false, |line| {
        let mut parts = line.split(' ');
        if parts.next() != Some("X") || parts.next() != Some(coin) {
            return;
        }
        let fields: Vec<&str> = parts.collect();
        let [t, oi, mark, oracle, funding, ..] = fields.as_slice() else {
            return;
        };
        let (Ok(t), Ok(oi), Ok(mark), Ok(oracle), Ok(funding)) = (
            t.parse::<u64>(),
            oi.parse::<f64>(),
            mark.parse::<f64>(),
            oracle.parse::<f64>(),
            funding.parse::<f64>(),
        ) else {
            return;
        };
        if t < from_ms || t > to_ms {
            return;
        }
        let open = t / interval_ms * interval_ms;
        if !bars.contains_key(&open) && bars.len() >= MAX_BARS {
            truncated = true;
            return;
        }
        let bar = ContextBar {
            t_ms: open,
            oi,
            mark,
            oracle,
            funding,
        };
        bars.insert(open, bar);
    })?;
    Ok(ContextRead {
        coin: coin.to_string(),
        from_ms,
        to_ms,
        interval_ms,
        bars: bars.into_values().collect(),
        coverage: walk.finish(live_until),
        truncated,
    })
}

/// Open interest that changed at a price level, by what changed it (coins).
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct OiLevel {
    /// the level's lower edge
    pub level: f64,
    pub new_longs: f64,
    pub new_shorts: f64,
    pub longs_closing: f64,
    pub shorts_closing: f64,
    /// everything traded at the level in the intervals read
    pub volume: f64,
}

/// The open interest profile of a range: where open interest was added or taken out, and on
/// which side.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OiProfileRead {
    pub coin: String,
    pub from_ms: u64,
    pub to_ms: u64,
    pub bucket: f64,
    pub levels: Vec<OiLevel>,
    /// the whole range: `level` is 0
    pub totals: OiLevel,
    /// intervals between two open interest samples that were read
    pub intervals: u64,
    /// open interest that changed in an interval without a trade, and so has no price
    pub unplaced_oi: f64,
    /// intervals longer than [`OI_GAP_MS`] (the recording stopped in them): not read
    pub skipped: u64,
    pub coverage: Coverage,
    pub truncated: bool,
}

/// Two open interest samples further apart than this are not one interval: the recording or the
/// feed stopped between them.
pub const OI_GAP_MS: u64 = 20_000;
const OI_LEVELS_MAX: usize = 2_000;

/// What a change of open interest in an interval was, from its sign and the side that traded
/// more aggressively.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OiChange {
    NewLongs,
    NewShorts,
    LongsClosing,
    ShortsClosing,
    Flat,
}

impl OiChange {
    fn of(change: f64, more_buying: bool) -> OiChange {
        if change == 0.0 || !change.is_finite() {
            OiChange::Flat
        } else if change > 0.0 {
            if more_buying {
                OiChange::NewLongs
            } else {
                OiChange::NewShorts
            }
        } else if more_buying {
            OiChange::ShortsClosing
        } else {
            OiChange::LongsClosing
        }
    }

    fn add(self, level: &mut OiLevel, amount: f64) {
        match self {
            OiChange::NewLongs => level.new_longs += amount,
            OiChange::NewShorts => level.new_shorts += amount,
            OiChange::LongsClosing => level.longs_closing += amount,
            OiChange::ShortsClosing => level.shorts_closing += amount,
            OiChange::Flat => {}
        }
    }
}

/// The open interest profile of `coin` between `from_ms` and `to_ms`, by `bucket` of price. The
/// recording holds the open interest every 5 s (`X` lines) and every trade: in each interval
/// between two samples, a rise of open interest with more aggressive buying than selling is new
/// longs (more selling: new shorts), a fall with more buying is shorts closing (more selling:
/// longs closing). The change is put on the interval's price levels in proportion to the
/// volume traded at each.
pub fn read_oi_profile(
    dir: &Path,
    coin: &str,
    from_ms: u64,
    to_ms: u64,
    bucket: f64,
    live_until: Option<u64>,
) -> std::io::Result<OiProfileRead> {
    let bucket = if bucket.is_finite() && bucket > 0.0 {
        bucket
    } else {
        1.0
    };
    let mut profile: BTreeMap<i64, OiLevel> = BTreeMap::new();
    let mut totals = OiLevel::default();
    // the interval being read: its trades by level (buy, sell) and the sample it started at
    let mut pending: Levels = BTreeMap::new();
    let mut last: Option<(u64, f64)> = None;
    let (mut intervals, mut skipped, mut unplaced) = (0u64, 0u64, 0.0f64);
    let mut truncated = false;
    // the trades and the context samples of the range, and the sample just before it
    let kinds = index::Kinds {
        trades: true,
        context: true,
        ..index::Kinds::default()
    };
    let (walk, _) = index::scan(dir, coin, from_ms, to_ms, kinds, true, |line| {
        let mut parts = line.split(' ');
        let kind = parts.next();
        if parts.next() != Some(coin) {
            return;
        }
        let fields: Vec<&str> = parts.collect();
        match kind {
            Some("T") => {
                let [t, px, sz, side, ..] = fields.as_slice() else {
                    return;
                };
                let (Ok(t), Ok(px), Ok(sz)) =
                    (t.parse::<u64>(), px.parse::<f64>(), sz.parse::<f64>())
                else {
                    return;
                };
                if t < from_ms || t > to_ms || last.is_none() {
                    return;
                }
                let key = (px / bucket + 1e-9).floor() as i64;
                let level = pending.entry(key).or_default();
                if *side == "B" {
                    level.0 += sz;
                } else {
                    level.1 += sz;
                }
            }
            Some("X") => {
                let [t, oi, ..] = fields.as_slice() else {
                    return;
                };
                let (Ok(t), Ok(oi)) = (t.parse::<u64>(), oi.parse::<f64>()) else {
                    return;
                };
                if !oi.is_finite() || t > to_ms {
                    return;
                }
                if t < from_ms {
                    last = Some((t, oi));
                    pending.clear();
                    return;
                }
                if let Some((then, before)) = last {
                    if t.saturating_sub(then) > OI_GAP_MS {
                        skipped += 1;
                    } else {
                        intervals += 1;
                        let change = oi - before;
                        let (buy, sell) = pending
                            .values()
                            .fold((0.0, 0.0), |acc, (b, s)| (acc.0 + b, acc.1 + s));
                        let volume = buy + sell;
                        let side = OiChange::of(change, buy >= sell);
                        if volume <= 0.0 {
                            unplaced += change.abs();
                        } else {
                            for (key, (b, s)) in &pending {
                                if !profile.contains_key(key) && profile.len() >= OI_LEVELS_MAX {
                                    truncated = true;
                                    continue;
                                }
                                let traded = b + s;
                                let part = change.abs() * traded / volume;
                                for at in [profile.entry(*key).or_default(), &mut totals] {
                                    at.volume += traded;
                                    side.add(at, part);
                                }
                            }
                        }
                    }
                }
                last = Some((t, oi));
                pending.clear();
            }
            _ => {}
        }
    })?;
    let levels = profile
        .into_iter()
        .map(|(key, mut l)| {
            l.level = (key as f64 * bucket * 1e9).round() / 1e9;
            l
        })
        .collect();
    Ok(OiProfileRead {
        coin: coin.to_string(),
        from_ms,
        to_ms,
        bucket,
        levels,
        totals,
        intervals,
        unplaced_oi: unplaced,
        skipped,
        coverage: walk.finish(live_until),
        truncated,
    })
}

/// The markets the recording holds trades of, with how many: from the summaries of its segments,
/// not from its lines.
pub fn recorded_markets(dir: &Path) -> std::io::Result<BTreeMap<String, u64>> {
    Ok(index::trade_counts(dir))
}

#[cfg(test)]
#[path = "recorder_tests.rs"]
mod tests;

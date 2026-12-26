// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a recording folder tells without reading its lines: a small summary of every segment.
//!
//! The ring can be many gigabytes. A question about one market over one stretch of time (a chart's
//! flow, a heatmap, the volume profile, a Bar Replay's trades) must not read all of it, and neither
//! must the status of the recording. So every segment has a summary of its own: what markets it
//! holds lines of, from when to when, the lines that say who was covered (session starts,
//! connection changes, a market followed or dropped), the largest time of the lines in between,
//! and the records the queue dropped. A summary is made while the segment is written and kept in a
//! small `.idx` file next to it (a segment without one, or whose size is not the one the summary
//! was made for, is read once and summarised in memory; a reader that finds a closed segment
//! without a summary writes it, so an old folder is indexed by being read).
//!
//! A reader walks the summaries to answer "when was this market covered" (the same state machine
//! as walking the lines, see `CoverageWalk`) and opens only the segments that can hold lines of the
//! market within the range asked for.

use super::{segments_in, CoverageWalk, EXTENSION, FLUSH_MS, HEADER, SEGMENT_BYTES};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// The extension of a summary file: `rec-<start>-<seq>.idx` beside `rec-<start>-<seq>.rec`.
pub const INDEX_EXTENSION: &str = "idx";
const INDEX_VERSION: u32 = 1;
/// The summaries kept in memory per recording folder are of the segments that exist: a folder
/// this process stopped reading is forgotten after this many others.
const CACHED_FOLDERS: usize = 8;

/// The lines of one kind a segment holds for a market: how many, and the earliest and latest
/// time among them that could be read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Span {
    pub n: u64,
    pub lo: u64,
    pub hi: u64,
}

impl Default for Span {
    fn default() -> Self {
        Span {
            n: 0,
            lo: u64::MAX,
            hi: 0,
        }
    }
}

impl Span {
    fn add(&mut self, t: Option<u64>) {
        self.n += 1;
        if let Some(t) = t {
            self.lo = self.lo.min(t);
            self.hi = self.hi.max(t);
        }
    }

    /// A line of this span can lie in `[from, to]`.
    pub fn overlaps(&self, from: u64, to: u64) -> bool {
        self.n > 0 && self.lo <= to && self.hi >= from
    }
}

/// What a segment holds for one market.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CoinSpan {
    pub trades: Span,
    pub books: Span,
    pub context: Span,
    /// the time of the first trade, book or context line of the market in the segment
    pub first: u64,
}

/// A line that changes who is covered, or the largest time of the lines between two of them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "e")]
pub enum Event {
    /// `S`: the desk started recording (a new session)
    #[serde(rename = "S")]
    Session { t: u64 },
    /// `C`: the market data connection went down or came back
    #[serde(rename = "C")]
    Connection { t: u64, up: bool },
    /// `F`: the desk started or stopped following a market
    #[serde(rename = "F")]
    Follow { coin: String, t: u64, on: bool },
    /// the largest time of the heartbeat, trade, book and context lines since the last event
    #[serde(rename = "A")]
    Alive { t: u64 },
}

/// The summary of one segment.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SegSummary {
    pub v: u32,
    /// the size of the segment this was made for
    pub bytes: u64,
    pub coins: BTreeMap<String, CoinSpan>,
    pub events: Vec<Event>,
    /// `D` lines: when, and how many records
    pub dropped: Vec<(u64, u64)>,
    /// the largest time of the lines since the last event (not yet an `Alive` event)
    #[serde(skip)]
    run: u64,
}

fn number(text: Option<&str>) -> Option<u64> {
    text.and_then(|s| s.parse::<u64>().ok())
}

impl SegSummary {
    pub fn new() -> SegSummary {
        SegSummary {
            v: INDEX_VERSION,
            ..SegSummary::default()
        }
    }

    fn flush_run(&mut self) {
        if self.run > 0 {
            self.events.push(Event::Alive { t: self.run });
            self.run = 0;
        }
    }

    /// One line of the segment, with the rules `CoverageWalk::line` reads the same line by.
    pub fn note(&mut self, line: &str) {
        let mut parts = line.split(' ');
        match parts.next().unwrap_or_default() {
            "S" => {
                if let Some(t) = number(parts.next()) {
                    self.flush_run();
                    self.events.push(Event::Session { t });
                }
            }
            "R" | "H" => {
                if let Some(t) = number(parts.next()) {
                    self.run = self.run.max(t);
                }
            }
            "C" => {
                let (t, up) = (number(parts.next()), parts.next());
                if let (Some(t), Some(up)) = (t, up) {
                    self.flush_run();
                    self.events.push(Event::Connection { t, up: up == "1" });
                }
            }
            "F" => {
                let coin = parts.next();
                let (t, on) = (number(parts.next()), parts.next());
                if let (Some(coin), Some(t), Some(on)) = (coin, t, on) {
                    self.flush_run();
                    self.events.push(Event::Follow {
                        coin: coin.to_string(),
                        t,
                        on: on == "1",
                    });
                }
            }
            kind @ ("T" | "L" | "X") => {
                let Some(coin) = parts.next() else { return };
                let t = number(parts.next());
                if let Some(t) = t {
                    self.run = self.run.max(t);
                }
                let known = self.coins.contains_key(coin);
                let span = self.coins.entry(coin.to_string()).or_default();
                if !known {
                    span.first = t.unwrap_or(0);
                }
                match kind {
                    "T" => span.trades.add(t),
                    "L" => span.books.add(t),
                    _ => span.context.add(t),
                }
            }
            "D" => {
                if let (Some(t), Some(count)) = (number(parts.next()), number(parts.next())) {
                    self.dropped.push((t, count));
                }
            }
            _ => {}
        }
    }

    /// The summary as it can be kept: the pending run of times is an event of its own.
    pub fn sealed(&self) -> SegSummary {
        let mut sealed = self.clone();
        sealed.flush_run();
        sealed
    }

    /// Records dropped within `[from, to]` (a `D` line is written a little after the drops).
    pub fn dropped_in(&self, from_ms: u64, to_ms: u64) -> u64 {
        self.dropped
            .iter()
            .filter(|(t, _)| *t >= from_ms && *t <= to_ms.saturating_add(FLUSH_MS * 4))
            .map(|(_, count)| count)
            .sum()
    }

    /// Replays the segment's events for `coin` on a coverage walk: the same as walking its lines.
    pub fn replay(&self, coin: &str, walk: &mut CoverageWalk) {
        for event in &self.events {
            match event {
                Event::Session { t } => walk.session(*t),
                Event::Alive { t } => walk.alive(*t),
                Event::Connection { t, up } => walk.connection(*t, *up),
                Event::Follow { coin: c, t, on } => {
                    if c == coin {
                        walk.follow(*t, *on);
                    }
                }
            }
        }
        if let Some(span) = self.coins.get(coin) {
            walk.first(span.first);
        }
    }

    /// This segment can hold lines the read wants of `coin` within `[from, to]`.
    pub fn wanted(&self, coin: &str, from_ms: u64, to_ms: u64, kinds: Kinds) -> bool {
        let Some(span) = self.coins.get(coin) else {
            return false;
        };
        (kinds.trades && span.trades.overlaps(from_ms, to_ms))
            || (kinds.books && span.books.overlaps(from_ms, to_ms))
            || (kinds.context && span.context.overlaps(from_ms, to_ms))
    }
}

/// The kinds of line a read looks at.
#[derive(Debug, Clone, Copy, Default)]
pub struct Kinds {
    pub trades: bool,
    pub books: bool,
    pub context: bool,
}

/// A segment of a folder, with its summary (none for a segment of another format, which is read
/// around).
pub struct Seg {
    pub path: PathBuf,
    pub summary: Option<Arc<SegSummary>>,
}

fn sidecar(path: &Path) -> PathBuf {
    path.with_extension(INDEX_EXTENSION)
}

/// Reads the segment once and summarises it; `None` for one that is not this format.
pub fn scan_segment(path: &Path) -> Option<SegSummary> {
    let file = File::open(path).ok()?;
    let bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut lines = BufReader::new(file).lines();
    match lines.next() {
        Some(Ok(header)) if header == HEADER => {}
        _ => return None,
    }
    let mut summary = SegSummary::new();
    for line in lines {
        let Ok(line) = line else { break };
        summary.note(&line);
    }
    let mut sealed = summary.sealed();
    sealed.bytes = bytes;
    Some(sealed)
}

/// Writes the summary of a closed segment beside it; best effort (a read still works without).
pub fn write_sidecar(path: &Path, summary: &SegSummary) {
    let Ok(text) = serde_json::to_string(summary) else {
        return;
    };
    let target = sidecar(path);
    let temp = target.with_extension("idx.tmp");
    if fs::write(&temp, text).is_ok() && fs::rename(&temp, &target).is_err() {
        let _ = fs::remove_file(&temp);
    }
}

/// The summary kept beside a segment, if it is the one for the segment's size now.
fn read_sidecar(path: &Path, size: u64) -> Option<SegSummary> {
    let text = fs::read_to_string(sidecar(path)).ok()?;
    let summary: SegSummary = serde_json::from_str(&text).ok()?;
    (summary.v == INDEX_VERSION && summary.bytes == size).then_some(summary)
}

/// Removes the summary of a segment that is gone, and the ones of segments that are no longer
/// there (a folder that was trimmed by an older KERF).
pub fn forget(path: &Path) {
    let _ = fs::remove_file(sidecar(path));
}

pub fn remove_orphans(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|x| x.to_str())
            .unwrap_or_default();
        let orphan = match ext {
            "tmp" => true,
            INDEX_EXTENSION => !path.with_extension(EXTENSION).exists(),
            _ => false,
        };
        if orphan
            && path
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("rec-"))
        {
            let _ = fs::remove_file(path);
        }
    }
}

/// `(file name, size)` -> summary, per folder.
type FolderCache = HashMap<String, (u64, Option<Arc<SegSummary>>)>;

static CACHE: Mutex<Vec<(PathBuf, FolderCache)>> = Mutex::new(Vec::new());

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The folder's segments, oldest first, each with its summary: from the memory of this process,
/// else from its `.idx` file, else by reading it once (a closed segment is then given its file).
/// The newest segment is the one the desk may be writing: it is read again whenever its size has
/// changed, and never given a file.
pub fn segments(dir: &Path) -> Vec<Seg> {
    let paths = segments_in(dir);
    let newest = paths.len().saturating_sub(1);
    let mut cache = lock(&CACHE);
    let at = match cache.iter().position(|(d, _)| d == dir) {
        Some(at) => at,
        None => {
            if cache.len() >= CACHED_FOLDERS {
                cache.remove(0);
            }
            cache.push((dir.to_path_buf(), FolderCache::new()));
            cache.len() - 1
        }
    };
    let folder = &mut cache[at].1;
    let mut seen: HashMap<String, (u64, Option<Arc<SegSummary>>)> =
        HashMap::with_capacity(paths.len());
    let mut found = Vec::with_capacity(paths.len());
    for (i, path) in paths.into_iter().enumerate() {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let summary = match folder.remove(&name) {
            Some((was, summary)) if was == size => summary,
            _ => {
                let kept = if i == newest {
                    None
                } else {
                    read_sidecar(&path, size)
                };
                match kept {
                    Some(summary) => Some(Arc::new(summary)),
                    None => {
                        let scanned = scan_segment(&path);
                        if i != newest {
                            if let Some(summary) = &scanned {
                                // a closed segment of a folder written before summaries existed: index it by reading it
                                if summary.bytes == size {
                                    write_sidecar(&path, summary);
                                }
                            }
                        }
                        scanned.map(Arc::new)
                    }
                }
            }
        };
        seen.insert(name, (size, summary.clone()));
        found.push(Seg { path, summary });
    }
    *folder = seen;
    found
}

#[cfg(test)]
thread_local! {
    /// Tests only: a read walks every line of every segment, as the recorder did before it had summaries.
    pub static FULL_WALK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Every line of every segment, driving the coverage line by line (what a read was before the
/// summaries): the reference the summaries are tested against.
#[cfg(test)]
fn full_scan(
    dir: &Path,
    coin: &str,
    from_ms: u64,
    to_ms: u64,
    mut visit: impl FnMut(&str),
) -> std::io::Result<(CoverageWalk, u64)> {
    let mut walk = CoverageWalk::default();
    let mut dropped = 0;
    for path in segments_in(dir) {
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let mut lines = BufReader::new(file).lines();
        match lines.next() {
            Some(Ok(header)) if header == HEADER => {}
            _ => continue,
        }
        for line in lines {
            let Ok(line) = line else { break };
            walk.line(coin, &line);
            if let Some(rest) = line.strip_prefix("D ") {
                let mut parts = rest.split(' ');
                if let (Some(t), Some(count)) = (number(parts.next()), number(parts.next())) {
                    if t >= from_ms && t <= to_ms.saturating_add(FLUSH_MS * 4) {
                        dropped += count;
                    }
                }
            }
            visit(&line);
        }
    }
    Ok((walk, dropped))
}

/// Walks the lines of `coin`'s segments that can hold what a read wants, oldest first, calling
/// `visit` with each line; returns the market's coverage walk and the records dropped in range.
/// `seed_context`: one more segment before the range (the latest that holds a context line of the
/// market) is read, so a read that needs the sample before its start has it.
pub fn scan(
    dir: &Path,
    coin: &str,
    from_ms: u64,
    to_ms: u64,
    kinds: Kinds,
    seed_context: bool,
    mut visit: impl FnMut(&str),
) -> std::io::Result<(CoverageWalk, u64)> {
    #[cfg(test)]
    if FULL_WALK.with(|full| full.get()) {
        return full_scan(dir, coin, from_ms, to_ms, visit);
    }
    let segs = segments(dir);
    let mut walk = CoverageWalk::default();
    let mut dropped = 0;
    let mut wanted: Vec<usize> = Vec::new();
    for (i, seg) in segs.iter().enumerate() {
        let Some(summary) = &seg.summary else {
            continue;
        };
        summary.replay(coin, &mut walk);
        dropped += summary.dropped_in(from_ms, to_ms);
        if summary.wanted(coin, from_ms, to_ms, kinds) {
            wanted.push(i);
        }
    }
    if seed_context {
        let first = wanted.first().copied().unwrap_or(segs.len());
        let seed = segs[..first].iter().rposition(|seg| {
            seg.summary
                .as_ref()
                .and_then(|s| s.coins.get(coin))
                .is_some_and(|span| span.context.n > 0)
        });
        if let Some(seed) = seed {
            wanted.insert(0, seed);
        }
    }
    for i in wanted {
        let Ok(file) = File::open(&segs[i].path) else {
            continue;
        };
        let mut lines = BufReader::new(file).lines();
        match lines.next() {
            Some(Ok(header)) if header == HEADER => {}
            _ => continue,
        }
        for line in lines {
            let Ok(line) = line else { break };
            visit(&line);
        }
    }
    Ok((walk, dropped))
}

/// The markets the folder holds trades of, with how many.
pub fn trade_counts(dir: &Path) -> BTreeMap<String, u64> {
    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    for seg in segments(dir) {
        let Some(summary) = seg.summary else {
            continue;
        };
        for (coin, span) in &summary.coins {
            if span.trades.n > 0 {
                *counts.entry(coin.clone()).or_default() += span.trades.n;
            }
        }
    }
    counts
}

/// Bytes a read of a segment may hold at most: the largest segment the ring makes.
pub const MAX_SEGMENT_BYTES: u64 = 16 * 1024 * 1024;

/// The segment size a ring of `ring_bytes` is cut into: a sixteenth of it, between the 4 MiB of
/// the 64 MiB ring and 16 MiB (a 20 GiB ring is about 1,300 segments, not 5,000).
pub fn segment_bytes_for(ring_bytes: u64) -> u64 {
    (ring_bytes / 16).clamp(SEGMENT_BYTES, MAX_SEGMENT_BYTES)
}

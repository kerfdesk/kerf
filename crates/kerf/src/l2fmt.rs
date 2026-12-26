// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The format of an L2 recording (`*.kl2`), version 1: every update of a market's order book, every
//! public trade and, when the reference feeds are on, the quotes of another venue, in one compact,
//! checkable file.
//!
//! ```text
//! file    = magic "KERFL2R\n"  version u16  header_len u32  header (JSON, UTF-8)  header_crc u32
//!           frame*
//! frame   = kind u8  compressed_len u32  raw_len u32  raw_crc u32  zstd frame (compressed_len bytes)
//!           kind 1: data, kind 2: the end of the recording (the zstd frame holds a JSON summary)
//! ```
//!
//! All integers are little-endian. The header names the market, the network, the time it started,
//! the price and size decimals the numbers below are counted in, the levels a book holds at most,
//! and what the file may contain. A data frame holds the records of about a second (or 64 KiB)
//! and can be read on its own: its first book is a whole one, and every later number is a
//! difference to an earlier one of the same frame. Each frame is compressed with the Zstandard
//! encoder of this program (`zstd::compress`) and carries the CRC-32 of its raw bytes. A file that
//! stops in the middle of a frame, or whose frame does not check, is read up to the last whole
//! frame before it, and says so; a file without its end frame says it was not finished.
//!
//! The raw bytes of a data frame are `base_ms` (a varint) and then records until the end; every
//! record is a tag byte and:
//!
//! ```text
//! 1  book, whole    dt  n_bids [price size]*  n_asks [price size]*
//! 2  book, changes  dt  n_bids [price size]*  n_asks [price size]*   (size 0 removes a level)
//! 3  trade          dt  buyer_aggressor(0|1)  price  size  trade_id
//! 4  reference      dt  source  bid  ask-bid
//! 5  connection     dt  up(0|1)
//! 6  dropped        dt  count     (records the recorder could not keep before this point)
//! ```
//!
//! `dt` is the signed difference to the time of the record before (the first: to `base_ms`). A
//! price is a signed difference to the price before it in the record (the first of a whole book:
//! to 0; of changes: to the best price of that side before; of a trade: to the last trade of the
//! frame, or the best bid), a size a count of lots, a price a count of price steps. The steps and
//! lots are `10^-px_decimals` and `10^-sz_decimals`. A book of changes is applied to the book
//! before it and cut to the header's `levels` a side, so a level that fell out of the window is
//! not listed as removed.

use hl_core::book::Level;
use hl_engines::l2sim::{units_of, Event};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;

pub const MAGIC: [u8; 8] = *b"KERFL2R\n";
/// The version of the format this program writes and reads.
pub const VERSION: u16 = 1;
pub const FORMAT_NAME: &str = "kerf-l2rec";
/// Levels a side of a recorded book holds at most.
pub const MAX_LEVELS: usize = 32;
/// A data frame is closed at about this much raw data ...
pub const FRAME_BYTES: usize = 64 * 1024;
/// ... or this old.
pub const FRAME_MS: u64 = 1_000;
/// The extension of a recording.
pub const EXTENSION: &str = "kl2";
const MAX_HEADER: usize = 64 * 1024;
/// What one frame may unpack to (a larger one is corruption, not data).
const MAX_RAW: usize = 8 * 1024 * 1024;
const FRAME_DATA: u8 = 1;
const FRAME_END: u8 = 2;
const FRAME_HEAD: usize = 13;

const T_KEY: u8 = 1;
const T_DELTA: u8 = 2;
const T_TRADE: u8 = 3;
const T_REF: u8 = 4;
const T_CONN: u8 = 5;
const T_DROP: u8 = 6;

/// The header of a recording: what it is of and how to read its numbers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Header {
    pub format: String,
    pub schema_version: u32,
    /// the program that wrote it
    pub app: String,
    pub market: String,
    pub network: String,
    /// `desk` (the Record L2 button) or `cli` (`kerf record`)
    pub source: String,
    pub start_ms: u64,
    pub asset_id: u32,
    pub px_decimals: u32,
    pub sz_decimals: u32,
    /// the smallest price step and the lot, as text
    pub tick_size: String,
    pub lot_size: String,
    pub levels: u32,
    pub spot: bool,
    pub growth_mode: bool,
    /// the exchange's rates for the market, fractions of the notional (a rebate is negative)
    pub maker_fee: f64,
    pub taker_fee: f64,
    /// what the file may hold: `book`, `trades`, `reference:binance`
    pub streams: Vec<String>,
    /// the limits the recording was made under
    pub max_bytes: u64,
    pub max_minutes: u64,
}

impl Default for Header {
    fn default() -> Self {
        Header {
            format: FORMAT_NAME.into(),
            schema_version: u32::from(VERSION),
            app: String::new(),
            market: String::new(),
            network: String::new(),
            source: String::new(),
            start_ms: 0,
            asset_id: 0,
            px_decimals: 0,
            sz_decimals: 0,
            tick_size: String::new(),
            lot_size: String::new(),
            levels: 20,
            spot: false,
            growth_mode: false,
            maker_fee: 0.00015,
            taker_fee: 0.00045,
            streams: Vec::new(),
            max_bytes: 0,
            max_minutes: 0,
        }
    }
}

impl Header {
    /// A decimal as text, as the header gives the tick and the lot.
    pub fn step_text(decimals: u32) -> String {
        Decimal::new(1, decimals.min(28)).to_string()
    }
}

/// What the end of a recording says about it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Summary {
    pub frames: u32,
    pub books: u64,
    pub trades: u64,
    pub reference: u64,
    pub gaps: u64,
    /// records the recorder could not keep (queue full, or a number the format cannot hold)
    pub dropped: u64,
    pub first_ms: u64,
    pub last_ms: u64,
    /// why it ended: `finished`, `stopped`, `duration`, `size`, `error: ...`
    pub reason: String,
}

impl Summary {
    pub fn add(&mut self, other: &FrameStats) {
        self.frames += 1;
        self.books += other.books;
        self.trades += other.trades;
        self.reference += other.reference;
        self.gaps += other.gaps;
        self.dropped += other.dropped;
        if self.first_ms == 0 || (other.first_ms > 0 && other.first_ms < self.first_ms) {
            self.first_ms = other.first_ms;
        }
        self.last_ms = self.last_ms.max(other.last_ms);
    }
}

/// What one data frame holds, counted while it is made.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FrameStats {
    pub books: u64,
    pub trades: u64,
    pub reference: u64,
    pub gaps: u64,
    pub dropped: u64,
    pub first_ms: u64,
    pub last_ms: u64,
}

// ---- numbers ----

const fn crc_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
}

static CRC_TABLE: [u32; 256] = crc_table();

/// CRC-32 (the one of zip and PNG).
pub fn crc32(data: &[u8]) -> u32 {
    let mut c = !0u32;
    for byte in data {
        c = CRC_TABLE[((c ^ u32::from(*byte)) & 0xff) as usize] ^ (c >> 8);
    }
    !c
}

fn put_varint(buf: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        buf.push(v as u8 | 0x80);
        v >>= 7;
    }
    buf.push(v as u8);
}

fn put_signed(buf: &mut Vec<u8>, v: i64) {
    put_varint(buf, ((v << 1) ^ (v >> 63)) as u64);
}

struct Cursor<'a> {
    data: &'a [u8],
    at: usize,
}

impl Cursor<'_> {
    fn done(&self) -> bool {
        self.at >= self.data.len()
    }

    fn byte(&mut self) -> Result<u8, String> {
        let b = *self.data.get(self.at).ok_or("a record ends early")?;
        self.at += 1;
        Ok(b)
    }

    fn varint(&mut self) -> Result<u64, String> {
        let (mut value, mut shift) = (0u64, 0u32);
        loop {
            let b = self.byte()?;
            if shift >= 64 || (shift == 63 && b > 1) {
                return Err("a number that does not fit".into());
            }
            value |= u64::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                return Ok(value);
            }
            shift += 7;
        }
    }

    fn signed(&mut self) -> Result<i64, String> {
        let v = self.varint()?;
        Ok(((v >> 1) as i64) ^ -((v & 1) as i64))
    }
}

// ---- writing a frame ----

type Levels = [(i64, i64); MAX_LEVELS];

/// A side of the book the frame was last given.
#[derive(Clone, Copy)]
struct Side {
    n: usize,
    lv: Levels,
}

impl Side {
    const EMPTY: Side = Side {
        n: 0,
        lv: [(0, 0); MAX_LEVELS],
    };

    fn slice(&self) -> &[(i64, i64)] {
        &self.lv[..self.n]
    }
}

/// Builds the raw bytes of data frames: the producer's half of a recording. Cheap and free of
/// allocations while a frame grows (its buffer is reused until it is taken), so it can sit in the
/// desk's own thread; compressing and writing are the writer thread's.
pub struct FrameEncoder {
    px_decimals: u32,
    sz_decimals: u32,
    levels: usize,
    buf: Vec<u8>,
    started: bool,
    last_ms: u64,
    stats: FrameStats,
    prev: [Side; 2],
    have_book: bool,
    last_trade_px: Option<i64>,
    last_tid: u64,
    ref_prev: [(i64, i64); 4],
}

impl FrameEncoder {
    pub fn new(header: &Header) -> FrameEncoder {
        FrameEncoder {
            px_decimals: header.px_decimals,
            sz_decimals: header.sz_decimals,
            levels: (header.levels as usize).clamp(1, MAX_LEVELS),
            buf: Vec::with_capacity(FRAME_BYTES + 4096),
            started: false,
            last_ms: 0,
            stats: FrameStats::default(),
            prev: [Side::EMPTY; 2],
            have_book: false,
            last_trade_px: None,
            last_tid: 0,
            ref_prev: [(0, 0); 4],
        }
    }

    pub fn is_empty(&self) -> bool {
        !self.started
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    /// When the frame began (0 when it holds nothing).
    pub fn first_ms(&self) -> u64 {
        self.stats.first_ms
    }

    fn begin(&mut self, t_ms: u64) {
        if !self.started {
            self.started = true;
            self.buf.clear();
            put_varint(&mut self.buf, t_ms);
            self.last_ms = t_ms;
            self.stats.first_ms = t_ms;
        }
    }

    fn time(&mut self, t_ms: u64) {
        let dt = t_ms as i64 - self.last_ms as i64;
        put_signed(&mut self.buf, dt);
        self.last_ms = t_ms;
        self.stats.last_ms = self.stats.last_ms.max(t_ms);
    }

    fn side_of(&self, levels: &[Level]) -> Option<Side> {
        let mut side = Side::EMPTY;
        for level in levels {
            // a level with no size is not a level
            if level.sz.is_zero() {
                continue;
            }
            if side.n == self.levels {
                break;
            }
            let px = units_of(level.px, self.px_decimals)?;
            let sz = units_of(level.sz, self.sz_decimals)?;
            if px <= 0 || sz <= 0 {
                return None;
            }
            side.lv[side.n] = (px, sz);
            side.n += 1;
        }
        Some(side)
    }

    /// A book after an update. Nothing is written when it is the one before (an update that
    /// changed nothing the recording holds). `false`: the book has a price or a size the format
    /// cannot hold, and was counted as dropped.
    pub fn book(&mut self, t_ms: u64, bids: &[Level], asks: &[Level]) -> bool {
        let (Some(bids), Some(asks)) = (self.side_of(bids), self.side_of(asks)) else {
            self.dropped(t_ms, 1);
            return false;
        };
        let cur = [bids, asks];
        if !self.have_book {
            self.begin(t_ms);
            self.buf.push(T_KEY);
            self.time(t_ms);
            for side in &cur {
                put_varint(&mut self.buf, side.n as u64);
                let mut anchor = 0i64;
                for (px, sz) in side.slice() {
                    put_signed(&mut self.buf, px - anchor);
                    put_varint(&mut self.buf, *sz as u64);
                    anchor = *px;
                }
            }
        } else {
            let mut changes = [[(0i64, 0i64); 2 * MAX_LEVELS]; 2];
            let mut counts = [0usize; 2];
            for i in 0..2 {
                counts[i] = diff_side(
                    self.prev[i].slice(),
                    cur[i].slice(),
                    i == 0,
                    self.levels,
                    &mut changes[i],
                );
            }
            if counts == [0, 0] {
                return true;
            }
            self.begin(t_ms);
            self.buf.push(T_DELTA);
            self.time(t_ms);
            for i in 0..2 {
                put_varint(&mut self.buf, counts[i] as u64);
                let mut anchor = if self.prev[i].n > 0 {
                    self.prev[i].lv[0].0
                } else {
                    0
                };
                for (px, sz) in &changes[i][..counts[i]] {
                    put_signed(&mut self.buf, px - anchor);
                    put_varint(&mut self.buf, *sz as u64);
                    anchor = *px;
                }
            }
        }
        self.prev = cur;
        self.have_book = true;
        self.stats.books += 1;
        true
    }

    /// A public trade. `false`: a price or size the format cannot hold.
    pub fn trade(&mut self, t_ms: u64, px: Decimal, sz: Decimal, buy: bool, tid: u64) -> bool {
        let (Some(px), Some(sz)) = (
            units_of(px, self.px_decimals),
            units_of(sz, self.sz_decimals),
        ) else {
            self.dropped(t_ms, 1);
            return false;
        };
        if px <= 0 || sz <= 0 {
            self.dropped(t_ms, 1);
            return false;
        }
        self.begin(t_ms);
        self.buf.push(T_TRADE);
        self.time(t_ms);
        self.buf.push(u8::from(buy));
        let anchor = self.last_trade_px.unwrap_or_else(|| {
            if self.have_book && self.prev[0].n > 0 {
                self.prev[0].lv[0].0
            } else {
                0
            }
        });
        put_signed(&mut self.buf, px - anchor);
        put_varint(&mut self.buf, sz as u64);
        put_signed(&mut self.buf, tid.wrapping_sub(self.last_tid) as i64);
        self.last_trade_px = Some(px);
        self.last_tid = tid;
        self.stats.trades += 1;
        true
    }

    /// A quote of another venue (`source` 0: Binance), in the market's own units.
    pub fn reference(&mut self, t_ms: u64, source: u8, bid: f64, ask: f64) -> bool {
        let scale = 10f64.powi(self.px_decimals as i32);
        let (b, a) = ((bid * scale).round(), (ask * scale).round());
        if !(b.is_finite() && a.is_finite() && b > 0.0 && a > 0.0 && b < 9e15 && a < 9e15) {
            self.dropped(t_ms, 1);
            return false;
        }
        let slot = usize::from(source).min(self.ref_prev.len() - 1);
        let (b, a) = (b as i64, a as i64);
        if self.ref_prev[slot] == (b, a) {
            return true;
        }
        self.begin(t_ms);
        self.buf.push(T_REF);
        self.time(t_ms);
        self.buf.push(source);
        put_signed(&mut self.buf, b - self.ref_prev[slot].0);
        put_signed(&mut self.buf, a - b);
        self.ref_prev[slot] = (b, a);
        self.stats.reference += 1;
        true
    }

    /// The market data connection went down or came back.
    pub fn connection(&mut self, t_ms: u64, up: bool) {
        self.begin(t_ms);
        self.buf.push(T_CONN);
        self.time(t_ms);
        self.buf.push(u8::from(up));
        self.stats.gaps += u64::from(!up);
    }

    /// `count` records were lost before this point.
    pub fn dropped(&mut self, t_ms: u64, count: u64) {
        if count == 0 {
            return;
        }
        self.begin(t_ms);
        self.buf.push(T_DROP);
        self.time(t_ms);
        put_varint(&mut self.buf, count);
        self.stats.dropped += count;
    }

    /// The raw bytes of the frame and what it holds, or `None` when nothing was added. The next
    /// frame starts with a whole book, and nothing of this one is assumed in it.
    pub fn take(&mut self) -> Option<(Vec<u8>, FrameStats)> {
        if !self.started {
            return None;
        }
        let stats = std::mem::take(&mut self.stats);
        let raw = std::mem::replace(&mut self.buf, Vec::with_capacity(FRAME_BYTES + 4096));
        self.started = false;
        self.have_book = false;
        self.last_trade_px = None;
        self.last_tid = 0;
        self.ref_prev = [(0, 0); 4];
        Some((raw, stats))
    }
}

/// The changes that turn `prev` into `cur` (both best first), by price; a size of 0 removes the
/// level. A level of `prev` that `cur` no longer lists is removed explicitly unless the window
/// cuts it off anyway (`cap` levels are better than it). Answers how many changes were written.
fn diff_side(
    prev: &[(i64, i64)],
    cur: &[(i64, i64)],
    bids: bool,
    cap: usize,
    out: &mut [(i64, i64); 2 * MAX_LEVELS],
) -> usize {
    let better = |a: i64, b: i64| if bids { a > b } else { a < b };
    let (mut i, mut j, mut n) = (0, 0, 0);
    while i < prev.len() || j < cur.len() {
        if i < prev.len() && j < cur.len() && prev[i].0 == cur[j].0 {
            if prev[i].1 != cur[j].1 {
                out[n] = cur[j];
                n += 1;
            }
            i += 1;
            j += 1;
        } else if j < cur.len() && (i >= prev.len() || better(cur[j].0, prev[i].0)) {
            out[n] = cur[j];
            n += 1;
            j += 1;
        } else {
            if j < cap {
                out[n] = (prev[i].0, 0);
                n += 1;
            }
            i += 1;
        }
    }
    n
}

// ---- reading a frame ----

/// Applies changes to a side (best first) and cuts it to `cap` levels.
fn apply_changes(side: &mut Vec<(i64, i64)>, changes: &[(i64, i64)], bids: bool, cap: usize) {
    for &(px, sz) in changes {
        let at = side
            .iter()
            .position(|l| if bids { l.0 <= px } else { l.0 >= px });
        match at {
            Some(i) if side[i].0 == px => {
                if sz == 0 {
                    side.remove(i);
                } else {
                    side[i].1 = sz;
                }
            }
            Some(i) if sz > 0 => side.insert(i, (px, sz)),
            None if sz > 0 => side.push((px, sz)),
            _ => {}
        }
    }
    side.truncate(cap);
}

/// The events of one data frame's raw bytes, appended to `out` in the order they were recorded.
pub fn decode_frame(raw: &[u8], levels: usize, out: &mut Vec<Event>) -> Result<(), String> {
    let cap = levels.clamp(1, MAX_LEVELS);
    let mut cur = Cursor { data: raw, at: 0 };
    let base = cur.varint()?;
    let mut t = base;
    let mut book: Option<[Vec<(i64, i64)>; 2]> = None;
    let mut last_trade_px: Option<i64> = None;
    let mut last_tid = 0u64;
    let mut ref_prev = [(0i64, 0i64); 4];
    while !cur.done() {
        let tag = cur.byte()?;
        let dt = cur.signed()?;
        t = u64::try_from(t as i64 + dt).map_err(|_| "a time before the epoch")?;
        match tag {
            T_KEY | T_DELTA => {
                let key = tag == T_KEY;
                if !key && book.is_none() {
                    return Err("a book of changes before the whole book".into());
                }
                let mut next = if key {
                    [Vec::new(), Vec::new()]
                } else {
                    book.clone().unwrap_or_default()
                };
                for (i, side) in next.iter_mut().enumerate() {
                    let n = cur.varint()? as usize;
                    if n > 2 * MAX_LEVELS {
                        return Err("a book with too many levels".into());
                    }
                    let mut anchor = if key {
                        0
                    } else {
                        side.first().map_or(0, |l| l.0)
                    };
                    let mut list = Vec::with_capacity(n);
                    for _ in 0..n {
                        let px = anchor + cur.signed()?;
                        let sz = cur.varint()? as i64;
                        anchor = px;
                        list.push((px, sz));
                    }
                    if key {
                        *side = list;
                        side.truncate(cap);
                    } else {
                        apply_changes(side, &list, i == 0, cap);
                    }
                }
                out.push(Event::Book {
                    t_ms: t,
                    bids: next[0].clone(),
                    asks: next[1].clone(),
                });
                book = Some(next);
            }
            T_TRADE => {
                let buy = cur.byte()? == 1;
                let anchor = last_trade_px.unwrap_or_else(|| {
                    book.as_ref()
                        .and_then(|b| b[0].first().map(|l| l.0))
                        .unwrap_or(0)
                });
                let px = anchor + cur.signed()?;
                let sz = cur.varint()? as i64;
                let tid = last_tid.wrapping_add(cur.signed()? as u64);
                last_trade_px = Some(px);
                last_tid = tid;
                out.push(Event::Trade {
                    t_ms: t,
                    px,
                    sz,
                    buy,
                    tid,
                });
            }
            T_REF => {
                let source = cur.byte()?;
                let slot = usize::from(source).min(ref_prev.len() - 1);
                let bid = ref_prev[slot].0 + cur.signed()?;
                let ask = bid + cur.signed()?;
                ref_prev[slot] = (bid, ask);
                out.push(Event::Reference {
                    t_ms: t,
                    source,
                    bid,
                    ask,
                });
            }
            T_CONN => {
                let up = cur.byte()? == 1;
                out.push(Event::Gap { t_ms: t, up });
            }
            T_DROP => {
                let count = cur.varint()?;
                out.push(Event::Dropped { t_ms: t, count });
            }
            other => {
                return Err(format!(
                    "a record of kind {other} this version does not know"
                ))
            }
        }
    }
    Ok(())
}

// ---- the file ----

/// Writes a recording: the header, the frames, the end.
pub struct FileWriter {
    out: BufWriter<File>,
    bytes: u64,
    pub summary: Summary,
}

impl FileWriter {
    pub fn create(path: &Path, header: &Header) -> std::io::Result<FileWriter> {
        let json = serde_json::to_vec(header).map_err(std::io::Error::other)?;
        let mut out = BufWriter::new(File::create(path)?);
        out.write_all(&MAGIC)?;
        out.write_all(&VERSION.to_le_bytes())?;
        out.write_all(&(json.len() as u32).to_le_bytes())?;
        out.write_all(&json)?;
        out.write_all(&crc32(&json).to_le_bytes())?;
        out.flush()?;
        let bytes = (MAGIC.len() + 2 + 4 + json.len() + 4) as u64;
        Ok(FileWriter {
            out,
            bytes,
            summary: Summary::default(),
        })
    }

    fn frame(&mut self, kind: u8, raw: &[u8]) -> std::io::Result<()> {
        let packed = crate::zstd::compress(raw);
        self.out.write_all(&[kind])?;
        self.out.write_all(&(packed.len() as u32).to_le_bytes())?;
        self.out.write_all(&(raw.len() as u32).to_le_bytes())?;
        self.out.write_all(&crc32(raw).to_le_bytes())?;
        self.out.write_all(&packed)?;
        self.bytes += (FRAME_HEAD + packed.len()) as u64;
        Ok(())
    }

    /// One data frame; flushed, so a crash loses at most the frame after it.
    pub fn data(&mut self, raw: &[u8], stats: &FrameStats) -> std::io::Result<()> {
        self.frame(FRAME_DATA, raw)?;
        self.summary.add(stats);
        self.out.flush()
    }

    /// The bytes written so far.
    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// The end of the recording, with its summary.
    pub fn finish(mut self, reason: &str) -> std::io::Result<Summary> {
        self.summary.reason = reason.to_string();
        let json = serde_json::to_vec(&self.summary).map_err(std::io::Error::other)?;
        self.frame(FRAME_END, &json)?;
        self.out.flush()?;
        self.out.get_ref().sync_all().ok();
        Ok(self.summary)
    }
}

/// A recording opened for reading.
pub struct Reader {
    input: BufReader<File>,
    pub header: Header,
    len: u64,
    pos: u64,
    /// the end frame's summary, once the reader has come to it
    pub summary: Option<Summary>,
    /// why reading stopped before the end of the file, if it did
    pub damage: Option<String>,
    pub frames: u32,
}

impl Reader {
    pub fn open(path: &Path) -> Result<Reader, String> {
        let file = File::open(path).map_err(|e| format!("cannot open the recording: {e}"))?;
        let len = file
            .metadata()
            .map_err(|e| format!("cannot read the recording: {e}"))?
            .len();
        let mut input = BufReader::new(file);
        let mut head = [0u8; 14];
        input
            .read_exact(&mut head)
            .map_err(|_| "not a KERF L2 recording (too short)".to_string())?;
        if head[..8] != MAGIC {
            return Err("not a KERF L2 recording".into());
        }
        let version = u16::from_le_bytes([head[8], head[9]]);
        if version > VERSION {
            return Err(format!(
                "this recording was written in format {version}, a newer one than this KERF reads ({VERSION}): update KERF to open it"
            ));
        }
        if version == 0 {
            return Err("not a KERF L2 recording (format 0)".into());
        }
        let header_len = u32::from_le_bytes([head[10], head[11], head[12], head[13]]) as usize;
        if header_len > MAX_HEADER {
            return Err("the recording's header is damaged (too long)".into());
        }
        let mut json = vec![0u8; header_len];
        let mut crc = [0u8; 4];
        input
            .read_exact(&mut json)
            .and_then(|()| input.read_exact(&mut crc))
            .map_err(|_| "the recording is cut off inside its header".to_string())?;
        if u32::from_le_bytes(crc) != crc32(&json) {
            return Err("the recording's header is damaged (its checksum fails)".into());
        }
        let header: Header = serde_json::from_slice(&json)
            .map_err(|e| format!("the recording's header cannot be read: {e}"))?;
        if header.format != FORMAT_NAME {
            return Err("not a KERF L2 recording".into());
        }
        if header.schema_version > u32::from(VERSION) {
            return Err(format!(
                "this recording's schema is {}, a newer one than this KERF reads ({VERSION}): update KERF to open it",
                header.schema_version
            ));
        }
        if header.levels == 0
            || header.levels as usize > MAX_LEVELS
            || header.px_decimals > 18
            || header.sz_decimals > 18
        {
            return Err("the recording's header holds numbers this KERF cannot use".into());
        }
        let pos = (14 + header_len + 4) as u64;
        Ok(Reader {
            input,
            header,
            len,
            pos,
            summary: None,
            damage: None,
            frames: 0,
        })
    }

    /// How far into the file the reader is, 0 to 1.
    pub fn progress(&self) -> f64 {
        if self.len == 0 {
            1.0
        } else {
            (self.pos as f64 / self.len as f64).min(1.0)
        }
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The raw bytes of the next data frame; `None` at the end of the recording, at its end
    /// frame, or where the file is cut or damaged (`damage` then says what happened).
    pub fn next_frame(&mut self) -> Option<Vec<u8>> {
        if self.summary.is_some() || self.damage.is_some() {
            return None;
        }
        if self.pos >= self.len {
            self.damage = Some("the recording was not finished: it has no end".into());
            return None;
        }
        let mut head = [0u8; FRAME_HEAD];
        if self.input.read_exact(&mut head).is_err() {
            self.damage = Some(format!(
                "the recording is cut off after {} frames (inside a frame header)",
                self.frames
            ));
            return None;
        }
        let kind = head[0];
        let packed_len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as u64;
        let raw_len = u32::from_le_bytes([head[5], head[6], head[7], head[8]]) as usize;
        let crc = u32::from_le_bytes([head[9], head[10], head[11], head[12]]);
        if !(kind == FRAME_DATA || kind == FRAME_END) || raw_len > MAX_RAW {
            self.damage = Some(format!(
                "the recording is damaged after {} frames (a frame header that does not make sense)",
                self.frames
            ));
            return None;
        }
        if self.pos + FRAME_HEAD as u64 + packed_len > self.len {
            self.damage = Some(format!(
                "the recording is cut off after {} frames (inside a frame)",
                self.frames
            ));
            return None;
        }
        let mut packed = vec![0u8; packed_len as usize];
        if self.input.read_exact(&mut packed).is_err() {
            self.damage = Some(format!(
                "the recording is cut off after {} frames",
                self.frames
            ));
            return None;
        }
        let raw = match crate::zstd::decompress(&packed, MAX_RAW) {
            Ok(raw) if raw.len() == raw_len && crc32(&raw) == crc => raw,
            _ => {
                self.damage = Some(format!(
                    "the recording is damaged after {} frames (a frame that fails its checksum)",
                    self.frames
                ));
                return None;
            }
        };
        self.pos += FRAME_HEAD as u64 + packed_len;
        if kind == FRAME_END {
            match serde_json::from_slice::<Summary>(&raw) {
                Ok(summary) => self.summary = Some(summary),
                Err(_) => self.damage = Some("the recording's end is damaged".into()),
            }
            return None;
        }
        self.frames += 1;
        Some(raw)
    }
}

/// What a listing says about a recording.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Info {
    pub name: String,
    pub market: String,
    pub network: String,
    pub source: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub duration_ms: u64,
    pub bytes: u64,
    pub books: u64,
    pub trades: u64,
    pub reference: u64,
    pub gaps: u64,
    pub dropped: u64,
    /// the recording has its end frame and every frame checks
    pub complete: bool,
    /// what is wrong with it, if anything: a recording cut short is still read up to the cut
    pub problem: Option<String>,
    pub streams: Vec<String>,
    pub format_version: u32,
}

/// A recording's header, counts and soundness: the end frame's summary when it has one, else a
/// pass over its frames.
pub fn inspect(path: &Path) -> Result<Info, String> {
    let mut reader = Reader::open(path)?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let bytes = reader.len();
    let mut summary = Summary::default();
    let mut events = Vec::new();
    while let Some(raw) = reader.next_frame() {
        events.clear();
        let mut stats = FrameStats::default();
        match decode_frame(&raw, reader.header.levels as usize, &mut events) {
            Ok(()) => {
                for event in &events {
                    stats.last_ms = stats.last_ms.max(event.t_ms());
                    if stats.first_ms == 0 {
                        stats.first_ms = event.t_ms();
                    }
                    match event {
                        Event::Book { .. } => stats.books += 1,
                        Event::Trade { .. } => stats.trades += 1,
                        Event::Reference { .. } => stats.reference += 1,
                        Event::Gap { up, .. } => stats.gaps += u64::from(!up),
                        Event::Dropped { count, .. } => stats.dropped += count,
                        Event::Rest { .. } => {}
                    }
                }
                summary.add(&stats);
            }
            Err(error) => {
                reader.damage = Some(format!(
                    "the recording is damaged after {} frames ({error})",
                    summary.frames
                ));
                break;
            }
        }
    }
    let header = reader.header.clone();
    let problem = reader.damage.clone();
    // a recording that ended normally says its own totals; they and the pass agree
    let totals = reader.summary.clone().unwrap_or(summary);
    let end = totals.last_ms.max(header.start_ms);
    Ok(Info {
        name,
        market: header.market,
        network: header.network,
        source: header.source,
        start_ms: header.start_ms,
        end_ms: end,
        duration_ms: end.saturating_sub(header.start_ms),
        bytes,
        books: totals.books,
        trades: totals.trades,
        reference: totals.reference,
        gaps: totals.gaps,
        dropped: totals.dropped,
        complete: reader.summary.is_some() && problem.is_none(),
        problem,
        streams: header.streams,
        format_version: header.schema_version,
    })
}

/// The events of a recording as a tape for the replay: frame by frame, each frame ordered by the
/// exchange's time (a print before the book of the same millisecond: the book already shows what
/// the print did).
pub struct FileTape {
    reader: Reader,
    queue: std::collections::VecDeque<Event>,
    /// why the tape ended before the recording did, if it did
    pub problem: Option<String>,
    pub finished: bool,
}

impl FileTape {
    pub fn open(path: &Path) -> Result<FileTape, String> {
        Ok(FileTape {
            reader: Reader::open(path)?,
            queue: std::collections::VecDeque::new(),
            problem: None,
            finished: false,
        })
    }

    pub fn header(&self) -> &Header {
        &self.reader.header
    }

    /// Whether the recording ended the way a finished one does.
    pub fn complete(&self) -> bool {
        self.reader.summary.is_some() && self.problem.is_none()
    }

    /// What is wrong with the recording, once the tape has been read to its end.
    pub fn damage(&self) -> Option<&str> {
        self.problem.as_deref().or(self.reader.damage.as_deref())
    }
}

fn rank(event: &Event) -> u8 {
    match event {
        Event::Gap { .. } | Event::Dropped { .. } | Event::Trade { .. } | Event::Rest { .. } => 0,
        Event::Reference { .. } => 1,
        Event::Book { .. } => 2,
    }
}

impl hl_engines::l2lab::Tape for FileTape {
    fn next_event(&mut self) -> Option<Event> {
        while self.queue.is_empty() && !self.finished {
            match self.reader.next_frame() {
                Some(raw) => {
                    let mut events = Vec::new();
                    if let Err(error) =
                        decode_frame(&raw, self.reader.header.levels as usize, &mut events)
                    {
                        self.problem = Some(format!(
                            "the recording is damaged after {} frames ({error})",
                            self.reader.frames.saturating_sub(1)
                        ));
                        self.finished = true;
                        break;
                    }
                    events.sort_by_key(|e| (e.t_ms(), rank(e)));
                    self.queue.extend(events);
                }
                None => self.finished = true,
            }
        }
        self.queue.pop_front()
    }

    fn progress(&self) -> f64 {
        self.reader.progress()
    }
}

#[cfg(test)]
#[path = "l2fmt_tests.rs"]
mod tests;

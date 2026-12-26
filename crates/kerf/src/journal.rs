// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The Execution Journal: finished trades that survive a restart.
//!
//! One JSONL file per network, mode and account next to the config, e.g.
//! `kerf-journal-mainnet-paper.jsonl`. The desk appends a line per fill, per markout, per
//! finished task and per funding payment; the UI asks for a per-ticker summary over a range and
//! downloads the fills and the funding as CSV.
//! The file rotates once at a size limit, so at most two files exist (`<name>` and `<name>.1`).
//!
//! Each file begins with `{"k":"schema","schema_version":1}` (`crate::schema::JOURNAL`); a file
//! without it is version 0, the same records. A file a newer KERF began is not written to (it is
//! set aside as `<name>.bad` and a new one begun) and not read: its records may mean something
//! this version does not know.

use crate::core::utc_iso;
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// A journal file rotates at this size, so the two files never take more than twice as much.
pub const JOURNAL_LIMIT: u64 = 8 * 1024 * 1024;

/// A journal without a usable file tries to open it again this often, never once per record.
const RETRY_EVERY: Duration = Duration::from_secs(1);

/// A full file that could be neither renamed nor copied is tried again after this long, and after twice as long each
/// time, up to `ROTATE_AGAIN_MOST`: each try may copy all of it, and the trading thread does it.
const ROTATE_AGAIN: Duration = Duration::from_secs(5);
const ROTATE_AGAIN_MOST: Duration = Duration::from_secs(60);

/// Lines that wait for the disk, at most: some 6 MB, days of trading by hand and hours of four busy bots. Beyond it the
/// oldest of those worth least are given up ([`Record::worth`]).
const WAITING_MAX: usize = 20_000;

/// How long what waits is written in one go once there is room, the first line not counted: the trading thread writes
/// it. A line takes some 20 us on Windows, so 500 of them held the thread for 10 to 15 ms.
const WAITING_FOR: Duration = Duration::from_millis(1);

/// No amount of ours comes near this. A hand-edited line beyond it is skipped, so the sums of a
/// summary stay finite.
const MAX_AMOUNT: f64 = 1e15;

/// How far back from the end of the file a start looks for the beginning of a cut last line.
const CUT_LINE_SCAN: u64 = 64 * 1024;

const DAY_MS: u64 = 86_400_000;

const CSV_HEADER: &str = "time_utc,trade_id,market,name,owner,side,price,size,notional_usd,liquidity,fee_usd,builder_fee_usd,realized_pnl_usd,markout_5s_bps,markout_5s_usd,markout_30s_bps,markout_30s_usd,funding_usd,funding_rate,markout_1s_bps,markout_1s_usd,mid_at_send,mid_at_open,slippage_usd,slippage_bps";
/// The cells of the header after `funding_rate` (added in 1.3 at the end, so a reader of the older
/// columns reads them where they were).
const CSV_COST_CELLS: usize = 6;

/// `kerf-journal-<network>-<account>.jsonl` in `dir` (the account as a lowercase address), and
/// `kerf-journal-<network>-paper-<account>.jsonl` in paper mode: simulated fills are never mixed
/// with real ones, nor one account's with another's. Whatever is passed, the name is made of
/// `[a-z0-9-]` and the fixed parts only.
pub fn journal_file(dir: &Path, network: &str, paper: bool, account: Option<&str>) -> PathBuf {
    desk_file(dir, "journal", "jsonl", network, paper, account)
}

/// `kerf-<kind>-<network>-[paper-]<account>.<ext>` in `dir`: the name of a file the desk keeps
/// per network, mode and account.
pub(crate) fn desk_file(
    dir: &Path,
    kind: &str,
    ext: &str,
    network: &str,
    paper: bool,
    account: Option<&str>,
) -> PathBuf {
    let network: String = network
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .take(16)
        .collect();
    let network = if network.is_empty() {
        "nonet".to_string()
    } else {
        network
    };
    let account = account
        .and_then(address)
        .unwrap_or_else(|| "noaccount".to_string());
    let mode = if paper { "paper-" } else { "" };
    dir.join(format!("kerf-{kind}-{network}-{mode}{account}.{ext}"))
}

/// `0x` and 40 hex digits, in lowercase; nothing else is an account.
fn address(text: &str) -> Option<String> {
    let text = text.trim();
    let digits = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))?;
    (digits.len() == 40 && digits.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| format!("0x{}", digits.to_ascii_lowercase()))
}

/// `<name>.1`, the one rotated file
fn rotated(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".1");
    PathBuf::from(name)
}

/// Moves a full file to its rotated name, replacing the one there (the journal, kerf.log). A
/// program that holds either file without FILE_SHARE_DELETE (PowerShell's `Get-Content -Wait`, a
/// virus scanner) makes the rename fail with os error 32: the content is then copied over and the
/// file emptied, so the rotation loses nothing. When that fails as well (no room, no right, a file another program has
/// mapped) both files are as they were and the error says why: what `rotated` holds is set aside before the copy and
/// given back.
pub(crate) fn rotate_file(path: &Path, rotated: &Path) -> std::io::Result<()> {
    // The rename replaces the rotated file by itself: removing it first would lose it for nothing
    // when the rename then fails.
    if crate::disk::rename(path, rotated).is_ok() {
        return Ok(());
    }
    // (what is still aside from the last time is not written over)
    settle(path, rotated)?;
    let full = std::fs::OpenOptions::new().write(true).open(path)?;
    let old = aside(rotated);
    match std::fs::File::create(&old) {
        // (with no `rotated` yet an empty file is aside: a copy cut short is known by it)
        Ok(_) => match copy_owner_only(rotated, &old) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                let _ = std::fs::remove_file(&old);
                return Err(error);
            }
            _ => {}
        },
        // The folder takes no new file: copied without it. A full file that is never emptied would lose more.
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {}
        Err(error) => return Err(error),
    }
    let moved = copy_owner_only(path, rotated).and_then(|()| crate::disk::empty(&full, path));
    match moved {
        Ok(()) => {
            let _ = std::fs::remove_file(&old);
        }
        Err(_) => give_back(&old, rotated),
    }
    moved
}

/// Where what `<name>.1` holds stands while a copy is made over it.
fn aside(rotated: &Path) -> PathBuf {
    let mut name = rotated.as_os_str().to_os_string();
    name.push(".old");
    PathBuf::from(name)
}

/// `rotated` as it was before the copy: what was set aside (an empty file where there was none). What cannot be given
/// back now stays aside, and [`settle`] gives it back later. With nothing aside it is emptied: all the copy has is in
/// the full file still.
fn give_back(old: &Path, rotated: &Path) {
    if old.try_exists().is_ok_and(|there| !there) {
        let _ = empty_file(rotated);
    } else if std::fs::rename(old, rotated).is_err() && copy_owner_only(old, rotated).is_ok() {
        let _ = std::fs::remove_file(old);
    }
}

/// Puts right a copy that a crash cut short: with something aside, the copy was not over while `rotated` is a part of
/// the file it was made of (which still has all of it), or of what was aside. Otherwise it was over, or had not begun.
/// A file that cannot be read now tells nothing: all of them stay as they are until the next time.
fn settle(path: &Path, rotated: &Path) -> std::io::Result<()> {
    let old = aside(rotated);
    if !old.try_exists()? {
        return Ok(());
    }
    if begins_with(path, rotated)? || begins_with(&old, rotated)? {
        give_back(&old, rotated);
    } else {
        let _ = std::fs::remove_file(&old);
    }
    if old.try_exists()? {
        return Err(std::io::Error::other(format!(
            "{} could not be put back",
            old.display()
        )));
    }
    Ok(())
}

/// Does the one file begin with all of the other (an empty or missing one: yes)?
fn begins_with(whole: &Path, part: &Path) -> std::io::Result<bool> {
    let read = |path: &Path| match crate::disk::read(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        read => read,
    };
    Ok(read(whole)?.starts_with(&read(part)?))
}

pub(crate) fn empty_file(path: &Path) -> std::io::Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path)
        .map(drop)
}

/// `from`'s bytes into `to` (created or emptied first), owner-only before a byte is written: a
/// file the copy creates would otherwise get the folder's access list. A copy cut short is emptied: `from` holds all of
/// it still, and its records would be read twice.
fn copy_owner_only(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut source = std::fs::File::open(from)?;
    let mut target = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(to)?;
    let _ = crate::config::restrict_to_owner(to);
    let mut part = vec![0u8; 64 * 1024];
    let done = loop {
        match source.read(&mut part) {
            Ok(0) => break Ok(()),
            Ok(n) => {
                if let Err(error) = crate::disk::put(&mut target, to, &part[..n]) {
                    break Err(error);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => break Err(error),
        }
    };
    if done.is_err() {
        let _ = target.set_len(0);
    }
    done
}

/// One fill.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JournalFill {
    /// The exchange's time of the fill: a replayed fill carries the same one.
    pub t_ms: u64,
    pub tid: u64,
    /// wire name of the market (`BTC`, `xyz:NVDA`, `@107`)
    pub coin: String,
    /// what a person reads (`HYPE/USDC`)
    pub name: String,
    /// who placed the order (`chase#12`, `manual`, `ext:tv-strategy`)
    pub owner: String,
    #[serde(rename = "side", with = "side")]
    pub is_buy: bool,
    #[serde(deserialize_with = "number_or_zero")]
    pub px: f64,
    #[serde(deserialize_with = "number_or_zero")]
    pub sz: f64,
    #[serde(deserialize_with = "number_or_zero")]
    pub notional_usd: f64,
    /// rested in the book (did not take liquidity)
    pub maker: bool,
    /// Total fee, the builder fee included; negative for a rebate.
    pub fee_usd: Option<f64>,
    pub builder_fee_usd: Option<f64>,
    pub realized_pnl_usd: Option<f64>,
    /// The mid of the market when the order that made this fill was sent (the price the decision
    /// was taken at), for orders that can take liquidity. Only fills from the version that began
    /// to keep it have one; an older row has none (`null`: never a made-up zero).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_px: Option<f64>,
    /// The trigger price of the stop that made this fill (a stop-loss or take-profit order).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_px: Option<f64>,
    /// The mid of the market when the ticket of the order was opened (the person's first touch of
    /// it), when the page said so. The move from here to `decision_px` is what the wait cost.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_px: Option<f64>,
    /// Half the spread of the market when the order (or its task's first order) was sent, in bps:
    /// what a taker paid for crossing and a maker was paid for resting, apart from every move of
    /// the price. Fills from 1.3.0 on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spread_bps: Option<f64>,
    /// The estimate made when the order started ([`JournalEstimate::id`]), for an order that had
    /// one: the receipt puts its fills next to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub est: Option<u64>,
    /// The mid of the market when the fill was heard. The fill against it is what the spread and
    /// the order's own reach cost; its distance from `decision_px` is what the market did while
    /// the order waited. Fills from 1.3.0 on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_mid: Option<f64>,
    /// A maker fill of an algorithm whose orders carry no KERF fee at any standing (any but a
    /// Passive TWAP and a bot's Smart Maker): the audit does not count it as a fee a tier saved.
    /// Fills from 1.3.0 on.
    #[serde(
        default,
        alias = "own_maker",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub kerf_free: bool,
    /// The tool that worked the order (`chase`, `split`, `twap`, `ladder`, `pair`, `carry`, `iceberg`, `reverse`,
    /// `entry`), where the owner is the number of a task: `engine#12` is written for every tool, and Results counts
    /// a fill under its tool. Empty for any other owner, and in a line written before 1.3.0.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tool: String,
}

impl JournalFill {
    /// The fees of the fill, split once (`hl_core::cost::Fees::reported`): the exchange's `fee`
    /// carries the builder's share inside it.
    pub fn fees(&self) -> Option<hl_core::cost::Fees> {
        self.fee_usd
            .map(|fee| hl_core::cost::Fees::reported(fee, self.builder_fee_usd))
    }

    /// The fill as the cost module reads it. A stop is judged against its trigger, not against a
    /// mid, so it carries no mid at the send.
    pub fn facts(&self) -> hl_core::cost::FillFacts {
        hl_core::cost::FillFacts::new(self.is_buy, self.px, self.sz)
            .fees(self.fees())
            .sent_at(self.decision_px)
            .opened_at(self.open_px)
    }

    /// What the fill cost (`hl_core::cost::fill_cost`). The notional is the journal's own (a spot
    /// fill's is written as the exchange gave it).
    pub fn cost(&self) -> hl_core::cost::Cost {
        let mut cost = hl_core::cost::fill_cost(&self.facts());
        if cost.slippage_notional_usd > 0.0 {
            cost.slippage_notional_usd = self.notional_usd;
        }
        if cost.delay_notional_usd > 0.0 {
            cost.delay_notional_usd = self.notional_usd;
        }
        cost.notional_usd = self.notional_usd;
        cost
    }

    /// The overrun of a stop: the fill against its trigger price, as a cost.
    pub fn stop_overrun_usd(&self) -> Option<f64> {
        self.trigger_px
            .filter(|trigger| *trigger > 0.0)
            .map(|trigger| hl_core::cost::price_cost(self.is_buy, self.px, trigger, self.sz))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskKind {
    Maker,
    Split,
    Twap,
    Pair,
    Carry,
    Ladder,
    /// a conditional entry (one order at a level cross)
    Entry,
}

/// One finished task and what it saved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JournalTask {
    pub t_ms: u64,
    pub id: u64,
    pub kind: TaskKind,
    pub coin: String,
    pub name: String,
    #[serde(deserialize_with = "number_or_zero")]
    pub volume_usd: f64,
    /// against crossing the spread
    #[serde(deserialize_with = "number_or_zero")]
    pub saved_vs_taker_usd: f64,
    /// against Hyperliquid's native TWAP (TWAPs only)
    pub saved_vs_twap_usd: Option<f64>,
}

/// What an order was expected to cost, and how long it was expected to take, when it started:
/// the line the ticket showed, kept so that the receipt can put the fills next to it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JournalEstimate {
    pub t_ms: u64,
    /// what the order's fills carry in `est`
    pub id: u64,
    /// the label the order's fills carry (`engine#12`, `manual`)
    pub owner: String,
    pub coin: String,
    pub name: String,
    #[serde(rename = "side", with = "side")]
    pub is_buy: bool,
    #[serde(deserialize_with = "number_or_zero")]
    pub sz: f64,
    #[serde(deserialize_with = "number_or_zero")]
    pub notional_usd: f64,
    /// the mid the estimate was made at
    #[serde(deserialize_with = "number_or_zero")]
    pub mid: f64,
    /// the urgency of a Smart Maker
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub urgency: Option<hl_engines::urgency::Urgency>,
    /// the way the order was sent, as estimated
    pub est: hl_engines::estimate::Way,
    /// what a taker order of the size was estimated at then
    pub taker_usd: f64,
}

/// One Smart Maker order as the queue model saw it when it came to rest, and how it went: what
/// the desk fits its own queue model on (`hl_engines::queue_fit`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JournalQueue {
    /// when the forecast was made
    pub t_ms: u64,
    pub coin: String,
    pub name: String,
    /// the order's estimate, when it had one
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub est: Option<u64>,
    #[serde(flatten)]
    pub sample: hl_engines::queue_fit::Sample,
}

impl JournalEstimate {
    /// How the order was sent.
    pub fn way(&self) -> hl_engines::estimate::WayKind {
        self.est.way
    }
}

/// One funding payment of a position, as the exchange settled it (paper: as the paper exchange
/// did), and the pairs it was split between.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JournalFunding {
    /// The exchange's settlement time. With `coin` it identifies the payment: a copy read again
    /// (a reconnect, a restart, the page that overlaps the stream) carries the same two.
    pub t_ms: u64,
    pub coin: String,
    pub name: String,
    /// the account's cash flow: positive received, negative paid
    #[serde(deserialize_with = "number_or_zero")]
    pub usdc: f64,
    /// the whole signed position the payment was settled on
    #[serde(deserialize_with = "number_or_zero")]
    pub szi: f64,
    /// the hourly rate
    #[serde(deserialize_with = "number_or_zero")]
    pub rate: f64,
    /// What each pair owns of it. What they leave (`usdc` minus the shares) is the account's.
    #[serde(default)]
    pub shares: Vec<FundingShareLine>,
}

/// A pair's part of a funding payment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FundingShareLine {
    /// the label the pair's fills carry (`engine#3`)
    pub owner: String,
    /// `pair` (a spread) or `carry`
    pub kind: TaskKind,
    /// the pair's signed leg when the payment was settled
    #[serde(deserialize_with = "number_or_zero")]
    pub szi: f64,
    #[serde(deserialize_with = "number_or_zero")]
    pub usdc: f64,
    /// `usdc` over the payment's `usdc`: 1 when the pair held the whole position
    #[serde(deserialize_with = "number_or_zero")]
    pub share: f64,
}

impl JournalFunding {
    /// What no pair owns: (signed size, dollars).
    pub fn account_part(&self) -> (f64, f64) {
        let (szi, usdc) = self
            .shares
            .iter()
            .fold((self.szi, self.usdc), |(szi, usdc), share| {
                (szi - share.szi, usdc - share.usdc)
            });
        // sums of six-decimal amounts: what is left below a millionth of a dollar is rounding
        let clean = |x: f64| if x.abs() < 5e-10 { 0.0 } else { x };
        (clean(szi), clean(usdc))
    }
}

/// A markout as written: it arrives seconds after its fill and is joined to it by `tid` when read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct MarkoutLine {
    tid: u64,
    horizon_s: u32,
    bps: Option<f64>,
    usd: Option<f64>,
}

/// One line of the file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "k", rename_all = "lowercase")]
enum Record {
    Fill(JournalFill),
    Markout(MarkoutLine),
    Task(JournalTask),
    Funding(JournalFunding),
    Estimate(JournalEstimate),
    Queue(JournalQueue),
    /// the first line of a file: the format it is written in
    Schema(SchemaLine),
}

impl Record {
    /// What is given up last when more waits than is kept: the money first, then what tells about it, and what only
    /// measures KERF's own guesses goes before both.
    fn worth(&self) -> u8 {
        match self {
            Record::Fill(_) | Record::Funding(_) => 2,
            Record::Markout(_) | Record::Task(_) => 1,
            Record::Estimate(_) | Record::Queue(_) | Record::Schema(_) => 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct SchemaLine {
    schema_version: u32,
}

/// The format the file at `path` was begun in, from its first line: 0 for one without the line
/// (or empty), `None` when it cannot be read.
fn file_schema(file: &mut std::fs::File) -> Option<u32> {
    let mut head = [0u8; 128];
    file.seek(SeekFrom::Start(0)).ok()?;
    let read = file.read(&mut head).ok()?;
    let line = head[..read]
        .split(|b| *b == b'\n')
        .next()
        .unwrap_or_default();
    Some(match serde_json::from_slice::<Record>(line) {
        Ok(Record::Schema(schema)) => schema.schema_version,
        _ => 0,
    })
}

impl Record {
    /// A line whose amounts cannot be ours (a hand edit) is not a record.
    fn plausible(&self) -> bool {
        let amount = |x: f64| (0.0..=MAX_AMOUNT).contains(&x);
        let signed = |x: Option<f64>| x.is_none_or(|x| x.abs() <= MAX_AMOUNT);
        match self {
            // seconds and chances, not amounts: a line that is not a number is no sample
            Record::Queue(q) => {
                let s = &q.sample;
                s.expected_s.is_finite()
                    && s.expected_s >= 0.0
                    && s.worked_s.is_finite()
                    && s.worked_s >= 0.0
                    && s.said.iter().all(|p| (0.0..=1.0).contains(p))
                    && s.filled_s.is_none_or(|t| t.is_finite() && t >= 0.0)
            }
            Record::Fill(f) => {
                amount(f.px)
                    && amount(f.sz)
                    && amount(f.notional_usd)
                    && signed(f.fee_usd)
                    && signed(f.builder_fee_usd)
                    && signed(f.realized_pnl_usd)
                    && f.decision_px.is_none_or(amount)
                    && f.fill_mid.is_none_or(amount)
                    && f.trigger_px.is_none_or(amount)
                    && f.open_px.is_none_or(amount)
                    && signed(f.spread_bps)
            }
            Record::Estimate(e) => {
                amount(e.sz)
                    && amount(e.notional_usd)
                    && amount(e.mid)
                    && signed(Some(e.est.usd))
                    && signed(Some(e.est.fees_usd))
                    && signed(Some(e.taker_usd))
                    && signed(e.est.p25_usd)
                    && signed(e.est.p75_usd)
            }
            Record::Markout(m) => {
                matches!(m.horizon_s, 1 | 5 | 30) && signed(m.bps) && signed(m.usd)
            }
            Record::Task(t) => {
                amount(t.volume_usd)
                    && signed(Some(t.saved_vs_taker_usd))
                    && signed(t.saved_vs_twap_usd)
            }
            Record::Schema(_) => true,
            Record::Funding(f) => {
                signed(Some(f.usdc))
                    && signed(Some(f.szi))
                    && signed(Some(f.rate))
                    && f.shares.iter().all(|share| {
                        signed(Some(share.usdc))
                            && signed(Some(share.szi))
                            && signed(Some(share.share))
                    })
            }
        }
    }
}

/// `"B"` / `"S"` in the file
mod side {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(is_buy: &bool, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(if *is_buy { "B" } else { "S" })
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
        match String::deserialize(deserializer)?.as_str() {
            "B" => Ok(true),
            "S" => Ok(false),
            other => Err(serde::de::Error::custom(format!("unknown side '{other}'"))),
        }
    }
}

/// A number that was not finite is written as `null`; it reads back as zero rather than hide the
/// record it belongs to.
fn number_or_zero<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or(0.0))
}

/// The journal of one account, as the desk writes it: append-only lines in a file that rotates
/// itself, like kerf.log. Nothing here fails or waits: a record that cannot be written now is kept
/// in memory and written once it can be, in its order ([`Journal::retry`]).
#[derive(Debug)]
pub struct Journal {
    path: PathBuf,
    file: Option<std::fs::File>,
    limit: u64,
    /// records that will never be in the file
    lost: u64,
    /// lines that could not be written yet, oldest first
    waiting: VecDeque<Waiting>,
    /// why the last write failed; none once a line was written again
    trouble: Option<Trouble>,
    /// The file ends in a cut line (a crash, a failed write): the next record starts a new line.
    torn: bool,
    /// The file is empty: the next record is preceded by the version line.
    fresh: bool,
    /// when a journal without a usable file looks for it again
    retry_at: Option<Instant>,
    /// how long the next failed rotation waits
    rotate_again: Duration,
}

/// A line that could not be written yet, and what its record is worth.
#[derive(Debug)]
struct Waiting {
    worth: u8,
    line: Vec<u8>,
}

/// Why nothing can be written to the journal now.
#[derive(Debug, Clone, PartialEq)]
pub struct Trouble {
    /// the disk has no room; otherwise the file or its folder cannot be written
    pub full: bool,
    pub text: String,
}

impl Trouble {
    fn of(error: &std::io::Error) -> Trouble {
        Trouble {
            full: crate::disk::is_full(error),
            text: error.to_string(),
        }
    }
}

/// What became of a line.
#[derive(Debug, PartialEq)]
enum Put {
    Written,
    /// not now: no room, or no file
    Later,
    /// it does not fit the journal's limit, whatever the disk does
    Never,
}

impl Journal {
    /// Never fails: without a usable file the records wait in memory, and the file is
    /// tried again later.
    pub fn open(path: PathBuf, limit_bytes: u64) -> Journal {
        let mut journal = Journal {
            path,
            file: None,
            limit: limit_bytes,
            lost: 0,
            waiting: VecDeque::new(),
            trouble: None,
            torn: false,
            fresh: false,
            retry_at: None,
            rotate_again: ROTATE_AGAIN,
        };
        let _ = settle(&journal.path, &rotated(&journal.path));
        journal.reopen();
        if let Some(cut) = journal.cut_line() {
            tracing::warn!(
                "{}: the last line is incomplete ({cut}), as a crash or a power cut leaves it. It is skipped: every whole record is kept, and new records start on a new line.",
                journal.path.display()
            );
        }
        journal
    }

    /// What the file ends in when its last line is not a record: `None` for a file that ends in a
    /// whole record, with or without its line break. Only the last `CUT_LINE_SCAN` bytes are
    /// read, so opening a full journal costs the same as opening an empty one.
    fn cut_line(&mut self) -> Option<String> {
        if !self.torn {
            return None;
        }
        let file = self.file.as_mut()?;
        let length = file.metadata().ok()?.len();
        let scanned = length.min(CUT_LINE_SCAN);
        let mut tail = vec![0u8; scanned as usize];
        file.seek(SeekFrom::Start(length - scanned)).ok()?;
        file.read_exact(&mut tail).ok()?;
        let (line, whole) = match tail.iter().rposition(|b| *b == b'\n') {
            Some(at) => (&tail[at + 1..], true),
            None => (&tail[..], scanned == length),
        };
        if whole && serde_json::from_slice::<Record>(line).is_ok_and(|record| record.plausible()) {
            return None;
        }
        let size = if whole {
            format!("{} bytes", line.len())
        } else {
            format!("more than {} bytes", line.len())
        };
        Some(if line.iter().all(|b| *b == 0) {
            format!("{size} of zeros")
        } else {
            size
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn limit_bytes(&self) -> u64 {
        self.limit
    }

    /// Records of this desk that are not in the file: the ones that wait for the disk, and the lost ones.
    pub fn dropped(&self) -> u64 {
        self.lost + self.waiting.len() as u64
    }

    /// Records that will never be in the file.
    pub fn lost(&self) -> u64 {
        self.lost
    }

    /// Why the journal writes nothing now (`None`: it does).
    pub fn trouble(&self) -> Option<&Trouble> {
        self.trouble.as_ref()
    }

    /// Writes what waits for the disk, a portion of [`WAITING_FOR`]; called once a second, so it does not take another
    /// trade to be tried again.
    pub fn retry(&mut self) {
        let mut began = None;
        while self.write_next() {
            // (the first line may have had to open the file, or to move a full one)
            if began.get_or_insert_with(Instant::now).elapsed() >= WAITING_FOR {
                return;
            }
        }
    }

    /// The oldest line that waits; false when there is none, or when it cannot be written now.
    fn write_next(&mut self) -> bool {
        let Some(next) = self.waiting.pop_front() else {
            return false;
        };
        match self.write_line(&next.line) {
            Put::Written => {}
            Put::Never => self.lost += 1,
            Put::Later => {
                self.waiting.push_front(next);
                return false;
            }
        }
        true
    }

    pub fn append_fill(&mut self, fill: JournalFill) {
        self.append(&Record::Fill(fill));
    }

    /// `horizon_s`: 1, 5 or 30
    pub fn append_markout(&mut self, tid: u64, horizon_s: u32, bps: f64, usd: f64) {
        self.append(&Record::Markout(MarkoutLine {
            tid,
            horizon_s,
            bps: Some(bps),
            usd: Some(usd),
        }));
    }

    pub fn append_task(&mut self, task: JournalTask) {
        self.append(&Record::Task(task));
    }

    pub fn append_funding(&mut self, funding: JournalFunding) {
        self.append(&Record::Funding(funding));
    }

    pub fn append_estimate(&mut self, estimate: JournalEstimate) {
        self.append(&Record::Estimate(estimate));
    }

    pub fn append_queue(&mut self, queue: JournalQueue) {
        self.append(&Record::Queue(queue));
    }

    fn append(&mut self, record: &Record) {
        // serde_json writes a number that is not finite as null
        let Ok(line) = serde_json::to_vec(record) else {
            self.lost += 1;
            return;
        };
        let worth = record.worth();
        self.waiting.push_back(Waiting { worth, line });
        // Nothing waits: this line. Something does: one of those too, so what waits never grows while the disk writes.
        for _ in 0..2 {
            if !self.write_next() {
                break;
            }
        }
        while self.waiting.len() > WAITING_MAX {
            let least = (0..=2).find_map(|w| self.waiting.iter().position(|l| l.worth == w));
            self.waiting.remove(least.unwrap_or(0));
            self.lost += 1;
        }
    }

    /// One record, one write, and no buffer of ours: the line is in the file when this returns. It
    /// is not synced to the disk, which would stall the trading thread for every fill.
    fn write_line(&mut self, record: &[u8]) -> Put {
        let mut line = record.to_vec();
        line.push(b'\n');
        let mut header = serde_json::to_vec(&Record::Schema(SchemaLine {
            schema_version: crate::schema::JOURNAL,
        }))
        .unwrap_or_default();
        header.push(b'\n');
        // one byte more may be needed to close a cut line; a new file begins with its version
        let most = (line.len() + header.len()) as u64 + 1;
        if most > self.limit {
            return Put::Never;
        }
        if !self.usable() {
            return Put::Later;
        }
        // the disk was full to the byte when this very record was written: only its line break is missing
        if self.torn && self.ends_in(record) {
            line = Vec::new();
        }
        let need = if self.fresh {
            most
        } else {
            line.len() as u64 + 1
        };
        // The size is asked from the file every time: a second desk may append to the same journal.
        if self
            .length()
            .is_none_or(|length| length + need > self.limit)
        {
            // the file after a rotation is a new one, with its version line
            self.make_room(most);
        }
        let Some(file) = self.file.as_mut() else {
            return Put::Later;
        };
        if self.fresh {
            header.extend(line);
            line = header;
        } else if self.torn {
            line.insert(0, b'\n');
        }
        match crate::disk::put(file, &self.path, &line) {
            Ok(()) => {
                self.torn = false;
                self.fresh = false;
                self.trouble = None;
                Put::Written
            }
            Err(error) => {
                self.trouble = Some(Trouble::of(&error));
                // Part of the line may be in the file: opening it again finds that out.
                self.close();
                Put::Later
            }
        }
    }

    /// Is this record the last thing in the file?
    fn ends_in(&mut self, record: &[u8]) -> bool {
        let Some(file) = self.file.as_mut() else {
            return false;
        };
        let mut tail = vec![0u8; record.len()];
        file.seek(SeekFrom::End(-(record.len() as i64)))
            .and_then(|_| file.read_exact(&mut tail))
            .is_ok()
            && tail == record
    }

    fn usable(&mut self) -> bool {
        if self.file.is_some() {
            return true;
        }
        // A folder that went away must not cost a failed open for every fill.
        if self.retry_at.is_some_and(|at| Instant::now() < at) {
            return false;
        }
        self.reopen()
    }

    fn length(&self) -> Option<u64> {
        self.file
            .as_ref()
            .and_then(|f| f.metadata().ok())
            .map(|m| m.len())
    }

    fn fits(&self, need: u64) -> bool {
        self.length()
            .is_some_and(|length| length + need <= self.limit)
    }

    /// Opens the file for appending, creating it if needed; false when that is not possible now.
    fn reopen(&mut self) -> bool {
        self.file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(&self.path)
            .map_err(|error| self.trouble = Some(Trouble::of(&error)))
            .ok();
        self.retry_at = None;
        let Some(file) = self.file.as_mut() else {
            self.close();
            return false;
        };
        // Trades are nobody else's business, whatever the folder grants.
        let _ = crate::config::restrict_to_owner(&self.path);
        let length = file.metadata().map(|m| m.len()).unwrap_or(0);
        // an empty file gets its version line with its first record (`write_line`)
        self.fresh = length == 0;
        if self.fresh {
            self.torn = false;
            return true;
        }
        if let Some(found) = file_schema(file).filter(|v| *v > crate::schema::JOURNAL) {
            // a newer KERF began this file: its records are left as they are, and new ones go
            // into a file of this version
            self.file = None;
            let aside = crate::schema::set_aside(&self.path);
            tracing::warn!(
                "{} was begun by a newer KERF (journal schema {found}; this version writes {}): {}, and a new journal is begun",
                self.path.display(),
                crate::schema::JOURNAL,
                match &aside {
                    Some(to) => format!("it was moved to {}", to.display()),
                    None => "it could not be moved aside, so nothing is written to it".to_string(),
                }
            );
            if aside.is_none() {
                self.close();
                return false;
            }
            return self.reopen();
        }
        let mut last = *b"\n";
        let read = file
            .seek(SeekFrom::End(-1))
            .and_then(|_| file.read_exact(&mut last));
        self.torn = read.is_ok() && last[0] != b'\n';
        true
    }

    fn close(&mut self) {
        self.file = None;
        self.retry_at = Some(Instant::now() + RETRY_EVERY);
    }

    /// The next record does not fit: the file becomes `<name>.1` and a new one starts.
    fn make_room(&mut self, need: u64) {
        // A second desk on this journal may have rotated it already. Our handle then follows the
        // renamed file, and rotating once more would replace a full <name>.1 with a nearly empty
        // one: look at the path again first.
        if self.reopen() && self.fits(need) {
            return;
        }
        self.file = None;
        let moved = rotate_file(&self.path, &rotated(&self.path));
        // Neither renamed nor emptied: the file is whole, and the records wait rather than grow it past the limit.
        if !(self.reopen() && self.fits(need)) {
            self.close();
            if let Err(error) = moved {
                self.trouble = Some(Trouble::of(&error));
                self.retry_at = Some(Instant::now() + self.rotate_again);
                self.rotate_again = (self.rotate_again * 2).min(ROTATE_AGAIN_MOST);
            }
        } else {
            self.rotate_again = ROTATE_AGAIN;
        }
    }
}

impl Drop for Journal {
    /// The core is done with it (QUIT ENGINE, Ctrl+C, a switch): every record is in the file
    /// already, and now on the disk too, so a power cut right after the exit loses none of them. What waits for the
    /// disk is tried a last time.
    fn drop(&mut self) {
        self.retry_at = None;
        while self.retry_at.is_none() && !self.waiting.is_empty() {
            self.retry();
        }
        if !self.waiting.is_empty() {
            tracing::warn!(
                "{}: {} records could not be written and are lost with this start of KERF",
                self.path.display(),
                self.waiting.len()
            );
        }
        if let Some(file) = &self.file {
            let _ = file.sync_all();
        }
    }
}

/// Realized PnL of paper fills, from the positions the session built (live fills carry the
/// exchange's own `closedPnl`). Same arithmetic as the paper exchange: the average entry of what is
/// open, PnL on the part a fill closes, the rest of a flip opens at the fill's price. Fees are not
/// in it: the journal subtracts them separately.
#[derive(Debug, Default)]
pub struct RealizedPnl {
    /// coin -> (signed size, average entry)
    open: HashMap<String, (f64, f64)>,
}

impl RealizedPnl {
    pub fn on_fill(&mut self, coin: &str, is_buy: bool, sz: f64, px: f64) -> f64 {
        if !(sz.is_finite() && px.is_finite() && sz > 0.0 && px > 0.0) {
            return 0.0;
        }
        let signed = if is_buy { sz } else { -sz };
        let (size, entry) = self.open.get(coin).copied().unwrap_or((0.0, 0.0));
        let mut realized = 0.0;
        let next = if size == 0.0 || (size > 0.0) == is_buy {
            let total = size.abs() + sz;
            (size + signed, (entry * size.abs() + px * sz) / total)
        } else {
            let closing = sz.min(size.abs());
            realized = closing * (px - entry) * size.signum();
            let left = size + signed;
            // a flip opens what is beyond the old size at this fill's price
            let entry = if sz > size.abs() { px } else { entry };
            (left, entry)
        };
        // a size that rounds to nothing in f64 is flat: it must not keep a stale entry
        if next.0.abs() <= sz.max(size.abs()) * 1e-12 {
            self.open.remove(coin);
        } else {
            self.open.insert(coin.to_string(), next);
        }
        realized
    }

    /// The signed size the session holds on `coin` (0 when flat).
    pub fn size_of(&self, coin: &str) -> f64 {
        self.open.get(coin).map_or(0.0, |(size, _)| *size)
    }

    /// Markets with something open (bounded by the markets traded).
    pub fn len(&self) -> usize {
        self.open.len()
    }

    pub fn is_empty(&self) -> bool {
        self.open.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Markout {
    pub bps: f64,
    pub usd: f64,
}

/// A fill with the markouts measured for it.
#[derive(Debug, Clone, PartialEq)]
pub struct JournalEntry {
    pub fill: JournalFill,
    pub m1: Option<Markout>,
    pub m5: Option<Markout>,
    pub m30: Option<Markout>,
}

/// The journal's files, both counted. `limit_bytes` is the limit of one file, so `bytes` can reach
/// twice that.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct JournalFile {
    pub name: String,
    pub bytes: u64,
    pub records: u64,
    pub limit_bytes: u64,
}

/// What the two files hold, read at one moment.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct JournalData {
    /// in the order they were written, every fill once
    pub fills: Vec<JournalEntry>,
    pub tasks: Vec<JournalTask>,
    /// in the order they were written, every payment once
    pub funding: Vec<JournalFunding>,
    /// the estimates of the orders that had one, in the order they were written
    pub estimates: Vec<JournalEstimate>,
    /// the Smart Maker orders the queue model is fitted on, in the order they were written
    pub queue: Vec<JournalQueue>,
    pub file: JournalFile,
    /// lines that are not records (cut by a crash, edited by hand)
    pub skipped_lines: u64,
}

/// Reads `<name>.1`, then `<name>`. It opens the files itself, so it runs off the trading thread
/// while the desk keeps appending. At most `limit_bytes` of each file are held.
pub fn read(path: &Path, limit_bytes: u64) -> JournalData {
    let old = rotated(path);
    let stamp = || {
        std::fs::metadata(&old)
            .ok()
            .map(|m| (m.len(), m.modified().ok()))
    };
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut data = JournalData::default();
    // A rotation between the two files would hide the records that moved to <name>.1 meanwhile:
    // read again when it changed.
    for _ in 0..3 {
        let before = stamp();
        data = JournalData {
            file: JournalFile {
                name: name.clone(),
                limit_bytes,
                ..JournalFile::default()
            },
            ..JournalData::default()
        };
        let mut seen = Seen::default();
        for file in [old.as_path(), path] {
            data.read_file(file, limit_bytes, &mut seen);
        }
        if stamp() == before {
            break;
        }
    }
    data
}

/// What tells a record read again from one read before.
#[derive(Default)]
struct Seen {
    /// where the fills of a trade id are in `fills`
    by_tid: HashMap<u64, Vec<usize>>,
    /// (settlement time, coin) of the funding payments
    funding: HashSet<(u64, String)>,
}

/// The funding payments the journal holds from `from_ms` on, as (settlement time, coin): what a
/// starting desk must not book again. Only funding lines are parsed, so a full journal costs a
/// scan, not a read.
pub fn funding_keys(path: &Path, limit_bytes: u64, from_ms: u64) -> Vec<(u64, String)> {
    let mut keys = Vec::new();
    for file in [rotated(path), path.to_path_buf()] {
        let Ok(mut file) = std::fs::File::open(&file) else {
            continue;
        };
        let length = file.metadata().map(|m| m.len()).unwrap_or(0);
        if file
            .seek(SeekFrom::Start(length.saturating_sub(limit_bytes)))
            .is_err()
        {
            continue;
        }
        let mut bytes = Vec::new();
        let _ = file.take(limit_bytes).read_to_end(&mut bytes);
        for line in bytes
            .split(|b| *b == b'\n')
            .filter(|line| line.starts_with(br#"{"k":"funding""#))
        {
            if let Ok(Record::Funding(funding)) = serde_json::from_slice::<Record>(line) {
                if funding.t_ms >= from_ms {
                    keys.push((funding.t_ms, funding.coin));
                }
            }
        }
    }
    keys
}

/// What the journal holds of the account's fills made before `before_ms`: the time of the newest one, and the ids of
/// the fills from `overlap_ms` before it on (later ones included). `None`: it holds none. The files are read from
/// their end, so a full journal costs the lines of those minutes.
pub fn last_fills(
    path: &Path,
    limit_bytes: u64,
    before_ms: u64,
    overlap_ms: u64,
) -> Option<(u64, HashSet<u64>)> {
    let mut newest: Option<u64> = None;
    let mut ids = HashSet::new();
    for file in [path.to_path_buf(), rotated(path)] {
        let Ok(mut file) = std::fs::File::open(&file) else {
            continue;
        };
        let length = file.metadata().map(|m| m.len()).unwrap_or(0);
        let from = length.saturating_sub(limit_bytes);
        let mut bytes = Vec::new();
        if file.seek(SeekFrom::Start(from)).is_err()
            || file.take(limit_bytes).read_to_end(&mut bytes).is_err()
        {
            continue;
        }
        for line in bytes
            .rsplit(|b| *b == b'\n')
            .filter(|line| line.starts_with(br#"{"k":"fill""#))
        {
            let Ok(Record::Fill(fill)) = serde_json::from_slice::<Record>(line) else {
                continue;
            };
            if newest.is_some_and(|newest| fill.t_ms.saturating_add(overlap_ms) < newest) {
                return newest.map(|newest| (newest, ids));
            }
            if fill.t_ms < before_ms {
                newest = Some(newest.map_or(fill.t_ms, |newest| newest.max(fill.t_ms)));
            }
            ids.insert(fill.tid);
        }
    }
    newest.map(|newest| (newest, ids))
}

impl JournalData {
    fn read_file(&mut self, path: &Path, limit: u64, seen: &mut Seen) {
        let Ok(mut file) = std::fs::File::open(path) else {
            return;
        };
        let length = file.metadata().map(|m| m.len()).unwrap_or(0);
        self.file.bytes += length;
        // Our own files never pass the limit. One that does (replaced by hand) is read from its
        // newest part, starting one byte early to see whether that part begins inside a line.
        let cut = length > limit;
        let from = if cut { length - limit - 1 } else { 0 };
        let mut bytes = Vec::new();
        if file.seek(SeekFrom::Start(from)).is_err() {
            return;
        }
        let _ = file.take(limit.saturating_add(1)).read_to_end(&mut bytes);
        let mut lines = bytes.split(|b| *b == b'\n');
        if cut {
            lines.next();
        } else if let Some(Ok(Record::Schema(schema))) = bytes
            .split(|b| *b == b'\n')
            .next()
            .map(serde_json::from_slice::<Record>)
        {
            if schema.schema_version > crate::schema::JOURNAL {
                // begun by a newer KERF: none of it is taken for what this version means
                self.skipped_lines += lines.skip(1).filter(|l| !l.is_empty()).count() as u64;
                return;
            }
        }
        for line in lines {
            self.take_line(line, seen);
        }
    }

    fn take_line(&mut self, line: &[u8], seen: &mut Seen) {
        let by_tid = &mut seen.by_tid;
        if line.iter().all(u8::is_ascii_whitespace) {
            return;
        }
        let Some(record) = serde_json::from_slice::<Record>(line)
            .ok()
            .filter(Record::plausible)
        else {
            self.skipped_lines += 1;
            return;
        };
        if matches!(record, Record::Schema(_)) {
            return;
        }
        self.file.records += 1;
        match record {
            Record::Fill(fill) => {
                let seen = by_tid.entry(fill.tid).or_default();
                // A fill replayed after a reconnect counts once, the first time. The id alone does
                // not make it a replay: the paper exchange numbers its trades from 1 again at every
                // start, so the same id at another time is another fill.
                if seen.iter().any(|&i| {
                    self.fills[i].fill.t_ms == fill.t_ms && self.fills[i].fill.coin == fill.coin
                }) {
                    return;
                }
                seen.push(self.fills.len());
                self.fills.push(JournalEntry {
                    fill,
                    m1: None,
                    m5: None,
                    m30: None,
                });
            }
            Record::Markout(markout) => {
                let (Some(bps), Some(usd)) = (markout.bps, markout.usd) else {
                    return;
                };
                // A markout is written after its fill: it belongs to the newest fill with that id
                // so far, and to none when that fill was rotated away.
                let Some(entry) = by_tid
                    .get(&markout.tid)
                    .and_then(|seen| seen.last())
                    .map(|&i| &mut self.fills[i])
                else {
                    return;
                };
                let slot = match markout.horizon_s {
                    1 => &mut entry.m1,
                    5 => &mut entry.m5,
                    _ => &mut entry.m30,
                };
                if slot.is_none() {
                    *slot = Some(Markout { bps, usd });
                }
            }
            Record::Task(task) => self.tasks.push(task),
            Record::Estimate(estimate) => self.estimates.push(estimate),
            Record::Queue(queue) => self.queue.push(queue),
            Record::Schema(_) => {}
            Record::Funding(funding) => {
                // A payment written twice (two desks on one journal, a line copied by hand)
                // counts once, the first time.
                if seen.funding.insert((funding.t_ms, funding.coin.clone())) {
                    self.funding.push(funding);
                }
            }
        }
    }

    /// The per-ticker table of the records from `from_ms` on (`range.from_ms(..)`), the largest
    /// volume first, and their total. `dropped_writes`: `Journal::dropped` of the desk's journal.
    pub fn summary(&self, range: Range, from_ms: u64, dropped_writes: u64) -> JournalSummary {
        let mut total = Sums::default();
        let mut coins: HashMap<&str, Sums> = HashMap::new();
        for entry in self.fills.iter().filter(|e| e.fill.t_ms >= from_ms) {
            for sums in [
                &mut total,
                coins.entry(entry.fill.coin.as_str()).or_default(),
            ] {
                sums.add_fill(entry);
            }
        }
        // Funding is paid on a position, whenever it was opened: a ticker without a fill in the
        // range still has its row.
        for funding in self.funding.iter().filter(|f| f.t_ms >= from_ms) {
            for sums in [&mut total, coins.entry(funding.coin.as_str()).or_default()] {
                sums.add_funding(funding);
            }
        }
        // A task whose fills are all older than the range still shows what it saved.
        for task in self.tasks.iter().filter(|t| t.t_ms >= from_ms) {
            for sums in [&mut total, coins.entry(task.coin.as_str()).or_default()] {
                sums.add_task(task);
            }
        }
        let mut rows: Vec<JournalRow> = coins.iter().map(|(coin, sums)| sums.row(coin)).collect();
        rows.sort_by(|a, b| {
            b.volume_usd
                .total_cmp(&a.volume_usd)
                .then_with(|| a.coin.cmp(&b.coin))
        });
        JournalSummary {
            range,
            from_ms,
            rows,
            total: JournalRow {
                name: "*".to_string(),
                ..total.row("*")
            },
            file: self.file.clone(),
            skipped_lines: self.skipped_lines,
            dropped_writes,
        }
    }

    /// The fills and the funding payments from `from_ms` on as RFC 4180 CSV, each kind in the
    /// order it was written, merged by time. A funding payment is one row per owner (each pair
    /// with a share, then `account` for what no pair owns) with `FUNDING` as its side, the
    /// owner's signed size, and the dollars in `funding_usd`: over any set of rows,
    /// `sum(realized_pnl_usd) - sum(fee_usd) + sum(funding_usd)` is the cash the account made.
    pub fn csv(&self, from_ms: u64) -> String {
        let cell = |v: Option<f64>, decimals: usize| {
            v.map(|x| format!("{x:.decimals$}")).unwrap_or_default()
        };
        let mut out = format!("{CSV_HEADER}\r\n");
        let mut funding = self.funding.iter().filter(|f| f.t_ms >= from_ms).peekable();
        for entry in self.fills.iter().filter(|e| e.fill.t_ms >= from_ms) {
            let f = &entry.fill;
            while let Some(payment) = funding.next_if(|p| p.t_ms < f.t_ms) {
                out.push_str(&funding_csv_rows(payment, "\r\n"));
            }
            let cells = [
                utc_iso(f.t_ms),
                f.tid.to_string(),
                csv_text(&f.coin),
                csv_text(&f.name),
                csv_text(&f.owner),
                if f.is_buy { "BUY" } else { "SELL" }.to_string(),
                f.px.to_string(),
                f.sz.to_string(),
                format!("{:.2}", f.notional_usd),
                if f.maker { "maker" } else { "taker" }.to_string(),
                cell(f.fee_usd, 6),
                cell(f.builder_fee_usd, 6),
                cell(f.realized_pnl_usd, 6),
                cell(entry.m5.map(|m| m.bps), 2),
                cell(entry.m5.map(|m| m.usd), 4),
                cell(entry.m30.map(|m| m.bps), 2),
                cell(entry.m30.map(|m| m.usd), 4),
                String::new(),
                String::new(),
                cell(entry.m1.map(|m| m.bps), 2),
                cell(entry.m1.map(|m| m.usd), 4),
                f.decision_px.map(|px| px.to_string()).unwrap_or_default(),
                f.open_px.map(|px| px.to_string()).unwrap_or_default(),
                cell(
                    f.decision_px
                        .filter(|px| *px > 0.0)
                        .map(|_| f.cost().slippage_usd),
                    6,
                ),
                cell(f.cost().slippage_bps(), 2),
            ];
            out.push_str(&cells.join(","));
            out.push_str("\r\n");
        }
        for payment in funding {
            out.push_str(&funding_csv_rows(payment, "\r\n"));
        }
        out
    }
}

/// The CSV rows of one funding payment under the journal's header: `time_utc`, an empty
/// `trade_id`, `market`, `name`, `owner`, `FUNDING`, an empty `price`, the owner's signed `size`,
/// then nothing up to `funding_usd` and `funding_rate`.
pub(crate) fn funding_csv_rows(funding: &JournalFunding, line_end: &str) -> String {
    funding_rows(funding, 9, CSV_COST_CELLS, line_end)
}

/// The same rows for the session export, which has one cell less between `size` and
/// `funding_usd`.
pub(crate) fn session_funding_csv_rows(funding: &JournalFunding, line_end: &str) -> String {
    funding_rows(funding, 8, 0, line_end)
}

fn funding_rows(
    funding: &JournalFunding,
    empty_cells: usize,
    cells_after: usize,
    line_end: &str,
) -> String {
    let (account_szi, account_usdc) = funding.account_part();
    let mut owners: Vec<(&str, f64, f64)> = funding
        .shares
        .iter()
        .map(|share| (share.owner.as_str(), share.szi, share.usdc))
        .collect();
    if owners.is_empty() || account_usdc != 0.0 {
        owners.push(("account", account_szi, account_usdc));
    }
    let mut out = String::new();
    for (owner, szi, usdc) in owners {
        out.push_str(&format!(
            "{},,{},{},{},FUNDING,,{}{}{:.6},{}{}{line_end}",
            utc_iso(funding.t_ms),
            csv_text(&funding.coin),
            csv_text(&funding.name),
            csv_text(owner),
            // a size left by a subtraction prints as what it is, not as 7.499999999999999
            (szi * 1e8).round() / 1e8,
            ",".repeat(empty_cells + 1),
            usdc,
            funding.rate,
            ",".repeat(cells_after),
        ));
    }
    out
}

/// A text cell. A value a spreadsheet would run as a formula gets a leading apostrophe (an owner
/// label can come from a local script's tag); then the RFC 4180 quoting. Numbers never pass
/// through here: a negative PnL stays a number.
pub(crate) fn csv_text(value: &str) -> String {
    let text = if value.starts_with(['=', '+', '-', '@', '\t', '\r']) {
        format!("'{value}")
    } else {
        value.to_string()
    };
    if text.contains([',', '"', '\r', '\n']) {
        format!("\"{}\"", text.replace('"', "\"\""))
    } else {
        text
    }
}

/// What part of the journal a summary or an export covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Range {
    /// since this desk started
    #[serde(rename = "session")]
    Session,
    /// since the day began: 00:00 UTC, or the hour the asker names
    #[serde(rename = "today")]
    Today,
    #[serde(rename = "7d")]
    Days7,
    #[serde(rename = "30d")]
    Days30,
    #[serde(rename = "all")]
    All,
}

impl Range {
    pub fn parse(text: &str) -> Result<Range, String> {
        match text.trim().to_ascii_lowercase().as_str() {
            "session" => Ok(Range::Session),
            "today" => Ok(Range::Today),
            "7d" => Ok(Range::Days7),
            "30d" => Ok(Range::Days30),
            "all" => Ok(Range::All),
            other => Err(format!(
                "unknown range '{}' (session, today, 7d, 30d or all)",
                other.chars().take(16).collect::<String>()
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Range::Session => "session",
            Range::Today => "today",
            Range::Days7 => "7d",
            Range::Days30 => "30d",
            Range::All => "all",
        }
    }

    /// Records with `t_ms` at or after this belong to the range (a day that begins at 00:00
    /// UTC: [`Range::from_ms_at`] for another hour).
    pub fn from_ms(self, now_ms: u64, session_start_ms: u64) -> u64 {
        self.from_ms_at(now_ms, session_start_ms, 0)
    }

    /// [`Range::from_ms`] with the day of `today` beginning at `start_h` o'clock UTC.
    pub fn from_ms_at(self, now_ms: u64, session_start_ms: u64, start_h: u8) -> u64 {
        match self {
            Range::Session => session_start_ms,
            Range::Today => crate::core::day_start_ms(now_ms, start_h),
            Range::Days7 => now_ms.saturating_sub(7 * DAY_MS),
            Range::Days30 => now_ms.saturating_sub(30 * DAY_MS),
            Range::All => 0,
        }
    }
}

/// One ticker of the summary (`coin` is `*` in the total).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct JournalRow {
    pub coin: String,
    pub name: String,
    /// fills
    pub trades: u64,
    pub volume_usd: f64,
    /// share of the volume filled as a maker, 0..100
    pub maker_pct: f64,
    pub saved_vs_taker_usd: f64,
    pub saved_vs_twap_usd: f64,
    /// builder fees included; rebates make it smaller
    pub fees_usd: f64,
    pub builder_fees_usd: f64,
    pub realized_pnl_usd: f64,
    /// funding payments: positive received, negative paid
    pub funding_usd: f64,
    /// realized PnL minus the fees it does not contain already, plus the funding: a spot buy pays
    /// its fee in the token bought, and the sale's realized PnL (Hyperliquid's `closedPnl`, the
    /// tokens' cost spread over the tokens kept) carries it, so it is counted there once
    pub net_pnl_usd: f64,
    /// weighted by volume over the fills that have one
    pub markout_5s_bps: Option<f64>,
    pub markout_30s_bps: Option<f64>,
    pub markout_1s_bps: Option<f64>,
    /// What the fills cost, from the one calculation (`hl_core::cost`): the fees split in three,
    /// the slippage against the mid at the send over the fills that have one. `fees_usd` above is
    /// `cost.fees_usd()` and `builder_fees_usd` is `cost.builder_fee_usd`.
    pub cost: hl_core::cost::Cost,
}

/// The answer of `/api/journal`, short of what only the desk knows (network, account, mode).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct JournalSummary {
    pub range: Range,
    pub from_ms: u64,
    pub rows: Vec<JournalRow>,
    pub total: JournalRow,
    pub file: JournalFile,
    pub skipped_lines: u64,
    pub dropped_writes: u64,
}

/// A spot pair's coin as Hyperliquid names it (`@107`, `PURR/USDC`); perps never have `@` or `/`.
fn is_spot_coin(coin: &str) -> bool {
    coin.starts_with('@') || coin.contains('/')
}

/// Running sums of one ticker, or of all of them.
#[derive(Default)]
struct Sums {
    name: String,
    trades: u64,
    volume: f64,
    maker_volume: f64,
    /// every fill's cost added up (`hl_core::cost`)
    cost: hl_core::cost::Cost,
    /// the part of the fees spot buys paid in the token they bought (see `JournalRow::net_pnl_usd`)
    fees_in_kind: f64,
    realized: f64,
    funding: f64,
    saved_vs_taker: f64,
    saved_vs_twap: f64,
    /// (bps x volume, volume) of the fills that have the markout
    m5: (f64, f64),
    m30: (f64, f64),
    m1: (f64, f64),
}

impl Sums {
    fn add_fill(&mut self, entry: &JournalEntry) {
        let fill = &entry.fill;
        self.name.clone_from(&fill.name);
        self.trades += 1;
        self.volume += fill.notional_usd;
        if fill.maker {
            self.maker_volume += fill.notional_usd;
        }
        let cost = fill.cost();
        if fill.is_buy && is_spot_coin(&fill.coin) {
            self.fees_in_kind += cost.fees_usd();
        }
        self.cost.add(&cost);
        self.realized += fill.realized_pnl_usd.unwrap_or(0.0);
        for (sum, markout) in [
            (&mut self.m5, entry.m5),
            (&mut self.m30, entry.m30),
            (&mut self.m1, entry.m1),
        ] {
            if let Some(markout) = markout {
                sum.0 += markout.bps * fill.notional_usd;
                sum.1 += fill.notional_usd;
            }
        }
    }

    fn add_funding(&mut self, funding: &JournalFunding) {
        if self.name.is_empty() {
            self.name.clone_from(&funding.name);
        }
        self.funding += funding.usdc;
    }

    fn add_task(&mut self, task: &JournalTask) {
        self.name.clone_from(&task.name);
        self.saved_vs_taker += task.saved_vs_taker_usd;
        self.saved_vs_twap += task.saved_vs_twap_usd.unwrap_or(0.0);
    }

    fn row(&self, coin: &str) -> JournalRow {
        let weighted = |(sum, volume): (f64, f64)| (volume > 0.0).then(|| sum / volume);
        JournalRow {
            coin: coin.to_string(),
            name: if self.name.is_empty() {
                coin.to_string()
            } else {
                self.name.clone()
            },
            trades: self.trades,
            volume_usd: self.volume,
            maker_pct: if self.volume > 0.0 {
                (self.maker_volume / self.volume * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            },
            saved_vs_taker_usd: self.saved_vs_taker,
            saved_vs_twap_usd: self.saved_vs_twap,
            fees_usd: self.cost.fees_usd(),
            builder_fees_usd: self.cost.builder_fee_usd,
            realized_pnl_usd: self.realized,
            funding_usd: self.funding,
            net_pnl_usd: self.realized - (self.cost.fees_usd() - self.fees_in_kind) + self.funding,
            markout_5s_bps: weighted(self.m5),
            markout_30s_bps: weighted(self.m30),
            markout_1s_bps: weighted(self.m1),
            cost: self.cost,
        }
    }
}

#[cfg(test)]
#[path = "journal_funding_tests.rs"]
mod funding_tests;

#[cfg(test)]
mod tests {
    use super::*;

    const NAME: &str = "kerf-journal-mainnet-paper.jsonl";

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "kerf-journal-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fill(tid: u64, t_ms: u64, coin: &str, notional: f64, maker: bool) -> JournalFill {
        JournalFill {
            t_ms,
            tid,
            coin: coin.to_string(),
            name: coin.to_string(),
            owner: "manual".to_string(),
            is_buy: true,
            px: 100.0,
            sz: notional / 100.0,
            notional_usd: notional,
            maker,
            fee_usd: None,
            builder_fee_usd: None,
            realized_pnl_usd: None,
            decision_px: None,
            trigger_px: None,
            open_px: None,
            spread_bps: None,
            est: None,
            fill_mid: None,
            kerf_free: false,
            tool: String::new(),
        }
    }

    fn task(
        t_ms: u64,
        kind: TaskKind,
        coin: &str,
        saved_vs_taker_usd: f64,
        saved_vs_twap_usd: Option<f64>,
    ) -> JournalTask {
        JournalTask {
            t_ms,
            id: 1,
            kind,
            coin: coin.to_string(),
            name: coin.to_string(),
            volume_usd: 1_000.0,
            saved_vs_taker_usd,
            saved_vs_twap_usd,
        }
    }

    fn line(record: &Record) -> String {
        serde_json::to_string(record).unwrap() + "\n"
    }

    fn tids(data: &JournalData) -> Vec<u64> {
        data.fills.iter().map(|e| e.fill.tid).collect()
    }

    fn near(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    fn files_in(dir: &Path) -> Vec<String> {
        let mut files: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        files.sort();
        files
    }

    #[test]
    fn paper_realized_pnl_follows_the_position() {
        let mut pnl = RealizedPnl::default();
        // long 2 @ 100, add 2 @ 110: average 105
        assert_eq!(pnl.on_fill("BTC", true, 2.0, 100.0), 0.0);
        assert_eq!(pnl.on_fill("BTC", true, 2.0, 110.0), 0.0);
        // sell 1 @ 120: +15 on the part closed
        assert!(near(pnl.on_fill("BTC", false, 1.0, 120.0), 15.0));
        // sell 5 @ 100: closes the remaining 3 at -5 each and flips to a short of 2 @ 100
        assert!(near(pnl.on_fill("BTC", false, 5.0, 100.0), -15.0));
        // buy back 2 @ 90: the short earns 10 each and the market is flat again
        assert!(near(pnl.on_fill("BTC", true, 2.0, 90.0), 20.0));
        assert!(pnl.is_empty(), "flat markets are not kept");
        // markets are apart, and unusable values change nothing
        assert_eq!(pnl.on_fill("ETH", false, 1.0, 1_700.0), 0.0);
        assert_eq!(pnl.on_fill("ETH", true, f64::NAN, 1_600.0), 0.0);
        assert_eq!(pnl.on_fill("ETH", true, 1.0, 0.0), 0.0);
        assert!(near(pnl.on_fill("ETH", true, 1.0, 1_600.0), 100.0));
        assert_eq!(pnl.len(), 0);
        // sizes that do not add up exactly in binary still end flat
        for _ in 0..10 {
            pnl.on_fill("SOL", true, 0.1, 70.0);
        }
        pnl.on_fill("SOL", false, 1.0, 70.0);
        assert!(pnl.is_empty());
    }

    #[test]
    fn journal_survives_restart() {
        let dir = temp_dir("restart");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(JournalFill {
            fee_usd: Some(0.045),
            realized_pnl_usd: Some(1.5),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(1, 1_000, "BTC", 100.0, true)
        });
        journal.append_fill(fill(2, 2_000, "xyz:NVDA", 40.0, false));
        journal.append_markout(1, 5, 1.5, 0.015);
        journal.append_task(task(3_000, TaskKind::Maker, "BTC", 0.02, None));
        assert_eq!(journal.dropped(), 0);
        let before = read(&path, JOURNAL_LIMIT);
        assert_eq!(
            (
                before.fills.len(),
                before.tasks.len(),
                before.file.records,
                before.skipped_lines
            ),
            (2, 1, 4, 0)
        );
        drop(journal);

        // The next start appends to the same file.
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        let after = read(&path, JOURNAL_LIMIT);
        assert_eq!(after, before);
        assert_eq!(
            after.summary(Range::All, 0, 0),
            before.summary(Range::All, 0, 0)
        );
        assert_eq!(
            after.fills[0].m5,
            Some(Markout {
                bps: 1.5,
                usd: 0.015
            })
        );
        journal.append_fill(fill(3, 4_000, "BTC", 60.0, true));
        let summary = read(&path, JOURNAL_LIMIT).summary(Range::All, 0, journal.dropped());
        assert_eq!((summary.total.trades, summary.rows.len()), (3, 2));
        assert!(near(summary.total.volume_usd, 200.0));
        assert_eq!(
            files_in(&dir),
            [NAME],
            "nothing but the journal is left in the folder"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The lines are read by people and by later versions: their shape is pinned here.
    /// A journal without the version line (an older version's) is read and appended to as it is;
    /// one a newer KERF began is neither read nor written to: it is set aside and a new one begun.
    #[test]
    fn journal_versions() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-journal-schema-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(NAME);
        let old = r#"{"k":"fill","t_ms":5,"tid":78,"coin":"xyz:NVDA","name":"xyz:NVDA","owner":"manual","side":"S","px":100.0,"sz":0.5,"notional_usd":50.0,"maker":false,"fee_usd":null,"builder_fee_usd":null,"realized_pnl_usd":-0.25}"#;
        std::fs::write(&path, format!("{old}\n")).unwrap();
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(fill(79, 6, "BTC", 10.0, true));
        drop(journal);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with(old) && !text.contains("schema"), "{text}");
        assert_eq!(tids(&read(&path, JOURNAL_LIMIT)), [78, 79]);

        let newer = format!("{{\"k\":\"schema\",\"schema_version\":7}}\n{old}\n");
        std::fs::write(&path, &newer).unwrap();
        let data = read(&path, JOURNAL_LIMIT);
        assert!(
            tids(&data).is_empty(),
            "nothing of a newer journal is taken"
        );
        assert_eq!(data.skipped_lines, 1);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(fill(80, 7, "BTC", 10.0, true));
        drop(journal);
        let mut aside = path.as_os_str().to_os_string();
        aside.push(".bad");
        assert_eq!(
            std::fs::read_to_string(&aside).unwrap(),
            newer,
            "kept as it was"
        );
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            text.starts_with(r#"{"k":"schema","schema_version":1}"#),
            "{text}"
        );
        assert_eq!(tids(&read(&path, JOURNAL_LIMIT)), [80]);
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn records_keep_wire_format() {
        let dir = temp_dir("wire");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(JournalFill {
            t_ms: 1_795_269_787_123,
            tid: 77,
            coin: "@107".into(),
            name: "HYPE/USDC".into(),
            owner: "chase#12".into(),
            is_buy: true,
            px: 9.95,
            sz: 2.0,
            notional_usd: 19.9,
            maker: true,
            fee_usd: Some(0.006),
            builder_fee_usd: None,
            realized_pnl_usd: None,
            decision_px: None,
            trigger_px: None,
            open_px: None,
            spread_bps: None,
            est: None,
            fill_mid: None,
            kerf_free: false,
            tool: String::new(),
        });
        journal.append_fill(JournalFill {
            is_buy: false,
            maker: false,
            realized_pnl_usd: Some(-0.25),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(78, 5, "xyz:NVDA", 50.0, false)
        });
        journal.append_markout(77, 5, 30.15, 0.06);
        journal.append_task(JournalTask {
            t_ms: 1_795_269_800_000,
            id: 12,
            kind: TaskKind::Twap,
            coin: "@107".into(),
            name: "HYPE/USDC".into(),
            volume_usd: 19.9,
            saved_vs_taker_usd: 0.01,
            saved_vs_twap_usd: Some(0.004),
        });
        let text = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = text.split('\n').collect();
        assert_eq!(
            lines,
            [
                r#"{"k":"schema","schema_version":1}"#,
                r#"{"k":"fill","t_ms":1795269787123,"tid":77,"coin":"@107","name":"HYPE/USDC","owner":"chase#12","side":"B","px":9.95,"sz":2.0,"notional_usd":19.9,"maker":true,"fee_usd":0.006,"builder_fee_usd":null,"realized_pnl_usd":null}"#,
                r#"{"k":"fill","t_ms":5,"tid":78,"coin":"xyz:NVDA","name":"xyz:NVDA","owner":"manual","side":"S","px":100.0,"sz":0.5,"notional_usd":50.0,"maker":false,"fee_usd":null,"builder_fee_usd":null,"realized_pnl_usd":-0.25}"#,
                r#"{"k":"markout","tid":77,"horizon_s":5,"bps":30.15,"usd":0.06}"#,
                r#"{"k":"task","t_ms":1795269800000,"id":12,"kind":"twap","coin":"@107","name":"HYPE/USDC","volume_usd":19.9,"saved_vs_taker_usd":0.01,"saved_vs_twap_usd":0.004}"#,
                "",
            ]
        );
        for kind in [
            TaskKind::Maker,
            TaskKind::Split,
            TaskKind::Twap,
            TaskKind::Pair,
            TaskKind::Carry,
            TaskKind::Ladder,
        ] {
            journal.append_task(task(1, kind, "BTC", 0.0, None));
        }
        let text = std::fs::read_to_string(&path).unwrap();
        for kind in ["maker", "split", "twap", "pair", "carry", "ladder"] {
            assert!(text.contains(&format!("\"kind\":\"{kind}\"")), "{kind}");
        }
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(
            (data.fills.len(), data.tasks.len(), data.skipped_lines),
            (2, 7, 0),
            "every line reads back"
        );
        assert!(!data.fills[1].fill.is_buy && data.fills[0].fill.is_buy);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotation_keeps_two_files() {
        let dir = temp_dir("rotate");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), 2_048);
        for tid in 1..=200 {
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
            journal.append_markout(tid, 5, 1.0, 0.005);
        }
        assert_eq!(journal.dropped(), 0);
        assert_eq!(files_in(&dir), [NAME.to_string(), format!("{NAME}.1")]);
        assert!(std::fs::metadata(&path).unwrap().len() <= 2_048);
        assert!(
            std::fs::metadata(rotated(&path)).unwrap().len() > 1_024,
            "the rotated file is a full one"
        );
        assert!(std::fs::metadata(rotated(&path)).unwrap().len() <= 2_048);
        let data = read(&path, 2_048);
        let kept = tids(&data);
        assert!(kept.len() >= 5 && kept[0] > 1, "{kept:?}");
        assert_eq!(
            kept,
            (kept[0]..=200).collect::<Vec<_>>(),
            "the newest fills, in order"
        );
        assert_eq!(data.skipped_lines, 0);
        assert!(
            data.file.bytes <= 2 * 2_048
                && data.file.limit_bytes == 2_048
                && data.file.name == NAME,
            "{:?}",
            data.file
        );
        assert!(
            data.fills.iter().all(|e| e.m5.is_some()),
            "every fill still in the files has its markout"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A viewer that holds the journal (and its `.1`) without FILE_SHARE_DELETE (PowerShell's
    /// `Get-Content -Wait`, a virus scanner) makes the rename fail with os error 32. The full file
    /// is copied to `.1` and emptied instead: no record is lost at any rotation, neither file
    /// outgrows its limit, and the copy is owner-only like a renamed file.
    #[cfg(windows)]
    #[test]
    fn viewer_blocking_rename_loses_no_record() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("viewer");
        let path = dir.join(NAME);
        let yesterday = line(&Record::Fill(fill(1, 1_000, "ETH", 50.0, true)));
        std::fs::write(rotated(&path), &yesterday).unwrap();
        let mut journal = Journal::open(path.clone(), 2_048);
        // FILE_SHARE_READ | FILE_SHARE_WRITE, no FILE_SHARE_DELETE
        let viewer = |file: &Path| {
            std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0x1 | 0x2)
                .open(file)
                .unwrap()
        };
        let viewers = [viewer(&path), viewer(&rotated(&path))];
        assert_eq!(
            std::fs::rename(&path, dir.join("probe"))
                .unwrap_err()
                .raw_os_error(),
            Some(32),
            "the rename is really blocked"
        );
        for tid in 2..1_000 {
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
            let (now, old) = (
                std::fs::metadata(&path).unwrap().len(),
                std::fs::metadata(rotated(&path)).unwrap().len(),
            );
            assert!(
                now <= 2_048 && old <= 2_048,
                "fill {tid}: {now} / {old} bytes"
            );
            let kept = tids(&read(&path, 2_048));
            assert_eq!(
                kept,
                (kept[0]..=tid).collect::<Vec<_>>(),
                "fill {tid}: a rotation lost records"
            );
        }
        assert_eq!(
            journal.dropped(),
            0,
            "the newest records are always written"
        );
        assert!(
            std::fs::metadata(rotated(&path)).unwrap().len() > 1_024,
            "the rotated file is a full one"
        );
        let acl = String::from_utf8_lossy(
            &std::process::Command::new("icacls")
                .arg(rotated(&path))
                .output()
                .unwrap()
                .stdout,
        )
        .to_string();
        assert!(
            !acl.contains("(I)"),
            "the copy keeps the folder's access list: {acl}"
        );
        drop(viewers);
        // With the viewer gone the rotation renames again.
        for tid in 1_000..1_100 {
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
        }
        let kept = tids(&read(&path, 2_048));
        assert_eq!(kept, (kept[0]..1_100).collect::<Vec<_>>());
        assert_eq!(files_in(&dir).len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Trades are private: the journal is owner-only, also after a rotation (in a folder that
    /// grants Authenticated Users Modify, like a second drive).
    #[cfg(windows)]
    #[test]
    fn journal_owner_only() {
        let dir = temp_dir("acl");
        let granted = std::process::Command::new("icacls")
            .arg(&dir)
            .args(["/grant", "*S-1-5-11:(OI)(CI)(M)"])
            .output()
            .unwrap();
        assert!(granted.status.success());
        let path = dir.join(NAME);
        let owner_only = |file: &Path| {
            let acl = String::from_utf8_lossy(
                &std::process::Command::new("icacls")
                    .arg(file)
                    .output()
                    .unwrap()
                    .stdout,
            )
            .to_string();
            assert!(
                !acl.contains("Authenticated Users") && !acl.contains("(I)"),
                "{acl}"
            );
        };
        let mut journal = Journal::open(path.clone(), 2_048);
        journal.append_fill(fill(1, 1_000, "BTC", 50.0, true));
        owner_only(&path);
        for tid in 2..100 {
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
        }
        drop(journal);
        owner_only(&path);
        owner_only(&rotated(&path));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn torn_and_garbage_lines_skipped() {
        let dir = temp_dir("torn");
        let path = dir.join(NAME);
        let good = |tid: u64| line(&Record::Fill(fill(tid, 1_000 + tid, "BTC", 50.0, true)));
        let mut bytes = Vec::new();
        bytes.extend(good(1).as_bytes());
        bytes.extend(b"not json at all\n");
        bytes.extend(b"{\"k\":\"fill\",\"tid\":7}\n"); // most of a fill is missing
        bytes.extend(b"{\"k\":\"note\",\"t_ms\":1}\n"); // a kind this version does not know
        bytes.extend(b"\xff\xfe\x00 binary\n");
        bytes.extend(good(8).replace("50.0", "-50.0").as_bytes()); // a negative volume
        bytes.extend(
            good(9)
                .replace("\"notional_usd\":50.0", "\"notional_usd\":1e300")
                .as_bytes(),
        );
        bytes.extend(b"{\"k\":\"markout\",\"tid\":1,\"horizon_s\":60,\"bps\":1.0,\"usd\":0.1}\n"); // not a horizon of ours
        bytes.extend(b"\r\n\n"); // blank lines are nothing
        bytes.extend(good(2).replace('\n', "\r\n").as_bytes()); // saved by an editor with CRLF
        bytes.extend(&good(3).as_bytes()[..40]); // the desk died in the middle of this line
        std::fs::write(&path, &bytes).unwrap();
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(tids(&data), [1, 2]);
        assert_eq!((data.skipped_lines, data.file.records), (8, 2));

        // The next start does not glue its first record to the cut line.
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(fill(4, 1_004, "BTC", 50.0, true));
        journal.append_fill(fill(5, 1_005, "BTC", 50.0, true));
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(tids(&data), [1, 2, 4, 5]);
        assert_eq!(
            (data.skipped_lines, data.file.records, journal.dropped()),
            (8, 4, 0)
        );
        assert_eq!(data.summary(Range::All, 0, 0).skipped_lines, 8);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A power cut in the middle of a write leaves half a record, or a tail of zeros (the file
    /// grew, its data never reached the disk). The next start keeps every whole record, puts its
    /// own on a new line and names the cut line in the log, once.
    #[test]
    fn cut_tail_named_in_log() {
        let good = |tid: u64| line(&Record::Fill(fill(tid, 1_000 + tid, "BTC", 50.0, true)));
        let half = good(3).as_bytes()[..40].to_vec();
        let cases = [
            ("half", half, "(40 bytes)"),
            ("zeros", vec![0u8; 4_096], "(4096 bytes of zeros)"),
            (
                "long-zeros",
                vec![0u8; 100_000],
                "(more than 65536 bytes of zeros)",
            ),
        ];
        for (tag, tail, said) in cases {
            let dir = temp_dir(tag);
            let path = dir.join(NAME);
            let mut bytes = (good(1) + &good(2)).into_bytes();
            bytes.extend(&tail);
            std::fs::write(&path, &bytes).unwrap();
            let mut opened = None;
            let log = crate::app::captured_log(|| {
                opened = Some(Journal::open(path.clone(), JOURNAL_LIMIT))
            });
            assert!(
                log.contains(NAME)
                    && log.contains("the last line is incomplete")
                    && log.contains(said),
                "{tag}: {log}"
            );
            let mut journal = opened.unwrap();
            journal.append_fill(fill(4, 1_004, "BTC", 50.0, true));
            let data = read(&path, JOURNAL_LIMIT);
            assert_eq!(tids(&data), [1, 2, 4], "{tag}");
            assert_eq!(
                (data.skipped_lines, data.file.records, journal.dropped()),
                (1, 3, 0),
                "{tag}"
            );
            drop(journal);
            let log = crate::app::captured_log(|| drop(Journal::open(path.clone(), JOURNAL_LIMIT)));
            assert!(
                log.is_empty(),
                "{tag}: the file ends in a whole line now: {log}"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Files a start may find that are not damaged: an empty one, and one whose last record is
    /// whole but lost its line break. Neither is reported, and no record is lost or glued.
    #[test]
    fn empty_and_unterminated_files_start_clean() {
        let dir = temp_dir("clean-start");
        let whole = line(&Record::Fill(fill(1, 1_001, "BTC", 50.0, true)));
        for (name, content, kept) in [
            ("empty.jsonl", "", vec![2]),
            ("unterminated.jsonl", whole.trim_end(), vec![1, 2]),
        ] {
            let path = dir.join(name);
            std::fs::write(&path, content).unwrap();
            let mut opened = None;
            let log = crate::app::captured_log(|| {
                opened = Some(Journal::open(path.clone(), JOURNAL_LIMIT))
            });
            assert!(log.is_empty(), "{name}: {log}");
            let mut journal = opened.unwrap();
            journal.append_fill(fill(2, 1_002, "BTC", 50.0, true));
            let data = read(&path, JOURNAL_LIMIT);
            assert_eq!(
                (tids(&data), data.skipped_lines, journal.dropped()),
                (kept, 0, 0),
                "{name}"
            );
            assert!(
                std::fs::read(&path).unwrap().starts_with(b"{"),
                "{name}: no stray line break at the top"
            );
        }
        // Nothing but garbage: reported, skipped, and the first record still reads back.
        let path = dir.join("garbage.jsonl");
        std::fs::write(&path, b"\xff\xfe\x00 not a journal").unwrap();
        let mut opened = None;
        let log =
            crate::app::captured_log(|| opened = Some(Journal::open(path.clone(), JOURNAL_LIMIT)));
        assert!(
            log.contains("garbage.jsonl") && log.contains("(17 bytes)"),
            "{log}"
        );
        let mut journal = opened.unwrap();
        journal.append_fill(fill(2, 1_002, "BTC", 50.0, true));
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!((tids(&data), data.skipped_lines), (vec![2], 1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replayed_fill_counted_once() {
        let dir = temp_dir("replay");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(JournalFill {
            owner: "chase#1".into(),
            ..fill(7, 1_000, "BTC", 100.0, true)
        });
        journal.append_fill(fill(8, 1_500, "BTC", 30.0, false));
        // The same fill again after a reconnect, here with another label.
        journal.append_fill(JournalFill {
            owner: "external".into(),
            ..fill(7, 1_000, "BTC", 100.0, true)
        });
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(tids(&data), [7, 8]);
        assert_eq!(data.fills[0].fill.owner, "chase#1", "the first one is kept");
        assert_eq!(data.file.records, 3);
        let total = data.summary(Range::All, 0, 0).total;
        assert_eq!(total.trades, 2);
        assert!(near(total.volume_usd, 130.0));
        assert_eq!(
            data.csv(0).matches("\r\n").count(),
            3,
            "the header and two fills"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The paper exchange numbers its trades from 1 at every start: the same id at another time is
    /// another fill, and a markout belongs to the fill written before it.
    #[test]
    fn restarted_paper_ids_stay_apart() {
        let dir = temp_dir("paper-ids");
        let path = dir.join(NAME);
        let mut first = Journal::open(path.clone(), JOURNAL_LIMIT);
        first.append_fill(fill(1, 1_000, "BTC", 100.0, true));
        first.append_markout(1, 5, 2.0, 0.02);
        drop(first);
        let mut second = Journal::open(path.clone(), JOURNAL_LIMIT);
        second.append_fill(fill(1, 9_000, "BTC", 300.0, false));
        second.append_markout(1, 5, -4.0, -0.12);
        second.append_markout(1, 30, -6.0, -0.18);
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(data.fills.len(), 2);
        assert_eq!(
            (data.fills[0].m5, data.fills[0].m30),
            (
                Some(Markout {
                    bps: 2.0,
                    usd: 0.02
                }),
                None
            )
        );
        assert_eq!(
            (data.fills[1].m5, data.fills[1].m30),
            (
                Some(Markout {
                    bps: -4.0,
                    usd: -0.12
                }),
                Some(Markout {
                    bps: -6.0,
                    usd: -0.18
                })
            )
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn markouts_join_their_fill() {
        let dir = temp_dir("markouts");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_markout(5, 5, 9.0, 0.9); // its fill was rotated away
        journal.append_fill(fill(1, 1_000, "BTC", 100.0, true));
        journal.append_fill(fill(2, 1_100, "BTC", 100.0, true));
        journal.append_markout(2, 30, -3.0, -0.03);
        journal.append_markout(1, 5, 2.0, 0.02);
        journal.append_markout(1, 5, 7.0, 0.07); // measured twice: the first stands
        journal.append_markout(1, 30, f64::NAN, f64::NAN); // no price came
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(
            (data.fills[0].m5, data.fills[0].m30),
            (
                Some(Markout {
                    bps: 2.0,
                    usd: 0.02
                }),
                None
            )
        );
        assert_eq!(
            (data.fills[1].m5, data.fills[1].m30),
            (
                None,
                Some(Markout {
                    bps: -3.0,
                    usd: -0.03
                })
            )
        );
        assert_eq!(
            (data.file.records, data.skipped_lines),
            (7, 0),
            "a markout without its fill is a record, only not used"
        );
        let total = data.summary(Range::All, 0, 0).total;
        assert_eq!(
            (total.markout_5s_bps, total.markout_30s_bps),
            (Some(2.0), Some(-3.0))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_finite_numbers_written_as_null() {
        let dir = temp_dir("nan");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(JournalFill {
            fee_usd: Some(f64::NAN),
            realized_pnl_usd: Some(f64::INFINITY),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(1, 1_000, "BTC", 100.0, true)
        });
        journal.append_fill(JournalFill {
            notional_usd: f64::NAN,
            fee_usd: Some(0.5),
            ..fill(2, 1_100, "BTC", 100.0, true)
        });
        journal.append_markout(1, 5, f64::NEG_INFINITY, f64::NAN);
        journal.append_task(task(1_200, TaskKind::Twap, "BTC", f64::NAN, Some(f64::NAN)));
        assert_eq!(journal.dropped(), 0);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(!text.contains("NaN") && !text.contains("inf"), "{text}");
        assert!(
            text.lines()
                .all(|l| serde_json::from_str::<serde_json::Value>(l).is_ok()),
            "{text}"
        );
        assert!(
            text.contains("\"fee_usd\":null,\"builder_fee_usd\":null,\"realized_pnl_usd\":null")
        );
        assert!(
            text.contains("\"bps\":null,\"usd\":null")
                && text.contains("\"saved_vs_taker_usd\":null,\"saved_vs_twap_usd\":null")
        );
        let data = read(&path, JOURNAL_LIMIT);
        assert_eq!(
            (data.fills.len(), data.tasks.len(), data.skipped_lines),
            (2, 1, 0)
        );
        assert_eq!((data.fills[0].fill.fee_usd, data.fills[0].m5), (None, None));
        let total = data.summary(Range::All, 0, 0).total;
        assert_eq!(total.trades, 2, "the fill without a volume still happened");
        assert!(
            near(total.volume_usd, 100.0)
                && near(total.fees_usd, 0.5)
                && near(total.saved_vs_taker_usd, 0.0)
        );
        let json = serde_json::to_string(&total).unwrap();
        assert!(
            json.contains("\"markout_5s_bps\":null")
                && json.contains("\"markout_1s_bps\":null")
                && json.matches("null").count() == 3,
            "only a missing markout is null: {json}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ranges_pick_their_records() {
        let dir = temp_dir("ranges");
        let path = dir.join(NAME);
        let now = 400 * DAY_MS;
        let session_start = now - 2 * 3_600_000;
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(fill(1, now - 40 * DAY_MS, "BTC", 100.0, true));
        journal.append_fill(fill(2, now - 30 * DAY_MS, "BTC", 100.0, true)); // on the edge: inside
        journal.append_fill(fill(3, now - 7 * DAY_MS - 1, "BTC", 100.0, true)); // a millisecond too old for 7d
        journal.append_fill(fill(4, now - 3 * DAY_MS, "BTC", 100.0, true));
        journal.append_task(task(now - 3 * DAY_MS, TaskKind::Maker, "BTC", 1.0, None));
        journal.append_fill(fill(5, session_start, "BTC", 100.0, true));
        journal.append_task(task(now - 60_000, TaskKind::Twap, "BTC", 2.0, Some(0.5)));
        let data = read(&path, JOURNAL_LIMIT);
        let pick = |range: Range| {
            let from_ms = range.from_ms(now, session_start);
            let summary = data.summary(range, from_ms, 0);
            assert_eq!((summary.range, summary.from_ms), (range, from_ms));
            assert_eq!(
                data.csv(from_ms).matches("\r\n").count() as u64,
                summary.total.trades + 1,
                "the export covers the same fills"
            );
            (summary.total.trades, summary.total.saved_vs_taker_usd)
        };
        assert_eq!(pick(Range::Session), (1, 2.0));
        assert_eq!(pick(Range::Days7), (2, 3.0));
        assert_eq!(pick(Range::Days30), (4, 3.0));
        assert_eq!(pick(Range::All), (5, 3.0));
        assert_eq!(
            Range::Days30.from_ms(5, 1),
            0,
            "a clock before 1970 plus 30 days"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn range_names_parse() {
        for (text, range) in [
            ("session", Range::Session),
            ("today", Range::Today),
            ("7d", Range::Days7),
            ("30d", Range::Days30),
            ("all", Range::All),
        ] {
            assert_eq!(Range::parse(text), Ok(range));
            assert_eq!(range.as_str(), text);
            assert_eq!(
                serde_json::to_string(&range).unwrap(),
                format!("\"{text}\"")
            );
        }
        assert_eq!(Range::parse(" 7D "), Ok(Range::Days7));
        assert_eq!(
            Range::parse("1d").unwrap_err(),
            "unknown range '1d' (session, today, 7d, 30d or all)"
        );
        assert!(Range::parse("").is_err());
        assert!(
            Range::parse(&"x".repeat(10_000)).unwrap_err().len() < 80,
            "the answer does not echo a long input"
        );
    }

    #[test]
    fn summary_math_by_hand() {
        let dir = temp_dir("math");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        // BTC: $1000 as a maker with a rebate, $3000 as a taker.
        journal.append_fill(JournalFill {
            fee_usd: Some(-0.10),
            builder_fee_usd: Some(0.05),
            ..fill(1, 1_000, "BTC", 1_000.0, true)
        });
        journal.append_fill(JournalFill {
            fee_usd: Some(1.35),
            builder_fee_usd: Some(0.15),
            realized_pnl_usd: Some(12.0),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(2, 2_000, "BTC", 3_000.0, false)
        });
        journal.append_markout(1, 5, 2.0, 0.2);
        journal.append_markout(1, 30, -1.0, -0.1);
        journal.append_markout(2, 5, -2.0, -0.6);
        // ETH: one maker fill at a loss, no markout yet.
        journal.append_fill(JournalFill {
            name: "Ether".into(),
            fee_usd: Some(0.075),
            realized_pnl_usd: Some(-4.0),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(3, 3_000, "ETH", 500.0, true)
        });
        journal.append_task(task(4_000, TaskKind::Maker, "BTC", 0.80, None));
        journal.append_task(task(5_000, TaskKind::Twap, "BTC", 1.20, Some(0.50)));
        // SOL: the task ended in the range, its fills are not in it.
        journal.append_task(task(6_000, TaskKind::Ladder, "SOL", 0.30, None));
        journal.append_fill(fill(4, 100, "DOGE", 9_999.0, true)); // before the range
        let summary = read(&path, JOURNAL_LIMIT).summary(Range::Session, 1_000, 3);
        assert_eq!(summary.dropped_writes, 3);
        assert_eq!(
            summary
                .rows
                .iter()
                .map(|r| r.coin.as_str())
                .collect::<Vec<_>>(),
            ["BTC", "ETH", "SOL"],
            "by volume"
        );

        let btc = &summary.rows[0];
        assert_eq!(btc.trades, 2);
        assert!(
            near(btc.volume_usd, 4_000.0) && near(btc.maker_pct, 25.0),
            "{btc:?}"
        );
        assert!(
            near(btc.fees_usd, 1.25) && near(btc.builder_fees_usd, 0.20),
            "the rebate lowers the fees: {btc:?}"
        );
        assert!(
            near(btc.realized_pnl_usd, 12.0) && near(btc.net_pnl_usd, 10.75),
            "{btc:?}"
        );
        assert!(
            near(btc.saved_vs_taker_usd, 2.0) && near(btc.saved_vs_twap_usd, 0.5),
            "{btc:?}"
        );
        // (+2 bps x $1000 - 2 bps x $3000) / $4000; at 30 s only the first fill was measured
        assert!(
            near(btc.markout_5s_bps.unwrap(), -1.0) && near(btc.markout_30s_bps.unwrap(), -1.0),
            "{btc:?}"
        );

        let eth = &summary.rows[1];
        assert_eq!(
            (
                eth.name.as_str(),
                eth.trades,
                eth.markout_5s_bps,
                eth.markout_30s_bps
            ),
            ("Ether", 1, None, None)
        );
        assert!(
            near(eth.maker_pct, 100.0)
                && near(eth.net_pnl_usd, -4.075)
                && near(eth.saved_vs_twap_usd, 0.0),
            "{eth:?}"
        );

        let sol = &summary.rows[2];
        assert_eq!(
            (
                sol.trades,
                sol.volume_usd,
                sol.maker_pct,
                sol.markout_5s_bps
            ),
            (0, 0.0, 0.0, None)
        );
        assert!(near(sol.saved_vs_taker_usd, 0.30));

        let total = &summary.total;
        assert_eq!(
            (total.coin.as_str(), total.name.as_str(), total.trades),
            ("*", "*", 3)
        );
        assert!(
            near(total.volume_usd, 4_500.0) && near(total.maker_pct, 1_500.0 / 4_500.0 * 100.0),
            "{total:?}"
        );
        assert!(
            near(total.fees_usd, 1.325)
                && near(total.builder_fees_usd, 0.20)
                && near(total.realized_pnl_usd, 8.0)
                && near(total.net_pnl_usd, 6.675),
            "{total:?}"
        );
        assert!(
            near(total.saved_vs_taker_usd, 2.30) && near(total.saved_vs_twap_usd, 0.50),
            "{total:?}"
        );
        assert!(
            near(total.markout_5s_bps.unwrap(), -1.0) && near(total.markout_30s_bps.unwrap(), -1.0),
            "fills without a markout carry no weight: {total:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Fills recorded on testnet (PURR/USDC): buys of 2 and 3 at 4.5343 paid 0.0008 and 0.0012
    /// PURR, so 4.998 were held for 22.6715 USDC; the sale of 3 at 4.5794 came back with
    /// `closedPnl` 0.12985667 = 13.7382 - 22.6715 x 3 / 4.998 - the buy fees are inside it. Net
    /// PnL takes off the sale's fee and builder fee, not the buy fees a second time.
    #[test]
    fn in_kind_buy_fee_counted_once() {
        let dir = temp_dir("inkind");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        let buy = |tid: u64, sz: f64, fee: f64| JournalFill {
            coin: "PURR/USDC".into(),
            name: "PURR/USDC".into(),
            px: 4.5343,
            sz,
            notional_usd: 4.5343 * sz,
            fee_usd: Some(fee),
            builder_fee_usd: None,
            realized_pnl_usd: Some(0.0),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(tid, 1_000 + tid, "PURR/USDC", 4.5343 * sz, true)
        };
        journal.append_fill(buy(1, 2.0, 0.0008 * 4.5343));
        journal.append_fill(buy(2, 3.0, 0.0012 * 4.5343));
        let sale = JournalFill {
            is_buy: false,
            px: 4.5794,
            sz: 3.0,
            fee_usd: Some(0.00618219),
            builder_fee_usd: Some(0.00068691),
            realized_pnl_usd: Some(0.12985667),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(3, 1_010, "PURR/USDC", 13.7382, true)
        };
        journal.append_fill(sale);
        let summary = read(&path, JOURNAL_LIMIT).summary(Range::Session, 1_000, 0);
        let row = &summary.rows[0];
        assert!(
            near(row.fees_usd, 0.002 * 4.5343 + 0.00618219),
            "every fee paid is listed: {row:?}"
        );
        assert!(
            near(row.net_pnl_usd, 0.12985667 - 0.00618219),
            "the buy fees are in the realized PnL already: {row:?}"
        );
        assert!(near(summary.total.net_pnl_usd, row.net_pnl_usd));
        // a perp's realized PnL holds no fee: every fee comes off
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        journal.append_fill(JournalFill {
            fee_usd: Some(0.5),
            realized_pnl_usd: Some(2.0),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(4, 1_020, "BTC", 1_000.0, true)
        });
        let summary = read(&path, JOURNAL_LIMIT).summary(Range::Session, 1_000, 0);
        let btc = summary.rows.iter().find(|r| r.coin == "BTC").unwrap();
        assert!(near(btc.net_pnl_usd, 1.5), "{btc:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The field names are the contract with the UI.
    #[test]
    fn summary_serializes_as_agreed() {
        let data = JournalData {
            fills: vec![JournalEntry {
                fill: fill(1, 1_000, "BTC", 100.0, true),
                m1: None,
                m5: None,
                m30: None,
            }],
            ..JournalData::default()
        };
        let json = serde_json::to_value(data.summary(Range::Days7, 500, 2)).unwrap();
        let keys = |value: &serde_json::Value| {
            let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
            keys.sort();
            keys.join(",")
        };
        assert_eq!(
            keys(&json),
            "dropped_writes,file,from_ms,range,rows,skipped_lines,total"
        );
        let row = "builder_fees_usd,coin,cost,fees_usd,funding_usd,maker_pct,markout_1s_bps,markout_30s_bps,markout_5s_bps,name,net_pnl_usd,realized_pnl_usd,saved_vs_taker_usd,saved_vs_twap_usd,trades,volume_usd";
        assert_eq!(keys(&json["rows"][0]), row);
        assert_eq!(keys(&json["total"]), row);
        assert_eq!(keys(&json["file"]), "bytes,limit_bytes,name,records");
        assert_eq!(
            (
                json["range"].as_str(),
                json["from_ms"].as_u64(),
                json["total"]["coin"].as_str()
            ),
            (Some("7d"), Some(500), Some("*"))
        );
        assert!(
            json["total"]["markout_5s_bps"].is_null() && json["total"]["saved_vs_twap_usd"] == 0.0
        );
    }

    /// A strict RFC 4180 reader: quoted cells with doubled quotes, CRLF after every record.
    fn parse_csv(text: &str) -> Vec<Vec<String>> {
        let (mut rows, mut row, mut cell, mut quoted) =
            (Vec::new(), Vec::new(), String::new(), false);
        let mut chars = text.chars().peekable();
        while let Some(c) = chars.next() {
            match (quoted, c) {
                (true, '"') if chars.peek() == Some(&'"') => {
                    chars.next();
                    cell.push('"');
                }
                (true, '"') => {
                    quoted = false;
                    assert!(
                        matches!(chars.peek(), Some(',' | '\r')),
                        "a closing quote ends its cell"
                    );
                }
                (true, c) => cell.push(c),
                (false, '"') => {
                    assert!(cell.is_empty(), "a quote inside a bare cell");
                    quoted = true;
                }
                (false, ',') => row.push(std::mem::take(&mut cell)),
                (false, '\r') => {
                    assert_eq!(chars.next(), Some('\n'), "a bare CR outside quotes");
                    row.push(std::mem::take(&mut cell));
                    rows.push(std::mem::take(&mut row));
                }
                (false, '\n') => panic!("a bare LF outside quotes"),
                (false, c) => cell.push(c),
            }
        }
        assert!(
            !quoted && cell.is_empty() && row.is_empty(),
            "the last record ends with CRLF"
        );
        rows
    }

    #[test]
    fn csv_escapes_and_defuses_formulas() {
        // (what the desk recorded, what the spreadsheet must show)
        let texts = [
            ("Weird, \"quoted\" name", "Weird, \"quoted\" name"),
            ("two\r\nlines", "two\r\nlines"),
            ("line\nfeed", "line\nfeed"),
            (
                "=HYPERLINK(\"http://x\",\"y\")",
                "'=HYPERLINK(\"http://x\",\"y\")",
            ),
            ("+1+1", "'+1+1"),
            ("-2+3", "'-2+3"),
            ("@SUM(A1)", "'@SUM(A1)"),
            ("\t=1+1", "'\t=1+1"),
            ("\r=1+1", "'\r=1+1"),
            ("ext:tv-strategy", "ext:tv-strategy"),
            ("a=b+c-d@e", "a=b+c-d@e"),
            ("", ""),
        ];
        let mut data = JournalData::default();
        for (i, (text, _)) in texts.iter().enumerate() {
            let record = JournalFill {
                coin: text.to_string(),
                name: text.to_string(),
                owner: text.to_string(),
                ..fill(i as u64, 1_795_269_787_123, "BTC", 50.0, true)
            };
            data.fills.push(JournalEntry {
                fill: record,
                m1: None,
                m5: None,
                m30: None,
            });
        }
        // Numbers are written by the program: a loss, a rebate and an adverse markout stay numbers.
        let numbers = JournalFill {
            is_buy: false,
            px: 0.000_012_5,
            sz: 4_000_000.0,
            fee_usd: Some(-0.1),
            builder_fee_usd: Some(0.005),
            realized_pnl_usd: Some(-12.5),
            decision_px: None,
            trigger_px: None,
            open_px: None,
            ..fill(99, 1_795_269_787_123, "@107", 50.0, false)
        };
        data.fills.push(JournalEntry {
            fill: JournalFill {
                name: "HYPE/USDC".into(),
                owner: "chase#12".into(),
                ..numbers
            },
            m1: None,
            m5: Some(Markout {
                bps: -3.456,
                usd: -0.017_28,
            }),
            m30: None,
        });

        let csv = data.csv(0);
        assert!(
            csv.starts_with(&format!("{CSV_HEADER}\r\n")) && csv.ends_with(",,\r\n"),
            "{csv}"
        );
        let rows = parse_csv(&csv);
        assert_eq!(rows.len(), texts.len() + 2);
        assert_eq!(rows[0].join(","), CSV_HEADER);
        assert!(
            rows.iter().all(|r| r.len() == 25),
            "every record has the header's cells"
        );
        for (row, (text, shown)) in rows[1..].iter().zip(texts) {
            assert_eq!(
                (row[2].as_str(), row[3].as_str(), row[4].as_str()),
                (shown, shown, shown),
                "{text:?}"
            );
            assert!(
                !row[2].starts_with(['=', '+', '-', '@', '\t', '\r']),
                "{text:?} would run as a formula"
            );
        }
        // The apostrophe is inside the quotes, and quotes are doubled.
        assert!(
            csv.contains(",\"'=HYPERLINK(\"\"http://x\"\",\"\"y\"\")\","),
            "{csv}"
        );
        assert!(csv.contains(",\"Weird, \"\"quoted\"\" name\","), "{csv}");
        assert!(
            csv.contains(",'+1+1,") && csv.contains(",\"'\r=1+1\","),
            "{csv}"
        );
        let last = rows.last().unwrap();
        assert_eq!(
            last.join("|"),
            "2026-11-21T14:03:07.123Z|99|'@107|HYPE/USDC|chase#12|SELL|0.0000125|4000000|50.00|taker|-0.100000|0.005000|-12.500000|-3.46|-0.0173||||||||||"
        );
    }

    #[test]
    fn file_name_cannot_leave_its_folder() {
        let dir = Path::new("desk");
        let account = "0x00000000000000000000000000000000000000Aa";
        assert_eq!(
            journal_file(dir, "mainnet", false, Some(account)),
            dir.join("kerf-journal-mainnet-0x00000000000000000000000000000000000000aa.jsonl")
        );
        assert_eq!(
            journal_file(
                dir,
                "mainnet",
                false,
                Some(&format!("  {} ", account.to_uppercase()))
            ),
            journal_file(dir, "mainnet", false, Some(account))
        );
        assert_eq!(
            journal_file(dir, "testnet", true, Some(account)),
            dir.join("kerf-journal-testnet-paper-0x00000000000000000000000000000000000000aa.jsonl")
        );
        assert_eq!(
            journal_file(dir, "mainnet", false, None),
            dir.join("kerf-journal-mainnet-noaccount.jsonl")
        );
        let hostile = [
            "..",
            "../../etc/passwd",
            "..\\..\\Windows\\win.ini",
            "C:\\Users\\x",
            "/abs",
            "a/b",
            "con",
            "0x12",
            "0x00000000000000000000000000000000000000aaa",
            "0x00000000000000000000000000000000000000zz",
            "0x../../../../../../../../../../../../../x",
            "0x00000000000000000000000000000000000000a\0",
            "\u{202e}0x00000000000000000000000000000000000000aa",
            "",
        ];
        for text in hostile {
            assert_eq!(
                journal_file(dir, "mainnet", false, Some(text)),
                dir.join("kerf-journal-mainnet-noaccount.jsonl"),
                "{text:?}"
            );
            let file = journal_file(dir, text, false, Some(text));
            assert_eq!(file.parent(), Some(dir), "{text:?}");
            let name = file.file_name().unwrap().to_str().unwrap();
            let stem = name.strip_suffix(".jsonl").unwrap();
            assert!(
                stem.starts_with("kerf-journal-")
                    && stem
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
                "{text:?} -> {name}"
            );
            assert_eq!(
                journal_file(dir, text, true, None).parent(),
                Some(dir),
                "{text:?}"
            );
        }
        assert_eq!(
            journal_file(dir, "../Main Net", true, None),
            dir.join("kerf-journal-mainnet-paper-noaccount.jsonl")
        );
        assert_eq!(
            journal_file(dir, "", true, None),
            dir.join("kerf-journal-nonet-paper-noaccount.jsonl")
        );
        assert_eq!(
            rotated(&journal_file(dir, "mainnet", true, None)),
            dir.join("kerf-journal-mainnet-paper-noaccount.jsonl.1")
        );
    }

    #[test]
    fn separate_files_per_network_mode_account() {
        let dir = temp_dir("separate");
        let (a, b) = (
            "0x00000000000000000000000000000000000000aa",
            "0x00000000000000000000000000000000000000bb",
        );
        let mut files = Vec::new();
        for network in ["mainnet", "testnet"] {
            files.push(journal_file(&dir, network, true, Some(a)));
            files.push(journal_file(&dir, network, false, Some(a)));
            files.push(journal_file(&dir, network, false, Some(b)));
            files.push(journal_file(&dir, network, true, Some(b)));
        }
        for (i, file) in files.iter().enumerate() {
            let mut journal = Journal::open(file.clone(), JOURNAL_LIMIT);
            journal.append_fill(fill(i as u64, 1_000, "BTC", 50.0, true));
        }
        assert_eq!(files_in(&dir).len(), 8, "{files:?}");
        for (i, file) in files.iter().enumerate() {
            assert_eq!(
                tids(&read(file, JOURNAL_LIMIT)),
                [i as u64],
                "{}",
                file.display()
            );
        }
        assert_ne!(
            journal_file(&dir, "mainnet", true, Some(b)),
            files[0],
            "one paper journal per account"
        );
        assert_eq!(
            journal_file(&dir, "mainnet", true, None)
                .file_name()
                .unwrap(),
            "kerf-journal-mainnet-paper-noaccount.jsonl"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Without a usable file the records are counted and kept, the folder is not tried for every one of
    /// them, and all of them are written once it can be.
    #[test]
    fn unopenable_journal_counts_drops_and_recovers() {
        let dir = temp_dir("late");
        let path = dir.join("not-yet").join(NAME);
        let mut journal = Journal::open(path.clone(), 2_048);
        journal.append_fill(fill(1, 1_000, "BTC", 50.0, true));
        journal.append_markout(1, 5, 1.0, 0.01);
        assert_eq!(journal.dropped(), 2);
        assert!(journal.retry_at.is_some(), "a failed open starts the pause");
        std::fs::create_dir_all(dir.join("not-yet")).unwrap();
        journal.retry_at = Some(Instant::now() + Duration::from_secs(600));
        journal.append_fill(fill(2, 1_100, "BTC", 50.0, true));
        assert_eq!(
            journal.dropped(),
            3,
            "within the pause the folder is not tried again"
        );
        journal.retry_at = Some(Instant::now());
        journal.append_fill(fill(3, 1_200, "BTC", 50.0, true));
        // A record that could never fit is dropped, not written past the limit.
        journal.append_fill(JournalFill {
            owner: "x".repeat(4_000),
            ..fill(4, 1_300, "BTC", 50.0, true)
        });
        journal.append_task(task(1_400, TaskKind::Maker, "BTC", 0.1, None));
        assert_eq!((journal.dropped(), journal.lost()), (1, 1));
        let data = read(&path, 2_048);
        assert_eq!(
            tids(&data),
            [1, 2, 3],
            "what waited is written, in its order"
        );
        assert!(data.fills[0].m5.is_some(), "and the markout with its fill");
        assert_eq!(data.tasks.len(), 1);
        assert_eq!(
            data.summary(Range::All, 0, journal.dropped())
                .dropped_writes,
            1
        );
        // A journal that cannot hold a single record never writes or panics.
        let mut tiny = Journal::open(dir.join("tiny.jsonl"), 0);
        tiny.append_fill(fill(1, 1_000, "BTC", 50.0, true));
        assert_eq!(
            (
                tiny.dropped(),
                std::fs::metadata(dir.join("tiny.jsonl")).unwrap().len()
            ),
            (1, 0)
        );
        // Reading a journal that was never written is an empty answer.
        let nothing = read(&dir.join("absent.jsonl"), 2_048);
        assert_eq!(
            (
                nothing.fills.len(),
                nothing.file.bytes,
                nothing.file.name.as_str()
            ),
            (0, 0, "absent.jsonl")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The full file can be neither renamed nor copied: it stays whole, the records after it wait, and once it can be
    /// moved every one of them is there (LEDGER 375). A folder in the place of `.1` refuses both on every system.
    #[test]
    fn a_full_journal_that_cannot_be_moved_is_not_emptied() {
        let dir = temp_dir("rotate-refused");
        let path = dir.join(NAME);
        let blocked = rotated(&path);
        std::fs::create_dir_all(blocked.join("held")).unwrap();
        let mut journal = Journal::open(path.clone(), 2_048);
        let mut tid = 0;
        while journal.dropped() == 0 && tid < 100 {
            tid += 1;
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
        }
        let first = tid; // the one that found no room
        assert!((3..100).contains(&first), "{first}");
        journal.append_fill(fill(first + 1, 1_001 + first, "BTC", 50.0, true));
        assert_eq!((journal.dropped(), journal.lost()), (2, 0));
        assert!(journal.trouble().is_some(), "it says why");
        assert_eq!(
            tids(&read(&path, 2_048)),
            (1..first).collect::<Vec<_>>(),
            "the file is as it was"
        );
        // tried again and again, less and less often: each try may copy the whole file
        for wait in [10, 20, 40, 60, 60] {
            assert_eq!(journal.rotate_again, Duration::from_secs(wait));
            journal.retry_at = None;
            journal.retry();
        }
        std::fs::remove_dir_all(&blocked).unwrap();
        journal.retry_at = None;
        journal.retry();
        journal.retry();
        assert_eq!((journal.dropped(), journal.trouble()), (0, None));
        assert_eq!(
            tids(&read(&path, 2_048)),
            (1..=first + 1).collect::<Vec<_>>()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The rename is refused (another program holds a file), and then the copy or the emptying too: both files are what
    /// they were, no record stands twice and none of `.1` is lost. Once it can be done, it is.
    #[test]
    fn a_rotation_that_fails_leaves_both_files_as_they_were() {
        let text = |from: u64, to: u64| -> Vec<u8> {
            (from..to)
                .map(|t| line(&Record::Fill(fill(t, 1_000 + t, "BTC", 50.0, true))))
                .collect::<String>()
                .into_bytes()
        };
        let (old, new) = (text(1, 6), text(6, 12));
        // no room to set `.1` aside, no room for the copy, a full file that does not let itself be emptied
        for (room, stuck) in [
            (Some(10), false),
            (Some(old.len() + 10), false),
            (None, true),
        ] {
            for before in [Some(&old), None] {
                let dir = temp_dir("rotate-back");
                let path = dir.join(NAME);
                std::fs::write(&path, &new).unwrap();
                if let Some(old) = before {
                    std::fs::write(rotated(&path), old).unwrap();
                }
                crate::disk::refuse(&dir, true, stuck);
                crate::disk::leave_room(&dir, room.map(|r| if before.is_some() { r } else { 10 }));
                assert!(rotate_file(&path, &rotated(&path)).is_err());
                assert_eq!(files_in(&dir).len(), 2, "{room:?} {stuck}");
                assert!(std::fs::read(&path).unwrap() == new, "{room:?} {stuck}");
                // where there was none an empty one is left
                let one = std::fs::read(rotated(&path)).unwrap();
                assert!(&one == before.unwrap_or(&Vec::new()), "{room:?} {stuck}");

                crate::disk::refuse(&dir, true, false);
                crate::disk::leave_room(&dir, None);
                rotate_file(&path, &rotated(&path)).unwrap();
                assert!(std::fs::read(rotated(&path)).unwrap() == new);
                assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
                assert_eq!(files_in(&dir).len(), 2);
                crate::disk::refuse(&dir, false, false);
                let _ = std::fs::remove_dir_all(&dir);
            }
        }
    }

    /// KERF dies in the middle of such a copy: the next start finds every record, each once.
    #[test]
    fn a_rotation_cut_short_is_put_right_at_the_next_start() {
        let text = |from: u64, to: u64| -> Vec<u8> {
            (from..to)
                .map(|t| line(&Record::Fill(fill(t, 1_000 + t, "BTC", 50.0, true))))
                .collect::<String>()
                .into_bytes()
        };
        let (old, new, later) = (text(1, 6), text(6, 12), text(12, 14));
        let none = Vec::new();
        let (half_old, half_new) = (old[..old.len() / 2].to_vec(), new[..new.len() / 2].to_vec());
        for (what, path_has, rotated_has, aside_has, first, last) in [
            ("setting aside", &new, &old, &half_old, 1, 11),
            ("before the copy", &new, &old, &old, 1, 11),
            ("in the copy", &new, &half_new, &old, 1, 11),
            ("before the file is emptied", &new, &new, &old, 1, 11),
            ("after it", &none, &new, &old, 6, 11),
            ("a while after it", &later, &new, &old, 6, 13),
            ("in the first copy", &new, &half_new, &none, 6, 11),
            ("the first file not emptied", &new, &new, &none, 6, 11),
            ("after the first one", &none, &new, &none, 6, 11),
        ] {
            let dir = temp_dir("rotate-cut");
            let path = dir.join(NAME);
            std::fs::write(&path, path_has).unwrap();
            std::fs::write(rotated(&path), rotated_has).unwrap();
            std::fs::write(aside(&rotated(&path)), aside_has).unwrap();
            drop(Journal::open(path.clone(), JOURNAL_LIMIT));
            let data = read(&path, JOURNAL_LIMIT);
            assert_eq!(tids(&data), (first..=last).collect::<Vec<_>>(), "{what}");
            assert_eq!(data.file.records, last - first + 1, "{what}: each once");
            assert_eq!(files_in(&dir).len(), 2, "{what}");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Another program holds one of the files at that start: none of them is touched, not by a rotation either, and it is
    /// put right once they can be read.
    #[test]
    fn a_rotation_cut_short_waits_for_files_that_cannot_be_read() {
        let (old, new, later) = ("old\n".repeat(9), "new\n".repeat(9), "later\n".repeat(3));
        // the copy was over / was not
        for (path_has, rotated_has, right) in [(&later, &new, &new), (&new, &new, &old)] {
            for held in 0..3 {
                let dir = temp_dir("rotate-held");
                let path = dir.join(NAME);
                let one = rotated(&path);
                let files = [path.clone(), one.clone(), aside(&one)];
                let has = [path_has, rotated_has, &old];
                for (file, text) in files.iter().zip(has) {
                    std::fs::write(file, text).unwrap();
                }
                crate::disk::hold(&files[held], true);
                crate::disk::refuse(&dir, true, false);
                // what tells the two apart may be read before the file that is held
                let told = settle(&path, &one).is_ok();
                if !told {
                    for _ in 0..2 {
                        assert!(rotate_file(&path, &one).is_err());
                    }
                    for (file, text) in files.iter().zip(has) {
                        assert!(
                            &std::fs::read_to_string(file).unwrap() == text,
                            "{held}: {file:?}"
                        );
                    }
                }
                assert!(!told || held == 2, "{held}");
                crate::disk::hold(&files[held], false);
                settle(&path, &one).unwrap();
                assert!(&std::fs::read_to_string(&one).unwrap() == right, "{held}");
                assert!(&std::fs::read_to_string(&path).unwrap() == path_has);
                assert_eq!(files_in(&dir).len(), 2);
                crate::disk::refuse(&dir, false, false);
                let _ = std::fs::remove_dir_all(&dir);
            }
        }
    }

    /// The rename is refused (the folder takes no change): the content is copied over and the file emptied. A file that
    /// could not be emptied is not copied either: both stay as they are.
    #[cfg(unix)]
    #[test]
    fn a_file_is_copied_only_when_it_can_be_emptied() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path, mode: u32| {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap()
        };
        let dir = temp_dir("rotate-copy");
        let (path, old) = (dir.join(NAME), rotated(&dir.join(NAME)));
        std::fs::write(&path, "new").unwrap();
        std::fs::write(&old, "old").unwrap();
        mode(&path, 0o400);
        mode(&dir, 0o500);
        // (root may do all of it, and there is nothing to see then)
        if std::fs::write(dir.join("probe"), "").is_err() {
            let both = || (std::fs::read(&path).unwrap(), std::fs::read(&old).unwrap());
            assert!(rotate_file(&path, &old).is_err());
            assert_eq!(both(), (b"new".to_vec(), b"old".to_vec()));
            mode(&path, 0o600);
            assert!(rotate_file(&path, &old).is_ok());
            assert_eq!(both(), (Vec::new(), b"new".to_vec()));
        }
        mode(&dir, 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The folder takes no new file, so nothing can be set aside, and the full file cannot be emptied: no record stands twice.
    #[cfg(unix)]
    #[test]
    fn a_copy_in_a_folder_that_takes_no_file_is_not_left_in_both() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("rotate-closed");
        let (path, old) = (dir.join(NAME), rotated(&dir.join(NAME)));
        std::fs::write(&path, "new").unwrap();
        std::fs::write(&old, "old").unwrap();
        let mode = |mode: u32| {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(mode)).unwrap()
        };
        mode(0o500);
        if std::fs::write(dir.join("probe"), "").is_err() {
            crate::disk::refuse(&dir, true, true);
            assert!(rotate_file(&path, &old).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"new");
            assert_eq!(std::fs::read(&old).unwrap(), b"");
            crate::disk::refuse(&dir, false, false);
        }
        mode(0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The disk fills up in the middle of a line, at its last byte, and before a line: nothing is lost or written
    /// twice, whatever part of the line the disk took.
    #[test]
    fn full_disk_keeps_the_records_and_writes_them_later() {
        let whole = serde_json::to_vec(&Record::Fill(fill(2, 1_002, "BTC", 50.0, true)))
            .unwrap()
            .len();
        for (room, cut) in [(0, 0), (40, 1), (whole, 0), (whole + 1, 0)] {
            let dir = temp_dir("full");
            let path = dir.join(NAME);
            let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
            journal.append_fill(fill(1, 1_001, "BTC", 50.0, true));
            crate::disk::leave_room(&dir, Some(room));
            for tid in 2..=5 {
                journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
            }
            let waits = if room > whole { 3 } else { 4 };
            assert_eq!((journal.dropped(), journal.lost()), (waits, 0), "{room}");
            assert!(journal.trouble().is_some_and(|t| t.full), "{room}");
            // still full: tried again, and nothing changes
            journal.retry_at = Some(Instant::now());
            journal.retry();
            assert_eq!(journal.dropped(), waits, "{room}");

            crate::disk::leave_room(&dir, None);
            journal.retry_at = Some(Instant::now());
            // in portions: a slow machine may need more than one
            for _ in 0..4 {
                journal.retry();
            }
            assert_eq!((journal.dropped(), journal.trouble()), (0, None), "{room}");
            let data = read(&path, JOURNAL_LIMIT);
            assert_eq!(tids(&data), [1, 2, 3, 4, 5], "{room}");
            assert_eq!((data.file.records, data.skipped_lines), (5, cut), "{room}");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// What waits is bounded: the oldest records are given up and counted as lost.
    #[test]
    fn full_disk_keeps_no_more_than_its_share_of_memory() {
        let dir = temp_dir("full-long");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        crate::disk::leave_room(&dir, Some(0));
        let count = WAITING_MAX as u64 + 3;
        for tid in 1..=count {
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
        }
        assert_eq!((journal.dropped(), journal.lost()), (count, 3));
        crate::disk::leave_room(&dir, None);
        drop(journal); // the desk is closed: the last try writes all of it
        let kept = tids(&read(&path, JOURNAL_LIMIT));
        assert_eq!((kept.len(), kept[0]), (WAITING_MAX, 4));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What waited is written in portions that give the thread back within a moment, however slow the disk is and by
    /// whichever call, and all of it in its order (LEDGER 377).
    #[test]
    fn what_waited_is_written_in_short_portions() {
        let dir = temp_dir("portions");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        crate::disk::leave_room(&dir, Some(0));
        for tid in 1..=300 {
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
        }
        assert_eq!(journal.dropped(), 300);
        crate::disk::leave_room(&dir, None);
        crate::disk::slow_down(&dir, Some(Duration::from_millis(1)));
        journal.retry_at = None;
        journal.retry();
        let left = journal.dropped();
        assert!((298..300).contains(&left), "1 ms a line, 1 ms: {left} wait");
        journal.append_fill(fill(301, 1_301, "BTC", 50.0, true));
        assert_eq!(journal.dropped(), left - 1, "its own line and one more");
        crate::disk::slow_down(&dir, None);
        let mut portions = 0;
        while journal.dropped() > 0 && portions < 400 {
            journal.retry();
            portions += 1;
        }
        assert_eq!((journal.dropped(), journal.lost()), (0, 0));
        assert_eq!(
            tids(&read(&path, JOURNAL_LIMIT)),
            (1..=301).collect::<Vec<_>>()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What is given up of what waits: the estimates first, then what tells about a fill, and the fills and the funding
    /// only when nothing else is left (LEDGER 376). What stays keeps its order.
    #[test]
    fn full_disk_gives_up_the_estimates_first_and_the_money_last() {
        let dir = temp_dir("full-worth");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        crate::disk::leave_room(&dir, Some(0));
        use hl_engines::estimate::{Way, WayKind};
        let estimate = |id: u64| JournalEstimate {
            t_ms: 1_000 + id,
            id,
            owner: "engine#3".into(),
            coin: "BTC".into(),
            name: "BTC".into(),
            is_buy: true,
            sz: 0.5,
            notional_usd: 50.0,
            mid: 100.0,
            urgency: None,
            est: Way {
                way: WayKind::SmartMaker,
                usd: 0.01,
                bps: Some(2.0),
                fees_usd: 0.01,
                price_usd: 0.0,
                p25_usd: None,
                p75_usd: None,
                median_s: None,
                chance: None,
                within_s: None,
            },
            taker_usd: 0.03,
        };
        // the money is the oldest of all, and one estimate and one markout stand among it
        journal.append_fill(fill(1, 1_001, "BTC", 50.0, true));
        journal.append_funding(JournalFunding {
            t_ms: 1_002,
            coin: "BTC".into(),
            name: "BTC".into(),
            szi: 0.5,
            rate: 0.0001,
            usdc: -0.005,
            shares: Vec::new(),
        });
        journal.append_estimate(estimate(1));
        journal.append_markout(1, 5, 1.0, 0.1);
        for tid in 2..=WAITING_MAX as u64 - 3 {
            journal.append_fill(fill(tid, 2_000 + tid, "BTC", 50.0, true));
        }
        assert_eq!((journal.dropped(), journal.lost()), (WAITING_MAX as u64, 0));
        let kinds = |journal: &Journal| -> [usize; 3] {
            [0, 1, 2].map(|w| journal.waiting.iter().filter(|l| l.worth == w).count())
        };
        assert_eq!(kinds(&journal), [1, 1, WAITING_MAX - 2]);
        let next = WAITING_MAX as u64;
        journal.append_fill(fill(next, 90_000, "BTC", 50.0, true));
        assert_eq!(kinds(&journal), [0, 1, WAITING_MAX - 1], "the estimate");
        // a new estimate does not take the place of a markout or a fill
        journal.append_estimate(estimate(2));
        assert_eq!(kinds(&journal), [0, 1, WAITING_MAX - 1]);
        journal.append_fill(fill(next + 1, 90_001, "BTC", 50.0, true));
        assert_eq!(kinds(&journal), [0, 0, WAITING_MAX], "then the markout");
        assert_eq!(journal.lost(), 3);
        crate::disk::leave_room(&dir, None);
        drop(journal);
        let data = read(&path, JOURNAL_LIMIT);
        let kept = tids(&data);
        assert_eq!((kept.len(), kept[0]), (WAITING_MAX - 1, 1), "every fill");
        assert!(kept.windows(2).all(|w| w[0] < w[1]), "in their order");
        assert_eq!(data.funding.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Two desks started from one folder share a journal. Each asks the file for its size, so
    /// the limit holds, and the desk that did not rotate does not rotate a second time.
    #[test]
    fn second_desk_does_not_rotate_again() {
        let dir = temp_dir("two-desks");
        let path = dir.join(NAME);
        let mut desks = [
            Journal::open(path.clone(), 2_048),
            Journal::open(path.clone(), 2_048),
        ];
        for tid in 100..200u64 {
            desks[(tid % 2) as usize].append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
            assert!(
                std::fs::metadata(&path).unwrap().len() <= 2_048,
                "fill {tid}"
            );
            if let Ok(old) = std::fs::metadata(rotated(&path)) {
                assert!(
                    old.len() > 1_024 && old.len() <= 2_048,
                    "fill {tid}: a full file was replaced by a nearly empty one"
                );
            }
        }
        assert_eq!(desks[0].dropped() + desks[1].dropped(), 0);
        assert_eq!(files_in(&dir).len(), 2);
        let kept = tids(&read(&path, 2_048));
        assert!(
            kept.len() >= 9,
            "one full file and the current one: {kept:?}"
        );
        assert_eq!(
            kept,
            (kept[0]..200).collect::<Vec<_>>(),
            "nothing lost between the two desks"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The API reads the files while the desk appends and rotates. Tasks are not de-duplicated, so
    /// they show what a read really saw: nothing twice, nothing out of order, no hole in the middle.
    #[test]
    fn reading_while_appending_stays_consistent() {
        let dir = temp_dir("live-read");
        let path = dir.join(NAME);
        let writer = {
            let path = path.clone();
            std::thread::spawn(move || {
                let mut journal = Journal::open(path, 4_096);
                for id in 1_000..4_000 {
                    journal.append_task(JournalTask {
                        id,
                        ..task(id, TaskKind::Maker, "BTC", 0.1, None)
                    });
                }
                journal.dropped()
            })
        };
        let (mut reads, mut holes, mut torn) = (0u32, 0u32, 0u64);
        while !writer.is_finished() {
            let data = read(&path, 4_096);
            let ids: Vec<u64> = data.tasks.iter().map(|t| t.id).collect();
            assert!(ids.windows(2).all(|w| w[0] < w[1]), "read {reads}: {ids:?}");
            holes += u32::from(ids.windows(2).any(|w| w[0] + 1 != w[1]));
            torn += data.skipped_lines;
            reads += 1;
        }
        assert_eq!(writer.join().unwrap(), 0);
        eprintln!("reads {reads} holes {holes} torn {torn}");
        let data = read(&path, 4_096);
        let ids: Vec<u64> = data.tasks.iter().map(|t| t.id).collect();
        assert_eq!(ids, (ids[0]..4_000).collect::<Vec<_>>());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A journal replaced by a much larger file is read from its newest part only.
    #[test]
    fn oversized_file_read_from_its_tail() {
        let dir = temp_dir("oversized");
        let path = dir.join(NAME);
        let mut journal = Journal::open(path.clone(), 64 * 1_024);
        for tid in 100..400 {
            journal.append_fill(fill(tid, 1_000 + tid, "BTC", 50.0, true));
        }
        let size = std::fs::metadata(&path).unwrap().len();
        assert!(size > 16 * 2_048 && files_in(&dir).len() == 1);
        let data = read(&path, 2_048);
        let kept = tids(&data);
        assert!(
            (5..=12).contains(&kept.len()),
            "about 2 KiB of records: {kept:?}"
        );
        assert_eq!(kept, (kept[0]..400).collect::<Vec<_>>(), "the newest ones");
        assert_eq!(
            (data.skipped_lines, data.file.bytes),
            (0, size),
            "the line the cut fell into is not a damaged one"
        );
        // A cut exactly between two lines loses neither.
        let one = size / 300;
        assert_eq!(tids(&read(&path, 3 * one)), [397, 398, 399]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

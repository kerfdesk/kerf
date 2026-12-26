// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Hyperliquid's public leaderboard file, read for the Top traders feature (opt-in, read-only).
//!
//! The file is `https://stats-data.hyperliquid.xyz/Mainnet/leaderboard`: one JSON object whose
//! `leaderboardRows` list holds every account that traded (about 48,000 rows, 39 MB on 2026-12-11),
//! each with its address, account value, and profit and loss, return and volume over four windows
//! (`day`, `week`, `month`, `allTime`). It is not part of Hyperliquid's documented API, it sits on
//! another host (a static file behind a CDN, no API weight), and it can change or vanish without
//! notice, so everything here treats it as untrusted:
//!
//! - the body is never held whole: it is read in chunks and parsed as a stream, so the memory used
//!   is one row and the few rows kept, and a body over [`MAX_BODY_BYTES`] is refused;
//! - the download ends when the parse fails (a changed shape does not cost the rest of the file);
//! - one row that does not read is skipped and counted; a file in which more than one row in twenty
//!   (or every row) does not read, or that has no `leaderboardRows` list, is a changed shape and
//!   gives no data at all, never a guess;
//! - unknown fields are ignored, numbers may be strings or numbers, names are cleaned up;
//! - the request is conditional (`If-None-Match`, `If-Modified-Since`): while the file is unchanged
//!   the host answers 304 and nothing is downloaded;
//! - no redirect is followed, and the one address is checked against its own gate
//!   ([`crate::endpoints::check_leaderboard_url`]) before it is opened.
//!
//! The result is a [`Board`]: for each window the [`KEEP`] accounts with the best profit that are
//! worth reading (see [`Row`] and [`eligible`]).

use crate::signing::Address;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{BufReader, Read};
use std::time::Duration;

/// Rows kept per window: the most traders the feature shows.
pub const KEEP: usize = 50;
/// An account with less than this (USD) is not worth reading: the board holds tens of thousands of
/// empty and near-empty accounts that top a short window by luck.
pub const MIN_ACCOUNT_VALUE_USD: f64 = 10_000.0;
/// The body is refused beyond this many bytes (the file is 39 MB today).
pub const MAX_BODY_BYTES: u64 = 80 * 1024 * 1024;
/// The whole fetch (connection, download and parse) is given up after this long.
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(150);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest display name kept (characters).
pub const NAME_CHARS: usize = 32;
/// A file in which more than this share of the rows does not read is a changed shape.
const MAX_SKIPPED_SHARE: f64 = 0.05;
/// After this many rows, a file of which half does not read is given up on at once: the rest of
/// its tens of megabytes would not be read any better.
const EARLY_CHECK_ROWS: u64 = 200;

/// The window a trader is ranked over.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Window {
    Day,
    #[default]
    Week,
    Month,
    AllTime,
}

impl Window {
    pub const ALL: [Window; 4] = [Window::Day, Window::Week, Window::Month, Window::AllTime];

    /// The name the file gives it.
    pub fn source_name(self) -> &'static str {
        match self {
            Window::Day => "day",
            Window::Week => "week",
            Window::Month => "month",
            Window::AllTime => "allTime",
        }
    }

    /// The name of this window in KERF's own answers (and its settings).
    pub fn name(self) -> &'static str {
        match self {
            Window::Day => "day",
            Window::Week => "week",
            Window::Month => "month",
            Window::AllTime => "all_time",
        }
    }

    pub fn index(self) -> usize {
        match self {
            Window::Day => 0,
            Window::Week => 1,
            Window::Month => 2,
            Window::AllTime => 3,
        }
    }

    fn from_source(name: &str) -> Option<Window> {
        Window::ALL.into_iter().find(|w| w.source_name() == name)
    }
}

/// A trader as one window of the board ranks it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Row {
    pub address: Address,
    /// the name the account gave itself, cleaned up; none when it gave none or it reads like an
    /// e-mail address
    pub name: Option<String>,
    /// the account's value when the file was made (USD)
    pub account_value: f64,
    /// profit and loss over the window (USD)
    pub pnl: f64,
    /// return over the window, as a ratio (0.5 is +50 %), as the file gives it
    pub roi: f64,
    /// traded volume over the window (USD)
    pub volume: f64,
}

/// What the file says of one account.
struct Account {
    address: Address,
    name: Option<String>,
    account_value: f64,
    /// (pnl, roi, volume) per window, in [`Window::index`] order
    windows: [Option<(f64, f64, f64)>; 4],
}

/// The best accounts of every window.
#[derive(Debug, Clone, PartialEq, Default, Serialize)]
pub struct Board {
    /// per window, best profit first (at most [`KEEP`])
    pub windows: [Vec<Row>; 4],
    /// rows the file held
    pub scanned: u64,
    /// rows that could not be read (skipped)
    pub skipped: u64,
}

impl Board {
    pub fn ranking(&self, window: Window) -> &[Row] {
        &self.windows[window.index()]
    }
}

/// Why a body gave no board. The texts are for the person: they say what was wrong and nothing
/// about the content.
#[derive(Debug, Clone, PartialEq)]
pub enum ParseError {
    /// the body ended inside the JSON
    Truncated,
    /// it is not the leaderboard this reader knows (the reason)
    Shape(String),
    /// the reader gave an error
    Io(String),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseError::Truncated => {
                f.write_str("the file ended before the leaderboard was complete")
            }
            ParseError::Shape(why) => write!(
                f,
                "the leaderboard has a format this version does not read ({why})"
            ),
            ParseError::Io(why) => write!(f, "the leaderboard could not be read ({why})"),
        }
    }
}

/// A number the file may give as a string or as a number.
fn number(value: &Value) -> Option<f64> {
    match value {
        Value::String(s) => s.trim().parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

/// The name an account gave itself, made safe to show: no control characters, one line, cut short,
/// and none at all when it reads like an e-mail address (people put their own there).
pub fn clean_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let cleaned = cleaned.trim();
    if cleaned.is_empty() || cleaned.contains('@') {
        return None;
    }
    Some(cleaned.chars().take(NAME_CHARS).collect())
}

/// `0x` and exactly 40 hex digits.
fn address_of(value: &Value) -> Option<Address> {
    let text = value.as_str()?;
    if text.len() != 42 || !text.starts_with("0x") {
        return None;
    }
    Address::from_hex(text).ok()
}

fn account_of(value: &Value) -> Option<Account> {
    let object = value.as_object()?;
    let address = address_of(object.get("ethAddress")?)?;
    let account_value = number(object.get("accountValue")?).filter(|v| *v >= 0.0)?;
    let mut windows = [None; 4];
    for entry in object.get("windowPerformances")?.as_array()? {
        let pair = entry.as_array()?;
        let (Some(name), Some(perf)) = (pair.first().and_then(Value::as_str), pair.get(1)) else {
            return None;
        };
        // a window this version does not know is left out, not an error
        let Some(window) = Window::from_source(name) else {
            continue;
        };
        let pnl = number(perf.get("pnl")?)?;
        let roi = perf.get("roi").and_then(number).unwrap_or(0.0);
        let volume = perf.get("vlm").and_then(number).unwrap_or(0.0);
        windows[window.index()] = Some((pnl, roi, volume));
    }
    if windows.iter().all(Option::is_none) {
        return None;
    }
    let name = object
        .get("displayName")
        .and_then(Value::as_str)
        .and_then(clean_name);
    Some(Account {
        address,
        name,
        account_value,
        windows,
    })
}

/// Whether an account is worth reading for `window`: a profit there, an account of some size, and
/// some trading in the last month (an old account that took its money out and stopped is not a
/// trader to follow, whatever it made once).
pub fn eligible(account_value: f64, window_pnl: f64, recent_volume: f64) -> bool {
    window_pnl > 0.0 && account_value >= MIN_ACCOUNT_VALUE_USD && recent_volume > 0.0
}

/// The accounts that make a [`Board`], one row at a time.
struct Collector {
    board: Board,
    /// why the parse should stop now (a shape this reader does not know)
    abort: Option<String>,
}

impl Collector {
    fn new() -> Self {
        Collector {
            board: Board::default(),
            abort: None,
        }
    }

    fn add(&mut self, value: &Value) {
        self.board.scanned += 1;
        let Some(account) = account_of(value) else {
            self.board.skipped += 1;
            if self.board.scanned >= EARLY_CHECK_ROWS && self.board.skipped * 2 > self.board.scanned
            {
                self.abort = Some(format!(
                    "{} of the first {} rows could not be read",
                    self.board.skipped, self.board.scanned
                ));
            }
            return;
        };
        // some trading lately: the month's volume, or the week's, or the day's
        let recent = [Window::Month, Window::Week, Window::Day]
            .into_iter()
            .filter_map(|w| account.windows[w.index()])
            .map(|(_, _, volume)| volume)
            .fold(0.0, f64::max);
        for window in Window::ALL {
            let Some((pnl, roi, volume)) = account.windows[window.index()] else {
                continue;
            };
            if !eligible(account.account_value, pnl, recent) {
                continue;
            }
            let ranking = &mut self.board.windows[window.index()];
            if ranking.len() >= KEEP && ranking.last().is_some_and(|last| last.pnl >= pnl) {
                continue;
            }
            let row = Row {
                address: account.address,
                name: account.name.clone(),
                account_value: account.account_value,
                pnl,
                roi,
                volume,
            };
            // best first, the lower address first on a tie: the same file always gives the same board
            let at = ranking
                .binary_search_by(|have| {
                    pnl.total_cmp(&have.pnl)
                        .then_with(|| have.address.cmp(&row.address))
                })
                .unwrap_or_else(|at| at);
            ranking.insert(at, row);
            ranking.truncate(KEEP);
        }
    }

    fn finish(self) -> Result<Board, ParseError> {
        let board = self.board;
        if board.scanned == 0 {
            return Err(ParseError::Shape("the list of accounts is empty".into()));
        }
        if board.skipped == board.scanned
            || board.skipped as f64 > board.scanned as f64 * MAX_SKIPPED_SHARE
        {
            return Err(ParseError::Shape(format!(
                "{} of {} rows could not be read",
                board.skipped, board.scanned
            )));
        }
        if board.windows.iter().all(Vec::is_empty) {
            return Err(ParseError::Shape(
                "no account with a profit in any window".into(),
            ));
        }
        Ok(board)
    }
}

mod stream {
    //! The stream parse: `{ "leaderboardRows": [ row, row, ... ], ...anything else... }`, one row
    //! handed to the collector at a time.
    use super::Collector;
    use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
    use serde_json::Value;
    use std::fmt;

    pub(super) struct Root<'a>(pub &'a mut Collector);

    impl<'de> DeserializeSeed<'de> for Root<'_> {
        type Value = bool;
        fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
            deserializer.deserialize_map(self)
        }
    }

    impl<'de> Visitor<'de> for Root<'_> {
        type Value = bool;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("an object with a list of rows")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
            let mut found = false;
            while let Some(key) = map.next_key::<String>()? {
                if key == "leaderboardRows" {
                    map.next_value_seed(Rows(&mut *self.0))?;
                    found = true;
                } else {
                    map.next_value::<IgnoredAny>()?;
                }
            }
            Ok(found)
        }
    }

    struct Rows<'a>(&'a mut Collector);

    impl<'de> DeserializeSeed<'de> for Rows<'_> {
        type Value = ();
        fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            deserializer.deserialize_seq(self)
        }
    }

    impl<'de> Visitor<'de> for Rows<'_> {
        type Value = ();
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a list of rows")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while let Some(row) = seq.next_element::<Value>()? {
                self.0.add(&row);
                if self.0.abort.is_some() {
                    return Err(<A::Error as serde::de::Error>::custom(
                        "not the leaderboard",
                    ));
                }
            }
            Ok(())
        }
    }
}

/// Parses a leaderboard from a stream (see the module's notes on what is refused).
pub fn parse<R: Read>(reader: R) -> Result<Board, ParseError> {
    use serde::de::DeserializeSeed;
    let mut collector = Collector::new();
    let mut de = serde_json::Deserializer::from_reader(BufReader::with_capacity(64 * 1024, reader));
    let outcome = stream::Root(&mut collector).deserialize(&mut de);
    if let Some(why) = collector.abort.take() {
        return Err(ParseError::Shape(why));
    }
    let found = match outcome {
        Ok(found) => found,
        Err(error) if error.is_eof() => return Err(ParseError::Truncated),
        Err(error) if error.is_io() => return Err(ParseError::Io(io_reason(&error))),
        Err(error) => return Err(ParseError::Shape(shape_reason(&error))),
    };
    if !found {
        return Err(ParseError::Shape("no leaderboardRows list".into()));
    }
    // what follows the object is not looked at: a body that goes on is not a reason to refuse it
    collector.finish()
}

/// What a serde error says, without the position (it can quote content).
fn shape_reason(error: &serde_json::Error) -> String {
    use serde_json::error::Category;
    match error.classify() {
        Category::Syntax => "the body is not valid JSON".into(),
        Category::Data => "the body is not an object with a list of rows".into(),
        _ => "the body could not be read".into(),
    }
}

fn io_reason(error: &serde_json::Error) -> String {
    let text = error.to_string();
    text.split(" at line ")
        .next()
        .unwrap_or("read error")
        .to_string()
}

/// [`parse`] of a byte slice.
pub fn parse_slice(bytes: &[u8]) -> Result<Board, ParseError> {
    parse(bytes)
}

/// What the host said about the file the last time: sent back so that an unchanged file costs
/// nothing.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Validators {
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

/// A file read in full.
#[derive(Debug, Clone, PartialEq)]
pub struct Fetched {
    pub board: Board,
    pub validators: Validators,
    /// bytes downloaded
    pub bytes: u64,
    pub took_ms: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// the file is as it was (HTTP 304)
    NotModified,
    Fresh(Box<Fetched>),
}

/// Why a read gave nothing. The text is for the person.
#[derive(Debug, Clone, PartialEq)]
pub enum FetchError {
    /// the switch is off, or the address is not the one this reader may ask
    Refused(String),
    /// the connection failed
    Network(String),
    /// the host answered another status than 200 or 304
    Status(u16),
    TooLarge,
    Timeout,
    Parse(ParseError),
}

impl std::fmt::Display for FetchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FetchError::Refused(why) => f.write_str(why),
            FetchError::Network(why) => {
                write!(f, "the leaderboard host could not be reached ({why})")
            }
            FetchError::Status(code) => write!(f, "the leaderboard host answered HTTP {code}"),
            FetchError::TooLarge => write!(
                f,
                "the leaderboard file is larger than {} MiB",
                MAX_BODY_BYTES / (1024 * 1024)
            ),
            FetchError::Timeout => write!(
                f,
                "the leaderboard did not arrive within {} s",
                FETCH_TIMEOUT.as_secs()
            ),
            FetchError::Parse(error) => error.fmt(f),
        }
    }
}

/// Where the file is fetched from. Only the official address exists in a build of the binaries.
#[derive(Debug, Clone, PartialEq, Default)]
pub enum Source {
    /// [`crate::endpoints::LEADERBOARD_URL`], behind its gate
    #[default]
    Official,
    /// Tests only: a mock on 127.0.0.1 (`http://127.0.0.1:<port>`), asked for `/Mainnet/leaderboard`
    #[cfg(feature = "test-endpoints")]
    Loopback(String),
}

impl Source {
    fn url(&self) -> Result<String, FetchError> {
        match self {
            Source::Official => {
                crate::endpoints::check_leaderboard_url(crate::endpoints::LEADERBOARD_URL)
                    .map_err(|e| FetchError::Refused(e.to_string()))?;
                Ok(crate::endpoints::LEADERBOARD_URL.to_string())
            }
            #[cfg(feature = "test-endpoints")]
            Source::Loopback(base) => {
                let url = format!("{}/Mainnet/leaderboard", base.trim_end_matches('/'));
                crate::endpoints::check_loopback_url(&url)
                    .map_err(|e| FetchError::Refused(e.to_string()))?;
                Ok(url)
            }
        }
    }

    fn is_official(&self) -> bool {
        matches!(self, Source::Official)
    }
}

/// Reads the file from `source`, as a conditional request when `have` knows it. The whole read
/// (connection, download, parse) is bounded by [`FETCH_TIMEOUT`] and [`MAX_BODY_BYTES`].
pub async fn fetch(source: &Source, have: &Validators) -> Result<Outcome, FetchError> {
    let url = source.url()?;
    match tokio::time::timeout(FETCH_TIMEOUT, fetch_inner(source, &url, have)).await {
        Ok(result) => result,
        Err(_) => Err(FetchError::Timeout),
    }
}

/// A reader over the chunks the download task sends: the parse runs on a thread of its own and
/// never holds more than the chunks in flight.
struct Chunks {
    rx: tokio::sync::mpsc::Receiver<Vec<u8>>,
    current: Vec<u8>,
    at: usize,
}

impl Read for Chunks {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        while self.at >= self.current.len() {
            match self.rx.blocking_recv() {
                Some(next) => {
                    self.current = next;
                    self.at = 0;
                }
                None => return Ok(0),
            }
        }
        let n = out.len().min(self.current.len() - self.at);
        out[..n].copy_from_slice(&self.current[self.at..self.at + n]);
        self.at += n;
        Ok(n)
    }
}

async fn fetch_inner(source: &Source, url: &str, have: &Validators) -> Result<Outcome, FetchError> {
    let started = std::time::Instant::now();
    let mut builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(FETCH_TIMEOUT)
        .user_agent(concat!("kerf/", env!("CARGO_PKG_VERSION")))
        // a redirect could point anywhere: the one address is the whole allowance
        .redirect(reqwest::redirect::Policy::none());
    if !source.is_official() {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| FetchError::Network(e.to_string()))?;
    let mut request = client.get(url).header("Accept", "application/json");
    if let Some(etag) = &have.etag {
        request = request.header("If-None-Match", etag);
    }
    if let Some(since) = &have.last_modified {
        request = request.header("If-Modified-Since", since);
    }
    let mut response = request
        .send()
        .await
        .map_err(|e| FetchError::Network(short_error(&e)))?;
    let status = response.status().as_u16();
    if status == 304 {
        return Ok(Outcome::NotModified);
    }
    if status != 200 {
        return Err(FetchError::Status(status));
    }
    if response
        .content_length()
        .is_some_and(|length| length > MAX_BODY_BYTES)
    {
        return Err(FetchError::TooLarge);
    }
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.chars().take(200).collect::<String>())
    };
    let validators = Validators {
        etag: header("etag"),
        last_modified: header("last-modified"),
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    let parser = tokio::task::spawn_blocking(move || {
        parse(Chunks {
            rx,
            current: Vec::new(),
            at: 0,
        })
    });
    let mut bytes = 0u64;
    let mut failure: Option<FetchError> = None;
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                bytes += chunk.len() as u64;
                if bytes > MAX_BODY_BYTES {
                    failure = Some(FetchError::TooLarge);
                    break;
                }
                // the parse ended (it failed, or it has all it needs): no point in the rest
                if tx.send(chunk.to_vec()).await.is_err() {
                    break;
                }
            }
            Ok(None) => break,
            Err(_) => {
                failure = Some(FetchError::Network(
                    "the connection broke during the download".into(),
                ));
                break;
            }
        }
    }
    drop(tx);
    let parsed = parser
        .await
        .map_err(|e| FetchError::Network(format!("the reader stopped: {e}")))?;
    // what went wrong on the way is the cause; a parse that stopped short is its consequence
    if let Some(failure) = failure {
        return Err(failure);
    }
    let board = parsed.map_err(FetchError::Parse)?;
    Ok(Outcome::Fresh(Box::new(Fetched {
        board,
        validators,
        bytes,
        took_ms: started.elapsed().as_millis() as u64,
    })))
}

/// A transport error without the address in it (an address can carry a name the person chose).
fn short_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "timed out".into()
    } else if error.is_connect() {
        "connection failed".into()
    } else if error.is_body() || error.is_decode() {
        "the connection broke during the download".into()
    } else {
        "request failed".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A trimmed copy of the real file of 2026-12-11 (nine rows of the 48,000, chosen to cover
    /// the shapes: a named account, a nameless one, a dormant one with a large all-time profit, a
    /// small one, a loss, an account without a month's volume).
    pub(crate) const FIXTURE: &str = include_str!("testdata/leaderboard-sample.json");

    #[test]
    fn the_sample_of_the_real_file_reads() {
        let board = parse_slice(FIXTURE.as_bytes()).unwrap();
        assert_eq!(board.scanned, 9);
        assert_eq!(board.skipped, 0);
        let week = board.ranking(Window::Week);
        assert!(!week.is_empty());
        // best profit first
        assert!(week.windows(2).all(|pair| pair[0].pnl >= pair[1].pnl));
        assert!(week.iter().all(|row| row.pnl > 0.0));
        assert!(week
            .iter()
            .all(|row| row.account_value >= MIN_ACCOUNT_VALUE_USD));
        // the account of the sample with a name gives it, cleaned up
        assert!(week
            .iter()
            .any(|row| row.name.as_deref() == Some("Oven Knight")));
        // an account that took its money out (a tiny value) or stopped trading is not ranked
        for window in Window::ALL {
            let ranking = board.ranking(window);
            assert!(ranking
                .iter()
                .all(|row| row.account_value >= MIN_ACCOUNT_VALUE_USD));
        }
    }

    #[test]
    fn a_window_is_ranked_by_its_own_profit() {
        let board = parse_slice(FIXTURE.as_bytes()).unwrap();
        let day: Vec<_> = board
            .ranking(Window::Day)
            .iter()
            .map(|r| r.address)
            .collect();
        let all_time: Vec<_> = board
            .ranking(Window::AllTime)
            .iter()
            .map(|r| r.address)
            .collect();
        assert_ne!(day, all_time, "the windows rank differently");
        for window in Window::ALL {
            let ranking = board.ranking(window);
            assert!(ranking.windows(2).all(|p| p[0].pnl >= p[1].pnl));
        }
    }

    fn row(address: &str, value: &str, perf: [(&str, &str, &str); 4], name: &str) -> String {
        let windows: Vec<String> = perf
            .iter()
            .zip(["day", "week", "month", "allTime"])
            .map(|((pnl, roi, vlm), w)| {
                format!(r#"["{w}", {{"pnl": "{pnl}", "roi": "{roi}", "vlm": "{vlm}"}}]"#)
            })
            .collect();
        format!(
            r#"{{"ethAddress": "{address}", "accountValue": "{value}", "windowPerformances": [{}], "prize": 0, "displayName": {name}}}"#,
            windows.join(",")
        )
    }

    fn address(n: u8) -> String {
        format!("0x{}", format!("{n:02x}").repeat(20))
    }

    fn board_of(rows: &[String]) -> String {
        format!(r#"{{"leaderboardRows": [{}]}}"#, rows.join(","))
    }

    fn simple(n: u8, week_pnl: &str) -> String {
        row(
            &address(n),
            "50000",
            [
                ("1", "0.1", "1000"),
                (week_pnl, "0.1", "1000"),
                ("1", "0.1", "1000"),
                ("1", "0.1", "1000"),
            ],
            "null",
        )
    }

    #[test]
    fn only_the_best_are_kept_in_order() {
        let rows: Vec<String> = (1..=120u8)
            .map(|n| simple(n, &format!("{}", 1000 + (n as u32 * 37) % 1000)))
            .collect();
        let board = parse_slice(board_of(&rows).as_bytes()).unwrap();
        let week = board.ranking(Window::Week);
        assert_eq!(week.len(), KEEP);
        assert!(week.windows(2).all(|p| p[0].pnl >= p[1].pnl));
        let best = (1..=120u32).map(|n| 1000 + (n * 37) % 1000).max().unwrap() as f64;
        assert_eq!(week[0].pnl, best);
        // the same file always gives the same board
        assert_eq!(board, parse_slice(board_of(&rows).as_bytes()).unwrap());
    }

    #[test]
    fn unknown_fields_and_windows_are_ignored_and_numbers_may_be_numbers() {
        let body = r#"{"generatedAt": 5, "leaderboardRows": [
            {"ethAddress": "0xabababababababababababababababababababab", "accountValue": 50000.5,
             "windowPerformances": [["day", {"pnl": 10, "roi": 0.5, "vlm": 99, "new": 1}],
                                    ["fortnight", {"pnl": "9"}]],
             "prize": 3, "displayName": "  Name\twith   spaces  ", "extra": {"a": [1,2,3]}}],
            "more": null}"#;
        let board = parse_slice(body.as_bytes()).unwrap();
        let day = board.ranking(Window::Day);
        assert_eq!(day.len(), 1);
        assert_eq!(day[0].name.as_deref(), Some("Name with spaces"));
        assert_eq!(day[0].pnl, 10.0);
        assert_eq!(day[0].roi, 0.5);
        assert_eq!(day[0].account_value, 50000.5);
    }

    #[test]
    fn names_are_cleaned_and_an_email_is_dropped() {
        assert_eq!(clean_name("  Oven   Knight "), Some("Oven Knight".into()));
        assert_eq!(clean_name("a\u{0}b\nc"), Some("a b c".into()));
        assert_eq!(clean_name("someone@example.com"), None);
        assert_eq!(clean_name("   "), None);
        let long = "x".repeat(80);
        assert_eq!(clean_name(&long).unwrap().chars().count(), NAME_CHARS);
    }

    /// One row in a thousand that does not read is skipped; a file in which the rows do not read
    /// is a changed shape.
    #[test]
    fn a_bad_row_is_skipped_and_a_changed_shape_gives_nothing() {
        let mut rows: Vec<String> = (1..=40u8).map(|n| simple(n, "2000")).collect();
        rows.push(r#"{"ethAddress": null}"#.into());
        let board = parse_slice(board_of(&rows).as_bytes()).unwrap();
        assert_eq!((board.scanned, board.skipped), (41, 1));

        // every field renamed: nothing reads
        let renamed = board_of(
            &(1..=40u8)
                .map(|n| simple(n, "2000").replace("ethAddress", "address"))
                .collect::<Vec<_>>(),
        );
        assert!(matches!(
            parse_slice(renamed.as_bytes()),
            Err(ParseError::Shape(_))
        ));
        // the list renamed
        let list = board_of(&rows).replace("leaderboardRows", "rows");
        assert!(matches!(
            parse_slice(list.as_bytes()),
            Err(ParseError::Shape(why)) if why.contains("leaderboardRows")
        ));
        // 10 % bad
        let mut tenth: Vec<String> = (1..=36u8).map(|n| simple(n, "2000")).collect();
        tenth.extend((0..4).map(|_| r#"{"x": 1}"#.to_string()));
        assert!(matches!(
            parse_slice(board_of(&tenth).as_bytes()),
            Err(ParseError::Shape(why)) if why.contains("4 of 40")
        ));
    }

    #[test]
    fn broken_and_truncated_bodies_give_no_board() {
        let whole = board_of(&(1..=30u8).map(|n| simple(n, "2000")).collect::<Vec<_>>());
        for cut in [1, 20, whole.len() / 2, whole.len() - 3] {
            let result = parse_slice(&whole.as_bytes()[..cut]);
            assert!(
                matches!(result, Err(ParseError::Truncated)),
                "cut at {cut}: {result:?}"
            );
        }
        for body in [
            "",
            "null",
            "[]",
            "[1,2,3]",
            "{}",
            r#"{"leaderboardRows": {}}"#,
            r#"{"leaderboardRows": 5}"#,
            r#"{"leaderboardRows": []}"#,
            r#"{"leaderboardRows": [1, 2, 3]}"#,
            "<html><body>503 Service Unavailable</body></html>",
            "\u{0}\u{1}\u{2}",
            r#"{"leaderboardRows": [{"ethAddress": "0x1"}]"#,
        ] {
            assert!(parse_slice(body.as_bytes()).is_err(), "{body:?}");
        }
        // a hostile nesting depth is refused, not followed
        let deep = format!(
            r#"{{"leaderboardRows": [{}1{}]}}"#,
            "[".repeat(5_000),
            "]".repeat(5_000)
        );
        assert!(parse_slice(deep.as_bytes()).is_err());
    }

    #[test]
    fn nothing_ranks_a_loss_a_small_account_or_a_silent_one() {
        let rows = vec![
            // a loss everywhere
            row(
                &address(1),
                "90000",
                [
                    ("-5", "0", "9"),
                    ("-5", "0", "9"),
                    ("-5", "0", "9"),
                    ("-5", "0", "9"),
                ],
                "null",
            ),
            // too small
            row(
                &address(2),
                "9999",
                [
                    ("5", "0", "9"),
                    ("5", "0", "9"),
                    ("5", "0", "9"),
                    ("5", "0", "9"),
                ],
                "null",
            ),
            // no volume in the day, week and month: dormant
            row(
                &address(3),
                "90000",
                [
                    ("0", "0", "0"),
                    ("0", "0", "0"),
                    ("0", "0", "0"),
                    ("500000", "9", "9"),
                ],
                "null",
            ),
            // the one that counts
            row(
                &address(4),
                "90000",
                [
                    ("5", "0", "9"),
                    ("5", "0", "9"),
                    ("5", "0", "9"),
                    ("5", "0", "9"),
                ],
                r#""Fine""#,
            ),
        ];
        let board = parse_slice(board_of(&rows).as_bytes()).unwrap();
        for window in Window::ALL {
            let ranking = board.ranking(window);
            assert_eq!(ranking.len(), 1, "{window:?}");
            assert_eq!(ranking[0].name.as_deref(), Some("Fine"));
        }
    }

    /// Whatever is done to the real sample - bytes flipped, cut, doubled, shuffled in - the parse
    /// answers (a board or a reason) and never panics.
    #[test]
    fn damaged_files_never_panic() {
        let original = FIXTURE.as_bytes();
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for round in 0..3_000 {
            let mut bytes = original.to_vec();
            match round % 4 {
                0 => {
                    for _ in 0..(1 + next() % 8) {
                        let at = (next() as usize) % bytes.len();
                        bytes[at] = next() as u8;
                    }
                }
                1 => bytes.truncate((next() as usize) % bytes.len()),
                2 => {
                    let at = (next() as usize) % bytes.len();
                    let chunk = bytes[at..bytes.len().min(at + 200)].to_vec();
                    bytes.splice(at..at, chunk);
                }
                _ => {
                    let (a, b) = (
                        (next() as usize) % bytes.len(),
                        (next() as usize) % bytes.len(),
                    );
                    bytes.swap(a, b);
                }
            }
            let _ = parse_slice(&bytes);
        }
    }

    #[test]
    fn the_window_names_are_stable() {
        assert_eq!(Window::AllTime.source_name(), "allTime");
        assert_eq!(Window::AllTime.name(), "all_time");
        assert_eq!(
            serde_json::to_string(&Window::AllTime).unwrap(),
            "\"all_time\""
        );
        assert_eq!(
            serde_json::from_str::<Window>("\"month\"").unwrap(),
            Window::Month
        );
        assert_eq!(Window::default(), Window::Week);
    }

    #[test]
    fn a_refused_source_names_the_switch() {
        let _gate = crate::endpoints::TEST_LEADERBOARD_GATE
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        crate::endpoints::set_leaderboard(false);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let error = runtime
            .block_on(fetch(&Source::Official, &Validators::default()))
            .unwrap_err();
        assert!(matches!(&error, FetchError::Refused(why) if why.contains("--allow-top-traders")));
        assert!(error.to_string().contains("Top traders is off"));
    }
}

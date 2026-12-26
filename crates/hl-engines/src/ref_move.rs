// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the leading venues did a moment ago, for the rules' `reference_move` trigger ("BTC moved
//! 15 bps on Binance within 2 s"). A pure state machine: the desk hands it every mid of a leader
//! on a venue with its time, and asks for the move over a window. Nothing here reads a clock or
//! reaches the network, so the window math is tested with explicit times.
//!
//! Each (venue, market) keeps a short track of 25 ms buckets (the lowest and the highest mid of the
//! bucket and when they were seen), a bounded few hundred entries however fast the venue quotes.
//! The move over a window is the distance from the lowest (or highest) mid inside the window to
//! the latest one: "the price is now 15 bps above where it was 2 s ago at the lowest".
//!
//! **Whose clock.** A quote that carries the venue's own event time (`E` of Binance's USD-M
//! futures `bookTicker`) is placed on the track at THAT time, moved onto the desk's clock by the
//! smallest delay the stream has shown ([`RefTrack::push_timed`]). So a socket that stalls and
//! then hands over four seconds of quotes in six milliseconds puts them where they happened, four
//! seconds apart: a slow drift stays a slow drift, and a real impulse right after a pause is read
//! on its first quotes, with no blind interval. A frame older than one already seen is dropped,
//! and a frame that was delivered late (buffered) is history, not a signal: no move is acted on
//! until a fresh frame arrives. A quote without a venue time (Coinbase's ticker, Binance's spot
//! `bookTicker`) is placed at its arrival, and only for those the desk does not judge speed for
//! [`BACKLOG_SETTLE_MS`] after a hole in its own data.

use std::collections::{HashMap, VecDeque};

use serde::{Deserialize, Serialize};

/// A venue a `reference_move` trigger reads; `any` is whichever of the four moves first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefVenue {
    Binance,
    Coinbase,
    Bybit,
    Okx,
    Any,
}

impl RefVenue {
    /// The venues that have a feed of their own (`Any` stands for all of them).
    pub const FEEDS: [RefVenue; 4] = [
        RefVenue::Binance,
        RefVenue::Coinbase,
        RefVenue::Bybit,
        RefVenue::Okx,
    ];

    pub fn name(self) -> &'static str {
        match self {
            RefVenue::Binance => "Binance",
            RefVenue::Coinbase => "Coinbase",
            RefVenue::Bybit => "Bybit",
            RefVenue::Okx => "OKX",
            RefVenue::Any => "any venue",
        }
    }

    /// Whether a quote of `feed` counts for a trigger that reads `self`.
    pub fn covers(self, feed: RefVenue) -> bool {
        self == RefVenue::Any || self == feed
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MoveDirection {
    Up,
    Down,
    Either,
}

pub const MIN_MOVE_BPS: f64 = 1.0;
pub const MAX_MOVE_BPS: f64 = 2_000.0;
pub const MIN_MOVE_WINDOW_MS: u64 = 100;
pub const MAX_MOVE_WINDOW_MS: u64 = 30_000;
/// Enabled rules may follow at most this many leading markets (each one is up to four connections).
pub const MAX_LEADER_COINS: usize = 3;
/// The words of a trigger whose feeds are off.
pub const NEEDS_FEEDS: &str = "needs Read-Only Market Feeds";

const BUCKET_MS: u64 = 25;
/// A leader that has been silent this long (or for the whole window, if that is longer) has no
/// reading: a frozen feed must not look like a calm market.
const STALE_MS: u64 = 3_000;
/// A silence between two quotes of a leader that is at least this long is a gap worth noting.
const GAP_MS: u64 = 1_000;
/// What tells a drained backlog from a leader that was merely quiet: this many quotes within
/// `BURST_MS` of the first one after the gap. A quiet market that wakes up quotes at the pace of
/// its trades; a socket that was stuck hands over everything it held at once.
const BURST_QUOTES: u32 = 3;
const BURST_MS: u64 = 20;
/// After a gap longer than the window, the quotes of the first moments are not a baseline. A feed
/// that stuttered delivers what it missed in one burst: seconds of the venue's price path land
/// within milliseconds of the desk's clock, and a move that took ten seconds would read as one
/// that took ten milliseconds. Only for a stream WITHOUT a venue timestamp (Coinbase's ticker,
/// Binance's spot `bookTicker`): there the desk cannot tell, so it does not judge speed across a
/// hole in its own data. A stream with event times needs no such pause (see the module notes).
pub const BACKLOG_SETTLE_MS: u64 = 250;
/// A frame with a venue time that reached the desk this much later than the stream's own best
/// delay was buffered on the way: it is placed in the past where it belongs and no move is acted
/// on from it.
pub const LATE_FRAME_MS: u64 = 250;
/// The estimate of the venue clock against the desk's is the smallest delay seen, let go by this
/// much a second: a route that became slower for good is followed within seconds, a stall of a
/// few seconds changes nothing that matters next to [`LATE_FRAME_MS`].
const CLOCK_CREEP_MS_PER_S: u64 = 10;
/// Binance, Bybit and OKX quote in USDT, Coinbase in USD, Hyperliquid settles in USDC. When a
/// USDT venue stands this far from Coinbase on the same asset, the difference is the stablecoin,
/// not the asset: that venue's moves are not read while Coinbase quotes.
pub const QUOTE_GAP_BPS: f64 = 50.0;

#[derive(Debug, Clone, Copy)]
struct Bucket {
    start: u64,
    lo: f64,
    lo_ms: u64,
    hi: f64,
    hi_ms: u64,
}

/// The move of a leader over a window.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MoveReading {
    /// how far the latest mid is above the lowest one of the window, bps (0 or more)
    pub up_bps: f64,
    /// how far it is below the highest one, bps (0 or more)
    pub down_bps: f64,
    pub last: f64,
    pub age_ms: u64,
}

impl MoveReading {
    /// The move the direction asks for, signed (down is negative for `Either`'s larger one).
    pub fn moved(&self, direction: MoveDirection) -> f64 {
        match direction {
            MoveDirection::Up => self.up_bps,
            MoveDirection::Down => self.down_bps,
            MoveDirection::Either => self.up_bps.max(self.down_bps),
        }
    }

    /// The signed move for a reading line: +12.3 up, -12.3 down.
    pub fn signed(&self, direction: MoveDirection) -> f64 {
        match direction {
            MoveDirection::Up => self.up_bps,
            MoveDirection::Down => -self.down_bps,
            MoveDirection::Either => {
                if self.up_bps >= self.down_bps {
                    self.up_bps
                } else {
                    -self.down_bps
                }
            }
        }
    }
}

/// The venue's clock as the desk knows it from a stream that stamps its frames.
#[derive(Debug, Clone, Copy)]
struct VenueClock {
    /// the desk's clock minus the venue's: the smallest (arrival - event) seen, crept forward
    offset_ms: i64,
    /// up to when the creep has been counted (an arrival time)
    crept_to_ms: u64,
    /// the newest event time seen
    last_event_ms: u64,
    /// how much later than the stream's best the last frame arrived
    late_ms: u64,
}

/// One leader on one venue.
#[derive(Debug, Clone, Default)]
pub struct RefTrack {
    buckets: VecDeque<Bucket>,
    last_mid: f64,
    last_ms: u64,
    /// the last gap of `GAP_MS` or more: how long it was, and when the quotes came back
    gap_ms: u64,
    resumed_ms: u64,
    /// quotes that arrived within `BURST_MS` of `resumed_ms`, the first included
    burst: u32,
    /// set while the track is fed with the venue's own event times
    clock: Option<VenueClock>,
}

impl RefTrack {
    /// Notes a mid that reached the desk at `t_ms`, from a stream without a venue time. A time
    /// before the last one (a clock that stepped back) counts as the last one's time.
    pub fn push(&mut self, t_ms: u64, mid: f64) {
        self.clock = None;
        self.note(t_ms, mid);
    }

    /// Notes a mid the venue stamped with `event_ms` (its own clock) and that reached the desk at
    /// `arrival_ms`. It goes on the track at the time it HAPPENED, on the desk's clock: the event
    /// time plus the smallest delay this stream has shown. A frame older than one already seen
    /// (a replay, a reordered buffer) is dropped. Answers whether the frame was taken.
    pub fn push_timed(&mut self, arrival_ms: u64, event_ms: u64, mid: f64) -> bool {
        if !(mid.is_finite() && mid > 0.0) || event_ms == 0 {
            return false;
        }
        let delay = arrival_ms as i64 - event_ms as i64;
        let mut clock = match self.clock {
            Some(clock) => clock,
            None => VenueClock {
                offset_ms: delay,
                crept_to_ms: arrival_ms,
                last_event_ms: 0,
                late_ms: 0,
            },
        };
        if event_ms < clock.last_event_ms {
            return false;
        }
        let crept = arrival_ms.saturating_sub(clock.crept_to_ms) / 1_000;
        if crept > 0 {
            clock.offset_ms += (crept * CLOCK_CREEP_MS_PER_S) as i64;
            clock.crept_to_ms += crept * 1_000;
        }
        clock.offset_ms = clock.offset_ms.min(delay);
        clock.last_event_ms = event_ms;
        let happened = (event_ms as i64 + clock.offset_ms).max(0) as u64;
        clock.late_ms = arrival_ms.saturating_sub(happened);
        self.clock = Some(clock);
        self.note(happened, mid);
        true
    }

    /// Whether the track is read on the venue's event times.
    pub fn is_timed(&self) -> bool {
        self.clock.is_some()
    }

    fn note(&mut self, t_ms: u64, mid: f64) {
        if !(mid.is_finite() && mid > 0.0) {
            return;
        }
        let t_ms = t_ms.max(self.last_ms);
        if self.last_ms > 0 && t_ms - self.last_ms >= GAP_MS {
            self.gap_ms = t_ms - self.last_ms;
            self.resumed_ms = t_ms;
            self.burst = 1;
        } else if self.resumed_ms > 0 && t_ms < self.resumed_ms + BURST_MS {
            self.burst = self.burst.saturating_add(1);
        }
        let start = t_ms - t_ms % BUCKET_MS;
        match self.buckets.back_mut() {
            Some(bucket) if bucket.start == start => {
                if mid < bucket.lo {
                    bucket.lo = mid;
                    bucket.lo_ms = t_ms;
                }
                if mid > bucket.hi {
                    bucket.hi = mid;
                    bucket.hi_ms = t_ms;
                }
            }
            _ => self.buckets.push_back(Bucket {
                start,
                lo: mid,
                lo_ms: t_ms,
                hi: mid,
                hi_ms: t_ms,
            }),
        }
        while self
            .buckets
            .front()
            .is_some_and(|b| b.start + MAX_MOVE_WINDOW_MS + BUCKET_MS < t_ms)
        {
            self.buckets.pop_front();
        }
        self.last_mid = mid;
        self.last_ms = t_ms;
    }

    pub fn last_ms(&self) -> u64 {
        self.last_ms
    }

    /// The move over the last `window_ms` as of `now_ms`; `None` while the leader has not quoted
    /// or went quiet.
    pub fn reading(&self, now_ms: u64, window_ms: u64) -> Option<MoveReading> {
        if self.last_ms == 0 {
            return None;
        }
        let age_ms = now_ms.saturating_sub(self.last_ms);
        if age_ms > window_ms.max(STALE_MS) {
            return None;
        }
        let mut from = now_ms.saturating_sub(window_ms);
        let calm = MoveReading {
            up_bps: 0.0,
            down_bps: 0.0,
            last: self.last_mid,
            age_ms,
        };
        if let Some(clock) = self.clock {
            // Read on the venue's clock: every quote stands where it happened, so a drained
            // backlog needs no settling time. Only a frame that came late is no signal: it says
            // where the leader WAS; the move is judged on the next frame that arrives fresh.
            if clock.late_ms > LATE_FRAME_MS {
                return Some(calm);
            }
        } else if self.gap_ms > window_ms
            && self.burst >= BURST_QUOTES
            && self.resumed_ms + window_ms > now_ms
        {
            // No venue time. Back from a hole longer than the window: what arrived in the first
            // moments may be the backlog of the hole, compressed. No move is read until it has
            // settled, and nothing of it is a baseline afterwards. (A hole shorter than the window
            // needs nothing: the quote before it is inside the window in truth as well.)
            let settled = self.resumed_ms + BACKLOG_SETTLE_MS;
            if now_ms < settled {
                // where the leader is, and no move to act on yet
                return Some(calm);
            }
            from = from.max(settled);
        }
        let (mut lo, mut hi) = (self.last_mid, self.last_mid);
        for bucket in self.buckets.iter().rev() {
            if bucket.start + BUCKET_MS <= from {
                break;
            }
            if bucket.lo_ms >= from {
                lo = lo.min(bucket.lo);
            }
            if bucket.hi_ms >= from {
                hi = hi.max(bucket.hi);
            }
        }
        Some(MoveReading {
            up_bps: (self.last_mid / lo - 1.0) * 10_000.0,
            down_bps: (1.0 - self.last_mid / hi) * 10_000.0,
            last: self.last_mid,
            age_ms,
        })
    }
}

/// Every leader the desk follows, and whether the read-only feeds are on at all.
#[derive(Debug, Clone, Default)]
pub struct RefBoard {
    allowed: bool,
    tracks: HashMap<(RefVenue, String), RefTrack>,
}

impl RefBoard {
    /// The desk says whether the reference feeds are on. Switched off, every track is forgotten: a
    /// quote from before the pause must never count once they are on again.
    pub fn set_allowed(&mut self, on: bool) {
        if !on {
            self.tracks.clear();
        }
        self.allowed = on;
    }

    pub fn allowed(&self) -> bool {
        self.allowed
    }

    /// A mid of `coin` on the venue `feed` (never `Any`); ignored while the feeds are off.
    pub fn push(&mut self, feed: RefVenue, coin: &str, t_ms: u64, mid: f64) {
        self.push_at(feed, coin, t_ms, None, mid);
    }

    /// [`RefBoard::push`] with the venue's own time of the quote when its stream carries one
    /// (`event_ms`): the track then reads the move on the venue's clock ([`RefTrack::push_timed`]).
    pub fn push_at(
        &mut self,
        feed: RefVenue,
        coin: &str,
        arrival_ms: u64,
        event_ms: Option<u64>,
        mid: f64,
    ) {
        if !self.allowed || feed == RefVenue::Any {
            return;
        }
        let track = self.tracks.entry((feed, coin.to_string())).or_default();
        match event_ms {
            Some(event_ms) => {
                track.push_timed(arrival_ms, event_ms, mid);
            }
            None => track.push(arrival_ms, mid),
        }
    }

    /// Whether the leader `coin` on `feed` is read on the venue's event times.
    pub fn is_timed(&self, feed: RefVenue, coin: &str) -> bool {
        self.tracks
            .get(&(feed, coin.to_string()))
            .is_some_and(RefTrack::is_timed)
    }

    /// The tracks of leaders no rule follows any more are dropped.
    pub fn keep_only(&mut self, wanted: &[(RefVenue, String)]) {
        self.tracks
            .retain(|(venue, coin), _| wanted.iter().any(|(v, c)| v == venue && c == coin));
    }

    /// A fresh last mid of `coin` on `feed`.
    fn fresh_mid(&self, feed: RefVenue, coin: &str, now_ms: u64) -> Option<f64> {
        self.tracks
            .get(&(feed, coin.to_string()))
            .filter(|t| t.last_ms > 0 && now_ms.saturating_sub(t.last_ms) <= STALE_MS)
            .map(|t| t.last_mid)
    }

    /// How far the USDT venue `feed` stands from Coinbase's USD price of the same asset, in bps
    /// (positive: above). `None` for Coinbase itself and while either side has no fresh quote.
    pub fn quote_gap_of(&self, feed: RefVenue, coin: &str, now_ms: u64) -> Option<f64> {
        if feed == RefVenue::Coinbase || feed == RefVenue::Any {
            return None;
        }
        let usd = self.fresh_mid(RefVenue::Coinbase, coin, now_ms)?;
        let usdt = self.fresh_mid(feed, coin, now_ms)?;
        Some((usdt / usd - 1.0) * 10_000.0)
    }

    /// The widest such gap over the USDT venues followed for `coin`, with its venue.
    pub fn widest_quote_gap(&self, coin: &str, now_ms: u64) -> Option<(RefVenue, f64)> {
        RefVenue::FEEDS
            .iter()
            .filter_map(|feed| Some((*feed, self.quote_gap_of(*feed, coin, now_ms)?)))
            .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
    }

    /// The best reading over the venues a trigger reads: the venue that moved most in the
    /// direction asked, with its reading. `None` while none of them has one.
    pub fn best(
        &self,
        venue: RefVenue,
        coin: &str,
        direction: MoveDirection,
        now_ms: u64,
        window_ms: u64,
    ) -> Option<(RefVenue, MoveReading)> {
        let mut best: Option<(RefVenue, MoveReading)> = None;
        for feed in RefVenue::FEEDS.iter().filter(|f| venue.covers(**f)) {
            // a USDT venue far from Coinbase's USD price: the stablecoin moved, not the asset
            if self
                .quote_gap_of(*feed, coin, now_ms)
                .is_some_and(|gap| gap.abs() > QUOTE_GAP_BPS)
            {
                continue;
            }
            let Some(reading) = self
                .tracks
                .get(&(*feed, coin.to_string()))
                .and_then(|t| t.reading(now_ms, window_ms))
            else {
                continue;
            };
            if best.is_none_or(|(_, b)| reading.moved(direction) > b.moved(direction)) {
                best = Some((*feed, reading));
            }
        }
        best
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A track fed `(t_ms, mid)` pairs.
    fn track(samples: &[(u64, f64)]) -> RefTrack {
        let mut track = RefTrack::default();
        for (t, mid) in samples {
            track.push(*t, *mid);
        }
        track
    }

    fn up(track: &RefTrack, now: u64, window: u64) -> f64 {
        track.reading(now, window).unwrap().up_bps
    }

    #[test]
    fn the_move_is_measured_from_the_lowest_mid_of_the_window() {
        // 100.00 -> 100.10 over a second: 10 bps
        let t = track(&[(10_000, 100.0), (10_500, 100.05), (11_000, 100.10)]);
        let r = t.reading(11_000, 2_000).unwrap();
        assert!((r.up_bps - 10.0).abs() < 1e-6, "{r:?}");
        assert!(r.down_bps.abs() < 1e-9);
        // a window of 400 ms only sees the last two samples' span (the 100.05 is 500 ms old)
        assert!(up(&t, 11_000, 400).abs() < 1e-9);
        // a window of 600 ms sees 100.05 and 100.10
        assert!((up(&t, 11_000, 600) - 4.995).abs() < 1e-2);
    }

    #[test]
    fn a_fall_is_down_and_either_takes_the_larger() {
        let t = track(&[(5_000, 100.0), (5_300, 99.9), (5_600, 99.85)]);
        let r = t.reading(5_600, 1_000).unwrap();
        assert!((r.down_bps - 15.0).abs() < 1e-6, "{r:?}");
        assert!(r.up_bps.abs() < 1e-9);
        assert!((r.moved(MoveDirection::Down) - 15.0).abs() < 1e-6);
        assert!(r.moved(MoveDirection::Up).abs() < 1e-9);
        assert!((r.moved(MoveDirection::Either) - 15.0).abs() < 1e-6);
        assert!(r.signed(MoveDirection::Either) < 0.0 && r.signed(MoveDirection::Down) < 0.0);
        assert!(r.signed(MoveDirection::Up) >= 0.0);
    }

    #[test]
    fn a_sample_leaves_the_window_exactly_when_it_is_older_than_it() {
        let t = track(&[(1_000, 100.0), (2_900, 100.2)]);
        // 1.9 s apart: a 2 s window holds both ...
        assert!((up(&t, 2_900, 2_000) - 20.0).abs() < 1e-6);
        // ... a 1.5 s window only the latest
        assert!(up(&t, 2_900, 1_500).abs() < 1e-9);
        // and the same window at 3_000 ms (the first sample is exactly 2 s old: still inside)
        assert!((up(&t, 3_000, 2_000) - 20.0).abs() < 1e-6);
        // one ms later it is out
        assert!(up(&t, 3_001, 2_000).abs() < 1e-9);
    }

    #[test]
    fn a_v_shape_counts_from_its_bottom() {
        // down 20 bps then back up 12: the move up is 12, the move down is 8 from the top
        let t = track(&[(0, 100.0), (100, 99.9), (200, 99.8), (300, 99.92)]);
        let r = t.reading(300, 1_000).unwrap();
        assert!((r.up_bps - 12.024).abs() < 1e-2, "{r:?}");
        assert!((r.down_bps - 8.0).abs() < 1e-6, "{r:?}");
    }

    #[test]
    fn a_silent_leader_has_no_reading_and_a_quiet_one_reads_zero() {
        let t = track(&[(1_000, 100.0)]);
        // 500 ms of silence inside a 1 s window: the price held
        let held = t.reading(1_500, 1_000).unwrap();
        assert!(held.up_bps.abs() < 1e-9 && held.down_bps.abs() < 1e-9);
        // silent for longer than the longest of the window and 3 s: no reading
        assert!(t.reading(4_100, 1_000).is_none());
        assert!(t.reading(4_000, 1_000).is_some());
        // a long window waits for itself
        assert!(t.reading(8_000, 10_000).is_some());
        assert!(RefTrack::default().reading(5_000, 1_000).is_none());
    }

    #[test]
    fn bad_prices_and_a_clock_that_stepped_back_do_no_harm() {
        let mut t = RefTrack::default();
        for bad in [f64::NAN, 0.0, -3.0, f64::INFINITY] {
            t.push(1_000, bad);
        }
        assert!(t.reading(1_000, 1_000).is_none());
        t.push(2_000, 100.0);
        t.push(1_500, 100.1); // earlier than the last: counted at 2_000
        assert_eq!(t.last_ms(), 2_000);
        assert!(t.reading(2_000, 1_000).is_some());
    }

    #[test]
    fn the_track_stays_small_however_fast_the_venue_quotes() {
        let mut t = RefTrack::default();
        // 1,000 quotes a second for two minutes
        for i in 0..120_000u64 {
            t.push(i, 100.0 + (i % 7) as f64 * 0.001);
        }
        assert!(
            t.buckets.len() <= ((MAX_MOVE_WINDOW_MS + 2 * BUCKET_MS) / BUCKET_MS) as usize + 1,
            "{}",
            t.buckets.len()
        );
    }

    #[test]
    fn the_board_picks_the_venue_that_moved_most_and_forgets_when_the_feeds_go_off() {
        let mut board = RefBoard::default();
        // off: nothing is kept
        board.push(RefVenue::Binance, "BTC", 1_000, 100.0);
        assert!(board
            .best(RefVenue::Any, "BTC", MoveDirection::Up, 1_000, 1_000)
            .is_none());
        board.set_allowed(true);
        board.push(RefVenue::Binance, "BTC", 1_000, 100.0);
        board.push(RefVenue::Binance, "BTC", 1_400, 100.05);
        board.push(RefVenue::Coinbase, "BTC", 1_000, 100.0);
        board.push(RefVenue::Coinbase, "BTC", 1_400, 100.12);
        board.push(RefVenue::Bybit, "ETH", 1_000, 10.0);
        let (venue, reading) = board
            .best(RefVenue::Any, "BTC", MoveDirection::Up, 1_400, 1_000)
            .unwrap();
        assert_eq!(venue, RefVenue::Coinbase);
        assert!((reading.up_bps - 12.0).abs() < 1e-6);
        // a trigger on one venue reads only that venue
        let (venue, reading) = board
            .best(RefVenue::Binance, "BTC", MoveDirection::Up, 1_400, 1_000)
            .unwrap();
        assert_eq!(venue, RefVenue::Binance);
        assert!((reading.up_bps - 5.0).abs() < 1e-6);
        assert!(board
            .best(RefVenue::Okx, "BTC", MoveDirection::Up, 1_400, 1_000)
            .is_none());
        assert!(board
            .best(RefVenue::Any, "SOL", MoveDirection::Up, 1_400, 1_000)
            .is_none());
        // the leaders no rule wants any more go
        board.keep_only(&[(RefVenue::Binance, "BTC".to_string())]);
        assert!(board
            .best(RefVenue::Coinbase, "BTC", MoveDirection::Up, 1_400, 1_000)
            .is_none());
        assert!(board
            .best(RefVenue::Binance, "BTC", MoveDirection::Up, 1_400, 1_000)
            .is_some());
        // feeds off: every track is forgotten
        board.set_allowed(false);
        board.set_allowed(true);
        assert!(board
            .best(RefVenue::Binance, "BTC", MoveDirection::Up, 1_400, 1_000)
            .is_none());
    }
}

#[cfg(test)]
mod stutter_tests {
    use super::*;

    /// A feed stutters: nothing for four seconds, then the backlog of those four seconds arrives
    /// within a few milliseconds - a slow 30 bps drift that the desk's clock sees as one instant.
    /// Over a 2 s window that is no reading for the first 250 ms and, after it, a move measured
    /// from the settled price only. Without the guard it would read as 30 bps in 6 ms.
    #[test]
    fn a_backlog_after_a_stutter_is_not_a_fast_move() {
        let mut track = RefTrack::default();
        for i in 0..40u64 {
            track.push(10_000 + i * 25, 100.0);
        }
        // silence from 10 975 to 15 000, then seven quotes of the drift within 6 ms
        for (i, mid) in [100.05, 100.10, 100.15, 100.20, 100.25, 100.28, 100.30]
            .into_iter()
            .enumerate()
        {
            track.push(15_000 + i as u64, mid);
        }
        for at in [15_006, 15_200] {
            let held = track.reading(at, 2_000).expect("the leader is quoting");
            assert_eq!(
                (held.up_bps, held.down_bps),
                (0.0, 0.0),
                "the backlog is no move to act on: {held:?}"
            );
            assert_eq!(held.last, 100.30);
        }
        // quotes go on at the new level: settled, and calm
        for i in 0..20u64 {
            track.push(15_260 + i * 25, 100.30);
        }
        let calm = track.reading(15_760, 2_000).expect("a reading again");
        assert!(calm.up_bps < 0.5 && calm.down_bps < 0.5, "{calm:?}");
        // a real move after the stutter is seen at once
        track.push(15_800, 100.50);
        let moved = track.reading(15_800, 2_000).unwrap();
        assert!((moved.up_bps - 19.9).abs() < 0.2, "{moved:?}");
        // well after the hole the whole window counts again
        for i in 0..100u64 {
            track.push(16_000 + i * 25, 100.50);
        }
        assert!(track.reading(18_500, 2_000).unwrap().up_bps < 0.5);
    }

    /// A leader that was merely quiet and then moves is read at once: its quotes come at the pace
    /// of the market (here 100 ms apart), not as one drained buffer.
    #[test]
    fn a_quiet_leader_that_wakes_up_is_read_at_once() {
        let mut track = RefTrack::default();
        for i in 0..20u64 {
            track.push(10_000 + i * 25, 100.0);
        }
        // four seconds of nothing, then two quotes 100 ms apart, 18 bps up
        track.push(14_500, 99.99);
        track.push(14_600, 100.17);
        let reading = track.reading(14_600, 1_000).expect("judged at once");
        assert!((reading.up_bps - 18.0).abs() < 0.1, "{reading:?}");
    }

    /// A hole shorter than the window changes nothing: the quote before it is inside the window
    /// in truth as well, so a jump across it is a real move within the window.
    #[test]
    fn a_short_gap_inside_the_window_still_reads_the_jump() {
        let mut track = RefTrack::default();
        for i in 0..20u64 {
            track.push(10_000 + i * 25, 100.0);
        }
        // 800 ms of quiet (a calm leader), then the jump
        track.push(11_300, 100.20);
        let reading = track.reading(11_300, 2_000).expect("judged at once");
        assert!((reading.up_bps - 20.0).abs() < 0.1, "{reading:?}");
    }

    /// USDT against USD. Binance and Bybit quote 80 bps under Coinbase (the stablecoin slipped)
    /// and drop further: with Coinbase quoting and flat, `any venue` does not fire on them. Close
    /// to Coinbase again, they are read as before.
    #[test]
    fn a_usdt_venue_far_from_usd_is_not_read_while_coinbase_quotes() {
        let mut board = RefBoard::default();
        board.set_allowed(true);
        let feed = |board: &mut RefBoard, venue: RefVenue, from: u64, mids: &[f64]| {
            for (i, mid) in mids.iter().enumerate() {
                board.push(venue, "BTC", from + i as u64 * 50, *mid);
            }
        };
        let flat = [100_000.0; 20];
        feed(&mut board, RefVenue::Coinbase, 10_000, &flat);
        // 80 bps under, then 20 bps more within the window
        let mut slipping = vec![99_200.0; 10];
        slipping.extend([99_150.0, 99_100.0, 99_050.0, 99_000.0, 99_000.0]);
        feed(&mut board, RefVenue::Binance, 10_000, &slipping);
        feed(&mut board, RefVenue::Bybit, 10_000, &slipping);
        let now = 10_950;
        let (venue, gap) = board.widest_quote_gap("BTC", now).unwrap();
        assert!(
            venue != RefVenue::Coinbase && gap < -QUOTE_GAP_BPS,
            "{venue:?} {gap}"
        );
        let (best, reading) = board
            .best(RefVenue::Any, "BTC", MoveDirection::Either, now, 2_000)
            .unwrap();
        assert_eq!(best, RefVenue::Coinbase, "only the USD venue is read");
        assert!(reading.moved(MoveDirection::Either) < 0.5);
        assert_eq!(
            board.best(RefVenue::Binance, "BTC", MoveDirection::Down, now, 2_000),
            None,
            "a rule on Binance alone has no reading while the gap lasts"
        );
        // without the guard this is what it would have fired on
        let mut unguarded = RefTrack::default();
        for (i, mid) in slipping.iter().enumerate() {
            unguarded.push(10_000 + i as u64 * 50, *mid);
        }
        assert!(unguarded.reading(now, 2_000).unwrap().down_bps > 19.0);
        // back within 50 bps of Coinbase: read again, and its move counts
        let mut near = vec![99_900.0; 10];
        near.extend([99_850.0, 99_800.0, 99_750.0]);
        feed(&mut board, RefVenue::Binance, 11_000, &near);
        feed(&mut board, RefVenue::Coinbase, 11_000, &[100_000.0; 13]);
        let (best, reading) = board
            .best(RefVenue::Any, "BTC", MoveDirection::Down, 11_650, 2_000)
            .unwrap();
        assert_eq!(best, RefVenue::Binance);
        assert!(reading.down_bps > 14.0, "{reading:?}");
        // without Coinbase there is nothing to compare with: the venue is read as it is
        let mut alone = RefBoard::default();
        alone.set_allowed(true);
        feed(&mut alone, RefVenue::Binance, 10_000, &slipping);
        assert!(alone
            .best(RefVenue::Any, "BTC", MoveDirection::Down, now, 2_000)
            .is_some());
        assert_eq!(alone.widest_quote_gap("BTC", now), None);
    }
}

#[cfg(test)]
mod event_time_tests {
    use super::*;

    /// The stream's usual delay: the venue stamps a frame and the desk has it 40 ms later.
    const DELAY: u64 = 40;

    /// Steady quotes at `mid`, one every 25 ms, each delivered `DELAY` after its event time.
    fn steady(track: &mut RefTrack, from: u64, quotes: u64, mid: f64) {
        for i in 0..quotes {
            let arrival = from + i * 25;
            assert!(track.push_timed(arrival, arrival - DELAY, mid));
        }
    }

    /// A socket stalls for four seconds and then hands over what it held within six
    /// milliseconds: seven frames whose EVENT times are spread over those four seconds, a slow
    /// drift of 20 bps. On the venue's clock that is what it was - about 10 bps in the last two
    /// seconds - and at no moment a fast move: nothing a 15 bps / 2 s rule fires on. Read by
    /// arrival, the same frames would be 20 bps within 6 ms.
    #[test]
    fn a_buffered_backlog_with_old_event_times_is_no_fast_move() {
        let mut track = RefTrack::default();
        steady(&mut track, 10_000, 40, 100.0);
        // events at 11.0 s .. 14.96 s, all arriving at 15.000 .. 15.006
        let backlog = [
            (11_000, 100.00),
            (11_700, 100.03),
            (12_400, 100.06),
            (13_100, 100.10),
            (13_800, 100.14),
            (14_500, 100.18),
            (14_960, 100.20),
        ];
        let mut worst: f64 = 0.0;
        for (i, (event, mid)) in backlog.into_iter().enumerate() {
            let arrival = 15_000 + i as u64;
            assert!(track.push_timed(arrival, event, mid));
            // a frame more than three seconds old gives no reading at all; a late one, no move
            let moved = track
                .reading(arrival, 2_000)
                .map_or(0.0, |r| r.moved(MoveDirection::Either));
            worst = worst.max(moved);
            if i < backlog.len() - 1 {
                assert_eq!(moved, 0.0, "frame {i} came late: history, not a signal");
            }
        }
        assert!(
            worst < 15.0,
            "no reading of the backlog reaches a 15 bps rule: {worst}"
        );
        // the last frame is fresh (its event is 40 ms old): it reads the true last two seconds
        let fresh = track.reading(15_006, 2_000).unwrap();
        assert!(
            (fresh.up_bps - 10.0).abs() < 1.5,
            "100.10 at 13.1 s -> 100.20: about 10 bps in the venue's last 2 s ({fresh:?})"
        );
        // and the whole drift is there over a window that holds it: 20 bps in 5 s, as it happened
        let whole = track.reading(15_006, 5_000).unwrap();
        assert!((whole.up_bps - 20.0).abs() < 0.5, "{whole:?}");

        // the same frames on a stream without event times: 20 bps seen within 6 ms of the desk's
        // clock - held back only by the 250 ms pause this stream does not need
        let mut untimed = RefTrack::default();
        for i in 0..40u64 {
            untimed.push(10_000 + i * 25, 100.0);
        }
        for (i, (_, mid)) in backlog.into_iter().enumerate() {
            untimed.push(15_000 + i as u64, mid);
        }
        assert!(!untimed.is_timed() && track.is_timed());
        let blind = untimed.reading(15_006, 2_000).unwrap();
        assert_eq!((blind.up_bps, blind.down_bps), (0.0, 0.0));
    }

    /// A hole of four seconds (the connection dropped: its frames are gone), and right after it a
    /// real impulse: four fresh frames 5 ms apart, 24 bps up. On the venue's clock it is read on
    /// those very frames. The stream without event times is blind here for 250 ms: three quotes
    /// within 20 ms after a long gap look like a drained buffer to it.
    #[test]
    fn a_real_impulse_right_after_a_pause_is_read_at_once() {
        let impulse = [
            (15_000, 100.00),
            (15_005, 100.08),
            (15_010, 100.16),
            (15_015, 100.24),
        ];
        let mut track = RefTrack::default();
        steady(&mut track, 10_000, 40, 100.0);
        let mut fired_at = None;
        for (arrival, mid) in impulse {
            assert!(track.push_timed(arrival, arrival - DELAY, mid));
            let reading = track.reading(arrival, 2_000).unwrap();
            if fired_at.is_none() && reading.up_bps >= 15.0 {
                fired_at = Some(arrival);
            }
        }
        assert_eq!(
            fired_at,
            Some(15_010),
            "16 bps on the third frame, 10 ms into the impulse: no settling time"
        );
        let reading = track.reading(15_015, 2_000).unwrap();
        assert!((reading.up_bps - 24.0).abs() < 0.1, "{reading:?}");

        // without event times: nothing for the first 250 ms
        let mut untimed = RefTrack::default();
        for i in 0..40u64 {
            untimed.push(10_000 + i * 25, 100.0);
        }
        for (arrival, mid) in impulse {
            untimed.push(arrival, mid);
        }
        for at in [15_015, 15_100, 15_249] {
            let blind = untimed.reading(at, 2_000).unwrap();
            assert_eq!((blind.up_bps, blind.down_bps), (0.0, 0.0), "at {at}");
        }
    }

    /// A frame older than one already seen is dropped: a replay or a reordered buffer cannot
    /// move the track back. The same event time again is taken (several updates in one ms).
    #[test]
    fn a_frame_older_than_the_last_event_is_dropped() {
        let mut track = RefTrack::default();
        steady(&mut track, 10_000, 4, 100.0);
        assert!(track.push_timed(10_200, 10_150, 100.10));
        assert!(!track.push_timed(10_201, 10_100, 90.0), "older: dropped");
        assert!(
            !track.push_timed(10_202, 0, 90.0),
            "no time at all: dropped"
        );
        assert!(!track.push_timed(10_203, 10_160, f64::NAN));
        assert!(
            track.push_timed(10_204, 10_150, 100.11),
            "the same ms: taken"
        );
        let reading = track.reading(10_204, 1_000).unwrap();
        assert!((reading.last - 100.11).abs() < 1e-9);
        assert!(
            reading.down_bps < 0.1,
            "the 90.0 never entered: {reading:?}"
        );
    }

    /// The desk's clock and the venue's need not agree: only the stream's own best delay counts.
    /// A desk clock five seconds behind reads the same moves, and a route that became slower for
    /// good is followed within seconds instead of leaving the leader unread.
    #[test]
    fn the_venue_clock_is_measured_not_assumed() {
        // the desk's clock is 5 s behind the venue's: arrival < event
        let mut track = RefTrack::default();
        for i in 0..40u64 {
            let arrival = 10_000 + i * 25;
            assert!(track.push_timed(arrival, arrival + 5_000, 100.0));
        }
        assert!(track.push_timed(11_000, 16_000, 100.20));
        let reading = track.reading(11_000, 2_000).unwrap();
        assert!((reading.up_bps - 20.0).abs() < 0.1, "{reading:?}");

        // the route slows from 40 ms to 400 ms and stays there
        let mut track = RefTrack::default();
        steady(&mut track, 10_000, 40, 100.0);
        let mut readable_from = None;
        for i in 0..800u64 {
            // the venue goes on stamping every 25 ms; each frame now takes 400 ms to arrive
            let event = 10_960 + i * 25;
            let arrival = event + 400;
            let mid = if i % 2 == 0 { 100.0 } else { 100.2 };
            assert!(track.push_timed(arrival, event, mid));
            let reading = track.reading(arrival, 2_000).unwrap();
            if readable_from.is_none() && reading.moved(MoveDirection::Either) > 15.0 {
                readable_from = Some(arrival - 11_360);
            }
        }
        let after = readable_from.expect("the slower route is read again");
        assert!(
            (5_000..=15_000).contains(&after),
            "late frames are not read at first, and the estimate follows within seconds: {after} ms"
        );
    }

    /// The board takes a quote with or without a venue time, per venue.
    #[test]
    fn the_board_reads_each_venue_on_the_clock_its_stream_has() {
        let mut board = RefBoard::default();
        board.set_allowed(true);
        for i in 0..40u64 {
            let arrival = 10_000 + i * 25;
            board.push_at(
                RefVenue::Binance,
                "BTC",
                arrival,
                Some(arrival - DELAY),
                100.0,
            );
            board.push_at(RefVenue::Coinbase, "BTC", arrival, None, 100.0);
        }
        assert!(board.is_timed(RefVenue::Binance, "BTC"));
        assert!(!board.is_timed(RefVenue::Coinbase, "BTC"));
        assert!(!board.is_timed(RefVenue::Binance, "ETH"));
        board.push_at(RefVenue::Binance, "BTC", 11_050, Some(11_010), 100.2);
        let (venue, reading) = board
            .best(RefVenue::Any, "BTC", MoveDirection::Up, 11_050, 2_000)
            .unwrap();
        assert_eq!(venue, RefVenue::Binance);
        assert!((reading.up_bps - 20.0).abs() < 0.1, "{reading:?}");
    }
}

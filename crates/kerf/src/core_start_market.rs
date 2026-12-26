// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The market a desk comes up on, and what happens when that market is dead.
//!
//! A desk with no market picked yet takes the first of [`START_MARKETS`] the exchange lists: BTC,
//! the market a newcomer looks for first, whose book is the deepest and alive round the clock (the
//! first screen then shows no HIP-3 jargon; the HIP-3 tab and its fees stay in the market list).
//! A pick that is not BTC (BTC unlisted or delisted, or a list a test sets) is watched once, at the
//! start, because a market can be listed and dead: on testnet `xyz:NVDA` is, its book has a bid at
//! 247 and an ask at 500, nothing trades, and `candleSnapshot` answers `[]` - a desk that came up
//! on it showed a chart with nothing on it. When the pick's book has no bid or no ask, or a spread
//! no one could trade across, a few seconds after the book answered, or when its candle history
//! comes back empty, the desk opens BTC instead and says why in one line.
//!
//! What is never done: it happens at the start only (the first pick of a core, the first
//! [`WATCH_MS`] of it), once, and never over a market a person picked (any `select` ends the
//! watch); nothing moves when BTC itself is missing or is the pick already.
//!
//! The selected market is not kept between starts: nothing writes it into the config, the
//! standing files, the layouts or the page's local storage, so there is no restored market, only
//! the default.

use super::*;

/// The markets a desk comes up on without a choice, in order of preference (the first that is
/// listed and not delisted). BTC first: what a newcomer looks for, the deepest book, alive at every
/// hour. The two HIP-3 markets that used to lead are still the fallbacks of a venue without BTC.
pub(super) const START_MARKETS: [&str; 4] = ["BTC", "ETH", "xyz:NVDA", "xyz:XYZ100"];
/// What a dead start market is traded away for.
pub(super) const FALLBACK_MARKET: &str = "BTC";
/// The book is judged this long after its first frame: the `l2` snapshot follows a `bbo`.
pub(super) const START_BOOK_GRACE_MS: u64 = 3_000;
/// The pick is watched for this long (the page asks for its candles within seconds of opening).
pub(super) const WATCH_MS: u64 = 45_000;
/// A spread of this many basis points (10 %) is no market: nobody can trade across it.
pub(super) const DEAD_SPREAD_BPS: f64 = 1_000.0;

/// The watch over the market the desk picked by default.
#[derive(Debug, Default, Clone, PartialEq)]
pub(super) enum StartWatch {
    /// Nothing to watch: a person picked a market, the watch is over, or there is nowhere to go.
    #[default]
    Off,
    Watching {
        coin: String,
        picked_ms: u64,
        /// when the first book frame of the market came in
        book_ms: Option<u64>,
        /// the book was judged and was healthy
        book_ok: bool,
    },
}

impl Core {
    /// The market a desk with none picked comes up on: the first of the preferred list that is
    /// listed and live, else the first market there is.
    pub(super) fn default_start_market(&self) -> String {
        let fallback = self
            .universe
            .markets
            .first()
            .map(|m| m.coin.clone())
            .unwrap_or_default();
        self.start_preferred
            .iter()
            .find(|c| self.universe.get(c).is_some_and(|m| !m.is_delisted))
            .cloned()
            .unwrap_or(fallback)
    }

    /// Starts the watch over the default pick, once per core. Called when the pick was made.
    pub(super) fn arm_start_market(&mut self, now: u64) {
        if std::mem::replace(&mut self.start_watch_done, true) {
            return;
        }
        let fallback_live = self
            .universe
            .get(FALLBACK_MARKET)
            .is_some_and(|m| !m.is_delisted);
        if self.selected == FALLBACK_MARKET || !fallback_live {
            return;
        }
        self.start_watch = StartWatch::Watching {
            coin: self.selected.clone(),
            picked_ms: now,
            book_ms: None,
            book_ok: false,
        };
    }

    /// A person picked a market: the default is theirs from now on.
    pub(super) fn end_start_watch(&mut self) {
        self.start_watch = StartWatch::Off;
    }

    /// The first frame of the watched market's book.
    pub(super) fn start_watch_book(&mut self, coin: &str, now: u64) {
        if let StartWatch::Watching {
            coin: watched,
            book_ms,
            ..
        } = &mut self.start_watch
        {
            if watched == coin && book_ms.is_none() {
                *book_ms = Some(now);
            }
        }
    }

    /// Once a second: judges the book a few seconds after it answered, and lets the watch run out.
    pub(super) fn start_market_tick(&mut self, now: u64) {
        let StartWatch::Watching {
            coin,
            picked_ms,
            book_ms,
            book_ok,
        } = self.start_watch.clone()
        else {
            return;
        };
        if now.saturating_sub(picked_ms) > WATCH_MS {
            self.start_watch = StartWatch::Off;
            return;
        }
        if book_ok {
            return;
        }
        let Some(at) = book_ms else { return };
        if now.saturating_sub(at) < self.start_grace_ms {
            return;
        }
        match self.dead_book_reason(&coin) {
            Some(why) => self.open_fallback_market(&coin, &why, now),
            None => {
                if let StartWatch::Watching { book_ok, .. } = &mut self.start_watch {
                    *book_ok = true;
                }
            }
        }
    }

    /// A candle snapshot of the watched market came back: an empty one is a dead market.
    pub(super) fn start_watch_candles(&mut self, coin: &str, empty: bool, now: u64) {
        let StartWatch::Watching { coin: watched, .. } = &self.start_watch else {
            return;
        };
        if empty && watched == coin {
            let coin = coin.to_string();
            self.open_fallback_market(&coin, "has no candles", now);
        }
    }

    /// Why the book of `coin` is no market, if it is none.
    fn dead_book_reason(&self, coin: &str) -> Option<String> {
        let book = self.books.get(coin)?;
        match (book.best_bid(), book.best_ask()) {
            (Some(_), Some(_)) => {
                let spread = book.spread_bps()?;
                (spread >= DEAD_SPREAD_BPS)
                    .then(|| format!("has a spread of {spread:.0} bps, no one can trade across it"))
            }
            _ => Some("has no two-sided book".to_string()),
        }
    }

    /// Opens the fallback market in place of the dead start market, with the line that says why
    /// (`why` finishes "start market X ...").
    fn open_fallback_market(&mut self, dead: &str, why: &str, now: u64) {
        self.start_watch = StartWatch::Off;
        let name = self.display_name(dead);
        let text = format!(
            "start market {name} {why} on {}: opened {FALLBACK_MARKET}",
            self.network
        );
        tracing::info!("{text}");
        self.log_exec(
            "meta",
            "meta",
            "",
            text,
            format!("opened {FALLBACK_MARKET}"),
            true,
            Timing::default(),
        );
        self.selected = FALLBACK_MARKET.to_string();
        self.apply_selection(now);
    }
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Order flow signals of one market, updated on every book and every print without allocating:
//!
//! * Weighted order book imbalance (OBI): `(B - A) / (B + A)` over the top levels, each level's
//!   size weighted by `2^(-distance / half_life)` with its distance from the mid in bps, so the
//!   touch counts most. In `[-1, +1]`: positive when the bids outweigh the asks.
//! * VPIN (volume-synchronized probability of informed trading): the prints are poured into
//!   buckets of equal dollar volume; each full bucket's `|buy - sell| / volume` goes into a ring
//!   and VPIN is the ring's mean. Hyperliquid names the aggressor of every print, so the split is
//!   exact (no bulk classification). In `[0, 1]`: near 0 balanced flow, near 1 one-sided flow.
//! * Absorption at the touch: aggressive volume into the best bid (or ask) of at least `ratio`
//!   times the most size shown there during the window, while the price held within one tick and
//!   the shown size stayed at least `hold` of its high (the level refilled or a hidden order
//!   stood behind it). A bid that absorbs sells is support; an ask that absorbs buys, resistance.
//!
//! No I/O and no clock: the host feeds books and prints with its time.

use hl_core::book::{L2Book, Level};
use hl_core::px::to_f64;
use hl_core::ws::Trade;
use serde::Serialize;

/// Levels of each side the imbalance reads.
pub const OBI_LEVELS: usize = 10;
pub const OBI_HALF_LIFE_BPS: f64 = 5.0;
/// Full buckets VPIN averages over, at most.
pub const VPIN_MAX_BUCKETS: usize = 64;
/// The desk's VPIN is a fast one, for a resting order: buckets of two seconds of the market's
/// average volume, ten of them. A burst of informed flow trades many times the average, so it
/// fills most of the window within seconds.
pub const VPIN_DEFAULT_BUCKETS: usize = 10;
/// Seconds of a day's average volume in one bucket.
pub const VPIN_BUCKET_SECONDS: f64 = 2.0;
/// VPIN has no value with fewer full buckets than this.
pub const VPIN_MIN_BUCKETS: usize = 5;
/// The smallest bucket, USD.
pub const VPIN_MIN_BUCKET_USD: f64 = 1_000.0;
pub const ABSORPTION_WINDOW_MS: u64 = 3_000;
pub const ABSORPTION_RATIO: f64 = 2.0;
pub const ABSORPTION_HOLD: f64 = 0.5;
/// An absorption counts as current for this long.
pub const ABSORPTION_TTL_MS: u64 = 5_000;
/// Absorptions kept for the chart and the ladder.
pub const ABSORPTIONS_KEPT: usize = 16;

/// A side of the book.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BookSide {
    Bid,
    Ask,
}

/// Weighted imbalance of the top `levels` levels of each side; `None` without both sides or a
/// usable price.
pub fn weighted_obi(
    bids: &[Level],
    asks: &[Level],
    levels: usize,
    half_life_bps: f64,
) -> Option<f64> {
    let (best_bid, best_ask) = (to_f64(bids.first()?.px), to_f64(asks.first()?.px));
    let mid = (best_bid + best_ask) / 2.0;
    if !(mid > 0.0) || !mid.is_finite() || !(half_life_bps > 0.0) {
        return None;
    }
    let weigh = |side: &[Level]| -> f64 {
        side.iter()
            .take(levels)
            .map(|l| {
                let px = to_f64(l.px);
                let distance_bps = ((px - mid).abs() / mid) * 10_000.0;
                to_f64(l.sz) * px * (-(distance_bps / half_life_bps) * std::f64::consts::LN_2).exp()
            })
            .filter(|v| v.is_finite())
            .sum()
    };
    let (b, a) = (weigh(bids), weigh(asks));
    (b + a > 0.0).then(|| ((b - a) / (b + a)).clamp(-1.0, 1.0))
}

/// VPIN over equal-volume buckets, in a fixed ring.
#[derive(Debug, Clone)]
pub struct Vpin {
    bucket_usd: f64,
    window: usize,
    ring: [f64; VPIN_MAX_BUCKETS],
    len: usize,
    head: usize,
    sum: f64,
    buy: f64,
    sell: f64,
}

impl Vpin {
    /// Buckets of `bucket_usd` (at least [`VPIN_MIN_BUCKET_USD`]), averaged over the last
    /// `window` (1..=[`VPIN_MAX_BUCKETS`]).
    pub fn new(bucket_usd: f64, window: usize) -> Self {
        Vpin {
            bucket_usd: if bucket_usd.is_finite() {
                bucket_usd.max(VPIN_MIN_BUCKET_USD)
            } else {
                VPIN_MIN_BUCKET_USD
            },
            window: window.clamp(1, VPIN_MAX_BUCKETS),
            ring: [0.0; VPIN_MAX_BUCKETS],
            len: 0,
            head: 0,
            sum: 0.0,
            buy: 0.0,
            sell: 0.0,
        }
    }

    /// The bucket a market of `day_volume_usd` a day gets: [`VPIN_BUCKET_SECONDS`] of its average
    /// volume.
    pub fn bucket_for(day_volume_usd: f64) -> f64 {
        if day_volume_usd.is_finite() && day_volume_usd > 0.0 {
            (day_volume_usd / 86_400.0 * VPIN_BUCKET_SECONDS).max(VPIN_MIN_BUCKET_USD)
        } else {
            VPIN_MIN_BUCKET_USD
        }
    }

    pub fn bucket_usd(&self) -> f64 {
        self.bucket_usd
    }

    /// A print of `usd`, bought (`buy`) or sold by its aggressor; a print larger than what the
    /// bucket still takes fills it and spills into the next ones.
    pub fn on_print(&mut self, mut usd: f64, buy: bool) {
        if !(usd > 0.0) || !usd.is_finite() {
            return;
        }
        // a print of many buckets only fills the last `window` of them that count
        let cap = self.bucket_usd * (self.window + 1) as f64;
        if usd > cap {
            usd = cap;
        }
        while usd > 0.0 {
            let room = self.bucket_usd - self.buy - self.sell;
            let part = usd.min(room);
            if buy {
                self.buy += part;
            } else {
                self.sell += part;
            }
            usd -= part;
            if self.buy + self.sell >= self.bucket_usd * (1.0 - 1e-12) {
                let imbalance = ((self.buy - self.sell).abs() / self.bucket_usd).min(1.0);
                self.push(imbalance);
                self.buy = 0.0;
                self.sell = 0.0;
            }
        }
    }

    fn push(&mut self, value: f64) {
        if self.len == self.window {
            // the oldest of the window leaves
            let oldest = (self.head + VPIN_MAX_BUCKETS - self.window) % VPIN_MAX_BUCKETS;
            self.sum -= self.ring[oldest];
        } else {
            self.len += 1;
        }
        self.ring[self.head] = value;
        self.sum += value;
        self.head = (self.head + 1) % VPIN_MAX_BUCKETS;
    }

    /// The mean imbalance of the full buckets of the window; `None` with fewer than
    /// [`VPIN_MIN_BUCKETS`] of them.
    pub fn value(&self) -> Option<f64> {
        (self.len >= VPIN_MIN_BUCKETS.min(self.window))
            .then(|| (self.sum / self.len as f64).clamp(0.0, 1.0))
    }

    /// Full buckets in the window.
    pub fn buckets(&self) -> usize {
        self.len
    }

    /// How full the bucket being filled is, 0..1.
    pub fn filling(&self) -> f64 {
        ((self.buy + self.sell) / self.bucket_usd).clamp(0.0, 1.0)
    }
}

/// A level that absorbed aggressive flow.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct AbsorptionEvent {
    /// `bid`: buyers absorbed sells (support); `ask`: sellers absorbed buys (resistance)
    pub side: BookSide,
    pub px: f64,
    /// aggressive volume that hit the level in the window, USD
    pub hit_usd: f64,
    /// the most size the level showed in the window, USD
    pub shown_usd: f64,
    pub at_ms: u64,
}

#[derive(Debug, Clone, Copy, Default)]
struct Touch {
    px: f64,
    started_ms: u64,
    hit_usd: f64,
    shown_max: f64,
    shown_now: f64,
    fired: bool,
}

/// Absorption at the best bid and ask.
#[derive(Debug, Clone)]
pub struct Absorption {
    pub window_ms: u64,
    pub ratio: f64,
    pub hold: f64,
    /// the least aggressive volume that counts, USD
    pub min_hit_usd: f64,
    sides: [Touch; 2],
    tick: f64,
}

impl Absorption {
    pub fn new(min_hit_usd: f64) -> Self {
        Absorption {
            window_ms: ABSORPTION_WINDOW_MS,
            ratio: ABSORPTION_RATIO,
            hold: ABSORPTION_HOLD,
            min_hit_usd: min_hit_usd.max(0.0),
            sides: [Touch::default(); 2],
            tick: 0.0,
        }
    }

    fn index(side: BookSide) -> usize {
        match side {
            BookSide::Bid => 0,
            BookSide::Ask => 1,
        }
    }

    /// The best level of a side, `tick` the price step there.
    pub fn on_touch(&mut self, side: BookSide, px: f64, sz: f64, tick: f64, now_ms: u64) {
        if !(px > 0.0) || !px.is_finite() || !(tick > 0.0) {
            return;
        }
        self.tick = tick;
        let touch = &mut self.sides[Self::index(side)];
        let improved = match side {
            BookSide::Bid => px > touch.px + tick * 0.5,
            BookSide::Ask => px < touch.px - tick * 0.5,
        };
        let broke = match side {
            BookSide::Bid => px < touch.px - tick * 1.5,
            BookSide::Ask => px > touch.px + tick * 1.5,
        };
        let stale = now_ms.saturating_sub(touch.started_ms) > self.window_ms;
        if touch.px == 0.0 || improved || broke || stale {
            *touch = Touch {
                px,
                started_ms: now_ms,
                ..Touch::default()
            };
        }
        // the size shown at the level the window watches (a tick through it shows nothing there)
        touch.shown_now = if (px - touch.px).abs() <= tick * 0.5 {
            px * sz
        } else {
            0.0
        };
        touch.shown_max = touch.shown_max.max(touch.shown_now);
    }

    /// A print: a sell into the bid, a buy into the ask, counted at the level it hit.
    pub fn on_print(&mut self, px: f64, usd: f64, buy: bool) {
        if !(usd > 0.0) || !usd.is_finite() || !(self.tick > 0.0) {
            return;
        }
        let touch = &mut self.sides[Self::index(if buy { BookSide::Ask } else { BookSide::Bid })];
        if touch.px > 0.0 && (px - touch.px).abs() <= self.tick * 0.5 {
            touch.hit_usd += usd;
        }
    }

    /// An absorption that just completed on `side` (once per window of a level).
    pub fn check(&mut self, side: BookSide, now_ms: u64) -> Option<AbsorptionEvent> {
        let (ratio, hold, min_hit) = (self.ratio, self.hold, self.min_hit_usd);
        let touch = &mut self.sides[Self::index(side)];
        if touch.fired || touch.px <= 0.0 || touch.shown_max <= 0.0 {
            return None;
        }
        let absorbed = touch.hit_usd >= min_hit
            && touch.hit_usd >= ratio * touch.shown_max
            && touch.shown_now >= hold * touch.shown_max;
        if !absorbed {
            return None;
        }
        touch.fired = true;
        Some(AbsorptionEvent {
            side,
            px: touch.px,
            hit_usd: touch.hit_usd,
            shown_usd: touch.shown_max,
            at_ms: now_ms,
        })
    }
}

/// What the Smart Maker reads of a market's flow.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize)]
pub struct FlowSignals {
    pub obi: Option<f64>,
    pub vpin: Option<f64>,
    /// a side absorbed flow in the last [`ABSORPTION_TTL_MS`]
    pub absorbing: Option<BookSide>,
    pub at_ms: u64,
}

/// The order flow signals of one market.
#[derive(Debug, Clone)]
pub struct Microstructure {
    pub obi_levels: usize,
    pub obi_half_life_bps: f64,
    vpin: Vpin,
    absorption: Absorption,
    obi: Option<f64>,
    events: [Option<AbsorptionEvent>; ABSORPTIONS_KEPT],
    next_event: usize,
    last_ms: u64,
}

impl Microstructure {
    /// A market trading `day_volume_usd` a day; its absorptions count from one VPIN bucket of
    /// volume (at least $5,000).
    pub fn new(day_volume_usd: f64) -> Self {
        let bucket = Vpin::bucket_for(day_volume_usd);
        Microstructure {
            obi_levels: OBI_LEVELS,
            obi_half_life_bps: OBI_HALF_LIFE_BPS,
            vpin: Vpin::new(bucket, VPIN_DEFAULT_BUCKETS),
            absorption: Absorption::new(bucket.max(5_000.0)),
            obi: None,
            events: [None; ABSORPTIONS_KEPT],
            next_event: 0,
            last_ms: 0,
        }
    }

    /// A book of the market, its price step at the touch `tick`.
    pub fn on_book(&mut self, book: &L2Book, tick: f64, now_ms: u64) {
        self.obi = weighted_obi(
            &book.bids,
            &book.asks,
            self.obi_levels,
            self.obi_half_life_bps,
        );
        self.last_ms = now_ms;
        if let Some(best) = book.bids.first() {
            self.absorption.on_touch(
                BookSide::Bid,
                to_f64(best.px),
                to_f64(best.sz),
                tick,
                now_ms,
            );
        }
        if let Some(best) = book.asks.first() {
            self.absorption.on_touch(
                BookSide::Ask,
                to_f64(best.px),
                to_f64(best.sz),
                tick,
                now_ms,
            );
        }
        self.collect(now_ms);
    }

    /// A print of the market.
    pub fn on_trade(&mut self, trade: &Trade, now_ms: u64) {
        let buy = match trade.side.as_str() {
            "B" => true,
            "A" => false,
            _ => return,
        };
        let px = to_f64(trade.px);
        let usd = px * to_f64(trade.sz);
        self.vpin.on_print(usd, buy);
        self.absorption.on_print(px, usd, buy);
        self.last_ms = now_ms;
        self.collect(now_ms);
    }

    fn collect(&mut self, now_ms: u64) {
        for side in [BookSide::Bid, BookSide::Ask] {
            if let Some(event) = self.absorption.check(side, now_ms) {
                self.events[self.next_event] = Some(event);
                self.next_event = (self.next_event + 1) % ABSORPTIONS_KEPT;
            }
        }
    }

    pub fn obi(&self) -> Option<f64> {
        self.obi
    }

    pub fn vpin(&self) -> &Vpin {
        &self.vpin
    }

    /// The side that absorbed flow most recently, if within [`ABSORPTION_TTL_MS`].
    pub fn absorbing(&self, now_ms: u64) -> Option<BookSide> {
        self.events
            .iter()
            .flatten()
            .filter(|e| now_ms.saturating_sub(e.at_ms) <= ABSORPTION_TTL_MS)
            .max_by_key(|e| e.at_ms)
            .map(|e| e.side)
    }

    pub fn signals(&self, now_ms: u64) -> FlowSignals {
        FlowSignals {
            obi: self.obi,
            vpin: self.vpin.value(),
            absorbing: self.absorbing(now_ms),
            at_ms: now_ms,
        }
    }

    /// The absorptions kept, newest first.
    pub fn absorptions(&self) -> impl Iterator<Item = &AbsorptionEvent> {
        let mut list: [Option<&AbsorptionEvent>; ABSORPTIONS_KEPT] = [None; ABSORPTIONS_KEPT];
        for (i, slot) in list.iter_mut().enumerate() {
            let at = (self.next_event + ABSORPTIONS_KEPT - 1 - i) % ABSORPTIONS_KEPT;
            *slot = self.events[at].as_ref();
        }
        list.into_iter().flatten()
    }

    pub fn last_ms(&self) -> u64 {
        self.last_ms
    }
}

#[cfg(test)]
#[path = "microstructure_tests.rs"]
mod tests;

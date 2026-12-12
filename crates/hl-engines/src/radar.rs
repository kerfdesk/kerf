//! Edge Radar: a live scanner of every loaded market, validator perps and every HIP-3 deployer.
//!
//! Four kinds of signal:
//!
//! 1. Cross-deployer arb. The same underlying listed by several deployers (`xyz:NVDA`,
//!    `para:NVDA`, `io:NVDA`). Funding pulls every perp toward its own oracle, so what closes
//!    over time is the gap between the venues' premiums to their oracles. The raw price gap also
//!    holds the difference between the deployers' oracles (a structural basis that does not
//!    close); it is shown separately, and the trade direction (long the discounted venue, short
//!    the rich one) follows the premiums. When both oracles agree it is just "long the cheaper,
//!    short the dearer".
//! 2. Oracle dislocation: `mark - oracle` in bps. Funding pays whoever stands against it.
//! 3. Funding carry: the hourly rate annualized (`x 24 x 365`) and the side that receives it.
//! 4. Thin book / squeeze risk: the live spread against its own one-minute median, and how
//!    one-sided the visible depth is.
//!
//! Like the engines it is a pure state machine: the host feeds market data and asks for
//! snapshots; nothing here does I/O or reads a clock.
//!
//! Every number it hands out is finite and never a negative zero, whatever it was fed: a value
//! that cannot be a price, a rate or a size (NaN, an infinity, a negative price, a magnitude no
//! market has) is dropped where it comes in, as if it had not been sent.

use hl_core::book::L2Book;
use hl_core::builder::{FeeStamp, FeeTier};
use hl_core::hip3::{base_symbol, split_coin, AssetCtx};
use hl_core::px::to_f64;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

/// Hours in a year: Hyperliquid pays funding every hour.
pub const HOURS_PER_YEAR: f64 = 24.0 * 365.0;
/// Rows per category in a snapshot.
pub const MAX_ROWS: usize = 40;
/// Contexts older than this are ignored (the dex-wide stream refreshes about every 20 s).
const CTX_STALE_MS: u64 = 120_000;
/// A fast mid older than this falls back to the context mid.
const FAST_STALE_MS: u64 = 10_000;
/// Top of book older than this is not used for executable prices or spreads. Book streams push
/// only on change, so a quiet weekend book legitimately stays unchanged for many seconds; the
/// host clears every book when the feed disconnects ([`Radar::clear_books`]).
const BBO_STALE_MS: u64 = 60_000;
/// One spread sample per second, one minute kept.
const SPREAD_SAMPLES: usize = 60;
const MIN_SPREAD_SAMPLES: usize = 15;
/// Listings of "the same" underlying whose prices differ by more than this are not the same
/// contract (an ETF against its index, pre-IPO contracts quoted in different units by different
/// deployers, a memecoin sharing a stock's ticker). They are never shown as an arb: a "+1000%"
/// gap is a unit, not an opportunity.
pub const UNIT_MISMATCH_BAND: f64 = 0.25;

/// CAP flag: open interest at or above this share of the market's OI cap (new positions may be
/// refused, and a squeeze finds no fresh liquidity to absorb it).
pub const OI_CAP_NEAR: f64 = 0.9;
/// OI STRESS flag: a crowded market, with at least this much open interest...
pub const OI_STRESS_MIN_USD: f64 = 250_000.0;
/// ...worth at least this many days of volume...
pub const OI_STRESS_OI_PER_VOLUME: f64 = 2.0;
/// ...and a basis (bps) or funding rate (APR, percent) at least this large.
pub const OI_STRESS_BASIS_BPS: f64 = 50.0;
pub const OI_STRESS_FUNDING_APR_PCT: f64 = 50.0;

/// Open-interest warning of a market (see the constants above).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum OiFlag {
    #[serde(rename = "CAP")]
    Cap,
    #[serde(rename = "OI STRESS")]
    Stress,
}

/// `CAP` when open interest is near the market's cap; `OI STRESS` when a lot of open interest
/// (many days of volume) meets a large basis or funding rate, the set-up of a squeeze. A
/// heuristic, not a prediction.
pub fn oi_flag(
    oi_usd: f64,
    cap_usd: Option<f64>,
    volume_usd: f64,
    basis_bps: f64,
    funding_apr_pct: f64,
) -> Option<OiFlag> {
    if !(oi_usd > 0.0) || !oi_usd.is_finite() {
        return None;
    }
    if cap_usd.is_some_and(|cap| cap > 0.0 && oi_usd >= cap * OI_CAP_NEAR) {
        return Some(OiFlag::Cap);
    }
    let crowded =
        oi_usd >= OI_STRESS_MIN_USD && oi_usd >= OI_STRESS_OI_PER_VOLUME * volume_usd.max(0.0);
    let extreme = basis_bps.abs() >= OI_STRESS_BASIS_BPS
        || funding_apr_pct.abs() >= OI_STRESS_FUNDING_APR_PCT;
    (crowded && extreme).then_some(OiFlag::Stress)
}

/// Everything the radar knows about one market right now (the input of extension rules).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MarketFacts {
    pub coin: String,
    pub dex: String,
    pub hip3: bool,
    pub growth_mode: bool,
    /// isolated margin only: no cross-margin backstop, a squeeze ends in auto-deleveraging
    pub iso: bool,
    pub mark: f64,
    pub oracle: f64,
    pub mid: Option<f64>,
    pub dislocation_bps: Option<f64>,
    pub funding_apr_pct: f64,
    pub volume_usd: f64,
    pub oi_usd: f64,
    pub spread_bps: Option<f64>,
    pub oi_flag: Option<OiFlag>,
}

/// Fresh oracle and price of a market and of the other deployers listing the same underlying.
#[derive(Debug, Clone, PartialEq)]
pub struct PeerQuotes {
    pub oracle: f64,
    pub price: f64,
    /// `(oracle, price)` of every other listing with fresh data
    pub peers: Vec<(f64, f64)>,
}

/// Funding rate per hour (a fraction) -> simple annual rate in percent.
pub fn funding_apr_pct(hourly: f64) -> f64 {
    hourly * HOURS_PER_YEAR * 100.0
}

/// `(mark - oracle) / oracle` in bps. `None` without two usable prices (zero, negative, not
/// a number), or when they are so far apart that the ratio is not one.
pub fn dislocation_bps(mark: f64, oracle: f64) -> Option<f64> {
    (oracle > 0.0 && mark > 0.0)
        .then(|| (mark / oracle - 1.0) * 10_000.0)
        .filter(|bps| bps.is_finite())
}

/// Prices outside this range are no market's (the smallest tick is 1e-8, the largest price a
/// few million): they are dropped where they come in. Inside it every ratio of two prices and
/// every notional the radar computes stays finite.
const PRICE_RANGE: std::ops::RangeInclusive<f64> = 1e-12..=1e12;
/// Sizes, open interest and volumes beyond this are dropped the same way.
const MAX_QUANTITY: f64 = 1e18;
/// A funding rate or premium beyond 100 times the notional per hour is not a rate.
const MAX_RATE: f64 = 100.0;

/// A usable price, or 0 ("none published"), which every reader of a context already skips.
fn price_or_zero(px: f64) -> f64 {
    if PRICE_RANGE.contains(&px) {
        px
    } else {
        0.0
    }
}

/// A size, an open interest or a volume: finite, not negative, never `-0.0`.
fn quantity_or_zero(x: f64) -> f64 {
    if (0.0..=MAX_QUANTITY).contains(&x) {
        x + 0.0
    } else {
        0.0
    }
}

/// A context with every field usable: what cannot be a price, a size or a rate is cleared, so
/// nothing computed from the context can turn out NaN or infinite.
fn usable_ctx(ctx: &AssetCtx) -> AssetCtx {
    let rate = |x: f64| if x.abs() <= MAX_RATE { x + 0.0 } else { 0.0 };
    let price = |px: Option<f64>| px.filter(|px| PRICE_RANGE.contains(px));
    AssetCtx {
        mark_px: price_or_zero(ctx.mark_px),
        oracle_px: price_or_zero(ctx.oracle_px),
        mid_px: price(ctx.mid_px),
        funding: rate(ctx.funding),
        open_interest: quantity_or_zero(ctx.open_interest),
        day_ntl_vlm: quantity_or_zero(ctx.day_ntl_vlm),
        prev_day_px: price_or_zero(ctx.prev_day_px),
        premium: ctx.premium.filter(|p| p.abs() <= MAX_RATE).map(|p| p + 0.0),
        impact_bid: price(ctx.impact_bid),
        impact_ask: price(ctx.impact_ask),
    }
}

/// Static description of a market, from the universe.
#[derive(Debug, Clone, PartialEq)]
pub struct RadarMarket {
    pub coin: String,
    pub dex: String,
    pub hip3: bool,
    pub growth_mode: bool,
    /// all-in exchange taker fee (fraction of notional)
    pub taker_fee: f64,
    /// spot token index of the dex collateral (0 = USDC)
    pub collateral: u32,
    /// isolated margin only (`onlyIsolated`, or a margin mode without cross margin)
    pub isolated_only: bool,
    /// open-interest cap in USD, when the deployer publishes one
    pub oi_cap_usd: Option<f64>,
}

impl RadarMarket {
    /// The same market with a fee or a cap that cannot be one (negative, not a number) cleared.
    fn usable(mut self) -> Self {
        if !(0.0..=1.0).contains(&self.taker_fee) {
            self.taker_fee = 0.0;
        }
        self.oi_cap_usd = self.oi_cap_usd.filter(|cap| *cap > 0.0 && cap.is_finite());
        self
    }

    /// Key under which listings of the same underlying are grouped. HIP-3 names are normalized
    /// (`km:US500` and `xyz:SP500` are both `SP500`); validator perps keep their own ticker so
    /// the `SPX` memecoin is never taken for the S&P 500.
    fn group_key(&self) -> String {
        if self.hip3 {
            base_symbol(&self.coin)
        } else {
            split_coin(&self.coin).1.to_ascii_uppercase()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RadarClass {
    #[default]
    All,
    /// HIP-3 builder-deployed markets only.
    Hip3,
    /// Validator-operated crypto perps only.
    Crypto,
}

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct RadarFilter {
    #[serde(default)]
    pub class: RadarClass,
    /// Hide markets that traded less than this over 24 h (USD).
    #[serde(default)]
    pub min_volume_usd: f64,
}

#[derive(Debug, Clone, Default)]
struct Live {
    ctx: Option<AssetCtx>,
    ctx_ms: u64,
    /// the context came from the per-market stream (about 1 s) rather than the dex-wide one
    ctx_live: bool,
    mid: Option<f64>,
    fast_ms: u64,
    /// `(price, size)` of the best bid / ask
    bid: Option<(f64, f64)>,
    ask: Option<(f64, f64)>,
    bbo_ms: u64,
    /// resting USD within 10 bps of the mid (full books only)
    depth: Option<(f64, f64)>,
    depth_ms: u64,
    spreads: VecDeque<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ArbRow {
    /// canonical underlying, e.g. `NVDA`, `SP500`
    pub base: String,
    /// buy here: the venue trading lowest against its own oracle
    pub long: String,
    /// sell here: the venue trading highest against its own oracle
    pub short: String,
    pub long_px: f64,
    pub short_px: f64,
    /// raw price gap, short vs long, in bps
    pub gap_bps: f64,
    /// how far the two oracles themselves are apart, in bps (does not close)
    pub oracle_gap_bps: f64,
    /// premium of the short venue minus premium of the long venue, in bps: the part of the gap
    /// that funding works to close
    pub edge_bps: f64,
    /// the same edge at executable prices (sell the short venue's bid, buy the long venue's ask)
    pub exec_edge_bps: Option<f64>,
    /// `exec_edge_bps` after what taking both legs costs: each leg's exchange taker fee and
    /// KERF's builder fee, both at that leg's own tier (growth mode or standard)
    pub net_exec_bps: Option<f64>,
    /// funding the pair (long / short) collects per year on the leg notional; negative = pays
    pub funding_apr_pct: f64,
    pub long_growth: bool,
    pub short_growth: bool,
    pub same_collateral: bool,
    /// listings of this underlying with a usable price
    pub venues: usize,
    /// the smaller 24 h volume of the two legs
    pub volume_usd: f64,
    pub hip3: bool,
    /// age of the oldest input, ms
    pub age_ms: u64,
    pub long_iso: bool,
    pub short_iso: bool,
    /// the stronger OI warning of the two legs
    pub oi_flag: Option<OiFlag>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DislocationRow {
    pub coin: String,
    pub hip3: bool,
    pub growth_mode: bool,
    pub mark: f64,
    pub oracle: f64,
    pub dislocation_bps: f64,
    pub mid_dislocation_bps: Option<f64>,
    pub funding_apr_pct: f64,
    pub volume_usd: f64,
    pub oi_usd: f64,
    /// refreshed every second (per-market stream) rather than every ~20 s
    pub live: bool,
    pub age_ms: u64,
    pub iso: bool,
    pub oi_flag: Option<OiFlag>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FundingRow {
    pub coin: String,
    pub hip3: bool,
    pub growth_mode: bool,
    pub funding_hourly: f64,
    pub apr_pct: f64,
    /// "long" when shorts pay longs (negative funding), "short" otherwise
    pub earns: &'static str,
    pub premium_bps: Option<f64>,
    pub mark: f64,
    pub volume_usd: f64,
    pub oi_usd: f64,
    pub age_ms: u64,
    pub iso: bool,
    pub oi_flag: Option<OiFlag>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ThinRow {
    pub coin: String,
    pub hip3: bool,
    pub spread_bps: f64,
    pub median_spread_bps: Option<f64>,
    /// spread now / median of the last minute
    pub widening: Option<f64>,
    pub bid_usd: f64,
    pub ask_usd: f64,
    /// "book": resting USD within 10 bps of the mid; "top": best level only
    pub depth_source: &'static str,
    /// (bid - ask) / (bid + ask): +1 all bids, -1 all asks
    pub imbalance: f64,
    /// width of the exchange's impact prices, bps
    pub impact_width_bps: Option<f64>,
    pub oi_usd: f64,
    pub funding_apr_pct: f64,
    pub score: f64,
    pub iso: bool,
    pub oi_flag: Option<OiFlag>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RadarStats {
    pub markets: usize,
    pub with_ctx: usize,
    pub live_ctx: usize,
    pub with_bbo: usize,
    pub groups: usize,
    /// groups in which a listing was left out because its price is more than 25% away from
    /// the others (a different unit or contract)
    pub unit_mismatch_groups: usize,
    pub newest_ctx_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RadarSnapshot {
    pub filter: RadarFilter,
    pub arbs: Vec<ArbRow>,
    pub dislocations: Vec<DislocationRow>,
    pub funding: Vec<FundingRow>,
    pub thin: Vec<ThinRow>,
    pub stats: RadarStats,
}

pub struct Radar {
    markets: Vec<RadarMarket>,
    index: HashMap<String, usize>,
    live: Vec<Live>,
    /// indexes of markets sharing an underlying across at least two venues
    groups: Vec<(String, Vec<usize>)>,
    /// KERF's builder fee per fill, as a fraction of notional: (growth mode, standard)
    builder_fees: (f64, f64),
}

impl Radar {
    pub fn new(markets: Vec<RadarMarket>) -> Self {
        let markets: Vec<RadarMarket> = markets.into_iter().map(RadarMarket::usable).collect();
        let index: HashMap<String, usize> = markets
            .iter()
            .enumerate()
            .map(|(i, m)| (m.coin.clone(), i))
            .collect();
        let mut by_key: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, market) in markets.iter().enumerate() {
            by_key.entry(market.group_key()).or_default().push(i);
        }
        let mut groups: Vec<(String, Vec<usize>)> = by_key
            .into_iter()
            .filter(|(_, members)| members.len() >= 2)
            .collect();
        groups.sort_by(|a, b| a.0.cmp(&b.0));
        let live = vec![Live::default(); markets.len()];
        let builder_fees = (
            FeeStamp::published(FeeTier::Growth).nominal_rate(),
            FeeStamp::published(FeeTier::Standard).nominal_rate(),
        );
        Radar {
            markets,
            index,
            live,
            groups,
            builder_fees,
        }
    }

    /// The builder fee the desk charges per fill on growth-mode and on standard markets, as
    /// fractions of notional. The published schedule (0.2 and 0.5 bps) applies until this is
    /// called; a host on another schedule (a developer build) says so here. A value that is not
    /// a fee keeps the one in force.
    pub fn set_builder_fees(&mut self, growth: f64, standard: f64) {
        let fee = |new: f64, current: f64| {
            if (0.0..=1.0).contains(&new) {
                new
            } else {
                current
            }
        };
        self.builder_fees = (
            fee(growth, self.builder_fees.0),
            fee(standard, self.builder_fees.1),
        );
    }

    /// What taking one leg on this market costs, as a fraction of notional: the exchange's taker
    /// fee plus the builder fee of the market's tier.
    fn taker_cost(&self, market: &RadarMarket) -> f64 {
        let builder = match FeeTier::of(market.growth_mode) {
            FeeTier::Growth => self.builder_fees.0,
            FeeTier::Standard => self.builder_fees.1,
        };
        market.taker_fee + builder
    }

    /// Fresh metadata of a market the radar already follows: growth mode switched on or off (a
    /// tenfold change of the exchange fee, and the other builder fee tier), a new margin mode or
    /// open-interest cap. It is applied in place, so the market keeps its contexts, its book and
    /// its minute of spreads, and the next snapshot prices it at the new tier. `false` (and
    /// nothing changed) when the radar does not follow the market or the change would move it to
    /// another group of listings: the host rebuilds the radar then.
    pub fn update_market(&mut self, market: RadarMarket) -> bool {
        let Some(&i) = self.index.get(&market.coin) else {
            return false;
        };
        if market.group_key() != self.markets[i].group_key() {
            return false;
        }
        self.markets[i] = market.usable();
        true
    }

    pub fn len(&self) -> usize {
        self.markets.len()
    }

    pub fn is_empty(&self) -> bool {
        self.markets.is_empty()
    }

    fn slot(&mut self, coin: &str) -> Option<&mut Live> {
        let i = *self.index.get(coin)?;
        self.live.get_mut(i)
    }

    /// A full context. `live` marks the per-market stream (about once a second); a dex-wide
    /// snapshot never overwrites a fresher per-market one.
    pub fn on_ctx(&mut self, coin: &str, ctx: &AssetCtx, live: bool, now_ms: u64) {
        let Some(slot) = self.slot(coin) else { return };
        if !live && slot.ctx_live && now_ms.saturating_sub(slot.ctx_ms) < 5_000 {
            return;
        }
        slot.ctx = Some(usable_ctx(ctx));
        slot.ctx_ms = now_ms;
        slot.ctx_live = live;
    }

    /// The premium and the impact prices of a market, from a source that has only those (the
    /// per-dex `assetCtxs` stream, while it is served). They replace the ones of the held context;
    /// nothing else of it changes, and it is no fresher for it (`ctx_ms` stays). A market whose
    /// context came from the per-market stream a moment ago has its own and keeps them.
    pub fn on_extras(
        &mut self,
        coin: &str,
        premium: Option<f64>,
        impact_bid: Option<f64>,
        impact_ask: Option<f64>,
        now_ms: u64,
    ) {
        let Some(slot) = self.slot(coin) else { return };
        if slot.ctx_live && now_ms.saturating_sub(slot.ctx_ms) < 5_000 {
            return;
        }
        let Some(ctx) = slot.ctx.as_mut() else { return };
        ctx.premium = premium.filter(|p| p.abs() <= MAX_RATE).map(|p| p + 0.0);
        ctx.impact_bid = impact_bid.filter(|px| PRICE_RANGE.contains(px));
        ctx.impact_ask = impact_ask.filter(|px| PRICE_RANGE.contains(px));
    }

    /// Mid / mark from the exchange-wide fast stream (only changed fields are present).
    pub fn on_fast(&mut self, coin: &str, mid: Option<f64>, now_ms: u64) {
        let Some(slot) = self.slot(coin) else { return };
        if let Some(mid) = mid.filter(|m| PRICE_RANGE.contains(m)) {
            slot.mid = Some(mid);
            slot.fast_ms = now_ms;
        }
    }

    /// Top of book and, for full books, the depth within 10 bps of the mid.
    pub fn on_book(&mut self, book: &L2Book, full_depth: bool, now_ms: u64) {
        let Some(slot) = self.slot(&book.coin) else {
            return;
        };
        // A level without a price or with a negative size is no quote: the side reads as empty.
        let top = |level: Option<&hl_core::book::Level>| {
            level
                .map(|l| (to_f64(l.px), to_f64(l.sz)))
                .filter(|(px, sz)| PRICE_RANGE.contains(px) && *sz >= 0.0)
        };
        slot.bid = top(book.best_bid());
        slot.ask = top(book.best_ask());
        slot.bbo_ms = now_ms;
        if full_depth && slot.bid.is_some() && slot.ask.is_some() {
            // An empty window sums to -0.0: adding zero makes it a plain 0.
            if let Some((bids, asks)) = book
                .depth_usd_within(0.1)
                .filter(|(bids, asks)| *bids >= 0.0 && *asks >= 0.0)
            {
                slot.depth = Some((bids + 0.0, asks + 0.0));
                slot.depth_ms = now_ms;
            }
        }
    }

    /// Forgets every top of book and depth after the feed disconnects; the snapshots that follow
    /// a reconnect refill them.
    pub fn clear_books(&mut self) {
        for slot in self.live.iter_mut() {
            slot.bid = None;
            slot.ask = None;
            slot.depth = None;
        }
    }

    /// Records one spread sample per market with a fresh top of book (call once a second).
    pub fn sample(&mut self, now_ms: u64) {
        for slot in self.live.iter_mut() {
            if now_ms.saturating_sub(slot.bbo_ms) > BBO_STALE_MS {
                continue;
            }
            if let Some(spread) = spread_bps(slot.bid, slot.ask) {
                if slot.spreads.len() >= SPREAD_SAMPLES {
                    slot.spreads.pop_front();
                }
                slot.spreads.push_back(spread);
            }
        }
    }

    fn fresh_ctx(&self, i: usize, now_ms: u64) -> Option<&AssetCtx> {
        let slot = &self.live[i];
        slot.ctx
            .as_ref()
            .filter(|_| now_ms.saturating_sub(slot.ctx_ms) <= CTX_STALE_MS)
    }

    /// Best current price: the fast mid, else the context mid, else the mark.
    fn price(&self, i: usize, now_ms: u64) -> Option<f64> {
        let slot = &self.live[i];
        if let Some(mid) = slot
            .mid
            .filter(|_| now_ms.saturating_sub(slot.fast_ms) <= FAST_STALE_MS)
        {
            return Some(mid);
        }
        let ctx = self.fresh_ctx(i, now_ms)?;
        ctx.mid_px
            .filter(|m| *m > 0.0)
            .or(Some(ctx.mark_px).filter(|m| *m > 0.0))
    }

    fn fresh_bbo(&self, i: usize, now_ms: u64) -> Option<((f64, f64), (f64, f64))> {
        let slot = &self.live[i];
        if now_ms.saturating_sub(slot.bbo_ms) > BBO_STALE_MS {
            return None;
        }
        Some((slot.bid?, slot.ask?))
    }

    fn volume(&self, i: usize) -> f64 {
        self.live[i].ctx.map(|c| c.day_ntl_vlm).unwrap_or(0.0)
    }

    fn oi_flag_of(&self, i: usize, now_ms: u64) -> Option<OiFlag> {
        let ctx = self.fresh_ctx(i, now_ms)?;
        let basis = dislocation_bps(ctx.mark_px, ctx.oracle_px).unwrap_or(0.0);
        oi_flag(
            ctx.open_interest * ctx.mark_px,
            self.markets[i].oi_cap_usd,
            ctx.day_ntl_vlm,
            basis,
            funding_apr_pct(ctx.funding),
        )
    }

    /// Facts about every market with a fresh context, for the extension rules.
    pub fn facts(&self, now_ms: u64) -> Vec<MarketFacts> {
        (0..self.markets.len())
            .filter_map(|i| {
                let ctx = self.fresh_ctx(i, now_ms)?;
                let market = &self.markets[i];
                Some(MarketFacts {
                    coin: market.coin.clone(),
                    dex: market.dex.clone(),
                    hip3: market.hip3,
                    growth_mode: market.growth_mode,
                    iso: market.isolated_only,
                    mark: ctx.mark_px,
                    oracle: ctx.oracle_px,
                    mid: self.price(i, now_ms),
                    dislocation_bps: dislocation_bps(ctx.mark_px, ctx.oracle_px),
                    funding_apr_pct: funding_apr_pct(ctx.funding),
                    volume_usd: ctx.day_ntl_vlm,
                    oi_usd: ctx.open_interest * ctx.mark_px,
                    spread_bps: self
                        .fresh_bbo(i, now_ms)
                        .and_then(|(bid, ask)| spread_bps(Some(bid), Some(ask))),
                    oi_flag: self.oi_flag_of(i, now_ms),
                })
            })
            .collect()
    }

    pub fn is_isolated_only(&self, coin: &str) -> bool {
        self.index
            .get(coin)
            .is_some_and(|&i| self.markets[i].isolated_only)
    }

    /// Oracle and price of `coin` and of the other listings of its underlying, none older than
    /// `max_age_ms` (feeds the guard's cross-deployer oracle check). `None` when the market is
    /// in no cross-deployer group or has no fresh data itself.
    pub fn peer_quotes(&self, coin: &str, max_age_ms: u64, now_ms: u64) -> Option<PeerQuotes> {
        let &own = self.index.get(coin)?;
        let (_, members) = self.groups.iter().find(|(_, m)| m.contains(&own))?;
        let quote = |i: usize| -> Option<(f64, f64)> {
            let slot = &self.live[i];
            let ctx = slot
                .ctx
                .as_ref()
                .filter(|_| now_ms.saturating_sub(slot.ctx_ms) <= max_age_ms)?;
            let price = self.price(i, now_ms)?;
            (ctx.oracle_px > 0.0).then_some((ctx.oracle_px, price))
        };
        let (oracle, price) = quote(own)?;
        let peers: Vec<(f64, f64)> = members
            .iter()
            .filter(|&&i| i != own)
            .filter_map(|&i| quote(i))
            .collect();
        Some(PeerQuotes {
            oracle,
            price,
            peers,
        })
    }

    fn passes(&self, i: usize, filter: &RadarFilter) -> bool {
        let market = &self.markets[i];
        let class_ok = match filter.class {
            RadarClass::All => true,
            RadarClass::Hip3 => market.hip3,
            RadarClass::Crypto => !market.hip3,
        };
        class_ok && self.volume(i) >= filter.min_volume_usd
    }

    /// The arb of one group, and whether the unit-mismatch guard dropped a listing from it.
    fn arb_row(&self, base: &str, members: &[usize], now_ms: u64) -> (Option<ArbRow>, bool) {
        // (index, price, oracle) of every listing with a usable price and oracle
        let mut quoted: Vec<(usize, f64, f64)> = members
            .iter()
            .filter_map(|&i| {
                let ctx = self.fresh_ctx(i, now_ms)?;
                let price = self.price(i, now_ms)?;
                (ctx.oracle_px > 0.0).then_some((i, price, ctx.oracle_px))
            })
            .collect();
        if quoted.len() < 2 {
            return (None, false);
        }
        // keep the listings within the band around the median price; the others are a
        // different instrument that merely shares a name
        let mut prices: Vec<f64> = quoted.iter().map(|q| q.1).collect();
        prices.sort_by(f64::total_cmp);
        let median = prices[prices.len() / 2];
        let before = quoted.len();
        // symmetric: 100 against 130 is 30% apart whichever of the two is the reference
        quoted.retain(|q| {
            let ratio = q.1 / median;
            ratio.max(1.0 / ratio) - 1.0 <= UNIT_MISMATCH_BAND
        });
        let mismatch = quoted.len() < before;
        if quoted.len() < 2 {
            return (None, mismatch);
        }
        (self.arb_from(base, quoted, now_ms), mismatch)
    }

    fn arb_from(&self, base: &str, quoted: Vec<(usize, f64, f64)>, now_ms: u64) -> Option<ArbRow> {
        let premium = |q: &(usize, f64, f64)| q.1 / q.2 - 1.0;
        let long = *quoted
            .iter()
            .min_by(|a, b| premium(a).total_cmp(&premium(b)))?;
        let short = *quoted
            .iter()
            .max_by(|a, b| premium(a).total_cmp(&premium(b)))?;
        if long.0 == short.0 {
            return None;
        }
        let (l, s) = (&self.markets[long.0], &self.markets[short.0]);
        let (lc, sc) = (
            self.fresh_ctx(long.0, now_ms)?,
            self.fresh_ctx(short.0, now_ms)?,
        );
        let exec_edge_bps = match (
            self.fresh_bbo(long.0, now_ms),
            self.fresh_bbo(short.0, now_ms),
        ) {
            (Some((_, long_ask)), Some((short_bid, _))) => {
                Some((short_bid.0 / short.2 - long_ask.0 / long.2) * 10_000.0)
            }
            _ => None,
        };
        let fees_bps = (self.taker_cost(l) + self.taker_cost(s)) * 10_000.0;
        let ages = [long.0, short.0].map(|i| now_ms.saturating_sub(self.live[i].ctx_ms));
        Some(ArbRow {
            base: base.to_string(),
            long: l.coin.clone(),
            short: s.coin.clone(),
            long_px: long.1,
            short_px: short.1,
            gap_bps: (short.1 / long.1 - 1.0) * 10_000.0,
            oracle_gap_bps: (short.2 / long.2 - 1.0) * 10_000.0,
            edge_bps: (premium(&short) - premium(&long)) * 10_000.0,
            exec_edge_bps,
            net_exec_bps: exec_edge_bps.map(|e| e - fees_bps),
            funding_apr_pct: funding_apr_pct(sc.funding - lc.funding),
            long_growth: l.growth_mode,
            short_growth: s.growth_mode,
            same_collateral: l.collateral == s.collateral,
            venues: quoted.len(),
            volume_usd: lc.day_ntl_vlm.min(sc.day_ntl_vlm),
            hip3: l.hip3 || s.hip3,
            age_ms: ages[0].max(ages[1]),
            long_iso: l.isolated_only,
            short_iso: s.isolated_only,
            oi_flag: match (
                self.oi_flag_of(long.0, now_ms),
                self.oi_flag_of(short.0, now_ms),
            ) {
                (Some(OiFlag::Cap), _) | (_, Some(OiFlag::Cap)) => Some(OiFlag::Cap),
                (a, b) => a.or(b),
            },
        })
    }

    /// Every group's arb, and how many groups the unit-mismatch guard touched.
    fn arb_candidates(&self, now_ms: u64) -> (Vec<ArbRow>, usize) {
        let mut rows = Vec::new();
        let mut mismatched = 0;
        for (base, members) in &self.groups {
            let (row, mismatch) = self.arb_row(base, members, now_ms);
            mismatched += mismatch as usize;
            rows.extend(row);
        }
        (rows, mismatched)
    }

    fn arbs(&self, candidates: Vec<ArbRow>, filter: &RadarFilter) -> Vec<ArbRow> {
        let mut rows: Vec<ArbRow> = candidates
            .into_iter()
            .filter(|row| {
                let class_ok = match filter.class {
                    RadarClass::All => true,
                    RadarClass::Hip3 => row.hip3,
                    RadarClass::Crypto => {
                        let crypto = |coin: &str| {
                            self.index.get(coin).is_some_and(|&i| !self.markets[i].hip3)
                        };
                        crypto(&row.long) || crypto(&row.short)
                    }
                };
                class_ok && row.volume_usd >= filter.min_volume_usd
            })
            .collect();
        rows.sort_by(|a, b| b.edge_bps.total_cmp(&a.edge_bps));
        rows.truncate(MAX_ROWS);
        rows
    }

    fn dislocations(&self, filter: &RadarFilter, now_ms: u64) -> Vec<DislocationRow> {
        let mut rows: Vec<DislocationRow> = (0..self.markets.len())
            .filter(|&i| self.passes(i, filter))
            .filter_map(|i| {
                let ctx = self.fresh_ctx(i, now_ms)?;
                let dislocation = dislocation_bps(ctx.mark_px, ctx.oracle_px)?;
                let market = &self.markets[i];
                Some(DislocationRow {
                    coin: market.coin.clone(),
                    hip3: market.hip3,
                    growth_mode: market.growth_mode,
                    mark: ctx.mark_px,
                    oracle: ctx.oracle_px,
                    dislocation_bps: dislocation,
                    mid_dislocation_bps: ctx
                        .mid_px
                        .and_then(|mid| dislocation_bps(mid, ctx.oracle_px)),
                    funding_apr_pct: funding_apr_pct(ctx.funding),
                    volume_usd: ctx.day_ntl_vlm,
                    oi_usd: ctx.open_interest * ctx.mark_px,
                    live: self.live[i].ctx_live,
                    age_ms: now_ms.saturating_sub(self.live[i].ctx_ms),
                    iso: market.isolated_only,
                    oi_flag: self.oi_flag_of(i, now_ms),
                })
            })
            .collect();
        rows.sort_by(|a, b| b.dislocation_bps.abs().total_cmp(&a.dislocation_bps.abs()));
        rows.truncate(MAX_ROWS);
        rows
    }

    fn funding(&self, filter: &RadarFilter, now_ms: u64) -> Vec<FundingRow> {
        let mut rows: Vec<FundingRow> = (0..self.markets.len())
            .filter(|&i| self.passes(i, filter))
            .filter_map(|i| {
                let ctx = self.fresh_ctx(i, now_ms)?;
                let market = &self.markets[i];
                Some(FundingRow {
                    coin: market.coin.clone(),
                    hip3: market.hip3,
                    growth_mode: market.growth_mode,
                    funding_hourly: ctx.funding,
                    apr_pct: funding_apr_pct(ctx.funding),
                    earns: if ctx.funding < 0.0 { "long" } else { "short" },
                    premium_bps: ctx.premium.map(|p| p * 10_000.0),
                    mark: ctx.mark_px,
                    volume_usd: ctx.day_ntl_vlm,
                    oi_usd: ctx.open_interest * ctx.mark_px,
                    age_ms: now_ms.saturating_sub(self.live[i].ctx_ms),
                    iso: market.isolated_only,
                    oi_flag: self.oi_flag_of(i, now_ms),
                })
            })
            .collect();
        rows.sort_by(|a, b| b.apr_pct.abs().total_cmp(&a.apr_pct.abs()));
        rows.truncate(MAX_ROWS);
        rows
    }

    fn thin(&self, filter: &RadarFilter, now_ms: u64) -> Vec<ThinRow> {
        let mut rows: Vec<ThinRow> = (0..self.markets.len())
            .filter(|&i| self.passes(i, filter))
            .filter_map(|i| {
                let ((bid_px, bid_sz), (ask_px, ask_sz)) = self.fresh_bbo(i, now_ms)?;
                let slot = &self.live[i];
                let spread = spread_bps(Some((bid_px, bid_sz)), Some((ask_px, ask_sz)))?;
                let median = median_of(&slot.spreads, MIN_SPREAD_SAMPLES);
                let widening = median.filter(|m| *m > 0.0).map(|m| spread / m);
                let (bid_usd, ask_usd, depth_source) = match slot
                    .depth
                    .filter(|_| now_ms.saturating_sub(slot.depth_ms) <= BBO_STALE_MS)
                {
                    Some((b, a)) => (b, a, "book"),
                    None => (bid_px * bid_sz, ask_px * ask_sz, "top"),
                };
                let imbalance = if bid_usd + ask_usd > 0.0 {
                    (bid_usd - ask_usd) / (bid_usd + ask_usd)
                } else {
                    0.0
                };
                let ctx = self.fresh_ctx(i, now_ms);
                let mid = (bid_px + ask_px) / 2.0;
                let impact_width_bps = ctx.and_then(|c| match (c.impact_bid, c.impact_ask) {
                    (Some(b), Some(a)) if mid > 0.0 && a >= b => Some((a - b) / mid * 10_000.0),
                    _ => None,
                });
                let market = &self.markets[i];
                Some(ThinRow {
                    coin: market.coin.clone(),
                    hip3: market.hip3,
                    spread_bps: spread,
                    median_spread_bps: median,
                    widening,
                    bid_usd,
                    ask_usd,
                    depth_source,
                    imbalance,
                    impact_width_bps,
                    oi_usd: ctx.map(|c| c.open_interest * c.mark_px).unwrap_or(0.0),
                    funding_apr_pct: ctx.map(|c| funding_apr_pct(c.funding)).unwrap_or(0.0),
                    score: widening.unwrap_or(1.0).max(1.0) * (1.0 + imbalance.abs()),
                    iso: market.isolated_only,
                    oi_flag: self.oi_flag_of(i, now_ms),
                })
            })
            .collect();
        rows.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then(b.spread_bps.total_cmp(&a.spread_bps))
        });
        rows.truncate(MAX_ROWS);
        rows
    }

    pub fn snapshot(&self, filter: &RadarFilter, now_ms: u64) -> RadarSnapshot {
        let with_ctx = (0..self.markets.len())
            .filter(|&i| self.fresh_ctx(i, now_ms).is_some())
            .count();
        let (candidates, unit_mismatch_groups) = self.arb_candidates(now_ms);
        // The filter is echoed to the browser: one that is not a volume reads as "no minimum".
        let filter = &RadarFilter {
            class: filter.class,
            min_volume_usd: quantity_or_zero(filter.min_volume_usd),
        };
        RadarSnapshot {
            filter: *filter,
            arbs: self.arbs(candidates, filter),
            dislocations: self.dislocations(filter, now_ms),
            funding: self.funding(filter, now_ms),
            thin: self.thin(filter, now_ms),
            stats: RadarStats {
                markets: self.markets.len(),
                with_ctx,
                live_ctx: self
                    .live
                    .iter()
                    .filter(|l| l.ctx_live && now_ms.saturating_sub(l.ctx_ms) <= 5_000)
                    .count(),
                with_bbo: (0..self.markets.len())
                    .filter(|&i| self.fresh_bbo(i, now_ms).is_some())
                    .count(),
                groups: self.groups.len(),
                unit_mismatch_groups,
                newest_ctx_ms: self.live.iter().map(|l| l.ctx_ms).max().unwrap_or(0),
            },
        }
    }

    /// Every listing that belongs to a cross-deployer group (they need a live top of book for
    /// executable gaps and a per-market context for a fresh oracle).
    pub fn group_members(&self) -> Vec<String> {
        let mut coins: Vec<String> = self
            .groups
            .iter()
            .flat_map(|(_, m)| m.iter().map(|&i| self.markets[i].coin.clone()))
            .collect();
        coins.sort();
        coins.dedup();
        coins
    }

    /// The most traded markets of one class (for spread and depth coverage).
    pub fn top_by_volume(&self, n: usize, hip3: bool) -> Vec<String> {
        let mut indexes: Vec<usize> = (0..self.markets.len())
            .filter(|&i| self.markets[i].hip3 == hip3)
            .collect();
        indexes.sort_by(|&a, &b| self.volume(b).total_cmp(&self.volume(a)));
        indexes
            .into_iter()
            .take(n)
            .map(|i| self.markets[i].coin.clone())
            .collect()
    }

    /// The largest dislocations among markets trading at least `min_volume_usd` a day; these get
    /// the per-second context stream so the top rows stay live.
    pub fn hot_dislocations(&self, n: usize, min_volume_usd: f64, now_ms: u64) -> Vec<String> {
        let mut scored: Vec<(f64, usize)> = (0..self.markets.len())
            .filter(|&i| self.volume(i) >= min_volume_usd)
            .filter_map(|i| {
                let ctx = self.fresh_ctx(i, now_ms)?;
                Some((dislocation_bps(ctx.mark_px, ctx.oracle_px)?.abs(), i))
            })
            .collect();
        scored.sort_by(|a, b| b.0.total_cmp(&a.0));
        scored
            .into_iter()
            .take(n)
            .map(|(_, i)| self.markets[i].coin.clone())
            .collect()
    }
}

fn spread_bps(bid: Option<(f64, f64)>, ask: Option<(f64, f64)>) -> Option<f64> {
    let (bid, ask) = (bid?.0, ask?.0);
    let mid = (bid + ask) / 2.0;
    (mid > 0.0 && ask >= bid).then(|| (ask - bid) / mid * 10_000.0)
}

fn median_of(samples: &VecDeque<f64>, min: usize) -> Option<f64> {
    if samples.len() < min {
        return None;
    }
    let mut sorted: Vec<f64> = samples.iter().copied().collect();
    sorted.sort_by(f64::total_cmp);
    Some(sorted[sorted.len() / 2])
}

#[cfg(test)]
#[path = "radar_tests.rs"]
mod tests;

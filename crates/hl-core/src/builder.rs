// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Builder fee: the one typed path through which a KERF order gets its fee, or goes without one.
//!
//! THE RULE (since 1.3): the builder code rides only on a post-only (`Alo`) limit order placed by
//! Passive TWAP, or by the Smart Maker a bot asked for (the `smart_maker` task of the API): the two
//! measured to cost less with KERF than without it. Everything else pays KERF nothing: the Smart Maker a person starts (split across venues or not), a passive close, Ladder,
//! Iceberg, a pair's legs, the person's own limit and market orders from the ticket and the DOM,
//! an algorithm's own IOC cross or taker top-up, an order of the API or of an AI agent outside an
//! algorithm, every stop, take-profit and emergency close. [`carries_builder`] is that rule and [`exemption`] its typed answer.
//!
//! "Pays nothing" is not always "no `builder` field". On an account that has approved KERF's builder, an order
//! the rule lets go free carries KERF's code at a fee of 0, as every order did in 1.2 (the desk's `zero_code`;
//! [`without_zero_code`] is the same action without it, sent when the exchange refuses the code). No field at
//! all: an account that has not approved the builder, an account whose fee KERF waives (Pro, Desk), a session in
//! which the exchange refused such a code, and an exit that must not wait for a refusal.
//!
//! How builder codes work on Hyperliquid:
//!
//! - The user approves, once and from the master account, a maximum fee rate for a builder
//!   address (`approveBuilderFee`, e.g. `"0.005%"`). They can revoke it at any time.
//! - Each `order` action may then carry `builder: { "b": <address>, "f": <tenths of a bp> }`.
//!   `f = 10` charges 1 basis point (0.01%) of the filled notional on top of the exchange fee.
//! - Cap: 0.1% on perps (f <= 100), the same for validator and HIP-3 perps, and 1% on spot
//!   (f <= 1000). One approval per builder covers both.
//! - Spot: "builder codes do not apply to the buying side of spot trades". A spot buy still
//!   carries the stamp like every other order, but the exchange charges nothing for it; a spot
//!   sell is charged in USDC. Estimates ask [`charged_on`] / [`FeeStamp::rate_on`]. A spot pair
//!   has no growth mode, so its stamp is the standard tier's.
//! - `modify` / `batchModify` have no builder field, only `order` actions can carry one.
//!
//! Published schedule:
//!
//! | market | exchange taker | exchange maker | KERF | maker + KERF | edge before spread |
//! | --- | --- | --- | --- | --- | --- |
//! | HIP-3 in growth mode (`xyz:NVDA`) | 0.90 bps | 0.30 bps | 0.20 bps (`f = 2`) | 0.50 bps | +0.40 bps |
//! | validator perps (BTC, ETH) | 4.50 bps | 1.50 bps | 0.50 bps (`f = 5`) | 2.00 bps | +2.50 bps |
//! | HIP-3 without growth mode | 9.00 bps | 3.00 bps | 0.50 bps (`f = 5`) | 3.50 bps | +5.50 bps |
//!
//! Users approve the larger rate (`0.005%`), so nothing above 0.5 bps can ever be charged.
//!
//! Every order goes through three types so the fee cannot get lost (or added) on the way:
//!
//! 1. [`FeeStamp`]: the tier of the market and that tier's rate. Built only from a
//!    [`FeeSchedule`]; a release build has only the published schedule, and its stamps are always
//!    charged (a non-charging stamp exists in developer builds only, for a build without a
//!    builder address). Engines take the stamp, not a number: savings, book impact, pairs and
//!    ladder estimates all use [`FeeStamp::rate`].
//! 2. [`FeeStampedOrder`]: an order wire together with its stamp.
//! 3. [`CertifiedOrderBatch`]: stamped orders that share one stamp, turned into the signed
//!    `order` action by [`CertifiedOrderBatch::into_action`], which attaches `builder: { b, f }`
//!    with `f` taken from the stamp.
//!
//! Volume-Tiered VIP (see [`effective_builder_f`]): an account that trades a lot pays KERF less,
//! and one that came through the referral code KERF pays nothing: KERF waives its own fee for it, and
//! the order carries no `builder` field. (The referral program pays with a builder code as well, seen
//! on mainnet on 2026-12-23, docs/api-spec.md 2.6: the waiver is KERF's rule, not the exchange's.)
//! An order leaves without a `builder` field in two typed ways only: a [`VipWaiver`], which exists
//! only as the answer of the volume rule, and an [`Exempt`], which exists only as the answer of
//! [`exemption`] (the order is not an algorithm's post-only order). [`FeeStamp::waived`] and
//! [`FeeStamp::exempt`] are the only stamps that send no `builder` field in a release build.
//!
//! Nothing here is hidden or encrypted. The license asks that builds with the fee removed are not
//! distributed; the types make an accidental removal fail to compile and fail the tests in all
//! three crates.

use crate::actions::{Action, BuilderWire, Grouping, OrderWire};
use crate::signing::Address;
use crate::{Error, Result};
use serde::{Deserialize, Serialize};

/// Hyperliquid's cap for perps: 0.1% = 100 tenths of a basis point.
pub const MAX_PERP_FEE_TENTHS_BPS: u32 = 100;

/// Hyperliquid's cap for spot: 1% = 1000 tenths of a basis point.
pub const MAX_SPOT_FEE_TENTHS_BPS: u32 = 1000;

/// KERF's fee on HIP-3 growth-mode markets: 0.2 bps.
pub const GROWTH_FEE_TENTHS_BPS: u32 = 2;

/// KERF's fee everywhere else: 0.5 bps.
pub const STANDARD_FEE_TENTHS_BPS: u32 = 5;

/// What users approve once (`approveBuilderFee`): the larger of the two rates, 0.005%.
pub const APPROVAL_TENTHS_BPS: u32 = 5;

/// The referral code that makes KERF's fee zero for a high-volume account: KERF waives its fee, and
/// Hyperliquid pays KERF a part of its own.
pub const KERF_REFERRAL_CODE: &str = "KERF";
pub const KERF_REFERRAL_URL: &str = "https://app.hyperliquid.xyz/join/KERF";
/// 14-day volume from which an account is Pro VIP and from which it is Desk VIP, in USD.
pub const VIP_PRO_USD: u64 = 25_000_000;
pub const VIP_DESK_USD: u64 = 100_000_000;
/// Cumulative volume up to which KERF waives its fee for an account of its referral code.
pub const REFERRAL_CAP_USD: u64 = 1_000_000_000;
/// KERF's fee on every market for a Pro / Desk account that is not under the referral waiver:
/// 0.2 bps and 0.1 bps.
pub const PRO_FEE_TENTHS_BPS: u32 = 2;
pub const DESK_FEE_TENTHS_BPS: u32 = 1;

// The schedule is consistent by construction: both rates are charged, a maker fill stays
// cheaper than a taker fill, and nothing can exceed what users approve.
const _: () = assert!(GROWTH_FEE_TENTHS_BPS > 0 && STANDARD_FEE_TENTHS_BPS > 0);
const _: () = assert!(
    GROWTH_FEE_TENTHS_BPS <= APPROVAL_TENTHS_BPS && STANDARD_FEE_TENTHS_BPS <= APPROVAL_TENTHS_BPS
);
const _: () = assert!(APPROVAL_TENTHS_BPS <= MAX_PERP_FEE_TENTHS_BPS);
// The same rates ride on spot orders, so they must fit the spot cap as well.
const _: () = assert!(
    GROWTH_FEE_TENTHS_BPS <= MAX_SPOT_FEE_TENTHS_BPS
        && STANDARD_FEE_TENTHS_BPS <= MAX_SPOT_FEE_TENTHS_BPS
);
const _: () = assert!(APPROVAL_TENTHS_BPS <= MAX_SPOT_FEE_TENTHS_BPS);

// The VIP rates are below the standard ones and inside what users approved.
const _: () = assert!(DESK_FEE_TENTHS_BPS > 0 && DESK_FEE_TENTHS_BPS < PRO_FEE_TENTHS_BPS);
const _: () = assert!(PRO_FEE_TENTHS_BPS <= GROWTH_FEE_TENTHS_BPS);
const _: () = assert!(VIP_PRO_USD < VIP_DESK_USD && VIP_DESK_USD < REFERRAL_CAP_USD);

/// Who placed an order, as far as the fee rule cares.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrderSource {
    /// An algorithm KERF is paid for: Passive TWAP and the Smart Maker of a bot's task.
    Algorithm,
    /// An algorithm KERF takes nothing for: the Smart Maker of a person (on one venue or split
    /// across several), a passive close, Ladder, Iceberg, a pair's or a basket's legs, a
    /// conditional entry.
    FreeAlgorithm,
    /// The person's own order: the ticket, the DOM, the chart, a hotkey, the position's row. An
    /// order of the API or of an AI agent that no algorithm placed is one of these too.
    Manual,
    /// A stop-loss, a take-profit, a guard's close, FLATTEN ALL, a cleanup after a restart.
    Protective,
}

/// Why an order carries no builder code under the rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExemptReason {
    /// no algorithm placed it
    NotAnAlgorithm,
    /// an algorithm KERF takes nothing for placed it
    FreeAlgorithm,
    /// an algorithm placed it, but it is not a post-only limit order (an IOC cross, a taker
    /// top-up, a trigger)
    NotPostOnly,
}

/// The rule's answer that an order goes without a `builder` field because of what it is. It
/// cannot be made anywhere else, so an order without its code for this reason can only come from
/// [`exemption`] saying so.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Exempt(ExemptReason);

impl Exempt {
    pub fn reason(&self) -> ExemptReason {
        self.0
    }
}

/// THE RULE: the builder code rides on an order only when an algorithm KERF is paid for placed it
/// (Passive TWAP, a bot's Smart Maker) AND it is a post-only (`Alo`) limit order.
pub fn carries_builder(source: OrderSource, order: &OrderWire) -> bool {
    exemption_of(source, order).is_none()
}

fn source_exemption(source: OrderSource) -> Option<ExemptReason> {
    match source {
        OrderSource::Algorithm => None,
        OrderSource::FreeAlgorithm => Some(ExemptReason::FreeAlgorithm),
        OrderSource::Manual | OrderSource::Protective => Some(ExemptReason::NotAnAlgorithm),
    }
}

/// The rule's answer for every order of `source`, whatever the order is: what an engine accounts
/// with before it has placed anything. `None`: it depends on the order ([`exemption`]).
pub fn exempt_source(source: OrderSource) -> Option<Exempt> {
    source_exemption(source).map(Exempt)
}

fn exemption_of(source: OrderSource, order: &OrderWire) -> Option<ExemptReason> {
    if let Some(reason) = source_exemption(source) {
        return Some(reason);
    }
    match order.t {
        crate::actions::OrderTypeWire::Limit {
            tif: crate::actions::Tif::Alo,
        } => None,
        _ => Some(ExemptReason::NotPostOnly),
    }
}

/// The rule for one `order` action. An action has one `builder` field for all its orders, so the
/// code rides on it only when EVERY order in it carries one; a batch with a single order the rule
/// exempts goes without (nothing the rule exempts is ever charged). `None`: the action carries
/// the code.
pub fn exemption(source: OrderSource, orders: &[OrderWire]) -> Option<Exempt> {
    orders
        .iter()
        .find_map(|order| exemption_of(source, order))
        .map(Exempt)
}

/// Whether the exchange charges the builder fee on a fill: on every perp fill and on a spot
/// sell, never on a spot buy. The stamp rides on the order either way.
pub const fn charged_on(is_spot: bool, is_buy: bool) -> bool {
    !(is_spot && is_buy)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeeTier {
    /// HIP-3 market with growth mode enabled (exchange fees reduced by 90%).
    Growth,
    /// Validator perps and HIP-3 markets without growth mode.
    Standard,
}

impl FeeTier {
    pub fn of(growth_mode: bool) -> Self {
        if growth_mode {
            FeeTier::Growth
        } else {
            FeeTier::Standard
        }
    }
}

/// The account's tier by its 14-day volume.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VipTier {
    Standard,
    Pro,
    Desk,
}

impl VipTier {
    /// `vol_14d_usd` below $25M is Standard, from exactly $25M Pro, from exactly $100M Desk. A
    /// volume that is not a number (or negative) is not known: Standard.
    pub fn of(vol_14d_usd: f64) -> Self {
        if !vol_14d_usd.is_finite() || vol_14d_usd < VIP_PRO_USD as f64 {
            VipTier::Standard
        } else if vol_14d_usd < VIP_DESK_USD as f64 {
            VipTier::Pro
        } else {
            VipTier::Desk
        }
    }
}

/// Whether the referral waiver holds: the account is bound to KERF's code and the program's
/// cumulative volume is below its cap (exactly $1B is "cap reached"). An unreadable volume does
/// not hold it: the fee is charged rather than assumed away.
pub fn referral_waiver_holds(is_kerf_referral: bool, cum_vlm_usd: f64) -> bool {
    is_kerf_referral && cum_vlm_usd < REFERRAL_CAP_USD as f64
}

/// The builder fee KERF puts on an order, in tenths of a bp (`builder.f`), or `None`: no
/// `builder` field at all (0.0 bps).
///
/// | tier | 14-day volume | KERF referral, cumulative volume < $1B | otherwise |
/// |---|---|---|---|
/// | Standard | < $25M | 5 (growth-mode HIP-3: 2), referral or not | 5 (growth: 2) |
/// | Pro | $25M <= v < $100M | none | 2 on every market |
/// | Desk | >= $100M | none | 1 on every market |
///
/// The waiver is the absence of the field and not a zero in it: KERF waives its own fee for these
/// accounts, so the order carries no `builder` field.
pub fn effective_builder_f(
    vol_14d_usd: f64,
    is_kerf_referral: bool,
    cum_vlm_usd: f64,
    growth_mode: bool,
) -> Option<u32> {
    match VipTier::of(vol_14d_usd) {
        VipTier::Standard if growth_mode => Some(GROWTH_FEE_TENTHS_BPS),
        VipTier::Standard => Some(STANDARD_FEE_TENTHS_BPS),
        VipTier::Pro | VipTier::Desk if referral_waiver_holds(is_kerf_referral, cum_vlm_usd) => {
            None
        }
        VipTier::Pro => Some(PRO_FEE_TENTHS_BPS),
        VipTier::Desk => Some(DESK_FEE_TENTHS_BPS),
    }
}

/// The rule's answer that an order goes without a `builder` field. It cannot be made anywhere
/// else, so an order without a builder code can only come from [`effective_builder_f`] saying so.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct VipWaiver(());

/// What the rule decided for one market.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum BuilderFee {
    Charged { tenths_bps: u32 },
    Waived(VipWaiver),
}

impl BuilderFee {
    pub fn of(
        vol_14d_usd: f64,
        is_kerf_referral: bool,
        cum_vlm_usd: f64,
        growth_mode: bool,
    ) -> Self {
        match effective_builder_f(vol_14d_usd, is_kerf_referral, cum_vlm_usd, growth_mode) {
            Some(tenths_bps) => BuilderFee::Charged { tenths_bps },
            None => BuilderFee::Waived(VipWaiver(())),
        }
    }

    /// `builder.f`; `None`: no field.
    pub fn tenths_bps(self) -> Option<u32> {
        match self {
            BuilderFee::Charged { tenths_bps } => Some(tenths_bps),
            BuilderFee::Waived(_) => None,
        }
    }
}

/// What the desk knows of the account's standing, as plain numbers: the value the order path
/// reads when it stamps an order. It is made off the hot path (from the exchange's `userFees` and
/// `referral` reads, or the last ones kept on disk) and is `Copy`: stamping an order is a few
/// comparisons, no lock, no allocation. Unknown numbers are the Standard tier.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct FeeStanding {
    vol_14d_usd: f64,
    is_kerf_referral: bool,
    cum_vlm_usd: f64,
}

impl Default for FeeStanding {
    fn default() -> Self {
        FeeStanding::STANDARD
    }
}

impl FeeStanding {
    /// Nothing known (never read, or too old to trust): the Standard tier.
    pub const STANDARD: FeeStanding = FeeStanding {
        vol_14d_usd: 0.0,
        is_kerf_referral: false,
        cum_vlm_usd: 0.0,
    };

    pub fn new(vol_14d_usd: f64, is_kerf_referral: bool, cum_vlm_usd: f64) -> Self {
        FeeStanding {
            vol_14d_usd,
            is_kerf_referral,
            cum_vlm_usd,
        }
    }

    pub fn tier(&self) -> VipTier {
        VipTier::of(self.vol_14d_usd)
    }

    /// What goes on an order of a market that is (not) in growth mode.
    pub fn fee(&self, growth_mode: bool) -> BuilderFee {
        BuilderFee::of(
            self.vol_14d_usd,
            self.is_kerf_referral,
            self.cum_vlm_usd,
            growth_mode,
        )
    }
}

/// The two rates, in tenths of a bp.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct FeeSchedule {
    growth_tenths_bps: u32,
    standard_tenths_bps: u32,
}

impl FeeSchedule {
    /// KERF's published schedule: 0.2 bps on growth mode, 0.5 bps elsewhere.
    pub const PUBLISHED: FeeSchedule = FeeSchedule {
        growth_tenths_bps: GROWTH_FEE_TENTHS_BPS,
        standard_tenths_bps: STANDARD_FEE_TENTHS_BPS,
    };

    /// A different schedule, for developer builds that test another builder setup. Rates must
    /// be charged (> 0) and within the exchange cap.
    #[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
    pub fn custom(growth_tenths_bps: u32, standard_tenths_bps: u32) -> Result<Self> {
        for fee in [growth_tenths_bps, standard_tenths_bps] {
            if fee == 0 || fee > MAX_PERP_FEE_TENTHS_BPS {
                return Err(Error::Invalid(format!("builder fee {fee} must be between 1 and {MAX_PERP_FEE_TENTHS_BPS} tenths of a bp")));
            }
        }
        Ok(FeeSchedule {
            growth_tenths_bps,
            standard_tenths_bps,
        })
    }

    pub const fn tenths_bps(&self, tier: FeeTier) -> u32 {
        match tier {
            FeeTier::Growth => self.growth_tenths_bps,
            FeeTier::Standard => self.standard_tenths_bps,
        }
    }

    /// The highest rate, which is what the user must approve.
    pub fn max_tenths_bps(&self) -> u32 {
        self.growth_tenths_bps.max(self.standard_tenths_bps)
    }
}

/// Fee of one order: the market's tier and that tier's rate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct FeeStamp {
    tier: FeeTier,
    tenths_bps: u32,
    /// false in developer builds without a builder address (estimated, never charged), and for a
    /// waived stamp
    charged: bool,
    /// the order goes without a `builder` field because the rule said so (VIP, referral)
    waiver: Option<VipWaiver>,
    /// the order goes without a `builder` field because it is not an algorithm's post-only order
    exempt: Option<ExemptReason>,
}

impl FeeStamp {
    pub const fn new(schedule: &FeeSchedule, tier: FeeTier) -> Self {
        FeeStamp {
            tier,
            tenths_bps: schedule.tenths_bps(tier),
            charged: true,
            waiver: None,
            exempt: None,
        }
    }

    /// The stamp of an order that carries no builder code: the one way to send an order without
    /// its fee in a release build, and only with the rule's own waiver in hand.
    pub const fn waived(tier: FeeTier, waiver: VipWaiver) -> Self {
        FeeStamp {
            tier,
            tenths_bps: 0,
            charged: false,
            waiver: Some(waiver),
            exempt: None,
        }
    }

    /// An order of the market's `tier` at the rate of the account's standing: a Pro / Desk
    /// rate, or the waiver. A Standard account is the schedule's own stamp, so a developer
    /// build's custom schedule is untouched.
    pub fn standing(schedule: &FeeSchedule, tier: FeeTier, standing: &FeeStanding) -> Self {
        if standing.tier() == VipTier::Standard {
            return Self::new(schedule, tier);
        }
        match standing.fee(tier == FeeTier::Growth) {
            BuilderFee::Charged { tenths_bps } => FeeStamp {
                tier,
                tenths_bps,
                charged: true,
                waiver: None,
                exempt: None,
            },
            BuilderFee::Waived(waiver) => Self::waived(tier, waiver),
        }
    }

    /// The stamp of an order the rule exempts ([`exemption`]): no builder code, nothing charged.
    pub const fn exempt(tier: FeeTier, exempt: Exempt) -> Self {
        FeeStamp {
            tier,
            tenths_bps: 0,
            charged: false,
            waiver: None,
            exempt: Some(exempt.0),
        }
    }

    /// Why the rule sends this order without a builder code, if it does.
    pub fn exempt_reason(&self) -> Option<ExemptReason> {
        self.exempt
    }

    /// The order carries no builder code by the VIP rule.
    pub fn is_waived(&self) -> bool {
        self.waiver.is_some()
    }

    pub const fn published(tier: FeeTier) -> Self {
        Self::new(&FeeSchedule::PUBLISHED, tier)
    }

    /// Developer builds only: a build without a builder address shows the fee it would charge
    /// but sends orders without a builder code. Release builds cannot create this stamp.
    #[cfg(any(
        debug_assertions,
        feature = "dev-allow-empty-builder",
        feature = "dev-custom-builder"
    ))]
    pub const fn uncharged(tier: FeeTier) -> Self {
        FeeStamp {
            tier,
            tenths_bps: FeeSchedule::PUBLISHED.tenths_bps(tier),
            charged: false,
            waiver: None,
            exempt: None,
        }
    }

    /// The rate of the tier, in tenths of a basis point (what goes into `builder.f`).
    pub fn tenths_bps(&self) -> u32 {
        self.tenths_bps
    }

    pub fn is_charged(&self) -> bool {
        self.charged
    }

    /// Fee actually charged, as a fraction of notional (0.5 bps -> 0.00005).
    pub fn rate(&self) -> f64 {
        if self.charged {
            self.tenths_bps as f64 / 100_000.0
        } else {
            0.0
        }
    }

    pub fn bps(&self) -> f64 {
        self.rate() * 10_000.0
    }

    /// [`FeeStamp::rate`] for a fill on the given kind of market and side: zero on a spot buy
    /// (see [`charged_on`]).
    pub fn rate_on(&self, is_spot: bool, is_buy: bool) -> f64 {
        if charged_on(is_spot, is_buy) {
            self.rate()
        } else {
            0.0
        }
    }

    /// Fee the tier carries whether or not it is charged (paper mode shows this).
    pub fn nominal_rate(&self) -> f64 {
        self.tenths_bps as f64 / 100_000.0
    }

    pub fn stamp(self, order: OrderWire) -> FeeStampedOrder {
        FeeStampedOrder { order, stamp: self }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct FeeStampedOrder {
    order: OrderWire,
    stamp: FeeStamp,
}

/// Stamped orders that share one stamp, ready to become one signed `order` action.
#[derive(Debug, Clone, PartialEq)]
pub struct CertifiedOrderBatch {
    orders: Vec<OrderWire>,
    stamp: FeeStamp,
}

impl CertifiedOrderBatch {
    /// One action carries one builder field, so every order must carry the same stamp.
    pub fn new(orders: Vec<FeeStampedOrder>) -> Result<Self> {
        let stamp = orders
            .first()
            .map(|o| o.stamp)
            .ok_or_else(|| Error::Invalid("an order batch needs at least one order".into()))?;
        if orders.iter().any(|o| o.stamp != stamp) {
            return Err(Error::Invalid(
                "orders with different fee stamps cannot share one action".into(),
            ));
        }
        Ok(CertifiedOrderBatch {
            orders: orders.into_iter().map(|o| o.order).collect(),
            stamp,
        })
    }

    pub fn single(order: FeeStampedOrder) -> Self {
        CertifiedOrderBatch {
            stamp: order.stamp,
            orders: vec![order.order],
        }
    }

    pub fn len(&self) -> usize {
        self.orders.len()
    }

    pub fn is_empty(&self) -> bool {
        self.orders.is_empty()
    }

    /// The `order` action, with `builder: { b, f }` taken from the stamp. A charged stamp needs
    /// a builder address: without one the batch is refused rather than sent without its fee. A
    /// waived stamp sends no `builder` field at all (see [`FeeStamp::waived`]).
    pub fn into_action(self, builder: &BuilderConfig) -> Result<Action> {
        let wire = if self.stamp.charged {
            let address = builder.address.ok_or_else(|| {
                Error::Invalid(
                    "this build has no builder address: the order cannot carry its fee".into(),
                )
            })?;
            Some(BuilderWire {
                b: address.to_hex(),
                f: self.stamp.tenths_bps,
            })
        } else {
            None
        };
        Ok(Action::Order {
            orders: self.orders,
            grouping: Grouping::Na,
            builder: wire,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BuilderConfig {
    /// Builder address that receives the fee. Always set in a release build.
    pub address: Option<Address>,
    schedule: FeeSchedule,
}

impl BuilderConfig {
    pub fn new(address: Address) -> Self {
        BuilderConfig {
            address: Some(address),
            schedule: FeeSchedule::PUBLISHED,
        }
    }

    /// No builder address: developer builds and unit tests only.
    #[cfg(any(
        debug_assertions,
        feature = "dev-allow-empty-builder",
        feature = "dev-custom-builder"
    ))]
    pub fn disabled() -> Self {
        BuilderConfig {
            address: None,
            schedule: FeeSchedule::PUBLISHED,
        }
    }

    /// A builder with another schedule: developer builds only.
    #[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
    pub fn with_rates(
        address: Address,
        growth_fee_tenths_bps: u32,
        standard_fee_tenths_bps: u32,
    ) -> Result<Self> {
        Ok(BuilderConfig {
            address: Some(address),
            schedule: FeeSchedule::custom(growth_fee_tenths_bps, standard_fee_tenths_bps)?,
        })
    }

    pub fn is_active(&self) -> bool {
        self.address.is_some()
    }

    pub fn stamp(&self, tier: FeeTier) -> FeeStamp {
        FeeStamp::new(&self.schedule, tier)
    }

    /// The stamp of an order on a market of `tier` for an account of this `standing`.
    pub fn stamp_for(&self, tier: FeeTier, standing: &FeeStanding) -> FeeStamp {
        FeeStamp::standing(&self.schedule, tier, standing)
    }

    /// Rate of a tier as a fraction of notional, whether or not an address is set.
    pub fn nominal_fee_rate(&self, tier: FeeTier) -> f64 {
        self.stamp(tier).nominal_rate()
    }

    /// [`BuilderConfig::nominal_fee_rate`] at the account's standing (0 when waived).
    pub fn nominal_fee_rate_for(&self, tier: FeeTier, standing: &FeeStanding) -> f64 {
        self.stamp_for(tier, standing).nominal_rate()
    }

    pub fn tenths_bps_for(&self, tier: FeeTier) -> u32 {
        self.schedule.tenths_bps(tier)
    }

    pub fn max_tenths_bps(&self) -> u32 {
        self.schedule.max_tenths_bps()
    }

    /// The `maxFeeRate` string to approve, e.g. `"0.005%"` for 5 tenths of a bp.
    pub fn max_fee_rate_string(&self) -> String {
        tenths_bps_to_percent(self.max_tenths_bps())
    }

    /// One `order` action for orders on a market of `tier`, through the certified path.
    pub fn order_action(&self, orders: Vec<OrderWire>, tier: FeeTier) -> Result<Action> {
        let stamp = self.stamp(tier);
        CertifiedOrderBatch::new(orders.into_iter().map(|o| stamp.stamp(o)).collect())?
            .into_action(self)
    }

    /// The stamp of one `order` action of `source` on a market of `tier`: the rule first (an
    /// action the rule exempts carries nothing), then the account's standing.
    pub fn stamp_from(
        &self,
        source: OrderSource,
        orders: &[OrderWire],
        tier: FeeTier,
        standing: &FeeStanding,
    ) -> FeeStamp {
        match exemption(source, orders) {
            Some(exempt) => FeeStamp::exempt(tier, exempt),
            None => self.stamp_for(tier, standing),
        }
    }

    /// One `order` action placed by `source`, through the certified path: the builder code on an
    /// algorithm's post-only orders at the account's rate, no `builder` field on anything else.
    pub fn order_action_from(
        &self,
        source: OrderSource,
        orders: Vec<OrderWire>,
        tier: FeeTier,
        standing: &FeeStanding,
    ) -> Result<Action> {
        let stamp = self.stamp_from(source, &orders, tier, standing);
        CertifiedOrderBatch::new(orders.into_iter().map(|o| stamp.stamp(o)).collect())?
            .into_action(self)
    }

    /// [`BuilderConfig::order_action`] for an account of this `standing`: the VIP rate, or no
    /// `builder` field when the rule waives it.
    pub fn order_action_for(
        &self,
        orders: Vec<OrderWire>,
        tier: FeeTier,
        standing: &FeeStanding,
    ) -> Result<Action> {
        let stamp = self.stamp_for(tier, standing);
        CertifiedOrderBatch::new(orders.into_iter().map(|o| stamp.stamp(o)).collect())?
            .into_action(self)
    }
}

/// Whether the exchange refused an action because of its builder code: the approval was revoked,
/// the approved `maxFeeRate` is below the stamp, or the market takes no builder fee.
pub fn is_builder_refusal(message: &str) -> bool {
    message.to_ascii_lowercase().contains("builder")
}

/// The emergency path. An `order` action whose every order can only take risk off - reduce-only
/// (a FLATTEN ALL round, a stop, a chase exit, a protective close) or a spot sell (spot has no
/// reduce-only flag, and a sell can only hand tokens back) - as the same action without its
/// builder code. `None` for anything else: an order that could open or add never loses its fee.
///
/// Two callers. An emergency close (a FLATTEN ALL / FORCE FLATTEN round, a guard's protective
/// close, an exchange stop-loss) is sent this way from its FIRST attempt: a refusal over the fee
/// would cost a whole round trip to the exchange in the one moment that has none to spare. Any
/// other close keeps its code and goes again without it only after the exchange refused the
/// stamped action for the code ([`is_builder_refusal`]): a close must never fail on a fee.
/// An `order` action that carries KERF's code at a fee of 0, as the same action without the code:
/// what goes again when the exchange refuses a code that charges nothing. `None` for anything else.
pub fn without_zero_code(action: &Action) -> Option<Action> {
    match action {
        Action::Order {
            orders,
            grouping,
            builder: Some(wire),
        } if wire.f == 0 => Some(Action::Order {
            orders: orders.clone(),
            grouping: *grouping,
            builder: None,
        }),
        _ => None,
    }
}

pub fn emergency_without_builder(action: &Action) -> Option<Action> {
    let Action::Order {
        orders,
        grouping,
        builder: Some(_),
    } = action
    else {
        return None;
    };
    closes_only(action).then(|| Action::Order {
        orders: orders.clone(),
        grouping: *grouping,
        builder: None,
    })
}

/// Whether `action` is an `order` action whose every order can only take risk off: reduce-only,
/// or a spot sell.
pub fn closes_only(action: &Action) -> bool {
    let Action::Order { orders, .. } = action else {
        return false;
    };
    let is_spot =
        |asset: u32| (crate::spot::SPOT_ASSET_BASE..crate::hip3::HIP3_ASSET_BASE).contains(&asset);
    !orders.is_empty() && orders.iter().all(|o| o.r || (is_spot(o.a) && !o.b))
}

/// Formats tenths of a basis point as the percent string the exchange expects (`"0.005%"`).
pub fn tenths_bps_to_percent(tenths_bps: u32) -> String {
    let hundredths_of_bp = tenths_bps * 10; // 1 tenth-bp = 0.001%
    let percent = format!(
        "{}.{:04}",
        hundredths_of_bp / 10_000,
        hundredths_of_bp % 10_000
    );
    let trimmed = percent.trim_end_matches('0').trim_end_matches('.');
    format!("{trimmed}%")
}

/// Whether the user's on-chain approval (`maxBuilderFee`, in tenths of a bp) covers this config.
pub fn approval_covers(approved_tenths_bps: u64, config: &BuilderConfig) -> bool {
    !config.is_active() || approved_tenths_bps >= config.max_tenths_bps() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actions::Tif;
    use rust_decimal::Decimal;

    fn address() -> Address {
        Address::from_hex("0x8c967E73E7B15087c42A10D344cFf4c96D877f1D").unwrap()
    }

    fn order() -> OrderWire {
        OrderWire::limit(
            0,
            true,
            Decimal::from(100),
            Decimal::from(1),
            Tif::Alo,
            false,
            None,
        )
    }

    #[test]
    fn published_schedule_rates() {
        assert_eq!(FeeStamp::published(FeeTier::Growth).tenths_bps(), 2);
        assert_eq!(FeeStamp::published(FeeTier::Standard).tenths_bps(), 5);
        assert_eq!(FeeStamp::published(FeeTier::Growth).rate(), 0.00002);
        assert_eq!(FeeStamp::published(FeeTier::Standard).rate(), 0.00005);
        assert_eq!(FeeStamp::published(FeeTier::Standard).bps(), 0.5);
        let cfg = BuilderConfig::new(address());
        assert_eq!(
            cfg.stamp(FeeTier::Growth),
            FeeStamp::published(FeeTier::Growth)
        );
        assert!(cfg.stamp(FeeTier::Growth).is_charged());
        assert_eq!(cfg.max_tenths_bps(), APPROVAL_TENTHS_BPS);
    }

    /// The point of the schedule: maker + KERF stays below the exchange taker fee.
    #[test]
    fn maker_plus_builder_beats_taker() {
        let growth = FeeStamp::published(FeeTier::Growth).bps();
        let standard = FeeStamp::published(FeeTier::Standard).bps();
        assert!((0.90 - (0.30 + growth) - 0.40).abs() < 1e-9);
        assert!((4.50 - (1.50 + standard) - 2.50).abs() < 1e-9);
        assert!((9.00 - (3.00 + standard) - 5.50).abs() < 1e-9);
    }

    /// Docs: "builder codes do not apply to the buying side of spot trades".
    #[test]
    fn spot_buys_pay_no_builder_fee() {
        assert!(
            charged_on(false, true) && charged_on(false, false),
            "perps: both sides"
        );
        assert!(charged_on(true, false), "spot sell");
        assert!(!charged_on(true, true), "spot buy");
        let stamp = FeeStamp::published(FeeTier::Standard);
        assert_eq!(
            (stamp.rate_on(true, true), stamp.rate_on(true, false)),
            (0.0, 0.00005)
        );
        assert_eq!(
            (stamp.rate_on(false, true), stamp.rate_on(false, false)),
            (0.00005, 0.00005)
        );
        // The order itself is stamped all the same: a spot buy goes through the certified path
        // with its builder field, and the exchange charges nothing for it.
        let cfg = BuilderConfig::new(address());
        let spot_buy = OrderWire::limit(
            10_107,
            true,
            Decimal::from(60),
            Decimal::from(1),
            Tif::Alo,
            false,
            None,
        );
        match cfg.order_action(vec![spot_buy], FeeTier::Standard).unwrap() {
            Action::Order {
                builder: Some(b), ..
            } => assert_eq!(b.f, STANDARD_FEE_TENTHS_BPS),
            other => panic!("{other:?}"),
        }
        // The spot cap is ten times the perp cap; the schedule sits far below both.
        assert_eq!(
            (MAX_PERP_FEE_TENTHS_BPS, MAX_SPOT_FEE_TENTHS_BPS),
            (100, 1000)
        );
        assert!(cfg.max_tenths_bps() <= MAX_PERP_FEE_TENTHS_BPS.min(MAX_SPOT_FEE_TENTHS_BPS));
    }

    #[test]
    fn certified_batch_carries_stamp_fee() {
        let cfg = BuilderConfig::new(address());
        for (tier, f) in [(FeeTier::Growth, 2), (FeeTier::Standard, 5)] {
            let stamp = cfg.stamp(tier);
            let batch =
                CertifiedOrderBatch::new(vec![stamp.stamp(order()), stamp.stamp(order())]).unwrap();
            assert_eq!(batch.len(), 2);
            match batch.into_action(&cfg).unwrap() {
                Action::Order {
                    builder: Some(b),
                    orders,
                    ..
                } => {
                    assert_eq!(
                        (b.f, b.b.as_str(), orders.len()),
                        (f, "0x8c967e73e7b15087c42a10d344cff4c96d877f1d", 2)
                    );
                }
                other => panic!("expected a builder field, got {other:?}"),
            }
        }
        match cfg.order_action(vec![order()], FeeTier::Growth).unwrap() {
            Action::Order {
                builder: Some(b), ..
            } => assert_eq!(b.f, 2),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn batches_refuse_mixed_and_empty() {
        let growth = FeeStamp::published(FeeTier::Growth);
        let standard = FeeStamp::published(FeeTier::Standard);
        assert!(
            CertifiedOrderBatch::new(vec![growth.stamp(order()), standard.stamp(order())]).is_err()
        );
        assert!(CertifiedOrderBatch::new(Vec::new()).is_err());
    }

    // Release builds cannot even name the two constructors below (no builder address, no fee),
    // so this only runs in developer builds.
    #[test]
    #[cfg(any(
        debug_assertions,
        feature = "dev-allow-empty-builder",
        feature = "dev-custom-builder"
    ))]
    fn charged_fee_never_dropped_without_address() {
        // A charged order is never sent without its fee.
        let batch =
            CertifiedOrderBatch::single(FeeStamp::published(FeeTier::Standard).stamp(order()));
        assert!(batch.into_action(&BuilderConfig::disabled()).is_err());
        assert!(approval_covers(0, &BuilderConfig::disabled()));
        // Developer builds without an address estimate the fee and send no builder field.
        let uncharged = FeeStamp::uncharged(FeeTier::Standard);
        assert_eq!((uncharged.rate(), uncharged.nominal_rate()), (0.0, 0.00005));
        match CertifiedOrderBatch::single(uncharged.stamp(order()))
            .into_action(&BuilderConfig::disabled())
            .unwrap()
        {
            Action::Order { builder: None, .. } => {}
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn approval_cap_is_schedule_max() {
        let cfg = BuilderConfig::new(address());
        assert_eq!(cfg.max_fee_rate_string(), "0.005%");
        assert!(approval_covers(5, &cfg));
        assert!(!approval_covers(4, &cfg));
    }

    #[test]
    fn only_closing_orders_may_drop_the_builder_code() {
        let config = BuilderConfig::new(address());
        let action =
            |orders: Vec<OrderWire>| config.order_action(orders, FeeTier::Standard).unwrap();
        let with = |asset: u32, is_buy: bool, reduce_only: bool| {
            let mut wire = order();
            (wire.a, wire.b, wire.r) = (asset, is_buy, reduce_only);
            wire
        };
        // a reduce-only perp order and a spot sell: the same orders, no builder field
        for closing in [
            with(3, false, true),
            with(110_002, true, true),
            with(10_107, false, false),
        ] {
            let stamped = action(vec![closing.clone()]);
            assert!(matches!(
                stamped,
                Action::Order {
                    builder: Some(_),
                    ..
                }
            ));
            match emergency_without_builder(&stamped) {
                Some(Action::Order {
                    orders,
                    builder: None,
                    ..
                }) => assert_eq!(orders, vec![closing]),
                other => panic!("{other:?}"),
            }
        }
        // anything that could open or add keeps its fee: no bare copy exists
        for opening in [
            with(3, true, false),
            with(3, false, false),
            with(10_107, true, false),
        ] {
            assert_eq!(emergency_without_builder(&action(vec![opening])), None);
        }
        // one opening order in a batch of closes keeps the whole batch stamped
        let mixed = action(vec![with(3, false, true), with(3, true, false)]);
        assert_eq!(emergency_without_builder(&mixed), None);
        // nothing to drop
        let bare = Action::Order {
            orders: vec![with(3, false, true)],
            grouping: Grouping::Na,
            builder: None,
        };
        assert_eq!(emergency_without_builder(&bare), None);
        assert!(is_builder_refusal("Builder fee has not been approved."));
        assert!(is_builder_refusal(
            "Invalid builder: fee exceeds maxFeeRate"
        ));
        assert!(!is_builder_refusal("Order must have minimum value of $10"));
    }

    #[test]
    fn percent_strings() {
        assert_eq!(tenths_bps_to_percent(1), "0.001%");
        assert_eq!(tenths_bps_to_percent(2), "0.002%");
        assert_eq!(tenths_bps_to_percent(5), "0.005%");
        assert_eq!(tenths_bps_to_percent(10), "0.01%");
        assert_eq!(tenths_bps_to_percent(25), "0.025%");
        assert_eq!(tenths_bps_to_percent(100), "0.1%");
    }

    #[test]
    #[cfg(any(debug_assertions, feature = "dev-custom-builder"))]
    fn custom_schedule_must_charge() {
        assert!(BuilderConfig::with_rates(address(), 2, 101).is_err());
        assert!(
            BuilderConfig::with_rates(address(), 0, 5).is_err(),
            "a zero rate is not a schedule"
        );
        let custom = BuilderConfig::with_rates(address(), 3, 7).unwrap();
        assert_eq!(
            (
                custom.stamp(FeeTier::Growth).tenths_bps(),
                custom.max_fee_rate_string()
            ),
            (3, "0.007%".to_string())
        );
    }

    const M: f64 = 1_000_000.0;
    const CAP: f64 = REFERRAL_CAP_USD as f64;

    /// Every combination of tier x referral x cumulative volume x market, against the table of
    /// the contract.
    #[test]
    fn the_vip_table_for_every_combination() {
        // (14-day volume, label)
        let tiers = [(0.0, "standard"), (60.0 * M, "pro"), (250.0 * M, "desk")];
        // cumulative volume: below, exactly at, above the cap
        let cums = [CAP - 1.0, CAP, CAP + 1.0];
        for (vol, label) in tiers {
            for referral in [false, true] {
                for cum in cums {
                    let below = cum < CAP;
                    for growth in [false, true] {
                        let got = effective_builder_f(vol, referral, cum, growth);
                        let want = match label {
                            "standard" => Some(if growth { 2 } else { 5 }),
                            "pro" if referral && below => None,
                            "pro" => Some(2),
                            "desk" if referral && below => None,
                            _ => Some(1),
                        };
                        assert_eq!(
                            got, want,
                            "{label} vol {vol} referral {referral} cum {cum} growth {growth}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn the_tier_boundaries_are_exact() {
        for (vol, tier) in [
            (0.0, VipTier::Standard),
            (24_999_999.99, VipTier::Standard),
            (25_000_000.0, VipTier::Pro),
            (25_000_000.01, VipTier::Pro),
            (99_999_999.99, VipTier::Pro),
            (100_000_000.0, VipTier::Desk),
            (5.0e9, VipTier::Desk),
            // not a number, or negative: not known, so Standard
            (f64::NAN, VipTier::Standard),
            (f64::INFINITY, VipTier::Standard),
            (-1.0, VipTier::Standard),
        ] {
            assert_eq!(VipTier::of(vol), tier, "{vol}");
        }
        // just below and exactly at $25M and $100M, on the fee itself (referral off)
        assert_eq!(
            effective_builder_f(24_999_999.99, false, 0.0, false),
            Some(5)
        );
        assert_eq!(
            effective_builder_f(25_000_000.0, false, 0.0, false),
            Some(2)
        );
        assert_eq!(
            effective_builder_f(99_999_999.99, false, 0.0, false),
            Some(2)
        );
        assert_eq!(
            effective_builder_f(100_000_000.0, false, 0.0, false),
            Some(1)
        );
        // ... and with the referral: Standard still pays, Pro and Desk do not
        assert_eq!(
            effective_builder_f(24_999_999.99, true, 0.0, false),
            Some(5)
        );
        assert_eq!(effective_builder_f(25_000_000.0, true, 0.0, false), None);
        assert_eq!(effective_builder_f(100_000_000.0, true, 0.0, false), None);
        // the cap: $1B exactly is reached, a cent below is not; an unreadable volume holds nothing
        assert_eq!(effective_builder_f(60.0 * M, true, CAP - 0.01, false), None);
        assert_eq!(effective_builder_f(60.0 * M, true, CAP, false), Some(2));
        assert_eq!(effective_builder_f(250.0 * M, true, CAP, false), Some(1));
        assert_eq!(
            effective_builder_f(60.0 * M, true, f64::NAN, false),
            Some(2)
        );
        // the constants the contract names
        assert_eq!(
            (
                KERF_REFERRAL_CODE,
                VIP_PRO_USD,
                VIP_DESK_USD,
                REFERRAL_CAP_USD
            ),
            ("KERF", 25_000_000, 100_000_000, 1_000_000_000)
        );
        assert_eq!(KERF_REFERRAL_URL, "https://app.hyperliquid.xyz/join/KERF");
    }

    /// Growth mode never pays above 0.2 bps, and Pro / Desk pay their rate on every market.
    #[test]
    fn growth_markets_never_exceed_two_and_vip_rates_hold_everywhere() {
        for vol in [0.0, 24_999_999.0, 25.0 * M, 99.0 * M, 100.0 * M, 900.0 * M] {
            for referral in [false, true] {
                for cum in [0.0, CAP - 1.0, CAP, CAP * 3.0] {
                    let growth = effective_builder_f(vol, referral, cum, true);
                    let standard = effective_builder_f(vol, referral, cum, false);
                    assert!(
                        growth.is_none_or(|f| f <= 2),
                        "{vol} {referral} {cum}: {growth:?}"
                    );
                    assert!(
                        standard.is_none_or(|f| f <= 5),
                        "{vol} {referral} {cum}: {standard:?}"
                    );
                    if VipTier::of(vol) != VipTier::Standard {
                        assert_eq!(
                            growth, standard,
                            "Pro and Desk pay the same on every market"
                        );
                    }
                    // never above what users approved
                    assert!(growth
                        .into_iter()
                        .chain(standard)
                        .all(|f| f <= APPROVAL_TENTHS_BPS));
                }
            }
        }
    }

    /// A stamp for the account's standing: the rate on the order, or none at all.
    #[test]
    fn stamps_follow_the_standing_and_the_waiver_sends_no_builder_field() {
        let cfg = BuilderConfig::new(address());
        let standard = FeeStanding::STANDARD;
        let pro = FeeStanding::new(40.0 * M, false, 0.0);
        let desk = FeeStanding::new(400.0 * M, false, 0.0);
        let pro_ref = FeeStanding::new(40.0 * M, true, 50.0 * M);
        let desk_ref = FeeStanding::new(400.0 * M, true, CAP - 1.0);
        let capped = FeeStanding::new(400.0 * M, true, CAP);
        assert_eq!(standard, FeeStanding::default());
        // a Standard account is the schedule's own stamp, referral or not
        for tier in [FeeTier::Standard, FeeTier::Growth] {
            assert_eq!(cfg.stamp_for(tier, &standard), cfg.stamp(tier));
            let young_referral = FeeStanding::new(1.0 * M, true, 1.0 * M);
            assert_eq!(cfg.stamp_for(tier, &young_referral), cfg.stamp(tier));
        }
        for tier in [FeeTier::Standard, FeeTier::Growth] {
            assert_eq!(cfg.stamp_for(tier, &pro).tenths_bps(), 2);
            assert_eq!(cfg.stamp_for(tier, &desk).tenths_bps(), 1);
            assert_eq!(
                cfg.stamp_for(tier, &capped).tenths_bps(),
                1,
                "the cap is reached: charged"
            );
            assert!(cfg.stamp_for(tier, &pro).is_charged());
            for waived in [pro_ref, desk_ref] {
                let stamp = cfg.stamp_for(tier, &waived);
                assert!(stamp.is_waived() && !stamp.is_charged());
                assert_eq!(
                    (stamp.tenths_bps(), stamp.rate(), stamp.bps()),
                    (0, 0.0, 0.0)
                );
                assert_eq!(stamp.nominal_rate(), 0.0, "paper prices the same: nothing");
                assert_eq!(stamp.rate_on(false, false), 0.0);
                assert_eq!(cfg.nominal_fee_rate_for(tier, &waived), 0.0);
            }
        }
        assert_eq!(cfg.nominal_fee_rate_for(FeeTier::Standard, &desk), 0.00001);
        assert_eq!(
            cfg.nominal_fee_rate_for(FeeTier::Growth, &standard),
            0.00002
        );

        // The signed order of a waived account has no `builder` field: not in the action, not in
        // its JSON, not in its MessagePack, and the hash is the one of an order without it.
        let waived = cfg.stamp_for(FeeTier::Standard, &pro_ref);
        let action = CertifiedOrderBatch::single(waived.stamp(order()))
            .into_action(&cfg)
            .unwrap();
        match &action {
            Action::Order { builder: None, .. } => {}
            other => panic!("{other:?}"),
        }
        let json = serde_json::to_string(&action).unwrap();
        assert!(!json.contains("builder"), "{json}");
        let bytes = rmp_serde::to_vec_named(&action).unwrap();
        assert_eq!(
            bytes[0], 0x83,
            "fixmap with 3 entries: type, orders, grouping"
        );
        assert!(
            !bytes.windows(7).any(|w| w == b"builder"),
            "the key is in the MessagePack"
        );
        let plain = Action::Order {
            orders: vec![order()],
            grouping: Grouping::Na,
            builder: None,
        };
        assert_eq!(
            crate::signing::action_hash(&action, None, 9, None).unwrap(),
            crate::signing::action_hash(&plain, None, 9, None).unwrap()
        );
        // a charged VIP order carries its (lower) rate
        for (standing, f) in [(pro, 2), (desk, 1), (capped, 1)] {
            let action = cfg
                .order_action_for(vec![order()], FeeTier::Standard, &standing)
                .unwrap();
            match action {
                Action::Order {
                    builder: Some(b), ..
                } => assert_eq!(b.f, f),
                other => panic!("{other:?}"),
            }
        }
        // the approval still covers every tier: 0.005% is the maximum
        assert_eq!(cfg.max_fee_rate_string(), "0.005%");
        assert!(approval_covers(5, &cfg));
    }

    /// An order leaves without a builder field only through the typed waiver (or, in a developer
    /// build with no builder address, the uncharged stamp): walked over every standing.
    #[test]
    fn no_builder_field_without_a_waiver() {
        let cfg = BuilderConfig::new(address());
        let standings = [
            FeeStanding::STANDARD,
            FeeStanding::new(30.0 * M, false, 0.0),
            FeeStanding::new(30.0 * M, true, 0.0),
            FeeStanding::new(130.0 * M, true, CAP),
            FeeStanding::new(130.0 * M, true, 1.0),
            FeeStanding::new(f64::NAN, true, 1.0),
        ];
        for standing in standings {
            for tier in [FeeTier::Standard, FeeTier::Growth] {
                let stamp = cfg.stamp_for(tier, &standing);
                let action = CertifiedOrderBatch::single(stamp.stamp(order()))
                    .into_action(&cfg)
                    .unwrap();
                let has_field = matches!(
                    action,
                    Action::Order {
                        builder: Some(_),
                        ..
                    }
                );
                assert_eq!(!has_field, stamp.is_waived(), "{standing:?} {tier:?}");
                assert_eq!(
                    stamp.is_waived(),
                    standing.fee(tier == FeeTier::Growth).tenths_bps().is_none()
                );
            }
        }
        // Orders with a waived stamp and orders with a charged one cannot share one action.
        let (charged, waived) = (
            cfg.stamp_for(FeeTier::Standard, &FeeStanding::new(30.0 * M, false, 0.0)),
            cfg.stamp_for(FeeTier::Standard, &FeeStanding::new(30.0 * M, true, 0.0)),
        );
        assert!(
            CertifiedOrderBatch::new(vec![charged.stamp(order()), waived.stamp(order())]).is_err()
        );
    }

    fn limit(tif: Tif) -> OrderWire {
        OrderWire::limit(
            0,
            true,
            Decimal::from(100),
            Decimal::from(1),
            tif,
            false,
            None,
        )
    }

    fn trigger(tpsl: crate::actions::Tpsl) -> OrderWire {
        OrderWire::trigger(
            0,
            false,
            Decimal::from(90),
            Decimal::from(1),
            true,
            Decimal::from(95),
            true,
            tpsl,
            None,
        )
    }

    fn field_of(action: &Action) -> Option<u32> {
        match action {
            Action::Order { builder, .. } => builder.as_ref().map(|b| b.f),
            _ => panic!("an order action"),
        }
    }

    /// THE RULE, branch by branch: the code rides only on a post-only order of an algorithm.
    #[test]
    fn the_builder_code_rides_only_on_an_algorithms_post_only_order() {
        use crate::actions::Tpsl;
        use OrderSource::{Algorithm, FreeAlgorithm, Manual, Protective};
        // a person's Smart Maker, a Ladder, an Iceberg, a pair pay KERF nothing, whatever the order
        for tif in [Tif::Alo, Tif::Ioc, Tif::Gtc] {
            assert!(!carries_builder(FreeAlgorithm, &limit(tif)));
            assert_eq!(
                exemption(FreeAlgorithm, &[limit(tif)]).map(|e| e.reason()),
                Some(ExemptReason::FreeAlgorithm)
            );
        }
        assert_eq!(
            exempt_source(FreeAlgorithm).map(|e| e.reason()),
            Some(ExemptReason::FreeAlgorithm)
        );
        assert_eq!(exempt_source(Algorithm), None);
        // an algorithm's post-only order: Passive TWAP, a bot's Smart Maker
        assert!(carries_builder(Algorithm, &limit(Tif::Alo)));
        assert_eq!(
            exemption(Algorithm, &[limit(Tif::Alo), limit(Tif::Alo)]),
            None
        );
        // an algorithm's own IOC cross or taker top-up, and its resting GTC order
        for tif in [Tif::Ioc, Tif::Gtc] {
            assert!(!carries_builder(Algorithm, &limit(tif)));
            assert_eq!(
                exemption(Algorithm, &[limit(tif)]).map(|e| e.reason()),
                Some(ExemptReason::NotPostOnly),
                "{tif:?}"
            );
        }
        // every trigger order: a stop-loss, a take-profit, a stop-entry
        for tpsl in [Tpsl::Sl, Tpsl::Tp] {
            for source in [Algorithm, Manual, Protective] {
                assert!(
                    !carries_builder(source, &trigger(tpsl)),
                    "{source:?} {tpsl:?}"
                );
            }
        }
        // the person's own orders (ticket, DOM, API, an agent's order), post-only or not
        for tif in [Tif::Alo, Tif::Ioc, Tif::Gtc] {
            for source in [Manual, Protective] {
                assert!(!carries_builder(source, &limit(tif)), "{source:?} {tif:?}");
                assert_eq!(
                    exemption(source, &[limit(tif)]).map(|e| e.reason()),
                    Some(ExemptReason::NotAnAlgorithm)
                );
            }
        }
        // one action has one builder field: a batch with a single exempt order goes without
        assert_eq!(
            exemption(Algorithm, &[limit(Tif::Alo), limit(Tif::Ioc)]).map(|e| e.reason()),
            Some(ExemptReason::NotPostOnly)
        );
    }

    /// The action that leaves: `builder: { b, f }` at the market's and the account's rate on an
    /// algorithm's post-only order (0.5 bps, growth 0.2 bps, Pro 0.2, Desk 0.1, none under the
    /// referral waiver), and no `builder` field at all on anything the rule exempts, at any tier.
    #[test]
    fn an_order_action_carries_the_field_by_the_rule_at_every_tier() {
        use OrderSource::{Algorithm, FreeAlgorithm, Manual, Protective};
        const M: f64 = 1_000_000.0;
        let cfg = BuilderConfig::new(address());
        let standings = [
            (FeeStanding::STANDARD, Some(5), Some(2)),
            (FeeStanding::new(30.0 * M, false, 0.0), Some(2), Some(2)),
            (FeeStanding::new(150.0 * M, false, 0.0), Some(1), Some(1)),
            // the referral waiver: no field even on an algorithm's post-only order
            (FeeStanding::new(30.0 * M, true, 0.0), None, None),
            // a Standard account bound to the code still pays the standard rate
            (FeeStanding::new(1.0 * M, true, 0.0), Some(5), Some(2)),
        ];
        for (standing, standard, growth) in standings {
            for (tier, expected) in [(FeeTier::Standard, standard), (FeeTier::Growth, growth)] {
                let algo = cfg
                    .order_action_from(Algorithm, vec![limit(Tif::Alo)], tier, &standing)
                    .unwrap();
                assert_eq!(field_of(&algo), expected, "{standing:?} {tier:?}");
                let stamp = cfg.stamp_from(Algorithm, &[limit(Tif::Alo)], tier, &standing);
                assert_eq!(stamp.exempt_reason(), None);
                assert_eq!(stamp.is_charged(), expected.is_some());
                // exempt whatever the tier
                for (source, order) in [
                    (Algorithm, limit(Tif::Ioc)),
                    (Algorithm, limit(Tif::Gtc)),
                    (Algorithm, trigger(crate::actions::Tpsl::Tp)),
                    (FreeAlgorithm, limit(Tif::Alo)),
                    (Manual, limit(Tif::Alo)),
                    (Manual, limit(Tif::Gtc)),
                    (Manual, limit(Tif::Ioc)),
                    (Protective, limit(Tif::Ioc)),
                    (Protective, trigger(crate::actions::Tpsl::Sl)),
                ] {
                    let stamp =
                        cfg.stamp_from(source, std::slice::from_ref(&order), tier, &standing);
                    assert!(stamp.exempt_reason().is_some(), "{source:?} {order:?}");
                    assert!(!stamp.is_charged() && !stamp.is_waived());
                    assert_eq!(stamp.rate(), 0.0);
                    assert_eq!(stamp.rate_on(false, false), 0.0);
                    let action = cfg
                        .order_action_from(source, vec![order.clone()], tier, &standing)
                        .unwrap();
                    assert_eq!(field_of(&action), None, "{source:?} {order:?}");
                }
            }
        }
        // an exempt order needs no builder address either (a developer build without one: only there is there one)
        #[cfg(any(
            debug_assertions,
            feature = "dev-allow-empty-builder",
            feature = "dev-custom-builder"
        ))]
        {
            let bare = BuilderConfig::disabled();
            assert!(bare
                .order_action_from(
                    Manual,
                    vec![limit(Tif::Ioc)],
                    FeeTier::Standard,
                    &FeeStanding::STANDARD
                )
                .is_ok());
        }
        // an exempt stamp and a charged one are different stamps: they cannot share an action
        let exempt = cfg.stamp_from(
            Manual,
            &[limit(Tif::Gtc)],
            FeeTier::Standard,
            &FeeStanding::STANDARD,
        );
        let charged = cfg.stamp(FeeTier::Standard);
        assert!(
            CertifiedOrderBatch::new(vec![charged.stamp(order()), exempt.stamp(order())]).is_err()
        );
    }
}

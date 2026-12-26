// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Market discovery: validator-operated perps and HIP-3 builder-deployed perps.
//!
//! What this module relies on (checked against the live API):
//!
//! - `{"type": "perpDexs"}` returns an array whose element 0 is `null` (the validator-operated
//!   dex) and whose other elements describe HIP-3 dexs. The array index is the dex index.
//! - `{"type": "metaAndAssetCtxs", "dex": "<name>"}` returns `[meta, ctxs]` for one dex; the
//!   position of a market inside `meta.universe` is its `index_in_meta`.
//! - Asset id for orders: `index_in_meta` for validator perps, `100000 + dex_index * 10000 +
//!   index_in_meta` for HIP-3 perps. The dex index differs between mainnet and testnet (`xyz` is
//!   1 on mainnet), so asset ids are always derived at runtime, never hard-coded.
//! - HIP-3 coin names are always `"{dex}:{symbol}"`, e.g. `xyz:NVDA`.
//! - Fees on HIP-3 markets are scaled by the deployer fee share and by growth mode; [`fee_rates`]
//!   ports the "Fee formula for developers" from the official docs.

use crate::client::HlClient;
use crate::px;
use crate::signing::Address;
use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock, PoisonError};

pub const HIP3_ASSET_BASE: u32 = 100_000;
pub const HIP3_DEX_STRIDE: u32 = 10_000;

/// Asset id used in order / cancel / modify actions.
pub fn asset_id(dex_index: u32, index_in_meta: u32) -> u32 {
    if dex_index == 0 {
        index_in_meta
    } else {
        HIP3_ASSET_BASE + dex_index * HIP3_DEX_STRIDE + index_in_meta
    }
}

/// Canonical name of the underlying, so the same asset listed by different deployers can be
/// grouped: `xyz:SP500`, `km:US500` and `cash:USA500` all map to `SP500`.
pub fn base_symbol(coin: &str) -> String {
    let (_, symbol) = split_coin(coin);
    let upper = symbol.to_ascii_uppercase();
    let canonical = match upper.as_str() {
        "US500" | "USA500" | "SPX" | "SP500" | "SPY" => "SP500",
        "US100" | "USA100" | "NDX" | "NAS100" | "QQQ" => "NAS100",
        "XAU" | "GOLD" | "XAUUSD" => "GOLD",
        "XAG" | "SILVER" => "SILVER",
        "WTI" | "CL" | "USOIL" | "CRUDE" => "CL",
        "BRENT" | "BRENTOIL" => "BRENTOIL",
        other => other,
    };
    canonical.to_string()
}

/// Splits `"xyz:NVDA"` into `("xyz", "NVDA")`; validator perps have an empty dex.
pub fn split_coin(coin: &str) -> (&str, &str) {
    match coin.split_once(':') {
        Some((dex, symbol)) => (dex, symbol),
        None => ("", coin),
    }
}

/// A user's base fee rates as fractions (0.00045 = 4.5 bps), from the `userFees` endpoint: perps
/// (`userCrossRate` / `userAddRate`) and spot (`userSpotCrossRate` / `userSpotAddRate`). The
/// volume tier and the HYPE staking discount are already in these rates; the referral discount
/// is applied on top (see [`fee_rates`]).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UserFeeRates {
    pub taker: f64,
    pub maker: f64,
    pub referral_discount: f64,
    pub spot_taker: f64,
    pub spot_maker: f64,
    /// share taken off by staking HYPE (`activeStakingDiscount.discount`), for display
    pub staking_discount: f64,
    /// the account's own traded volume over the days `userFees` lists (14), in USD
    pub volume_14d: f64,
}

impl Default for UserFeeRates {
    /// Tier 0, no staking or referral discount: perps 4.5 / 1.5 bps, spot 7 / 4 bps.
    fn default() -> Self {
        UserFeeRates {
            taker: 0.00045,
            maker: 0.00015,
            referral_discount: 0.0,
            spot_taker: 0.0007,
            spot_maker: 0.0004,
            staking_discount: 0.0,
            volume_14d: 0.0,
        }
    }
}

/// All-in exchange fee rates for one market, as fractions of notional.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FeeRates {
    pub taker: f64,
    /// negative means a rebate
    pub maker: f64,
}

/// Port of `feeRates()` from the official "Fee formula for developers".
///
/// - `deployer_fee_scale`: share the HIP-3 deployer adds on top of the protocol fee (0 for
///   validator perps). Below 1 the all-in fee is `(1 + scale)x`; at or above 1 it is
///   `2 * scale` x, i.e. the protocol fee is raised to match the deployer's.
/// - `growth_mode`: the deployer opted into growth mode, so all-in fees are 90% lower.
/// - `aligned_quote`: the dex collateral is an "aligned" stablecoin (20% lower taker fee).
pub fn fee_rates(
    user: &UserFeeRates,
    is_hip3: bool,
    deployer_fee_scale: f64,
    growth_mode: bool,
    aligned_quote: bool,
) -> FeeRates {
    let (scale_if_hip3, deployer_share) = if !is_hip3 {
        (1.0, 0.0)
    } else if deployer_fee_scale < 1.0 {
        (
            deployer_fee_scale + 1.0,
            deployer_fee_scale / (1.0 + deployer_fee_scale),
        )
    } else {
        (deployer_fee_scale * 2.0, 0.5)
    };
    let growth_scale = if is_hip3 && growth_mode { 0.1 } else { 1.0 };

    let mut maker = user.maker * growth_scale;
    if maker > 0.0 {
        maker *= scale_if_hip3 * (1.0 - user.referral_discount);
    } else if aligned_quote {
        maker *= (1.0 - deployer_share) * 1.5 + deployer_share;
    }

    let mut taker = user.taker * scale_if_hip3 * growth_scale * (1.0 - user.referral_discount);
    if aligned_quote {
        taker *= (1.0 - deployer_share) * 0.8 + deployer_share;
    }
    FeeRates { taker, maker }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerpDexWire {
    pub name: String,
    #[serde(default)]
    pub full_name: String,
    #[serde(default)]
    pub deployer: Option<String>,
    /// `[[coin, cap], ...]`: open-interest cap per market, USD notional. Raw JSON, read leniently
    /// so a change of shape can't break market discovery.
    #[serde(default)]
    pub asset_to_streaming_oi_cap: Value,
}

impl PerpDexWire {
    pub fn oi_caps(&self) -> HashMap<String, f64> {
        oi_caps(&self.asset_to_streaming_oi_cap)
    }
}

/// Reads `[[coin, "cap"], ...]` (the shape of `assetToStreamingOiCap` and of `perpDexLimits`'
/// `coinToOiCap`); malformed entries are skipped.
pub fn oi_caps(value: &Value) -> HashMap<String, f64> {
    value
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| {
                    let coin = entry.get(0)?.as_str()?;
                    let cap = match entry.get(1)? {
                        Value::String(s) => s.parse::<f64>().ok()?,
                        Value::Number(n) => n.as_f64()?,
                        _ => return None,
                    };
                    (cap.is_finite() && cap > 0.0).then(|| (coin.to_string(), cap))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetMetaWire {
    name: String,
    sz_decimals: u32,
    #[serde(default)]
    max_leverage: u32,
    #[serde(default)]
    only_isolated: bool,
    #[serde(default)]
    is_delisted: bool,
    #[serde(default)]
    margin_mode: Option<String>,
    #[serde(default)]
    growth_mode: Option<String>,
    #[serde(default)]
    deployer_fee_scale: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MetaWire {
    universe: Vec<AssetMetaWire>,
    #[serde(default)]
    collateral_token: u32,
}

pub(crate) fn opt_f64(value: &Value) -> Option<f64> {
    // Rust parses "NaN" and "inf" happily; the exchange never means them
    value
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| v.is_finite())
}

/// Live context of one perp: mark, oracle, funding, volume.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Default)]
pub struct AssetCtx {
    pub mark_px: f64,
    pub oracle_px: f64,
    pub mid_px: Option<f64>,
    /// current hourly funding rate (fraction per hour)
    pub funding: f64,
    /// open interest in contracts
    pub open_interest: f64,
    pub day_ntl_vlm: f64,
    pub prev_day_px: f64,
    /// the exchange's premium estimate (fraction), the input of the funding rate
    pub premium: Option<f64>,
    /// impact prices: what a market order of the exchange's impact notional would pay
    pub impact_bid: Option<f64>,
    pub impact_ask: Option<f64>,
}

impl AssetCtx {
    /// Parses a `PerpsAssetCtx` object (same shape over REST, `activeAssetCtx` and `assetCtxs`).
    pub fn from_wire(value: &Value) -> Option<Self> {
        let impact = |i: usize| opt_f64(&value["impactPxs"][i]);
        Some(AssetCtx {
            mark_px: opt_f64(&value["markPx"])?,
            oracle_px: opt_f64(&value["oraclePx"])?,
            mid_px: opt_f64(&value["midPx"]),
            funding: opt_f64(&value["funding"]).unwrap_or(0.0),
            open_interest: opt_f64(&value["openInterest"]).unwrap_or(0.0),
            day_ntl_vlm: opt_f64(&value["dayNtlVlm"]).unwrap_or(0.0),
            prev_day_px: opt_f64(&value["prevDayPx"]).unwrap_or(0.0),
            premium: opt_f64(&value["premium"]),
            impact_bid: impact(0),
            impact_ask: impact(1),
        })
    }

    /// The context of a spot pair: no oracle, no funding, no open interest (all read 0).
    pub fn spot(mark_px: f64, mid_px: Option<f64>, day_ntl_vlm: f64, prev_day_px: f64) -> Self {
        AssetCtx {
            mark_px,
            mid_px,
            day_ntl_vlm,
            prev_day_px,
            ..AssetCtx::default()
        }
    }

    /// `(mark - oracle) / oracle` in percent.
    pub fn oracle_divergence_pct(&self) -> f64 {
        if self.oracle_px > 0.0 {
            (self.mark_px - self.oracle_px) / self.oracle_px * 100.0
        } else {
            0.0
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MarketKind {
    #[default]
    Perp,
    /// A HIP-1 spot pair (see [`crate::spot`]).
    Spot,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Market {
    /// Full coin name as used by every API: `BTC`, `xyz:NVDA`; for spot the pair's wire name
    /// (`@107`, `PURR/USDC`).
    pub coin: String,
    pub kind: MarketKind,
    /// What to show: `HYPE/USDC` for the spot pair `@107`; for perps the coin itself.
    pub name: String,
    /// Base and quote token names of a spot pair (`HYPE`, `USDC`); empty for perps.
    pub base: String,
    pub quote: String,
    /// `fullName` of a spot pair's base token (`Unit Bitcoin`), when it has one.
    pub base_full_name: Option<String>,
    /// Spot only: the validator perp this pair is linked to for Cash & Carry, if any (see
    /// [`crate::spot::link_perp`]).
    pub carry_perp: Option<String>,
    /// Dex name; empty for validator-operated perps, `"spot"` for spot pairs.
    pub dex: String,
    pub dex_index: u32,
    pub index_in_meta: u32,
    /// The integer to put in the `a` field of orders.
    pub asset_id: u32,
    pub sz_decimals: u32,
    pub max_leverage: u32,
    pub is_hip3: bool,
    pub only_isolated: bool,
    pub margin_mode: Option<String>,
    pub is_delisted: bool,
    pub growth_mode: bool,
    pub deployer_fee_scale: f64,
    /// Spot token index of the dex collateral (0 = USDC).
    pub collateral_token: u32,
    pub fees: FeeRates,
    pub ctx: Option<AssetCtx>,
    /// Open-interest cap of the market, USD notional (HIP-3 deployers publish one).
    pub oi_cap_usd: Option<f64>,
}

impl Market {
    /// Isolated margin only: `onlyIsolated` (deprecated) or a margin mode without cross margin
    /// (`strictIsolated`: margin cannot be removed; `noCross`: isolated only). HIP-3 backstop
    /// liquidators only take markets with cross margin enabled, so a squeeze on these ends in
    /// auto-deleveraging (ADL).
    pub fn isolated_only(&self) -> bool {
        self.only_isolated
            || matches!(
                self.margin_mode.as_deref(),
                Some("strictIsolated") | Some("noCross")
            )
    }

    pub fn is_spot(&self) -> bool {
        self.kind == MarketKind::Spot
    }

    /// The market's price grid: 6 decimals less szDecimals for a perp, 8 for spot.
    pub fn grid(&self) -> px::Grid {
        match self.kind {
            MarketKind::Perp => px::Grid::perp(self.sz_decimals),
            MarketKind::Spot => px::Grid::spot(self.sz_decimals),
        }
    }
}

/// What a later discovery lists differently ([`Universe::merge_listings`]).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ListingChanges {
    /// markets listed since: they joined the universe
    pub added: Vec<String>,
    /// markets the later discovery read the dex of and did not find: kept, and named here
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DexInfo {
    pub name: String,
    pub full_name: String,
    /// the account that listed the dex's markets (`None` for the validators' dex)
    pub deployer: Option<String>,
    pub index: u32,
    /// Whether this dex's markets were loaded into the universe.
    pub loaded: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Universe {
    pub dexs: Vec<DexInfo>,
    pub markets: Vec<Market>,
    #[serde(skip)]
    by_coin: HashMap<String, usize>,
    pub user_fees: UserFeeRates,
    /// `user_fees` are the account's own (read from `userFees`), not the base tier assumed
    /// without an account or when the request failed
    pub user_fees_known: bool,
    /// Testnet only: spot pairs are linked to perps by ticker alone, because testnet spot and perp
    /// prices are unrelated (see `crate::spot::link_perp`). Off by default, never on mainnet.
    #[serde(skip)]
    pub carry_link_by_ticker: bool,
}

impl Universe {
    pub fn get(&self, coin: &str) -> Option<&Market> {
        self.by_coin.get(coin).map(|&i| &self.markets[i])
    }

    pub fn get_mut(&mut self, coin: &str) -> Option<&mut Market> {
        let index = *self.by_coin.get(coin)?;
        self.markets.get_mut(index)
    }

    /// A universe made of the given markets (offline use: benchmarks, tests).
    pub fn from_markets(markets: Vec<Market>) -> Self {
        let mut universe = Universe {
            markets,
            ..Universe::default()
        };
        universe.reindex();
        universe
    }

    /// Every market priced again at the account's fee rates: perps by the HIP-3 fee formula
    /// (deployer share, growth mode), spot pairs by the spot rates.
    pub fn reprice(&mut self, fees: UserFeeRates, known: bool) {
        self.user_fees = fees;
        self.user_fees_known = known;
        for market in &mut self.markets {
            market.fees = if market.is_spot() {
                crate::spot::spot_fee_rates(&fees)
            } else {
                fee_rates(
                    &fees,
                    market.is_hip3,
                    market.deployer_fee_scale,
                    market.growth_mode,
                    false,
                )
            };
        }
    }

    pub(crate) fn reindex(&mut self) {
        self.by_coin = self
            .markets
            .iter()
            .enumerate()
            .map(|(i, m)| (m.coin.clone(), i))
            .collect();
    }

    /// Takes the listings of a later discovery in. A market this universe does not know is added,
    /// with the dex that lists it; a known market is left exactly as it is (its metadata - fees,
    /// lot, flags - is the host's to apply, it knows what runs on the market); nothing is dropped:
    /// an engine may still hold a market the exchange no longer lists, and those are only named.
    /// Spot pairs are linked to their perps again when something was added.
    pub fn merge_listings(&mut self, fresh: &Universe) -> ListingChanges {
        let mut changes = ListingChanges::default();
        for dex in &fresh.dexs {
            match self.dexs.iter_mut().find(|known| known.name == dex.name) {
                Some(known) => known.loaded |= dex.loaded,
                None => self.dexs.push(dex.clone()),
            }
        }
        // only what the later discovery really read can be missing from it: a dex whose metadata
        // could not be loaded, or the spot markets when their request failed, say nothing
        let read: std::collections::HashSet<&str> = fresh
            .dexs
            .iter()
            .filter(|dex| dex.loaded)
            .map(|dex| dex.name.as_str())
            .collect();
        let spot_read = fresh.markets.iter().any(Market::is_spot);
        changes.removed = self
            .markets
            .iter()
            .filter(|market| !market.is_delisted && fresh.get(&market.coin).is_none())
            .filter(|market| {
                if market.is_spot() {
                    spot_read
                } else {
                    read.contains(market.dex.as_str())
                }
            })
            .map(|market| market.coin.clone())
            .collect();
        for market in &fresh.markets {
            if !self.by_coin.contains_key(&market.coin) {
                self.by_coin.insert(market.coin.clone(), self.markets.len());
                self.markets.push(market.clone());
                changes.added.push(market.coin.clone());
            }
        }
        if !changes.added.is_empty() {
            self.reindex();
            self.link_carry();
        }
        changes
    }

    /// Other listings of the same underlying by other deployers (never the market itself and
    /// never delisted ones). Validator perps have no cross-deployer alternatives.
    pub fn alternatives(&self, coin: &str) -> Vec<&Market> {
        let Some(market) = self.get(coin) else {
            return Vec::new();
        };
        if !market.is_hip3 {
            return Vec::new();
        }
        let base = base_symbol(coin);
        self.markets
            .iter()
            .filter(|m| {
                m.coin != coin && m.is_hip3 && !m.is_delisted && base_symbol(&m.coin) == base
            })
            .collect()
    }

    pub fn loaded_dexs(&self) -> Vec<String> {
        self.dexs
            .iter()
            .filter(|d| d.loaded)
            .map(|d| d.name.clone())
            .collect()
    }

    /// Loaded dexs that still list at least one live (not delisted) market.
    pub fn live_dexs(&self) -> Vec<String> {
        self.dexs
            .iter()
            .filter(|d| {
                d.loaded
                    && self
                        .markets
                        .iter()
                        .any(|m| m.dex == d.name && !m.is_delisted)
            })
            .map(|d| d.name.clone())
            .collect()
    }

    /// Coin names of one dex in `meta.universe` order, so the positional `assetCtxs` stream can
    /// be mapped back to markets (delisted ones included: they keep their slot).
    pub fn dex_layout(&self, dex: &str) -> Vec<String> {
        let mut markets: Vec<&Market> = self.markets.iter().filter(|m| m.dex == dex).collect();
        markets.sort_by_key(|m| m.index_in_meta);
        let mut layout = Vec::new();
        for market in markets {
            let slot = market.index_in_meta as usize;
            if layout.len() < slot {
                layout.resize(slot, String::new());
            }
            layout.push(market.coin.clone());
        }
        layout
    }
}

/// Builds the markets of one dex from a `metaAndAssetCtxs` response.
pub fn parse_dex_markets(
    dex_name: &str,
    dex_index: u32,
    meta_and_ctxs: &Value,
    user_fees: &UserFeeRates,
) -> Result<Vec<Market>> {
    let meta: MetaWire = serde_json::from_value(meta_and_ctxs[0].clone())
        .map_err(|e| Error::Decode(format!("meta for dex '{dex_name}': {e}")))?;
    let ctxs = meta_and_ctxs[1].as_array().cloned().unwrap_or_default();
    let is_hip3 = dex_index != 0;
    let mut markets = Vec::with_capacity(meta.universe.len());
    for (index, asset) in meta.universe.into_iter().enumerate() {
        let index = index as u32;
        let growth_mode = asset.growth_mode.as_deref() == Some("enabled");
        let deployer_fee_scale = asset
            .deployer_fee_scale
            .as_deref()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0.0);
        markets.push(Market {
            kind: MarketKind::Perp,
            name: asset.name.clone(),
            base: String::new(),
            quote: String::new(),
            base_full_name: None,
            carry_perp: None,
            dex: dex_name.to_string(),
            dex_index,
            index_in_meta: index,
            asset_id: asset_id(dex_index, index),
            sz_decimals: asset.sz_decimals,
            max_leverage: asset.max_leverage,
            is_hip3,
            only_isolated: asset.only_isolated,
            margin_mode: asset.margin_mode,
            is_delisted: asset.is_delisted,
            growth_mode,
            deployer_fee_scale,
            collateral_token: meta.collateral_token,
            fees: fee_rates(user_fees, is_hip3, deployer_fee_scale, growth_mode, false),
            ctx: ctxs.get(index as usize).and_then(AssetCtx::from_wire),
            coin: asset.name,
            oi_cap_usd: None,
        });
    }
    Ok(markets)
}

#[derive(Debug, Clone)]
pub struct DiscoverOptions {
    /// HIP-3 dexs to load when there are too many to load all of them (testnet has hundreds).
    pub featured_dexs: Vec<String>,
    /// Load every dex when the network has at most this many.
    pub load_all_up_to: usize,
    /// Account whose fee tier should be used; `None` uses the base tier.
    pub user: Option<Address>,
}

impl Default for DiscoverOptions {
    fn default() -> Self {
        DiscoverOptions {
            featured_dexs: vec!["xyz".into()],
            load_all_up_to: 16,
            user: None,
        }
    }
}

/// Fetches the user's perp and spot fee rates (tier, staking and referral discounts included).
pub async fn fetch_user_fees(client: &HlClient, user: &Address) -> Result<UserFeeRates> {
    let raw: Value = client
        .info(json!({ "type": "userFees", "user": user.to_hex() }))
        .await?;
    let rates = user_fees_from_wire(&raw);
    let mut last = last_fees().lock().unwrap_or_else(PoisonError::into_inner);
    *last = Some((fees_key(client, user), crate::now_ms(), raw));
    Ok(rates)
}

type LastFees = Mutex<Option<(String, u64, Value)>>;

fn last_fees() -> &'static LastFees {
    static LAST: OnceLock<LastFees> = OnceLock::new();
    LAST.get_or_init(Default::default)
}

fn fees_key(client: &HlClient, user: &Address) -> String {
    format!("{} {}", client.host_key(), user.to_hex())
}

/// The last `userFees` answer of this address when it is at most `max_ms` old: a start reads it for the rates, and the
/// fee tier wants the volumes of the same answer a tenth of a second later.
pub fn recent_user_fees(client: &HlClient, user: &Address, max_ms: u64) -> Option<Value> {
    let last = last_fees().lock().unwrap_or_else(PoisonError::into_inner);
    let (key, at, raw) = last.as_ref()?;
    let fresh = crate::now_ms().saturating_sub(*at) <= max_ms && *key == fees_key(client, user);
    fresh.then(|| raw.clone())
}

/// Reads a `userFees` answer; a rate that is missing (or not a sane rate) keeps the base tier's.
pub fn user_fees_from_wire(raw: &Value) -> UserFeeRates {
    let base = UserFeeRates::default();
    // a fee above 1% or a rebate beyond 1% is no fee of Hyperliquid's: the base rate stays
    let rate = |key: &str, fallback: f64| {
        opt_f64(&raw[key])
            .filter(|r| r.is_finite() && (-0.01..=0.01).contains(r))
            .unwrap_or(fallback)
    };
    let share = |value: &Value| {
        opt_f64(value)
            .filter(|s| s.is_finite() && (0.0..1.0).contains(s))
            .unwrap_or(0.0)
    };
    let volume_14d = raw["dailyUserVlm"]
        .as_array()
        .map(|days| {
            days.iter()
                .map(|day| {
                    opt_f64(&day["userCross"]).unwrap_or(0.0)
                        + opt_f64(&day["userAdd"]).unwrap_or(0.0)
                })
                .filter(|v| v.is_finite() && *v >= 0.0)
                .sum()
        })
        .unwrap_or(0.0);
    UserFeeRates {
        taker: rate("userCrossRate", base.taker),
        maker: rate("userAddRate", base.maker),
        referral_discount: share(&raw["activeReferralDiscount"]),
        spot_taker: rate("userSpotCrossRate", base.spot_taker),
        spot_maker: rate("userSpotAddRate", base.spot_maker),
        staking_discount: share(&raw["activeStakingDiscount"]["discount"]),
        volume_14d,
    }
}

/// Validator perps plus HIP-3 perps. Costs one `perpDexs` request plus one `metaAndAssetCtxs`
/// request per loaded dex (weight 20 each against the 1200/minute IP budget).
pub async fn discover(client: &HlClient, options: &DiscoverOptions) -> Result<Universe> {
    // without the account's rates the base tier is assumed, and the universe says so
    let (user_fees, user_fees_known) = match &options.user {
        Some(user) => match fetch_user_fees(client, user).await {
            Ok(fees) => (fees, true),
            Err(_) => (UserFeeRates::default(), false),
        },
        None => (UserFeeRates::default(), false),
    };
    let dex_list: Vec<Option<PerpDexWire>> = client
        .info_kept(
            json!({ "type": "perpDexs" }),
            crate::client::DISCOVERY_KEPT_MS,
        )
        .await?;
    let load_all = dex_list.len() <= options.load_all_up_to;

    let mut universe = Universe {
        user_fees,
        user_fees_known,
        ..Default::default()
    };
    for (index, entry) in dex_list.iter().enumerate() {
        let (name, full_name) = match entry {
            None => (String::new(), "Hyperliquid".to_string()),
            Some(dex) => (dex.name.clone(), dex.full_name.clone()),
        };
        // Index 0 is the validator dex; a null anywhere else is a removed dex we must skip
        // without shifting the indices of the ones after it.
        if entry.is_none() && index != 0 {
            continue;
        }
        let loaded = index == 0 || load_all || options.featured_dexs.contains(&name);
        universe.dexs.push(DexInfo {
            name,
            full_name,
            deployer: entry.as_ref().and_then(|dex| dex.deployer.clone()),
            index: index as u32,
            loaded,
        });
    }

    // Open-interest caps come with the dex list: no extra request.
    let caps: HashMap<String, f64> = dex_list
        .iter()
        .flatten()
        .flat_map(|dex| dex.oi_caps())
        .collect();

    let targets: Vec<(String, u32)> = universe
        .dexs
        .iter()
        .filter(|d| d.loaded)
        .map(|d| (d.name.clone(), d.index))
        .collect();
    let requests = targets.iter().map(|(name, _)| {
        client.info_kept::<Value>(
            json!({ "type": "metaAndAssetCtxs", "dex": name }),
            crate::client::DISCOVERY_KEPT_MS,
        )
    });
    let responses = futures_util::future::join_all(requests).await;
    for ((name, index), response) in targets.iter().zip(responses) {
        // one third-party dex with odd metadata must not break discovery for the rest
        match response.and_then(|raw| parse_dex_markets(name, *index, &raw, &user_fees)) {
            Ok(markets) => universe.markets.extend(markets),
            Err(e) if *index == 0 => return Err(e),
            Err(e) => {
                tracing::warn!("could not load HIP-3 dex '{name}': {e}");
                if let Some(dex) = universe.dexs.iter_mut().find(|d| d.index == *index) {
                    dex.loaded = false;
                }
            }
        }
    }
    for market in universe.markets.iter_mut() {
        market.oi_cap_usd = caps.get(&market.coin).copied();
    }
    universe.reindex();
    Ok(universe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asset_ids_follow_the_documented_formula() {
        assert_eq!(asset_id(0, 0), 0, "BTC on mainnet");
        assert_eq!(asset_id(0, 4), 4);
        // Docs: test:ABC on testnet has perp_dex_index = 1, index_in_meta = 0 -> 110000.
        assert_eq!(asset_id(1, 0), 110_000);
        // Mainnet xyz (dex index 1): XYZ100 = 0, NVDA = 2, SP500 = 52.
        assert_eq!(asset_id(1, 2), 110_002);
        assert_eq!(asset_id(1, 52), 110_052);
        // Testnet xyz sits at dex index 65.
        assert_eq!(asset_id(65, 2), 750_002);
        assert_eq!(split_coin("xyz:NVDA"), ("xyz", "NVDA"));
        assert_eq!(split_coin("BTC"), ("", "BTC"));
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-12
    }

    #[test]
    fn fee_formula_matches_the_docs() {
        let base = UserFeeRates::default();
        // Validator perps: base tier 4.5 / 1.5 bps.
        let f = fee_rates(&base, false, 0.0, false, false);
        assert!(close(f.taker, 0.00045) && close(f.maker, 0.00015));
        // HIP-3, deployer fee scale 1.0, no growth mode (e.g. xyz:GOLD): 9 / 3 bps.
        let f = fee_rates(&base, true, 1.0, false, false);
        assert!(close(f.taker, 0.0009) && close(f.maker, 0.0003));
        // HIP-3 growth mode (e.g. xyz:NVDA): 0.9 / 0.3 bps.
        let f = fee_rates(&base, true, 1.0, true, false);
        assert!(close(f.taker, 0.00009) && close(f.maker, 0.00003));
        // Docs: growth-mode all-in taker is between 0.0045% and 0.009%.
        let f = fee_rates(&base, true, 0.0, true, false);
        assert!(close(f.taker, 0.000045));
        // Deployer scale below 1 adds linearly.
        let f = fee_rates(&base, true, 0.5, false, false);
        assert!(close(f.taker, 0.000675));
        // Referral discount (4%) applies to positive fees: observed 0.288 bps maker on xyz:NVDA.
        let referred = UserFeeRates {
            referral_discount: 0.04,
            ..base
        };
        let f = fee_rates(&referred, true, 1.0, true, false);
        assert!(close(f.maker, 0.0000288));
        // Rebates are not scaled by the HIP-3 multiplier.
        let mm = UserFeeRates {
            taker: 0.00024,
            maker: -0.00003,
            referral_discount: 0.0,
            ..base
        };
        let f = fee_rates(&mm, true, 1.0, true, false);
        assert!(close(f.maker, -0.000003));
    }

    /// A later discovery merged into the universe (Refresh Markets): a new listing joins with
    /// its dex, a known market is left exactly as it was, a market the later discovery no longer
    /// lists is kept and named - but only on a dex that discovery really read.
    #[test]
    fn a_later_discovery_adds_listings_and_drops_nothing() {
        let base = UserFeeRates::default();
        let dex = |name: &str, index: u32, loaded: bool| DexInfo {
            name: name.into(),
            full_name: name.to_uppercase(),
            deployer: None,
            index,
            loaded,
        };
        let perps = |name: &str, index: u32, coins: &[&str]| {
            let universe: Vec<Value> = coins
                .iter()
                .map(|coin| json!({ "szDecimals": 2, "name": coin, "maxLeverage": 10 }))
                .collect();
            parse_dex_markets(name, index, &json!([{ "universe": universe }, []]), &base).unwrap()
        };
        let mut universe = Universe::from_markets(
            [
                perps("", 0, &["BTC", "ETH"]),
                perps("xyz", 1, &["xyz:OLD", "xyz:GONE"]),
                perps("abc", 2, &["abc:KEPT"]),
            ]
            .concat(),
        );
        universe.dexs = vec![dex("", 0, true), dex("xyz", 1, true), dex("abc", 2, true)];
        universe.get_mut("BTC").unwrap().max_leverage = 40;

        let mut fresh = Universe::from_markets(
            [
                perps("", 0, &["BTC", "ETH", "SOL"]),
                perps("xyz", 1, &["xyz:OLD", "xyz:NEW"]),
                perps("new", 3, &["new:ONE"]),
            ]
            .concat(),
        );
        // the metadata of `abc` could not be loaded this time: its markets are not "gone"
        fresh.dexs = vec![
            dex("", 0, true),
            dex("xyz", 1, true),
            dex("abc", 2, false),
            dex("new", 3, true),
        ];

        let changes = universe.merge_listings(&fresh);
        assert_eq!(changes.added, ["SOL", "xyz:NEW", "new:ONE"]);
        assert_eq!(changes.removed, ["xyz:GONE"]);
        assert_eq!(universe.markets.len(), 8, "nothing is dropped");
        for coin in ["SOL", "xyz:NEW", "new:ONE", "xyz:GONE", "abc:KEPT"] {
            assert_eq!(universe.get(coin).map(|m| m.coin.as_str()), Some(coin));
        }
        assert_eq!(
            universe.get("BTC").unwrap().max_leverage,
            40,
            "a known market is the host's to update"
        );
        assert_eq!(universe.loaded_dexs(), ["", "xyz", "abc", "new"]);
        assert_eq!(universe.get("new:ONE").unwrap().asset_id, asset_id(3, 0));

        // the same discovery again: nothing new, the same market still named as gone
        let again = universe.merge_listings(&fresh);
        assert!(again.added.is_empty());
        assert_eq!(again.removed, ["xyz:GONE"]);
        assert_eq!(universe.markets.len(), 8);
    }

    /// A `userFees` answer as Hyperliquid sends it: the account's tier (staking included) and the
    /// referral discount, the days of volume summed; nonsense keeps the base rate.
    #[test]
    fn user_fees_read_from_the_wire() {
        let raw = json!({
            "dailyUserVlm": [
                { "date": "2026-11-27", "userCross": "1200000.5", "userAdd": "300000.0", "exchange": "9e9" },
                { "date": "2026-11-28", "userCross": "0.0", "userAdd": "50000.25", "exchange": "9e9" }
            ],
            "feeSchedule": { "cross": "0.00045", "add": "0.00015" },
            "userCrossRate": "0.000315",
            "userAddRate": "0.000105",
            "userSpotCrossRate": "0.00049",
            "userSpotAddRate": "0.00028",
            "activeReferralDiscount": "0.04",
            "activeStakingDiscount": { "bpsOfMaxSupply": "0.0001", "discount": "0.1" }
        });
        let fees = user_fees_from_wire(&raw);
        assert!(close(fees.taker, 0.000315) && close(fees.maker, 0.000105));
        assert!(close(fees.spot_taker, 0.00049) && close(fees.spot_maker, 0.00028));
        assert!(close(fees.referral_discount, 0.04) && close(fees.staking_discount, 0.1));
        assert!((fees.volume_14d - 1_550_000.75).abs() < 1e-6);
        let nonsense = user_fees_from_wire(&json!({
            "userCrossRate": "0.5", "userAddRate": "NaN", "activeReferralDiscount": "1.5",
            "activeStakingDiscount": { "discount": "-0.2" }, "dailyUserVlm": [{ "userCross": "-5" }]
        }));
        let base = UserFeeRates::default();
        assert!(close(nonsense.taker, base.taker) && close(nonsense.maker, base.maker));
        assert_eq!(
            (nonsense.referral_discount, nonsense.staking_discount),
            (0.0, 0.0)
        );
        assert_eq!(nonsense.volume_14d, 0.0);
        assert_eq!(user_fees_from_wire(&json!(null)), base);
    }

    /// The account's rates reach every market: validator perps, HIP-3 (growth mode and not) and
    /// spot pairs, by the same formula the discovery uses.
    #[test]
    fn universe_repriced_at_the_account_rates() {
        let raw = json!([
            { "universe": [
                { "szDecimals": 2, "name": "xyz:NVDA", "maxLeverage": 10, "growthMode": "enabled", "deployerFeeScale": "1.0" },
                { "szDecimals": 4, "name": "xyz:GOLD", "maxLeverage": 25, "deployerFeeScale": "1.0" }
            ], "collateralToken": 0 },
            []
        ]);
        let base = UserFeeRates::default();
        let mut markets = parse_dex_markets("xyz", 1, &raw, &base).unwrap();
        markets.extend(
            parse_dex_markets("", 0, &json!([{ "universe": [{ "szDecimals": 5, "name": "BTC", "maxLeverage": 40 }] }, []]), &base)
                .unwrap(),
        );
        let mut universe = Universe::from_markets(markets);
        assert!(!universe.user_fees_known);
        let vip = UserFeeRates {
            taker: 0.0003,
            maker: 0.0001,
            referral_discount: 0.04,
            ..base
        };
        universe.reprice(vip, true);
        assert!(universe.user_fees_known);
        for market in &universe.markets {
            let expected = fee_rates(
                &vip,
                market.is_hip3,
                market.deployer_fee_scale,
                market.growth_mode,
                false,
            );
            assert_eq!(market.fees, expected, "{}", market.coin);
        }
        assert!(close(
            universe.get("BTC").unwrap().fees.taker,
            0.0003 * 0.96
        ));
        assert!(close(
            universe.get("xyz:NVDA").unwrap().fees.taker,
            0.0003 * 2.0 * 0.1 * 0.96
        ));
    }

    #[test]
    fn parses_hip3_meta() {
        let raw = json!([
            { "universe": [
                { "szDecimals": 4, "name": "xyz:XYZ100", "maxLeverage": 30, "marginTableId": 30,
                  "growthMode": "enabled", "deployerFeeScale": "1.0" },
                { "szDecimals": 3, "name": "xyz:TSLA", "maxLeverage": 20, "growthMode": "enabled",
                  "deployerFeeScale": "1.0", "onlyIsolated": true, "marginMode": "noCross" },
                { "szDecimals": 4, "name": "xyz:GOLD", "maxLeverage": 25, "deployerFeeScale": "1.0" },
                { "szDecimals": 2, "name": "xyz:OLD", "maxLeverage": 5, "isDelisted": true }
              ],
              "collateralToken": 0 },
            [ { "funding": "0.00001", "openInterest": "15161.5", "prevDayPx": "27606.0",
                "dayNtlVlm": "927615008.3", "premium": "0.001", "oraclePx": "26338.0",
                "markPx": "26357.0", "midPx": "26368.0", "impactPxs": ["26366.0", "26372.99"] },
              { "funding": "0.0", "openInterest": "1.0", "prevDayPx": "386.04", "dayNtlVlm": "1.0",
                "premium": null, "oraclePx": "372.15", "markPx": "372.16", "midPx": null, "impactPxs": null },
              { "funding": "0.0", "openInterest": "1.0", "prevDayPx": "3710.2", "dayNtlVlm": "1.0",
                "oraclePx": "3576.3", "markPx": "3577.1", "midPx": "3577.25" } ]
        ]);
        let markets = parse_dex_markets("xyz", 1, &raw, &UserFeeRates::default()).unwrap();
        assert_eq!(markets.len(), 4);
        let xyz100 = &markets[0];
        assert_eq!(
            (xyz100.asset_id, xyz100.sz_decimals, xyz100.max_leverage),
            (110_000, 4, 30)
        );
        assert!(xyz100.growth_mode && xyz100.is_hip3);
        assert!(close(xyz100.fees.taker, 0.00009));
        let ctx = xyz100.ctx.unwrap();
        assert!((ctx.oracle_divergence_pct() - 0.07214).abs() < 1e-3);

        let tsla = &markets[1];
        assert_eq!(tsla.asset_id, 110_001);
        assert!(tsla.only_isolated);
        assert_eq!(tsla.margin_mode.as_deref(), Some("noCross"));
        assert_eq!(tsla.ctx.unwrap().mid_px, None);

        let gold = &markets[2];
        assert!(!gold.growth_mode);
        assert!(
            close(gold.fees.taker, 0.0009),
            "no growth mode -> 9 bps taker"
        );

        assert!(markets[3].is_delisted);
        assert!(markets[3].ctx.is_none(), "missing ctx is tolerated");

        // Isolated only: the deprecated flag or a margin mode without cross margin.
        assert!(tsla.isolated_only());
        assert!(
            !xyz100.isolated_only(),
            "no margin mode = normal, cross allowed"
        );
        let strict = Market {
            only_isolated: false,
            margin_mode: Some("strictIsolated".into()),
            ..tsla.clone()
        };
        assert!(strict.isolated_only());
        let normal = Market {
            only_isolated: false,
            margin_mode: Some("normal".into()),
            ..tsla.clone()
        };
        assert!(!normal.isolated_only());
    }

    #[test]
    fn oi_caps_from_dex_list() {
        // Shape of `perpDexs[i].assetToStreamingOiCap` (and of `perpDexLimits.coinToOiCap`).
        let dexs: Vec<Option<PerpDexWire>> = serde_json::from_value(json!([
            null,
            { "name": "xyz", "fullName": "XYZ", "deployer": "0x88806a71d74ad0a510b350545c9ae490912f0888",
              "assetToStreamingOiCap": [["xyz:AAPL", "200000000.0"], ["xyz:HOOD", "25000000.0"], ["xyz:BAD", "x"], ["xyz:NEG", "-1"], [7]],
              "assetToFundingMultiplier": [["xyz:AAPL", "0.5"]] },
            { "name": "old" }
        ]))
        .unwrap();
        let caps = dexs[1].as_ref().unwrap().oi_caps();
        assert_eq!(
            caps.len(),
            2,
            "malformed entries are skipped, never fatal: {caps:?}"
        );
        assert_eq!(caps["xyz:AAPL"], 200_000_000.0);
        assert_eq!(caps["xyz:HOOD"], 25_000_000.0);
        assert!(
            dexs[2].as_ref().unwrap().oi_caps().is_empty(),
            "a dex without caps"
        );
        assert!(oi_caps(&json!({ "unexpected": "shape" })).is_empty());
    }

    #[test]
    fn groups_the_same_underlying_across_deployers() {
        assert_eq!(base_symbol("xyz:SP500"), "SP500");
        assert_eq!(base_symbol("km:US500"), "SP500");
        assert_eq!(base_symbol("cash:USA500"), "SP500");
        assert_eq!(base_symbol("xyz:NVDA"), "NVDA");
        assert_eq!(base_symbol("flx:nvda"), "NVDA");
        assert_eq!(base_symbol("BTC"), "BTC");

        let meta = |name: &str, growth: bool| json!({ "szDecimals": 3, "name": name, "maxLeverage": 10, "growthMode": if growth { "enabled" } else { "" }, "deployerFeeScale": "1.0" });
        let dex = |dex: &str, index: u32, names: &[(&str, bool)]| {
            let universe: Vec<Value> = names.iter().map(|(n, g)| meta(n, *g)).collect();
            parse_dex_markets(
                dex,
                index,
                &json!([{ "universe": universe }, []]),
                &UserFeeRates::default(),
            )
            .unwrap()
        };
        let mut universe = Universe::default();
        universe.markets.extend(parse_dex_markets("", 0, &json!([{ "universe": [{ "szDecimals": 5, "name": "BTC", "maxLeverage": 40 }] }, []]), &UserFeeRates::default()).unwrap());
        universe.markets.extend(dex(
            "xyz",
            1,
            &[("xyz:NVDA", true), ("xyz:SP500", true), ("xyz:GOLD", false)],
        ));
        universe
            .markets
            .extend(dex("km", 5, &[("km:NVDA", true), ("km:US500", true)]));
        universe
            .markets
            .extend(dex("cash", 7, &[("cash:USA500", false)]));
        universe.reindex();

        let alts: Vec<&str> = universe
            .alternatives("xyz:SP500")
            .iter()
            .map(|m| m.coin.as_str())
            .collect();
        assert_eq!(alts, ["km:US500", "cash:USA500"]);
        let alts: Vec<&str> = universe
            .alternatives("km:NVDA")
            .iter()
            .map(|m| m.coin.as_str())
            .collect();
        assert_eq!(alts, ["xyz:NVDA"]);
        assert!(universe.alternatives("xyz:GOLD").is_empty());
        assert!(
            universe.alternatives("BTC").is_empty(),
            "validator perps have no deployer alternatives"
        );
        assert!(universe.alternatives("nope").is_empty());

        // The positional assetCtxs stream maps back through the universe order of each dex.
        assert_eq!(
            universe.dex_layout("xyz"),
            ["xyz:NVDA", "xyz:SP500", "xyz:GOLD"]
        );
        assert_eq!(universe.dex_layout(""), ["BTC"]);
        assert!(universe.dex_layout("nope").is_empty());
        universe.markets.retain(|m| m.coin != "cash:USA500");
        universe.dexs = vec![
            DexInfo {
                name: String::new(),
                full_name: "Hyperliquid".into(),
                deployer: None,
                index: 0,
                loaded: true,
            },
            DexInfo {
                name: "xyz".into(),
                full_name: "XYZ".into(),
                deployer: None,
                index: 1,
                loaded: true,
            },
            DexInfo {
                name: "cash".into(),
                full_name: "Cash".into(),
                deployer: None,
                index: 7,
                loaded: true,
            },
        ];
        universe.reindex();
        assert_eq!(
            universe.live_dexs(),
            ["", "xyz"],
            "a dex without live markets is skipped"
        );
    }

    #[test]
    fn parses_validator_meta() {
        let raw = json!([
            { "universe": [ { "szDecimals": 5, "name": "BTC", "maxLeverage": 40, "marginTableId": 56 },
                            { "szDecimals": 4, "name": "ETH", "maxLeverage": 25, "marginTableId": 55 } ] },
            []
        ]);
        let markets = parse_dex_markets("", 0, &raw, &UserFeeRates::default()).unwrap();
        assert_eq!(markets[1].asset_id, 1);
        assert!(!markets[1].is_hip3);
        assert!(close(markets[1].fees.taker, 0.00045));
        assert_eq!(markets[0].collateral_token, 0);
    }
}

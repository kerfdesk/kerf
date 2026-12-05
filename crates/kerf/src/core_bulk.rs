//! Bulk actions on the positions table, and the basket order.
//!
//! Close Losers and Close Winners close every perp position whose unrealized P&L is below or
//! above zero; Trim closes the same share of every one. Each close is the positions table's own
//! (a reduce-only IOC within the flatten slippage cap, or a reduce-only Smart Maker), so its
//! checks apply market by market: a partial close the exchange would refuse as below $10 is left
//! out and said so, the others go. A leg of a pair or a carry is left alone, since closing it by
//! itself would unhedge the other leg (the pair's card closes both), and so is a market with a
//! close or a reverse already working on it.
//!
//! A basket sends 2 to 6 orders at once, the total split by weight: an IOC on each leg within a
//! slippage cap from the touch, or a Smart Maker on each. Every leg is checked before the first
//! order goes, and the basket is refused whole when one of them would be.

use super::*;

/// Legs of a basket.
pub(super) const MIN_BASKET_LEGS: usize = 2;
pub(super) const MAX_BASKET_LEGS: usize = 6;
/// How far a basket IOC may reach through the touch, in bps.
const MAX_BASKET_SLIPPAGE_BPS: f64 = 500.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BulkAction {
    CloseLosers,
    CloseWinners,
    Trim,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BulkParams {
    pub action: BulkAction,
    /// `trim`: the share of every position to close (0.25 for 25%)
    #[serde(default)]
    pub fraction: Option<f64>,
    /// close as a maker (reduce-only Smart Maker) instead of at market
    #[serde(default)]
    pub maker: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BasketLeg {
    pub coin: String,
    pub is_buy: bool,
    /// share of the total relative to the other legs (default 1: an equal split)
    #[serde(default = "one")]
    pub weight: f64,
}

fn one() -> f64 {
    1.0
}

#[derive(Debug, Clone, Deserialize)]
pub struct BasketParams {
    pub legs: Vec<BasketLeg>,
    pub total_usd: f64,
    /// every leg as a Smart Maker instead of an IOC
    #[serde(default)]
    pub maker: bool,
    /// IOC legs: how far through the touch they may fill (default the flatten cap, 1-500 bps)
    #[serde(default)]
    pub slippage_bps: Option<f64>,
}

impl Core {
    /// Why a bulk action leaves the position on `coin` alone, if it does.
    fn bulk_blocker(&self, coin: &str) -> Option<String> {
        if let Some((id, _)) = self
            .pairs
            .iter()
            .find(|(_, p)| !p.is_terminal() && p.coins().contains(&coin))
        {
            return Some(format!(
                "a leg of {}: closing it alone would unhedge the other leg - close the pair from its card",
                Owner::Pair(*id).label()
            ));
        }
        if self
            .reverses
            .values()
            .any(|r| !r.is_terminal() && r.coin() == coin)
        {
            return Some("a reverse is working on it".into());
        }
        if self.chase_close_on(coin) {
            return Some("a passive close is working on it".into());
        }
        None
    }

    pub(super) fn bulk_positions(&mut self, params: &BulkParams) -> Result<Value, String> {
        let fraction = match params.action {
            BulkAction::Trim => {
                let fraction = params
                    .fraction
                    .ok_or("trim: give the share of every position to close")?;
                if !(fraction > 0.0 && fraction < 1.0) {
                    return Err(
                        "trim closes a share between 0 and 100% of every position (all of it is FLATTEN ALL)"
                            .into(),
                    );
                }
                fraction
            }
            BulkAction::CloseLosers | BulkAction::CloseWinners => 1.0,
        };
        let mut closed = Vec::new();
        let mut skipped = Vec::new();
        for position in self.positions_view() {
            let size = position.szi.parse::<f64>().unwrap_or(0.0);
            if size == 0.0
                || self
                    .universe
                    .get(&position.coin)
                    .is_none_or(|m| m.is_spot())
            {
                continue;
            }
            let picked = match (params.action, position.upnl) {
                (BulkAction::Trim, _) => true,
                (BulkAction::CloseLosers, Some(upnl)) => upnl < 0.0,
                (BulkAction::CloseWinners, Some(upnl)) => upnl > 0.0,
                // no mark: neither a loser nor a winner that the desk could tell
                (_, None) => false,
            };
            if !picked {
                continue;
            }
            let name = self.display_name(&position.coin);
            if let Some(why) = self.bulk_blocker(&position.coin) {
                skipped.push(json!({ "coin": position.coin, "name": name, "why": why }));
                continue;
            }
            let request = ApiRequest::ClosePosition {
                coin: position.coin.clone(),
                fraction,
                maker: params.maker,
            };
            match self.on_api(request) {
                Ok(result) => closed.push(json!({
                    "coin": position.coin,
                    "name": name,
                    "upnl": position.upnl,
                    "result": result,
                })),
                Err(why) => {
                    skipped.push(json!({ "coin": position.coin, "name": name, "why": why }))
                }
            }
        }
        let what = match params.action {
            BulkAction::CloseLosers => "close losers".to_string(),
            BulkAction::CloseWinners => "close winners".to_string(),
            BulkAction::Trim => format!("trim {}%", (fraction * 100.0).round()),
        };
        let text = format!(
            "{what}: {} position{} closing{}, {} left alone",
            closed.len(),
            if closed.len() == 1 { "" } else { "s" },
            if params.maker {
                " as a maker"
            } else {
                " at market"
            },
            skipped.len()
        );
        self.log_exec(
            "manual",
            "bulk",
            "",
            text,
            "sent".into(),
            true,
            Timing::default(),
        );
        Ok(json!({ "action": what, "closed": closed, "skipped": skipped }))
    }

    /// The limit of an IOC `bps` through the touch.
    pub(super) fn ioc_limit_at(
        &self,
        coin: &str,
        is_buy: bool,
        bps: f64,
    ) -> Result<Decimal, String> {
        let grid = self.universe.get(coin).ok_or("unknown market")?.grid();
        let touch = self
            .books
            .get(coin)
            .and_then(|book| {
                if is_buy {
                    book.best_ask()
                } else {
                    book.best_bid()
                }
            })
            .map(|l| l.px)
            .ok_or_else(|| {
                format!(
                    "{}: no {} in the book",
                    self.display_name(coin),
                    if is_buy { "ask" } else { "bid" }
                )
            })?;
        let slip = px::from_f64(bps / 10_000.0);
        let bound = touch
            .checked_mul(if is_buy {
                Decimal::ONE + slip
            } else {
                Decimal::ONE - slip
            })
            .ok_or("price out of range")?;
        Ok(px::round_px(
            bound,
            grid,
            if is_buy { Round::Up } else { Round::Down },
        ))
    }

    pub(super) fn basket(&mut self, params: &BasketParams, now: u64) -> Result<Value, String> {
        let legs = &params.legs;
        if !(MIN_BASKET_LEGS..=MAX_BASKET_LEGS).contains(&legs.len()) {
            return Err(format!(
                "a basket has {MIN_BASKET_LEGS} to {MAX_BASKET_LEGS} legs, this one {}",
                legs.len()
            ));
        }
        let mut seen = HashSet::new();
        for leg in legs {
            if !seen.insert(leg.coin.as_str()) {
                return Err(format!(
                    "{} is in the basket twice",
                    self.display_name(&leg.coin)
                ));
            }
            if !(leg.weight.is_finite() && leg.weight > 0.0) {
                return Err(format!(
                    "{}: a weight is a positive number",
                    self.display_name(&leg.coin)
                ));
            }
        }
        if !(params.total_usd.is_finite() && params.total_usd > 0.0) {
            return Err("enter the basket's total in USD".into());
        }
        let bps = params.slippage_bps.unwrap_or(FLATTEN_SLIPPAGE_BPS);
        if !(1.0..=MAX_BASKET_SLIPPAGE_BPS).contains(&bps) {
            return Err(format!(
                "the slippage cap is 1 to {MAX_BASKET_SLIPPAGE_BPS:.0} bps"
            ));
        }
        let weights: f64 = legs.iter().map(|l| l.weight).sum();
        // every leg is checked before anything is sent
        let mut planned = Vec::new();
        for leg in legs {
            let name = self.display_name(&leg.coin);
            let market = self
                .universe
                .get(&leg.coin)
                .ok_or_else(|| format!("unknown market {}", leg.coin))?;
            let (spot, sz_decimals) = (market.is_spot(), market.sz_decimals);
            if self.reduce_only.contains(&leg.coin) || self.paused.contains(&leg.coin) {
                return Err(format!("{name}: the HIP-3 Guard holds this market"));
            }
            self.require_fresh(&leg.coin, now)?;
            let usd = params.total_usd * leg.weight / weights;
            let coins = self.mid_of(&leg.coin).map(|mid| usd / mid);
            self.tilt_gate(&leg.coin, leg.is_buy, coins, Some(usd), now)?;
            let mid = self
                .mid_of(&leg.coin)
                .ok_or_else(|| format!("{name}: no price yet"))?;
            let size = hl_engines::size_for_usd(usd, mid, sz_decimals);
            if usd < hl_engines::MIN_ORDER_NOTIONAL || size.is_zero() {
                return Err(format!(
                    "{name}: ${usd:.2} of the basket is below the $10 minimum order"
                ));
            }
            if spot && !leg.is_buy {
                let free = self.spot_free(&leg.coin, None).unwrap_or(Decimal::ZERO);
                if size > free {
                    return Err(format!(
                        "{name}: {} free and this leg sells {} - there is no short on spot",
                        px::wire(free),
                        px::wire(size)
                    ));
                }
            }
            let limit = if params.maker {
                None
            } else {
                Some(self.ioc_limit_at(&leg.coin, leg.is_buy, bps)?)
            };
            planned.push((leg.clone(), usd, size, limit, name));
        }
        let mut sent = Vec::new();
        for (leg, usd, size, limit, name) in planned {
            let mut row = json!({
                "coin": leg.coin,
                "name": name,
                "is_buy": leg.is_buy,
                "usd": usd,
                "size": px::wire(size),
            });
            match limit {
                Some(limit) => {
                    let asset = self
                        .universe
                        .get(&leg.coin)
                        .map(|m| m.asset_id)
                        .ok_or("unknown market")?;
                    let req_id = self.next_manual_req();
                    self.exec(
                        Owner::Manual,
                        ExecCmd::Place {
                            req_id,
                            coin: leg.coin.clone(),
                            asset,
                            is_buy: leg.is_buy,
                            px: limit,
                            sz: size,
                            tif: Tif::Ioc,
                            reduce_only: false,
                            cloid: make_cloid(0, 9, req_id),
                        },
                    );
                    row["limit_px"] = json!(px::wire(limit));
                }
                None => {
                    let chase = ChaseParams {
                        coin: leg.coin.clone(),
                        is_buy: leg.is_buy,
                        usd: None,
                        size: Some(to_f64(size)),
                        offset_ticks: 0,
                        max_chase_bps: default_max_chase(),
                        slice_usd: None,
                        reduce_only: false,
                        min_requote_ms: None,
                        shield_enabled: None,
                        exchange_stop: None,
                        stealth: false,
                        split: false,
                        zero_overfill: false,
                        toxicity: None,
                    };
                    match self.on_api(ApiRequest::ChaseStart(chase)) {
                        Ok(answer) => row["id"] = answer["id"].clone(),
                        Err(why) => row["error"] = json!(why),
                    }
                }
            }
            sent.push(row);
        }
        let text = format!(
            "basket of {} legs, ${:.2}{}",
            sent.len(),
            params.total_usd,
            if params.maker {
                " - a Smart Maker on each".to_string()
            } else {
                format!(" - an IOC on each within {bps} bps")
            }
        );
        self.log_exec(
            "manual",
            "basket",
            "",
            text,
            "sent".into(),
            true,
            Timing::default(),
        );
        Ok(json!({ "legs": sent }))
    }
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Chase Close: part or all of a position closed passively, reduce-only, by a Smart Maker that
//! follows the best bid or ask, and closed by a protected IOC instead once the market has run
//! against the position by more than a threshold. The IOC goes out only after the chase is over
//! and its fills are known, and only for what is still open of the asked size: nothing is closed
//! twice, and nothing is ever opened (both orders are reduce-only).

use super::*;

/// Threshold when none is given, in bps.
const DEFAULT_ESCALATE_BPS: f64 = 30.0;
const MIN_ESCALATE_BPS: f64 = 2.0;
const MAX_ESCALATE_BPS: f64 = 500.0;

#[derive(Debug, Clone, Deserialize)]
pub struct ChaseCloseParams {
    pub coin: String,
    /// share of the position, 0 < fraction <= 1 (25%, 50%, 100% in the panel)
    pub fraction: f64,
    /// how far the market may run against the position before the rest closes at market, in bps
    #[serde(default)]
    pub escalate_bps: Option<f64>,
}

/// The most a chase exit follows the touch when the caller names no limit: as far as it goes.
const EXIT_MAX_CHASE_BPS: f64 = 10_000.0;

/// CHASE EXIT: part or all of a position closed by a reduce-only Smart Maker that follows the
/// best bid or ask until it is filled or canceled. Unlike a chase close it never goes to market:
/// no taker fee, no slippage, and no promise of a fill.
#[derive(Debug, Clone, Deserialize)]
pub struct ChaseExitParams {
    pub coin: String,
    /// share of the position, 0 < fraction <= 1 (the whole position when absent)
    #[serde(default = "whole")]
    pub fraction: f64,
    /// how far from where it started the order may follow the touch, in bps (no limit when absent)
    #[serde(default)]
    pub max_chase_bps: Option<f64>,
}

fn whole() -> f64 {
    1.0
}

/// A chase close being watched for its escalation.
#[derive(Debug, Clone)]
pub(super) struct Escalation {
    coin: String,
    /// the close sells (the position is long)
    sells: bool,
    /// the touch the close started from: the best ask for a sell, the best bid for a buy
    start_px: f64,
    bps: f64,
    target: Decimal,
    /// the chase was stopped for the IOC
    escalated: bool,
}

impl Escalation {
    /// What the close was asked to close.
    pub(super) fn target(&self) -> Decimal {
        self.target
    }

    /// The close sells (the position is long).
    pub(super) fn sells(&self) -> bool {
        self.sells
    }
}

impl Core {
    /// The book as it stands judged for the escalation of the chase closes on `coin`: after a
    /// stall nobody waits for the next frame to learn how far the market ran in the dark.
    pub(super) fn escalations_recheck(&mut self, coin: &str, now: u64) {
        if let Some(book) = self.books.get(coin).cloned() {
            self.escalations_on_book(&book, now);
        }
    }

    /// The passive closes working on `coin` are stopped (a close of the whole position at market
    /// replaces them): their orders are canceled and no escalation of theirs fires afterwards.
    pub(super) fn stop_passive_exits(&mut self, coin: &str, now: u64) -> usize {
        let ids: Vec<u32> = self
            .chases
            .iter()
            .filter(|(_, c)| !c.is_terminal() && c.coin() == coin && c.config().reduce_only)
            .map(|(id, _)| *id)
            .collect();
        for id in &ids {
            self.escalations.remove(id);
            let commands = self
                .chases
                .get_mut(id)
                .map(|c| c.cancel(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(*id), commands);
        }
        ids.len()
    }

    /// Whether a passive close with its escalation is working on `coin`.
    pub(super) fn chase_close_on(&self, coin: &str) -> bool {
        self.escalations.values().any(|e| e.coin == coin)
    }

    /// The Smart Makers that are a CHASE EXIT and still listed, lowest id first.
    pub(super) fn chase_exits_view(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = self
            .chase_exits
            .iter()
            .copied()
            .filter(|id| self.chases.contains_key(id))
            .collect();
        ids.sort_unstable();
        ids
    }

    /// Whether a CHASE EXIT is working on `coin`.
    fn chase_exit_on(&self, coin: &str) -> bool {
        self.chase_exits.iter().any(|id| {
            self.chases
                .get(id)
                .is_some_and(|c| !c.is_terminal() && c.coin() == coin)
        })
    }

    pub(super) fn chase_exit_start(&mut self, params: &ChaseExitParams) -> Result<Value, String> {
        let coin = params.coin.clone();
        let max_chase = params.max_chase_bps.unwrap_or(EXIT_MAX_CHASE_BPS);
        if !(max_chase.is_finite() && (1.0..=EXIT_MAX_CHASE_BPS).contains(&max_chase)) {
            return Err(format!(
                "the chase limit is between 1 and {EXIT_MAX_CHASE_BPS:.0} bps"
            ));
        }
        if self.universe.get(&coin).is_some_and(|m| m.is_spot()) {
            return Err(format!(
                "CHASE EXIT closes a perp position: {} is a spot pair - sell it with Smart Maker",
                self.display_name(&coin)
            ));
        }
        if self.chase_exit_on(&coin) || self.chase_close_on(&coin) {
            return Err(
                "a passive close is already working on this market: cancel it first".into(),
            );
        }
        let position = self.held_now(&coin);
        if position.is_zero() {
            return Err("no position on this market".into());
        }
        let sz_decimals = self
            .universe
            .get(&coin)
            .map(|m| m.sz_decimals)
            .ok_or("unknown market")?;
        let size = close_size(position.abs(), params.fraction, sz_decimals)?;
        let is_buy = position < Decimal::ZERO;
        let mid = self.mid_of(&coin).ok_or("no price for this market yet")?;
        let px = self
            .books
            .get(&coin)
            .and_then(|b| if is_buy { b.best_bid() } else { b.best_ask() })
            .map_or(mid, |l| to_f64(l.px).min(mid));
        partial_close_allowed(params.fraction, size, position.abs(), px)?;
        let notional = to_f64(size) * px;
        if notional < hl_engines::MIN_ORDER_NOTIONAL {
            return Err(format!("this close is ${notional:.2}: a maker order under $10 cannot rest on Hyperliquid - close 100% at market (allowed below $10)"));
        }
        let started = self.on_api(ApiRequest::ChaseStart(ChaseParams {
            coin: coin.clone(),
            is_buy,
            usd: None,
            size: Some(to_f64(size)),
            offset_ticks: 0,
            max_chase_bps: max_chase,
            slice_usd: None,
            reduce_only: true,
            min_requote_ms: None,
            shield_enabled: None,
            exchange_stop: None,
            stealth: false,
            split: false,
            zero_overfill: false,
            toxicity: None,
            urgency: None,
            join_best: false,
            from_bot: false,
            limit_px: None,
        }))?;
        let id = started["id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or("the exit did not start")?;
        self.chase_exits.insert(id);
        self.chase_exits.retain(|id| self.chases.contains_key(id));
        self.log_exec(
            Owner::Chase(id).label(),
            "close",
            &coin,
            format!(
                "CHASE EXIT: {} {} reduce-only, passive at the best {}",
                if is_buy { "buy" } else { "sell" },
                px::wire(size),
                if is_buy { "bid" } else { "ask" }
            ),
            "started".into(),
            true,
            Timing::default(),
        );
        self.state_dirty = true;
        Ok(json!({
            "id": id,
            "size": px::wire(size),
            "side": if is_buy { "buy" } else { "sell" },
            "reduce_only": true,
            "passive": true,
            "max_chase_bps": max_chase,
        }))
    }

    pub(super) fn chase_close_start(&mut self, params: &ChaseCloseParams) -> Result<Value, String> {
        let bps = params.escalate_bps.unwrap_or(DEFAULT_ESCALATE_BPS);
        if !(MIN_ESCALATE_BPS..=MAX_ESCALATE_BPS).contains(&bps) {
            return Err(format!(
                "the escalation threshold must be between {MIN_ESCALATE_BPS:.0} and {MAX_ESCALATE_BPS:.0} bps"
            ));
        }
        let coin = params.coin.clone();
        if self
            .escalations
            .values()
            .any(|e| e.coin == coin && !e.escalated)
        {
            return Err("a chase close is already working on this market".into());
        }
        let position = self.held_now(&coin);
        if position.is_zero() {
            return Err("no position on this market".into());
        }
        let sells = position > Decimal::ZERO;
        let started = self.on_api(ApiRequest::ClosePosition {
            coin: coin.clone(),
            fraction: params.fraction,
            maker: true,
        })?;
        let id = started["id"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or("the close did not start")?;
        let target = self
            .chases
            .get(&id)
            .map(|c| c.total_sz())
            .ok_or("the close did not start")?;
        let book = self.books.get(&coin);
        let touch = book
            .and_then(|b| if sells { b.best_ask() } else { b.best_bid() })
            .map(|l| to_f64(l.px))
            .or_else(|| self.mid_of(&coin))
            .ok_or("no price for this market yet")?;
        self.escalations.insert(
            id,
            Escalation {
                coin,
                sells,
                start_px: touch,
                bps,
                target,
                escalated: false,
            },
        );
        Ok(json!({ "id": id, "size": px::wire(target), "escalate_bps": bps }))
    }

    /// A book of a market with a chase close: how far it has run against the position.
    pub(super) fn escalations_on_book(&mut self, book: &L2Book, now: u64) {
        let due: Vec<u32> = self
            .escalations
            .iter()
            .filter(|(_, e)| !e.escalated && e.coin == book.coin)
            .filter(|(_, e)| {
                // a long's close is hurt by a falling bid, a short's by a rising ask
                let against = if e.sells {
                    book.best_bid()
                        .map(|l| (e.start_px - to_f64(l.px)) / e.start_px)
                } else {
                    book.best_ask()
                        .map(|l| (to_f64(l.px) - e.start_px) / e.start_px)
                };
                against.is_some_and(|moved| moved * 10_000.0 >= e.bps)
            })
            .map(|(id, _)| *id)
            .collect();
        for id in due {
            let Some(escalation) = self.escalations.get_mut(&id) else {
                continue;
            };
            escalation.escalated = true;
            let (coin, bps) = (escalation.coin.clone(), escalation.bps);
            let commands = self
                .chases
                .get_mut(&id)
                .map(|c| c.cancel(now))
                .unwrap_or_default();
            self.run_cmds(Owner::Chase(id), commands);
            self.log_exec(
                Owner::Chase(id).label(),
                "close",
                &coin,
                format!("the market ran {bps:.0} bps against the close: the rest closes at market once the passive order is off"),
                "escalate".into(),
                true,
                Timing::default(),
            );
        }
    }

    /// Escalated closes whose chase is over send their IOC; closes done passively are let go.
    pub(super) fn escalations_tick(&mut self) {
        let finished: Vec<u32> = self
            .escalations
            .keys()
            .copied()
            .filter(|id| self.chases.get(id).is_none_or(|c| c.is_terminal()))
            .collect();
        for id in finished {
            let Some(escalation) = self.escalations.remove(&id) else {
                continue;
            };
            if !escalation.escalated {
                continue;
            }
            let filled = self.chases.get(&id).map_or(Decimal::ZERO, |c| c.filled());
            let open = self.held_now(&escalation.coin);
            // still on the side that was being closed, and no more than was asked or is open
            let same_side = if escalation.sells {
                open > Decimal::ZERO
            } else {
                open < Decimal::ZERO
            };
            let rest = (escalation.target - filled).min(open.abs());
            if !same_side || rest <= Decimal::ZERO {
                continue;
            }
            let result = self.send_ioc(
                Owner::Manual,
                &escalation.coin,
                !escalation.sells,
                rest,
                true,
            );
            let (text, ok) = match result {
                Ok(()) => (
                    format!(
                        "chase close: {} of {} closed passively, the rest {} by a reduce-only IOC",
                        px::wire(filled),
                        px::wire(escalation.target),
                        px::wire(rest)
                    ),
                    true,
                ),
                Err(error) => (
                    format!(
                        "chase close: the IOC for the rest {} could not go out: {error}",
                        px::wire(rest)
                    ),
                    false,
                ),
            };
            if !ok {
                self.alert(AlertLevel::Critical, &escalation.coin, text.clone());
            }
            self.log_exec(
                Owner::Chase(id).label(),
                "close",
                &escalation.coin,
                text,
                if ok { "sent" } else { "failed" }.into(),
                ok,
                Timing::default(),
            );
        }
    }

    /// CANCEL ALL / FLATTEN ALL / Stop All: an escalation never sends its IOC after them (FLATTEN
    /// ALL closes the position its own way).
    pub(super) fn drop_escalations(&mut self) {
        self.escalations.clear();
    }
}

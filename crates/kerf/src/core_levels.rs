// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A stop or a target that is not of this market.
//!
//! A price picked on the chart of BTC once landed in the stop of a HYPE order: a short at 64 went out with its stop
//! at 60136 and nobody was asked. The page gives a price only to a form of its own market now, and this is the
//! second line, whoever asks: a stop or a target further than [`FAR_TIMES`] times from the mark is refused where the
//! request comes in, before anything is sent, with the two prices and the market in words.
//!
//! One rule at the doors every request passes (`request_refusal`), so an order form, the chart, the automation API,
//! an agent's proposal and a script have the same one; a bot's trigger order is asked the same question where it is
//! read. Only the prices a request names are judged. A level the exchange holds already passes as it is, or a position
//! that made six times its price could not have its take-profit set beside the old stop. A stop the desk works out
//! itself (breakeven, a trail, a distance in percent) names no price and is not asked. Closing, canceling and
//! flattening carry no level. With no price of the market yet there is nothing to compare with, and nothing is said.

use super::*;
use hl_engines::position_protector::ProtectMode;

/// Further from the mark than this many times, up or down, is another market's price.
const FAR_TIMES: f64 = 5.0;

/// Why `px` is no `what` of `market`, whose mark is `mark`. None: it may be, or the market has no price yet.
pub(super) fn far_level(what: &str, px: f64, market: &str, mark: f64) -> Option<String> {
    let positive = |v: f64| v.is_finite() && v > 0.0;
    if !positive(px) || !positive(mark) {
        return None;
    }
    let shown = |v: f64| format!("{}", (v * 1e6).round() / 1e6);
    let times = |v: f64| {
        if v >= 10.0 {
            format!("{v:.0}")
        } else {
            format!("{v:.1}")
        }
    };
    let far = if px > mark * FAR_TIMES {
        format!("{} times", times(px / mark))
    } else if px * FAR_TIMES < mark {
        format!("1/{} of", times(mark / px))
    } else {
        return None;
    };
    Some(format!(
        "{what} {} is {far} the market price of {market}, {}: check the market",
        shown(px),
        shown(mark)
    ))
}

/// The prices of a stop and its targets, each with its name.
fn levels_of(cfg: &BracketConfig) -> Vec<(&'static str, f64)> {
    let single = [("stop", cfg.stop_px), ("take-profit", cfg.tp_px)];
    let rungs = cfg.tp_ladder.iter().filter(|rung| !rung.done);
    single
        .into_iter()
        .chain(rungs.map(|rung| ("take-profit", rung.px)))
        .filter_map(|(what, px)| px.map(|px| (what, px)))
        .collect()
}

/// The price a trail starts at, when it is given as a price. One of another market never starts it on a long, whose
/// stop then stays where it was, and starts it at once on a short.
fn trail_start(cfg: &Option<ProtectConfig>) -> Option<(&'static str, f64)> {
    match cfg.as_ref()?.mode {
        ProtectMode::Trail { activate_px, .. } => activate_px.map(|px| ("trail start", px)),
        ProtectMode::AutoBe { .. } => None,
    }
}

/// The market and the levels a request names.
fn named_levels(request: &ApiRequest) -> Option<(&str, Vec<(&'static str, f64)>)> {
    let of = |cfg: &Option<BracketConfig>| cfg.as_ref().map(levels_of).unwrap_or_default();
    Some(match request {
        ApiRequest::Ext { inner, .. } => return named_levels(inner),
        ApiRequest::ChaseStart(p) => (&p.coin, of(&p.exchange_stop)),
        ApiRequest::LadderStart(p) | ApiRequest::LadderPreview(p) => {
            (&p.coin, of(&p.exchange_stop))
        }
        ApiRequest::TwapStart(p) | ApiRequest::TwapPreview(p) => (&p.coin, of(&p.exchange_stop)),
        ApiRequest::EntryStart(p) | ApiRequest::EntryPreview(p) => {
            let mut levels = of(&p.exchange_stop);
            levels.extend(trail_start(&p.protect));
            (&p.coin, levels)
        }
        ApiRequest::Protect { coin, cfg } => (coin, trail_start(cfg).into_iter().collect()),
        ApiRequest::StrategyEntry { order, stop } => (&order.coin, levels_of(stop)),
        ApiRequest::PositionStop { coin, cfg } => (coin, levels_of(cfg)),
        ApiRequest::PositionStopCover { coin, cfg } => (coin, of(cfg)),
        ApiRequest::MoveOrder { coin, kind, px, .. } => match kind {
            tasks::MoveKind::Sl => (coin, vec![("stop", *px)]),
            tasks::MoveKind::Tp => (coin, vec![("take-profit", *px)]),
            tasks::MoveKind::Limit => return None,
        },
        ApiRequest::GuardOracleStop {
            coin,
            stop_px: Some(px),
        } => (coin, vec![("stop", *px)]),
        _ => return None,
    })
}

impl Core {
    /// What the desk refuses of a request before it is looked at any further: something a spot pair does not have,
    /// or a stop or target that is no price of this market.
    pub(super) fn request_refusal(&self, request: &ApiRequest) -> Option<String> {
        self.spot_refusal(request)
            .or_else(|| self.level_refusal(request))
    }

    /// Why a stop or a target the request names is not of its market (see the head of this file).
    fn level_refusal(&self, request: &ApiRequest) -> Option<String> {
        let (coin, levels) = named_levels(request)?;
        let held: Vec<f64> = self
            .brackets
            .values()
            .filter(|b| b.coin() == coin)
            .flat_map(|b| levels_of(&b.config()))
            .map(|(_, px)| px)
            .chain(self.protectors.get(coin).and_then(|p| {
                let set = Some(*p.config());
                trail_start(&set).map(|(_, px)| px)
            }))
            .collect();
        levels
            .into_iter()
            .filter(|(_, px)| !held.iter().any(|held| (held - px).abs() <= px * 1e-9))
            .find_map(|(what, px)| self.far_from_market(coin, what, px))
    }

    /// [`far_level`] against the mark of `coin` (the price every dollar limit reads).
    pub(super) fn far_from_market(&self, coin: &str, what: &str, px: f64) -> Option<String> {
        far_level(what, px, &self.display_name(coin), self.bot_mark(coin))
    }
}

#[cfg(test)]
#[path = "core_levels_tests.rs"]
mod tests;

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! BE, the exchange stop at the entry plus the round-trip fees, and its preview: the numbers the
//! stop is made of, worked out once for the button and for the preview that sends nothing.
//!
//! The way out is the stop's market order: the account's own taker rate for the market (what the
//! desk read from `userFees`, with the HIP-3 deployer's share and growth mode in it). A stop
//! takes, and since 1.3 an order that takes carries no builder code: KERF's share is in the way in
//! alone, where a post-only order of an algorithm made it. The way in is what the fills that opened
//! the position really paid when this session made them, a maker fill included; a position from
//! before this session is given the conservative taker fee, and the preview says so.

use super::*;
use hl_core::px::Grid;

/// What a breakeven stop is made of.
#[derive(Debug, Clone, Copy)]
pub(super) struct Inputs {
    pub(super) is_long: bool,
    pub(super) entry: f64,
    pub(super) mark: f64,
    /// the fee already paid on the way in, as a fraction of notional
    pub(super) entry_fee: f64,
    /// the entry fee is what the fills paid, not an assumption
    pub(super) entry_known: bool,
    /// the stop's market order: the account's taker rate and KERF's share
    pub(super) exit_fee: f64,
    /// funding the position has paid since it was opened (the exchange's `cumFunding.sinceOpen`),
    /// as a fraction of its notional at the entry; negative when it was received; 0 when unknown
    pub(super) funding: f64,
    pub(super) grid: Grid,
}

impl Inputs {
    pub(super) fn round_trip_bps(&self) -> f64 {
        (self.entry_fee.clamp(0.0, 0.05) + self.exit_fee.clamp(0.0, 0.05)) * 10_000.0
    }

    /// What the position has cost so far besides price: the entry fee and the funding paid since
    /// it was opened. Funding received lowers it, never below zero: breakeven is not moved to the
    /// losing side of the entry on the strength of funding that may yet be paid back.
    pub(super) fn carried_cost(&self) -> f64 {
        (self.entry_fee + self.funding).max(0.0)
    }
}

/// The fee rate the newest fills on the position's side paid, taken back until they make up `size`:
/// what they were charged (the builder's share included) over their notional. `None` when the
/// session's fills do not cover the position (it was opened before), or there is nothing to go by.
pub(super) fn paid_entry_rate(
    fills: &VecDeque<FillRecord>,
    coin: &str,
    is_long: bool,
    size: f64,
    estimate: impl Fn(&FillRecord) -> f64,
) -> Option<f64> {
    if !(size > 0.0 && size.is_finite()) {
        return None;
    }
    let (mut left, mut fee, mut notional) = (size, 0.0, 0.0);
    for fill in fills
        .iter()
        .rev()
        .filter(|f| f.coin == coin && f.is_buy == is_long && f.sz > 0.0)
    {
        let take = fill.sz.min(left);
        let share = take / fill.sz;
        fee += fill.fee.unwrap_or_else(|| estimate(fill)) * share;
        notional += fill.notional * share;
        left -= take;
        if left <= size * 1e-6 {
            break;
        }
    }
    (left <= size * 1e-3 && notional > 0.0).then(|| fee / notional)
}

impl Core {
    /// The numbers of the breakeven stop of `coin`, or why there are none (the same words the
    /// button refuses with).
    pub(super) fn breakeven_inputs(&self, coin: &str) -> Result<Inputs, String> {
        let position = self.position_of(coin);
        if position.is_zero() {
            return Err("no position on this market".into());
        }
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let is_long = position > Decimal::ZERO;
        let entry = self
            .entry_of(coin)
            .ok_or("no entry price for this position yet")?;
        let mark = self.mid_of(coin).ok_or("no price for this market yet")?;
        // KERF's fee rides on a post-only order of an algorithm alone: a maker fill of the way in
        // may have paid it, the stop's way out (a taker) never does
        let builder = self.fee_stamp(coin).rate_on(market.is_spot(), is_long);
        // the stop's order always takes liquidity
        let exit_fee = market.fees.taker;
        let (maker, taker) = (market.fees.maker, market.fees.taker);
        let paid = paid_entry_rate(
            &self.fill_journal,
            coin,
            is_long,
            to_f64(position.abs()),
            |fill| fill.notional * (if fill.crossed { taker } else { maker + builder }),
        );
        Ok(Inputs {
            is_long,
            entry,
            mark,
            // the way in may have been a taker fill: unless the fills say otherwise it is assumed to be
            entry_fee: paid.unwrap_or(taker),
            entry_known: paid.is_some(),
            exit_fee,
            funding: self.funding_fraction(coin, entry, to_f64(position.abs())),
            grid: market.grid(),
        })
    }

    /// Funding paid by the open position of `coin` since it was opened, over its notional at the
    /// entry (0 on paper, and until the account has been read).
    pub(super) fn funding_fraction(&self, coin: &str, entry: f64, size: f64) -> f64 {
        let notional = entry * size;
        match self.funding_since_open.get(coin) {
            Some(paid) if notional > 0.0 && paid.is_finite() => {
                (paid / notional).clamp(-0.05, 0.05)
            }
            _ => 0.0,
        }
    }

    /// `GET /api/positions/breakeven?coin=`: where BE would put the stop and what it costs, with
    /// nothing sent. A position that cannot have it yet is an answer with `ok: false` and the reason.
    pub(super) fn breakeven_preview(&self, coin: &str) -> Result<Value, String> {
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let tier = json!(self.fee_standing.tier());
        let mut view = json!({
            "coin": coin,
            "entry_px": 0.0,
            "stop_px": 0.0,
            "buffer_bps": 0.0,
            // with no position yet: both ways taker, the dearest case
            "round_trip_bps": market.fees.taker * 2.0 * 10_000.0,
            "fee_tier": tier,
            "ok": false,
            "problem": Value::Null,
            "entry_fee_bps": market.fees.taker * 10_000.0,
            "exit_fee_bps": market.fees.taker * 10_000.0,
            // KERF's part of the stop's way out: none (a stop takes, and carries no builder code)
            "builder_bps": 0.0,
            "entry_fee_known": false,
            "funding_bps": 0.0,
            "funding_usd": Value::Null,
        });
        let inputs = match self.breakeven_inputs(coin) {
            Ok(inputs) => inputs,
            Err(problem) => {
                view["problem"] = json!(problem);
                return Ok(view);
            }
        };
        view["entry_px"] = json!(inputs.entry);
        view["round_trip_bps"] = json!(inputs.round_trip_bps());
        view["entry_fee_bps"] = json!(inputs.entry_fee * 10_000.0);
        view["exit_fee_bps"] = json!(inputs.exit_fee * 10_000.0);
        view["entry_fee_known"] = json!(inputs.entry_known);
        view["funding_bps"] = json!(inputs.funding * 10_000.0);
        view["funding_usd"] = json!(self.funding_since_open.get(coin));
        // the level whatever the mark is, then whether a stop there would hold
        match bracket::breakeven_level(
            inputs.is_long,
            inputs.entry,
            inputs.carried_cost(),
            inputs.exit_fee,
            inputs.grid,
        ) {
            Ok(level) => {
                view["stop_px"] = json!(level.stop_px);
                view["buffer_bps"] = json!(level.buffer_bps);
            }
            Err(problem) => {
                view["problem"] = json!(problem);
                return Ok(view);
            }
        }
        match bracket::breakeven_stop(
            inputs.is_long,
            inputs.entry,
            inputs.mark,
            inputs.carried_cost(),
            inputs.exit_fee,
            inputs.grid,
        ) {
            Ok(_) => view["ok"] = json!(true),
            Err(problem) => view["problem"] = json!(problem),
        }
        Ok(view)
    }
}

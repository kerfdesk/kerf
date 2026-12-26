// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What Hyperliquid refuses and the paper exchange has no way to know: it keeps books and
//! positions, not markets and leverage (the screen audit of 1.3.0, U-16: $200,000 of a $10,000
//! account at 10x went through; and a bot's price of six figures). An order that PAPER takes and
//! LIVE refuses makes a paper result nobody can have, and a bot that passes PAPER stumbles on its
//! first day. The words are the exchange's own, so a bot reads the error it will read there.

use super::*;

impl Core {
    /// The refusal of an order that the exchange would refuse for its price, its size or its
    /// margin, and the final status it would give it.
    pub(super) fn paper_refusal(&self, cmd: &ExecCmd) -> Option<(String, &'static str)> {
        let (coin, is_buy, px, trigger, sz, reduce_only) = match cmd {
            ExecCmd::Place {
                coin,
                is_buy,
                px,
                sz,
                reduce_only,
                ..
            }
            | ExecCmd::Modify {
                coin,
                is_buy,
                px,
                sz,
                reduce_only,
                ..
            } => (coin, *is_buy, *px, None, *sz, *reduce_only),
            ExecCmd::PlaceTrigger {
                coin,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                reduce_only,
                ..
            }
            | ExecCmd::ModifyTrigger {
                coin,
                is_buy,
                trigger_px,
                limit_px,
                sz,
                reduce_only,
                ..
            } => (
                coin,
                *is_buy,
                *limit_px,
                Some(*trigger_px),
                *sz,
                *reduce_only,
            ),
            _ => return None,
        };
        let market = self.universe.get(coin)?;
        let asset = market.asset_id;
        let off_grid = |px: Decimal| px > Decimal::ZERO && !px::is_valid_px(px, market.grid());
        if off_grid(px) || trigger.is_some_and(off_grid) {
            return Some((
                format!("Price must be divisible by tick size. asset={asset}"),
                "tickRejected",
            ));
        }
        if sz.normalize().scale() > market.sz_decimals {
            return Some((format!("Order has invalid size. asset={asset}"), "rejected"));
        }
        // a spot order is paid whole, and the paper wallet judges that itself; a trigger's margin
        // is counted when it fires (`paper_margin_now`)
        if reduce_only || trigger.is_some() || market.is_spot() {
            return None;
        }
        // only what the order adds to the position needs margin: the part that closes frees it
        let held = to_f64(self.paper.position(coin));
        let signed = if is_buy { to_f64(sz) } else { -to_f64(sz) };
        let adds = (held + signed).abs() - held.abs();
        if adds <= 0.0 {
            return None;
        }
        // an order through the market is worth what it costs there, not its limit
        let limit = to_f64(px);
        let worth = match self.mid_of(coin) {
            Some(mid) if is_buy => limit.min(mid),
            Some(mid) => limit.max(mid),
            None => limit,
        };
        let leverage = f64::from(self.leverage_of(coin).0.value.max(1));
        let free = self.free_margin()?;
        (adds * worth / leverage > free).then(|| {
            (
                format!("Insufficient margin to place order. asset={asset}"),
                "perpMarginRejected",
            )
        })
    }

    /// The margin the account has free, told to the paper exchange before a book or a print of `coin` that may fill
    /// what rests there: the exchange judges an order's margin when it is placed (`paper_refusal`) and once more
    /// when a resting order comes to be filled, and takes it off when the account cannot hold the fill. Two resting
    /// orders that each fitted when they were placed do not both fill on an account that can hold one.
    pub(super) fn paper_margin_now(&mut self, coin: &str) {
        if !self.paper.fills_need_margin(coin) {
            return;
        }
        if self.universe.get(coin).is_none_or(|m| m.is_spot()) {
            return;
        }
        let leverage = f64::from(self.leverage_of(coin).0.value.max(1));
        let margin = self
            .free_margin()
            .map(|free_usd| crate::paper::PaperMargin { free_usd, leverage });
        self.paper.margin_now(margin);
    }

    /// What the paper exchange took off for its margin, said in the execution log by the order's owner: the reason
    /// is on the order's line, as the exchange's own status is in a bot's `orderStatus`.
    pub(super) fn paper_margin_said(&mut self) {
        for gone in self.paper.take_margin_canceled() {
            let owner = owner_of_cloid(Some(gone.cloid.to_hex().as_str()));
            let side = if gone.is_buy { "buy" } else { "sell" };
            let how = if gone.status == "marginCanceled" {
                "the exchange took the resting order off as it came to be filled"
            } else {
                "the exchange refused the order of the trigger as it fired"
            };
            let detail = format!(
                "{side} {} @ {}: {how} - not enough margin to fill it (it needs ${:.2}, ${:.2} is free)",
                px::wire(gone.sz),
                px::wire(gone.px),
                gone.need_usd,
                gone.free_usd
            );
            self.log_exec(
                owner,
                "cancel",
                &gone.coin,
                detail,
                gone.status.into(),
                false,
                Timing::default(),
            );
        }
    }
}

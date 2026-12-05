//! The order form's preview: size, margin, the loss at the stop and the reward-to-risk of an
//! order before it is sent, with the account's own fee rates and the builder fee. The stop can
//! come from the line on the chart or the form's field; the risk modes size the order from it.

use super::*;
use hl_engines::risk::{plan_order, PlanInput, SizeBy};

/// Slippage buffer of a stop's market exit when none is given, in bps.
const DEFAULT_SLIPPAGE_BPS: f64 = 5.0;

#[derive(Debug, Clone, Deserialize)]
pub struct OrderPlanParams {
    pub coin: String,
    pub is_buy: bool,
    /// `{"mode": "notional_usd" | "size" | "risk_usd" | "risk_pct_equity", "value": …}`
    #[serde(flatten)]
    pub size_by: SizeBy,
    /// the limit price; without one the touch the order would rest at (maker) or take (taker)
    #[serde(default)]
    pub entry_px: Option<f64>,
    #[serde(default)]
    pub stop_px: Option<f64>,
    #[serde(default)]
    pub tp_px: Option<f64>,
    /// the entry rests (maker fee) rather than takes
    #[serde(default = "default_true")]
    pub maker: bool,
    #[serde(default)]
    pub slippage_bps: Option<f64>,
    /// without one, the market's leverage setting
    #[serde(default)]
    pub leverage: Option<f64>,
}

impl Core {
    pub(super) fn order_plan(&self, params: &OrderPlanParams) -> Result<Value, String> {
        let market = self
            .universe
            .get(&params.coin)
            .ok_or_else(|| format!("unknown market {}", params.coin))?;
        if market.is_spot() {
            return Err(
                "sizing by leverage and stops is for perps; a spot pair is bought with its tokens"
                    .into(),
            );
        }
        let book = self.books.get(&params.coin);
        let touch = |bid: bool| {
            book.and_then(|b| if bid { b.best_bid() } else { b.best_ask() })
                .map(|l| to_f64(l.px))
        };
        // a resting buy waits on the bid, a taking buy pays the ask
        let entry = params
            .entry_px
            .filter(|px| px.is_finite() && *px > 0.0)
            .or_else(|| touch(params.is_buy == params.maker))
            .or_else(|| self.mid_of(&params.coin))
            .ok_or("no price for this market yet")?;
        let builder = self.fee_stamp(&params.coin).rate();
        let entry_fee = if params.maker {
            market.fees.maker.max(0.0)
        } else {
            market.fees.taker
        } + builder;
        let leverage = params
            .leverage
            .filter(|l| l.is_finite() && *l > 0.0)
            .unwrap_or_else(|| f64::from(self.leverage_of(&params.coin).0.value));
        let plan = plan_order(&PlanInput {
            is_buy: params.is_buy,
            size_by: params.size_by,
            entry_px: entry,
            stop_px: params.stop_px,
            tp_px: params.tp_px,
            equity_usd: self.account_value,
            available_usd: self.withdrawable,
            sz_decimals: market.sz_decimals,
            leverage,
            max_leverage: f64::from(market.max_leverage),
            entry_fee,
            exit_fee: market.fees.taker + builder,
            slippage_bps: params.slippage_bps.unwrap_or(DEFAULT_SLIPPAGE_BPS),
        })?;
        let mut answer = serde_json::to_value(plan).map_err(|e| e.to_string())?;
        answer["entry_px"] = json!(entry);
        answer["entry_fee_bps"] = json!(entry_fee * 10_000.0);
        answer["exit_fee_bps"] = json!((market.fees.taker + builder) * 10_000.0);
        answer["fees_source"] = json!(if self.universe.user_fees_known {
            "account"
        } else {
            "base"
        });
        Ok(answer)
    }
}

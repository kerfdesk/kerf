// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The routes of the one calculation of execution cost (`hl_core::cost`):
//!
//! - `POST /api/cost/estimate {coin, is_buy, usd, method?, limit_px?}`: what an order would cost
//!   now, three ways (`core_cost.rs`);
//! - `GET /api/cost/fill?tid=<trade id>[&coin=<market>]`: one fill of the journal taken apart -
//!   its fees and whose they are, its price against the mid its order was sent at (and against
//!   the mid its ticket was opened at), the overrun of a stop, its markouts, and what the same
//!   fill would have paid as a taker;
//! - `POST /api/ticket/open {coin}`: the page says the ticket of a market was opened; the core
//!   keeps the mid of that moment for the order that follows.
//!
//! The MCP tools `estimate_cost` and `explain_fill` answer the first two.

use super::*;
use hl_core::cost::{maker_fee_saving, FillSaving, Method};

#[derive(Deserialize)]
pub(super) struct EstimateBody {
    coin: String,
    is_buy: bool,
    usd: f64,
    #[serde(default)]
    method: Option<Method>,
    #[serde(default)]
    limit_px: Option<f64>,
    #[serde(default)]
    urgency: Option<hl_engines::urgency::Urgency>,
    #[serde(default)]
    twap_s: Option<f64>,
}

pub(super) async fn estimate(
    State(state): State<Shared>,
    Json(body): Json<EstimateBody>,
) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return reply(Err(STOPPING.into()));
    }
    let request = ApiRequest::EstimateCost {
        coin: body.coin,
        is_buy: body.is_buy,
        usd: body.usd,
        method: body.method,
        limit_px: body.limit_px,
        urgency: body.urgency,
        twap_s: body.twap_s,
    };
    // a core that has no book of the market yet says "not yet", as the impact does
    reply(impact_answer(
        state.core.read().await.request(request).await,
    ))
}

#[derive(Deserialize)]
pub(super) struct TicketOpenBody {
    coin: String,
}

pub(super) async fn ticket_open(
    State(state): State<Shared>,
    Json(body): Json<TicketOpenBody>,
) -> Response {
    reply(
        state
            .core
            .read()
            .await
            .request(ApiRequest::TicketOpened { coin: body.coin })
            .await,
    )
}

#[derive(Deserialize)]
pub(super) struct FillQuery {
    tid: u64,
    #[serde(default)]
    coin: Option<String>,
}

pub(super) async fn fill(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<FillQuery>,
) -> Response {
    reply(explain_fill(&state, query.tid, query.coin.as_deref()).await)
}

#[derive(Deserialize)]
pub(super) struct TodayQuery {
    /// the hour of the UTC day at which the day begins (default 0)
    #[serde(default)]
    start_h: Option<u8>,
}

/// Today's fees and what resting saved against taking (`core_today`).
pub(super) async fn today(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<TodayQuery>,
) -> Response {
    reply(
        state
            .core
            .read()
            .await
            .request(ApiRequest::CostToday {
                start_h: query.start_h.unwrap_or(0),
            })
            .await,
    )
}

#[derive(Deserialize)]
pub(super) struct ReceiptQuery {
    /// the estimate's id, or
    #[serde(default)]
    est: Option<u64>,
    /// the trade id of one of the order's fills (with `coin` when the id alone is not enough)
    #[serde(default)]
    tid: Option<u64>,
    #[serde(default)]
    coin: Option<String>,
}

pub(super) async fn receipt(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<ReceiptQuery>,
) -> Response {
    reply(order_receipt(&state, query.est, query.tid, query.coin.as_deref()).await)
}

/// The receipt of an order of this desk's journal: its estimate next to its fills
/// (`crate::receipt`). The order is named by its estimate's id or by one of its fills.
pub(crate) async fn order_receipt(
    state: &Shared,
    est: Option<u64>,
    tid: Option<u64>,
    coin: Option<&str>,
) -> Result<Value, String> {
    let (info, data, _, _) = read_journal(state, Some("all")).await?;
    let id = match (est, tid) {
        (Some(id), _) => id,
        (None, Some(tid)) => data
            .fills
            .iter()
            .rev()
            .find(|e| e.fill.tid == tid && coin.is_none_or(|coin| e.fill.coin == coin))
            .ok_or_else(|| format!("no fill with trade id {tid} in this desk's journal"))?
            .fill
            .est
            .ok_or("the order of this fill had no estimate: the desk writes one for a Smart Maker, a Passive TWAP and a market order of the ticket, from version 1.3")?,
        (None, None) => return Err("est is the estimate's id, or tid the trade id of a fill".into()),
    };
    let receipt = crate::receipt::receipt_of(&data, id)
        .ok_or_else(|| format!("no estimate {id} in this desk's journal"))?;
    let mut answer = serde_json::to_value(receipt).map_err(|e| e.to_string())?;
    for key in ["network", "mode"] {
        answer[key] = info[key].clone();
    }
    Ok(answer)
}

#[derive(Deserialize)]
pub(super) struct AccuracyQuery {
    #[serde(default)]
    range: Option<String>,
    #[serde(default)]
    start_h: Option<u8>,
    /// how many of the newest orders to list (default 200, at most 2000)
    #[serde(default)]
    limit: Option<usize>,
}

pub(super) async fn accuracy(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<AccuracyQuery>,
) -> Response {
    reply(estimate_accuracy(&state, query.range.as_deref(), query.start_h, query.limit).await)
}

/// The estimates of a range of this desk's journal against what their orders cost
/// (`crate::receipt::receipts`).
pub(crate) async fn estimate_accuracy(
    state: &Shared,
    range: Option<&str>,
    start_h: Option<u8>,
    limit: Option<usize>,
) -> Result<Value, String> {
    let (info, data, range, from_ms) = read_journal_at(state, range, start_h).await?;
    let list = crate::receipt::receipts(&data, from_ms, limit.unwrap_or(200).min(2_000));
    let mut answer = serde_json::to_value(list).map_err(|e| e.to_string())?;
    answer["range"] = serde_json::json!(range.as_str());
    answer["from_ms"] = serde_json::json!(from_ms);
    for key in ["network", "mode"] {
        answer[key] = info[key].clone();
    }
    Ok(answer)
}

/// One fill of this desk's journal, explained. The newest fill with the trade id (the paper
/// exchange numbers its trades from 1 again at every start), on `coin` when one is given.
pub(crate) async fn explain_fill(
    state: &Shared,
    tid: u64,
    coin: Option<&str>,
) -> Result<Value, String> {
    let (info, data, _, _) = read_journal(state, Some("all")).await?;
    let entry = data
        .fills
        .iter()
        .rev()
        .find(|e| e.fill.tid == tid && coin.is_none_or(|coin| e.fill.coin == coin))
        .ok_or_else(|| format!("no fill with trade id {tid} in this desk's journal"))?;
    let facts = state
        .core
        .read()
        .await
        .request(ApiRequest::TcaMarkets {
            coins: vec![entry.fill.coin.clone()],
        })
        .await
        .unwrap_or(Value::Null);
    let taker_rate = facts[entry.fill.coin.as_str()]["taker_rate"].as_f64();
    let mut answer = explain(entry, taker_rate);
    for key in ["network", "mode"] {
        answer[key] = info[key].clone();
    }
    Ok(answer)
}

/// The fill taken apart, in numbers and in a few lines of words.
pub(crate) fn explain(entry: &crate::journal::JournalEntry, taker_rate: Option<f64>) -> Value {
    let fill = &entry.fill;
    let cost = fill.cost();
    let fees = fill.fees();
    let money = |usd: f64| {
        if usd < 0.0 {
            format!("-${:.4}", -usd)
        } else {
            format!("${usd:.4}")
        }
    };
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "{} {} {} @ {} (${:.2}), a {} fill of {}",
        if fill.is_buy { "Bought" } else { "Sold" },
        fill.sz,
        fill.name,
        fill.px,
        fill.notional_usd,
        if fill.maker { "maker" } else { "taker" },
        fill.owner
    ));
    match fees {
        Some(fees) => lines.push(if fees.builder_usd != 0.0 {
            format!(
                "Fees {}: the exchange {} and KERF {} (its order carried the builder code)",
                money(fees.total_usd()),
                money(fees.exchange_usd),
                money(fees.builder_usd)
            )
        } else {
            format!(
                "Fees {}: all the exchange's; no KERF fee on this fill",
                money(fees.total_usd())
            )
        }),
        None => lines.push("The exchange reported no fee for this fill".into()),
    }
    match fill.decision_px.filter(|mid| *mid > 0.0) {
        Some(mid) => lines.push(format!(
            "Against the mid when its order was sent ({mid}): {} ({:.2} bps){}",
            money(cost.slippage_usd),
            cost.slippage_bps().unwrap_or(0.0),
            if cost.slippage_usd <= 0.0 {
                ", better than the mid"
            } else {
                ""
            }
        )),
        None => lines.push(
            "The mid when its order was sent is not known (an order of another app, of an \
             earlier version, or a stop)"
                .into(),
        ),
    }
    if let Some(open) = fill.open_px.filter(|mid| *mid > 0.0) {
        lines.push(format!(
            "The market moved {} ({:.2} bps) between opening the ticket ({open}) and sending",
            money(cost.delay_usd),
            cost.delay_bps().unwrap_or(0.0)
        ));
    }
    let overrun = fill.stop_overrun_usd();
    if let (Some(overrun), Some(trigger)) = (overrun, fill.trigger_px) {
        lines.push(format!(
            "A stop: filled {} past its trigger ({trigger})",
            money(overrun)
        ));
    }
    let saving = match maker_fee_saving(fill.maker, fill.notional_usd, taker_rate, fees) {
        FillSaving::Saved(usd) => {
            lines.push(format!(
                "As a taker the same fill would have paid {} in fees: resting saved {}",
                money(fill.notional_usd * taker_rate.unwrap_or(0.0)),
                money(usd)
            ));
            Some(usd)
        }
        _ => None,
    };
    let markout = |m: Option<crate::journal::Markout>, horizon_s: u32| {
        json!({
            "horizon_s": horizon_s,
            "bps": m.map(|m| m.bps),
            "usd": m.map(|m| m.usd),
        })
    };
    for (m, horizon) in [(entry.m1, 1), (entry.m5, 5), (entry.m30, 30)] {
        if let Some(m) = m {
            lines.push(format!(
                "+{horizon} s the mid was {} for the fill: {} ({:.2} bps)",
                if m.usd >= 0.0 { "better" } else { "worse" },
                money(m.usd),
                m.bps
            ));
        }
    }
    json!({
        "tid": fill.tid,
        "t_ms": fill.t_ms,
        "time_utc": crate::core::utc_iso(fill.t_ms),
        "coin": fill.coin,
        "name": fill.name,
        "owner": fill.owner,
        "is_buy": fill.is_buy,
        "px": fill.px,
        "size": fill.sz,
        "notional_usd": fill.notional_usd,
        "maker": fill.maker,
        "mid_at_send": fill.decision_px,
        "mid_at_open": fill.open_px,
        "trigger_px": fill.trigger_px,
        "cost": cost,
        "fees": fees,
        "total_usd": cost.total_usd(),
        "total_bps": cost.total_bps(),
        "slippage_bps": cost.slippage_bps(),
        "delay_bps": cost.delay_bps(),
        "stop_overrun_usd": overrun,
        "fee_saved_vs_taker_usd": saving,
        "markouts": [markout(entry.m1, 1), markout(entry.m5, 5), markout(entry.m30, 30)],
        "realized_pnl_usd": fill.realized_pnl_usd,
        "lines": lines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{JournalEntry, JournalFill, Markout};

    fn entry(maker: bool, fee: f64, builder: Option<f64>) -> JournalEntry {
        JournalEntry {
            fill: JournalFill {
                t_ms: 1_700_000_000_000,
                tid: 7,
                coin: "BTC".into(),
                name: "BTC".into(),
                owner: if builder.is_some() {
                    "engine#3"
                } else {
                    "manual"
                }
                .into(),
                is_buy: true,
                px: 100.0,
                sz: 10.0,
                notional_usd: 1_000.0,
                maker,
                fee_usd: Some(fee),
                builder_fee_usd: builder,
                realized_pnl_usd: None,
                decision_px: Some(100.2),
                trigger_px: None,
                open_px: Some(100.1),
                spread_bps: None,
                est: None,
                fill_mid: None,
                kerf_free: false,
                tool: String::new(),
            },
            m1: Some(Markout { bps: 1.0, usd: 0.1 }),
            m5: None,
            m30: Some(Markout {
                bps: -2.0,
                usd: -0.2,
            }),
        }
    }

    /// A maker fill of an algorithm by hand: the fee split once, the price against the two mids,
    /// the saving net of KERF's fee, the markouts measured so far.
    #[test]
    fn a_fill_is_taken_apart_by_the_cost_module() {
        // $1,000 bought at 100 against a mid of 100.2 at the send: 2 better per unit, 10 units
        let answer = explain(&entry(true, 0.20, Some(0.05)), Some(0.00045));
        let near = |v: &Value, x: f64| (v.as_f64().unwrap() - x).abs() < 1e-9;
        assert!(near(&answer["fees"]["exchange_usd"], 0.15));
        assert!(near(&answer["fees"]["builder_usd"], 0.05));
        assert!(near(&answer["cost"]["slippage_usd"], -2.0));
        // the mid moved from 100.1 (ticket) to 100.2 (send): the wait cost a buyer 0.1 x 10
        assert!(near(&answer["cost"]["delay_usd"], 1.0));
        assert!(near(&answer["total_usd"], 0.20 - 2.0));
        // a taker would have paid 0.45; the fill paid 0.20, KERF's fee inside
        assert!(near(&answer["fee_saved_vs_taker_usd"], 0.25));
        assert_eq!(answer["markouts"][0]["usd"], 0.1);
        assert_eq!(answer["markouts"][1]["usd"], Value::Null);
        assert_eq!(answer["markouts"][2]["bps"], -2.0);
        let lines: Vec<&str> = answer["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| l.as_str().unwrap())
            .collect();
        assert!(lines[1].contains("KERF $0.0500"), "{lines:?}");
        assert!(lines.iter().any(|l| l.contains("resting saved $0.2500")));
        // a manual taker fill: no KERF fee, no saving
        let taker = explain(&entry(false, 0.45, None), Some(0.00045));
        assert_eq!(taker["fees"]["builder_usd"], 0.0);
        assert_eq!(taker["fee_saved_vs_taker_usd"], Value::Null);
        assert!(taker["lines"][1]
            .as_str()
            .unwrap()
            .contains("no KERF fee on this fill"));
    }
}

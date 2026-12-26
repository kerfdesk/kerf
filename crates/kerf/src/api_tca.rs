// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `GET /api/analytics/tca?range=<session|today|7d|30d|all>`: the Execution Leak Audit of a range
//! of the journal (`crate::tca`). The range words are the ones of `/api/analytics`.
//!
//! `GET /api/analytics/leaks?range=...` and `/api/analytics/leaks.csv`: the Leak Audit of REVIEW,
//! line by line, by market and by hour (`crate::leaks`). `start_h` is the hour of the UTC day at
//! which the day of `today` begins.

use super::*;
use crate::tca::MarketFacts;
use std::collections::HashMap;

pub(super) async fn tca(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<JournalQuery>,
) -> Response {
    let (info, data, range, from_ms) =
        match read_journal_at(&state, query.range.as_deref(), query.start_h).await {
            Ok(read) => read,
            Err(error) => return reply(Err(error)),
        };
    let now = now_ms();
    // what the desk knows of the markets the fills are on (their taker rates, growth mode, spot)
    let mut coins: Vec<String> = data
        .fills
        .iter()
        .filter(|e| e.fill.t_ms >= from_ms && e.fill.t_ms <= now)
        .map(|e| e.fill.coin.clone())
        .collect();
    coins.sort();
    coins.dedup();
    let facts = match state
        .core
        .read()
        .await
        .request(ApiRequest::TcaMarkets { coins })
        .await
    {
        Ok(known) => known,
        Err(_) => Value::Null,
    };
    let markets: HashMap<String, MarketFacts> = facts
        .as_object()
        .map(|known| {
            known
                .iter()
                .filter_map(|(coin, v)| {
                    Some((
                        coin.clone(),
                        MarketFacts {
                            taker_rate: v["taker_rate"].as_f64()?,
                            growth: v["growth"].as_bool()?,
                            spot: v["spot"].as_bool()?,
                        },
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let range_word = range.as_str();
    let report = match tokio::task::spawn_blocking(move || {
        crate::tca::tca(&data, range_word, from_ms, now, &|coin| {
            markets.get(coin).copied()
        })
    })
    .await
    {
        Ok(report) => report,
        Err(error) => return reply(Err(format!("the audit failed: {error}"))),
    };
    // The session's SAVED BY MAKER FILLS is the core's own running figure, the one the header's
    // SESSION FEE SAVINGS reads; any other range is what the journal's fills add up to.
    let report = match <crate::tca::FeeSavings as serde::Deserialize>::deserialize(
        &info["session_fee_savings"],
    ) {
        Ok(session) if range == crate::journal::Range::Session => {
            report.with_session_fee_savings(&session)
        }
        _ => report,
    };
    let mut answer = match serde_json::to_value(report) {
        Ok(value) => value,
        Err(error) => return reply(Err(error.to_string())),
    };
    for key in ["network", "account", "mode"] {
        answer[key] = info[key].clone();
    }
    reply(Ok(answer))
}

/// The journal's records of the range asked for, audited line by line.
async fn audit(
    state: &Shared,
    query: &JournalQuery,
) -> Result<(Value, crate::leaks::Leaks), String> {
    let (info, data, range, from_ms) =
        read_journal_at(state, query.range.as_deref(), query.start_h).await?;
    let now = now_ms();
    let word = range.as_str();
    let report =
        tokio::task::spawn_blocking(move || crate::leaks::leaks(&data, word, from_ms, now))
            .await
            .map_err(|error| format!("the audit failed: {error}"))?;
    Ok((info, report))
}

pub(super) async fn leaks(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<JournalQuery>,
) -> Response {
    let (info, report) = match audit(&state, &query).await {
        Ok(done) => done,
        Err(error) => return reply(Err(error)),
    };
    let mut answer = match serde_json::to_value(report) {
        Ok(value) => value,
        Err(error) => return reply(Err(error.to_string())),
    };
    for key in ["network", "mode"] {
        answer[key] = info[key].clone();
    }
    answer["lines"] = json!(crate::leaks::LINES);
    reply(Ok(answer))
}

/// The same audit as a file the browser saves.
pub(super) async fn leaks_csv(
    State(state): State<Shared>,
    axum::extract::Query(query): axum::extract::Query<JournalQuery>,
) -> Response {
    let (info, report) = match audit(&state, &query).await {
        Ok(done) => done,
        Err(error) => return reply(Err(error)),
    };
    let stamp = core::utc_iso(now_ms()).replace([':', '-'], "");
    let filename = format!(
        "kerf-leaks-{}-{}-{}.csv",
        info["network"].as_str().unwrap_or("desk"),
        report.range,
        &stamp[..15]
    );
    Response::builder()
        .header(CONTENT_TYPE, "text/csv; charset=utf-8")
        .header(
            axum::http::header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{filename}\""),
        )
        .header(CACHE_CONTROL, "no-store")
        .body(Body::from(crate::leaks::leaks_csv(&report)))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{Journal, JournalFill, JOURNAL_LIMIT};
    use tower::ServiceExt;

    /// The route end to end on a journal file the desk wrote: the markets come from the core,
    /// the numbers from the lines (the markout lines included), and a range that holds nothing
    /// answers its shape with nulls.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_route_audits_the_journal_of_the_desk() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-tca-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let core = crate::core::spawn_offline_as(
            cfg.clone(),
            Network::Mainnet,
            ExecMode::Paper,
            ui.clone(),
            ext.link(),
        )
        .unwrap();
        let state = Arc::new(AppState::new(
            cfg,
            core,
            ui,
            ext,
            "127.0.0.1:8794".parse().unwrap(),
        ));
        // the journal the offline core reads (its path is the core's to say)
        let info = state
            .core
            .read()
            .await
            .request(ApiRequest::JournalInfo)
            .await
            .unwrap();
        let path = std::path::PathBuf::from(info["path"].as_str().unwrap());
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let now = now_ms();
        let mut journal = Journal::open(path.clone(), JOURNAL_LIMIT);
        let line =
            |tid: u64, maker: bool, is_buy: bool, px: f64, decision: Option<f64>| JournalFill {
                t_ms: now - 10_000 + tid,
                tid,
                coin: "BTC".into(),
                name: "BTC".into(),
                owner: "manual".into(),
                is_buy,
                px,
                sz: 1.0,
                notional_usd: px,
                maker,
                fee_usd: Some(0.5),
                builder_fee_usd: Some(0.05),
                realized_pnl_usd: None,
                decision_px: decision,
                trigger_px: None,
                open_px: None,
                spread_bps: None,
                est: None,
                fill_mid: None,
                kerf_free: false,
                tool: String::new(),
            };
        journal.append_fill(line(1, true, true, 100.0, None));
        journal.append_markout(1, 5, -10.0, -0.1);
        journal.append_markout(1, 30, -20.0, -0.2);
        journal.append_fill(line(2, false, true, 100.5, Some(100.0)));
        drop(journal);

        let call = |range: &str| {
            let state = state.clone();
            let uri = format!("/api/analytics/tca?range={range}");
            async move {
                let request = Request::builder()
                    .uri(uri)
                    .header(HOST, "127.0.0.1:8794")
                    .header(COOKIE, state.session.cookie_header())
                    .body(Body::empty())
                    .unwrap();
                let response = router(state.clone()).oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
                    .await
                    .unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap())
            }
        };
        let (status, answer) = call("all").await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let data = &answer["data"];
        assert_eq!(data["range"], "all");
        assert_eq!(data["fills"], 2);
        assert_eq!(data["volume_usd"], 200.5);
        assert_eq!(data["fees"]["paid_usd"], 1.0);
        assert_eq!(data["fees"]["builder_paid_usd"], 0.1);
        assert_eq!(data["fees"]["maker_volume_usd"], 100.0);
        assert_eq!(data["adverse"]["measured_30s"], 1);
        assert_eq!(data["adverse"]["cost_30s_usd"], 0.2);
        // the offline core knows no market: nothing is priced against a rate it does not have
        assert!(data["fees"]["taker_only_usd"].is_null());
        // ...so the one maker fill cannot be priced: unknown, and counted as missing
        assert!(data["fees"]["maker_saved_usd"].is_null());
        assert_eq!(data["fees"]["maker_unpriced_fills"], 1);
        // the session's figure is the core's own (it booked no fill: exactly zero), whatever
        // lines the journal file holds
        let (status, session) = call("session").await;
        assert_eq!(status, StatusCode::OK, "{session}");
        assert_eq!(session["data"]["fees"]["maker_saved_usd"], 0.0);
        assert_eq!(session["data"]["fees"]["maker_unpriced_fills"], 0);
        // the taker fill had its decision price: 0.5 over the mid, one unit
        assert_eq!(data["slippage"]["taker_fills"], 1);
        assert_eq!(data["slippage"]["slippage_usd"], 0.5);
        assert_eq!(data["slippage"]["stop_overrun_usd"], Value::Null);
        assert_eq!(data["main_leak"]["key"], "fees");
        for key in ["network", "account", "mode"] {
            assert!(data.get(key).is_some(), "{key}");
        }
        // an unknown word is refused like /api/analytics does
        let (status, refused) = call("a-year").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_file(&path);
    }
}

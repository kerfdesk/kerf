// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The desk page's routes of the proposal queue (`core_proposals.rs`): read it, confirm or reject
//! one proposal, change the limits. They sit behind the browser session like every desk route
//! (`needs_session`): an MCP token, an automation-API token and a webhook's signature do not open
//! them, and neither does a page of another origin. A page that does not control the desk (a
//! second window) may read, reject and cancel but not confirm or change the limits, as with every
//! request that starts trading.
//!
//! * `GET /api/proposals?finished=N` - the queue, the last `N` (default 50, at most 300) finished
//!   ones, the limits and what is used of them;
//! * `GET /api/proposals/scorecard?range=&mode=` - the Agent Scorecard (`agent_scorecard.rs`);
//! * `POST /api/proposals/<id>/confirm` `{"double"?: bool}` - the proposal is sent through the same
//!   path as the order form's, once; a size above the double-confirm one needs `"double": true`;
//! * `POST /api/proposals/<id>/reject`;
//! * `GET /api/look-proposals/<id>` - what a theme or layout proposal that waits holds (the state
//!   push carries only a description of it);
//! * `POST /api/look-proposals/<id>/apply` - a person applies a theme (written to
//!   `kerf-theme.toml` by the save Setup uses, the earlier file kept as `.bak`) or a layout (the
//!   body is `{"name": ..., "layout": ...}`, what the page read from it with its own import; it is
//!   saved as a NEW layout, never over one). Rejecting one is `POST /api/proposals/<id>/reject`;
//! * `POST /api/look-proposals/<id>/undo` - one step back for an applied theme;
//! * `POST /api/proposals/settings` - any of `max_usd_per_proposal`, `max_usd_per_hour`,
//!   `max_pending`, `double_confirm_usd` (`null`: half the limit per proposal), `auto_confirm_paper`.
//!
//! A refusal answers `{"ok": false, "error": "<code>: <words>", "code": "<code>"}`.

use super::*;
use crate::core::ProposalOp;
use axum::extract::Path;

#[derive(Deserialize)]
pub(super) struct ViewQuery {
    finished: Option<usize>,
}

/// `GET /api/proposals`
pub(super) async fn view(State(state): State<Shared>, Query(query): Query<ViewQuery>) -> Response {
    ask(
        &state,
        ApiRequest::Proposal(ProposalOp::View {
            finished: query.finished.unwrap_or(50).min(300),
        }),
    )
    .await
}

#[derive(Deserialize)]
pub(super) struct ScorecardQuery {
    range: Option<String>,
    mode: Option<String>,
}

/// `GET /api/proposals/scorecard?range=session|24h|7d|all&mode=paper|live`: the Agent Scorecard
/// of every agent that proposed (the desk's own mode and 7 days when none is asked for).
pub(super) async fn scorecard(
    State(state): State<Shared>,
    Query(query): Query<ScorecardQuery>,
) -> Response {
    answered(
        state
            .core
            .read()
            .await
            .request(ApiRequest::Proposal(ProposalOp::Scorecard {
                range: query.range.unwrap_or_else(|| "7d".into()),
                mode: query.mode,
            }))
            .await,
    )
}

/// Whether the page that sent the request is a window beside the one controlling the desk.
fn view_only(state: &Shared, headers: &HeaderMap) -> bool {
    headers
        .get(CONNECTION_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|text| text.trim().parse::<u64>().ok())
        .is_some_and(|connection| state.ui_sessions.is_view_only(connection))
}

fn refused(status: StatusCode, code: &str, words: &str) -> Response {
    // an error that is not about a proposal (a bad body, a bad setting) is its words alone: the
    // code `error` says nothing a person needs in front of them
    let error = if code == "error" {
        words.to_string()
    } else {
        format!("{code}: {words}")
    };
    (
        status,
        Json(json!({ "ok": false, "error": error, "code": code })),
    )
        .into_response()
}

fn view_only_refusal() -> Response {
    refused(
        StatusCode::CONFLICT,
        VIEW_ONLY,
        "another KERF window controls this desk. Press Take Control Here first (rejecting always works)",
    )
}

/// The core's answer to the page: the data, or the refusal with its code.
fn answered(result: Result<Value, String>) -> Response {
    match result {
        Ok(data) => Json(json!({ "ok": true, "data": data })).into_response(),
        Err(error) => {
            let (code, words) = error
                .split_once(": ")
                .filter(|(code, _)| {
                    !code.is_empty()
                        && code
                            .bytes()
                            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                })
                .unwrap_or(("error", error.as_str()));
            let status = match code {
                crate::core::NO_SUCH_PROPOSAL => StatusCode::NOT_FOUND,
                crate::core::PROPOSAL_EXPIRED => StatusCode::GONE,
                "error" | "bad_request" | "bad_look" => StatusCode::BAD_REQUEST,
                _ => StatusCode::CONFLICT,
            };
            refused(status, code, words)
        }
    }
}

#[derive(Deserialize, Default)]
pub(super) struct ConfirmBody {
    #[serde(default)]
    double: bool,
}

/// `POST /api/proposals/<id>/confirm`
pub(super) async fn confirm(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<ConfirmBody>>,
) -> Response {
    if view_only(&state, &headers) {
        return view_only_refusal();
    }
    // a confirm opens exposure: after QUIT ENGINE or Ctrl+C nothing new starts
    if state.stopping.load(Ordering::SeqCst) {
        return refused(StatusCode::CONFLICT, "shutting_down", STOPPING);
    }
    let double = body.is_some_and(|Json(body)| body.double);
    answered(
        state
            .core
            .read()
            .await
            .request(ApiRequest::Proposal(ProposalOp::Confirm { id, double }))
            .await,
    )
}

/// `POST /api/proposals/<id>/reject`
pub(super) async fn reject(State(state): State<Shared>, Path(id): Path<String>) -> Response {
    answered(
        state
            .core
            .read()
            .await
            .request(ApiRequest::Proposal(ProposalOp::Reject { id }))
            .await,
    )
}

/// `GET /api/look-proposals/<id>`
pub(super) async fn look_read(State(state): State<Shared>, Path(id): Path<String>) -> Response {
    answered(
        state
            .core
            .read()
            .await
            .request(ApiRequest::Proposal(ProposalOp::LookRead { id }))
            .await,
    )
}

#[derive(Deserialize, Default)]
pub(super) struct LookApplyBody {
    name: Option<String>,
    layout: Option<Value>,
}

/// `POST /api/look-proposals/<id>/apply`: always a person's click or key on the desk page. Not a
/// window beside the one that controls the desk, which may read and reject only.
pub(super) async fn look_apply(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Option<Json<LookApplyBody>>,
) -> Response {
    if view_only(&state, &headers) {
        return view_only_refusal();
    }
    let layout = body.and_then(|Json(body)| match (body.name, body.layout) {
        (Some(name), Some(layout)) => Some((name, layout)),
        _ => None,
    });
    answered(
        state
            .core
            .read()
            .await
            .request(ApiRequest::Proposal(ProposalOp::LookApply { id, layout }))
            .await,
    )
}

/// `POST /api/look-proposals/<id>/undo`
pub(super) async fn look_undo(
    State(state): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    if view_only(&state, &headers) {
        return view_only_refusal();
    }
    answered(
        state
            .core
            .read()
            .await
            .request(ApiRequest::Proposal(ProposalOp::LookUndo { id }))
            .await,
    )
}

/// `POST /api/proposals/settings`
pub(super) async fn settings(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    if view_only(&state, &headers) {
        return view_only_refusal();
    }
    if state.stopping.load(Ordering::SeqCst) {
        return refused(StatusCode::CONFLICT, "shutting_down", STOPPING);
    }
    answered(
        state
            .core
            .read()
            .await
            .request(ApiRequest::Proposal(ProposalOp::Settings(Some(body))))
            .await,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::{McpProposalOp, Origin, ProposalMethod, ProposalSource, ProposeParams};
    use tower::ServiceExt;

    const PORT: u16 = 8973;

    async fn call(
        state: &Shared,
        method: &str,
        path: &str,
        headers: &[(&str, String)],
        body: &str,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header(HOST, format!("127.0.0.1:{PORT}"))
            .header(CONTENT_TYPE, "application/json");
        for (name, value) in headers {
            request = request.header(*name, value.as_str());
        }
        let response = router(state.clone())
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    fn desk() -> Shared {
        offline_state(
            Config::default(),
            format!("127.0.0.1:{PORT}").parse().unwrap(),
        )
    }

    fn session(state: &Shared) -> Vec<(&'static str, String)> {
        vec![("cookie", state.session.cookie_header())]
    }

    async fn propose(state: &Shared, coin: &str, usd: f64) -> String {
        let answer = state
            .core
            .read()
            .await
            .request(ApiRequest::McpProposal(McpProposalOp::Propose(
                ProposeParams {
                    origin: Origin {
                        source: ProposalSource::Mcp,
                        name: "route-test".into(),
                    },
                    coin: coin.into(),
                    is_buy: true,
                    size_usd: usd,
                    method: ProposalMethod::SmartMaker,
                    limit_px: None,
                    stop_px: None,
                    reason: "route test".into(),
                    ttl_s: Some(45),
                    urgency: None,
                },
            )))
            .await
            .expect("the proposal is taken");
        answer["proposal_id"].as_str().unwrap().to_string()
    }

    /// The routes answer in the page's envelope with a code a page can tell apart, and a confirm
    /// starts the paper order once.
    #[tokio::test]
    async fn the_routes_answer_with_codes_a_page_can_tell_apart() {
        let state = desk();
        let cookie = session(&state);
        let (status, view) = call(&state, "GET", "/api/proposals", &cookie, "").await;
        assert_eq!(status, StatusCode::OK, "{view}");
        assert_eq!(view["ok"], true);
        assert_eq!(view["data"]["pending"], json!([]));
        assert_eq!(view["data"]["settings"]["max_usd_per_proposal"], 100.0);
        assert_eq!(view["data"]["mode"], "paper");
        // unknown
        let (status, body) = call(
            &state,
            "POST",
            "/api/proposals/pr-00000000/confirm",
            &cookie,
            "{}",
        )
        .await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::NOT_FOUND, &json!("not_found")),
            "{body}"
        );
        assert_eq!(body["ok"], false);
        // a size above the double-confirm one needs the second press
        let id = propose(&state, "SOAK0", 60.0).await;
        let (_, view) = call(&state, "GET", "/api/proposals?finished=5", &cookie, "").await;
        assert_eq!(view["data"]["pending"][0]["needs_double_confirm"], true);
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{id}/confirm"),
            &cookie,
            "",
        )
        .await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("double_confirm_required")),
            "{body}"
        );
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{id}/confirm"),
            &cookie,
            r#"{"double": true}"#,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["data"]["status"], "executed");
        assert_eq!(body["data"]["decided_by"], "desk");
        let (_, view) = call(&state, "GET", "/api/proposals", &cookie, "").await;
        assert_eq!(view["data"]["pending"], json!([]));
        assert_eq!(view["data"]["finished"][0]["id"], id.as_str());
        assert_eq!(
            view["data"]["finished"][0]["execution"]["task_id"],
            body["data"]["execution"]["task_id"]
        );
        // the paper order is a task of the desk
        let engines = state
            .core
            .read()
            .await
            .request(ApiRequest::ActiveCount)
            .await
            .unwrap();
        assert!(
            engines["count"].as_u64().unwrap_or(0) > 0
                || engines["blockers"]
                    .as_array()
                    .is_some_and(|b| !b.is_empty()),
            "{engines}"
        );
        // decided: a second confirm and a reject answer what it is
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{id}/confirm"),
            &cookie,
            r#"{"double": true}"#,
        )
        .await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("not_pending")),
            "{body}"
        );
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{id}/reject"),
            &cookie,
            "",
        )
        .await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("not_pending")),
            "{body}"
        );
        // a reject
        let other = propose(&state, "SOAK2", 30.0).await;
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{other}/reject"),
            &cookie,
            "",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["data"]["status"], "rejected");
        // the limits: whole, or not at all
        let (status, body) = call(
            &state,
            "POST",
            "/api/proposals/settings",
            &cookie,
            r#"{"max_pending": 3}"#,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["data"]["max_pending"], 3);
        let (status, body) = call(
            &state,
            "POST",
            "/api/proposals/settings",
            &cookie,
            r#"{"max_pending": 51}"#,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(body["error"].as_str().unwrap().contains("max_pending"));
        // a route is for its method only
        let (status, _) = call(
            &state,
            "GET",
            &format!("/api/proposals/{id}/confirm"),
            &cookie,
            "",
        )
        .await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    }

    /// A window beside the one that controls the desk may read and reject but not confirm or
    /// change the limits; and nothing new is confirmed while the desk shuts down.
    #[tokio::test]
    async fn a_view_only_window_cannot_confirm_and_a_stopping_desk_confirms_nothing() {
        let state = desk();
        let id = propose(&state, "SOAK0", 20.0).await;
        state.ui_sessions.opened(1);
        state.ui_sessions.opened(2);
        let mut beside = session(&state);
        beside.push(("x-kerf-connection", "2".into()));
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{id}/confirm"),
            &beside,
            "{}",
        )
        .await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("view_only")),
            "{body}"
        );
        let (status, body) = call(
            &state,
            "POST",
            "/api/proposals/settings",
            &beside,
            r#"{"max_pending": 4}"#,
        )
        .await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("view_only")),
            "{body}"
        );
        // still waiting, nothing started
        let (_, view) = call(&state, "GET", "/api/proposals", &beside, "").await;
        assert_eq!(view["data"]["pending"][0]["id"], id.as_str());
        // the controlling window confirms - unless the desk is stopping
        let mut controls = session(&state);
        controls.push(("x-kerf-connection", "1".into()));
        state.stopping.store(true, Ordering::SeqCst);
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{id}/confirm"),
            &controls,
            "{}",
        )
        .await;
        assert_eq!(
            (status, &body["code"]),
            (StatusCode::CONFLICT, &json!("shutting_down")),
            "{body}"
        );
        state.stopping.store(false, Ordering::SeqCst);
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{id}/confirm"),
            &controls,
            "{}",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        // a window beside rejects what is waiting, always
        let other = propose(&state, "SOAK2", 20.0).await;
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/proposals/{other}/reject"),
            &beside,
            "",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    /// An error that is not about a proposal (a bad setting, a bad range) says its words once: the
    /// code `error` is in the field `code`, not in front of the words. A refusal about a proposal
    /// keeps its code in front.
    #[tokio::test]
    async fn an_error_that_is_no_proposals_says_its_words_once() {
        let state = desk();
        let cookie = session(&state);
        for (body, words) in [
            (
                r#"{"max_pending": 51}"#,
                "max_pending is a whole number from 1 to 50, or empty for no limit",
            ),
            (
                r#"{"max_usd_per_proposal": 5}"#,
                "max_usd_per_proposal is a number from 10 to 100000",
            ),
            (r#"[1]"#, "the settings change is a JSON object"),
        ] {
            let (status, answer) =
                call(&state, "POST", "/api/proposals/settings", &cookie, body).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
            assert_eq!(answer["code"], "error");
            assert_eq!(answer["error"], words, "{answer}");
        }
        let (status, answer) = call(
            &state,
            "GET",
            "/api/proposals/scorecard?range=fortnight",
            &cookie,
            "",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert_eq!(answer["error"], "range is session, 24h, 7d or all");
        // a proposal's own refusal keeps its code in front of the words
        let (status, answer) = call(
            &state,
            "POST",
            "/api/proposals/pr-00000000/confirm",
            &cookie,
            "{}",
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(answer["error"].as_str().unwrap().starts_with("not_found: "));
    }

    /// No session, no route: the page of another origin, a program with a token, nothing.
    #[tokio::test]
    async fn every_route_of_the_queue_needs_the_browser_session() {
        let state = desk();
        let id = propose(&state, "SOAK0", 20.0).await;
        let foreign = vec![
            ("authorization", format!("Bearer {}", "a".repeat(64))),
            ("origin", "http://evil.example".to_string()),
        ];
        for (method, path) in [
            ("GET", "/api/proposals".to_string()),
            ("POST", "/api/proposals/settings".to_string()),
            ("POST", format!("/api/proposals/{id}/confirm")),
            ("POST", format!("/api/proposals/{id}/reject")),
        ] {
            let (status, body) = call(&state, method, &path, &[], "{}").await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}: {body}");
            // a page of another origin does not get past the origin check even with the cookie
            let mut headers = session(&state);
            headers.push(("origin", "http://evil.example".to_string()));
            let (status, _) = call(&state, method, &path, &headers, "{}").await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
            let (status, _) = call(&state, method, &path, &foreign, "{}").await;
            assert!(
                status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED,
                "{path}"
            );
        }
        let (_, view) = call(&state, "GET", "/api/proposals", &session(&state), "").await;
        assert_eq!(
            view["data"]["pending"][0]["id"],
            id.as_str(),
            "nothing of that decided it"
        );
    }
}

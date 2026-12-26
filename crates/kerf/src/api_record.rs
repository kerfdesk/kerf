// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The market data recording's status and its size (the reads of what it holds are in `api.rs`).
//!
//! * `GET  /api/record/status`: the recorder's state, the markets it holds trades of, the disk left
//!   on its drive and the sizes Setup offers
//! * `POST /api/record/size`: `{ bytes, check? }` the ring's size, kept in kerf.toml and taken up at
//!   once; `check: true` answers what it would take and drop and changes nothing

use super::*;
use crate::recorder::size;

#[derive(Deserialize)]
pub(super) struct SizeBody {
    bytes: u64,
    #[serde(default)]
    check: bool,
}

async fn info(state: &Shared) -> Result<Value, String> {
    state
        .core
        .read()
        .await
        .request(ApiRequest::RecordInfo)
        .await
}

pub(super) async fn status(State(state): State<Shared>) -> Response {
    let result = async {
        let mut answer = info(&state).await?;
        let dir = std::path::PathBuf::from(answer["dir"].as_str().unwrap_or_default());
        let recorded = !dir.as_os_str().is_empty();
        let (markets, free) = tokio::task::spawn_blocking(move || {
            (
                crate::recorder::recorded_markets(&dir).unwrap_or_default(),
                recorded.then(|| size::free_bytes(&dir)).flatten(),
            )
        })
        .await
        .map_err(|e| e.to_string())?;
        let ring = answer["ring_bytes"]
            .as_u64()
            .unwrap_or(crate::recorder::RING_BYTES);
        answer["markets"] = json!(markets);
        answer["free_bytes"] = json!(free);
        answer["margin_bytes"] = json!(size::margin_bytes(ring));
        answer["choices"] = json!(size::CHOICES);
        answer["market_day_bytes"] = json!(size::BUSY_MARKET_BYTES_PER_DAY);
        Ok(answer)
    }
    .await;
    reply(result)
}

/// What a ring of `wanted` bytes would take of this desk's drive and what it would drop of the
/// history, and the network the desk is on. Refused when the size is out of range or the drive has
/// not the room. Changes nothing.
pub(super) async fn plan_ring(
    state: &Shared,
    wanted: u64,
) -> Result<(hl_core::Network, size::SizePlan), String> {
    let answer = info(state).await?;
    let dir = std::path::PathBuf::from(answer["dir"].as_str().unwrap_or_default());
    if dir.as_os_str().is_empty() {
        return Err("this desk does not record market data (offline)".to_string());
    }
    let used = answer["bytes"].as_u64().unwrap_or(0);
    let network = answer["network"]
        .as_str()
        .and_then(|n| n.parse::<hl_core::Network>().ok())
        .ok_or_else(|| "the network of this desk is not known".to_string())?;
    let plan = tokio::task::spawn_blocking(move || {
        let free = size::free_bytes(&dir);
        size::plan(&dir, wanted, used, free)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok((network, plan))
}

pub(super) async fn set_size(State(state): State<Shared>, Json(body): Json<SizeBody>) -> Response {
    let result = async {
        let wanted = body.bytes;
        let (network, plan) = plan_ring(&state, wanted).await?;
        if body.check {
            return Ok(json!({ "applied": false, "plan": plan }));
        }
        edit_config(&state, |cfg| {
            cfg.recording.set(network, wanted);
            Ok(())
        })?;
        let status = state
            .core
            .read()
            .await
            .request(ApiRequest::RecordSize { bytes: wanted })
            .await?;
        Ok(json!({ "applied": true, "plan": plan, "status": status }))
    }
    .await;
    reply(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    async fn call(
        state: &Shared,
        method: &str,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header(HOST, state.addr.to_string())
            .header(COOKIE, state.session.cookie_header())
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
            .unwrap();
        let response = router(state.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 16 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    fn desk(tag: &str, port: u16) -> (Shared, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "kerf-api-record-{tag}-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let cfg = Config {
            path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
            ..Config::default()
        };
        let ext = crate::ext_api::ExtRuntime::new(&cfg);
        let core = crate::core::spawn_offline(ext.link());
        let (ui, _) = tokio::sync::broadcast::channel(UI_CHANNEL_CAPACITY);
        let state = AppState::new(
            cfg,
            core,
            ui,
            ext,
            format!("127.0.0.1:{port}").parse().unwrap(),
        );
        (Arc::new(state), dir)
    }

    /// An offline desk records nothing: the status says so with the sizes Setup offers, and a size
    /// is refused in words, with nothing written to kerf.toml.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_status_offers_the_sizes_and_an_offline_desk_refuses_one() {
        let (state, dir) = desk("offline", 8847);
        let (status, answer) = call(&state, "GET", "/api/record/status", None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let data = &answer["data"];
        assert_eq!(data["on"], false);
        assert_eq!(data["ring_bytes"], crate::recorder::RING_BYTES);
        assert_eq!(data["choices"], json!(size::CHOICES));
        assert_eq!(data["market_day_bytes"], size::BUSY_MARKET_BYTES_PER_DAY);
        assert!(data["margin_bytes"].as_u64().unwrap() >= 2 * size::GIB);
        assert!(data["markets"].as_object().unwrap().is_empty());
        let (_, refused) = call(
            &state,
            "POST",
            "/api/record/size",
            Some(json!({ "bytes": 2 * size::GIB })),
        )
        .await;
        assert_eq!(refused["ok"], false, "{refused}");
        assert!(
            refused["error"]
                .as_str()
                .unwrap()
                .contains("does not record market data"),
            "{refused}"
        );
        assert!(
            !dir.join(crate::config::DEFAULT_CONFIG_FILE).exists(),
            "nothing was written to kerf.toml"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}

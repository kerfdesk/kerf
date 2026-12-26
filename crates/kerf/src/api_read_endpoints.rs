// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `/api/read-endpoints`: Setup → Feeds & MCP → Read endpoints (owner 20.12, RC7 «B»).
//!
//! `GET` lists them (never a key: "a key is kept"); `POST` saves the whole list (a new key goes to the key store, an
//! empty one keeps the kept key, `"key": null` with `"drop_key": true` forgets it); `POST /test` asks the same five reads
//! of an endpoint and of Hyperliquid and says what agreed and what the endpoint does not serve.

use super::*;
use crate::read_endpoints::{self as re, ReadEndpointConf};

#[derive(Deserialize, Default)]
pub(super) struct EndpointIn {
    #[serde(default)]
    url: String,
    #[serde(default)]
    header: String,
    /// a new key or header value; empty: keep the one kept
    #[serde(default)]
    key: String,
    #[serde(default)]
    drop_key: bool,
    #[serde(default)]
    budget: u32,
}

#[derive(Deserialize, Default)]
pub(super) struct SaveBody {
    #[serde(default)]
    endpoints: Vec<EndpointIn>,
}

fn listed(state: &Shared) -> Value {
    let now = hl_core::now_ms();
    let views = re::views(now);
    let conf = state
        .cfg
        .read()
        .map(|c| c.read_endpoints.clone())
        .unwrap_or_default();
    let rows: Vec<Value> = conf
        .iter()
        .map(|c| {
            let mut row = views
                .iter()
                .find(|v| v["url"] == c.url.as_str())
                .cloned()
                .unwrap_or_else(|| json!({ "url": c.url, "host": re::host_of(&c.url), "header": c.header, "used_60s": 0, "not_served": [] }));
            row["key_kept"] = json!(!c.key.trim().is_empty());
            row["budget"] = json!(if c.budget == 0 { re::DEFAULT_BUDGET } else { c.budget });
            row
        })
        .collect();
    json!({ "endpoints": rows, "default_budget": re::DEFAULT_BUDGET, "max": re::MAX_ENDPOINTS })
}

pub(super) async fn list(State(state): State<Shared>) -> Response {
    reply(Ok(listed(&state)))
}

/// The key store's id of an endpoint's key: by its host, so a renamed path keeps it.
fn key_id(url: &str) -> String {
    let host: String = re::host_of(url)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    format!("read-endpoint-{host}")
}

pub(super) async fn save(State(state): State<Shared>, Json(body): Json<SaveBody>) -> Response {
    if state.stopping.load(Ordering::SeqCst) {
        return reply(Err(STOPPING.into()));
    }
    if body.endpoints.len() > re::MAX_ENDPOINTS {
        return reply(Err(format!("{} read endpoints at most", re::MAX_ENDPOINTS)));
    }
    let before = state
        .cfg
        .read()
        .map(|c| c.read_endpoints.clone())
        .unwrap_or_default();
    let mut next: Vec<ReadEndpointConf> = Vec::new();
    let mut dropped: Vec<String> = Vec::new();
    for e in &body.endpoints {
        let url = match re::check_url(&e.url) {
            Ok(u) => u,
            Err(why) => return reply(Err(format!("{}: {why}", e.url.trim()))),
        };
        if next.iter().any(|n| n.url == url) {
            return reply(Err(format!("{url} is listed twice")));
        }
        let header = e.header.trim().to_string();
        if !header.is_empty() && reqwest::header::HeaderName::from_bytes(header.as_bytes()).is_err()
        {
            return reply(Err(format!("{header}: not a header name")));
        }
        let kept = before.iter().find(|b| b.url == url).map(|b| b.key.clone());
        let key = if !e.key.trim().is_empty() {
            if header.is_empty() {
                return reply(Err(format!("{url}: a key needs the header it goes in")));
            }
            let cfg = match state.cfg.read() {
                Ok(c) => c.clone(),
                Err(_) => return reply(Err("config lock poisoned".into())),
            };
            let store = cfg.keystore();
            let place = match store.target() {
                Ok(Some(place)) => place,
                _ => return reply(Err("no key store on this machine to keep the key in: an endpoint with a key needs one (Setup → Account → key store)".into())),
            };
            let secret = zeroize::Zeroizing::new(e.key.trim().to_string());
            match store.put(place, &key_id(&url), &secret) {
                Ok(key) => key.to_string(),
                Err(error) => return reply(Err(format!("the key could not be kept: {error:#}"))),
            }
        } else if e.drop_key {
            if let Some(old) = kept.filter(|k| !k.is_empty()) {
                dropped.push(old);
            }
            String::new()
        } else {
            kept.unwrap_or_default()
        };
        next.push(ReadEndpointConf {
            url,
            header,
            key,
            budget: if e.budget == 0 {
                re::DEFAULT_BUDGET
            } else {
                e.budget.min(100_000)
            },
        });
    }
    // an endpoint taken off the list takes its key with it
    for b in &before {
        if !b.key.is_empty() && !next.iter().any(|n| n.key == b.key) {
            dropped.push(b.key.clone());
        }
    }
    let saved = next.clone();
    let cfg = match edit_config(&state, |cfg| {
        cfg.read_endpoints = saved;
        Ok(())
    }) {
        Ok(_) => state.cfg.read().map(|c| c.clone()).ok(),
        Err(error) => return reply(Err(error)),
    };
    if let Some(cfg) = cfg {
        let store = cfg.keystore();
        for old in dropped {
            if let Ok(key) = crate::keystore::KeyRef::parse(&old) {
                let _ = store.delete(&key);
            }
        }
        let notes = re::load(&cfg);
        let mut out = listed(&state);
        out["notes"] = json!(notes);
        return reply(Ok(out));
    }
    reply(Ok(listed(&state)))
}

#[derive(Deserialize, Default)]
pub(super) struct TestBody {
    #[serde(default)]
    url: String,
    #[serde(default)]
    header: String,
    /// a key typed but not saved yet; empty: the kept one of this address
    #[serde(default)]
    key: String,
}

pub(super) async fn test(State(state): State<Shared>, Json(body): Json<TestBody>) -> Response {
    let url = match re::check_url(&body.url) {
        Ok(u) => u,
        Err(why) => return reply(Err(why)),
    };
    let network = state.core.read().await.network;
    let (user, secret) = {
        let Ok(cfg) = state.cfg.read() else {
            return reply(Err("config lock poisoned".into()));
        };
        let address = cfg.account(network).account_address.trim().to_string();
        let user = if address.is_empty() {
            "0x0000000000000000000000000000000000000000".to_string()
        } else {
            address
        };
        let secret = if !body.key.trim().is_empty() {
            Some(zeroize::Zeroizing::new(body.key.trim().to_string()))
        } else {
            cfg.read_endpoints
                .iter()
                .find(|e| e.url == url && !e.key.is_empty())
                .and_then(|e| crate::keystore::KeyRef::parse(&e.key).ok())
                .and_then(|k| cfg.keystore().get(&k).ok().flatten())
        };
        (user, secret)
    };
    let endpoint = re::Endpoint::new(&url, &body.header, secret, 0);
    let hl = match hl_core::client::HlClient::new(network) {
        Ok(c) => c,
        Err(e) => return reply(Err(format!("{e:#}"))),
    };
    let now = hl_core::now_ms();
    let mut rows = Vec::new();
    let mut learned = Vec::new();
    for read in re::test_reads(&user, now) {
        let kind = read["type"].as_str().unwrap_or("").to_string();
        let (theirs, ours) = tokio::join!(endpoint.info(&read), hl.info::<Value>(read.clone()));
        let row = match (theirs, ours) {
            (Err(why), _) => {
                learned.push((kind.clone(), false));
                json!({ "kind": kind, "state": "not_served", "note": why })
            }
            (Ok(_), Err(e)) => {
                learned.push((kind.clone(), true));
                json!({ "kind": kind, "state": "answered", "note": format!("Hyperliquid did not answer to compare: {e}") })
            }
            (Ok(t), Ok(h)) => {
                learned.push((kind.clone(), true));
                match re::compare(&kind, &t, &h) {
                    Ok(note) => json!({ "kind": kind, "state": "match", "note": note }),
                    Err(note) => json!({ "kind": kind, "state": "differs", "note": note }),
                }
            }
        };
        rows.push(row);
    }
    re::note_test(&url, &learned);
    reply(Ok(
        json!({ "url": url, "host": re::host_of(&url), "against": network.api_url(), "reads": rows }),
    ))
}

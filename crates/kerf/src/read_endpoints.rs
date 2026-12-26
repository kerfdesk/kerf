// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Read endpoints: more reads for the bots, honestly, with no proxy (owner 20.12, RC7 «B»).
//!
//! A person may name addresses of the info API besides Hyperliquid's own: a non-validating node of
//! their own started with `--serve-info`, or a provider's. A bot's read of the market that the
//! desk's socket does not answer (`bot_stream.rs`) goes to one of them while its budget of the
//! minute lasts and it is known to answer that kind, else to `api.hyperliquid.xyz` as before.
//!
//! Only `/info`, only market reads: a bot's read that names an account (a `user` field) is never sent to
//! an endpoint (it is answered from the desk's state or asked of Hyperliquid). The one read of an endpoint that
//! names the account is the person's own Test of it in Setup: one `clearinghouseState` of the desk's public
//! address beside the same read of Hyperliquid ([`test_reads`]). `/exchange` never leaves for
//! anything but Hyperliquid — this module has no other path than `/info`. No rotation of proxies,
//! no address that is not the person's choice.
//!
//! The key or header value of an endpoint is kept in the key store like the agent's key; kerf.toml
//! names only its reference. It is never logged, nor shown back: the page sees "a key is kept".

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;
use zeroize::Zeroizing;

/// The budget of a minute an endpoint gets unless the person says otherwise (in Hyperliquid's weights).
pub const DEFAULT_BUDGET: u32 = 600;
/// A kind the endpoint failed to answer is not asked of it again for this long.
pub const FORGET_FAIL_MS: u64 = 10 * 60_000;
/// The most endpoints.
pub const MAX_ENDPOINTS: usize = 8;
/// How long a read of an endpoint may take before the next way is tried.
const TIMEOUT: Duration = Duration::from_secs(4);

/// One endpoint as kerf.toml keeps it (`[[read_endpoints]]`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ReadEndpointConf {
    /// the base address: `https://node.example:3001` (the reads go to `<url>/info`)
    pub url: String,
    /// the header its key goes in (`Authorization`, `x-api-key`...); empty: no header
    pub header: String,
    /// the key store's reference of the header's value (never the value)
    pub key: String,
    /// its budget of a minute, in Hyperliquid's weights
    pub budget: u32,
}

/// Is this a base address the desk may send a bot's reads to? `https` anywhere; plain `http` only to
/// this machine or a private network (a node of one's own), where a key does not cross the internet.
pub fn check_url(url: &str) -> Result<String, String> {
    let url = url.trim().trim_end_matches('/');
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("not an address: {e}"))?;
    let host = parsed
        .host_str()
        .ok_or("an address with no host")?
        .to_string();
    if parsed.username() != "" || parsed.password().is_some() {
        return Err("put the key in the key field, not in the address".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("an address with no query: the key goes in the key field".into());
    }
    let path = parsed.path().trim_end_matches('/');
    if path.ends_with("/exchange") {
        return Err("only the info API: /exchange always goes to Hyperliquid".into());
    }
    match parsed.scheme() {
        "https" => {}
        "http" if is_private(&host) => {}
        "http" => {
            return Err("plain http only to this machine or a private network: use https".into())
        }
        other => return Err(format!("{other}: http or https only")),
    }
    Ok(url.trim_end_matches("/info").to_string())
}

fn is_private(host: &str) -> bool {
    if host == "localhost" {
        return true;
    }
    match host.trim_matches(['[', ']']).parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00,
        Err(_) => false,
    }
}

/// The host of a base address (for the Zero-Trust list and the IP WEIGHT tile).
pub fn host_of(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|u| {
            u.host_str().map(|h| match u.port() {
                Some(p) => format!("{h}:{p}"),
                None => h.to_string(),
            })
        })
        .unwrap_or_else(|| url.to_string())
}

/// The reads a bot may send to an endpoint: the market's, never the account's.
pub fn routable(kind: &str, body: &Value) -> bool {
    let named = body.get("user").is_some_and(|u| !u.is_null());
    !named
        && matches!(
            kind,
            "l2Book"
                | "allMids"
                | "candleSnapshot"
                | "meta"
                | "spotMeta"
                | "metaAndAssetCtxs"
                | "spotMetaAndAssetCtxs"
                | "perpDexs"
                | "fundingHistory"
                | "predictedFundings"
                | "recentTrades"
                | "exchangeStatus"
        )
}

/// One endpoint at work: its address, key, budget, what it was asked this minute and what it does not answer.
pub struct Endpoint {
    pub url: String,
    header: String,
    secret: Option<Zeroizing<String>>,
    pub budget: u32,
    http: reqwest::Client,
    state: Mutex<Usage>,
}

#[derive(Default)]
struct Usage {
    /// (time, weight) of the minute
    minute: Vec<(u64, u32)>,
    /// kind -> until when it is not asked (it failed)
    failed: HashMap<String, (u64, String)>,
    /// kind -> what the last Test said: answered or not
    tested: HashMap<String, bool>,
    reads: u64,
    fails: u64,
}

impl Endpoint {
    pub fn new(url: &str, header: &str, secret: Option<Zeroizing<String>>, budget: u32) -> Self {
        Endpoint {
            url: url.trim_end_matches('/').to_string(),
            header: header.trim().to_string(),
            secret: secret.filter(|s| !s.is_empty()),
            budget: if budget == 0 { DEFAULT_BUDGET } else { budget },
            http: reqwest::Client::builder()
                .timeout(TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap_or_default(),
            state: Mutex::default(),
        }
    }

    fn usage(&self) -> std::sync::MutexGuard<'_, Usage> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The weight of the last minute.
    pub fn used(&self, now: u64) -> u32 {
        let mut u = self.usage();
        u.minute.retain(|(at, _)| now.saturating_sub(*at) < 60_000);
        u.minute.iter().map(|(_, w)| w).sum()
    }

    /// May this read go here now? It is counted when it may.
    fn take(&self, kind: &str, weight: u32, now: u64) -> bool {
        let mut u = self.usage();
        if u.tested.get(kind) == Some(&false) {
            return false;
        }
        if u.failed.get(kind).is_some_and(|(until, _)| *until > now) {
            return false;
        }
        u.minute.retain(|(at, _)| now.saturating_sub(*at) < 60_000);
        let used: u32 = u.minute.iter().map(|(_, w)| w).sum();
        if used + weight > self.budget {
            return false;
        }
        u.minute.push((now, weight));
        u.reads += 1;
        true
    }

    /// It did not answer this kind: not asked again for a while.
    pub fn failed(&self, kind: &str, why: &str, now: u64) {
        let mut u = self.usage();
        u.fails += 1;
        u.failed.insert(
            kind.to_string(),
            (now + FORGET_FAIL_MS, why.chars().take(160).collect()),
        );
    }

    /// `POST <url>/info` with the key in its header. A non-JSON answer, an error status or an
    /// `{"error": ...}` body is a failure (a node that does not serve a kind says so).
    pub async fn info(&self, body: &Value) -> Result<Value, String> {
        let mut req = self.http.post(format!("{}/info", self.url)).json(body);
        if let (false, Some(secret)) = (self.header.is_empty(), &self.secret) {
            req = req.header(self.header.as_str(), secret.as_str());
        }
        let res = req.send().await.map_err(|e| shown_error(&e))?;
        let status = res.status();
        if !status.is_success() {
            return Err(format!("HTTP {}", status.as_u16()));
        }
        let value: Value = res
            .json()
            .await
            .map_err(|_| "not a JSON answer".to_string())?;
        if value.is_null() || value.get("error").is_some() {
            return Err("no answer for this kind".into());
        }
        Ok(value)
    }

    /// For the page and the IP WEIGHT tile: never the key.
    pub fn view(&self, now: u64) -> Value {
        let used = self.used(now);
        let u = self.usage();
        let not: Vec<&String> = u
            .tested
            .iter()
            .filter(|(_, ok)| !**ok)
            .map(|(k, _)| k)
            .chain(
                u.failed
                    .iter()
                    .filter(|(_, (until, _))| *until > now)
                    .map(|(k, _)| k),
            )
            .collect();
        json!({
            "url": self.url,
            "host": host_of(&self.url),
            "header": self.header,
            "key_kept": self.secret.is_some(),
            "budget": self.budget,
            "used_60s": used,
            "reads": u.reads,
            "fails": u.fails,
            "not_served": not,
        })
    }
}

/// An error of reqwest without the address's query or anything a header held.
fn shown_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "no answer in 4 s".into()
    } else if e.is_connect() {
        "could not connect".into()
    } else {
        "the request failed".into()
    }
}

fn all() -> &'static Mutex<Vec<Arc<Endpoint>>> {
    static ALL: OnceLock<Mutex<Vec<Arc<Endpoint>>>> = OnceLock::new();
    ALL.get_or_init(Default::default)
}

/// The endpoints at work from now on (at the start and after each change in Setup).
pub fn set(endpoints: Vec<Endpoint>) {
    *all().lock().unwrap_or_else(PoisonError::into_inner) =
        endpoints.into_iter().map(Arc::new).collect();
}

/// The endpoints named in kerf.toml, their keys read from the key store. One whose key cannot be read is left out
/// (with why, for the page).
pub fn load(cfg: &crate::config::Config) -> Vec<String> {
    let mut why = Vec::new();
    let store = cfg.keystore();
    let mut list = Vec::new();
    for conf in &cfg.read_endpoints {
        let secret = if conf.key.trim().is_empty() {
            None
        } else {
            match crate::keystore::KeyRef::parse(&conf.key).and_then(|key| store.get(&key)) {
                Ok(Some(s)) => Some(s),
                _ => {
                    why.push(format!(
                        "{}: its key could not be read from the key store",
                        host_of(&conf.url)
                    ));
                    continue;
                }
            }
        };
        list.push(Endpoint::new(&conf.url, &conf.header, secret, conf.budget));
    }
    set(list);
    why
}

/// A bot's read of the market: the first endpoint that answers this kind and has room in its minute, counted there.
pub fn pick(kind: &str, body: &Value, weight: u32, now: u64) -> Option<Arc<Endpoint>> {
    if !routable(kind, body) {
        return None;
    }
    all()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .find(|e| e.take(kind, weight, now))
        .cloned()
}

/// Every endpoint's view.
pub fn views(now: u64) -> Vec<Value> {
    all()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .map(|e| e.view(now))
        .collect()
}

/// The hosts of the endpoints (the Zero-Trust list: the person's own choice).
pub fn hosts() -> Vec<String> {
    all()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .map(|e| host_of(&e.url))
        .collect()
}

/// What the Test of an endpoint remembers: the kinds it answered and the ones it did not.
pub fn note_test(url: &str, kinds: &[(String, bool)]) {
    if let Some(e) = all()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .iter()
        .find(|e| e.url == url.trim_end_matches('/'))
    {
        let mut u = e.usage();
        for (kind, ok) in kinds {
            u.tested.insert(kind.clone(), *ok);
            if *ok {
                u.failed.remove(kind);
            }
        }
    }
}

// ---- Test: the same five reads of the endpoint and of Hyperliquid, side by side ----

/// The five reads of a Test: `meta`, `l2Book` BTC, `allMids`, `clearinghouseState` of the address, `candleSnapshot` BTC 1m
/// of the last 30 minutes.
pub fn test_reads(user: &str, now: u64) -> Vec<Value> {
    vec![
        json!({ "type": "meta" }),
        json!({ "type": "l2Book", "coin": "BTC" }),
        json!({ "type": "allMids" }),
        json!({ "type": "clearinghouseState", "user": user }),
        json!({ "type": "candleSnapshot", "req": { "coin": "BTC", "interval": "1m", "startTime": now.saturating_sub(30 * 60_000), "endTime": now } }),
    ]
}

/// Do the two answers say the same? `Ok(note)` when they agree (the markets move between two reads: prices within
/// 0.5 %), `Err(what differs)`.
pub fn compare(kind: &str, theirs: &Value, hl: &Value) -> Result<String, String> {
    let near = |a: f64, b: f64| (a - b).abs() <= b.abs() * 0.005;
    let num = |v: &Value| {
        v.as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .or_else(|| v.as_f64())
    };
    match kind {
        "meta" => {
            let names = |v: &Value| -> Vec<String> {
                v["universe"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|m| m["name"].as_str().map(String::from))
                    .collect()
            };
            let (a, b) = (names(theirs), names(hl));
            if b.is_empty() {
                return Err("Hyperliquid's answer has no markets".into());
            }
            if a == b {
                Ok(format!("{} markets, the same", b.len()))
            } else {
                Err(format!(
                    "{} markets against Hyperliquid's {}",
                    a.len(),
                    b.len()
                ))
            }
        }
        "l2Book" => {
            let best = |v: &Value, side: usize| v["levels"][side][0].get("px").and_then(num);
            match (best(theirs, 0), best(hl, 0), best(theirs, 1), best(hl, 1)) {
                (Some(a), Some(b), Some(c), Some(d)) if near(a, b) && near(c, d) => {
                    Ok(format!("best bid {a} / ask {c}, Hyperliquid {b} / {d}"))
                }
                (Some(a), Some(b), Some(c), Some(d)) => Err(format!(
                    "best bid {a} / ask {c} against Hyperliquid's {b} / {d}"
                )),
                _ => Err("no book in the answer".into()),
            }
        }
        "allMids" => {
            let (Some(a), Some(b)) = (theirs.as_object(), hl.as_object()) else {
                return Err("not a map of mids".into());
            };
            let common = b.keys().filter(|k| a.contains_key(*k)).count();
            let btc = (a.get("BTC").and_then(num), b.get("BTC").and_then(num));
            if common * 100 < b.len() * 95 {
                return Err(format!("{common} of Hyperliquid's {} markets", b.len()));
            }
            match btc {
                (Some(x), Some(y)) if near(x, y) => Ok(format!("{} mids, BTC {x}", a.len())),
                (Some(x), Some(y)) => Err(format!("BTC {x} against Hyperliquid's {y}")),
                _ => Err("no BTC mid".into()),
            }
        }
        "clearinghouseState" => {
            let value = |v: &Value| v["marginSummary"].get("accountValue").and_then(num);
            match (value(theirs), value(hl)) {
                (Some(a), Some(b)) if (a - b).abs() <= (b.abs() * 0.01).max(0.01) => {
                    Ok("the same account value".into())
                }
                (Some(_), Some(_)) => Err("another account value".into()),
                _ => Err("no account in the answer".into()),
            }
        }
        "candleSnapshot" => {
            let rows = |v: &Value| -> Vec<(u64, Option<f64>)> {
                v.as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|r| Some((r["t"].as_u64()?, r.get("c").and_then(num))))
                    .collect()
            };
            let (a, b) = (rows(theirs), rows(hl));
            if b.is_empty() {
                return Err("Hyperliquid's answer has no candles".into());
            }
            let closed = |r: &[(u64, Option<f64>)]| r.iter().rev().nth(1).copied();
            let same_times = a.len().abs_diff(b.len()) <= 1;
            match (closed(&a), closed(&b)) {
                (Some((t1, c1)), Some((t2, c2))) if same_times && t1 == t2 && c1 == c2 => {
                    Ok(format!("{} candles, the last closed one the same", a.len()))
                }
                _ => Err(format!(
                    "{} candles against Hyperliquid's {}",
                    a.len(),
                    b.len()
                )),
            }
        }
        _ => Err("not compared".into()),
    }
}

#[cfg(test)]
#[path = "read_endpoints_tests.rs"]
mod tests;

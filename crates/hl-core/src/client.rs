//! REST client for the `/info` (public, unsigned) and `/exchange` (signed) endpoints.

use crate::actions::Action;
use crate::signing::{sign_l1_action, Address, Signature, Wallet};
use crate::{now_ms, Error, Network, Result};
use rust_decimal::Decimal;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize)]
pub struct ExecTiming {
    /// microseconds spent hashing and signing locally
    pub sign_us: u64,
    /// milliseconds from sending the request to receiving the exchange's answer
    pub ack_ms: f64,
}

/// The outcome of one element of an `order` / `batchModify` / `cancel` action.
#[derive(Debug, Clone, PartialEq)]
pub enum OrderStatus {
    Resting {
        oid: u64,
    },
    Filled {
        oid: u64,
        total_sz: Decimal,
        avg_px: Decimal,
    },
    /// Cancel succeeded.
    Success,
    Error(String),
    Other(Value),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExchangeResponse {
    pub statuses: Vec<OrderStatus>,
    pub raw: Value,
}

/// Request body for `/exchange`, signed.
#[derive(Debug, Clone)]
pub struct SignedAction {
    pub body: Value,
    pub nonce: u64,
    pub sign_us: u64,
}

/// Hyperliquid wants nonces that are unique per signer and close to the current time in
/// milliseconds; a strictly increasing clock gives both, also under concurrency.
#[derive(Debug, Default)]
pub struct NonceSource(AtomicU64);

/// The nonces of one signer, shared by everything in this process that signs with its key: the
/// core of each account (a switch starts a new one while the old one still cancels), the master's
/// sub-accounts traded by the same agent, the paper core's throw-away key and the command-line
/// checks. Hyperliquid refuses a nonce it has seen from that signer, and one below the lowest of
/// the 100 highest it keeps; two sources for one key could hand out the same millisecond twice.
pub fn nonces_for(signer: &Address) -> Arc<NonceSource> {
    static POOL: OnceLock<Mutex<HashMap<Address, Arc<NonceSource>>>> = OnceLock::new();
    POOL.get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(*signer)
        .or_default()
        .clone()
}

impl NonceSource {
    pub fn next(&self) -> u64 {
        let now = now_ms();
        let mut last = self.0.load(Ordering::Relaxed);
        loop {
            let candidate = now.max(last + 1);
            match self
                .0
                .compare_exchange_weak(last, candidate, Ordering::SeqCst, Ordering::Relaxed)
            {
                Ok(_) => return candidate,
                Err(actual) => last = actual,
            }
        }
    }
}

/// Signs an L1 action and assembles the `/exchange` request body. Pure CPU work, no I/O. The
/// action has no expiry: see [`sign_action_expiring`].
pub fn sign_action(
    wallet: &Wallet,
    action: &Action,
    vault_address: Option<&Address>,
    nonce: u64,
    network: Network,
) -> Result<SignedAction> {
    sign_action_expiring(wallet, action, vault_address, nonce, None, network)
}

/// [`sign_action`] with `expires_after` (ms, the exchange's clock): the exchange rejects the
/// action if it arrives after that time, and its documentation says that actions "consume 5x the
/// usual address-based rate limit when canceled due to a stale `expiresAfter` field" (exchange
/// endpoint, "Expires After"). The expiry is part of what is signed and is sent next to `nonce` as
/// `expiresAfter`, as the official SDK does; without one the key is absent from the body.
pub fn sign_action_expiring(
    wallet: &Wallet,
    action: &Action,
    vault_address: Option<&Address>,
    nonce: u64,
    expires_after: Option<u64>,
    network: Network,
) -> Result<SignedAction> {
    // The last gate before a signature: an order whose price or size is zero (a missing or
    // non-finite number reads as zero) is never signed, whoever built it.
    if let Some(bad) = action.bad_number() {
        return Err(Error::Invalid(format!("order not signed: {bad}")));
    }
    let started = Instant::now();
    let signature = sign_l1_action(wallet, action, vault_address, nonce, expires_after, network)?;
    let sign_us = started.elapsed().as_micros() as u64;
    let mut body = json!({
        "action": action,
        "nonce": nonce,
        "signature": signature,
        "vaultAddress": vault_address.map(|a| a.to_hex()),
    });
    if let Some(expires_after) = expires_after {
        body["expiresAfter"] = json!(expires_after);
    }
    Ok(SignedAction {
        body,
        nonce,
        sign_us,
    })
}

/// The REST weight this process has spent on each API host in the last minute. Hyperliquid
/// limits it per IP address (1200 a minute), not per wallet: every desk of a Multi-Account Desk
/// that runs in this process draws on the same allowance, so it is counted in one place.
pub mod ip_weight {
    use std::collections::{HashMap, VecDeque};
    use std::sync::{Mutex, OnceLock, PoisonError};

    /// Hyperliquid's REST allowance of one IP address, in weight per minute.
    pub const CAP_PER_MIN: u32 = 1_200;
    const WINDOW_MS: u64 = 60_000;

    /// (when it left, its weight, what it was: its place in `Meters::kinds`, with [`EXTRA`] set
    /// on what an answer added to its request)
    type Spent = VecDeque<(u64, u32, u16)>;
    /// Marks the weight an answer added: it counts for its request's kind and is no request.
    const EXTRA: u16 = 0x8000;

    /// What a request is counted as when nothing names it (and past [`MAX_KINDS`]).
    pub const OTHER: &str = "other";
    /// The kinds are the `type` of the desk's own requests: a few dozen. The bound is for a body
    /// that is not the desk's.
    const MAX_KINDS: usize = 256;

    struct Meters {
        hosts: HashMap<String, Spent>,
        /// every kind of request seen so far; `kinds[0]` is [`OTHER`]
        kinds: Vec<String>,
    }

    impl Meters {
        fn kind_id(&mut self, kind: &str) -> u16 {
            if let Some(at) = self.kinds.iter().position(|known| known == kind) {
                return at as u16;
            }
            if self.kinds.len() >= MAX_KINDS {
                return 0;
            }
            self.kinds.push(kind.to_string());
            (self.kinds.len() - 1) as u16
        }
    }

    fn meters() -> &'static Mutex<Meters> {
        static METERS: OnceLock<Mutex<Meters>> = OnceLock::new();
        METERS.get_or_init(|| {
            Mutex::new(Meters {
                hosts: HashMap::new(),
                kinds: vec![OTHER.to_string()],
            })
        })
    }

    fn trim(spent: &mut Spent, now: u64) {
        while spent
            .front()
            .is_some_and(|(at, _, _)| at + WINDOW_MS <= now)
        {
            spent.pop_front();
        }
    }

    /// A request of `weight` goes to `host` now.
    pub fn note(host: &str, weight: u32, now: u64) {
        note_kind(host, OTHER, weight, now);
    }

    /// A request of `weight` goes to `host` now; `kind` says what it is ([`kind_of`]).
    pub fn note_kind(host: &str, kind: &str, weight: u32, now: u64) {
        note_sample(host, kind, weight, now, 0);
    }

    /// The answer to a request of `kind` was long ([`extra_weight_of`]): `weight` more for the
    /// request already counted.
    pub fn note_extra(host: &str, kind: &str, weight: u32, now: u64) {
        note_sample(host, kind, weight, now, EXTRA);
    }

    fn note_sample(host: &str, kind: &str, weight: u32, now: u64, mark: u16) {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let kind = meters.kind_id(kind) | mark;
        let spent = meters.hosts.entry(host.to_string()).or_default();
        trim(spent, now);
        spent.push_back((now, weight, kind));
    }

    /// The weight sent to `host` in the last minute, by every client of this process.
    pub fn used(host: &str, now: u64) -> u32 {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let Some(spent) = meters.hosts.get_mut(host) else {
            return 0;
        };
        trim(spent, now);
        spent.iter().map(|(_, weight, _)| weight).sum()
    }

    /// What the last minute's weight on `host` went to: (kind, weight, requests), the heaviest
    /// first. What an answer added to its request ([`extra_weight_of`]) is weight of that kind
    /// and no request of its own.
    pub fn by_kind(host: &str, now: u64) -> Vec<(String, u32, u32)> {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        let Meters { hosts, kinds } = &mut *meters;
        let Some(spent) = hosts.get_mut(host) else {
            return Vec::new();
        };
        trim(spent, now);
        // (weight, requests, anything counted)
        let mut sums: Vec<(u32, u32, bool)> = vec![(0, 0, false); kinds.len()];
        for (_, weight, kind) in spent.iter() {
            let sum = &mut sums[(*kind & !EXTRA) as usize];
            sum.0 += weight;
            sum.1 += u32::from(*kind & EXTRA == 0);
            sum.2 = true;
        }
        let mut out: Vec<(String, u32, u32)> = kinds
            .iter()
            .zip(sums)
            .filter(|(_, (_, _, counted))| *counted)
            .map(|(kind, (weight, requests, _))| (kind.clone(), weight, requests))
            .collect();
        out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out
    }

    /// The requests still counted for `host`: (when it left, its weight), oldest first (tests).
    #[cfg(any(test, feature = "test-endpoints"))]
    pub fn samples(host: &str) -> Vec<(u64, u32)> {
        let meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        meters
            .hosts
            .get(host)
            .map(|spent| spent.iter().map(|(at, weight, _)| (*at, *weight)).collect())
            .unwrap_or_default()
    }

    /// What a request is, for [`by_kind`]: the `type` of an `/info` read, the action's of an
    /// `/exchange` request (the two never share a name).
    pub fn kind_of<'a>(path: &str, body: &'a serde_json::Value) -> &'a str {
        let kind = if path.contains("exchange") {
            body["action"]["type"].as_str()
        } else {
            body["type"].as_str()
        };
        kind.unwrap_or(OTHER)
    }

    /// The same for the exchange host this process has asked most: all desks of a process share
    /// one address whatever the host. A loopback host (a mock exchange of the tests) is no
    /// exchange and has no allowance to run out of.
    pub fn busiest(now: u64) -> u32 {
        let mut meters = meters().lock().unwrap_or_else(PoisonError::into_inner);
        meters
            .hosts
            .iter_mut()
            .filter(|(host, _)| !host.contains("://127.0.0.1") && !host.contains("://localhost"))
            .map(|(_, spent)| {
                trim(spent, now);
                spent.iter().map(|(_, weight, _)| weight).sum::<u32>()
            })
            .max()
            .unwrap_or(0)
    }

    /// What Hyperliquid charges the address for a request when it is sent: an `/exchange` action
    /// 1 + one per 40 orders, cancels or modifies of its batch; an `/info` read 2 for the light
    /// ones, 60 for `userRole`, 20 for the rest. What the answer adds is [`extra_weight_of`].
    pub fn weight_of(path: &str, body: &serde_json::Value) -> u32 {
        if path.contains("exchange") {
            let action = &body["action"];
            let batch = ["orders", "cancels", "modifies"]
                .iter()
                .filter_map(|key| action[*key].as_array().map(Vec::len))
                .max()
                .unwrap_or(0);
            return 1 + (batch / 40) as u32;
        }
        match body["type"].as_str() {
            Some(
                "l2Book"
                | "allMids"
                | "clearinghouseState"
                | "orderStatus"
                | "spotClearinghouseState"
                | "exchangeStatus",
            ) => 2,
            Some("userRole") => 60,
            _ => 20,
        }
    }

    /// What the answer of an `/info` read adds to its weight: one for every 20 items it returns
    /// (fills, funding rows, trades, historical orders, TWAP slices, staking history), one for
    /// every 60 candles. Known only once the answer is here, and charged then.
    pub fn extra_weight_of(
        path: &str,
        body: &serde_json::Value,
        answer: &serde_json::Value,
    ) -> u32 {
        if path.contains("exchange") {
            return 0;
        }
        let per = match body["type"].as_str() {
            Some(
                "recentTrades"
                | "historicalOrders"
                | "userFills"
                | "userFillsByTime"
                | "fundingHistory"
                | "userFunding"
                | "nonUserFundingUpdates"
                | "twapHistory"
                | "userTwapSliceFills"
                | "userTwapSliceFillsByTime"
                | "delegatorHistory"
                | "delegatorRewards"
                | "validatorStats",
            ) => 20,
            Some("candleSnapshot") => 60,
            _ => return 0,
        };
        answer
            .as_array()
            .map_or(0, |items| (items.len() / per) as u32)
    }
}

/// Whether new clients of this process connect over IPv4 only (`prefer_ipv4` of kerf.toml, or the
/// variable `KERF_PREFER_IPV4=1`). On a machine whose IPv6 route is broken or slower the system
/// resolver's order can put a dead address first, and every new connection then waits for it.
static PREFER_IPV4: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Sets [`PREFER_IPV4`] for the clients built from now on.
pub fn set_prefer_ipv4(on: bool) {
    PREFER_IPV4.store(on, Ordering::Relaxed);
}

/// Whether clients built now connect over IPv4 only.
pub fn prefers_ipv4() -> bool {
    PREFER_IPV4.load(Ordering::Relaxed)
        || std::env::var("KERF_PREFER_IPV4")
            .is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

/// Idle connections one client keeps per host. The exchange's API host answers HTTP/1.1 only (it
/// does not take up HTTP/2 when offered, checked 2026-12-11) and this client does not offer it, so
/// every read in flight at the same moment is a connection of its own, with its own TCP and TLS
/// handshake. A start reads a dozen things at once (the clock, the dex list, the main dex, up to
/// eight more dexes, the fee rates), and an overview of ten accounts twenty; without a bound the
/// client kept every one of them open until the pool's idle sweep (it runs once per idle timeout,
/// 90 seconds: a connection went 90 to 180 seconds after its last use) for each desk (an account
/// each) of the process. The steady state of a desk needs three or four at most (the
/// account read of every five seconds, a chart's candles, the keep-warm read), so that many stay
/// warm and the rest of a burst is given up when it comes back.
pub const IDLE_CONNECTIONS_PER_HOST: usize = 4;

pub struct HlClient {
    http: reqwest::Client,
    network: Network,
    /// when this client last sent a request (0: never): what keeps the connection warm
    last_request_ms: AtomicU64,
    /// when a request of this client last got HTTP 429 (0: never)
    rate_limited_at: AtomicU64,
    /// HTTP 429 answers this session, to `/info` reads and to `/exchange` actions
    info_429: AtomicU64,
    exchange_429: AtomicU64,
    /// Tests only: the mock exchange (`http://127.0.0.1:<port>`) asked instead of the network's host.
    #[cfg(feature = "test-endpoints")]
    test_base: Option<String>,
}

impl HlClient {
    pub fn new(network: Network) -> Result<Self> {
        let http = Self::http_builder()
            .build()
            .map_err(|e| Error::Http(e.to_string()))?;
        Ok(HlClient {
            http,
            network,
            rate_limited_at: AtomicU64::new(0),
            last_request_ms: AtomicU64::new(0),
            info_429: AtomicU64::new(0),
            exchange_429: AtomicU64::new(0),
            #[cfg(feature = "test-endpoints")]
            test_base: None,
        })
    }

    fn http_builder() -> reqwest::ClientBuilder {
        let builder = reqwest::Client::builder();
        // IPv4 only, when asked for: the socket is bound to the IPv4 wildcard, so no IPv6
        // address is ever tried
        let builder = if prefers_ipv4() {
            builder.local_address(std::net::IpAddr::V4(std::net::Ipv4Addr::UNSPECIFIED))
        } else {
            builder
        };
        builder
            .tcp_nodelay(true)
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(IDLE_CONNECTIONS_PER_HOST)
            .tcp_keepalive(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(15))
            .user_agent(concat!("kerf/", env!("CARGO_PKG_VERSION")))
            // A redirect could point anywhere; the allow-list must hold for the final hop too.
            .redirect(reqwest::redirect::Policy::none())
    }

    /// Tests only (feature `test-endpoints`): a client for `network` that sends everything to a
    /// mock exchange at `base` (`http://127.0.0.1:<port>`), never through a proxy. Signing is
    /// unchanged; [`crate::endpoints::check_loopback_url`] refuses any other host.
    #[cfg(feature = "test-endpoints")]
    pub fn with_test_endpoint(network: Network, base: &str) -> Result<Self> {
        crate::endpoints::check_loopback_url(base)?;
        let http = Self::http_builder()
            .no_proxy()
            .build()
            .map_err(|e| Error::Http(e.to_string()))?;
        Ok(HlClient {
            http,
            network,
            rate_limited_at: AtomicU64::new(0),
            last_request_ms: AtomicU64::new(0),
            info_429: AtomicU64::new(0),
            exchange_429: AtomicU64::new(0),
            test_base: Some(base.trim_end_matches('/').to_string()),
        })
    }

    /// `path` on the network's API host, refused unless the host is on the allow-list.
    fn url(&self, path: &str) -> Result<String> {
        #[cfg(feature = "test-endpoints")]
        if let Some(base) = &self.test_base {
            let url = format!("{base}{path}");
            crate::endpoints::check_loopback_url(&url)?;
            return Ok(url);
        }
        let url = format!("{}{}", self.network.api_url(), path);
        crate::endpoints::check_url(&url)?;
        Ok(url)
    }

    pub fn network(&self) -> Network {
        self.network
    }

    /// When a request of this client last got HTTP 429 (0: never): background readers such as
    /// X-Ray yield to trading after one, whichever request it was.
    pub fn last_rate_limited_ms(&self) -> u64 {
        self.rate_limited_at.load(Ordering::Relaxed)
    }

    /// HTTP 429 answers this session: (to `/info` reads, to `/exchange` actions). The limit is
    /// the IP address's, not the wallet's: on a shared address it can be somebody else's traffic.
    pub fn ip_429_counts(&self) -> (u64, u64) {
        (
            self.info_429.load(Ordering::Relaxed),
            self.exchange_429.load(Ordering::Relaxed),
        )
    }

    /// How long this client has sent nothing (`None`: it never has). An idle connection is closed
    /// by the far side sooner or later, and the next request - it may be CANCEL ALL - then pays a
    /// TCP and a TLS handshake first: the desk keeps it warm (see `Core::keep_warm`).
    pub fn idle_ms(&self, now: u64) -> Option<u64> {
        match self.last_request_ms.load(Ordering::Relaxed) {
            0 => None,
            at => Some(now.saturating_sub(at)),
        }
    }

    /// The next nonce of `signer` (see [`nonces_for`]).
    pub fn next_nonce(&self, signer: &Address) -> u64 {
        nonces_for(signer).next()
    }

    /// The API host this client asks: the key of its share of [`ip_weight`].
    fn host_key(&self) -> String {
        #[cfg(feature = "test-endpoints")]
        if let Some(base) = &self.test_base {
            return base.clone();
        }
        self.network.api_url().to_string()
    }

    /// The API host this client asks (`https://api.hyperliquid.xyz`; a mock exchange's address
    /// in the tests): what reads kept for a later client of the process are kept under.
    pub fn host(&self) -> String {
        self.host_key()
    }

    /// (weight sent to this client's host in the last minute by every client of the process,
    /// the IP address's allowance per minute).
    pub fn ip_weight(&self) -> (u32, u32) {
        (
            ip_weight::used(&self.host_key(), now_ms()),
            ip_weight::CAP_PER_MIN,
        )
    }

    /// What that minute's weight went to: (kind of request, weight, requests), heaviest first.
    pub fn ip_weight_by_kind(&self) -> Vec<(String, u32, u32)> {
        ip_weight::by_kind(&self.host_key(), now_ms())
    }

    async fn post_json(&self, path: &str, body: &Value) -> Result<Value> {
        let url = self.url(path)?;
        self.last_request_ms.fetch_max(now_ms(), Ordering::Relaxed);
        let (host, kind) = (self.host_key(), ip_weight::kind_of(path, body));
        ip_weight::note_kind(&host, kind, ip_weight::weight_of(path, body), now_ms());
        let response = self
            .http
            .post(&url)
            .json(body)
            .send()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|e| Error::Http(e.to_string()))?;
        if status.as_u16() == 429 {
            self.rate_limited_at.fetch_max(now_ms(), Ordering::Relaxed);
            let counter = if path.contains("exchange") {
                &self.exchange_429
            } else {
                &self.info_429
            };
            counter.fetch_add(1, Ordering::Relaxed);
            return Err(Error::RateLimited);
        }
        if !status.is_success() {
            return Err(Error::Http(format!("{status}: {}", truncate(&text, 300))));
        }
        let answer: Value = serde_json::from_str(&text)
            .map_err(|e| Error::Decode(format!("{e}: {}", truncate(&text, 300))))?;
        // a long answer (fills, candles, funding rows) costs more than the request did
        let extra = ip_weight::extra_weight_of(path, body, &answer);
        if extra > 0 {
            ip_weight::note_extra(&host, kind, extra, now_ms());
        }
        Ok(answer)
    }

    /// Public market / account data. `body` is e.g. `{"type": "perpDexs"}`.
    pub async fn info<T: DeserializeOwned>(&self, body: Value) -> Result<T> {
        let value = self.post_json("/info", &body).await?;
        serde_json::from_value(value).map_err(|e| Error::Decode(format!("{}: {e}", body["type"])))
    }

    /// Signs and sends an L1 action with the given (agent) wallet, for the agent's master account.
    pub async fn exchange(
        &self,
        wallet: &Wallet,
        action: &Action,
    ) -> Result<(ExchangeResponse, ExecTiming)> {
        self.exchange_for(wallet, action, None).await
    }

    /// Same, acting for `vault`: a sub-account of the agent's master (or a vault it manages).
    /// The vault address is part of the signed hash, so it can't be swapped in transit.
    pub async fn exchange_for(
        &self,
        wallet: &Wallet,
        action: &Action,
        vault: Option<&Address>,
    ) -> Result<(ExchangeResponse, ExecTiming)> {
        self.exchange_for_expiring(wallet, action, vault, None)
            .await
    }

    /// [`Self::exchange_for`] with an expiry in the exchange's time (see [`sign_action_expiring`]).
    pub async fn exchange_for_expiring(
        &self,
        wallet: &Wallet,
        action: &Action,
        vault: Option<&Address>,
        expires_after: Option<u64>,
    ) -> Result<(ExchangeResponse, ExecTiming)> {
        let nonce = self.next_nonce(&wallet.address());
        let signed =
            sign_action_expiring(wallet, action, vault, nonce, expires_after, self.network)?;
        let sent = Instant::now();
        let raw = self.post_json("/exchange", &signed.body).await?;
        let ack_ms = sent.elapsed().as_secs_f64() * 1000.0;
        Ok((
            parse_exchange_response(raw)?,
            ExecTiming {
                sign_us: signed.sign_us,
                ack_ms,
            },
        ))
    }

    /// Sends an action that was signed elsewhere (a user-signed action from a browser wallet,
    /// or one signed locally through [`crate::signing::UserSignedPayload::sign`]).
    pub async fn post_signed(
        &self,
        action: Value,
        nonce: u64,
        signature: &Signature,
    ) -> Result<Value> {
        let body = json!({ "action": action, "nonce": nonce, "signature": signature, "vaultAddress": null });
        let raw = self.post_json("/exchange", &body).await?;
        if raw["status"] == "ok" {
            Ok(raw)
        } else {
            Err(Error::Exchange(response_error_text(&raw)))
        }
    }

    /// This machine's clock against the exchange's: (`ours - theirs` in ms at the middle of the
    /// round trip, the round trip in ms). Nonces are the local time in milliseconds, and the
    /// exchange refuses one too far from its own clock: a machine whose clock has drifted signs
    /// actions that are refused, or that an expiry window cuts short.
    pub async fn clock_skew(&self) -> Result<(i64, f64)> {
        let (started, sent_ms) = (Instant::now(), now_ms());
        let status: Value = self.info(json!({ "type": "exchangeStatus" })).await?;
        let rtt_ms = started.elapsed().as_secs_f64() * 1000.0;
        let theirs = status["time"]
            .as_u64()
            .ok_or_else(|| Error::Decode("exchangeStatus: no time".into()))?;
        let ours_mid = sent_ms as i64 + (rtt_ms / 2.0) as i64;
        Ok((ours_mid - theirs as i64, rtt_ms))
    }

    /// Measures a round trip to the API (also warms up the TLS connection pool).
    pub async fn ping(&self) -> Result<f64> {
        let started = Instant::now();
        let _: Value = self.info(json!({ "type": "exchangeStatus" })).await?;
        Ok(started.elapsed().as_secs_f64() * 1000.0)
    }
}

fn truncate(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn response_error_text(raw: &Value) -> String {
    match &raw["response"] {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn dec(value: &Value) -> Decimal {
    value
        .as_str()
        .and_then(|s| Decimal::from_str(s).ok())
        .unwrap_or(Decimal::ZERO)
}

/// Parses an `/exchange` response into per-element statuses. A top-level `{"status": "err"}`
/// (bad signature, unknown agent, rate limit, validation failure of the whole batch) becomes
/// [`Error::Exchange`].
pub fn parse_exchange_response(raw: Value) -> Result<ExchangeResponse> {
    if raw["status"] != "ok" {
        return Err(Error::Exchange(response_error_text(&raw)));
    }
    let mut statuses = Vec::new();
    if let Some(items) = raw["response"]["data"]["statuses"].as_array() {
        for item in items {
            let status = if let Some(resting) = item.get("resting") {
                OrderStatus::Resting {
                    oid: resting["oid"].as_u64().unwrap_or(0),
                }
            } else if let Some(filled) = item.get("filled") {
                OrderStatus::Filled {
                    oid: filled["oid"].as_u64().unwrap_or(0),
                    total_sz: dec(&filled["totalSz"]),
                    avg_px: dec(&filled["avgPx"]),
                }
            } else if let Some(error) = item.get("error") {
                OrderStatus::Error(error.as_str().unwrap_or("unknown error").to_string())
            } else if item == "success" {
                OrderStatus::Success
            } else {
                OrderStatus::Other(item.clone())
            };
            statuses.push(status);
        }
    }
    Ok(ExchangeResponse { statuses, raw })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actions::{CancelWire, OrderWire, Tif};
    use crate::builder::BuilderConfig;

    #[test]
    fn nonces_are_strictly_increasing() {
        let source = NonceSource::default();
        let mut last = 0;
        for _ in 0..10_000 {
            let n = source.next();
            assert!(n > last);
            last = n;
        }
        assert!(last >= now_ms());
    }

    #[test]
    fn clients_of_one_signer_share_its_nonces() {
        let signer = Address([0x5a; 20]);
        let other = Address([0x5b; 20]);
        let (a, b) = (
            HlClient::new(Network::Testnet).unwrap(),
            HlClient::new(Network::Mainnet).unwrap(),
        );
        let threads: Vec<_> = [a, b]
            .into_iter()
            .map(|client| {
                std::thread::spawn(move || {
                    (0..5_000)
                        .map(|_| client.next_nonce(&signer))
                        .collect::<Vec<u64>>()
                })
            })
            .collect();
        let mut all: Vec<u64> = threads
            .into_iter()
            .flat_map(|t| t.join().unwrap())
            .collect();
        let drawn = all.len();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), drawn, "a nonce was handed out twice");
        // a source of its own for another key, and one source for this key whoever asks
        let highest = *all.last().unwrap();
        assert!(nonces_for(&signer).next() > highest);
        assert!(Arc::ptr_eq(&nonces_for(&signer), &nonces_for(&signer)));
        assert!(!Arc::ptr_eq(&nonces_for(&signer), &nonces_for(&other)));
    }

    #[test]
    fn requests_go_to_the_networks_allow_listed_host() {
        let client = HlClient::new(Network::Testnet).unwrap();
        assert_eq!(
            client.url("/info").unwrap(),
            "https://api.hyperliquid-testnet.xyz/info"
        );
        assert_eq!(
            HlClient::new(Network::Mainnet)
                .unwrap()
                .url("/exchange")
                .unwrap(),
            "https://api.hyperliquid.xyz/exchange"
        );
    }

    #[test]
    #[cfg(feature = "test-endpoints")]
    fn test_endpoint_client_talks_to_loopback_only() {
        let client =
            HlClient::with_test_endpoint(Network::Testnet, "http://127.0.0.1:61234/").unwrap();
        assert_eq!(
            client.url("/exchange").unwrap(),
            "http://127.0.0.1:61234/exchange"
        );
        assert_eq!(
            client.network(),
            Network::Testnet,
            "signing stays the network's"
        );
        for base in [
            "https://api.hyperliquid.xyz",
            "http://example.com:80",
            "http://localhost:61234",
        ] {
            assert!(
                HlClient::with_test_endpoint(Network::Mainnet, base).is_err(),
                "{base}"
            );
        }
    }

    #[test]
    fn parses_order_statuses() {
        let raw = json!({"status":"ok","response":{"type":"order","data":{"statuses":[
            {"resting":{"oid":77738308}},
            {"filled":{"totalSz":"0.02","avgPx":"1891.4","oid":77747314}},
            {"error":"Post only order would have immediately matched, bbo was 141.64@141.65."}
        ]}}});
        let parsed = parse_exchange_response(raw).unwrap();
        assert_eq!(parsed.statuses[0], OrderStatus::Resting { oid: 77738308 });
        assert_eq!(
            parsed.statuses[1],
            OrderStatus::Filled {
                oid: 77747314,
                total_sz: "0.02".parse().unwrap(),
                avg_px: "1891.4".parse().unwrap()
            }
        );
        assert!(matches!(&parsed.statuses[2], OrderStatus::Error(e) if e.contains("Post only")));
    }

    #[test]
    fn parses_cancel_and_top_level_errors() {
        let raw = json!({"status":"ok","response":{"type":"cancel","data":{"statuses":["success",
            {"error":"Order was never placed, already canceled, or filled."}]}}});
        let parsed = parse_exchange_response(raw).unwrap();
        assert_eq!(parsed.statuses[0], OrderStatus::Success);
        assert!(matches!(&parsed.statuses[1], OrderStatus::Error(_)));

        let err = parse_exchange_response(
            json!({"status":"err","response":"User or API Wallet 0xabc does not exist."}),
        );
        assert!(matches!(err, Err(Error::Exchange(msg)) if msg.contains("0xabc")));
    }

    #[test]
    fn signed_body_has_the_documented_shape() {
        let wallet = Wallet::random();
        let order = OrderWire::limit(
            3,
            false,
            "10".parse().unwrap(),
            "2".parse().unwrap(),
            Tif::Alo,
            true,
            None,
        );
        let action = BuilderConfig::new(
            Address::from_hex("0x00000000000000000000000000000000000000b1").unwrap(),
        )
        .order_action(vec![order], crate::builder::FeeTier::Standard)
        .unwrap();
        let signed = sign_action(&wallet, &action, None, 1234, Network::Testnet).unwrap();
        assert_eq!(signed.body["nonce"], 1234);
        assert_eq!(signed.body["action"]["type"], "order");
        assert_eq!(signed.body["action"]["orders"][0]["r"], true);
        assert!(signed.body["vaultAddress"].is_null());
        assert_eq!(signed.body["signature"]["r"].as_str().unwrap().len(), 66);
        let v = signed.body["signature"]["v"].as_u64().unwrap();
        assert!(v == 27 || v == 28);

        let cancel = Action::Cancel {
            cancels: vec![CancelWire { a: 3, o: 9 }],
        };
        let signed = sign_action(&wallet, &cancel, None, 1235, Network::Testnet).unwrap();
        assert_eq!(signed.body["action"]["cancels"][0]["o"], 9);
    }

    /// An expiry is signed (it changes the hash, so the signature recovers to the signer only with
    /// it) and sent as `expiresAfter` next to the nonce; without one the key is not in the body.
    #[test]
    fn an_expiry_is_signed_and_sent_next_to_the_nonce() {
        use crate::signing::{action_hash, l1_signing_digest, recover_signer};
        let wallet = Wallet::from_hex(crate::signing::tests::TEST_KEY).unwrap();
        let action = Action::Cancel {
            cancels: vec![CancelWire { a: 3, o: 9 }],
        };
        let plain = sign_action(&wallet, &action, None, 77, Network::Mainnet).unwrap();
        assert!(plain.body.get("expiresAfter").is_none(), "{}", plain.body);
        let expiring = sign_action_expiring(
            &wallet,
            &action,
            None,
            77,
            Some(1_700_000_030_000),
            Network::Mainnet,
        )
        .unwrap();
        assert_eq!(expiring.body["expiresAfter"], 1_700_000_030_000u64);
        assert_eq!(expiring.body["nonce"], 77);
        assert_ne!(plain.body["signature"], expiring.body["signature"]);
        let digest = |expires| {
            l1_signing_digest(
                &action_hash(&action, None, 77, expires).unwrap(),
                Network::Mainnet,
            )
        };
        let part = |key: &str| -> [u8; 32] {
            let hex = expiring.body["signature"][key].as_str().unwrap();
            hex::decode(hex.trim_start_matches("0x"))
                .unwrap()
                .try_into()
                .unwrap()
        };
        let signature = crate::signing::Signature {
            r: part("r"),
            s: part("s"),
            v: expiring.body["signature"]["v"].as_u64().unwrap() as u8,
        };
        assert_eq!(
            recover_signer(&digest(Some(1_700_000_030_000)), &signature).unwrap(),
            wallet.address()
        );
        assert_ne!(
            recover_signer(&digest(None), &signature).unwrap(),
            wallet.address(),
            "the signature holds the expiry"
        );
    }

    /// The signer is the last gate: an order whose price or size reads as zero is not signed.
    #[test]
    fn an_order_with_a_zero_price_or_size_is_not_signed() {
        let wallet = Wallet::from_hex(crate::signing::tests::TEST_KEY).unwrap();
        let place = |px: Decimal, sz: Decimal| Action::Order {
            orders: vec![OrderWire::limit(1, true, px, sz, Tif::Gtc, false, None)],
            grouping: crate::actions::Grouping::Na,
            builder: None,
        };
        let one = Decimal::ONE;
        let nan = crate::px::from_f64(f64::NAN);
        assert!(sign_action(&wallet, &place(one, one), None, 1, Network::Testnet).is_ok());
        for (what, action) in [
            ("a NaN price", place(nan, one)),
            ("a zero price", place(Decimal::ZERO, one)),
            ("a zero size", place(one, Decimal::ZERO)),
        ] {
            match sign_action(&wallet, &action, None, 1, Network::Testnet) {
                Err(Error::Invalid(why)) => {
                    assert!(why.starts_with("order not signed: the "), "{what}: {why}")
                }
                other => panic!("{what}: {other:?}"),
            }
        }
    }

    /// The keep-warm clock: a client that has sent nothing is not "idle", one that has is, from
    /// its last request on.
    #[test]
    fn a_client_knows_how_long_it_has_been_idle() {
        let client = HlClient::new(Network::Testnet).unwrap();
        assert_eq!(client.idle_ms(now_ms()), None);
        client.last_request_ms.store(1_000, Ordering::Relaxed);
        assert_eq!(client.idle_ms(31_000), Some(30_000));
        assert_eq!(client.idle_ms(500), Some(0), "a clock that stepped back");
    }

    /// `prefer_ipv4` is a switch of the process: off unless set.
    #[test]
    fn ipv4_only_is_off_unless_asked_for() {
        if std::env::var("KERF_PREFER_IPV4").is_err() {
            assert!(!prefers_ipv4());
            set_prefer_ipv4(true);
            assert!(prefers_ipv4());
            assert!(
                HlClient::new(Network::Mainnet).is_ok(),
                "an IPv4-bound client builds"
            );
            set_prefer_ipv4(false);
            assert!(!prefers_ipv4());
        }
    }

    /// An action for a sub-account or a vault is bound to that address by the signature itself:
    /// the vault is part of the signed hash, so the same order signed for the master, for the
    /// sub-account and for another sub-account gives three different hashes and signatures, and
    /// the body names the vault that was signed. An order of a sub-account cannot be replayed on
    /// the master or on a sibling by changing `vaultAddress` in transit.
    #[test]
    fn a_sub_account_action_is_bound_to_its_vault() {
        use crate::signing::action_hash;
        let wallet = Wallet::random();
        let action = Action::Cancel {
            cancels: vec![CancelWire { a: 3, o: 9 }],
        };
        let sub = Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap();
        let sibling = Address::from_hex("0x00000000000000000000000000000000000000a2").unwrap();
        let hash = |vault: Option<&Address>| action_hash(&action, vault, 77, None).unwrap();
        assert_ne!(hash(None), hash(Some(&sub)), "master against sub-account");
        assert_ne!(hash(Some(&sub)), hash(Some(&sibling)), "sibling vaults");
        assert_eq!(hash(Some(&sub)), hash(Some(&sub)));

        let sign = |vault: Option<&Address>| {
            sign_action(&wallet, &action, vault, 77, Network::Mainnet).unwrap()
        };
        let (master, for_sub, for_sibling) = (sign(None), sign(Some(&sub)), sign(Some(&sibling)));
        assert!(master.body["vaultAddress"].is_null());
        assert_eq!(for_sub.body["vaultAddress"], sub.to_hex());
        assert_eq!(for_sibling.body["vaultAddress"], sibling.to_hex());
        let rs = |signed: &SignedAction| {
            (
                signed.body["signature"]["r"].clone(),
                signed.body["signature"]["s"].clone(),
            )
        };
        assert_ne!(rs(&master), rs(&for_sub));
        assert_ne!(rs(&for_sub), rs(&for_sibling));
        // the same vault, another network: not interchangeable either
        let testnet = sign_action(&wallet, &action, Some(&sub), 77, Network::Testnet).unwrap();
        assert_ne!(rs(&for_sub), rs(&testnet));
    }

    /// Hyperliquid's table of REST weights ("Rate limits and user limits" of its documentation):
    /// what the meter charges the moment a request leaves.
    #[test]
    fn the_meter_charges_what_hyperliquid_s_table_says() {
        use ip_weight::weight_of;
        let info = |kind: &str| weight_of("/info", &json!({ "type": kind, "user": "0x00" }));
        for light in [
            "l2Book",
            "allMids",
            "clearinghouseState",
            "orderStatus",
            "spotClearinghouseState",
            "exchangeStatus",
        ] {
            assert_eq!(info(light), 2, "{light}");
        }
        assert_eq!(info("userRole"), 60);
        for other in [
            "frontendOpenOrders",
            "openOrders",
            "userRateLimit",
            "userFillsByTime",
            "userFills",
            "metaAndAssetCtxs",
            "spotMetaAndAssetCtxs",
            "perpDexs",
            "candleSnapshot",
            "userFees",
            "maxBuilderFee",
            "userAbstraction",
            "userFunding",
            "fundingHistory",
            "extraAgents",
            "subAccounts",
            "referral",
            "historicalOrders",
        ] {
            assert_eq!(info(other), 20, "{other}");
        }
        // an action: 1, and one more for every 40 of its batch
        let batch = |key: &str, n: usize| {
            let mut action = json!({ "type": "x" });
            action[key] = Value::Array(vec![json!({}); n]);
            weight_of("/exchange", &json!({ "action": action, "nonce": 1 }))
        };
        for (n, weight) in [
            (0, 1),
            (1, 1),
            (39, 1),
            (40, 2),
            (79, 2),
            (80, 3),
            (400, 11),
        ] {
            for key in ["orders", "cancels", "modifies"] {
                assert_eq!(batch(key, n), weight, "{key} x {n}");
            }
        }
        // an action without a batch (leverage, scheduleCancel, a transfer) is 1
        assert_eq!(
            weight_of(
                "/exchange",
                &json!({ "action": { "type": "updateLeverage" } })
            ),
            1
        );
    }

    /// What the answer adds: one for every 20 rows of the reads that return rows, one for every
    /// 60 candles; nothing for the other reads, whatever their length, and nothing for an action.
    #[test]
    fn a_long_answer_costs_more_than_its_request() {
        use ip_weight::extra_weight_of;
        let rows = |n: usize| Value::Array(vec![json!({}); n]);
        let extra =
            |kind: &str, n: usize| extra_weight_of("/info", &json!({ "type": kind }), &rows(n));
        for kind in [
            "userFillsByTime",
            "userFills",
            "recentTrades",
            "historicalOrders",
            "fundingHistory",
            "userFunding",
            "nonUserFundingUpdates",
            "twapHistory",
            "userTwapSliceFills",
            "userTwapSliceFillsByTime",
            "delegatorHistory",
            "delegatorRewards",
            "validatorStats",
        ] {
            assert_eq!(extra(kind, 0), 0, "{kind}");
            assert_eq!(extra(kind, 19), 0, "{kind}");
            assert_eq!(extra(kind, 20), 1, "{kind}");
            assert_eq!(extra(kind, 2_000), 100, "{kind}: a full page");
        }
        assert_eq!(extra("candleSnapshot", 59), 0);
        assert_eq!(extra("candleSnapshot", 60), 1);
        assert_eq!(extra("candleSnapshot", 5_000), 83);
        for kind in [
            "frontendOpenOrders",
            "clearinghouseState",
            "l2Book",
            "metaAndAssetCtxs",
            "userRole",
        ] {
            assert_eq!(extra(kind, 500), 0, "{kind}");
        }
        assert_eq!(
            extra_weight_of(
                "/info",
                &json!({ "type": "userFills" }),
                &json!({ "error": "x" })
            ),
            0,
            "an answer that is no list"
        );
        assert_eq!(
            extra_weight_of(
                "/exchange",
                &json!({ "action": { "type": "order" } }),
                &rows(100)
            ),
            0
        );
    }

    /// What the minute's weight went to: by kind of request, the heaviest first; what an answer
    /// added counts for its request's kind; a kind is gone with its last sample.
    #[test]
    fn the_meter_says_what_the_weight_went_to() {
        use ip_weight::{by_kind, kind_of, note, note_extra, note_kind, used, OTHER};
        let info = |kind: &str| json!({ "type": kind, "user": "0x00" });
        assert_eq!(
            kind_of("/info", &info("metaAndAssetCtxs")),
            "metaAndAssetCtxs"
        );
        assert_eq!(
            kind_of(
                "/exchange",
                &json!({ "action": { "type": "batchModify" }, "nonce": 1 })
            ),
            "batchModify"
        );
        assert_eq!(kind_of("/info", &json!({})), OTHER);
        assert_eq!(kind_of("/exchange", &json!({ "action": {} })), OTHER);

        let host = format!("https://kinds-test-{}", crate::random_hex(6));
        let t0 = 7_000_000;
        assert!(by_kind(&host, t0).is_empty());
        for dex in 0..11 {
            note_kind(&host, "metaAndAssetCtxs", 20, t0 + dex);
        }
        note_kind(&host, "userRole", 60, t0 + 20);
        note_kind(&host, "userRole", 60, t0 + 21);
        note_kind(&host, "userFillsByTime", 20, t0 + 30);
        note_extra(&host, "userFillsByTime", 4, t0 + 31); // 80 fills in its answer
        note(&host, 1, t0 + 40);
        let row = |kind: &str, weight: u32, requests: u32| (kind.to_string(), weight, requests);
        assert_eq!(
            by_kind(&host, t0 + 100),
            vec![
                row("metaAndAssetCtxs", 220, 11),
                row("userRole", 120, 2),
                row("userFillsByTime", 24, 1),
                row(OTHER, 1, 1),
            ]
        );
        assert_eq!(used(&host, t0 + 100), 365, "the kinds add up to the meter");
        // the eleven leave a minute after they were sent, one by one
        assert_eq!(by_kind(&host, t0 + 60_005)[0], row("userRole", 120, 2));
        assert_eq!(
            by_kind(&host, t0 + 60_005)[1],
            row("metaAndAssetCtxs", 100, 5)
        );
        // the request has left and what its answer added a millisecond later has not: weight of
        // its kind, and no request
        assert_eq!(
            by_kind(&host, t0 + 60_030),
            vec![row("userFillsByTime", 4, 0), row(OTHER, 1, 1)]
        );
        assert_eq!(by_kind(&host, t0 + 60_040), Vec::new());
        assert_eq!(used(&host, t0 + 60_040), 0);
    }

    /// The allowance is a sliding minute: a request counts for exactly 60 s from the moment it
    /// left and not a millisecond longer, and a steady reader never adds up past its own minute.
    #[test]
    fn a_request_leaves_the_meter_exactly_a_minute_after_it_was_sent() {
        use ip_weight::{note, used};
        let host = format!("https://meter-test-{}", crate::random_hex(6));
        let t0 = 5_000_000;
        note(&host, 20, t0);
        note(&host, 2, t0 + 1_000);
        note(&host, 220, t0 + 30_000);
        assert_eq!(used(&host, t0 + 30_000), 242);
        assert_eq!(used(&host, t0 + 59_999), 242, "a millisecond before");
        assert_eq!(used(&host, t0 + 60_000), 222, "the first is a minute old");
        assert_eq!(used(&host, t0 + 60_999), 222);
        assert_eq!(used(&host, t0 + 61_000), 220);
        assert_eq!(used(&host, t0 + 89_999), 220);
        assert_eq!(used(&host, t0 + 90_000), 0, "nothing lingers");
        // 4 every 5 s is 48 a minute, however long the desk runs
        let steady = format!("https://meter-test-{}", crate::random_hex(6));
        for k in 0..600u64 {
            note(&steady, 4, t0 + k * 5_000);
            assert!(used(&steady, t0 + k * 5_000) <= 48, "tick {k}");
        }
        assert_eq!(used(&steady, t0 + 599 * 5_000), 48);
        assert_eq!(used("https://never-asked.example", t0), 0);
    }
}

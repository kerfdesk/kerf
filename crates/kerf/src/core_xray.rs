// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! X-Ray in the desk: the scanner of [`hl_engines::xray`] fed with the prints the core follows
//! (and those of a few scan markets), its reads sent one at a time through the desk's own client
//! to Hyperliquid, its view pushed to the browsers (`{"t": "xray"}`) and its settings kept per
//! network in `kerf-xray.json`.
//!
//! Only the desk on screen scans: desks in the background share the same IP and its budget, so
//! a muted core neither reads nor follows scan markets. Any HTTP 429 the desk meets on its own
//! requests stops the scanner for a minute.

use super::*;
use hl_engines::xray::{
    ReadError, WatchEntry, WatchKind, Xray, XrayConfig, XrayRequest, XrayStatus,
};

pub const XRAY_FILE: &str = "kerf-xray.json";
pub const XRAY_SCHEMA: u32 = 1;
/// The view goes to the browsers at most this often.
const PUSH_EVERY_MS: u64 = 500;
const ROWS_SENT: usize = 120;
const WHALES_SENT: usize = 40;
/// After a 429 on any of the desk's own requests the scanner waits this long.
pub const YIELD_AFTER_429_MS: u64 = 60_000;
/// A read is given up after this long.
const READ_TIMEOUT: Duration = Duration::from_secs(8);

pub(super) struct XrayDesk {
    pub(super) xray: Xray,
    dir: Option<std::path::PathBuf>,
    network: Network,
    last_push_ms: u64,
    /// the settings file could not be read (and was set aside)
    note: Option<String>,
    /// the last desk-wide 429 the scanner yielded for
    yielded_for: u64,
}

impl XrayDesk {
    /// Kept in memory only (tests, a desk without a config folder).
    pub(super) fn in_memory(network: Network) -> Self {
        XrayDesk {
            xray: Xray::new(XrayConfig::default()),
            dir: None,
            network,
            last_push_ms: 0,
            note: None,
            yielded_for: 0,
        }
    }

    /// The network's saved settings from `<dir>/kerf-xray.json`.
    pub(super) fn open(dir: std::path::PathBuf, network: Network) -> Self {
        let (all, note) = load_all(&dir);
        let config = all
            .get(network.as_str())
            .cloned()
            .and_then(|c| c.checked().ok())
            .unwrap_or_default();
        XrayDesk {
            xray: Xray::new(config),
            dir: Some(dir),
            network,
            last_push_ms: 0,
            note,
            yielded_for: 0,
        }
    }

    fn save(&self) -> Result<(), String> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        let (mut all, _) = load_all(dir);
        all.insert(self.network.to_string(), self.xray.config().clone());
        crate::schema::write_json(&dir.join(XRAY_FILE), XRAY_SCHEMA, &all)
            .map_err(|e| format!("could not save the X-Ray settings: {e}"))
    }
}

fn load_all(dir: &std::path::Path) -> (HashMap<String, XrayConfig>, Option<String>) {
    use crate::schema::{read_json, Loaded};
    match read_json::<HashMap<String, XrayConfig>>(&dir.join(XRAY_FILE), XRAY_SCHEMA, |_, d| Ok(d))
    {
        Loaded::Missing => (HashMap::new(), None),
        Loaded::Read(all) => (all, None),
        Loaded::SetAside(why) => (HashMap::new(), Some(why)),
    }
}

/// A watched wallet or vault to add (`remove` takes it off the list).
#[derive(Debug, Clone, Deserialize)]
pub struct XrayWatchParams {
    pub address: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub kind: Option<WatchKind>,
    #[serde(default)]
    pub remove: bool,
}

impl Core {
    /// The scan markets whose prints are followed for X-Ray (none for a desk in the background,
    /// a desk without market data, or with X-Ray off).
    pub(super) fn xray_scan_markets(&self) -> Vec<String> {
        if self.ui_muted || self.offline || !self.xray.xray.enabled() {
            return Vec::new();
        }
        self.xray
            .xray
            .config()
            .scan_markets
            .iter()
            .filter(|m| self.universe.get(m).is_some_and(|market| !market.is_spot()))
            .cloned()
            .collect()
    }

    /// Prints of the followed markets.
    pub(super) fn xray_trades(&mut self, trades: &[hl_core::ws::Trade], now: u64) {
        self.xray.xray.on_trades(trades, now);
    }

    /// Once a tick: due reads queued, the next read sent if the budget allows, the view pushed.
    pub(super) fn xray_tick(&mut self, now: u64) {
        if self.ui_muted || self.offline {
            return;
        }
        let desk = &mut self.xray;
        let limited = self.client.last_rate_limited_ms();
        if limited > desk.yielded_for {
            desk.yielded_for = limited;
            desk.xray.yield_until(limited + YIELD_AFTER_429_MS);
        }
        // the trading budget comes first
        if self.limiter.is_backing_off(now) {
            desk.xray.yield_until(now + 1_000);
        }
        desk.xray.on_tick(now);
        if let Some(request) = desk.xray.next_request(now) {
            let (client, tx) = (self.client.clone(), self.tx.clone());
            tokio::spawn(async move {
                let body = request.body();
                let ask = || tokio::time::timeout(READ_TIMEOUT, client.info::<Value>(body.clone()));
                let mut first = ask().await;
                // A request that never went out (a kept-alive connection the server had closed)
                // is sent once more: a read can be repeated, and its weight is booked at 20, more
                // than Hyperliquid charges for two.
                if matches!(&first, Ok(Err(hl_core::Error::Http(e))) if e.contains("sending request"))
                {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    first = ask().await;
                }
                let answer = match first {
                    Ok(Ok(raw)) => Ok(raw),
                    Ok(Err(hl_core::Error::RateLimited)) => Err(ReadError::RateLimited),
                    Ok(Err(error)) => Err(ReadError::Other(error.to_string())),
                    Err(_) => Err(ReadError::Other(format!(
                        "no answer within {} s",
                        READ_TIMEOUT.as_secs()
                    ))),
                };
                let _ = tx.send(CoreMsg::Xray { request, answer });
            });
        }
        self.xray_push(now, false);
    }

    pub(super) fn on_xray_answer(
        &mut self,
        request: XrayRequest,
        answer: Result<Value, ReadError>,
    ) {
        let now = now_ms();
        self.xray.xray.on_answer(request, answer, now);
    }

    /// The view of the selected market: the tape, the liquidation zones, the accounts.
    pub(super) fn xray_view(&mut self, now: u64) -> Value {
        let coin = self.selected.clone();
        let mid = self.mid_of(&coin).unwrap_or(0.0);
        let status: XrayStatus = self.xray.xray.status(now);
        let names = |address: &Address| desks_short(&address.to_hex());
        let rows: Vec<Value> = self
            .xray
            .xray
            .rows(ROWS_SENT)
            .map(|row| {
                let mut value = json!(row);
                value["intent_label"] = json!(row.intent.map(|i| i.label()));
                value["name"] = json!(row.coin.clone());
                value["taker_short"] = json!(names(&row.taker));
                value["display"] = json!(self.display_name(&row.coin));
                value
            })
            .collect();
        json!({
            "t": "xray",
            "coin": coin,
            "mid": (mid > 0.0).then_some(mid),
            "rows": rows,
            "magnets": self.xray.xray.magnets(&coin, mid, now),
            "whales": self.xray.xray.whales(&coin, WHALES_SENT),
            "status": status,
            "config": self.xray.xray.config(),
            "scan_markets": self.xray_scan_markets(),
            "note": self.xray.note,
            "network": self.network,
        })
    }

    /// Pushes the view when it changed (at most every [`PUSH_EVERY_MS`]), or now when `force`.
    pub(super) fn xray_push(&mut self, now: u64, force: bool) {
        if !self.page_attached() {
            return;
        }
        if !force && now.saturating_sub(self.xray.last_push_ms) < PUSH_EVERY_MS {
            return;
        }
        if !self.xray.xray.take_dirty()
            && !force
            && now.saturating_sub(self.xray.last_push_ms) < 5_000
        {
            return;
        }
        self.xray.last_push_ms = now;
        let view = self.xray_view(now);
        self.push(view);
    }

    /// `POST /api/xray/config`: the scanner's settings (the watch list is kept as it is unless
    /// the body has one).
    pub(super) fn xray_configure(&mut self, config: XrayConfig) -> Result<Value, String> {
        let config = config.checked()?;
        let now = now_ms();
        self.xray.xray.configure(config, now);
        self.xray.save()?;
        self.resync_subscriptions();
        self.xray_push(now, true);
        Ok(json!({ "config": self.xray.xray.config() }))
    }

    /// `POST /api/xray/watch`: adds (or removes) a watched wallet or vault.
    pub(super) fn xray_watch(&mut self, params: XrayWatchParams) -> Result<Value, String> {
        let address = Address::from_hex(&params.address).map_err(|e| e.to_string())?;
        let mut config = self.xray.xray.config().clone();
        let now = now_ms();
        if params.remove {
            let before = config.watch.len();
            config.watch.retain(|w| w.address != address);
            if config.watch.len() == before {
                return Err(format!("{address} is not on the watch list"));
            }
        } else {
            let kind = params.kind.unwrap_or(WatchKind::Whale);
            match config.watch.iter_mut().find(|w| w.address == address) {
                Some(entry) => {
                    entry.label = params.label.clone();
                    entry.kind = kind;
                }
                None => config.watch.push(WatchEntry {
                    address,
                    label: params.label.clone(),
                    kind,
                    added_ms: now,
                    alert_next: false,
                }),
            }
        }
        self.xray_configure(config)
    }
}

fn desks_short(address: &str) -> String {
    crate::desks::short(address)
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::ws::Trade;
    use hl_engines::xray::{CHECK_WEIGHT, MAX_BUDGET_PER_MIN};

    fn trade(coin: &str, buy: bool, px: &str, sz: &str, taker: Address, maker: Address) -> Trade {
        Trade {
            coin: coin.into(),
            side: if buy { "B" } else { "A" }.into(),
            px: px.parse().unwrap(),
            sz: sz.parse().unwrap(),
            time: 1,
            tid: 1,
            users: Some(if buy { [taker, maker] } else { [maker, taker] }),
        }
    }

    fn messages(ui: &mut tokio::sync::broadcast::Receiver<Arc<str>>, kind: &str) -> Vec<Value> {
        let mut found = Vec::new();
        while let Ok(text) = ui.try_recv() {
            let value: Value = serde_json::from_str(&text).unwrap();
            if value["t"] == kind {
                found.push(value);
            }
        }
        found
    }

    /// The desk shows a large print of the selected market with its taker, and keeps the
    /// settings it was given.
    #[test]
    fn large_prints_reach_the_xray_view() {
        let (mut core, _rx, mut ui) = offline_core(4);
        let coin = core.universe.markets[0].coin.clone();
        core.on_api(ApiRequest::Select { coin: coin.clone() })
            .unwrap();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 100.0, 3)));
        core.xray.xray.follow([coin.clone()], 0);
        let whale = Address([7u8; 20]);
        let maker = Address([9u8; 20]);
        core.on_ws(WsEvent::Trades(vec![trade(
            &coin, true, "100", "2000", whale, maker,
        )]));
        core.xray_push(now_ms(), true);
        let view = messages(&mut ui, "xray").pop().expect("an xray message");
        assert_eq!(view["coin"], json!(coin));
        let row = &view["rows"][0];
        assert_eq!(row["taker"], json!(whale.to_hex()));
        assert_eq!(row["usd"], json!(200_000.0));
        assert!(row["intent"].is_null(), "unknown account: not labelled");
        assert_eq!(view["status"]["weight_per_read"], json!(CHECK_WEIGHT));
        assert!(view["status"]["budget_per_min"].as_u64().unwrap() <= MAX_BUDGET_PER_MIN as u64);
        // settings within limits are taken; a budget over the ceiling is refused
        let mut config = core.xray.xray.config().clone();
        config.budget_per_min = 500;
        let error = core
            .on_api(ApiRequest::XrayConfig(config.clone()))
            .unwrap_err();
        assert!(error.contains("1,200"), "{error}");
        config.budget_per_min = 180;
        config.min_print_usd = 50_000.0;
        core.on_api(ApiRequest::XrayConfig(config)).unwrap();
        assert_eq!(core.xray.xray.config().budget_per_min, 180);
        let added = core
            .on_api(ApiRequest::XrayWatch(XrayWatchParams {
                address: whale.to_hex(),
                label: "Desk whale".into(),
                kind: None,
                remove: false,
            }))
            .unwrap();
        assert_eq!(added["config"]["watch"][0]["label"], "Desk whale");
        let error = core
            .on_api(ApiRequest::XrayWatch(XrayWatchParams {
                address: "0x1234".into(),
                label: String::new(),
                kind: None,
                remove: false,
            }))
            .unwrap_err();
        assert!(error.contains("address"), "{error}");
        core.on_api(ApiRequest::XrayWatch(XrayWatchParams {
            address: whale.to_hex(),
            label: String::new(),
            kind: None,
            remove: true,
        }))
        .unwrap();
        assert!(core.xray.xray.config().watch.is_empty());
    }

    /// The settings are kept per network in `kerf-xray.json` and read back at the next start.
    #[test]
    fn settings_survive_a_restart() {
        let dir = std::env::temp_dir().join(format!("kerf-xray-{}", hl_core::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut desk = XrayDesk::open(dir.clone(), Network::Mainnet);
        let mut config = desk.xray.config().clone();
        config.min_print_usd = 25_000.0;
        config.watch.push(WatchEntry {
            address: Address([3u8; 20]),
            label: "HLP".into(),
            kind: WatchKind::Vault,
            added_ms: 1,
            alert_next: false,
        });
        desk.xray.configure(config, 0);
        desk.save().unwrap();
        let file: Value =
            serde_json::from_slice(&std::fs::read(dir.join(XRAY_FILE)).unwrap()).unwrap();
        assert_eq!(file["schema_version"], XRAY_SCHEMA);
        let again = XrayDesk::open(dir.clone(), Network::Mainnet);
        assert_eq!(again.xray.config().min_print_usd, 25_000.0);
        assert_eq!(again.xray.config().watch[0].kind, WatchKind::Vault);
        // the other network has its own
        let testnet = XrayDesk::open(dir.clone(), Network::Testnet);
        assert_eq!(testnet.xray.config(), &XrayConfig::default());
        // a file from a newer KERF is set aside, the desk starts with the defaults
        std::fs::write(
            dir.join(XRAY_FILE),
            br#"{"schema_version": 99, "data": {}}"#,
        )
        .unwrap();
        let newer = XrayDesk::open(dir.clone(), Network::Mainnet);
        assert!(newer.note.is_some());
        assert_eq!(newer.xray.config(), &XrayConfig::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}

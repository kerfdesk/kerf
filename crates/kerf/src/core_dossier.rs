// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The dossier of one account, read when the user clicks a wallet or a vault in X-Ray: every
//! open perp position on every dex (size, entry, unrealized P&L, where it would be liquidated and
//! how far that is), the account's fills of the last day, and what X-Ray itself saw it do.
//!
//! The reads come out of X-Ray's own request budget, up to its hard ceiling of
//! [`hl_engines::xray::MAX_BUDGET_PER_MIN`] weight a minute: the positions first (weight 2 a
//! dex), then the fills (20, plus 1 for every 20 fills answered - the room for a full answer is
//! reserved before the read and what was not needed is given back). While a dossier waits for
//! room the scanner stands back. A dossier is kept for a minute, so a second click costs nothing.

use super::*;
use hl_engines::xray::{parse_clearinghouse, Profile, ReadError};

/// A dossier this fresh is answered from memory.
const DOSSIER_TTL_MS: u64 = 60_000;
const DOSSIERS_KEPT: usize = 32;
/// Asks working at once; one more waits for the first to finish.
const DOSSIERS_AT_ONCE: usize = 4;
/// `clearinghouseState` of one dex.
const POSITIONS_WEIGHT: u32 = 2;
/// `userFillsByTime`: its base weight, and the most a full answer adds (2,000 fills, 1 per 20).
const FILLS_WEIGHT: u32 = 20;
const FILLS_EXTRA_MAX: u32 = 100;
const FILLS_WINDOW_MS: u64 = 24 * 3_600_000;
const FILLS_SENT: usize = 60;
const SEEN_SENT: usize = 20;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
/// An ask nobody finished (the desk lost its connection) is dropped after this long.
const ASK_TIMEOUT_MS: u64 = 90_000;

#[derive(Debug, Clone, Deserialize)]
pub struct DossierParams {
    pub address: String,
    /// read again even when a fresh dossier is kept
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AlertNextParams {
    pub address: String,
    pub on: bool,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// waiting for room in the request budget
    Waiting,
    InFlight,
    Done,
    Failed,
}

/// What came back of one dossier read.
#[derive(Debug)]
pub enum DossierPart {
    Positions(Vec<(String, Result<Value, ReadError>)>),
    Fills(Result<Value, ReadError>),
}

#[derive(Debug, Clone)]
struct Kept {
    address: Address,
    asked_ms: u64,
    positions: Stage,
    fills: Stage,
    profiles: Vec<Profile>,
    fills_rows: Vec<Value>,
    fills_more: bool,
    fills_error: Option<String>,
    errors: Vec<String>,
    fetched_ms: u64,
    weight: u32,
    retry_ms: Option<u64>,
}

impl Kept {
    fn new(address: Address, now: u64) -> Self {
        Kept {
            address,
            asked_ms: now,
            positions: Stage::Waiting,
            fills: Stage::Waiting,
            profiles: Vec::new(),
            fills_rows: Vec::new(),
            fills_more: false,
            fills_error: None,
            errors: Vec::new(),
            fetched_ms: 0,
            weight: 0,
            retry_ms: None,
        }
    }

    fn working(&self) -> bool {
        matches!(self.positions, Stage::Waiting | Stage::InFlight)
            || matches!(self.fills, Stage::Waiting | Stage::InFlight)
    }
}

#[derive(Default)]
pub(super) struct DossierDesk {
    /// newest ask last
    kept: Vec<Kept>,
}

impl DossierDesk {
    fn get(&mut self, address: &Address) -> Option<&mut Kept> {
        self.kept.iter_mut().find(|k| k.address == *address)
    }
}

fn num(value: &Value) -> Option<f64> {
    match value {
        Value::String(s) => s.parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

/// How far the mark has to move to reach the liquidation price, in percent of the mark:
/// negative below the mark (a long's), positive above it (a short's).
pub(super) fn liq_distance_pct(mark: f64, liquidation: f64) -> Option<f64> {
    (mark > 0.0 && liquidation > 0.0).then(|| (liquidation - mark) / mark * 100.0)
}

impl Core {
    /// The dexs a dossier reads: the validator dex and every HIP-3 dex with a live market.
    fn dossier_dexs(&self) -> Vec<String> {
        let mut dexs = vec![String::new()];
        for dex in self.universe.live_dexs() {
            if !dex.is_empty() && !dexs.contains(&dex) {
                dexs.push(dex);
            }
        }
        dexs
    }

    /// `POST /api/xray/dossier`: the dossier when it is kept and fresh, else it is read.
    pub(super) fn dossier_ask(&mut self, params: &DossierParams) -> Result<Value, String> {
        let address = Address::from_hex(&params.address).map_err(|e| e.to_string())?;
        if self.offline {
            return Err("the desk has no connection to Hyperliquid: nothing can be read".into());
        }
        let now = now_ms();
        let fresh = self.dossiers.get(&address).is_some_and(|kept| {
            kept.working()
                || (kept.positions == Stage::Done
                    && now.saturating_sub(kept.fetched_ms) < DOSSIER_TTL_MS
                    && !params.refresh)
        });
        if !fresh {
            let working = self.dossiers.kept.iter().filter(|k| k.working()).count();
            if working >= DOSSIERS_AT_ONCE {
                return Err(format!(
                    "{DOSSIERS_AT_ONCE} dossiers are being read already: this one in a moment"
                ));
            }
            // what was read before stays on screen while the new read runs
            let previous = self
                .dossiers
                .kept
                .iter()
                .position(|k| k.address == address)
                .map(|at| self.dossiers.kept.remove(at));
            let mut kept = Kept::new(address, now);
            if let Some(previous) = previous {
                kept.profiles = previous.profiles;
                kept.fills_rows = previous.fills_rows;
                kept.fills_more = previous.fills_more;
                kept.fetched_ms = previous.fetched_ms;
            }
            self.dossiers.kept.push(kept);
            if self.dossiers.kept.len() > DOSSIERS_KEPT {
                if let Some(at) = self.dossiers.kept.iter().position(|k| !k.working()) {
                    self.dossiers.kept.remove(at);
                }
            }
            self.dossier_tick(now);
        }
        Ok(self.dossier_view(&address, now))
    }

    /// Once a tick: the asks waiting for room send their reads when the budget has it.
    pub(super) fn dossier_tick(&mut self, now: u64) {
        if self.dossiers.kept.is_empty() {
            return;
        }
        let dexs = self.dossier_dexs();
        let mut waiting = false;
        for at in 0..self.dossiers.kept.len() {
            let (address, positions, fills, asked_ms) = {
                let k = &self.dossiers.kept[at];
                (k.address, k.positions, k.fills, k.asked_ms)
            };
            if now.saturating_sub(asked_ms) > ASK_TIMEOUT_MS {
                let k = &mut self.dossiers.kept[at];
                for stage in [&mut k.positions, &mut k.fills] {
                    if matches!(*stage, Stage::Waiting | Stage::InFlight) {
                        *stage = Stage::Failed;
                    }
                }
                if k.errors.is_empty() {
                    k.errors.push("no answer from Hyperliquid".into());
                }
                k.retry_ms = None;
                self.dossier_push(&address, now);
                continue;
            }
            if positions == Stage::Waiting {
                let weight = POSITIONS_WEIGHT * dexs.len() as u32;
                match self.xray.xray.reserve(now, weight) {
                    Ok(()) => {
                        let k = &mut self.dossiers.kept[at];
                        k.positions = Stage::InFlight;
                        k.weight += weight;
                        k.retry_ms = None;
                        self.dossier_read_positions(address, dexs.clone());
                    }
                    Err(wait) => {
                        self.dossiers.kept[at].retry_ms = Some(wait);
                        waiting = true;
                    }
                }
                continue;
            }
            if fills == Stage::Waiting && positions != Stage::InFlight {
                let weight = FILLS_WEIGHT + FILLS_EXTRA_MAX;
                match self.xray.xray.reserve(now, weight) {
                    Ok(()) => {
                        let k = &mut self.dossiers.kept[at];
                        k.fills = Stage::InFlight;
                        k.weight += weight;
                        k.retry_ms = None;
                        self.dossier_read_fills(address, now);
                    }
                    Err(wait) => {
                        self.dossiers.kept[at].retry_ms = Some(wait);
                        waiting = true;
                    }
                }
            }
        }
        // the scanner stands back while a click waits for room
        if waiting {
            self.xray.xray.yield_until(now + 2_000);
        }
    }

    fn dossier_read_positions(&self, address: Address, dexs: Vec<String>) {
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let mut reads = tokio::task::JoinSet::new();
            for dex in dexs {
                let client = client.clone();
                reads.spawn(async move {
                    let body = if dex.is_empty() {
                        json!({ "type": "clearinghouseState", "user": address })
                    } else {
                        json!({ "type": "clearinghouseState", "user": address, "dex": dex })
                    };
                    let answer = read_info(&client, body).await;
                    (dex, answer)
                });
            }
            let mut parts = Vec::new();
            while let Some(done) = reads.join_next().await {
                if let Ok(part) = done {
                    parts.push(part);
                }
            }
            let _ = tx.send(CoreMsg::Dossier {
                address,
                part: DossierPart::Positions(parts),
            });
        });
    }

    fn dossier_read_fills(&self, address: Address, now: u64) {
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let body = json!({
                "type": "userFillsByTime",
                "user": address,
                "startTime": now.saturating_sub(FILLS_WINDOW_MS),
                "aggregateByTime": true,
            });
            let answer = read_info(&client, body).await;
            let _ = tx.send(CoreMsg::Dossier {
                address,
                part: DossierPart::Fills(answer),
            });
        });
    }

    /// A dossier read came back.
    pub(super) fn on_dossier_part(&mut self, address: Address, part: DossierPart) {
        let now = now_ms();
        let mut limited = false;
        let mut refund = 0;
        {
            let Some(kept) = self.dossiers.get(&address) else {
                return;
            };
            match part {
                DossierPart::Positions(parts) => {
                    let mut profiles = Vec::new();
                    let mut errors = Vec::new();
                    for (dex, answer) in parts {
                        let name = if dex.is_empty() { "main" } else { dex.as_str() };
                        match answer {
                            Ok(raw) => match parse_clearinghouse(address, &dex, &raw, now) {
                                Some(profile) => profiles.push(profile),
                                None => errors.push(format!("{name}: unreadable answer")),
                            },
                            Err(ReadError::RateLimited) => {
                                limited = true;
                                errors.push(format!("{name}: Hyperliquid answered 429"));
                            }
                            Err(ReadError::Other(error)) => errors.push(format!("{name}: {error}")),
                        }
                    }
                    // the main dex is the dossier: without it there is none
                    let main = profiles.iter().any(|p| p.dex.is_empty());
                    kept.errors = errors;
                    if main {
                        profiles.sort_by(|a, b| a.dex.cmp(&b.dex));
                        kept.profiles = profiles;
                        kept.fetched_ms = now;
                        kept.positions = Stage::Done;
                    } else {
                        kept.positions = Stage::Failed;
                        // nothing to put the fills next to
                        if kept.fills == Stage::Waiting {
                            kept.fills = Stage::Failed;
                            kept.fills_error = Some("the positions could not be read".into());
                        }
                    }
                }
                DossierPart::Fills(answer) => match answer {
                    Ok(raw) => {
                        let all = raw.as_array().cloned().unwrap_or_default();
                        // booked for a full answer: what this one did not weigh goes back
                        let extra = (all.len() as u32).div_ceil(20).min(FILLS_EXTRA_MAX);
                        refund = FILLS_EXTRA_MAX - extra;
                        kept.weight = kept.weight.saturating_sub(refund);
                        kept.fills_more = all.len() > FILLS_SENT;
                        // the exchange answers oldest first
                        kept.fills_rows = all.into_iter().rev().take(FILLS_SENT).collect();
                        kept.fills_error = None;
                        kept.fills = Stage::Done;
                    }
                    Err(error) => {
                        refund = FILLS_EXTRA_MAX;
                        kept.weight = kept.weight.saturating_sub(refund);
                        kept.fills = Stage::Failed;
                        kept.fills_error = Some(match error {
                            ReadError::RateLimited => {
                                limited = true;
                                "Hyperliquid answered 429".into()
                            }
                            ReadError::Other(error) => error,
                        });
                    }
                },
            }
        }
        if refund > 0 {
            self.xray.xray.refund(refund);
        }
        if limited {
            self.xray.xray.rate_limited(now);
        }
        self.dossier_tick(now);
        self.dossier_push(&address, now);
    }

    fn dossier_push(&mut self, address: &Address, now: u64) {
        let mut view = self.dossier_view(address, now);
        view["t"] = json!("dossier");
        self.push(view);
    }

    /// The answer of the route and the body of the `dossier` push.
    fn dossier_view(&self, address: &Address, now: u64) -> Value {
        let Some(kept) = self.dossiers.kept.iter().find(|k| k.address == *address) else {
            return json!({ "address": address, "state": "none", "retry_ms": null, "dossier": null });
        };
        let has_positions = kept.fetched_ms > 0;
        let state = match kept.positions {
            Stage::Done => "ready",
            Stage::Failed => "failed",
            Stage::InFlight => "loading",
            Stage::Waiting => "waiting",
        };
        let watch = self
            .xray
            .xray
            .config()
            .watch
            .iter()
            .find(|w| w.address == *address);
        let vault = self.xray.xray.vault_of(address);
        let mut positions: Vec<Value> = Vec::new();
        let (mut long_usd, mut short_usd, mut upnl, mut account_value) = (0.0, 0.0, 0.0, 0.0);
        let mut nearest: Option<(f64, String)> = None;
        for profile in &kept.profiles {
            account_value += profile.account_value;
            for p in &profile.positions {
                let value = p.position_value.abs();
                let mark = self
                    .mid_of(&p.coin)
                    .or_else(|| (p.szi != 0.0).then(|| value / p.szi.abs()));
                let distance = match (mark, p.liquidation_px) {
                    (Some(mark), Some(liq)) => liq_distance_pct(mark, liq),
                    _ => None,
                };
                if let Some(d) = distance {
                    if nearest
                        .as_ref()
                        .is_none_or(|(best, _)| d.abs() < best.abs())
                    {
                        nearest = Some((d, p.coin.clone()));
                    }
                }
                if p.szi > 0.0 {
                    long_usd += value;
                } else {
                    short_usd += value;
                }
                upnl += p.unrealized_pnl;
                positions.push(json!({
                    "coin": p.coin,
                    "name": self.display_name(&p.coin),
                    "dex": profile.dex,
                    "side": if p.szi > 0.0 { "long" } else { "short" },
                    "szi": p.szi,
                    "entry_px": p.entry_px,
                    "mark_px": mark,
                    "value_usd": value,
                    "unrealized_pnl": p.unrealized_pnl,
                    "leverage": p.leverage,
                    "cross": p.cross,
                    "liquidation_px": p.liquidation_px,
                    "liq_distance_pct": distance,
                }));
            }
        }
        positions.sort_by(|a, b| {
            let usd = |v: &Value| v["value_usd"].as_f64().unwrap_or(0.0);
            usd(b).total_cmp(&usd(a))
        });
        let fills: Vec<Value> = kept
            .fills_rows
            .iter()
            .filter_map(|f| {
                let coin = f["coin"].as_str()?;
                let (px, sz) = (num(&f["px"])?, num(&f["sz"])?);
                Some(json!({
                    "t_ms": f["time"].as_u64().unwrap_or(0),
                    "coin": coin,
                    "name": self.display_name(coin),
                    "side": if f["side"] == "B" { "buy" } else { "sell" },
                    "dir": f["dir"].as_str().unwrap_or(""),
                    "px": px,
                    "sz": sz,
                    "usd": px * sz,
                    "closed_pnl": num(&f["closedPnl"]),
                    "fee": num(&f["fee"]),
                    "taker": f["crossed"].as_bool(),
                }))
            })
            .collect();
        let seen: Vec<Value> = self
            .xray
            .xray
            .rows_of(address, SEEN_SENT)
            .into_iter()
            .map(|row| {
                json!({
                    "t_ms": row.t_ms,
                    "coin": row.coin,
                    "name": self.display_name(&row.coin),
                    "side": if (row.taker == *address) == row.buy { "buy" } else { "sell" },
                    "as": if row.taker == *address { "taker" } else { "maker" },
                    "px": row.px,
                    "usd": if row.taker == *address { row.usd } else { row.maker_usd },
                    "intent_label": row.intent.filter(|_| row.taker == *address).map(|i| i.label()),
                    "confirmed": row.confirmed,
                })
            })
            .collect();
        let fills_state = match kept.fills {
            Stage::Done => "ready",
            Stage::Failed => "failed",
            Stage::InFlight => "loading",
            Stage::Waiting => "waiting",
        };
        let dossier = has_positions.then(|| {
            json!({
                "address": address,
                "short": crate::desks::short(&address.to_hex()),
                "label": self.xray.xray.label_of(address),
                "kind": if watch.is_some_and(|w| w.kind == hl_engines::xray::WatchKind::Vault) {
                    "vault"
                } else if vault.is_some() {
                    "vault_member"
                } else {
                    "wallet"
                },
                "vault": vault,
                "watched": watch.is_some(),
                "alert_next": watch.is_some_and(|w| w.alert_next),
                "fetched_ms": kept.fetched_ms,
                "age_ms": now.saturating_sub(kept.fetched_ms),
                "account_value": account_value,
                "positions": positions,
                "totals": {
                    "long_usd": long_usd,
                    "short_usd": short_usd,
                    "net_usd": long_usd - short_usd,
                    "unrealized_pnl": upnl,
                    "positions": kept.profiles.iter().map(|p| p.positions.len()).sum::<usize>(),
                },
                "nearest_liq": nearest.map(|(distance, coin)| json!({
                    "coin": coin,
                    "name": self.display_name(&coin),
                    "distance_pct": distance,
                })),
                "dexs": kept.profiles.iter().map(|p| p.dex.clone()).collect::<Vec<_>>(),
                "fills": {
                    "state": fills_state,
                    "error": kept.fills_error,
                    "rows": fills,
                    "more": kept.fills_more,
                    "window_h": FILLS_WINDOW_MS / 3_600_000,
                },
                "seen": seen,
                "errors": kept.errors,
                "weight": kept.weight,
            })
        });
        json!({
            "address": address,
            "state": state,
            "retry_ms": kept.retry_ms,
            "dossier": dossier,
            "errors": kept.errors,
            "budget": {
                "per_min": hl_engines::xray::MAX_BUDGET_PER_MIN,
                "ttl_ms": DOSSIER_TTL_MS,
            },
        })
    }

    /// `POST /api/xray/alert-next`: one alert on the account's next print on a followed market.
    /// The account joins the watch list if it is not on it.
    pub(super) fn xray_alert_next(&mut self, params: &AlertNextParams) -> Result<Value, String> {
        let address = Address::from_hex(&params.address).map_err(|e| e.to_string())?;
        let mut config = self.xray.xray.config().clone();
        match config.watch.iter_mut().find(|w| w.address == address) {
            Some(entry) => entry.alert_next = params.on,
            None if params.on => config.watch.push(hl_engines::xray::WatchEntry {
                address,
                label: params.label.clone(),
                kind: hl_engines::xray::WatchKind::Whale,
                added_ms: now_ms(),
                alert_next: true,
            }),
            None => return Err(format!("{address} is not on the watch list")),
        }
        self.xray_configure(config)?;
        Ok(
            json!({ "address": address, "alert_next": params.on, "config": self.xray.xray.config() }),
        )
    }

    /// Prints of the followed markets: a watched account with its alert armed is announced once.
    pub(super) fn xray_alert_prints(&mut self, trades: &[hl_core::ws::Trade]) {
        if !self.xray.xray.config().watch.iter().any(|w| w.alert_next) {
            return;
        }
        let mut fired: Vec<(Address, String, String)> = Vec::new();
        for trade in trades {
            let Some(users) = trade.users else {
                continue;
            };
            let buy = trade.side == "B";
            // users are [buyer, seller]; the aggressor is the buyer of a "B" print
            for (place, user) in users.iter().enumerate() {
                let armed = self
                    .xray
                    .xray
                    .config()
                    .watch
                    .iter()
                    .any(|w| w.alert_next && w.address == *user);
                if !armed || fired.iter().any(|(a, _, _)| a == user) {
                    continue;
                }
                let bought = place == 0;
                let taker = bought == buy;
                let usd = to_f64(trade.px) * to_f64(trade.sz);
                let label = self
                    .xray
                    .xray
                    .label_of(user)
                    .filter(|l| !l.is_empty())
                    .map(|l| format!(" ({l})"))
                    .unwrap_or_default();
                let text = format!(
                    "{}{label} just traded: {} {} {} @ {} (${usd:.0}) as {}",
                    crate::desks::short(&user.to_hex()),
                    if bought { "BUY" } else { "SELL" },
                    px::wire(trade.sz),
                    self.display_name(&trade.coin),
                    px::wire(trade.px),
                    if taker { "taker" } else { "maker" },
                );
                fired.push((*user, trade.coin.clone(), text));
            }
        }
        if fired.is_empty() {
            return;
        }
        let mut config = self.xray.xray.config().clone();
        for (address, coin, text) in fired {
            for entry in config.watch.iter_mut().filter(|w| w.address == address) {
                entry.alert_next = false;
            }
            self.log_exec(
                "xray",
                "xray",
                &coin,
                text.clone(),
                "alert".into(),
                true,
                Timing::default(),
            );
            self.alert_with_sound(AlertLevel::Info, &coin, text, Some("signal"));
        }
        // one alert each: the flags go, on file too
        if let Err(error) = self.xray_configure(config) {
            tracing::warn!("X-Ray: {error}");
        }
    }
}

async fn read_info(client: &HlClient, body: Value) -> Result<Value, ReadError> {
    match tokio::time::timeout(READ_TIMEOUT, client.info::<Value>(body)).await {
        Ok(Ok(raw)) => Ok(raw),
        Ok(Err(hl_core::Error::RateLimited)) => Err(ReadError::RateLimited),
        Ok(Err(error)) => Err(ReadError::Other(error.to_string())),
        Err(_) => Err(ReadError::Other(format!(
            "no answer within {} s",
            READ_TIMEOUT.as_secs()
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_distance_to_a_liquidation_is_signed_from_the_mark() {
        // a long liquidated 10 % below
        assert!((liq_distance_pct(100.0, 90.0).unwrap() + 10.0).abs() < 1e-9);
        // a short liquidated 25 % above
        assert!((liq_distance_pct(40.0, 50.0).unwrap() - 25.0).abs() < 1e-9);
        assert_eq!(liq_distance_pct(0.0, 50.0), None);
        assert_eq!(liq_distance_pct(40.0, 0.0), None);
    }
}

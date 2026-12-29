// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The core's side of the conditional entries: orders that go out when the price crosses a level
//! (`hl_engines::breakout`).
//!
//! An entry is local. Nothing of it rests on the exchange before the cross, so a desk that is not
//! running cannot open a position with nobody there to protect it. What it watches is the price
//! Hyperliquid's own triggers follow: the mark of a perp, from the market's context stream. A
//! spot pair has no mark, so its book mid is watched.
//!
//! Waiting entries are kept in the standing store under [`SECTION`]. The file is written before an
//! entry is reported armed and again, with the fact that it fired, before its order is handed to
//! the exchange: a restart never arms an entry that has already sent its order. An entry read
//! back at a start waits for its first live price; if the level was crossed while the desk was
//! away it is dropped as missed, never fired late.
//!
//! Each entry trades under an engine id of its own, like every task: its fills find the entry and
//! its exchange stop by the id in the client order id.
//!
//! An entry in exchange trigger mode is the exception to "nothing rests": its stop-entry trigger
//! rests on Hyperliquid from the moment it is armed and fires there, also while KERF is closed.
//! The exchange stop is attached by KERF on the fills, so only while KERF runs. The trigger's id
//! is saved before it is sent; after a restart the entry follows that trigger under its old
//! client id (`entry_holding`), and a re-sync that finds it gone says so.

use super::*;
use hl_engines::breakout::{
    BreakoutEntry, Cross, EntryConfig, EntryStyle, SavedEntry, TriggerMode, DEFAULT_CAP_BPS,
    DEFAULT_REST_MS,
};

/// What the browser and the API answer say about an exchange trigger.
pub(super) const EXCHANGE_TRIGGER_NOTICE: &str = "the trigger rests on Hyperliquid and fires there even while KERF is closed; the exchange stop is attached by KERF when it fills, so only while KERF runs";
use hl_engines::position_protector::ProtectMode;

/// The entries' section of the standing store.
pub(super) const SECTION: &str = "entries";
/// Entries waiting or working at once.
const MAX_ENTRIES: usize = 16;
/// The dead man's switch counts as fired this long after its deadline (see `Core::dms_tick`).
const DMS_GRACE_MS: u64 = 2_000;
/// The core ticks every 50 ms: no tick for this long means the desk was not running (the machine
/// slept, the process was suspended) or the clock was changed.
const WAKE_GAP_MS: u64 = 5_000;
/// After such a gap no reading counts for this long: what the socket hands over first may have
/// waited in a buffer since before the gap.
const WAKE_SETTLE_MS: u64 = 2_000;

#[derive(Debug, Clone, Deserialize)]
pub struct EntryParams {
    pub coin: String,
    pub is_buy: bool,
    /// The price that has to be crossed.
    pub level: f64,
    /// `up` or `down`; left out, a buy enters on a cross up and a sell on a cross down.
    #[serde(default)]
    pub cross: Option<Cross>,
    /// Size in USD notional (converted at the level)...
    #[serde(default)]
    pub usd: Option<f64>,
    /// ...or in contracts / shares...
    #[serde(default)]
    pub size: Option<f64>,
    /// ...or from a dollar risk: the largest size whose loss at the exchange stop, fees
    /// included, stays within it.
    #[serde(default)]
    pub risk_usd: Option<f64>,
    /// `ioc` (default) or `limit`.
    #[serde(default)]
    pub style: EntryStyle,
    /// `local` (default: KERF watches the level) or `exchange` (a stop-entry trigger rests on
    /// Hyperliquid; perps only, `ioc` style only).
    #[serde(default)]
    pub trigger: TriggerMode,
    /// How far beyond the level the order may fill, in bps (default 20).
    #[serde(default)]
    pub cap_bps: Option<f64>,
    /// `limit`: seconds the remainder rests after the cross (default 60).
    #[serde(default)]
    pub rest_s: Option<f64>,
    /// Seconds from now after which a waiting entry is dropped (none: it waits until canceled).
    #[serde(default)]
    pub expires_in_s: Option<f64>,
    /// An exchange-side stop-loss (and take-profit) armed on what the entry fills.
    #[serde(default)]
    pub exchange_stop: Option<BracketConfig>,
    /// Auto-BE or a trailing stop for the position, attached once the exchange stop rests: it
    /// moves that stop (the same settings `/api/positions/protect` takes).
    #[serde(default)]
    pub protect: Option<ProtectConfig>,
}

/// The conditional entries of a desk.
pub(super) struct EntryDesk {
    pub(super) map: BTreeMap<u32, BreakoutEntry>,
    /// the standing store was read (once per core, as soon as the markets are known)
    restored: bool,
    /// a failed save was reported and no save has worked since
    save_failed: bool,
    /// the confirmation rule of new entries: readings in a row, and the time they must span
    pub(super) confirm: (u32, u64),
    /// the last core tick, and when the desk came back from a gap in its ticks
    last_tick_ms: Option<u64>,
    woke_ms: Option<u64>,
    /// how long readings do not count after such a gap
    pub(super) settle_ms: u64,
    /// entries whose Auto-BE / trailing settings were handed to the position (or given up on)
    protect_done: HashSet<u32>,
}

impl Default for EntryDesk {
    fn default() -> Self {
        EntryDesk {
            map: BTreeMap::new(),
            restored: false,
            save_failed: false,
            confirm: (
                hl_engines::breakout::CONFIRM_READINGS,
                hl_engines::breakout::CONFIRM_MS,
            ),
            last_tick_ms: None,
            woke_ms: None,
            settle_ms: WAKE_SETTLE_MS,
            protect_done: HashSet::new(),
        }
    }
}

/// "the mark price" / "the book mid": what an entry on this kind of market watches.
fn trigger_name(spot: bool) -> &'static str {
    if spot {
        "book mid"
    } else {
        "mark price"
    }
}

impl Core {
    /// The price an entry on `coin` is compared with, when it is live: the exchange mark of a
    /// perp, the book mid of a spot pair.
    fn entry_trigger(&self, coin: &str, now: u64) -> Result<f64, String> {
        // the last price may have waited in a buffer through the pause: it cannot say which side
        // of the level the market is on
        if self.entries_settling(now) {
            return Err("the desk has just come back from a pause (sleep, suspend or a clock change): retry in a moment, once prices are fresh".into());
        }
        self.require_fresh(coin, now)?;
        let market = self
            .universe
            .get(coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        let price = if market.is_spot() {
            self.books.get(coin).and_then(|book| book.mid())
        } else {
            // the stream's own reading: the mark the market was discovered with may be minutes old
            self.ctxs
                .get(coin)
                .filter(|_| {
                    self.ctx_rx
                        .get(coin)
                        .is_some_and(|at| now.saturating_sub(*at) <= FRESH_CTX_MS)
                })
                .map(|ctx| ctx.mark_px)
        };
        price
            .filter(|px| px.is_finite() && *px > 0.0)
            .ok_or_else(|| {
                format!(
                    "no live {} for {} yet - select the market and retry in a moment",
                    trigger_name(market.is_spot()),
                    self.display_name(coin)
                )
            })
    }

    /// The taker fee: what the way in can cost, and what the stop's way out does (an order that
    /// takes carries no builder code).
    fn entry_fee(&self, coin: &str) -> f64 {
        self.universe.get(coin).map_or(0.0, |m| m.fees.taker)
    }

    /// The entry `params` describe, checked against the market as it is now, with the trigger
    /// price it was checked at. Nothing is reserved.
    fn entry_plan(
        &self,
        params: &EntryParams,
        now: u64,
    ) -> Result<(EntryConfig, MarketSpec, f64), String> {
        let spec = self
            .market_spec(&params.coin)
            .ok_or_else(|| format!("unknown market {}", params.coin))?;
        if spec.spot && params.exchange_stop.is_some() {
            hl_engines::refuse_spot(&spec, "an exchange stop")?;
        }
        let price = self.entry_trigger(&params.coin, now)?;
        if self.reduce_only.contains(&params.coin) {
            return Err("HIP-3 Guard has this market in reduce-only mode".into());
        }
        if !params.level.is_finite() || params.level <= 0.0 {
            return Err("enter a trigger level above zero".into());
        }
        // On the grid, so the capped limit (rounded toward the level) never ends up on the wrong
        // side of it.
        let level = px::round_px(px::from_f64(params.level), spec.grid(), px::Round::Nearest);
        let cross = params.cross.unwrap_or(Cross::natural(params.is_buy));
        let mut cfg = EntryConfig::new(
            params.coin.clone(),
            params.is_buy,
            cross,
            level,
            Decimal::ZERO,
        );
        cfg.style = params.style;
        cfg.trigger = params.trigger;
        cfg.cap_bps = params.cap_bps.unwrap_or(DEFAULT_CAP_BPS);
        cfg.rest_ms = match params.rest_s {
            Some(seconds) if seconds.is_finite() && seconds > 0.0 => {
                (seconds * 1_000.0).round() as u64
            }
            Some(_) => return Err("the resting time must be a number of seconds".into()),
            None => DEFAULT_REST_MS,
        };
        cfg.expires_ms = match params.expires_in_s {
            Some(seconds) if seconds.is_finite() && seconds >= 1.0 => {
                Some(now.saturating_add((seconds * 1_000.0).round() as u64))
            }
            Some(_) => return Err("the expiry must be at least one second from now".into()),
            None => None,
        };
        cfg.bracket = params.exchange_stop.clone();
        if let Some(protect) = &params.protect {
            // The protector moves the position's exchange stop; without one it would place a
            // stop of its own next to nothing the entry knows about.
            let stop = params
                .exchange_stop
                .as_ref()
                .and_then(|b| b.stop_for(params.is_buy, to_f64(level)));
            if stop.is_none() {
                return Err(
                    "Auto-BE / trailing moves the entry's exchange stop: attach a stop-loss to use it"
                        .into(),
                );
            }
            protect.validate()?;
        }
        cfg.protect = params.protect.as_ref().cloned();
        let fee = self.entry_fee(&params.coin);
        (cfg.fee_entry, cfg.fee_exit) = (fee, fee);
        (cfg.confirm_readings, cfg.confirm_ms) = self.entries.confirm;
        cfg.total_sz = match (params.risk_usd, params.size, params.usd) {
            (Some(risk), _, _) => {
                cfg.risk_usd = Some(risk);
                cfg.size_for_risk(&spec, risk, Some(price))?
            }
            (None, Some(size), _) if size > 0.0 && size.is_finite() => {
                px::round_sz(px::from_f64(size), spec.sz_decimals)
            }
            (None, _, Some(usd)) if usd > 0.0 && usd.is_finite() => {
                hl_engines::size_for_usd(usd, to_f64(level), spec.sz_decimals)
            }
            _ => return Err("enter a size".into()),
        };
        cfg.validate(&spec, price, now)?;
        // Spot has no short: a sell needs its tokens now. The gate checks again at the cross.
        if spec.spot && !params.is_buy {
            if let Some(free) = self.spot_free(&params.coin, None) {
                let free = px::round_sz(free, spec.sz_decimals);
                if cfg.total_sz > free {
                    let base = self
                        .universe
                        .get(&params.coin)
                        .map(|m| m.base.clone())
                        .unwrap_or_default();
                    return Err(format!(
                        "{}: {} {base} free and this entry sells {} - there is no short on spot",
                        self.display_name(&params.coin),
                        px::wire(free),
                        px::wire(cfg.total_sz)
                    ));
                }
            }
        }
        Ok((cfg, spec, price))
    }

    /// What an entry with these settings would be, without arming it.
    pub(super) fn entry_preview(&self, params: &EntryParams, now: u64) -> Result<Value, String> {
        let (cfg, spec, price) = self.entry_plan(params, now)?;
        Ok(self.entry_numbers(&cfg, &spec, price))
    }

    fn entry_numbers(&self, cfg: &EntryConfig, spec: &MarketSpec, price: f64) -> Value {
        let limit = cfg.limit_px(spec);
        let level = to_f64(cfg.level);
        let loss = cfg
            .worst_unit_loss(spec, Some(price))
            .map(|unit| unit * to_f64(cfg.total_sz));
        json!({
            "coin": cfg.coin,
            "is_buy": cfg.is_buy,
            "cross": cfg.cross,
            "level": px::wire(cfg.level.normalize()),
            "limit_px": format!("{:.*}", px::px_decimals_at(limit, spec.grid()) as usize, limit),
            "size": px::wire(cfg.total_sz),
            "notional_usd": to_f64(cfg.total_sz) * level,
            "price": price,
            "trigger": trigger_name(spec.spot),
            "distance_pct": (level - price) / price * 100.0,
            "loss_at_stop_usd": loss,
            "risk_usd": cfg.risk_usd,
            "confirm_readings": cfg.confirm_readings,
            "confirm_ms": cfg.confirm_ms,
            "natural": cfg.cross == Cross::natural(cfg.is_buy),
            "trigger_mode": cfg.trigger,
            "notice": (cfg.trigger == TriggerMode::Exchange).then_some(EXCHANGE_TRIGGER_NOTICE),
        })
    }

    pub(super) fn entry_start(&mut self, params: &EntryParams, now: u64) -> Result<Value, String> {
        // never before what an earlier session left has been read: the save below would replace it
        self.restore_entries(now);
        self.entries_watch_clock(now);
        let (cfg, spec, price) = self.entry_plan(params, now)?;
        // it trades at its level, whether it was sized in dollars, in coins or from a risk
        let usd = crate::worth::order_usd(
            to_f64(cfg.total_sz),
            Some(to_f64(cfg.level)),
            Written::market(params.is_buy, None),
        );
        self.tilt_entry(&params.coin, usd, now)?;
        if self.entries_open() >= MAX_ENTRIES {
            return Err(format!(
                "at most {MAX_ENTRIES} entries can wait at once - cancel one first"
            ));
        }
        let numbers = self.entry_numbers(&cfg, &spec, price);
        let id = self.next_engine_id;
        let entry = BreakoutEntry::new(id, cfg, spec.clone(), price, now)?;
        self.entries.map.insert(id, entry);
        // On disk before the user is told it is armed: an entry that would not survive a restart
        // is not armed at all.
        if let Err(error) = self.save_entries() {
            self.entries.map.remove(&id);
            let _ = self.save_entries();
            return Err(format!(
                "the entry could not be saved ({error}): it would be lost on a restart, so it was not armed"
            ));
        }
        self.next_engine_id += 1;
        if let Some(stop) = params.exchange_stop.clone() {
            self.brackets
                .insert(id, Bracket::new(id, spec, params.is_buy, stop));
        }
        self.entry_after(id, Vec::new(), now);
        // an exchange trigger goes out at once, on the reading it was checked against
        if params.trigger == TriggerMode::Exchange {
            self.entry_sync(id, now);
            let commands = self
                .entries
                .map
                .get_mut(&id)
                .map(|e| e.on_price(price, now))
                .unwrap_or_default();
            self.entry_after(id, commands, now);
        }
        self.resync_subscriptions();
        let mut answer = numbers;
        answer["id"] = json!(id);
        Ok(answer)
    }

    pub(super) fn entry_cancel(&mut self, id: u32, now: u64) -> Result<Value, String> {
        let entry = self.entries.map.get_mut(&id).ok_or("no such entry")?;
        if entry.is_terminal() {
            return Err("this entry is already finished".into());
        }
        let commands = entry.cancel("canceled by the user", true, now);
        self.entry_after(id, commands, now);
        Ok(json!({ "id": id }))
    }

    /// A waiting entry's line dragged on the chart: its level moves, and with Max Risk its size
    /// follows so the loss at the stop stays within the same dollars.
    pub(super) fn entry_move(&mut self, id: u32, level: f64, now: u64) -> Result<Value, String> {
        self.entries_watch_clock(now);
        let entry = self.entries.map.get(&id).ok_or("no such entry")?;
        if !entry.is_waiting() {
            return Err("only a waiting entry can be moved".into());
        }
        let coin = entry.coin().to_string();
        let spec = self
            .market_spec(&coin)
            .ok_or_else(|| format!("unknown market {coin}"))?;
        if !level.is_finite() || level <= 0.0 {
            return Err("enter a trigger level above zero".into());
        }
        let level = px::round_px(px::from_f64(level), spec.grid(), px::Round::Nearest);
        let price = self.entry_trigger(&coin, now)?;
        let moved = EntryConfig {
            level,
            ..entry.config().clone()
        };
        let size = match moved.risk_usd {
            Some(risk) => moved.size_for_risk(&spec, risk, Some(price))?,
            None => moved.total_sz,
        };
        let entry = self.entries.map.get_mut(&id).ok_or("no such entry")?;
        entry.relevel(level, size, price, now)?;
        let (limit, size) = (entry.snapshot().limit_px, px::wire(size));
        self.entry_after(id, Vec::new(), now);
        Ok(
            json!({ "id": id, "level": px::wire(level.normalize()), "limit_px": limit, "size": size }),
        )
    }

    /// Why the entries on `coin` do not count readings right now (stale market data, a lapsed
    /// dead man's switch, an account still being verified, a request budget that is low), and why
    /// a cross would be refused (the HIP-3 Guard holds the market).
    /// Within the settle time after a gap in the core's ticks (see `entries_watch_clock`).
    fn entries_settling(&self, now: u64) -> bool {
        self.entries
            .woke_ms
            .is_some_and(|at| now < at.saturating_add(self.entries.settle_ms))
    }

    fn entry_gates(&self, coin: &str, now: u64) -> (Option<String>, Option<String>) {
        let hold = if self.entries_settling(now) {
            Some("the desk was not running for a while: the price is read afresh".to_string())
        } else if let Some(reason) = self.staleness(coin, now) {
            Some(format!("market data is stale ({reason})"))
        } else if self.dms.armed_until.is_some_and(|until| now > until) {
            Some("the dead man's switch deadline has passed".to_string())
        } else if self.exec_mode == ExecMode::Live && self.account_role == AccountRole::Unknown {
            Some("verifying the account with Hyperliquid".to_string())
        } else if !self.limiter.has_headroom(now) {
            Some(format!(
                "{RATE_GUARD}: the request budget is low or the exchange is pushing back"
            ))
        } else {
            None
        };
        let refusal = if self.reduce_only.contains(coin) {
            Some(format!(
                "HIP-3 Guard has {} in reduce-only mode",
                self.display_name(coin)
            ))
        } else if self.paused.contains(coin) {
            Some(format!(
                "HIP-3 Guard has paused {}",
                self.display_name(coin)
            ))
        } else {
            None
        };
        (hold, refusal)
    }

    /// Tells a waiting entry what holds it right now and the fees in force, before anything that
    /// could make it fire.
    fn entry_sync(&mut self, id: u32, now: u64) {
        let Some(coin) = self
            .entries
            .map
            .get(&id)
            .filter(|e| e.is_waiting() || e.is_armed())
            .map(|e| e.coin().to_string())
        else {
            return;
        };
        let (hold, refusal) = self.entry_gates(&coin, now);
        let fee = self.entry_fee(&coin);
        if let Some(entry) = self.entries.map.get_mut(&id) {
            entry.set_hold(hold);
            entry.set_refusal(refusal);
            entry.set_fees(fee, fee);
        }
    }

    fn entry_ids(&self, coin: Option<&str>, pick: impl Fn(&BreakoutEntry) -> bool) -> Vec<u32> {
        self.entries
            .map
            .iter()
            .filter(|(_, e)| coin.is_none_or(|coin| e.coin() == coin) && pick(e))
            .map(|(id, _)| *id)
            .collect()
    }

    /// Notices a gap in the core's ticks or a clock that went back: from then on, for
    /// `settle_ms`, no reading counts. A price that arrives before the first tick after the gap is
    /// caught too: it is compared with the last tick, not with the last price.
    fn entries_watch_clock(&mut self, now: u64) {
        let Some(last) = self.entries.last_tick_ms else {
            return;
        };
        if now >= last && now - last <= WAKE_GAP_MS {
            return;
        }
        // the gap is measured once, at its end
        self.entries.last_tick_ms = Some(now);
        self.entries.woke_ms = Some(now);
        let waiting = self.entry_ids(None, BreakoutEntry::is_waiting);
        if waiting.is_empty() {
            return;
        }
        let what = if now < last {
            "the clock was set back".to_string()
        } else {
            format!("the desk did not run for {} s", (now - last) / 1_000)
        };
        let text = format!(
            "{what} (sleep, suspend or a clock change): {} waiting entr{} count{} the cross afresh on new readings",
            waiting.len(),
            if waiting.len() == 1 { "y" } else { "ies" },
            if waiting.len() == 1 { "s" } else { "" }
        );
        tracing::warn!("{text}");
        self.log_exec(
            "entry",
            "entry",
            "",
            text,
            "held".into(),
            true,
            Timing::default(),
        );
        for id in waiting {
            self.entry_sync(id, now);
        }
    }

    /// A reading of the trigger price of `coin` for the entries waiting on it.
    fn entries_on_price(&mut self, coin: &str, price: f64, now: u64) {
        self.entries_watch_clock(now);
        for id in self.entry_ids(Some(coin), BreakoutEntry::is_waiting) {
            self.entry_sync(id, now);
            let commands = self
                .entries
                .map
                .get_mut(&id)
                .map(|e| e.on_price(price, now))
                .unwrap_or_default();
            self.entry_after(id, commands, now);
        }
    }

    /// A fresh mark of a perp.
    pub(super) fn entries_on_mark(&mut self, coin: &str, mark: f64, now: u64) {
        if self.entries.map.is_empty() || self.universe.get(coin).is_none_or(|m| m.is_spot()) {
            return;
        }
        self.entries_on_price(coin, mark, now);
    }

    /// A fresh book: the trigger price of a spot pair is its mid.
    pub(super) fn entries_on_book(&mut self, book: &L2Book, now: u64) {
        if self.entries.map.is_empty() || self.universe.get(&book.coin).is_none_or(|m| !m.is_spot())
        {
            return;
        }
        if let Some(mid) = book.mid() {
            self.entries_on_price(&book.coin, mid, now);
        }
    }

    pub(super) fn entries_tick(&mut self, now: u64) {
        self.entries_watch_clock(now);
        self.entries.last_tick_ms = Some(now);
        if self.entries.map.is_empty() {
            return;
        }
        self.entries_attach_protect(now);
        for id in self.entry_ids(None, |e| !e.is_terminal()) {
            self.entry_sync(id, now);
            let commands = self
                .entries
                .map
                .get_mut(&id)
                .map(|e| e.on_tick(now))
                .unwrap_or_default();
            self.entry_after(id, commands, now);
        }
    }

    /// An entry that carries Auto-BE or a trailing stop hands it to its position once its exchange
    /// stop rests, as the positions table would: the protector then moves that one stop instead
    /// of placing another. A position that already has a protector keeps it.
    fn entries_attach_protect(&mut self, now: u64) {
        let due: Vec<u32> = self
            .entries
            .map
            .iter()
            .filter(|(id, e)| {
                e.config().protect.is_some()
                    && !e.filled().is_zero()
                    && !self.entries.protect_done.contains(id)
                    && self.brackets.get(id).is_some_and(|b| b.sl_armed())
            })
            .map(|(id, _)| *id)
            .collect();
        for id in due {
            self.entries.protect_done.insert(id);
            let Some(entry) = self.entries.map.get(&id) else {
                continue;
            };
            let (coin, is_buy) = (entry.coin().to_string(), entry.config().is_buy);
            let Some(cfg) = entry.config().protect.as_ref().cloned() else {
                continue;
            };
            let what = if matches!(cfg.mode, ProtectMode::Trail { .. }) {
                "trailing stop"
            } else {
                "Auto-BE"
            };
            let position = self.position_of(&coin);
            let (text, result) = if position.is_zero() || (position > Decimal::ZERO) != is_buy {
                (
                    format!("{what} not attached: the position on its side is closed already"),
                    "skipped",
                )
            } else if self.protectors.get(&coin).is_some_and(|p| p.is_watching()) {
                (
                    format!("{what} not attached: the position already has a protector, which stays as it is"),
                    "kept",
                )
            } else {
                // the same path as the Protect button: a protector an earlier session left waiting
                // for this market gives way to this one, and the setting is saved at once
                match self.set_protection(&coin, Some(cfg), now) {
                    Ok(_) => (
                        format!(
                            "{what} attached to the position: it moves this entry's exchange stop"
                        ),
                        "attached",
                    ),
                    Err(error) => (
                        format!(
                            "{what} not attached: {error} - the exchange stop stays where it is"
                        ),
                        "refused",
                    ),
                }
            };
            let owner = Owner::Entry(id).label();
            let ok = result != "refused";
            if !ok {
                self.alert(AlertLevel::Critical, &coin, format!("{owner}: {text}"));
            }
            self.log_exec(
                owner,
                "protect",
                &coin,
                text,
                result.into(),
                ok,
                Timing::default(),
            );
        }
    }

    /// After every call into an entry: what changed is saved first, then its events reach the
    /// execution log and the alerts, and only then its commands go out. An order whose fired state
    /// could not be saved is not sent: after a restart the entry would be armed again.
    fn entry_after(&mut self, id: u32, mut commands: Vec<ExecCmd>, now: u64) {
        let Some(entry) = self.entries.map.get_mut(&id) else {
            return;
        };
        if entry.take_dirty() {
            if let Err(error) = self.save_entries() {
                let fires = commands.iter().any(|c| !c.is_cancel());
                if fires {
                    commands.clear();
                    if let Some(entry) = self.entries.map.get_mut(&id) {
                        entry.abort_unsent(&error, now);
                        entry.take_dirty();
                    }
                    let _ = self.save_entries();
                } else if !self.entries.save_failed {
                    self.entries.save_failed = true;
                    self.alert(
                        AlertLevel::Critical,
                        "",
                        format!("conditional entries could not be saved ({error}): they keep working, but a restart would not bring them back"),
                    );
                }
            } else {
                self.entries.save_failed = false;
            }
        }
        let Some(entry) = self.entries.map.get_mut(&id) else {
            return;
        };
        let notes = entry.take_notes();
        let coin = entry.coin().to_string();
        // An entry that ended without ever sending its order leaves no stop behind. One that did
        // send keeps it: a fill that arrives late must still find its stop.
        let unsent = entry.is_terminal() && !entry.has_sent();
        if unsent && self.brackets.get(&id).is_some_and(|b| !b.is_active()) {
            self.brackets.remove(&id);
        }
        let owner = Owner::Entry(id).label();
        for note in notes {
            let ok = !matches!(note.kind, "failed" | "missed" | "interrupted");
            self.log_exec(
                owner.clone(),
                "entry",
                &coin,
                note.text.clone(),
                note.kind.into(),
                ok,
                Timing::default(),
            );
            let level = match note.kind {
                "failed" | "missed" | "interrupted" => Some(AlertLevel::Critical),
                "fired" | "filled" | "unfilled" | "expired" | "rearmed" => Some(AlertLevel::Info),
                _ => None,
            };
            if let Some(level) = level {
                self.alert(level, &coin, format!("{owner}: {}", note.text));
            }
            self.state_dirty = true;
        }
        self.run_cmds(Owner::Entry(id), commands);
    }

    pub(super) fn entry_exec_done(
        &mut self,
        id: u32,
        req_id: u64,
        result: ExecResult,
        timing: Timing,
        now: u64,
    ) {
        let commands = self
            .entries
            .map
            .get_mut(&id)
            .map(|e| e.on_exec_result(req_id, result, timing, now))
            .unwrap_or_default();
        self.entry_after(id, commands, now);
    }

    /// A fill of the order with this engine id, if an entry owns it. Its exchange stop has been
    /// sized by `deliver_fill` already.
    pub(super) fn entry_fill(&mut self, id: u32, fill: &Fill, now: u64) {
        let Some(entry) = self.entries.map.get_mut(&id) else {
            return;
        };
        let commands = entry.on_fill(fill, now);
        self.entry_after(id, commands, now);
    }

    pub(super) fn entry_order_gone(&mut self, id: u32, cloid: Cloid, now: u64) {
        let Some(entry) = self.entries.map.get_mut(&id) else {
            return;
        };
        let commands = entry.on_order_gone(cloid, now);
        self.entry_after(id, commands, now);
    }

    pub(super) fn entry_order_final(&mut self, id: u32, cloid: &Cloid, filled: Decimal, now: u64) {
        let Some(entry) = self.entries.map.get_mut(&id) else {
            return;
        };
        let commands = entry.on_order_final(cloid, filled, now);
        self.entry_after(id, commands, now);
    }

    pub(super) fn entry_order_open(&mut self, id: u32, cloid: &Cloid, now: u64) {
        let Some(entry) = self.entries.map.get_mut(&id) else {
            return;
        };
        let commands = entry.on_order_open(cloid, now);
        self.entry_after(id, commands, now);
    }

    /// CANCEL ALL, FLATTEN ALL, cancel one market: every entry that is not finished stops (a
    /// waiting one is dropped, a resting remainder is canceled). Returns how many.
    pub(super) fn cancel_entries(&mut self, coin: Option<&str>, why: &str, now: u64) -> usize {
        let ids = self.entry_ids(coin, |e| !e.is_terminal());
        for id in &ids {
            let commands = self
                .entries
                .map
                .get_mut(id)
                .map(|e| e.cancel(why, true, now))
                .unwrap_or_default();
            self.entry_after(*id, commands, now);
        }
        ids.len()
    }

    /// The orders table's x on an entry's resting order.
    pub(super) fn cancel_entry_order(&mut self, id: u32, now: u64) -> bool {
        if !self.entries.map.get(&id).is_some_and(|e| e.is_working()) {
            return false;
        }
        self.entry_cancel(id, now).is_ok()
    }

    /// The desk is shutting down: what an entry has resting is pulled. Waiting entries stay as
    /// they are - they are on disk, and the next start arms them again or drops them as missed.
    pub(super) fn entries_shutdown(&mut self, now: u64) {
        for id in self.entry_ids(None, BreakoutEntry::is_working) {
            let commands = self
                .entries
                .map
                .get_mut(&id)
                .map(|e| e.cancel("KERF shut down: the resting order was pulled", false, now))
                .unwrap_or_default();
            self.entry_after(id, commands, now);
        }
        let waiting = self.entry_ids(None, BreakoutEntry::is_waiting).len();
        if waiting > 0 {
            tracing::info!(
                "{waiting} conditional entr{} saved: armed again at the next start if the level is not crossed by then",
                if waiting == 1 { "y stays" } else { "ies stay" }
            );
        }
        let armed = self.entry_ids(None, BreakoutEntry::is_armed).len();
        if armed > 0 {
            tracing::warn!(
                "{armed} exchange trigger{} stay{} on Hyperliquid and can fire while KERF is closed: no exchange stop is attached to a fill until KERF runs again",
                if armed == 1 { "" } else { "s" },
                if armed == 1 { "s" } else { "" }
            );
        }
    }

    /// The guard or the stale-data guard holds `coin`: an entry's resting remainder is pulled,
    /// like every engine's passive order (waiting entries learn it from `entry_gates`).
    pub(super) fn entries_market_held(&mut self, coin: &str, held: bool) {
        if !held || self.entries.map.is_empty() {
            return;
        }
        let why = if self.paused.contains(coin) {
            "the HIP-3 Guard paused the market: the resting order was pulled"
        } else {
            "market data went stale: the resting order was pulled"
        };
        let now = now_ms();
        for id in self.entry_ids(Some(coin), BreakoutEntry::is_working) {
            let commands = self
                .entries
                .map
                .get_mut(&id)
                .map(|e| e.cancel(why, false, now))
                .unwrap_or_default();
            self.entry_after(id, commands, now);
        }
    }

    /// The dead man's switch deadline passed without a renewal: the desk was not responding (it
    /// hung, the machine slept) while the user had asked for everything to stop in that case. No
    /// entry survives it, so none can fire once the desk is back.
    pub(super) fn entries_on_dms(&mut self, now: u64) {
        if self.entries.map.is_empty()
            || !self
                .dms
                .armed_until
                .is_some_and(|until| now > until + DMS_GRACE_MS)
        {
            return;
        }
        let stopped = self.cancel_entries(
            None,
            "the dead man's switch fired while the desk was not responding",
            now,
        );
        if stopped > 0 {
            self.alert(
                AlertLevel::Critical,
                "",
                format!(
                    "dead man's switch: {stopped} conditional entr{} dropped - none fires after the desk was away",
                    if stopped == 1 { "y" } else { "ies" }
                ),
            );
        }
    }

    /// The exchange stop-loss of an entry fired while its remainder still rested: the rest is
    /// pulled, or it would buy back what the stop just sold. True if the id is an entry's.
    pub(super) fn stop_entry_after_stop_loss(&mut self, id: u32, now: u64) -> bool {
        let Some(entry) = self.entries.map.get_mut(&id) else {
            return false;
        };
        let commands = entry.cancel(
            "its exchange stop-loss fired: the rest of the order was pulled",
            false,
            now,
        );
        self.entry_after(id, commands, now);
        true
    }

    /// Entries with an order in flight or resting: what counts as a working engine (the dead
    /// man's switch, the periodic re-sync, the wait at shutdown). A waiting entry has nothing on
    /// the exchange.
    pub(super) fn entries_working(&self) -> usize {
        self.entries.map.values().filter(|e| e.is_working()).count()
    }

    pub(super) fn entry_ids_working(&self) -> Vec<u32> {
        self.entry_ids(None, BreakoutEntry::is_working)
    }

    /// Entries waiting or working.
    pub(super) fn entries_open(&self) -> usize {
        self.entries
            .map
            .values()
            .filter(|e| !e.is_terminal())
            .count()
    }

    /// Markets an entry needs live data for.
    pub(super) fn entry_coins(&self) -> Vec<String> {
        self.entries
            .map
            .values()
            .filter(|e| !e.is_terminal())
            .map(|e| e.coin().to_string())
            .collect()
    }

    pub(super) fn entries_resting(&self) -> Vec<(Owner, Cloid)> {
        self.entries
            .map
            .iter()
            .flat_map(|(id, e)| {
                e.resting_cloids()
                    .into_iter()
                    .map(|c| (Owner::Entry(*id), c))
            })
            .collect()
    }

    pub(super) fn entry_claims(&self, id: u32, cloid: &Cloid) -> bool {
        self.entries
            .map
            .get(&id)
            .is_some_and(|e| e.claimed_cloids().contains(cloid))
    }

    /// The entry that holds this order, whatever session placed it: an exchange trigger followed
    /// after a restart keeps the client id an earlier session gave it.
    pub(super) fn entry_holding(&self, cloid: &Cloid) -> Option<u32> {
        self.entries
            .map
            .iter()
            .find(|(_, e)| e.claimed_cloids().contains(cloid))
            .map(|(id, _)| *id)
    }

    /// An earlier session's stop-entry trigger stays on the book: an entry follows it, or the
    /// saved entries have not been read yet and one may.
    pub(super) fn keeps_earlier_trigger(&self, cloid: &Cloid) -> bool {
        !self.entries.restored || self.entry_holding(cloid).is_some()
    }

    /// A fill of an order an entry holds under an earlier session's client id: the entry's stop
    /// is sized and the entry counts it. False if no entry holds it.
    pub(super) fn entry_fill_held(&mut self, fill: &Fill, now: u64) -> bool {
        let Some(id) = fill.cloid.as_ref().and_then(|c| self.entry_holding(c)) else {
            return false;
        };
        if let Some(stop) = self.brackets.get_mut(&id) {
            let commands =
                stop.on_task_fill_at(fill.is_buy, fill.sz, fill.px, Some(fill.time_ms), now);
            self.run_cmds(Owner::Bracket(id), commands);
        }
        self.entry_fill(id, fill, now);
        true
    }

    /// The order stream says this stop-entry trigger fired.
    pub(super) fn entry_trigger_fired(&mut self, cloid: &Cloid, now: u64) {
        let Some(id) = self.entry_holding(cloid) else {
            return;
        };
        let commands = self
            .entries
            .map
            .get_mut(&id)
            .map(|e| e.on_trigger_fired(cloid, now))
            .unwrap_or_default();
        self.entry_after(id, commands, now);
    }

    /// Writes the entries that are not finished to the standing store.
    fn save_entries(&mut self) -> Result<(), String> {
        let saved: Vec<SavedEntry> = self
            .entries
            .map
            .values()
            .filter_map(BreakoutEntry::saved)
            .collect();
        if saved.is_empty() {
            self.standing.clear(SECTION)
        } else {
            self.standing.set(SECTION, &saved)
        }
    }

    /// Reads back what an earlier session left, once, as soon as the markets are known. Every
    /// record becomes an entry of this session under a new id: one that waited is checked against
    /// its first live price (armed again or missed), one that had fired is shown as interrupted,
    /// one past its expiry as expired. A record that cannot be read is dropped and said so.
    pub(super) fn restore_entries(&mut self, now: u64) {
        if self.entries.restored {
            return;
        }
        self.entries.restored = true;
        let Some(section) = self.standing.get::<Value>(SECTION) else {
            return;
        };
        let records = section.as_array().cloned().unwrap_or_default();
        let mut unreadable = usize::from(!section.is_array());
        for record in records {
            let saved = serde_json::from_value::<SavedEntry>(record).ok();
            // (a level times a size that no market has would overflow, and that ends the program)
            let Some(saved) = saved
                .filter(|saved| px::possible(saved.cfg.level) && px::possible(saved.cfg.total_sz))
            else {
                unreadable += 1;
                continue;
            };
            let coin = saved.cfg.coin.clone();
            let Some(spec) = self.market_spec(&coin) else {
                let text = format!(
                    "entry #{} of the last session on {coin}: the market is not listed any more - dropped",
                    saved.id
                );
                self.log_exec(
                    "entry",
                    "entry",
                    &coin,
                    text.clone(),
                    "dropped".into(),
                    false,
                    Timing::default(),
                );
                self.alert(AlertLevel::Critical, "", text);
                continue;
            };
            let id = self.next_engine_id;
            self.next_engine_id += 1;
            let (is_buy, stop) = (saved.cfg.is_buy, saved.cfg.bracket.clone());
            let mut entry = BreakoutEntry::restore(id, saved, spec.clone(), now);
            if self.exec_mode != ExecMode::Live {
                entry.forget_trigger(
                    "its trigger was on the paper exchange, which starts empty after a restart: arm it again",
                    now,
                );
            }
            if let (true, Some(stop)) = (entry.is_waiting() || entry.is_armed(), stop) {
                self.brackets
                    .insert(id, Bracket::new(id, spec, is_buy, stop));
            }
            self.entries.map.insert(id, entry);
            self.entry_after(id, Vec::new(), now);
        }
        if unreadable > 0 {
            self.alert(
                AlertLevel::Critical,
                "",
                format!(
                    "{unreadable} saved conditional entr{} could not be read back and {} dropped: nothing of {} is armed",
                    if unreadable == 1 { "y" } else { "ies" },
                    if unreadable == 1 { "was" } else { "were" },
                    if unreadable == 1 { "it" } else { "them" }
                ),
            );
        }
        // the file now holds this session's ids, without what ended on the way in
        if let Err(error) = self.save_entries() {
            tracing::warn!("conditional entries could not be saved after the restore: {error}");
        }
        self.resync_subscriptions();
        self.state_dirty = true;
    }

    /// The entries for the browser, newest first.
    pub(super) fn entries_view(&self) -> Vec<Value> {
        self.entries
            .map
            .values()
            .rev()
            .map(|entry| {
                let mut snapshot = entry.snapshot();
                let spot = self.universe.get(entry.coin()).is_some_and(|m| m.is_spot());
                if spot {
                    self.show_events(&mut snapshot.events, &mut snapshot.reason);
                }
                let mut value = serde_json::to_value(&snapshot).unwrap_or_default();
                value["name"] = json!(self.display_name(entry.coin()));
                value["trigger"] = json!(trigger_name(spot));
                value
            })
            .collect()
    }

    /// Removes a finished entry from the list (false if it is not finished or unknown).
    pub(super) fn dismiss_entry(&mut self, id: u32) -> bool {
        if !self.entries.map.get(&id).is_some_and(|e| e.is_terminal()) {
            return false;
        }
        self.entries.map.remove(&id);
        self.entries.protect_done.remove(&id);
        true
    }

    /// Finished entries beyond the cap leave the list, oldest first.
    pub(super) fn prune_entries(&mut self) {
        let finished = self.entry_ids(None, BreakoutEntry::is_terminal);
        if finished.len() > MAX_FINISHED_ENGINES {
            for id in &finished[..finished.len() - MAX_FINISHED_ENGINES] {
                self.entries.map.remove(id);
                self.entries.protect_done.remove(id);
            }
        }
    }

    /// Finished entries not yet in the journal, as task lines. An entry takes liquidity, so it
    /// has no saving against a taker; its line records what it filled.
    pub(super) fn entries_finished(
        &self,
        now: u64,
    ) -> Vec<(u32, Option<crate::journal::JournalTask>)> {
        self.entries
            .map
            .iter()
            .filter(|(id, e)| e.is_terminal() && !self.journaled.contains(id))
            .map(|(id, e)| {
                let line = crate::journal::JournalTask {
                    t_ms: now,
                    id: u64::from(*id),
                    kind: crate::journal::TaskKind::Entry,
                    coin: e.coin().to_string(),
                    name: self.display_name(e.coin()),
                    volume_usd: e.filled_usd(),
                    saved_vs_taker_usd: 0.0,
                    saved_vs_twap_usd: None,
                };
                (*id, Some(line))
            })
            .collect()
    }
}

#[cfg(test)]
#[path = "core_entry_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mock_entry_tests.rs"]
mod mock_tests;

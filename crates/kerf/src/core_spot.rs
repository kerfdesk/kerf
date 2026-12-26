// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Spot (HIP-1) on the desk: discovery, the spot wallet, the gate every spot order passes, and
//! Spot-Perp Cash & Carry (radar rows, preview, the checks before a start, the funding average).

use super::*;
use hl_core::account::{TokenBalance, USDC_TOKEN};
use hl_core::hip3::Market;
use hl_core::ws::FastCtx;
use hl_engines::carry::{carry_quote, CarryInputs};
use hl_engines::MIN_ORDER_NOTIONAL;

/// Spot contexts (volume, marks) are read again over REST this often; in between, the radar
/// socket's fast contexts move their marks and mids.
const SPOT_REFRESH_EVERY_MS: u64 = 60_000;
/// Linked pairs whose two legs get a BBO feed for the carry costs (most traded perps first).
const CARRY_BBO_PAIRS: usize = 16;
/// Rows of the radar's carry card.
const CARRY_ROWS: usize = 40;
/// The linked perps' funding is sampled once a minute; the average covers the last day.
const FUNDING_SAMPLE_MS: u64 = 60_000;
const FUNDING_SAMPLES: usize = 1_440;
/// The average is shown once a quarter of an hour has been sampled.
const FUNDING_AVG_MIN_SAMPLES: usize = 15;
/// The settled funding of the linked perps is read for the last day, a minute after the start and
/// every hour, for at most this many perps: one `fundingHistory` request each (21 of the IP
/// address's 1200 of REST weight a minute with its day of rows), one every 12 s - 105 a minute at
/// most. Up to the first live run of v1.2.0 the round went out at the start, 300 ms apart: on
/// mainnet's thirteen linked perps 273 of weight in four seconds, on top of the start's own reads.
/// The perp a carry is planned on is read at once, whatever its turn.
const FUNDING_HISTORY_MS: u64 = 24 * 3_600_000;
const FUNDING_HISTORY_EVERY_MS: u64 = 3_600_000;
const FUNDING_HISTORY_PERPS: usize = 24;
pub(super) const FUNDING_HISTORY_SPACING_MS: u64 = 12_000;
pub(super) const FUNDING_HISTORY_START_AFTER_MS: u64 = 60_000;
/// One read with its day of rows, and for how many turns a read waits while the minute is heavy.
const FUNDING_HISTORY_WEIGHT: u32 = 21;
const FUNDING_HISTORY_MAX_WAITS: u32 = 10;
/// Live: a carry counts the margin of its perp leg at the account's leverage as Hyperliquid has
/// it, read (`activeAssetData`) or confirmed (`updateLeverage`) not longer ago than this. The
/// preview asks again once the reading is half that old, so an open form does not get there;
/// while no answer comes it asks every 3 s at most.
pub(super) const CARRY_LEVERAGE_MAX_AGE_MS: u64 = 120_000;
pub(super) const CARRY_LEVERAGE_REFRESH_MS: u64 = CARRY_LEVERAGE_MAX_AGE_MS / 2;
pub(super) const CARRY_LEVERAGE_RETRY_MS: u64 = 3_000;
/// While the exchange does not answer, the next ask waits twice as long as the one before
/// (3 s, 6 s, 12 s, 24 s, 48 s) up to this, so a read that cannot be answered costs a few requests
/// a minute (`activeAssetData` weighs 20 of the 1,200 an address has) and not 400.
pub(super) const CARRY_LEVERAGE_RETRY_MAX_MS: u64 = 60_000;
/// A preview that was not asked for this long was closed (the page asks every 5 s while the form
/// is open): the next one is a new one and asks at the short interval again.
pub(super) const CARRY_LEVERAGE_FORM_GAP_MS: u64 = 15_000;

/// How a carry's perp backs off in asking for its leverage while no answer comes.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct LeverageRetry {
    /// reads sent since the last answer
    pub asks: u32,
    /// the last read failed with HTTP 429: nothing is asked while the rate guard pushes back
    pub rate_limited: bool,
    /// when the preview or START last wanted the reading (a long gap: the form was closed)
    pub wanted_ms: u64,
}

/// How long the next ask waits after `asks` reads that got no answer: 3 s for the first, then
/// 6 s, 12 s, 24 s, 48 s, at most [`CARRY_LEVERAGE_RETRY_MAX_MS`].
pub(super) fn leverage_retry_wait_ms(asks: u32) -> u64 {
    (CARRY_LEVERAGE_RETRY_MS << asks.saturating_sub(1).min(8)).min(CARRY_LEVERAGE_RETRY_MAX_MS)
}
const BALANCE_UNKNOWN: &str = "the spot balance has not been read yet - retrying shortly";
const BALANCE_AFTER_FILL: &str =
    "the spot balance is being read again after a fill - the sell waits for it";
/// How long a sell waits for a balance read that shows a fill of its pair; past it the last read
/// counts (the exchange refuses whatever it cannot back).
const BALANCE_AFTER_FILL_WAIT_MS: u64 = 10_000;
/// A taker sell that waits for the cancels of this account's resting sells on the same spot
/// market to be confirmed (FLATTEN ALL is canceling them): the exchange frees their tokens only
/// then, and a sell sent in the same instant is refused there ("Insufficient spot balance").
pub(super) const SPOT_CANCEL_WAIT: &str =
    "waiting for the cancel of the resting spot sells to be confirmed: the exchange holds their tokens until then";
/// ...but only this long after the press: with no confirmation by then the sell goes for what the
/// wallet shows free.
pub(super) const SPOT_CANCEL_WAIT_MAX_MS: u64 = 5_000;
/// The exchange refused a spot sell for the balance although the desk counted the tokens free.
pub(super) const SPOT_BALANCE_RACE: &str =
    "the exchange had not freed the tokens of a canceled order yet - sent again once the cancel is confirmed";
/// So many such refusals in a row on one market are taken for the race; after that the refusal
/// is passed on as it came.
pub(super) const SPOT_BALANCE_RETRIES: u32 = 3;

/// Perp and spot markets, the spot ones linked to their perps, as one universe: the discovery of
/// Refresh Markets. It reads in parallel the way the start does (`hl_core::discovery`), only
/// waits for the whole of it. Spot is optional: when it cannot be read the desk trades perps and
/// the log says why.
pub(super) async fn discover_markets(
    client: &HlClient,
    options: &DiscoverOptions,
) -> Result<Universe, String> {
    hl_core::discovery::discover_universe(client, options)
        .await
        .map_err(|e| e.to_string())
}

/// Whether a round of the linked perps' funding history starts now: the first a minute after the
/// core started (the start's own reads have the first minute to themselves), then one an hour.
fn funding_round_due(last_round_ms: u64, started_ms: u64, now: u64) -> bool {
    match last_round_ms {
        0 => now.saturating_sub(started_ms) >= FUNDING_HISTORY_START_AFTER_MS,
        last => now.saturating_sub(last) >= FUNDING_HISTORY_EVERY_MS,
    }
}

/// The average of the `fundingRate` of a `fundingHistory` answer, `None` without a usable rate.
fn average_funding(raw: &Value) -> Option<f64> {
    let rates: Vec<f64> = raw
        .as_array()?
        .iter()
        .filter_map(|entry| {
            entry["fundingRate"]
                .as_str()
                .and_then(|r| r.parse::<f64>().ok())
                .filter(|r| r.is_finite())
        })
        .collect();
    (!rates.is_empty()).then(|| rates.iter().sum::<f64>() / rates.len() as f64)
}

/// What a carry of some size needs and costs, and why it cannot start now (if it cannot).
pub(super) struct CarryPlan {
    pub value: Value,
    pub reason: Option<String>,
}

impl Core {
    /// What the desk shows for a market: `HYPE/USDC` for spot coin `@107`, a perp's coin as is.
    pub(super) fn display_name(&self, coin: &str) -> String {
        match self.universe.get(coin) {
            Some(market) if market.is_spot() && !market.name.is_empty() => market.name.clone(),
            _ => coin.to_string(),
        }
    }

    /// A text a person reads (execution log, alerts, refusals, task events) with every spot coin
    /// in it shown by name: the engines only know the wire coin (`closed 9.98 @107 @ 60.54`). Only
    /// a whole `@<digits>` of a loaded spot pair is replaced, never part of a price such as the
    /// `60.53@60.54` of an exchange answer.
    pub(super) fn shown(&self, text: String) -> String {
        if !text.contains('@') {
            return text;
        }
        let bytes = text.as_bytes();
        let (mut out, mut copied, mut at) = (String::new(), 0, 0);
        while at < bytes.len() {
            let glued = at > 0
                && (bytes[at - 1].is_ascii_alphanumeric() || matches!(bytes[at - 1], b'.' | b'_'));
            if bytes[at] != b'@' || glued {
                at += 1;
                continue;
            }
            let mut end = at + 1;
            while bytes.get(end).is_some_and(u8::is_ascii_digit) {
                end += 1;
            }
            // `@107.` ends a sentence, `@10.02` is a price, `@1abc` is something else
            let decimal =
                bytes.get(end) == Some(&b'.') && bytes.get(end + 1).is_some_and(u8::is_ascii_digit);
            let word = bytes
                .get(end)
                .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_');
            let whole = end > at + 1 && !decimal && !word;
            let market = if whole {
                self.universe
                    .get(&text[at..end])
                    .filter(|m| m.is_spot() && !m.name.is_empty())
            } else {
                None
            };
            if let Some(market) = market {
                out.push_str(&text[copied..at]);
                out.push_str(&market.name);
                copied = end;
            }
            at = end.max(at + 1);
        }
        if copied == 0 {
            return text;
        }
        out.push_str(&text[copied..]);
        out
    }

    /// A task's events and reason as the desk shows them (see [`Core::shown`]).
    pub(super) fn show_events(&self, events: &mut [hl_engines::EngineEvent], reason: &mut String) {
        for event in events.iter_mut() {
            event.text = self.shown(std::mem::take(&mut event.text));
        }
        *reason = self.shown(std::mem::take(reason));
    }

    /// Requests that need a perp, refused up front on a spot pair (the engines refuse them too;
    /// this says why before anything starts).
    pub(super) fn spot_refusal(&self, request: &ApiRequest) -> Option<String> {
        let spot = |coin: &str| {
            self.universe
                .get(coin)
                .filter(|m| m.is_spot())
                .map(|m| m.name.clone())
        };
        let what = match request {
            ApiRequest::Ext { inner, .. } => return self.spot_refusal(inner),
            ApiRequest::SetLeverage { coin, .. } => {
                return spot(coin).map(|name| {
                    format!("{name} is a spot pair: no leverage, it trades what the wallet holds")
                });
            }
            ApiRequest::ClosePosition { coin, .. } | ApiRequest::Flatten { coin } => {
                return spot(coin).map(|name| format!("{name} is a spot pair: there is no position to close - sell the tokens with an order"));
            }
            ApiRequest::ChaseStart(p) if p.reduce_only => (spot(&p.coin), "a reduce-only order"),
            ApiRequest::ChaseStart(p) if p.exchange_stop.is_some() => {
                (spot(&p.coin), "an exchange stop")
            }
            ApiRequest::EntryStart(p) | ApiRequest::EntryPreview(p)
                if p.exchange_stop.is_some() =>
            {
                (spot(&p.coin), "an exchange stop")
            }
            ApiRequest::EntryStart(p) | ApiRequest::EntryPreview(p) if p.protect.is_some() => {
                (spot(&p.coin), "a stop protector")
            }
            ApiRequest::ChaseStart(p) if p.split => (spot(&p.coin), "a split order"),
            ApiRequest::LadderStart(p) | ApiRequest::LadderPreview(p) => {
                (spot(&p.coin), "a ladder")
            }
            ApiRequest::TwapStart(p) | ApiRequest::TwapPreview(p) => {
                (spot(&p.coin), "a Passive TWAP")
            }
            ApiRequest::PositionStop { coin, .. }
            | ApiRequest::PositionStopCover { coin, .. }
            | ApiRequest::BreakevenStop { coin } => (spot(coin), "an exchange stop"),
            ApiRequest::Protect { coin, cfg: Some(_) } => (spot(coin), "a stop protector"),
            // no oracle, no deployer and no position to protect on spot
            ApiRequest::GuardWatch { coin, on: true }
            | ApiRequest::GuardOracleStop {
                coin,
                stop_px: Some(_),
            }
            | ApiRequest::GuardDrill { coin } => (spot(coin), "the HIP-3 Guard"),
            _ => return None,
        };
        let (name, what) = (what.0?, what.1);
        Some(format!("{what} is not available on a spot market ({name})"))
    }

    /// The `10% | 25% | 50% | 100%` buttons on a spot pair: that share of the free spot USDC.
    pub(super) fn spot_size_pct(&self, coin: &str, pct: f64) -> Result<Value, String> {
        let name = self.display_name(coin);
        let available = match self.exec_mode {
            ExecMode::Paper => Some(to_f64(self.paper.spot_usdc().available())),
            ExecMode::Live => self.balance.as_ref().and_then(|b| b.spot_usdc_available),
        };
        let available = available.ok_or("the spot balance is not known yet")?;
        let usd = usd_from_margin(available, pct, &[(1, 1.0)])
            .map_err(|_| format!("no free USDC in the spot wallet to buy {name}"))?;
        let source = if self.exec_mode == ExecMode::Paper {
            "paper spot USDC"
        } else {
            "free spot USDC"
        };
        let note = format!("{pct:.0}% of ${available:.0} {source}, no leverage on spot, 5% kept for fees and slippage");
        Ok(
            json!({ "usd": usd, "available_usd": available, "leverage": 1, "cross": false, "note": note }),
        )
    }

    /// The spot contexts over REST (one `spotMetaAndAssetCtxs`, weight 20).
    fn refresh_spot(&self) {
        if self.offline || self.universe.spot_markets().next().is_none() {
            return;
        }
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            if let Ok(raw) = client
                .info::<Value>(json!({ "type": "spotMetaAndAssetCtxs" }))
                .await
            {
                let _ = tx.send(CoreMsg::SpotCtxs(raw[1].clone()));
            }
        });
    }

    pub(super) fn on_spot_ctxs(&mut self, ctxs: Value) {
        hl_core::spot::apply_spot_ctxs(&mut self.universe, &ctxs);
        self.markets_dirty = true;
    }

    /// A fast context of a spot pair moves its mark and mid; volume waits for the next REST read.
    pub(super) fn on_spot_fast(&mut self, coin: &str, fast: &FastCtx) {
        let Some(ctx) = self
            .universe
            .get_mut(coin)
            .filter(|m| m.is_spot())
            .and_then(|m| m.ctx.as_mut())
        else {
            return;
        };
        if let Some(mark) = fast.mark.filter(|px| px.is_finite() && *px > 0.0) {
            ctx.mark_px = mark;
        }
        if let Some(mid) = fast.mid.filter(|px| px.is_finite() && *px > 0.0) {
            ctx.mid_px = Some(mid);
        }
    }

    /// Once a second: links follow prices, the linked perps' funding is sampled once a minute,
    /// and the spot contexts are read again once a minute.
    pub(super) fn spot_second(&mut self, now: u64) {
        if self.universe.link_carry() {
            self.markets_dirty = true;
        }
        if now.saturating_sub(self.last_funding_sample_ms) >= FUNDING_SAMPLE_MS {
            self.last_funding_sample_ms = now;
            let perps: HashSet<String> = self
                .universe
                .spot_markets()
                .filter_map(|m| m.carry_perp.clone())
                .collect();
            for perp in &perps {
                let Some(funding) = self.funding_of(perp) else {
                    continue;
                };
                let samples = self.funding_samples.entry(perp.clone()).or_default();
                if samples.len() >= FUNDING_SAMPLES {
                    samples.pop_front();
                }
                samples.push_back(funding);
            }
            self.funding_samples.retain(|perp, _| perps.contains(perp));
        }
        if now.saturating_sub(self.last_spot_ms) >= SPOT_REFRESH_EVERY_MS {
            self.last_spot_ms = now;
            self.refresh_spot();
        }
        if funding_round_due(self.last_funding_history_ms, self.started_ms, now) {
            self.refresh_funding_history(now);
        }
    }

    /// A carry is being planned on `perp` and the settled funding of its last day is not on hand
    /// yet (the round reads one perp every 12 s, the most traded first): this one is read now.
    /// Once a session for a perp; the round reads it again when its turn comes.
    pub(super) fn funding_history_wanted(&mut self, perp: &str) {
        if self.offline
            || self.funding_history.contains_key(perp)
            || self.funding_history_asked.contains(perp)
        {
            return;
        }
        self.funding_history_asked.insert(perp.to_string());
        let (client, tx) = (self.client.clone(), self.tx.clone());
        let (perp, now) = (perp.to_string(), now_ms());
        tokio::spawn(async move {
            let request = json!({ "type": "fundingHistory", "coin": perp, "startTime": now.saturating_sub(FUNDING_HISTORY_MS) });
            let average = match client.info::<Value>(request).await {
                Ok(raw) => average_funding(&raw),
                Err(_) => None,
            };
            let _ = tx.send(CoreMsg::FundingHistoryOf(perp, average));
        });
    }

    pub(super) fn on_funding_history_of(&mut self, perp: String, average: Option<f64>) {
        if let Some(average) = average {
            self.funding_history.insert(perp, average);
            self.markets_dirty = true;
        }
    }

    /// The last day of settled hourly funding of the linked perps (the most traded first), read
    /// off the trading thread and spaced out.
    fn refresh_funding_history(&mut self, now: u64) {
        if self.offline || self.funding_history_inflight {
            return;
        }
        let perps = self.funding_history_perps();
        if perps.is_empty() {
            return;
        }
        self.funding_history_inflight = true;
        self.last_funding_history_ms = now;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let spacing = Duration::from_millis(FUNDING_HISTORY_SPACING_MS);
            let mut averages = Vec::new();
            for perp in perps {
                // a turn waits while the minute is heavy (a start, a kill switch at work): this
                // read can, and its perp keeps the average it had meanwhile
                let mut waited = 0;
                while waited < FUNDING_HISTORY_MAX_WAITS
                    && client.ip_weight().0 + FUNDING_HISTORY_WEIGHT > v120::IP_SOFT_CEILING
                    && !tx.is_closed()
                {
                    tokio::time::sleep(spacing).await;
                    waited += 1;
                }
                // the core was stopped (the LIVE lock, QUIT ENGINE): its round ends with it
                if tx.is_closed() {
                    return;
                }
                let request = json!({ "type": "fundingHistory", "coin": perp, "startTime": now.saturating_sub(FUNDING_HISTORY_MS) });
                if let Ok(raw) = client.info::<Value>(request).await {
                    if let Some(average) = average_funding(&raw) {
                        // each as it comes: the round takes minutes
                        let _ = tx.send(CoreMsg::FundingHistoryOf(perp.clone(), Some(average)));
                        averages.push((perp, average));
                    }
                }
                tokio::time::sleep(spacing).await;
            }
            let _ = tx.send(CoreMsg::FundingHistory(averages));
        });
    }

    /// The linked perps whose funding history is read: the most traded first, each once.
    fn funding_history_perps(&self) -> Vec<String> {
        let volume = |coin: &str| {
            self.universe
                .get(coin)
                .and_then(|m| m.ctx)
                .map_or(0.0, |c| c.day_ntl_vlm)
        };
        let mut perps: Vec<String> = self
            .universe
            .spot_markets()
            .filter_map(|m| m.carry_perp.clone())
            .collect();
        // by name within the same volume, so the copies of a perp linked twice end up side by side
        perps.sort_by(|a, b| volume(b).total_cmp(&volume(a)).then_with(|| a.cmp(b)));
        perps.dedup();
        perps.truncate(FUNDING_HISTORY_PERPS);
        perps
    }

    pub(super) fn on_funding_history(&mut self, averages: Vec<(String, f64)>) {
        self.funding_history_inflight = false;
        // a perp whose history could not be read keeps the average it had
        self.funding_history.extend(averages);
    }

    /// The carry's average funding of a perp (hourly rate) and where it comes from: the last day of
    /// settled funding, else the rates this desk sampled once it has a quarter of an hour of them.
    /// Otherwise none, with how far the sampling got.
    fn funding_average(&self, perp: &str) -> (Option<f64>, String) {
        if let Some(average) = self.funding_history.get(perp) {
            return (
                Some(*average),
                "average of the last 24 h of settled hourly funding".into(),
            );
        }
        let samples = self.funding_samples.get(perp).map_or(0, VecDeque::len);
        match self
            .funding_samples
            .get(perp)
            .filter(|s| s.len() >= FUNDING_AVG_MIN_SAMPLES)
        {
            Some(s) => (
                Some(s.iter().sum::<f64>() / s.len() as f64),
                format!("average of the rates sampled here over {samples} min"),
            ),
            None => (
                None,
                format!("collecting {samples}/{FUNDING_AVG_MIN_SAMPLES} min"),
            ),
        }
    }

    fn funding_of(&self, coin: &str) -> Option<f64> {
        self.ctxs
            .get(coin)
            .copied()
            .or_else(|| self.universe.get(coin).and_then(|m| m.ctx))
            .map(|c| c.funding)
            .filter(|f| f.is_finite())
    }

    /// The two legs of the most traded linked pairs: their BBOs price the carry costs.
    pub(super) fn carry_bbo_coins(&self) -> Vec<String> {
        let volume = |coin: &str| {
            self.universe
                .get(coin)
                .and_then(|m| m.ctx)
                .map_or(0.0, |c| c.day_ntl_vlm)
        };
        let mut pairs: Vec<(&Market, &str, f64)> = self
            .universe
            .spot_markets()
            .filter(|m| !m.is_delisted)
            .filter_map(|m| m.carry_perp.as_deref().map(|perp| (m, perp, volume(perp))))
            .collect();
        pairs.sort_by(|a, b| b.2.total_cmp(&a.2));
        pairs
            .into_iter()
            .take(CARRY_BBO_PAIRS)
            .flat_map(|(m, perp, _)| [m.coin.clone(), perp.to_string()])
            .collect()
    }

    /// `state.spot`: USDC and every token of the spot wallet, each with what resting orders hold.
    /// Live, from the last account snapshot (`usdc` is null until one was read); paper, the
    /// simulated wallet.
    pub(super) fn spot_wallet(&self) -> Value {
        let cash = |total: f64, hold: f64| json!({ "total": total, "hold": hold, "available": (total - hold).max(0.0) });
        let holding = |token: &str, total: f64, hold: f64| {
            let market = self.universe.spot_market_of(token);
            let px = market.and_then(|m| self.mid_of(&m.coin));
            json!({
                "token": token,
                "market": market.map(|m| &m.coin),
                "name": market.map(|m| &m.name),
                "total": total,
                "hold": hold,
                "available": (total - hold).max(0.0),
                "value_usd": px.map(|px| px * total),
            })
        };
        match self.exec_mode {
            ExecMode::Paper => {
                let usdc = self.paper.spot_usdc();
                let holdings: Vec<Value> = self
                    .paper
                    .spot_tokens()
                    .into_iter()
                    .filter_map(|(coin, balance)| {
                        let token = &self.universe.get(&coin)?.base;
                        Some(holding(token, to_f64(balance.total), to_f64(balance.hold)))
                    })
                    .collect();
                json!({ "usdc": cash(to_f64(usdc.total), to_f64(usdc.hold)), "holdings": holdings })
            }
            ExecMode::Live => {
                let Some(balance) = &self.balance else {
                    return json!({ "usdc": null, "holdings": [] });
                };
                let is_usdc = |t: &TokenBalance| t.token == USDC_TOKEN || t.coin == "USDC";
                let usdc = balance.spot.iter().find(|t| is_usdc(t));
                let holdings: Vec<Value> = balance
                    .spot
                    .iter()
                    .filter(|t| !is_usdc(t) && t.total > 0.0)
                    .map(|t| holding(&t.coin, t.total, t.hold))
                    .collect();
                json!({ "usdc": cash(usdc.map_or(0.0, |u| u.total), usdc.map_or(0.0, |u| u.hold)), "holdings": holdings })
            }
        }
    }

    /// The spot tokens worth $1 or more that FLATTEN ALL leaves in the wallet, except those a
    /// closing carry sells (`selling`: their spot coins), as `{token, name, total, value_usd}`.
    pub(super) fn spot_left(&self, selling: &HashSet<String>) -> Vec<Value> {
        let wallet = self.spot_wallet();
        let holdings = wallet["holdings"].as_array().cloned().unwrap_or_default();
        holdings
            .into_iter()
            .filter(|t| t["value_usd"].as_f64().is_some_and(|v| v >= 1.0))
            .filter(|t| !t["market"].as_str().is_some_and(|m| selling.contains(m)))
            .map(|t| json!({ "token": t["token"], "name": t["name"], "total": t["total"], "value_usd": t["value_usd"] }))
            .collect()
    }

    /// The tokens a spot coin's sells may still use: the wallet's balance less what this
    /// account's resting sells there hold (`except`: an order being replaced, whose hold it
    /// frees). Live, the holds are read from the open orders: the snapshot's hold lags a cancel.
    /// `None` while the live balance is unknown.
    pub(super) fn spot_free(&self, coin: &str, except: Option<u64>) -> Option<Decimal> {
        match self.exec_mode {
            ExecMode::Paper => {
                let own = except
                    .and_then(|oid| self.paper.orders().find(|o| o.oid == oid && !o.is_buy))
                    .map_or(Decimal::ZERO, |o| o.sz);
                Some(self.paper.spot_token(coin).available() + own)
            }
            ExecMode::Live => {
                let market = self.universe.get(coin)?;
                let total = self
                    .balance
                    .as_ref()?
                    .spot
                    .iter()
                    .find(|t| t.coin == market.base)
                    .map_or(0.0, |t| t.total);
                let held: Decimal = self
                    .live_orders
                    .values()
                    .filter(|o| o.coin == coin && !o.is_buy && Some(o.oid) != except)
                    // a cancel the exchange has answered freed its tokens there already
                    .filter(|o| !self.cancel_acked.contains(&o.oid))
                    .filter_map(|o| Decimal::from_str(&o.sz).ok())
                    .sum();
                Some((px::from_f64(total) - held).max(Decimal::ZERO))
            }
        }
    }

    /// A FLATTEN ALL younger than `SPOT_CANCEL_WAIT_MAX_MS` is canceling this account's resting
    /// sells on the spot market `coin`, and the cancel of one of them is not confirmed yet: the
    /// order is still listed (the stream has not closed it) and the exchange has not answered its
    /// cancel - or it is still on its way to the book. Live only: on paper a cancel is applied
    /// the instant it is sent.
    pub(super) fn spot_sells_leaving(&self, coin: &str) -> bool {
        if self.exec_mode != ExecMode::Live {
            return false;
        }
        let young = self.flatten.as_ref().is_some_and(|run| {
            run.reason == "FLATTEN ALL"
                && now_ms().saturating_sub(run.started_ms) < SPOT_CANCEL_WAIT_MAX_MS
        });
        young
            && (self
                .live_orders
                .values()
                .any(|o| o.coin == coin && !o.is_buy && !self.cancel_acked.contains(&o.oid))
                || self.placing.values().any(|o| o.coin == coin && !o.is_buy))
    }

    /// The gate of every spot order: never reduce-only, never a trigger, and never a sell larger
    /// than the free tokens - there is no short on spot. A taker sell is cut down to what the
    /// wallet holds (an engine sizes its exits from its own fills, the wallet is the truth); a
    /// resting one that does not fit is refused, so no engine counts on an order larger than the
    /// one on the book. The refused command comes back with the answer.
    pub(super) fn spot_gate(
        &self,
        mut cmd: ExecCmd,
    ) -> Result<ExecCmd, Box<(ExecCmd, ExecResult)>> {
        let Some(market) = self.universe.get(cmd.coin()).filter(|m| m.is_spot()) else {
            return Ok(cmd);
        };
        let refuse = |cmd: ExecCmd, why: String| Err(Box::new((cmd, ExecResult::rejected(why))));
        let reduce_only = match &cmd {
            ExecCmd::Place { reduce_only, .. } | ExecCmd::Modify { reduce_only, .. } => {
                *reduce_only
            }
            ExecCmd::PlaceBatch { orders, .. } => orders.iter().any(|o| o.reduce_only),
            _ => false,
        };
        if matches!(cmd, ExecCmd::PlaceTrigger { .. }) {
            return refuse(
                cmd,
                format!(
                    "an exchange stop is not available on a spot market ({})",
                    market.name
                ),
            );
        }
        if reduce_only {
            return refuse(
                cmd,
                format!("a spot order cannot be reduce-only ({})", market.name),
            );
        }
        let (selling, except, taker) = match &cmd {
            ExecCmd::Place {
                is_buy: false,
                sz,
                tif,
                ..
            } => (*sz, None, *tif == Tif::Ioc),
            ExecCmd::Modify {
                is_buy: false,
                sz,
                oid,
                ..
            } => (*sz, Some(*oid), false),
            ExecCmd::PlaceBatch { orders, .. } => (
                orders.iter().filter(|o| !o.is_buy).map(|o| o.sz).sum(),
                None,
                false,
            ),
            _ => (Decimal::ZERO, None, false),
        };
        if selling.is_zero() {
            return Ok(cmd);
        }
        let Some(free) = self.spot_free(&market.coin, except) else {
            return Err(Box::new((cmd, ExecResult::blocked(BALANCE_UNKNOWN))));
        };
        let free = px::round_sz(free, market.sz_decimals);
        if selling <= free {
            return Ok(cmd);
        }
        // Live, the tokens of a fill that came after the last balance read are not in it yet: the
        // sell waits for the read the fill asked for instead of being cut down or refused.
        let unread_fill = self.exec_mode == ExecMode::Live
            && self.spot_fill_ms.get(&market.coin).is_some_and(|at| {
                *at >= self.balance_requested_ms
                    && now_ms().saturating_sub(*at) < BALANCE_AFTER_FILL_WAIT_MS
            });
        if unread_fill {
            return Err(Box::new((cmd, ExecResult::blocked(BALANCE_AFTER_FILL))));
        }
        // FLATTEN ALL is canceling this account's resting sells here and the stream has not
        // closed them yet: a taker sell waits for that instead of selling the free part now (or
        // being refused for the rest), so the whole leg goes in one order once the tokens are
        // free - and nothing is sent that the exchange would refuse for the balance.
        if taker && self.spot_sells_leaving(&market.coin) {
            return Err(Box::new((cmd, ExecResult::blocked(SPOT_CANCEL_WAIT))));
        }
        if taker && !free.is_zero() {
            if let ExecCmd::Place { sz, .. } = &mut cmd {
                *sz = free;
            }
            return Ok(cmd);
        }
        let why = format!(
            "{}: {} {} free and this sells {} - there is no short on spot",
            market.name,
            px::wire(free),
            market.base,
            px::wire(selling)
        );
        refuse(cmd, why)
    }

    /// Top of book of a market: its book (or BBO), else what its context says (a perp's impact
    /// prices, otherwise the mid on both sides).
    fn top_of(&self, coin: &str) -> Option<(f64, f64)> {
        if let Some((bid, ask)) = self
            .books
            .get(coin)
            .and_then(|b| Some((b.best_bid()?, b.best_ask()?)))
        {
            return Some((to_f64(bid.px), to_f64(ask.px)));
        }
        let ctx = self
            .ctxs
            .get(coin)
            .copied()
            .or_else(|| self.universe.get(coin).and_then(|m| m.ctx));
        match ctx.and_then(|c| c.impact_bid.zip(c.impact_ask)) {
            Some((bid, ask)) if bid > 0.0 && ask >= bid => Some((bid, ask)),
            _ => self.mid_of(coin).map(|mid| (mid, mid)),
        }
    }

    fn carry_inputs(&self, spot: &str, perp: &str) -> Option<CarryInputs> {
        let (spot_market, perp_market) = (self.universe.get(spot)?, self.universe.get(perp)?);
        let (spot_bid, spot_ask) = self.top_of(spot)?;
        let (perp_bid, perp_ask) = self.top_of(perp)?;
        let funding_avg_hourly = self.funding_average(perp).0;
        Some(CarryInputs {
            spot_bid,
            spot_ask,
            perp_bid,
            perp_ask,
            funding_hourly: self.funding_of(perp)?,
            funding_avg_hourly,
            spot_taker_fee: spot_market.fees.taker,
            spot_maker_fee: spot_market.fees.maker,
            perp_taker_fee: perp_market.fees.taker,
            perp_maker_fee: perp_market.fees.maker,
            // the legs of a pair carry no KERF fee
            builder_fee: self.free_stamp(perp).rate(),
        })
    }

    /// The radar's SPOT-PERP CARRY card: every linked pair with live prices, highest funding
    /// first.
    pub(super) fn carry_rows(&self) -> Vec<Value> {
        let volume = |coin: &str| {
            self.universe
                .get(coin)
                .and_then(|m| m.ctx)
                .map_or(0.0, |c| c.day_ntl_vlm)
        };
        let mut rows: Vec<(f64, Value)> = self
            .universe
            .spot_markets()
            .filter(|m| !m.is_delisted)
            .filter_map(|m| {
                let perp = m.carry_perp.as_deref()?;
                let quote = carry_quote(&self.carry_inputs(&m.coin, perp)?)?;
                let row = json!({
                    "spot": m.coin,
                    "perp": perp,
                    "name": m.name,
                    "base": m.base,
                    "spot_mid": quote.spot_mid,
                    "perp_mid": quote.perp_mid,
                    "basis_bps": quote.basis_bps,
                    "funding_apr_pct": quote.funding_apr_pct,
                    "funding_avg_apr_pct": quote.funding_avg_apr_pct,
                    "funding_avg_note": self.funding_average(perp).1,
                    "entry_cost_bps": quote.entry_cost_bps,
                    "round_trip_cost_bps": quote.round_trip_cost_bps,
                    "breakeven_hours": quote.breakeven_hours,
                    "spot_volume_usd": volume(&m.coin),
                    "perp_volume_usd": volume(perp),
                    // testnet: linked by ticker alone, the prices of the two legs are unrelated
                    "linked_by": if self.universe.carry_link_by_ticker { "ticker" } else { "price" },
                });
                Some((quote.funding_apr_pct, row))
            })
            .collect();
        rows.sort_by(|a, b| b.0.total_cmp(&a.0));
        rows.into_iter()
            .take(CARRY_ROWS)
            .map(|(_, row)| row)
            .collect()
    }

    /// A carry's legs: a spot pair and the perp it is linked to right now.
    pub(super) fn carry_legs_check(&self, spot: &str, perp: &str) -> Result<(), String> {
        let market = self
            .universe
            .get(spot)
            .ok_or_else(|| format!("unknown market {spot}"))?;
        if !market.is_spot() {
            return Err(format!(
                "a carry buys the token on spot: {spot} is not a spot market"
            ));
        }
        match market.carry_perp.as_deref() {
            Some(linked) if linked == perp => Ok(()),
            Some(linked) => Err(format!("{} is carried against the {linked} perp, not {perp}", market.name)),
            None => Err(format!("{} has no linked perp right now: no validator perp of that token trades within 5% of its price", market.name)),
        }
    }

    /// The balances a carry is paid from: the account's (live), or the paper spot wallet and the
    /// paper margin, kept apart like a standard account (paper).
    fn carry_balance(&self) -> (AccountBalance, &'static str) {
        match self.exec_mode {
            ExecMode::Live => {
                let balance = self.balance.clone().unwrap_or_default();
                let mode = if balance.effective.pools_collateral() {
                    "unified"
                } else {
                    "standard"
                };
                (balance, mode)
            }
            ExecMode::Paper => {
                let balance = AccountBalance {
                    mode: AccountMode::Manual,
                    effective: AccountMode::Manual,
                    spot_usdc_available: Some(to_f64(self.paper.spot_usdc().available())),
                    perps_available: self.free_margin(),
                    ..AccountBalance::default()
                };
                (balance, "standard")
            }
        }
    }

    /// The leverage a carry counts the margin of its perp leg at, and whose it is: the paper
    /// session's (`"paper"`), or the account's own as Hyperliquid has it (`"account"`). Live, a
    /// perp whose leverage the exchange has not told the desk in the last two minutes has none:
    /// the ticket's default (10x at most) is a guess, and a carry sized on a guess buys the spot
    /// and has its short refused for margin (the acceptance run of v1.2.2: 4x on the account,
    /// 10x in the preview). `Err`: why there is none, as the preview and START say it.
    pub(super) fn carry_leverage(
        &self,
        perp: &str,
        now: u64,
    ) -> Result<(u32, &'static str), String> {
        if self.exec_mode != ExecMode::Live {
            return Ok((self.leverage_of(perp).0.value.max(1), "paper"));
        }
        let known = self
            .leverage
            .get(perp)
            .zip(self.leverage_known_ms.get(perp))
            .map(|(setting, at)| (setting.value.max(1), now.saturating_sub(*at)));
        let failed = self
            .leverage_ask
            .get(perp)
            .and_then(|(_, error)| error.as_deref());
        match (known, failed) {
            (Some((value, age)), _) if age <= CARRY_LEVERAGE_MAX_AGE_MS => Ok((value, "account")),
            (_, Some(error)) => Err(format!(
                "The account's leverage on {perp} could not be read from Hyperliquid ({error}): the perp margin of a carry is counted at it, so nothing starts until it is read - the desk asks again"
            )),
            (Some((_, age)), None) => Err(format!(
                "The account's leverage on {perp} was last read from Hyperliquid {} min ago and is being read again: the perp margin of a carry is counted at it - START opens once it is read",
                age / 60_000
            )),
            (None, None) => Err(format!(
                "The account's leverage on {perp} is being read from Hyperliquid: the perp margin of a carry is counted at it - START opens once it is read"
            )),
        }
    }

    /// Whether a carry's perp is due a read of its leverage: the desk has none, or the one it
    /// has is a minute old; and the last one was asked for long enough ago - 3 s, and twice as
    /// long after each ask that got no answer, up to a minute ([`leverage_retry_wait_ms`]); and
    /// when the exchange answered the last one HTTP 429, not while the rate guard is pushing back.
    pub(super) fn carry_leverage_due(&self, perp: &str, now: u64) -> bool {
        let fresh = self.leverage.contains_key(perp)
            && self
                .leverage_known_ms
                .get(perp)
                .is_some_and(|at| now.saturating_sub(*at) < CARRY_LEVERAGE_REFRESH_MS);
        let retry = self.leverage_retry.get(perp);
        let wait = leverage_retry_wait_ms(retry.map_or(0, |r| r.asks));
        let asked = self
            .leverage_ask
            .get(perp)
            .is_some_and(|(at, _)| now.saturating_sub(*at) < wait);
        let held = retry.is_some_and(|r| r.rate_limited) && self.limiter.is_backing_off(now);
        !fresh && !asked && !held
    }

    /// The preview or START wants the reading of a carry's perp now. A form that was not asked
    /// for in the last [`CARRY_LEVERAGE_FORM_GAP_MS`] was closed: this one is new, and the reads
    /// that backed off start over.
    pub(super) fn note_leverage_wanted(&mut self, perp: &str, now: u64) {
        let retry = self.leverage_retry.entry(perp.to_string()).or_default();
        if retry.wanted_ms != 0 && now.saturating_sub(retry.wanted_ms) >= CARRY_LEVERAGE_FORM_GAP_MS
        {
            *retry = LeverageRetry::default();
        }
        retry.wanted_ms = now;
    }

    /// A read of the leverage of `perp` was sent at `now`.
    pub(super) fn note_leverage_asked(&mut self, perp: &str, now: u64) {
        self.leverage_ask
            .entry(perp.to_string())
            .or_insert((now, None))
            .0 = now;
        self.leverage_retry
            .entry(perp.to_string())
            .or_default()
            .asks += 1;
    }

    /// Live: asks Hyperliquid for the account's leverage on a carry's perp when it is due
    /// (`carry_leverage_due`). The preview and START call it: they are what counts a margin at it.
    /// The reason of a read that failed stays until the next one is answered.
    pub(super) fn carry_leverage_wanted(&mut self, perp: &str, now: u64) {
        if self.exec_mode != ExecMode::Live
            || !self.universe.get(perp).is_some_and(|m| !m.is_spot())
        {
            return;
        }
        self.note_leverage_wanted(perp, now);
        if !self.carry_leverage_due(perp, now) || !self.read_leverage(perp) {
            return;
        }
        self.note_leverage_asked(perp, now);
    }

    /// What a carry of `usd` per leg needs and costs right now, and whether the account can pay
    /// for it. Both legs trade the same base quantity on the coarser lot of the two; the spot is
    /// bought with spot USDC (its fee is taken from the tokens), the perp short is margined at the
    /// account's leverage for the perp (`carry_leverage`): without one there is no margin to
    /// count, and the plan says why instead of whether the funds are enough.
    pub(super) fn carry_plan(&self, spot: &str, perp: &str, usd: f64) -> Result<CarryPlan, String> {
        self.carry_legs_check(spot, perp)?;
        if !(usd.is_finite() && usd > 0.0) {
            return Err("enter a size in USD per leg".into());
        }
        let (spot_market, perp_market) = (
            self.universe
                .get(spot)
                .ok_or_else(|| format!("unknown market {spot}"))?,
            self.universe
                .get(perp)
                .ok_or_else(|| format!("unknown market {perp}"))?,
        );
        let spot_mid = self.mid_of(spot).ok_or("no price for the spot pair yet")?;
        let perp_mid = self.mid_of(perp).ok_or("no price for the perp yet")?;
        let base_sz = hl_engines::size_for_usd(
            usd,
            spot_mid,
            spot_market.sz_decimals.min(perp_market.sz_decimals),
        );
        let base = to_f64(base_sz);
        let (spot_usd, perp_usd) = (base * spot_mid, base * perp_mid);
        let (leverage, perp_margin_usd, leverage_source, unread) = match self
            .carry_leverage(perp, now_ms())
        {
            Ok((value, source)) => (Some(value), Some(perp_usd / f64::from(value)), source, None),
            Err(why) => (None, None, "unread", Some(why)),
        };
        let (balance, account_mode) = self.carry_balance();
        let reason = if base_sz.is_zero() || spot_usd.min(perp_usd) < MIN_ORDER_NOTIONAL {
            Some(format!(
                "each leg must be worth at least ${MIN_ORDER_NOTIONAL:.0}: {} {} is ${spot_usd:.2}",
                px::wire(base_sz),
                spot_market.base
            ))
        } else if let Some(margin) = perp_margin_usd {
            balance.carry_funds(spot_usd, margin).err()
        } else {
            unread
        };
        let quote = self
            .carry_inputs(spot, perp)
            .and_then(|inputs| carry_quote(&inputs));
        let value = json!({
            "spot": spot,
            "perp": perp,
            "name": spot_market.name,
            "base_sz": base,
            "spot_usd": spot_usd,
            "perp_margin_usd": perp_margin_usd,
            "leverage": leverage,
            "leverage_source": leverage_source,
            "account_mode": account_mode,
            "spot_usdc_available": balance.spot_usdc_available,
            "perps_available": balance.perps_available,
            "funds_ok": reason.is_none(),
            "reason": reason,
            "basis_bps": quote.map(|q| q.basis_bps),
            "funding_apr_pct": quote.map(|q| q.funding_apr_pct),
            "funding_avg_apr_pct": quote.and_then(|q| q.funding_avg_apr_pct),
            "entry_cost_bps": quote.map(|q| q.entry_cost_bps),
            "round_trip_cost_bps": quote.map(|q| q.round_trip_cost_bps),
            "breakeven_hours": quote.and_then(|q| q.breakeven_hours),
        });
        Ok(CarryPlan { value, reason })
    }

    pub(super) fn carry_preview(&self, spot: &str, perp: &str, usd: f64) -> Result<Value, String> {
        self.carry_plan(spot, perp, usd).map(|plan| plan.value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::hip3::{FeeRates, MarketKind};
    use hl_core::ws::Trade;
    use hl_engines::pairs_engine::LEG_A_CLOSE_TAKER;

    /// An offline paper core whose first perp (`SOAK0`, mid 10) has a spot pair `@1` trading
    /// its token at about the same price, so the two are linked for Cash & Carry.
    fn spot_core() -> (Core, mpsc::UnboundedReceiver<CoreMsg>) {
        let (mut core, rx, _ui) = offline_core(4);
        let spot = Market {
            coin: "@1".into(),
            kind: MarketKind::Spot,
            name: "SOAK0/USDC".into(),
            base: "SOAK0".into(),
            quote: "USDC".into(),
            base_full_name: None,
            carry_perp: None,
            dex: hl_core::spot::SPOT_DEX.into(),
            dex_index: 0,
            index_in_meta: 1,
            asset_id: 10_001,
            sz_decimals: 2,
            max_leverage: 1,
            is_hip3: false,
            only_isolated: false,
            margin_mode: None,
            is_delisted: false,
            growth_mode: false,
            deployer_fee_scale: 0.0,
            collateral_token: 0,
            fees: FeeRates {
                taker: 0.0007,
                maker: 0.0004,
            },
            ctx: Some(AssetCtx::spot(10.02, Some(10.02), 2_000_000.0, 10.0)),
            oi_cap_usd: None,
        };
        core.universe.add_spot(vec![spot]);
        core.on_ws(WsEvent::Book(synthetic_book("@1", 10.02, 3)));
        core.on_ws(WsEvent::Book(synthetic_book("SOAK0", 10.0, 3)));
        (core, rx)
    }

    /// Delivers what the core sent itself; returns the answers to its orders.
    fn run(
        core: &mut Core,
        rx: &mut mpsc::UnboundedReceiver<CoreMsg>,
    ) -> Vec<(String, ExecResult)> {
        let mut answers = Vec::new();
        while let Ok(message) = rx.try_recv() {
            if let CoreMsg::Exec(done) = &message {
                answers.push((done.detail.clone(), done.result.clone()));
            }
            core.handle(message);
        }
        answers
    }

    fn place(core: &mut Core, is_buy: bool, px: &str, sz: &str, tif: Tif, reduce_only: bool) {
        let req_id = core.next_manual_req();
        let cmd = ExecCmd::Place {
            req_id,
            coin: "@1".into(),
            asset: 10_001,
            is_buy,
            px: Decimal::from_str(px).unwrap(),
            sz: Decimal::from_str(sz).unwrap(),
            tif,
            reduce_only,
            cloid: make_cloid(0, ONE_CLICK_LEG, req_id),
        };
        core.exec(Owner::Manual, cmd);
    }

    #[test]
    fn spot_pairs_link_and_show_their_names() {
        let (mut core, _rx) = spot_core();
        assert_eq!(
            core.universe.get("@1").unwrap().carry_perp.as_deref(),
            Some("SOAK0")
        );
        assert_eq!(core.display_name("@1"), "SOAK0/USDC");
        assert_eq!(core.display_name("SOAK0"), "SOAK0");
        // the radar scans perps only; the carry card has its own rows
        assert!(core
            .radar
            .snapshot(&core.radar_view, now_ms())
            .funding
            .iter()
            .all(|row| row.coin != "@1"));
        // following a spot market never asks for a "spot" perp dex
        core.selected = "@1".into();
        assert!(!core.account_dexs().contains(&"spot".to_string()));
        assert!(core.market_spec("@1").unwrap().spot);
    }

    /// A testnet desk links carries by ticker (testnet prices are unrelated); a mainnet desk does
    /// not, for the same universe.
    #[test]
    fn testnet_desk_links_by_ticker() {
        for (network, linked) in [(Network::Mainnet, false), (Network::Testnet, true)] {
            let (mut core, _rx) = spot_core();
            let mut universe = core.universe.clone();
            // the spot token at three times its perp's price
            universe.get_mut("@1").unwrap().ctx = Some(AssetCtx::spot(30.0, Some(30.0), 1e6, 30.0));
            core.network = network;
            core.on_universe(universe);
            assert_eq!(
                core.universe.get("@1").unwrap().carry_perp.is_some(),
                linked,
                "{network}"
            );
            assert_eq!(
                core.carry_rows()
                    .first()
                    .map(|r| r["linked_by"] == "ticker"),
                linked.then_some(true),
                "{network}"
            );
        }
    }

    /// Each linked perp's funding history is read once, also when two spot pairs (a token and its
    /// Unit twin) link to it and the perps trade the same volume (zero on testnet).
    #[test]
    fn funding_history_reads_each_perp_once() {
        let (mut core, _rx) = spot_core();
        let twin = |coin: &str, index: u32| Market {
            coin: coin.into(),
            index_in_meta: index,
            asset_id: 10_000 + index,
            ..core.universe.get("@1").unwrap().clone()
        };
        let pairs = vec![twin("@1", 1), twin("@2", 2), twin("@3", 3)];
        core.universe.add_spot(pairs);
        for (coin, perp) in [("@1", "SOAK0"), ("@2", "SOAK2"), ("@3", "SOAK0")] {
            core.universe.get_mut(coin).unwrap().carry_perp = Some(perp.into());
        }
        for perp in ["SOAK0", "SOAK2"] {
            if let Some(ctx) = core.universe.get_mut(perp).unwrap().ctx.as_mut() {
                ctx.day_ntl_vlm = 0.0;
            }
        }
        assert_eq!(core.funding_history_perps(), ["SOAK0", "SOAK2"]);
    }

    #[test]
    fn markets_list_spot_fields() {
        let (mut core, _rx) = spot_core();
        let mut listener = core.ui.subscribe();
        core.push_markets();
        let message: Value = serde_json::from_str(&listener.try_recv().unwrap()).unwrap();
        let markets = message["markets"].as_array().unwrap();
        let spot = markets.iter().find(|m| m["coin"] == "@1").unwrap();
        assert_eq!(
            (
                spot["kind"].as_str(),
                spot["name"].as_str(),
                spot["base"].as_str(),
                spot["quote"].as_str()
            ),
            (
                Some("spot"),
                Some("SOAK0/USDC"),
                Some("SOAK0"),
                Some("USDC")
            )
        );
        assert_eq!(
            (
                spot["px_max_decimals"].as_u64(),
                spot["carry_perp"].as_str(),
                spot["max_leverage"].as_u64()
            ),
            (Some(8), Some("SOAK0"), Some(1))
        );
        let perp = markets.iter().find(|m| m["coin"] == "SOAK0").unwrap();
        assert_eq!(
            (
                perp["kind"].as_str(),
                perp["name"].as_str(),
                perp["px_max_decimals"].as_u64()
            ),
            (Some("perp"), Some("SOAK0"), Some(6))
        );
        assert!(perp["base"].is_null() && perp["quote"].is_null() && perp["carry_perp"].is_null());
    }

    /// The automation API lists perps by default (as before spot existed); `type=spot` and
    /// `type=all` add the spot pairs with their names, tokens and carry links.
    #[test]
    fn automation_markets_list_by_type() {
        let (core, _rx) = spot_core();
        let coins = |kind: MarketsKind| {
            core.markets_view(None, RadarClass::All, kind)
                .iter()
                .map(|m| m["coin"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert!(!coins(MarketsKind::Perp).contains(&"@1".to_string()));
        assert_eq!(coins(MarketsKind::Spot), ["@1"]);
        assert!(
            coins(MarketsKind::All).contains(&"@1".to_string())
                && coins(MarketsKind::All).contains(&"SOAK0".to_string())
        );
        let spot = core
            .markets_view(Some("@1"), RadarClass::All, MarketsKind::Spot)
            .remove(0);
        assert_eq!(
            (
                spot["kind"].as_str(),
                spot["name"].as_str(),
                spot["base"].as_str(),
                spot["carry_perp"].as_str()
            ),
            (
                Some("spot"),
                Some("SOAK0/USDC"),
                Some("SOAK0"),
                Some("SOAK0")
            )
        );
        assert_eq!(spot["px_max_decimals"], 8);
        let perp = core
            .markets_view(Some("SOAK0"), RadarClass::All, MarketsKind::Perp)
            .remove(0);
        assert_eq!(
            (perp["kind"].as_str(), perp["name"].as_str()),
            (Some("perp"), Some("SOAK0"))
        );
        assert!(perp["base"].is_null());
        // the query parameter: perp, spot, all - anything else is refused
        for (text, kind) in [
            ("\"perp\"", MarketsKind::Perp),
            ("\"spot\"", MarketsKind::Spot),
            ("\"all\"", MarketsKind::All),
        ] {
            assert_eq!(serde_json::from_str::<MarketsKind>(text).unwrap(), kind);
        }
        assert!(serde_json::from_str::<MarketsKind>("\"futures\"").is_err());
    }

    /// FLATTEN ALL closes positions; tokens bought by hand (or a carry's spot after a restart) are
    /// no position and stay in the wallet, and its answer and alert say so instead of letting the
    /// account look flat.
    #[test]
    fn flatten_all_names_the_spot_it_leaves() {
        let (mut core, mut rx) = spot_core();
        assert_eq!(
            core.on_api(ApiRequest::FlattenAll {
                sell_spot: Some(true)
            })
            .unwrap()["spot_left"],
            json!([])
        );
        place(&mut core, true, "10.2", "20", Tif::Ioc, false);
        run(&mut core, &mut rx);
        let summary = core
            .on_api(ApiRequest::FlattenAll {
                sell_spot: Some(true),
            })
            .unwrap();
        let left = summary["spot_left"].as_array().unwrap();
        assert_eq!(left.len(), 1, "{summary}");
        assert_eq!(
            (left[0]["token"].as_str(), left[0]["name"].as_str()),
            (Some("SOAK0"), Some("SOAK0/USDC"))
        );
        let alert = &core.alerts.back().unwrap().message;
        assert!(
            alert.contains("spot tokens are not positions and stay in the wallet: SOAK0 19.986 ($"),
            "{alert}"
        );
    }

    #[test]
    fn paper_spot_wallet_follows_fills() {
        let (mut core, mut rx) = spot_core();
        let before = core.spot_wallet();
        assert_eq!(
            before["usdc"]["total"].as_f64(),
            Some(crate::paper::PAPER_SPOT_USDC)
        );
        assert!(before["holdings"].as_array().unwrap().is_empty());
        place(&mut core, true, "10.2", "20", Tif::Ioc, false);
        let answers = run(&mut core, &mut rx);
        assert!(
            matches!(answers[0].1, ExecResult::Filled { .. }),
            "{answers:?}"
        );
        let wallet = core.spot_wallet();
        let holding = &wallet["holdings"][0];
        assert_eq!(
            (
                holding["token"].as_str(),
                holding["market"].as_str(),
                holding["name"].as_str()
            ),
            (Some("SOAK0"), Some("@1"), Some("SOAK0/USDC"))
        );
        // 20 bought as a taker: 0.014 of it paid the fee
        assert!(
            (holding["total"].as_f64().unwrap() - 19.986).abs() < 1e-9,
            "{holding}"
        );
        assert!(holding["value_usd"].as_f64().unwrap() > 190.0);
        assert!(wallet["usdc"]["total"].as_f64().unwrap() < crate::paper::PAPER_SPOT_USDC - 190.0);
        // a spot buy is no position: nothing to flatten, no exposure on the perps side
        assert!(core.position_of("@1").is_zero());
        assert!(core.positions_view().is_empty());
    }

    #[test]
    fn spot_gate_never_sells_short() {
        let (mut core, mut rx) = spot_core();
        place(&mut core, false, "9.9", "1", Tif::Ioc, false);
        let answers = run(&mut core, &mut rx);
        assert!(
            matches!(&answers[0].1, ExecResult::Rejected { message, .. } if message.contains("no short on spot")),
            "{answers:?}"
        );
        place(&mut core, true, "10.2", "20", Tif::Ioc, false);
        run(&mut core, &mut rx);
        // a taker sell is cut down to the free tokens (19.986 on the 0.01 lot)
        place(&mut core, false, "9.9", "25", Tif::Ioc, false);
        let answers = run(&mut core, &mut rx);
        assert!(answers[0].0.contains("SELL 19.98 "), "{answers:?}");
        assert!(
            matches!(answers[0].1, ExecResult::Filled { total_sz, .. } if total_sz == Decimal::from_str("19.98").unwrap())
        );
        // a resting sell larger than the wallet is refused, not shrunk
        place(&mut core, true, "10.2", "20", Tif::Ioc, false);
        run(&mut core, &mut rx);
        place(&mut core, false, "10.5", "30", Tif::Alo, false);
        let answers = run(&mut core, &mut rx);
        assert!(
            matches!(&answers[0].1, ExecResult::Rejected { message, .. } if message.contains("SOAK0/USDC")),
            "{answers:?}"
        );
        // no reduce-only and no stop on spot
        place(&mut core, false, "9.9", "1", Tif::Ioc, true);
        let answers = run(&mut core, &mut rx);
        assert!(
            matches!(&answers[0].1, ExecResult::Rejected { message, .. } if message.contains("reduce-only")),
            "{answers:?}"
        );
        let trigger = ExecCmd::PlaceTrigger {
            req_id: 9,
            coin: "@1".into(),
            asset: 10_001,
            is_buy: false,
            trigger_px: Decimal::from(9),
            limit_px: Decimal::from(8),
            sz: Decimal::from(1),
            tpsl: Tpsl::Sl,
            reduce_only: true,
            cloid: make_cloid(0, 9, 9),
        };
        core.exec(Owner::Manual, trigger);
        let answers = run(&mut core, &mut rx);
        assert!(
            matches!(&answers[0].1, ExecResult::Rejected { message, .. } if message.contains("exchange stop")),
            "{answers:?}"
        );
        assert_eq!(core.paper.triggers().count(), 0);
    }

    /// Live: tokens bought a moment ago are not in the last balance read yet. A sell of them right
    /// after the fill waits for the read the fill asked for (blocked, retried by the engine)
    /// instead of being cut to nothing or refused as a short; once the read shows them it passes.
    #[test]
    fn spot_sell_waits_for_balance_read() {
        let (mut core, mut rx) = spot_core();
        core.exec_mode = ExecMode::Live;
        let wallet = |total: &str| {
            let spot = json!({ "balances": [{ "coin": "USDC", "token": 0, "total": "100.0", "hold": "0.0", "entryNtl": "0.0" }, { "coin": "SOAK0", "token": 9, "total": total, "hold": "0.0", "entryNtl": "0.0" }] });
            hl_core::account::aggregate(AccountMode::Unified, &[], Some(&spot))
        };
        let read = |core: &mut Core, requested_ms: u64, total: &str| {
            let update = AccountUpdate {
                full: true,
                rate_asked: true,
                states: Vec::new(),
                state_ms: HashMap::new(),
                seq: requested_ms,
                requested_ms,
                positions: Vec::new(),
                read_dexs: vec![String::new()],
                complete: true,
                account_value: None,
                withdrawable: None,
                rate_used: None,
                rate_cap: None,
                rate_cum_vlm: None,
                balance: Some(wallet(total)),
            };
            core.handle(CoreMsg::Account(update));
        };
        let t0 = now_ms();
        read(&mut core, t0, "0.0");
        std::thread::sleep(Duration::from_millis(5));
        let fill = UserFill {
            coin: "@1".into(),
            px: Decimal::from(10),
            sz: Decimal::from(5),
            side: "B".into(),
            time: now_ms(),
            oid: 1,
            tid: 4_242,
            crossed: true,
            fee: Decimal::from_str("0.0035").unwrap(),
            fee_token: Some("SOAK0".into()),
            builder_fee: None,
            cloid: None,
            closed_pnl: None,
            start_position: None,
            dir: None,
            hash: None,
        };
        core.route_user_fill(fill);
        let sell = |core: &mut Core| {
            let req_id = core.next_manual_req();
            let cmd = ExecCmd::Place {
                req_id,
                coin: "@1".into(),
                asset: 10_001,
                is_buy: false,
                px: Decimal::from(9),
                sz: Decimal::from(4),
                tif: Tif::Ioc,
                reduce_only: false,
                cloid: make_cloid(0, ONE_CLICK_LEG, req_id),
            };
            core.spot_gate(cmd)
        };
        let waiting = sell(&mut core).unwrap_err();
        assert!(
            matches!(&waiting.1, ExecResult::Rejected { kind: RejectKind::Blocked, message } if message.contains("being read again")),
            "{:?}",
            waiting.1
        );
        // the read asked for after the fill shows 4.9965 tokens: 4 go out
        std::thread::sleep(Duration::from_millis(5));
        read(&mut core, now_ms(), "4.9965");
        let passed = sell(&mut core).unwrap();
        assert!(matches!(passed, ExecCmd::Place { sz, .. } if sz == Decimal::from(4)));
        // a real short is still refused, with nothing unread
        let req_id = core.next_manual_req();
        let short = ExecCmd::Place {
            req_id,
            coin: "@1".into(),
            asset: 10_001,
            is_buy: false,
            px: Decimal::from(9),
            sz: Decimal::from(6),
            tif: Tif::Alo,
            reduce_only: false,
            cloid: make_cloid(0, ONE_CLICK_LEG, req_id),
        };
        assert!(matches!(
            core.spot_gate(short).unwrap_err().1,
            ExecResult::Rejected {
                kind: RejectKind::Other,
                ..
            }
        ));
        drop(rx.try_recv());
    }

    #[test]
    fn spot_sells_are_exits_for_the_rate_guard() {
        let order = |is_buy: bool| ExecCmd::Place {
            req_id: 1,
            coin: "@1".into(),
            asset: 10_001,
            is_buy,
            px: Decimal::from(10),
            sz: Decimal::from(5),
            tif: Tif::Alo,
            reduce_only: false,
            cloid: make_cloid(3, 0, 1),
        };
        assert_eq!(
            action_class(Owner::Pair(3), &order(false), true),
            ActionClass::Essential
        );
        assert_eq!(
            action_class(Owner::Pair(3), &order(false), false),
            ActionClass::Optional,
            "a perp sell may open a short"
        );
        assert_eq!(
            action_class(Owner::Pair(3), &order(true), true),
            ActionClass::Optional
        );
    }

    #[test]
    fn spot_fee_in_the_token_becomes_dollars() {
        let fill = UserFill {
            coin: "@1".into(),
            px: Decimal::from(10),
            sz: Decimal::from(2),
            side: "B".into(),
            time: 1,
            oid: 1,
            tid: 1,
            crossed: true,
            fee: Decimal::from_str("0.0014").unwrap(),
            fee_token: Some("SOAK0".into()),
            builder_fee: None,
            cloid: None,
            closed_pnl: None,
            start_position: None,
            dir: None,
            hash: None,
        };
        let converted = convert_fill(fill.clone(), "SOAK0");
        assert_eq!(
            converted.fee_base,
            Some(Decimal::from_str("0.0014").unwrap())
        );
        assert!((converted.fee.unwrap() - 0.014).abs() < 1e-12);
        // a perp fill (or a spot sell, paid in USDC) keeps its dollar fee
        let perp = convert_fill(
            UserFill {
                coin: "SOAK0".into(),
                fee_token: Some("USDC".into()),
                ..fill
            },
            "",
        );
        assert_eq!((perp.fee_base, perp.fee), (None, Some(0.0014)));
    }

    #[test]
    fn perp_only_requests_refused_on_spot() {
        let (core, _rx) = spot_core();
        let chase = |coin: &str| ChaseParams {
            coin: coin.into(),
            is_buy: true,
            usd: Some(100.0),
            size: None,
            offset_ticks: 0,
            max_chase_bps: 50.0,
            slice_usd: None,
            reduce_only: false,
            min_requote_ms: None,
            shield_enabled: None,
            exchange_stop: None,
            stealth: false,
            split: false,
            zero_overfill: false,
            toxicity: None,
            urgency: None,
            join_best: false,
            from_bot: false,
            limit_px: None,
        };
        let refused = |request: ApiRequest| core.spot_refusal(&request);
        assert!(refused(ApiRequest::SetLeverage {
            coin: "@1".into(),
            leverage: 3,
            cross: true
        })
        .unwrap()
        .contains("no leverage"));
        assert!(refused(ApiRequest::ChaseStart(ChaseParams {
            exchange_stop: Some(BracketConfig::default()),
            ..chase("@1")
        }))
        .unwrap()
        .contains("exchange stop"));
        assert!(refused(ApiRequest::ChaseStart(ChaseParams {
            reduce_only: true,
            ..chase("@1")
        }))
        .unwrap()
        .contains("reduce-only"));
        assert!(refused(ApiRequest::ClosePosition {
            coin: "@1".into(),
            fraction: 1.0,
            maker: false
        })
        .unwrap()
        .contains("no position"));
        assert!(refused(ApiRequest::PositionStop {
            coin: "@1".into(),
            cfg: BracketConfig::default()
        })
        .is_some());
        let ext = ApiRequest::Ext {
            label: "x".into(),
            cap_usd: 1_000.0,
            inner: Box::new(ApiRequest::ChaseStart(ChaseParams {
                split: true,
                ..chase("@1")
            })),
            source: None,
        };
        assert!(refused(ext).unwrap().contains("split"));
        // the HIP-3 Guard has nothing to watch on spot (no oracle, no deployer); letting go passes
        let guard = refused(ApiRequest::GuardWatch {
            coin: "@1".into(),
            on: true,
        })
        .unwrap();
        assert_eq!(
            guard,
            "the HIP-3 Guard is not available on a spot market (SOAK0/USDC)"
        );
        assert!(refused(ApiRequest::GuardOracleStop {
            coin: "@1".into(),
            stop_px: Some(9.0)
        })
        .is_some());
        assert!(refused(ApiRequest::GuardDrill { coin: "@1".into() }).is_some());
        assert_eq!(
            refused(ApiRequest::GuardWatch {
                coin: "@1".into(),
                on: false
            }),
            None
        );
        assert_eq!(
            refused(ApiRequest::GuardWatch {
                coin: "SOAK0".into(),
                on: true
            }),
            None
        );
        // a plain Smart Maker on spot and anything on a perp pass
        assert_eq!(refused(ApiRequest::ChaseStart(chase("@1"))), None);
        assert_eq!(
            refused(ApiRequest::SetLeverage {
                coin: "SOAK0".into(),
                leverage: 3,
                cross: true
            }),
            None
        );
        assert_eq!(
            refused(ApiRequest::ChaseStart(ChaseParams {
                exchange_stop: Some(BracketConfig::default()),
                ..chase("SOAK0")
            })),
            None
        );
    }

    /// The round of funding histories is no part of a start: its first begins a minute after
    /// the core did, the next ones an hour after the one before; one perp every 12 s keeps a
    /// round of 24 perps at 105 of weight a minute.
    #[test]
    fn the_funding_round_waits_a_minute_after_the_start() {
        let t0 = 1_700_000_000_000;
        assert!(!funding_round_due(0, t0, t0));
        assert!(!funding_round_due(0, t0, t0 + 59_999));
        assert!(funding_round_due(0, t0, t0 + 60_000));
        let round = t0 + 60_000;
        assert!(!funding_round_due(round, t0, round + 1));
        assert!(!funding_round_due(
            round,
            t0,
            round + FUNDING_HISTORY_EVERY_MS - 1
        ));
        assert!(funding_round_due(
            round,
            t0,
            round + FUNDING_HISTORY_EVERY_MS
        ));
        let per_minute = 60_000 / FUNDING_HISTORY_SPACING_MS as u32 * FUNDING_HISTORY_WEIGHT;
        assert_eq!(per_minute, 105);
        assert!(per_minute * 10 < hl_core::client::ip_weight::CAP_PER_MIN);
    }

    #[test]
    fn carry_rows_and_preview() {
        let (mut core, _rx) = spot_core();
        core.universe
            .get_mut("SOAK0")
            .unwrap()
            .ctx
            .as_mut()
            .unwrap()
            .funding = 0.0001;
        let rows = core.carry_rows();
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(
            (
                row["spot"].as_str(),
                row["perp"].as_str(),
                row["name"].as_str()
            ),
            (Some("@1"), Some("SOAK0"), Some("SOAK0/USDC"))
        );
        assert!((row["funding_apr_pct"].as_f64().unwrap() - 87.6).abs() < 1e-9);
        assert!(row["funding_avg_apr_pct"].is_null(), "no samples yet");
        assert!(
            row["entry_cost_bps"].as_f64().unwrap() > 0.0
                && row["breakeven_hours"].as_f64().unwrap() > 0.0
        );

        let preview = core.carry_preview("@1", "SOAK0", 100.0).unwrap();
        assert_eq!(preview["funds_ok"], true, "{preview}");
        assert_eq!(preview["account_mode"], "standard");
        assert!(
            (preview["base_sz"].as_f64().unwrap() - 9.98).abs() < 1e-9,
            "{preview}"
        );
        assert!(preview["reason"].is_null());
        // more than the paper spot wallet holds: the spot side is short, and by how much
        let preview = core.carry_preview("@1", "SOAK0", 20_000.0).unwrap();
        assert_eq!(preview["funds_ok"], false);
        assert!(
            preview["reason"]
                .as_str()
                .unwrap()
                .starts_with("Spot USDC is short by $"),
            "{preview}"
        );
        // under $10 a leg, or the wrong perp
        assert_eq!(
            core.carry_preview("@1", "SOAK0", 5.0).unwrap()["funds_ok"],
            false
        );
        assert!(core
            .carry_preview("@1", "SOAK2", 100.0)
            .unwrap_err()
            .contains("carried against the SOAK0 perp"));
        assert!(core
            .carry_preview("SOAK0", "SOAK2", 100.0)
            .unwrap_err()
            .contains("not a spot market"));

        // the average funding shows once a quarter of an hour was sampled; before, it says how far
        assert_eq!(
            core.carry_rows()[0]["funding_avg_note"],
            "collecting 0/15 min"
        );
        core.funding_samples.insert(
            "SOAK0".into(),
            std::iter::repeat_n(0.00005, FUNDING_AVG_MIN_SAMPLES).collect(),
        );
        assert!(
            (core.carry_rows()[0]["funding_avg_apr_pct"]
                .as_f64()
                .unwrap()
                - 43.8)
                .abs()
                < 1e-9
        );
        // a day of settled history wins over the samples from the first minute on
        core.on_funding_history(vec![("SOAK0".into(), 0.0000125)]);
        let row = &core.carry_rows()[0];
        assert!(
            (row["funding_avg_apr_pct"].as_f64().unwrap() - 10.95).abs() < 1e-9,
            "{row}"
        );
        assert!(row["funding_avg_note"]
            .as_str()
            .unwrap()
            .contains("last 24 h"));
        let raw = json!([{ "coin": "SOAK0", "fundingRate": "0.00001", "premium": "0.0", "time": 1 }, { "coin": "SOAK0", "fundingRate": "0.00003", "time": 2 }, { "fundingRate": "x" }]);
        assert_eq!(average_funding(&raw), Some(0.00002));
        assert_eq!(average_funding(&json!([])), None);
        assert_eq!(average_funding(&json!({ "error": "x" })), None);
    }

    #[test]
    fn carry_starts_and_flatten_can_keep_the_spot() {
        let (mut core, mut rx) = spot_core();
        let params = |kind: PairKind, leg_b: &str| PairParams {
            entry: hl_engines::pairs_engine::PairEntry::Passive,
            hedge: hl_engines::pair_stats::PairHedge::Beta,
            leg_a: "@1".into(),
            leg_b: leg_b.into(),
            long_spread: false,
            usd_per_leg: 100.0,
            beta: 3.0,
            tp_pct: None,
            sl_pct: None,
            hedge_slippage_bps: 30.0,
            offset_ticks: 0,
            max_chase_bps: 500.0,
            slice_usd: None,
            close_mode: None,
            shield_enabled: Some(false),
            funding_guard: None,
            kind,
        };
        assert!(core
            .on_api(ApiRequest::PairStart(params(PairKind::Spread, "SOAK0")))
            .unwrap_err()
            .contains("start a Cash & Carry"));
        assert!(core
            .on_api(ApiRequest::PairStart(params(PairKind::Carry, "SOAK2")))
            .unwrap_err()
            .contains("carried against the SOAK0 perp"));
        let id = core
            .on_api(ApiRequest::PairStart(params(PairKind::Carry, "SOAK0")))
            .unwrap()["id"]
            .as_u64()
            .unwrap() as u32;
        let cfg = core.pairs[&id].config().clone();
        // whatever the request said: buy the spot, short the same base quantity
        assert_eq!(
            (cfg.kind, cfg.long_spread, cfg.beta),
            (PairKind::Carry, true, 1.0)
        );
        run(&mut core, &mut rx);
        // the spot buy rests; a print through it fills it and the perp short follows
        let (px, is_buy) = core
            .paper
            .orders()
            .find(|o| o.coin == "@1")
            .map(|o| (o.px, o.is_buy))
            .expect("a resting spot buy");
        assert!(is_buy);
        core.on_ws(WsEvent::Trades(vec![Trade {
            coin: "@1".into(),
            side: "A".into(),
            px: px - Decimal::new(5, 2),
            sz: Decimal::from(50),
            time: now_ms(),
            tid: 7,
            users: None,
        }]));
        for _ in 0..5 {
            run(&mut core, &mut rx);
            core.on_tick();
        }
        run(&mut core, &mut rx);
        let held = core.paper.spot_token("@1").total;
        assert!(held > Decimal::from(9), "{held}");
        assert!(
            core.paper.position("SOAK0") < Decimal::ZERO,
            "the perp leg is short"
        );

        let summary = core
            .on_api(ApiRequest::FlattenAll {
                sell_spot: Some(false),
            })
            .unwrap();
        assert_eq!(summary["spot_kept"], 1);
        for _ in 0..5 {
            run(&mut core, &mut rx);
            core.on_tick();
        }
        run(&mut core, &mut rx);
        assert!(
            core.paper.position("SOAK0").is_zero(),
            "the short is bought back"
        );
        assert_eq!(
            core.paper.spot_token("@1").total,
            held,
            "the spot stays in the wallet"
        );
    }

    /// The perp's funding turns negative on an open carry with the Funding Guard on (exit below
    /// 0% APR for one minute). Nothing happens while the window runs; a reading on stale data
    /// decides nothing; when the rate has stayed negative for the whole minute the guard trips
    /// once: a critical alert with the reason, the short bought back first, and no spot sold while
    /// any of the short is open. The pair ends closed with "funding flip" as its reason.
    #[test]
    fn funding_flip_buys_short_back_first() {
        let (mut core, mut rx) = spot_core();
        let guard = FundingGuardConfig {
            min_net_apr_pct: 0.0,
            sustain_ms: 60_000,
        };
        let params = PairParams {
            entry: hl_engines::pairs_engine::PairEntry::Passive,
            hedge: hl_engines::pair_stats::PairHedge::Beta,
            funding_guard: Some(guard),
            close_mode: Some(CloseMode::Maker),
            ..carry_params(100.0)
        };
        let id = core.on_api(ApiRequest::PairStart(params)).unwrap()["id"]
            .as_u64()
            .unwrap() as u32;
        run(&mut core, &mut rx);
        let bid = core
            .paper
            .orders()
            .find(|o| o.coin == "@1")
            .map(|o| o.px)
            .expect("a resting spot buy");
        core.on_ws(WsEvent::Trades(vec![Trade {
            coin: "@1".into(),
            side: "A".into(),
            px: bid - Decimal::new(5, 2),
            sz: Decimal::from(50),
            time: now_ms(),
            tid: 7,
            users: None,
        }]));
        for _ in 0..5 {
            run(&mut core, &mut rx);
            core.on_tick();
        }
        run(&mut core, &mut rx);
        assert_eq!(core.pairs[&id].state(), PairState::Open);
        let (held, short) = (
            core.paper.spot_token("@1").total,
            -core.paper.position("SOAK0"),
        );
        assert!(
            short > Decimal::from(9) && held <= short && short - held < Decimal::new(1, 2),
            "{held} held against {short} short"
        );

        let mut ctx = core.universe.get("SOAK0").unwrap().ctx.unwrap();
        ctx.funding = -0.0001;
        core.on_ws(WsEvent::AssetCtx {
            coin: "SOAK0".into(),
            ctx,
        });
        // the guard is fed once a second; the data counts as live at each of these readings
        let reading = |core: &mut Core, at: u64, live: bool| {
            let heard = if live { at } else { at - 60_000 };
            core.last_ws_rx_ms = heard;
            for coin in ["@1", "SOAK0"] {
                core.book_rx.insert(coin.to_string(), heard);
            }
            core.feed_funding_guards(at);
        };
        let t0 = now_ms();
        reading(&mut core, t0, true);
        reading(&mut core, t0 + 59_000, true);
        reading(&mut core, t0 + 120_000, false);
        assert_eq!(
            core.pairs[&id].state(),
            PairState::Open,
            "the window is not over, and stale data decides nothing"
        );
        assert!(core
            .alerts
            .iter()
            .all(|a| !a.message.contains("funding flip")));
        let view = core.pairs[&id].snapshot().funding_guard.unwrap();
        assert_eq!((view.below_since_ms, view.tripped), (Some(t0), false));
        assert!(view.net_apr_pct.is_some_and(|apr| apr < 0.0));

        let from = core.exec_log.len();
        reading(&mut core, t0 + 60_000, true);
        core.last_ws_rx_ms = now_ms();
        let raised: Vec<&AlertView> = core
            .alerts
            .iter()
            .filter(|a| a.message.contains("funding flip"))
            .collect();
        assert_eq!(
            raised.len(),
            1,
            "{:?}",
            core.alerts.iter().map(|a| &a.message).collect::<Vec<_>>()
        );
        assert!(
            raised[0].level == AlertLevel::Critical
                && raised[0].message.contains("stayed below 0.0% for 1 min")
                && raised[0].message.contains("auto-unwind"),
            "{}",
            raised[0].message
        );
        assert!(core
            .exec_log
            .iter()
            .skip(from)
            .any(|e| e.kind == "funding" && e.result == "auto-unwind"));
        // the unwind: every order it sends, with what the account holds when it goes out
        let mut sold_while_short = Vec::new();
        for round in 0..40 {
            while let Ok(message) = rx.try_recv() {
                if let CoreMsg::Exec(done) = &message {
                    if done.coin == "@1"
                        && done.detail.starts_with("SELL")
                        && !core.paper.position("SOAK0").is_zero()
                    {
                        sold_while_short.push(done.detail.clone());
                    }
                }
                core.handle(message);
            }
            assert!(
                -core.paper.position("SOAK0")
                    <= core.paper.spot_token("@1").total + Decimal::new(1, 2),
                "a short without its spot"
            );
            for coin in ["@1", "SOAK0"] {
                core.book_rx.insert(coin.to_string(), now_ms());
            }
            core.on_tick();
            if round == 5 {
                assert!(
                    core.paper.position("SOAK0").is_zero(),
                    "the short is bought back before the spot is worked"
                );
                let ask = core
                    .paper
                    .orders()
                    .find(|o| o.coin == "@1" && !o.is_buy)
                    .map(|o| o.px)
                    .expect("the spot offered passively");
                core.on_ws(WsEvent::Trades(vec![Trade {
                    coin: "@1".into(),
                    side: "B".into(),
                    px: ask + Decimal::new(5, 2),
                    sz: Decimal::from(50),
                    time: now_ms(),
                    tid: 8,
                    users: None,
                }]));
            }
        }
        assert!(sold_while_short.is_empty(), "{sold_while_short:?}");
        let pair = core.pairs[&id].snapshot();
        assert_eq!(
            (pair.state, pair.reason.as_str()),
            (PairState::Closed, "funding flip")
        );
        assert!(
            core.paper.position("SOAK0").is_zero()
                && core.paper.spot_token("@1").total < Decimal::new(1, 2)
        );
        assert!(core.pairs[&id].snapshot().funding_guard.unwrap().tripped);
    }

    fn carry_params(usd: f64) -> PairParams {
        PairParams {
            entry: hl_engines::pairs_engine::PairEntry::Passive,
            hedge: hl_engines::pair_stats::PairHedge::Beta,
            leg_a: "@1".into(),
            leg_b: "SOAK0".into(),
            long_spread: true,
            usd_per_leg: usd,
            beta: 1.0,
            tp_pct: None,
            sl_pct: None,
            hedge_slippage_bps: 30.0,
            offset_ticks: 0,
            max_chase_bps: 500.0,
            slice_usd: None,
            close_mode: None,
            shield_enabled: Some(false),
            funding_guard: None,
            kind: PairKind::Carry,
        }
    }

    /// A carry whose spot entry filled 5 while the core was live (its user stream caught up, its
    /// journal at `journal` if given) and whose perp hedge Hyperliquid refused for want of margin.
    /// The exchange answers as it would: the entry order's cancel goes through, and the unwind's
    /// sale of the 4.99 held is answered by `spot_sale`. Without `spot_bids` the spot book has lost
    /// its bids by the time the unwind would sell.
    fn carry_with_refused_hedge_and(
        spot_bids: bool,
        spot_sale: fn(&ExecDone) -> ExecResult,
        journal: Option<&std::path::Path>,
    ) -> (Core, mpsc::UnboundedReceiver<CoreMsg>, u32) {
        let (mut core, mut rx) = spot_core();
        core.journal = journal.map(|path| {
            crate::journal::Journal::open(path.to_path_buf(), crate::journal::JOURNAL_LIMIT)
        });
        let id = core
            .on_api(ApiRequest::PairStart(carry_params(100.0)))
            .unwrap()["id"]
            .as_u64()
            .unwrap() as u32;
        run(&mut core, &mut rx);
        let cloid = core.pairs[&id].resting_cloids()[0];
        let entry = core
            .paper
            .orders()
            .find(|o| o.cloid == cloid)
            .cloned()
            .expect("the spot entry rests");
        core.exec_mode = ExecMode::Live;
        core.fills_snapshot_seen = true;
        let held = TokenBalance {
            coin: "SOAK0".into(),
            token: 1,
            total: 4.998,
            hold: 0.0,
            entry_ntl: 50.05,
        };
        core.balance = Some(AccountBalance {
            spot: vec![held],
            ..AccountBalance::default()
        });
        let fill = Fill {
            coin: "@1".into(),
            oid: 1,
            cloid: Some(cloid),
            tid: 5_001,
            px: Decimal::new(1001, 2),
            sz: Decimal::from(5),
            is_buy: true,
            fee: None,
            builder_fee: None,
            fee_base: None,
            crossed: false,
            time_ms: now_ms(),
        };
        core.route_fill(fill);
        // the spot book loses its bids before the unwind could sell (the entry's final status
        // comes at once, so the unwind may already sell in the first pass)
        if !spot_bids {
            let asks_only = L2Book::from_wire(json!({ "coin": "@1", "time": 1, "levels": [[], [{ "px": "10.03", "sz": "50", "n": 1 }]] })).unwrap();
            core.on_ws(WsEvent::Book(asks_only));
        }
        for _ in 0..3 {
            while let Ok(message) = rx.try_recv() {
                match message {
                    CoreMsg::Exec(mut done) if done.kind == "ioc" => {
                        done.result = if done.coin == "@1" {
                            spot_sale(&done)
                        } else {
                            ExecResult::rejected("Insufficient margin to place order. asset=0")
                        };
                        core.handle(CoreMsg::Exec(done));
                    }
                    CoreMsg::Exec(mut done) if done.kind == "cancel" => {
                        done.result = ExecResult::Canceled;
                        core.handle(CoreMsg::Exec(done));
                        let left = px::wire(entry.orig_sz - Decimal::from(5));
                        let update = json!([{ "status": "canceled", "statusTimestamp": now_ms(), "order": {
                            "coin": "@1", "side": "B", "limitPx": px::wire(entry.px), "sz": left, "oid": entry.oid,
                            "timestamp": now_ms(), "origSz": px::wire(entry.orig_sz), "cloid": cloid.to_hex()
                        } }]);
                        core.on_ws(WsEvent::OrderUpdates(
                            serde_json::from_value(update).unwrap(),
                        ));
                    }
                    other => core.handle(other),
                }
            }
            std::thread::sleep(Duration::from_millis(300));
            core.on_tick();
        }
        (core, rx, id)
    }

    /// The unwind's spot sale fills at the bid.
    fn sale_fills(done: &ExecDone) -> ExecResult {
        assert!(done.detail.starts_with("SELL 4.99 "), "{}", done.detail);
        ExecResult::Filled {
            oid: 7,
            total_sz: Decimal::new(499, 2),
            avg_px: Decimal::new(1001, 2),
        }
    }

    /// No sale reaches the exchange.
    fn no_sale(done: &ExecDone) -> ExecResult {
        panic!("unexpected spot sale: {}", done.detail)
    }

    /// A carry whose unwind found no bid to sell the spot at for 10 s: failed, holding it.
    fn carry_with_failed_unwind() -> (Core, mpsc::UnboundedReceiver<CoreMsg>, u32) {
        let (mut core, rx, id) = carry_with_refused_hedge_and(false, no_sale, None);
        assert_eq!(
            core.pairs[&id].state(),
            PairState::Closing,
            "waiting for a bid"
        );
        let commands = core
            .pairs
            .get_mut(&id)
            .map(|p| p.on_tick(now_ms() + 11_000))
            .unwrap_or_default();
        core.run_cmds(Owner::Pair(id), commands);
        core.drain_notes();
        (core, rx, id)
    }

    /// The perp hedge is refused and the spot is sold back by the pair itself: it ends REVERTED.
    /// The user is told wherever the desk is open (a Critical alert with the net of the round
    /// trip, a line in the execution log), and the journal has both spot fills and the carry.
    #[test]
    fn refused_carry_hedge_sells_the_spot_back() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-carry-revert-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("kerf-journal-mainnet-live.jsonl");
        let (mut core, _rx, id) = carry_with_refused_hedge_and(true, sale_fills, Some(&path));
        // the user stream brings the sale with its fee; the pair ends once it is complete past it
        let sale = Fill {
            coin: "@1".into(),
            oid: 7,
            cloid: Some(make_cloid(id, LEG_A_CLOSE_TAKER, 1)),
            tid: 5_002,
            px: Decimal::new(1001, 2),
            sz: Decimal::new(499, 2),
            is_buy: false,
            fee: Some(0.04),
            builder_fee: Some(0.0025),
            fee_base: None,
            crossed: true,
            time_ms: now_ms(),
        };
        core.route_fill(sale);
        assert_eq!(
            core.pairs[&id].state(),
            PairState::Closing,
            "flat, waiting for the fill stream"
        );
        for _ in 0..40 {
            if core.pairs[&id].state() != PairState::Closing {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
            // the trading socket speaks: the fill stream is complete as far as it has
            core.on_ws(WsEvent::Latency { rtt_ms: 1.0 });
            core.on_tick();
        }
        assert_eq!(core.pairs[&id].state(), PairState::Reverted);
        // the next tick hands its note to the host
        core.on_tick();
        assert!(core.pairs[&id].is_terminal() && !core.pairs[&id].holds_position());
        // -50.05 + 49.9499 for the tokens, 0.008 left at the mid of 10.02, the sale's fee of 0.04
        let text = format!("pair#{id}: hedge refused: spot sold back, pair reverted, net -$0.06 (hedge rejected: Insufficient margin to place order. asset=0)");
        let alerts: Vec<&str> = core
            .alerts
            .iter()
            .filter(|a| a.level == AlertLevel::Critical)
            .map(|a| a.message.as_str())
            .collect();
        assert!(alerts.contains(&text.as_str()), "{alerts:?}");
        assert!(
            !alerts.iter().any(|m| m.contains("LEGS ARE IMBALANCED")),
            "{alerts:?}"
        );
        let row = core
            .exec_log
            .iter()
            .find(|e| e.kind == "pair" && e.result == "reverted")
            .expect("an execution log line");
        assert_eq!(
            (row.owner.as_str(), row.coin.as_str(), row.ok),
            (format!("pair#{id}").as_str(), "@1", false)
        );
        assert!(text.ends_with(&row.detail), "{}", row.detail);
        // the journal: the spot bought and sold back, and the carry once the stream is complete
        // past its end (live: the user stream's watermark)
        core.fills_watermark_ms = now_ms() + 3_000;
        core.journal_finished_tasks(now_ms());
        let data = crate::journal::read(&path, crate::journal::JOURNAL_LIMIT);
        let fills: Vec<(bool, f64, &str)> = data
            .fills
            .iter()
            .map(|f| (f.fill.is_buy, f.fill.sz, f.fill.owner.as_str()))
            .collect();
        let owner = format!("engine#{id}");
        assert_eq!(
            fills,
            [(true, 5.0, owner.as_str()), (false, 4.99, owner.as_str())]
        );
        let tools: Vec<&str> = data.fills.iter().map(|f| f.fill.tool.as_str()).collect();
        assert_eq!(tools, ["carry", "carry"], "the tool beside the number");
        assert_eq!(data.tasks.len(), 1, "{:?}", data.tasks);
        assert_eq!(
            (data.tasks[0].id, data.tasks[0].kind),
            (u64::from(id), crate::journal::TaskKind::Carry)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The perp hedge is refused and the spot cannot be sold back (no bid for 10 s): the pair
    /// fails holding it, and the user is told wherever the desk is open - a Critical alert with the
    /// exact dollars left unhedged and what to do, and a line in the execution log.
    #[test]
    fn failed_unwind_alert_names_the_gap() {
        let (core, _rx, id) = carry_with_failed_unwind();
        assert_eq!(core.pairs[&id].state(), PairState::Failed);
        // 4.998 held, valued at the ask that is left (no mid): never $0
        let text = format!("pair#{id} failed: hedge rejected: Insufficient margin to place order. asset=0 - could not sell the spot back: no bid on SOAK0/USDC to close at for 10 s - LEGS ARE IMBALANCED, $50.13 unhedged - sell what is left with Unwind on the pair's card or FLATTEN ALL");
        let alerts: Vec<&str> = core
            .alerts
            .iter()
            .filter(|a| a.level == AlertLevel::Critical)
            .map(|a| a.message.as_str())
            .collect();
        assert!(alerts.contains(&text.as_str()), "{alerts:?}");
        assert!(core.exec_log.iter().any(|e| e.kind == "pair"
            && e.result == "failed"
            && !e.ok
            && e.detail.contains("$50.13 unhedged")));
    }

    /// FLATTEN ALL then sells the failed carry's spot as well, instead of leaving it out (while the
    /// sweep would buy back any perp short of it): the pair closes what it still holds.
    #[test]
    fn flatten_all_closes_failed_carry() {
        let (mut core, mut rx, id) = carry_with_failed_unwind();
        assert!(core.pairs[&id].is_terminal() && core.pairs[&id].holds_position());
        core.on_ws(WsEvent::Book(synthetic_book("@1", 10.02, 3)));
        let held = TokenBalance {
            coin: "SOAK0".into(),
            token: 1,
            total: 5.0,
            hold: 0.0,
            entry_ntl: 50.0,
        };
        core.balance = Some(AccountBalance {
            spot: vec![held],
            ..AccountBalance::default()
        });
        let summary = core
            .on_api(ApiRequest::FlattenAll {
                sell_spot: Some(true),
            })
            .unwrap();
        assert_eq!(summary["pairs_closing"], 1, "{summary}");
        run(&mut core, &mut rx);
        let sold: Vec<&str> = core
            .exec_log
            .iter()
            .filter(|e| e.coin == "@1" && e.kind == "ioc")
            .map(|e| e.detail.as_str())
            .collect();
        assert!(sold.iter().any(|d| d.starts_with("SELL 4.99 ")), "{sold:?}");
    }

    /// The texts of one state push that a person reads: task events and reasons, the execution
    /// log, the alerts.
    fn texts_shown(core: &Core) -> Vec<String> {
        let mut listener = core.ui.subscribe();
        core.push_state(now_ms());
        let state: Value = serde_json::from_str(&listener.try_recv().unwrap()).unwrap();
        let mut texts = Vec::new();
        for task in state["chases"]
            .as_array()
            .unwrap()
            .iter()
            .chain(state["pairs"].as_array().unwrap())
        {
            texts.extend(
                task["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(|e| e["text"].as_str().map(String::from)),
            );
            texts.extend(task["reason"].as_str().map(String::from));
        }
        for row in state["exec_log"].as_array().unwrap() {
            texts.extend(
                ["detail", "result"]
                    .iter()
                    .filter_map(|key| row[key].as_str().map(String::from)),
            );
        }
        texts.extend(
            state["alerts"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|a| a["message"].as_str().map(String::from)),
        );
        texts
    }

    #[test]
    fn spot_coin_shown_by_name_in_texts() {
        let (core, _rx) = spot_core();
        let shown = |text: &str| core.shown(text.to_string());
        assert_eq!(
            shown("closed 9.98 @1 @ 10.02"),
            "closed 9.98 SOAK0/USDC @ 10.02"
        );
        assert_eq!(
            shown("@1: the remaining 0.4 is below the $10 minimum"),
            "SOAK0/USDC: the remaining 0.4 is below the $10 minimum"
        );
        assert_eq!(
            shown("a ladder is not available on a spot market (@1)."),
            "a ladder is not available on a spot market (SOAK0/USDC)."
        );
        assert_eq!(shown("@1 and @1"), "SOAK0/USDC and SOAK0/USDC");
        assert_eq!(shown("\u{b7} @1 \u{b7}"), "\u{b7} SOAK0/USDC \u{b7}");
        // prices next to an @, other markets, words
        for kept in [
            "bbo was 10.0@10.02.",
            "@1.5 apart",
            "@12 is not loaded",
            "x@1",
            "@1abc",
            "a_@1",
            "@",
            "@@",
            "no coin",
        ] {
            assert_eq!(shown(kept), kept);
        }
    }

    /// What reaches a person names the spot pair `SOAK0/USDC`, never its wire coin `@1`: the
    /// execution log, a task's events and reason, alerts and refusals. The `coin` fields stay
    /// the wire name.
    #[test]
    fn spot_pair_named_in_every_text() {
        let (mut core, mut rx) = spot_core();
        core.selected = "@1".into();
        core.on_api(ApiRequest::PaperDemo { coin: None }).unwrap();
        run(&mut core, &mut rx);
        core.on_api(ApiRequest::CancelMarket { coin: "@1".into() })
            .unwrap();
        core.on_api(ApiRequest::PairStart(carry_params(100.0)))
            .unwrap();
        run(&mut core, &mut rx);
        core.alert(AlertLevel::Info, "@1", "closed 9.98 @1 @ 10.02".into());
        let texts = texts_shown(&core);
        for wanted in [
            "Smart Maker BUY $1000 SOAK0/USDC",
            "cancel SOAK0/USDC:",
            "start BUY",
            "open carry: buy",
            "closed 9.98 SOAK0/USDC @ 10.02",
        ] {
            assert!(
                texts.iter().any(|t| t.contains(wanted)),
                "{wanted}: {texts:?}"
            );
        }
        assert!(
            texts
                .iter()
                .any(|t| t.starts_with("start BUY") && t.ends_with("SOAK0/USDC")),
            "{texts:?}"
        );
        assert!(
            texts.iter().all(|t| core.shown(t.clone()) == *t),
            "a wire coin left: {texts:?}"
        );
        assert_eq!(
            core.alerts.back().map(|a| a.coin.as_str()),
            Some("@1"),
            "the field stays the wire name"
        );
        assert!(core.exec_log.iter().any(|e| e.coin == "@1"));
        // a refusal goes back with the name too
        core.reduce_only.insert("@1".into());
        let (reply, answer) = oneshot::channel();
        core.handle(CoreMsg::Api(
            ApiRequest::PairStart(carry_params(100.0)),
            reply,
        ));
        let refused = answer.blocking_recv().unwrap().unwrap_err();
        assert_eq!(refused, "HIP-3 Guard has SOAK0/USDC in reduce-only mode");
    }

    /// Export Session CSV names a spot pair as the desk does, and its wire coin is defused like
    /// in the journal's export: a cell starting with `@` runs as a formula in a spreadsheet.
    #[test]
    fn session_csv_names_spot_pairs_and_defuses_formulas() {
        let (mut core, mut rx) = spot_core();
        place(&mut core, true, "10.2", "20", Tif::Ioc, false);
        run(&mut core, &mut rx);
        let csv = fills_csv(&core.fill_journal, &core.funding.session);
        let lines: Vec<&str> = csv.lines().collect();
        assert!(
            lines[0].starts_with("time_utc,trade_id,market,name,owner,side,"),
            "{csv}"
        );
        assert!(lines[1].contains(",'@1,SOAK0/USDC,manual,BUY,"), "{csv}");
        assert!(
            lines.iter().all(|line| line
                .split(',')
                .all(|cell| !cell.starts_with(['=', '+', '@', '\t']))),
            "{csv}"
        );
    }

    /// (v1.2.2) LIVE, a Unified account with $12.27 free, its leverage on the perp 4x on
    /// Hyperliquid. Up to the acceptance run of this version the desk read a market's leverage
    /// only when the market was selected in the asset header; until then the preview of a carry
    /// counted the short's margin at the ticket's default (10x at most), called the funds enough
    /// and START passed. Now a live carry has no leverage until the exchange has told one: the
    /// preview names no margin and says why, START is refused with the same sentence, and with
    /// the 4x read the same carry is short by $1.38.
    #[test]
    fn live_carry_counts_its_margin_at_the_leverage_read_from_the_exchange() {
        let (mut core, _rx) = spot_core();
        core.exec_mode = ExecMode::Live;
        let spot = json!({ "balances": [{ "coin": "USDC", "token": 0, "total": "12.27", "hold": "0.0", "entryNtl": "0.0" }] });
        core.balance = Some(hl_core::account::aggregate(
            AccountMode::Unified,
            &[],
            Some(&spot),
        ));
        let read = |core: &mut Core, value: u32, requested_ms: u64| {
            core.handle(CoreMsg::LeverageRead {
                coin: "SOAK0".into(),
                setting: LeverageSetting { value, cross: true },
                requested_ms,
            })
        };
        // the ticket still has its default for the market; the carry does not take it
        assert_eq!(core.leverage_of("SOAK0").1, "default");
        // $11 a leg is 1.09 of the token: $10.92 on spot, $10.90 on the perp
        let unread = core.carry_preview("@1", "SOAK0", 11.0).unwrap();
        assert!(
            unread["leverage"].is_null() && unread["perp_margin_usd"].is_null(),
            "no leverage and no margin at a guess: {unread}"
        );
        assert_eq!(
            (
                unread["leverage_source"].as_str(),
                unread["funds_ok"].as_bool(),
                unread["account_mode"].as_str()
            ),
            (Some("unread"), Some(false), Some("unified")),
            "{unread}"
        );
        let waiting = "The account's leverage on SOAK0 is being read from Hyperliquid: the perp margin of a carry is counted at it - START opens once it is read";
        assert_eq!(unread["reason"], waiting);
        let refused = core
            .on_api(ApiRequest::PairStart(carry_params(11.0)))
            .expect_err("START is closed");
        assert_eq!(refused, waiting);
        assert!(core.pairs.is_empty() && core.paper.orders().next().is_none());
        // the read failed: the sentence names the failure, START stays closed
        core.handle(CoreMsg::LeverageUnread {
            coin: "SOAK0".into(),
            error: "HTTP 502".into(),
            rate_limited: false,
        });
        let failed = core.carry_plan("@1", "SOAK0", 11.0).unwrap();
        assert_eq!(
            failed.reason.as_deref(),
            Some("The account's leverage on SOAK0 could not be read from Hyperliquid (HTTP 502): the perp margin of a carry is counted at it, so nothing starts until it is read - the desk asks again")
        );
        assert_eq!(failed.value["leverage_source"], "unread");
        // what Hyperliquid answers: the account's own 4x
        read(&mut core, 4, now_ms());
        assert_eq!(core.leverage_of("SOAK0").1, "account");
        let preview = core.carry_preview("@1", "SOAK0", 11.0).unwrap();
        assert_eq!(
            (
                preview["leverage"].as_u64(),
                preview["leverage_source"].as_str(),
                preview["funds_ok"].as_bool()
            ),
            (Some(4), Some("account"), Some(false)),
            "{preview}"
        );
        assert!(
            (preview["perp_margin_usd"].as_f64().unwrap() - 2.725).abs() < 1e-9,
            "{preview}"
        );
        let reason = core
            .on_api(ApiRequest::PairStart(carry_params(11.0)))
            .expect_err("START is refused: the funds are short at 4x");
        assert!(
            reason.starts_with(
                "The Unified balance is short by $1.38: the carry needs $13.65 ($10.92 for the spot leg and $2.7"
            ) && reason.ends_with("of perp margin) and $12.27 is free - add USDC or lower the size"),
            "{reason}"
        );
        // raised to 20x on the exchange and read again: $0.545 of margin, the funds are enough
        read(&mut core, 20, now_ms() + 1);
        let enough = core.carry_preview("@1", "SOAK0", 11.0).unwrap();
        assert_eq!(
            (enough["leverage"].as_u64(), enough["funds_ok"].as_bool()),
            (Some(20), Some(true)),
            "{enough}"
        );
        assert!(enough["reason"].is_null(), "{enough}");
        // an answer to a read sent before the one the desk holds changes nothing
        read(&mut core, 3, now_ms() - 5_000);
        assert_eq!(
            core.carry_preview("@1", "SOAK0", 11.0).unwrap()["leverage"],
            20
        );
    }

    /// (v1.2.2) How long a live carry trusts a reading of the account's leverage: two minutes.
    /// The preview and START ask again after one (every 3 s at most while no answer comes), so
    /// an open form never gets to two; a reading older than that is none, whatever it said. A
    /// change the exchange confirmed (`updateLeverage`) is a reading as of that moment. PAPER has
    /// no account on the exchange: its carry counts the paper session's leverage as before.
    #[test]
    fn live_carry_reads_the_leverage_again_and_drops_a_reading_two_minutes_old() {
        let (mut core, _rx) = spot_core();
        core.exec_mode = ExecMode::Live;
        let spot = json!({ "balances": [{ "coin": "USDC", "token": 0, "total": "500", "hold": "0.0", "entryNtl": "0.0" }] });
        core.balance = Some(hl_core::account::aggregate(
            AccountMode::Unified,
            &[],
            Some(&spot),
        ));
        let now = now_ms();
        let known = |core: &mut Core, age_ms: u64| {
            core.leverage.insert(
                "SOAK0".into(),
                LeverageSetting {
                    value: 4,
                    cross: true,
                },
            );
            core.leverage_known_ms.insert("SOAK0".into(), now - age_ms);
        };
        // nothing read, nothing asked: due
        assert!(core.carry_leverage_due("SOAK0", now));
        // asked a second ago: not again yet; four seconds ago: again
        core.leverage_ask
            .insert("SOAK0".into(), (now - 1_000, None));
        assert!(!core.carry_leverage_due("SOAK0", now));
        core.leverage_ask.insert(
            "SOAK0".into(),
            (now - CARRY_LEVERAGE_RETRY_MS - 1_000, None),
        );
        assert!(core.carry_leverage_due("SOAK0", now));
        // read 59 s ago: not due, and the carry counts at it
        known(&mut core, CARRY_LEVERAGE_REFRESH_MS - 1_000);
        assert!(!core.carry_leverage_due("SOAK0", now));
        assert_eq!(core.carry_leverage("SOAK0", now), Ok((4, "account")));
        // read 61 s ago: asked for again, still counted at (START stays open while the answer travels)
        known(&mut core, CARRY_LEVERAGE_REFRESH_MS + 1_000);
        assert!(core.carry_leverage_due("SOAK0", now));
        assert_eq!(core.carry_leverage("SOAK0", now), Ok((4, "account")));
        // ...and a read that fails meanwhile does not take a reading of 61 s away
        core.leverage_ask
            .insert("SOAK0".into(), (now, Some("HTTP 429".into())));
        assert_eq!(core.carry_leverage("SOAK0", now), Ok((4, "account")));
        core.leverage_ask.clear();
        // read 121 s ago: no leverage, START closed with the reason, the preview names no margin
        known(&mut core, CARRY_LEVERAGE_MAX_AGE_MS + 1_000);
        assert_eq!(
            core.carry_leverage("SOAK0", now),
            Err("The account's leverage on SOAK0 was last read from Hyperliquid 2 min ago and is being read again: the perp margin of a carry is counted at it - START opens once it is read".to_string())
        );
        let old = core.carry_preview("@1", "SOAK0", 100.0).unwrap();
        assert_eq!(
            (old["leverage_source"].as_str(), old["funds_ok"].as_bool()),
            (Some("unread"), Some(false)),
            "{old}"
        );
        let refused = core
            .on_api(ApiRequest::PairStart(carry_params(100.0)))
            .expect_err("START is closed on a reading two minutes old");
        assert!(
            refused.starts_with("The account's leverage on SOAK0 was last read from Hyperliquid"),
            "{refused}"
        );
        // a change the exchange confirmed is a reading of this moment
        let (reply, _answer) = oneshot::channel();
        core.handle(CoreMsg::LeverageDone {
            coin: "SOAK0".into(),
            requested: LeverageSetting {
                value: 5,
                cross: true,
            },
            result: Ok(80.0),
            sign_us: None,
            reply,
        });
        assert_eq!(core.carry_leverage("SOAK0", now_ms()), Ok((5, "account")));
        assert!(!core.carry_leverage_due("SOAK0", now_ms()));
        let live = core.carry_preview("@1", "SOAK0", 100.0).unwrap();
        assert_eq!(
            (
                live["leverage"].as_u64(),
                live["leverage_source"].as_str(),
                live["funds_ok"].as_bool()
            ),
            (Some(5), Some("account"), Some(true)),
            "{live}"
        );
        // an offline core sends nothing: asking is not recorded as asked
        core.leverage_known_ms.clear();
        core.carry_leverage_wanted("SOAK0", now_ms());
        assert!(core.leverage_ask.is_empty());
        // PAPER: the paper session's leverage (the default until it is set), no reading needed
        let (mut paper, _rx) = spot_core();
        let preview = paper.carry_preview("@1", "SOAK0", 100.0).unwrap();
        assert_eq!(
            (
                preview["leverage"].as_u64(),
                preview["leverage_source"].as_str(),
                preview["funds_ok"].as_bool()
            ),
            (Some(10), Some("paper"), Some(true)),
            "{preview}"
        );
        assert!(!paper.leverage_known_ms.contains_key("SOAK0"));
        paper.carry_leverage_wanted("SOAK0", now_ms());
        assert!(
            paper.leverage_ask.is_empty(),
            "PAPER asks the exchange nothing"
        );
    }

    /// (1.2.3) The read of a carry's leverage (`activeAssetData`, 20 of the 1,200 weight a minute
    /// of an address) backed off by nothing: with a page asking every few seconds and an exchange
    /// that did not answer, a desk asked every 3 s - 400 a minute. Now each ask that gets no answer
    /// doubles the wait (3, 6, 12, 24, 48 s), at most a minute; an answer, START, or a form that
    /// was closed and opened anew starts over at 3 s.
    #[test]
    fn the_leverage_read_backs_off_while_nothing_answers_and_starts_over_when_it_should() {
        assert_eq!(
            (0..=9).map(leverage_retry_wait_ms).collect::<Vec<_>>(),
            [3_000, 3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000, 60_000, 60_000]
        );
        let live = || {
            let (mut core, _rx) = spot_core();
            core.exec_mode = ExecMode::Live;
            core
        };
        let unread = |core: &mut Core, rate_limited: bool| {
            core.handle(CoreMsg::LeverageUnread {
                coin: "SOAK0".into(),
                error: if rate_limited {
                    "rate limited by Hyperliquid (HTTP 429)"
                } else {
                    "HTTP 502"
                }
                .into(),
                rate_limited,
            })
        };
        // Ten minutes of a page that asks every second against an exchange that never answers.
        let mut core = live();
        let t0 = now_ms();
        let mut asks = Vec::new();
        for second in 0..600u64 {
            let now = t0 + second * 1_000;
            core.note_leverage_wanted("SOAK0", now);
            if core.carry_leverage_due("SOAK0", now) {
                core.note_leverage_asked("SOAK0", now);
                unread(&mut core, false);
                asks.push(second);
            }
        }
        assert_eq!(
            asks,
            [0, 3, 9, 21, 45, 93, 153, 213, 273, 333, 393, 453, 513, 573],
            "14 asks in ten minutes (the 3 s rule asked 200 times)"
        );
        // the preview says, as it did, that the leverage is unread and why
        assert!(core
            .carry_leverage("SOAK0", t0 + 600_000)
            .unwrap_err()
            .contains("could not be read from Hyperliquid (HTTP 502)"));
        // an answer ends it: the reading is fresh for a minute, then asked again at the short interval
        core.handle(CoreMsg::LeverageRead {
            coin: "SOAK0".into(),
            setting: LeverageSetting {
                value: 4,
                cross: true,
            },
            requested_ms: t0 + 600_000,
        });
        assert!(!core.leverage_retry.contains_key("SOAK0"));
        let again = t0 + 600_000 + CARRY_LEVERAGE_REFRESH_MS + 1_000;
        assert!(core.carry_leverage_due("SOAK0", again));
        core.note_leverage_asked("SOAK0", again);
        unread(&mut core, false);
        assert!(!core.carry_leverage_due("SOAK0", again + 2_999));
        assert!(
            core.carry_leverage_due("SOAK0", again + 3_000),
            "3 s again, not the minute it had grown to"
        );

        // A form closed and opened anew starts over; one that keeps asking does not.
        let four_failed_asks = || {
            let mut core = live();
            let t0 = now_ms();
            for second in [0u64, 3, 9, 21] {
                core.note_leverage_wanted("SOAK0", t0 + second * 1_000);
                assert!(core.carry_leverage_due("SOAK0", t0 + second * 1_000));
                core.note_leverage_asked("SOAK0", t0 + second * 1_000);
                unread(&mut core, false);
            }
            (core, t0)
        };
        let (mut core, t0) = four_failed_asks();
        core.note_leverage_wanted("SOAK0", t0 + 30_000);
        assert_eq!(
            core.leverage_retry["SOAK0"].asks, 4,
            "9 s since the page last asked: the same form"
        );
        assert!(
            !core.carry_leverage_due("SOAK0", t0 + 30_000),
            "24 s after the fourth ask"
        );
        let (mut core, t0) = four_failed_asks();
        core.note_leverage_wanted("SOAK0", t0 + 36_000);
        assert_eq!(
            core.leverage_retry["SOAK0"].asks, 0,
            "nobody asked for 15 s: the form was closed"
        );
        assert!(
            core.carry_leverage_due("SOAK0", t0 + 36_000),
            "the 24 s it had grown to are forgotten"
        );
        // START is a person asking now: it starts over as well
        let mut core = live();
        let t0 = now_ms();
        for second in [0u64, 3, 9] {
            core.note_leverage_wanted("SOAK0", t0 + second * 1_000);
            core.note_leverage_asked("SOAK0", t0 + second * 1_000);
            unread(&mut core, false);
        }
        assert!(
            !core.carry_leverage_due("SOAK0", t0 + 15_000),
            "12 s after the third ask"
        );
        core.leverage_retry.remove("SOAK0");
        assert!(core.carry_leverage_due("SOAK0", t0 + 15_000));
    }

    /// (1.2.3) After HTTP 429 the next ask also waits for the desk's rate guard: while it is
    /// pushing back (1 s after the first 429, then 2, 4, 8 ...) nothing is asked. A read that failed
    /// for another reason does not wait for it.
    #[test]
    fn a_leverage_read_answered_with_429_waits_for_the_rate_guard() {
        let (mut core, _rx) = spot_core();
        core.exec_mode = ExecMode::Live;
        let t = now_ms();
        core.note_leverage_wanted("SOAK0", t);
        core.note_leverage_asked("SOAK0", t);
        core.handle(CoreMsg::LeverageUnread {
            coin: "SOAK0".into(),
            error: "rate limited by Hyperliquid (HTTP 429)".into(),
            rate_limited: true,
        });
        // the guard has been pushed back four times: 1, 2, 4, 8 s
        for _ in 0..4 {
            core.limiter.on_rate_limited(t);
        }
        assert!(core.limiter.is_backing_off(t + 7_900));
        assert!(
            !core.carry_leverage_due("SOAK0", t + 3_000),
            "its own 3 s are over, the guard's 8 are not"
        );
        assert!(!core.carry_leverage_due("SOAK0", t + 7_900));
        assert!(core.carry_leverage_due("SOAK0", t + 8_100));
        // a failure of another kind asks again as the doubling says, guard or no guard
        core.handle(CoreMsg::LeverageUnread {
            coin: "SOAK0".into(),
            error: "HTTP 502".into(),
            rate_limited: false,
        });
        assert!(core.carry_leverage_due("SOAK0", t + 3_000));
    }
}

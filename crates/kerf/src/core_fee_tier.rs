// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Volume-Tiered VIP, the desk's side: what the account's tier is, read from Hyperliquid off the
//! hot path, kept next to the config, and handed to the order path as a plain value.
//!
//! The rule is hl-core's (`builder::effective_builder_f`): Standard below $25M of 14-day volume,
//! Pro from $25M, Desk from $100M, and for Pro and Desk an account bound to the referral code KERF
//! (below the program's $1B cap) sends its orders with no `builder` field at all. Two reads feed it
//! for the active account - `referral` (the code it is bound to, `cumVlm`) and `userFees` (the last
//! 14 daily volumes) - at start once the markets are read, then about every ten minutes, with a
//! growing wait after a failure, never while the minute's REST weight is heavy, and never while
//! the exchange has just answered 429 to this desk. The numbers are kept in
//! `kerf-fee-tier.json`, so a restart begins from them; numbers older than a day, or none, are the
//! Standard tier.
//!
//! Stamping an order reads `Core::fee_standing`, a `Copy` value made here (see
//! `FeeStamp::standing`): no lock, no I/O, no allocation on the order path.

use super::accounts_desk::{bounded_info, Unread};
use super::*;
use crate::schema::{read_json, write_json, Loaded};
use hl_core::builder::{FeeStanding, KERF_REFERRAL_CODE, KERF_REFERRAL_URL, REFERRAL_CAP_USD};

pub(super) const FILE: &str = "kerf-fee-tier.json";
const FILE_VERSION: u32 = 1;
/// Accounts kept in the file (the newest ones).
const KEPT_ACCOUNTS: usize = 16;
/// The numbers are read again this often.
pub(super) const REFRESH_MS: u64 = 600_000;
/// Numbers older than this are not trusted: the Standard tier.
pub(super) const TRUST_MS: u64 = 24 * 3_600_000;
/// The view calls the numbers stale this long after they were due.
const STALE_GRACE_MS: u64 = 120_000;
/// The first wait after a failed read, doubled each time up to `REFRESH_MS`.
const RETRY_FIRST_MS: u64 = 30_000;
/// One read of the exchange, at most.
const READ_DEADLINE: Duration = Duration::from_secs(15);
/// What a read costs of the IP address's REST weight: `referral` and `userFees`, 20 each.
const READ_WEIGHT: u32 = 40;
/// The reads wait this long after the exchange answered 429 to anything of this desk.
const YIELD_AFTER_429_MS: u64 = 60_000;

/// What was read for an account.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Numbers {
    /// sum of the last 14 days of `dailyUserVlm` (`userCross + userAdd`), USD
    pub vol_14d_usd: f64,
    /// `referral.cumVlm`, USD
    pub cum_vlm_usd: f64,
    /// the code the account is bound to (`referral.referredBy.code`)
    pub referred_by: Option<String>,
    /// when it was read, ms
    pub updated_ms: u64,
}

impl Numbers {
    pub(super) fn is_kerf_referral(&self) -> bool {
        self.referred_by
            .as_deref()
            .is_some_and(|code| code.trim().eq_ignore_ascii_case(KERF_REFERRAL_CODE))
    }

    fn standing(&self) -> FeeStanding {
        FeeStanding::new(self.vol_14d_usd, self.is_kerf_referral(), self.cum_vlm_usd)
    }
}

/// The standing the order path uses at `now`: the numbers, or Standard when there are none, when
/// they are older than a day, or when their clock reads from the future.
pub(super) fn standing_at(numbers: Option<&Numbers>, now: u64) -> FeeStanding {
    match numbers {
        Some(n) if n.updated_ms <= now.saturating_add(3_600_000) && trusted_at(n, now) => {
            n.standing()
        }
        _ => FeeStanding::STANDARD,
    }
}

fn trusted_at(numbers: &Numbers, now: u64) -> bool {
    now.saturating_sub(numbers.updated_ms) <= TRUST_MS
}

/// State of the reader on the core.
#[derive(Debug, Default)]
pub(super) struct FeeTierState {
    pub(super) numbers: Option<Numbers>,
    /// the last read failed
    failed: bool,
    next_read_ms: u64,
    retry_ms: u64,
    in_flight: bool,
    /// when the numbers stop being trusted
    distrust_at_ms: Option<u64>,
}

fn number(value: &Value) -> Option<f64> {
    match value {
        Value::String(text) => text.trim().parse::<f64>().ok(),
        Value::Number(n) => n.as_f64(),
        _ => None,
    }
    .filter(|v| v.is_finite())
}

/// `referral`: the code the account is bound to (`None`: no code) and the cumulative volume.
/// `None` when the answer has no cumulative volume (it is not an answer about an account).
pub(super) fn parse_referral(answer: &Value) -> Option<(Option<String>, f64)> {
    let cum = number(&answer["cumVlm"])?;
    let code = answer["referredBy"]["code"]
        .as_str()
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .map(str::to_string);
    Some((code, cum))
}

/// `userFees`: the sum of the last 14 daily volumes, `userCross + userAdd`. `None` when the answer
/// has no list of daily volumes.
pub(super) fn parse_vol_14d(answer: &Value) -> Option<f64> {
    let days = answer["dailyUserVlm"].as_array()?;
    let total: f64 = days
        .iter()
        .rev()
        .take(14)
        .map(|day| {
            number(&day["userCross"]).unwrap_or(0.0) + number(&day["userAdd"]).unwrap_or(0.0)
        })
        .sum();
    Some(total)
}

/// Both reads for `owner`, each ended by the deadline. Both must answer: a volume without the
/// referral (or the other way round) is not enough to say the order goes without its fee.
pub(super) async fn read_numbers(
    client: &HlClient,
    owner: Address,
) -> Result<(Option<String>, f64, f64), String> {
    let user = owner.to_hex();
    // (the start has just read the fees of this address for its rates)
    let known = hl_core::hip3::recent_user_fees(client, &owner, 10_000);
    let fees = async {
        match known {
            Some(fees) => Ok(fees),
            None => {
                let ask = json!({ "type": "userFees", "user": user });
                bounded_info(client, ask, READ_DEADLINE).await
            }
        }
    };
    let (referral, fees) = futures_util::join!(
        bounded_info(
            client,
            json!({ "type": "referral", "user": user }),
            READ_DEADLINE
        ),
        fees,
    );
    let say = |what: &str, why: Unread| match why {
        Unread::TimedOut => format!("{what} did not answer within {} s", READ_DEADLINE.as_secs()),
        Unread::Queued => {
            format!("{what} was not asked: the requests KERF may send this minute are used up")
        }
        Unread::Failed(error) => format!("{what}: {error}"),
    };
    let referral = referral.map_err(|why| say("referral", why))?;
    let fees = fees.map_err(|why| say("userFees", why))?;
    let (code, cum) =
        parse_referral(&referral).ok_or("referral has no cumulative volume in its answer")?;
    let vol = parse_vol_14d(&fees).ok_or("userFees has no daily volumes in its answer")?;
    Ok((code, cum, vol))
}

pub(super) fn cache_key(network: Network, address: &Address) -> String {
    format!("{network}:{}", address.to_hex())
}

type Store = BTreeMap<String, Numbers>;

/// The numbers kept for an account; `Err`: the file could not be used (it was set aside).
pub(super) fn load_cache(dir: &std::path::Path, key: &str) -> (Option<Numbers>, Option<String>) {
    match read_json::<Store>(&dir.join(FILE), FILE_VERSION, |_, data| Ok(data)) {
        Loaded::Missing => (None, None),
        Loaded::Read(mut store) => (store.remove(key), None),
        Loaded::SetAside(why) => (None, Some(why)),
    }
}

/// Keeps `numbers` for `key` next to the others (the newest `KEPT_ACCOUNTS`).
pub(super) fn save_cache(dir: &std::path::Path, key: &str, numbers: &Numbers) {
    let path = dir.join(FILE);
    let mut store = match read_json::<Store>(&path, FILE_VERSION, |_, data| Ok(data)) {
        Loaded::Read(store) => store,
        _ => Store::new(),
    };
    store.insert(key.to_string(), numbers.clone());
    while store.len() > KEPT_ACCOUNTS {
        let oldest = store
            .iter()
            .min_by_key(|(_, n)| n.updated_ms)
            .map(|(key, _)| key.clone());
        match oldest {
            Some(oldest) => store.remove(&oldest),
            None => break,
        };
    }
    if let Err(error) = write_json(&path, FILE_VERSION, &store) {
        tracing::warn!(
            "the fee tier could not be kept in {}: {error}",
            path.display()
        );
    }
}

/// Bps of a builder fee in tenths of a bp (`None`: no field, 0).
fn bps(f: Option<u32>) -> f64 {
    f.map_or(0.0, |f| f as f64 / 10.0)
}

impl Core {
    /// The account whose volume and referral count: its master for a sub-account.
    fn fee_tier_owner(&self) -> Option<Address> {
        match self.account_role {
            AccountRole::SubAccount { master } => Some(master),
            _ => self.user,
        }
    }

    /// At start: the numbers kept on disk for this account, and the first read at once.
    pub(super) fn fee_tier_start(&mut self) {
        if self.offline {
            return;
        }
        let Some(user) = self.user else { return };
        let now = now_ms();
        let (numbers, note) = load_cache(&self.cfg.dir(), &cache_key(self.network, &user));
        if let Some(note) = note {
            tracing::warn!("{note}");
        }
        self.fee_tier.numbers = numbers;
        // numbers read less than a refresh ago (the core before this one in the process read
        // them, or the desk was restarted within ten minutes) are as fresh as a running desk's:
        // the next read comes when it is due, not on top of the start's own reads
        self.fee_tier.next_read_ms = self
            .fee_tier
            .numbers
            .as_ref()
            .map(|n| n.updated_ms)
            .filter(|read| *read <= now && now - *read < REFRESH_MS)
            .map_or(now, |read| read + REFRESH_MS);
        self.refresh_standing(now);
    }

    /// Makes the standing the order path reads from the numbers (and the clock: a day-old read
    /// is no longer trusted). `true` when it changed.
    fn refresh_standing(&mut self, now: u64) -> bool {
        let standing = standing_at(self.fee_tier.numbers.as_ref(), now);
        self.fee_tier.distrust_at_ms = self
            .fee_tier
            .numbers
            .as_ref()
            .map(|n| n.updated_ms.saturating_add(TRUST_MS));
        let changed = standing != self.fee_standing;
        self.fee_standing = standing;
        changed
    }

    /// Every tick: the trust running out, and the next read when it is due. Nothing here is
    /// near an order.
    pub(super) fn fee_tier_tick(&mut self, now: u64) {
        if self
            .fee_tier
            .distrust_at_ms
            .is_some_and(|until| now >= until)
            && self.refresh_standing(now)
        {
            tracing::info!("the fee tier was read more than a day ago: the Standard tier applies until it is read again");
            self.push_hello();
        }
        if self.offline
            || self.user.is_none()
            || self.fee_tier.in_flight
            || now < self.fee_tier.next_read_ms
        {
            return;
        }
        // at start the read waits for the start's own: the meter only counts a request once it
        // is sent, and on the first tick the start's tasks (the markets, the role) may not have
        // sent theirs yet - weighed then, a heavy minute let the read through or not by chance.
        // Once the markets are read, the discovery's weight is on the meter (as for the metadata
        // refresh and `userFees` of `on_tick`): the start reads them in parts, and the read waits
        // for the last (`core_discovery.rs`)
        if self.universe.markets.is_empty() || self.discovery_running() {
            return;
        }
        // the two reads (40 of weight) wait while the minute is heavy: looked at again next tick
        // (the open orders the start left for later go before them)
        if self.first_orders_awaited(now) || !self.ip_room_for(READ_WEIGHT) {
            return;
        }
        // a read yields to trading: not right after a 429
        let limited = self.client.last_rate_limited_ms();
        if limited != 0 && now.saturating_sub(limited) < YIELD_AFTER_429_MS {
            self.fee_tier.next_read_ms = now + 10_000;
            return;
        }
        let Some(owner) = self.fee_tier_owner() else {
            return;
        };
        self.fee_tier.in_flight = true;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let result = read_numbers(&client, owner).await;
            let _ = tx.send(CoreMsg::FeeTier {
                result,
                reply: None,
            });
        });
    }

    /// A read came back (or failed).
    pub(super) fn on_fee_tier(
        &mut self,
        result: Result<(Option<String>, f64, f64), String>,
        reply: Option<Reply>,
    ) {
        let now = now_ms();
        self.fee_tier.in_flight = false;
        let mut changed = false;
        let outcome = match result {
            Ok((referred_by, cum_vlm_usd, vol_14d_usd)) => {
                let numbers = Numbers {
                    vol_14d_usd,
                    cum_vlm_usd,
                    referred_by,
                    updated_ms: now,
                };
                self.fee_tier.numbers = Some(numbers.clone());
                self.fee_tier.failed = false;
                self.fee_tier.retry_ms = 0;
                self.fee_tier.next_read_ms = now + REFRESH_MS;
                let before = self.fee_standing.tier();
                changed = self.refresh_standing(now);
                if before != self.fee_standing.tier() {
                    tracing::info!(
                        "fee tier {:?} -> {:?} (14-day volume ${:.0}, referral {})",
                        before,
                        self.fee_standing.tier(),
                        numbers.vol_14d_usd,
                        numbers.referred_by.as_deref().unwrap_or("none")
                    );
                }
                if let (Some(user), false) = (self.user, self.offline) {
                    let (dir, key) = (self.cfg.dir(), cache_key(self.network, &user));
                    tokio::task::spawn_blocking(move || save_cache(&dir, &key, &numbers));
                }
                Ok(())
            }
            Err(why) => {
                self.fee_tier.failed = true;
                self.fee_tier.retry_ms = match self.fee_tier.retry_ms {
                    0 => RETRY_FIRST_MS,
                    wait => (wait * 2).min(REFRESH_MS),
                };
                self.fee_tier.next_read_ms = now + self.fee_tier.retry_ms;
                tracing::warn!(
                    "the fee tier could not be read ({why}); trying again in {} s",
                    self.fee_tier.retry_ms / 1_000
                );
                Err(why)
            }
        };
        if let Some(reply) = reply {
            let _ = reply.send(match outcome {
                Ok(()) => Ok(self.fee_tier_view(now)),
                Err(why) => Err(format!(
                    "Hyperliquid accepted the code, but the tier could not be read again ({why}). It shows within ten minutes."
                )),
            });
        }
        if changed {
            self.push_hello();
        }
    }

    /// `GET /api/fee-tier` (`FeeTierView` in the page's `feeTier.ts`).
    pub(super) fn fee_tier_view(&self, now: u64) -> Value {
        let standing = self.fee_standing;
        let (f, f_growth) = (
            standing.fee(false).tenths_bps(),
            standing.fee(true).tenths_bps(),
        );
        let numbers = self.fee_tier.numbers.as_ref();
        let paper = self.user.is_none();
        let known = numbers.filter(|_| !paper);
        let stale = !paper
            && (self.fee_tier.failed
                || known.is_none_or(|n| {
                    now.saturating_sub(n.updated_ms) > REFRESH_MS + STALE_GRACE_MS
                }));
        json!({
            "tier": standing.tier(),
            "vol_14d_usd": known.map(|n| n.vol_14d_usd),
            "cum_vlm_usd": known.map(|n| n.cum_vlm_usd),
            "is_kerf_referral": known.is_some_and(Numbers::is_kerf_referral),
            "referred_by": known.and_then(|n| n.referred_by.clone()),
            "can_set_referrer": known.is_none_or(|n| n.referred_by.is_none()),
            "effective_f": f,
            "effective_f_growth": f_growth,
            "effective_bps": bps(f),
            "effective_bps_growth": bps(f_growth),
            "cap_reached": known.is_some_and(|n| n.cum_vlm_usd >= REFERRAL_CAP_USD as f64),
            "updated_ms": known.map(|n| n.updated_ms),
            "stale": stale,
            "source": if paper { "paper" } else { "exchange" },
        })
    }

    /// `POST /api/referral/apply`: binds the referral code KERF to the account through the agent
    /// (`setReferrer`). Only in a LIVE session, only that code, only on the person's click: the
    /// route is the desk's own page's. The answer is the tier read again.
    pub(super) fn referral_apply(&mut self, code: String, reply: Reply) {
        if !code.trim().eq_ignore_ascii_case(KERF_REFERRAL_CODE) {
            let _ = reply.send(Err(format!(
                "only the code {KERF_REFERRAL_CODE} can be applied here; to use another one, open {KERF_REFERRAL_URL}"
            )));
            return;
        }
        if self.exec_mode != ExecMode::Live || self.offline {
            let _ = reply.send(Err(format!(
                "switch to LIVE to bind the code; or open {KERF_REFERRAL_URL}"
            )));
            return;
        }
        let Some(agent) = self.agent.clone() else {
            let _ = reply.send(Err(format!(
                "no agent wallet is loaded, so the code cannot be bound from here; open {KERF_REFERRAL_URL}"
            )));
            return;
        };
        match self.account_role {
            AccountRole::Unknown => {
                let _ = reply.send(Err(
                    "verifying the account with Hyperliquid - retry in a moment".into(),
                ));
                return;
            }
            AccountRole::Unsupported(reason) => {
                let _ = reply.send(Err(reason.into()));
                return;
            }
            AccountRole::Master | AccountRole::SubAccount { .. } => {}
        }
        // what is known already: bound to KERF (nothing to send), or to another code (one referrer
        // only: the exchange would refuse it)
        if let Some(numbers) = self.fee_tier.numbers.as_ref() {
            if numbers.is_kerf_referral() {
                let _ = reply.send(Ok(self.fee_tier_view(now_ms())));
                return;
            }
            if let Some(other) = &numbers.referred_by {
                let _ = reply.send(Err(format!(
                    "this account is already bound to the referral code {other}: Hyperliquid allows one referrer, and it cannot be changed"
                )));
                return;
            }
        }
        // not while an algorithm works: it would put its orders and cancels behind (`core_priority.rs`)
        if let Some(hold) = self.non_trading_hold("setReferrer", now_ms()) {
            let _ = reply.send(Err(hold));
            return;
        }
        // a click is essential (never dropped), but it still counts against the budget
        if let Verdict::Deny { retry_in_ms, .. } =
            self.limiter.check(ActionClass::Essential, now_ms())
        {
            let _ = reply.send(Err(format!("{RATE_GUARD}: retry in {retry_in_ms} ms")));
            return;
        }
        let Some(owner) = self.fee_tier_owner() else {
            let _ = reply.send(Err("no account is bound: bind an account first".into()));
            return;
        };
        self.fee_tier.in_flight = true;
        let (client, tx) = (self.client.clone(), self.tx.clone());
        tokio::spawn(async move {
            let action = Action::SetReferrer {
                code: KERF_REFERRAL_CODE.to_string(),
            };
            // the agent's own master is the account that is bound, so no vault address
            if let Err(error) = client.exchange(&agent, &action).await {
                let words = match error {
                    hl_core::Error::Exchange(text) => {
                        format!("Hyperliquid did not bind the code: {text}")
                    }
                    other => format!("the code could not be sent: {other}"),
                };
                let _ = tx.send(CoreMsg::FeeTierRefused { reply, words });
                return;
            }
            // once more after a moment: the exchange may take a beat to show what it accepted
            let mut result = read_numbers(&client, owner).await;
            if result.is_err() {
                tokio::time::sleep(Duration::from_secs(1)).await;
                result = read_numbers(&client, owner).await;
            }
            let _ = tx.send(CoreMsg::FeeTier {
                result,
                reply: Some(reply),
            });
        });
    }

    /// The exchange refused the code, or it could not be sent.
    pub(super) fn on_fee_tier_refused(&mut self, reply: Reply, words: String) {
        self.fee_tier.in_flight = false;
        let _ = reply.send(Err(words));
    }

    /// The facts the audit prices a fill's fees with, by market the journal names: the taker rate
    /// the exchange charges there now, growth mode and spot. A market the desk does not know
    /// (delisted, on a dex that is not loaded) is left out.
    pub(super) fn tca_markets(&self, coins: &[String]) -> Value {
        let mut known = serde_json::Map::new();
        for coin in coins.iter().take(512) {
            if let Some(market) = self.universe.get(coin) {
                known.insert(
                    coin.clone(),
                    json!({
                        "taker_rate": market.fees.taker,
                        "growth": market.growth_mode,
                        "spot": market.is_spot(),
                    }),
                );
            }
        }
        Value::Object(known)
    }

    /// Whether the account's orders go without a builder code now (a fill without a builder fee
    /// is then no sign that `batchModify` dropped it).
    pub(super) fn fee_waived_now(&self) -> bool {
        self.fee_standing.fee(false).tenths_bps().is_none()
            || self.fee_standing.fee(true).tenths_bps().is_none()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const M: f64 = 1_000_000.0;

    fn numbers(vol: f64, code: Option<&str>, cum: f64, updated_ms: u64) -> Numbers {
        Numbers {
            vol_14d_usd: vol,
            cum_vlm_usd: cum,
            referred_by: code.map(str::to_string),
            updated_ms,
        }
    }

    #[test]
    fn the_answers_are_read_as_the_exchange_words_them() {
        let referral = json!({
            "referredBy": { "referrer": "0x1111111111111111111111111111111111111111", "code": "KERF" },
            "cumVlm": "123456789.5",
            "unclaimedRewards": "0.0",
        });
        assert_eq!(
            parse_referral(&referral),
            Some((Some("KERF".to_string()), 123_456_789.5))
        );
        // not referred: `referredBy` is null
        assert_eq!(
            parse_referral(&json!({ "referredBy": null, "cumVlm": "0.0" })),
            Some((None, 0.0))
        );
        assert_eq!(
            parse_referral(&json!({ "referredBy": { "code": "  " }, "cumVlm": 5 })),
            Some((None, 5.0))
        );
        // no cumulative volume: not an answer about an account
        assert_eq!(parse_referral(&json!({ "referredBy": null })), None);
        assert_eq!(parse_referral(&json!({ "cumVlm": "NaN" })), None);

        // the last 14 of the daily volumes, cross and add both
        let day =
            |cross: &str, add: &str| json!({ "date": "d", "userCross": cross, "userAdd": add });
        let mut days: Vec<Value> = (0..20).map(|_| day("1000000.0", "0.0")).collect();
        // the six oldest are not counted: make them huge
        for old in days.iter_mut().take(6) {
            *old = day("900000000.0", "0.0");
        }
        days[19] = day("1000000.0", "250000.5");
        let fees = json!({ "dailyUserVlm": days });
        assert_eq!(parse_vol_14d(&fees), Some(13.0 * 1_000_000.0 + 1_250_000.5));
        assert_eq!(parse_vol_14d(&json!({ "dailyUserVlm": [] })), Some(0.0));
        // fewer days than 14 are all counted; a row without numbers counts nothing
        assert_eq!(
            parse_vol_14d(&json!({ "dailyUserVlm": [day("5.0", "2.5"), json!({})] })),
            Some(7.5)
        );
        assert_eq!(parse_vol_14d(&json!({})), None);
    }

    #[test]
    fn numbers_are_trusted_for_a_day_and_then_it_is_the_standard_tier() {
        let t0 = 1_800_000_000_000u64;
        let pro_referral = numbers(60.0 * M, Some("kerf"), 5.0 * M, t0);
        assert!(
            pro_referral.is_kerf_referral(),
            "the code is not case-sensitive"
        );
        let fresh = standing_at(Some(&pro_referral), t0 + 3_600_000);
        assert_eq!(fresh.tier(), hl_core::builder::VipTier::Pro);
        assert_eq!(fresh.fee(false).tenths_bps(), None);
        // exactly a day old: still trusted; a millisecond more: Standard
        assert_ne!(
            standing_at(Some(&pro_referral), t0 + TRUST_MS),
            FeeStanding::STANDARD
        );
        assert_eq!(
            standing_at(Some(&pro_referral), t0 + TRUST_MS + 1),
            FeeStanding::STANDARD
        );
        // never read, and numbers from the future (a clock gone wrong), are Standard too
        assert_eq!(standing_at(None, t0), FeeStanding::STANDARD);
        assert_eq!(
            standing_at(Some(&numbers(60.0 * M, None, 0.0, t0 + 10 * 3_600_000)), t0),
            FeeStanding::STANDARD
        );
        // another code is no KERF referral: Pro pays its 0.2 bps
        let other = numbers(60.0 * M, Some("OTHER"), 5.0 * M, t0);
        assert_eq!(
            standing_at(Some(&other), t0).fee(false).tenths_bps(),
            Some(2)
        );
    }

    #[test]
    fn the_numbers_survive_a_restart_on_disk() {
        let dir = std::env::temp_dir().join(format!(
            "kerf-fee-tier-{}-{}",
            std::process::id(),
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = ("mainnet:0xaa", "testnet:0xaa");
        assert_eq!(load_cache(&dir, a), (None, None), "no file yet");
        let first = numbers(30.0 * M, Some("KERF"), 1.0 * M, 1_800_000_000_000);
        save_cache(&dir, a, &first);
        save_cache(&dir, b, &numbers(1.0, None, 0.0, 5));
        assert_eq!(load_cache(&dir, a).0, Some(first.clone()));
        assert_eq!(load_cache(&dir, b).0.map(|n| n.vol_14d_usd), Some(1.0));
        assert_eq!(load_cache(&dir, "mainnet:0xbb"), (None, None));
        // newest wins when it is saved again
        let again = numbers(31.0 * M, None, 2.0 * M, 1_800_000_100_000);
        save_cache(&dir, a, &again);
        assert_eq!(load_cache(&dir, a).0, Some(again));
        // the file keeps the newest 16 accounts only
        for i in 0..20u64 {
            save_cache(
                &dir,
                &format!("mainnet:0x{i:02x}"),
                &numbers(1.0, None, 0.0, 10 + i),
            );
        }
        let text = std::fs::read_to_string(dir.join(FILE)).unwrap();
        assert!(text.contains("\"schema_version\": 1"), "{text}");
        assert!(
            load_cache(&dir, "mainnet:0x00").0.is_none(),
            "the oldest left"
        );
        assert!(load_cache(&dir, "mainnet:0x13").0.is_some());
        // a damaged file is set aside, and the desk starts from nothing
        std::fs::write(dir.join(FILE), "{ not json").unwrap();
        let (none, note) = load_cache(&dir, a);
        assert!(none.is_none() && note.unwrap().contains("damaged"));
        assert!(dir.join(format!("{FILE}.bad")).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A LIVE core with a builder address, the way the wire test of `core.rs` has it, and an
    /// account bound.
    fn core_of(
        mode: ExecMode,
    ) -> (
        Core,
        mpsc::UnboundedReceiver<CoreMsg>,
        broadcast::Receiver<Arc<str>>,
    ) {
        let (mut core, rx, ui) = super::super::offline_core(8);
        core.builder = BuilderConfig::new(
            Address::from_hex("0x8c967E73E7B15087c42A10D344cFf4c96D877f1D").unwrap(),
        );
        core.exec_mode = mode;
        (core, rx, ui)
    }

    fn place(market: &hip3::Market) -> hl_engines::ExecCmd {
        hl_engines::ExecCmd::Place {
            req_id: 1,
            coin: market.coin.clone(),
            asset: market.asset_id,
            is_buy: true,
            px: Decimal::from(10),
            sz: Decimal::from(2),
            tif: hl_core::actions::Tif::Alo,
            reduce_only: false,
            cloid: hl_engines::make_cloid(1, 0, 1),
        }
    }

    /// The wire: what the account's standing puts on the orders of a crypto market and of a
    /// growth-mode HIP-3 market. The numbers come through `on_fee_tier`, as a read does.
    #[test]
    fn the_wire_follows_the_standing_and_only_the_waiver_drops_the_field() {
        let (mut core, _rx, _ui) = core_of(ExecMode::Live);
        let crypto = core.universe.markets[0].clone();
        let growth = core.universe.markets[1].clone();
        assert!(!crypto.growth_mode && growth.growth_mode);
        let builder_f = |core: &Core, market: &hip3::Market| match core
            .build_action(Owner::Twap(1), &place(market))
            .unwrap()
        {
            Action::Order { builder, .. } => builder.map(|b| b.f),
            other => panic!("{other:?}"),
        };
        // nothing read yet: the published rates
        assert_eq!(
            (builder_f(&core, &crypto), builder_f(&core, &growth)),
            (Some(5), Some(2))
        );
        assert_eq!(core.fee_stamp(&crypto.coin).tenths_bps(), 5);
        // (14-day volume, code, cumulative volume, the fee on a crypto and on a growth market)
        type Case = (f64, Option<&'static str>, f64, (Option<u32>, Option<u32>));
        let cases: [Case; 6] = [
            // a Standard account pays the same with or without the code
            (10.0 * M, Some("KERF"), 1.0 * M, (Some(5), Some(2))),
            (30.0 * M, None, 0.0, (Some(2), Some(2))),
            (130.0 * M, Some("OTHER"), 0.0, (Some(1), Some(1))),
            (30.0 * M, Some("KERF"), 5.0 * M, (None, None)),
            (130.0 * M, Some("kerf"), 999.0 * M, (None, None)),
            // the cap is reached
            (130.0 * M, Some("KERF"), 1_000.0 * M, (Some(1), Some(1))),
        ];
        for (vol, code, cum, (crypto_f, growth_f)) in cases {
            core.on_fee_tier(Ok((code.map(str::to_string), cum, vol)), None);
            assert_eq!(
                (builder_f(&core, &crypto), builder_f(&core, &growth)),
                (crypto_f, growth_f),
                "{vol} {code:?} {cum}"
            );
            // the same order from the ticket carries no code at any standing, nor does a
            // person's Smart Maker, split or not
            for owner in [Owner::Manual, Owner::Chase(1), Owner::Router(1)] {
                assert!(matches!(
                    core.build_action(owner, &place(&crypto)).unwrap(),
                    Action::Order { builder: None, .. }
                ));
            }
            // the stop-loss of a position goes the same certified way, and without the code
            let trigger = hl_engines::ExecCmd::PlaceTrigger {
                req_id: 2,
                coin: crypto.coin.clone(),
                asset: crypto.asset_id,
                is_buy: false,
                trigger_px: Decimal::from(9),
                limit_px: Decimal::from(8),
                sz: Decimal::from(2),
                tpsl: hl_engines::Tpsl::Sl,
                reduce_only: true,
                cloid: hl_engines::make_cloid(1, hl_engines::bracket::LEG_SL, 1),
            };
            assert_eq!(
                match core.build_action(Owner::Bracket(1), &trigger).unwrap() {
                    Action::Order { builder, .. } => builder.map(|b| b.f),
                    other => panic!("{other:?}"),
                },
                None
            );
            // the engines account with the stamp the wire carries; the paper exchange charges it
            assert_eq!(
                core.fee_stamp(&crypto.coin).tenths_bps(),
                crypto_f.unwrap_or(0)
            );
            assert_eq!(
                core.paper_fees(&crypto.coin).builder,
                crypto_f.map_or(0.0, |f| f as f64 / 100_000.0)
            );
            assert_eq!(core.fee_waived_now(), crypto_f.is_none());
        }
    }

    /// Paper prices its simulated fee by the same rule (a paper session with an account bound).
    #[test]
    fn paper_prices_the_same_rule() {
        let (mut core, _rx, _ui) = core_of(ExecMode::Paper);
        let crypto = core.universe.markets[0].clone();
        assert_eq!(core.paper_fees(&crypto.coin).builder, 0.00005);
        core.on_fee_tier(Ok((Some("KERF".into()), 2.0 * M, 40.0 * M)), None);
        assert_eq!(core.paper_fees(&crypto.coin).builder, 0.0);
        core.on_fee_tier(Ok((None, 2.0 * M, 40.0 * M)), None);
        assert_eq!(core.paper_fees(&crypto.coin).builder, 0.00002);
        core.on_fee_tier(Ok((None, 2.0 * M, 400.0 * M)), None);
        assert_eq!(core.paper_fees(&crypto.coin).builder, 0.00001);
        // the hello says the tier too
        let mut listener = core.ui.subscribe();
        core.push_hello();
        let hello: Value = serde_json::from_str(&listener.try_recv().unwrap()).unwrap();
        assert_eq!(hello["builder"]["vip_tier"], "desk");
        assert_eq!(hello["builder"]["fee_bps_standard"], 0.1);
        assert_eq!(hello["builder"]["nominal_bps_growth"], 0.1);
    }

    /// `GET /api/fee-tier` as the page's `FeeTierView`: no account is the paper tier with no
    /// volumes; an account's numbers, the failure of a read and the age of the numbers show.
    #[test]
    fn the_view_has_the_contract_shape() {
        let (mut core, _rx, _ui) = core_of(ExecMode::Paper);
        let now = now_ms();
        let paper = core.fee_tier_view(now);
        assert_eq!(paper["source"], "paper");
        assert_eq!(paper["tier"], "standard");
        for null in ["vol_14d_usd", "cum_vlm_usd", "referred_by", "updated_ms"] {
            assert_eq!(paper[null], Value::Null, "{null}");
        }
        assert_eq!(
            (
                paper["effective_f"].clone(),
                paper["effective_f_growth"].clone()
            ),
            (json!(5), json!(2))
        );
        assert_eq!(
            (
                paper["is_kerf_referral"].clone(),
                paper["cap_reached"].clone(),
                paper["stale"].clone()
            ),
            (json!(false), json!(false), json!(false))
        );

        core.user = Some(Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap());
        // an account, nothing read yet: Standard, never read, stale
        let unread = core.fee_tier_view(now);
        assert_eq!(
            (
                unread["source"].clone(),
                unread["updated_ms"].clone(),
                unread["stale"].clone()
            ),
            (json!("exchange"), Value::Null, json!(true))
        );
        core.on_fee_tier(Ok((Some("KERF".into()), 1_200.0 * M, 60.0 * M)), None);
        let read = core.fee_tier_view(now_ms());
        assert_eq!(read["tier"], "pro");
        assert_eq!(read["vol_14d_usd"], 60.0 * M);
        assert_eq!(read["cum_vlm_usd"], 1_200.0 * M);
        assert_eq!(
            (
                read["is_kerf_referral"].clone(),
                read["cap_reached"].clone(),
                read["referred_by"].clone()
            ),
            (json!(true), json!(true), json!("KERF"))
        );
        // past the cap the code waives nothing: 0.2 bps
        assert_eq!(
            (read["effective_f"].clone(), read["effective_bps"].clone()),
            (json!(2), json!(0.2))
        );
        assert_eq!(read["stale"], false);
        assert_eq!(read["can_set_referrer"], false);
        // the next read is not due before ten minutes: and ten minutes and two later it is stale
        let updated = read["updated_ms"].as_u64().unwrap();
        assert_eq!(core.fee_tier.next_read_ms, updated + REFRESH_MS);
        assert_eq!(
            core.fee_tier_view(updated + REFRESH_MS + STALE_GRACE_MS)["stale"],
            false
        );
        assert_eq!(
            core.fee_tier_view(updated + REFRESH_MS + STALE_GRACE_MS + 1)["stale"],
            true
        );
    }

    /// A failed read keeps what was known, says so, and waits longer each time; a day without a
    /// read, and the Standard tier applies.
    #[test]
    fn a_failed_read_backs_off_and_a_day_old_read_is_not_trusted() {
        let (mut core, _rx, _ui) = core_of(ExecMode::Live);
        core.user = Some(Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap());
        let crypto = core.universe.markets[0].clone();
        core.on_fee_tier(Ok((Some("KERF".into()), 2.0 * M, 40.0 * M)), None);
        assert!(core.fee_waived_now());
        let read_at = core.fee_tier.numbers.as_ref().unwrap().updated_ms;
        let mut waits = Vec::new();
        for _ in 0..7 {
            let before = now_ms();
            core.on_fee_tier(Err("timeout".into()), None);
            assert!(core.fee_tier.failed);
            waits.push(core.fee_tier.retry_ms);
            assert!(core.fee_tier.next_read_ms >= before + core.fee_tier.retry_ms);
            assert!(!core.fee_tier.in_flight);
        }
        assert_eq!(
            waits,
            [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]
        );
        // what was read stays in force and the view says it is stale
        assert!(core.fee_waived_now());
        assert_eq!(core.fee_tier_view(now_ms())["stale"], true);
        assert_eq!(core.fee_tier_view(now_ms())["tier"], "pro");
        // a success resets the wait
        core.on_fee_tier(Ok((Some("KERF".into()), 2.0 * M, 40.0 * M)), None);
        assert_eq!(core.fee_tier.retry_ms, 0);
        assert_eq!(core.fee_tier_view(now_ms())["stale"], false);
        // a day passes with nothing read (the tick is what notices): Standard
        let numbers = core.fee_tier.numbers.as_mut().unwrap();
        numbers.updated_ms = read_at.saturating_sub(TRUST_MS + 1);
        core.refresh_standing(read_at);
        assert!(core.fee_tier.numbers.is_some());
        assert_eq!(core.fee_standing, FeeStanding::STANDARD);
        core.fee_tier_tick(now_ms());
        assert_eq!(core.fee_stamp(&crypto.coin).tenths_bps(), 5);
        assert!(!core.fee_waived_now());
        assert_eq!(core.fee_tier_view(now_ms())["tier"], "standard");
    }

    /// At start the first read waits for the markets: until they are read the start's own reads
    /// may not be on the meter yet, and a heavy minute would let the read through by chance (see
    /// `a_start_in_a_heavy_minute_reads_every_dex_once_the_meter_has_room`).
    #[tokio::test]
    async fn the_first_read_waits_for_the_markets() {
        let (mut core, _rx, _ui) = core_of(ExecMode::Live);
        // a loopback address of its own (a meter of its own) that never answers: nothing leaves
        // the machine
        let quiet = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", quiet.local_addr().unwrap());
        core.client = Arc::new(HlClient::with_test_endpoint(Network::Mainnet, &url).unwrap());
        core.offline = false;
        core.user = Some(Address::from_hex("0x00000000000000000000000000000000000000a1").unwrap());
        let now = now_ms();
        assert!(core.fee_tier.next_read_ms <= now && core.ip_room_for(READ_WEIGHT));

        let markets = std::mem::replace(&mut core.universe, Universe::from_markets(Vec::new()));
        core.fee_tier_tick(now);
        assert!(!core.fee_tier.in_flight, "no read before the markets");
        core.universe = markets;
        core.fee_tier_tick(now);
        assert!(core.fee_tier.in_flight, "the read goes once they are read");
    }

    /// `POST /api/referral/apply` is refused where it cannot be sent, in words that say what to do.
    #[test]
    fn the_code_is_refused_in_paper_and_for_any_other_code() {
        let (mut core, _rx, _ui) = core_of(ExecMode::Paper);
        let apply = |core: &mut Core, code: &str| {
            let (tx, mut rx) = oneshot::channel();
            core.referral_apply(code.to_string(), tx);
            rx.try_recv().expect("answered at once")
        };
        let paper = apply(&mut core, "KERF").unwrap_err();
        assert!(
            paper.contains("switch to LIVE to bind the code") && paper.contains(KERF_REFERRAL_URL),
            "{paper}"
        );
        // another code is no business of the desk, in either mode
        for mode in [ExecMode::Paper, ExecMode::Live] {
            core.exec_mode = mode;
            let other = apply(&mut core, "FRIEND").unwrap_err();
            assert!(other.contains("only the code KERF"), "{other}");
            assert!(other.contains(KERF_REFERRAL_URL), "{other}");
        }
        // live, but no agent loaded: no signing, and the web page is named
        core.exec_mode = ExecMode::Live;
        core.offline = false;
        let none = apply(&mut core, "kerf").unwrap_err();
        assert!(none.contains("no agent wallet"), "{none}");
        assert!(none.contains(KERF_REFERRAL_URL), "{none}");
        assert!(!core.fee_tier.in_flight, "nothing was started");
    }
}

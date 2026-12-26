// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! Client-side guard for Hyperliquid's request budgets.
//!
//! Hyperliquid limits every address to one exchange action per USDC of cumulative volume (plus
//! an initial buffer of 10,000), and every IP to 1,200 request weight per minute. A jittery book
//! or an exchange error must never turn an engine into a loop that burns that budget, so every
//! action goes through an [`ActionLimiter`] before it is signed:
//!
//! - Burst guard: a token bucket for optional actions (new entries, re-quotes). Engines that ask
//!   too fast get a local "rate guard" refusal and retry later.
//! - Push-back: after the exchange answers with a rate-limit error (HTTP 429, "too many
//!   requests"), optional actions stop for an exponentially growing time (1 s ... 60 s).
//! - Address budget: when the cumulative budget reported by the account runs low, optional
//!   actions slow to one every five seconds, and stop when it is nearly gone.
//!
//! Essential actions (cancels, reduce-only exits, protective trigger orders, hedges, the user's
//! own clicks) are never refused by the bucket. While the exchange is pushing back they are
//! spaced out instead, so they keep a chance to land.
//!
//! Two things the exchange counts differently, and so does this guard:
//!
//! - The address budget is spent per action, not per HTTP request: a batch of n orders, cancels
//!   or modifies costs n. Every send takes its weight off the budget at once; the next
//!   `userRateLimit` answer replaces the estimate (less what was sent after it was asked for).
//! - A share of what is left ([`RESERVE_SHARE`], at least [`RESERVE_MIN`] actions) is the panic
//!   reserve: optional actions stop when the budget reaches it, so CANCEL ALL, FLATTEN ALL and an
//!   Anti-Snipe pull always have requests to spend.
//!
//! The exchange pushes back in two ways that have nothing to do with each other, and each has its
//! own counter ([`RateLimitClass`]): the wallet's quota ("Too many cumulative requests", fixed by
//! trading volume) and the IP's weight per minute (HTTP 429, which on a shared VPS address can be
//! somebody else's traffic).
//!
//! The limiter is a pure state machine; time comes in as `now_ms`.

use serde::Serialize;
use std::collections::VecDeque;

/// Optional actions that may be sent in a burst.
pub const BURST_CAPACITY: f64 = 30.0;
/// Sustained rate of optional actions per second.
pub const REFILL_PER_SEC: f64 = 4.0;
/// Sustained rate when the address budget is low.
pub const LOW_BUDGET_REFILL_PER_SEC: f64 = 0.2;
/// Below this many requests left, optional actions slow down...
pub const LOW_BUDGET: u64 = 2_000;
/// ...and below this many they stop: the rest is kept for exits.
pub const EXHAUSTED_BUDGET: u64 = 300;
/// Longest push-back after repeated rate-limit answers.
pub const MAX_BACKOFF_MS: u64 = 60_000;
/// The panic reserve: this share of the largest budget seen this session...
pub const RESERVE_SHARE: f64 = 0.15;
/// ...never fewer actions than this...
pub const RESERVE_MIN: u64 = EXHAUSTED_BUDGET;
/// ...and never more: no kill switch needs more, and a large account should not idle a
/// six-figure budget.
pub const RESERVE_MAX: u64 = 5_000;
/// An address over its quota is allowed one request every ten seconds (cancels have a higher cap
/// of their own and are not held to this).
pub const QUOTA_SPACING_MS: u64 = 10_000;
/// Sends remembered to correct a budget answer that was asked for before they went out.
const SPEND_WINDOW_MS: u64 = 120_000;

/// Which limit the exchange answered with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RateLimitClass {
    /// HTTP 429: the request weight of this IP address in the last minute.
    Ip,
    /// "Too many cumulative requests sent": the address budget (`userRateLimit`).
    WalletQuota,
}

/// Tells the two apart from the text of a refusal that is already known to be a rate limit.
pub fn rate_limit_class(message: &str) -> RateLimitClass {
    let m = message.to_ascii_lowercase();
    if m.contains("cumulative") {
        RateLimitClass::WalletQuota
    } else {
        RateLimitClass::Ip
    }
}
/// A rate-limit episode is over once the exchange has accepted requests for this long.
const BACKOFF_RESET_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionClass {
    /// Reduces risk or was asked for by the user: never dropped, only spaced out.
    Essential,
    /// Opens or re-prices exposure: may be refused and retried later.
    Optional,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DenyReason {
    /// Too many optional actions in a short time.
    Burst,
    /// The exchange is pushing back (rate-limit answers).
    Backoff,
    /// The address budget is nearly exhausted.
    BudgetLow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Send,
    Deny {
        reason: DenyReason,
        retry_in_ms: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LimiterView {
    /// "ok", "burst", "backoff", "budget-low", "budget-reserve", "budget-exhausted"
    pub state: &'static str,
    /// requests sent this session
    pub sent: u64,
    /// actions sent this session (a batch of n counts n): what the address budget is charged
    pub actions: u64,
    /// actions refused locally this session
    pub denied: u64,
    /// rate-limit answers received from the exchange this session
    pub rate_limited: u64,
    pub backoff_ms_left: u64,
    pub tokens: f64,
    /// requests left in the address budget, when known
    pub budget_left: Option<u64>,
    /// `nRequestsUsed` / `nRequestsCap` / `cumVlm` of the last `userRateLimit` answer
    pub budget_used: Option<u64>,
    pub budget_cap: Option<u64>,
    pub cum_vlm: Option<f64>,
    /// actions kept back for CANCEL ALL, FLATTEN ALL and Anti-Snipe
    pub reserve: u64,
    /// re-quotes and new entries are slowed (budget low) ...
    pub slowed: bool,
    /// ... or stopped (the budget is down to the reserve, or the exchange is pushing back)
    pub paused: bool,
    /// the wallet's quota: "Too many cumulative requests" answers this session, and the last one
    pub wallet_quota_hits: u64,
    pub last_wallet_quota_ms: Option<u64>,
    /// the IP's weight: HTTP 429 answers to this desk's orders this session, and the last one
    pub ip_429_hits: u64,
    pub last_ip_429_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ActionLimiter {
    tokens: f64,
    last_refill_ms: u64,
    backoff_level: u32,
    backoff_until_ms: u64,
    backoff_len_ms: u64,
    last_rate_limit_ms: u64,
    last_essential_ms: u64,
    budget_left: Option<u64>,
    budget_used: Option<u64>,
    budget_cap: Option<u64>,
    cum_vlm: Option<f64>,
    /// the largest budget seen this session: the reserve is a share of it
    budget_peak: u64,
    /// (when, weight) of recent sends, to correct a budget answer asked for before them
    spends: VecDeque<(u64, u64)>,
    /// the exchange said the address is over its quota, and no later answer showed room
    over_quota: bool,
    last_spaced_ms: u64,
    last_denial: Option<DenyReason>,
    sent: u64,
    actions: u64,
    denied: u64,
    rate_limited: u64,
    wallet_quota_hits: u64,
    last_wallet_quota_ms: u64,
    ip_429_hits: u64,
    last_ip_429_ms: u64,
}

impl Default for ActionLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl ActionLimiter {
    pub fn new() -> Self {
        ActionLimiter {
            tokens: BURST_CAPACITY,
            last_refill_ms: 0,
            backoff_level: 0,
            backoff_until_ms: 0,
            backoff_len_ms: 0,
            last_rate_limit_ms: 0,
            last_essential_ms: 0,
            budget_left: None,
            budget_used: None,
            budget_cap: None,
            cum_vlm: None,
            budget_peak: 0,
            spends: VecDeque::new(),
            over_quota: false,
            last_spaced_ms: 0,
            last_denial: None,
            sent: 0,
            actions: 0,
            denied: 0,
            rate_limited: 0,
            wallet_quota_hits: 0,
            last_wallet_quota_ms: 0,
            ip_429_hits: 0,
            last_ip_429_ms: 0,
        }
    }

    /// Actions kept back for the kill switch: a share of the largest budget seen, within bounds.
    pub fn reserve(&self) -> u64 {
        ((self.budget_peak as f64 * RESERVE_SHARE).ceil() as u64).clamp(RESERVE_MIN, RESERVE_MAX)
    }

    /// Below this optional actions slow down: twice the reserve, never under [`LOW_BUDGET`].
    fn low_mark(&self) -> u64 {
        LOW_BUDGET.max(self.reserve().saturating_mul(2))
    }

    fn is_low(&self) -> bool {
        self.budget_left.is_some_and(|left| left <= self.low_mark())
    }

    /// The budget is down to the panic reserve: nothing optional goes out.
    fn is_reserved(&self) -> bool {
        self.budget_left.is_some_and(|left| left <= self.reserve())
    }

    fn refill_per_ms(&self) -> f64 {
        let per_sec = if self.is_low() {
            LOW_BUDGET_REFILL_PER_SEC
        } else {
            REFILL_PER_SEC
        };
        per_sec / 1000.0
    }

    fn refill(&mut self, now_ms: u64) {
        if self.last_refill_ms == 0 {
            self.last_refill_ms = now_ms;
            return;
        }
        let elapsed = now_ms.saturating_sub(self.last_refill_ms) as f64;
        self.tokens = (self.tokens + elapsed * self.refill_per_ms()).min(BURST_CAPACITY);
        self.last_refill_ms = now_ms;
    }

    /// Whether an action of `class` may be sent now. A `Send` verdict is counted as sent.
    pub fn check(&mut self, class: ActionClass, now_ms: u64) -> Verdict {
        self.check_weighted(class, 1, false, now_ms)
    }

    /// The same for one request that carries `weight` actions (the orders, cancels or modifies of
    /// a batch): the burst bucket counts the request, the address budget is charged the weight.
    /// `is_cancel`: a request that only cancels, which the exchange lets through past the quota.
    pub fn check_weighted(
        &mut self,
        class: ActionClass,
        weight: u64,
        is_cancel: bool,
        now_ms: u64,
    ) -> Verdict {
        let weight = weight.max(1);
        self.refill(now_ms);
        self.last_spaced_ms = self.last_spaced_ms.min(now_ms);
        // The wall clock can jump back (time sync). Without these two clamps a push-back could
        // outlast its own length and block exits until the clock catches up.
        self.backoff_until_ms = self
            .backoff_until_ms
            .min(now_ms.saturating_add(self.backoff_len_ms));
        self.last_essential_ms = self.last_essential_ms.min(now_ms);
        let verdict = match class {
            ActionClass::Essential => {
                if now_ms < self.backoff_until_ms {
                    // Pushed back: keep exits flowing, but spaced so they can still land.
                    let spacing = (self.backoff_len_ms / 2).clamp(1_000, 10_000);
                    let since = now_ms.saturating_sub(self.last_essential_ms);
                    if self.last_essential_ms != 0 && since < spacing {
                        Verdict::Deny {
                            reason: DenyReason::Backoff,
                            retry_in_ms: spacing - since,
                        }
                    } else {
                        Verdict::Send
                    }
                } else if self.over_quota && !is_cancel {
                    // Over the quota the exchange takes one request every ten seconds: an exit
                    // sent faster is refused and only pushes the next one back.
                    let since = now_ms.saturating_sub(self.last_spaced_ms);
                    if self.last_spaced_ms != 0 && since < QUOTA_SPACING_MS {
                        Verdict::Deny {
                            reason: DenyReason::BudgetLow,
                            retry_in_ms: QUOTA_SPACING_MS - since,
                        }
                    } else {
                        Verdict::Send
                    }
                } else {
                    Verdict::Send
                }
            }
            ActionClass::Optional => {
                if self.is_reserved() {
                    Verdict::Deny {
                        reason: DenyReason::BudgetLow,
                        retry_in_ms: 5_000,
                    }
                } else if now_ms < self.backoff_until_ms {
                    Verdict::Deny {
                        reason: DenyReason::Backoff,
                        retry_in_ms: self.backoff_until_ms - now_ms,
                    }
                } else if self.tokens >= 1.0 {
                    self.tokens -= 1.0;
                    Verdict::Send
                } else {
                    let missing = 1.0 - self.tokens;
                    let retry_in_ms = (missing / self.refill_per_ms()).ceil().max(1.0) as u64;
                    let reason = if self.is_low() {
                        DenyReason::BudgetLow
                    } else {
                        DenyReason::Burst
                    };
                    Verdict::Deny {
                        reason,
                        retry_in_ms,
                    }
                }
            }
        };
        match verdict {
            Verdict::Send => {
                self.sent += 1;
                self.actions += weight;
                // The address is charged per action. The next budget answer replaces this
                // estimate, less what went out after it was asked for.
                if let Some(left) = self.budget_left.as_mut() {
                    *left = left.saturating_sub(weight);
                }
                self.spends.push_back((now_ms, weight));
                while self
                    .spends
                    .front()
                    .is_some_and(|(at, _)| now_ms.saturating_sub(*at) > SPEND_WINDOW_MS)
                {
                    self.spends.pop_front();
                }
                if self.over_quota && !is_cancel {
                    self.last_spaced_ms = now_ms;
                }
                if class == ActionClass::Essential {
                    self.last_essential_ms = now_ms;
                    // Essentials still draw from the bucket (never below zero).
                    self.tokens = (self.tokens - 1.0).max(0.0);
                } else {
                    self.last_denial = None;
                }
            }
            Verdict::Deny { reason, .. } => {
                self.denied += 1;
                self.last_denial = Some(reason);
            }
        }
        verdict
    }

    /// Whether the account has requests to spare: its budget is not low and the exchange has
    /// not pushed back. The burst bucket does not count: a busy desk empties it all the time,
    /// and an action asked about here is one that should still go out then.
    pub fn has_headroom(&self, now_ms: u64) -> bool {
        !self.is_low() && now_ms >= self.backoff_until_ms
    }

    /// The exchange answered with a rate-limit error of `class`. Returns for how long optional
    /// actions now wait (ms).
    pub fn on_limit(&mut self, class: RateLimitClass, now_ms: u64) -> u64 {
        match class {
            RateLimitClass::Ip => self.on_rate_limited(now_ms),
            RateLimitClass::WalletQuota => self.on_wallet_quota(now_ms),
        }
    }

    /// "Too many cumulative requests": the address is over its quota, whatever the last budget
    /// answer said. Nothing optional goes out until an answer shows room again; exits are spaced
    /// ten seconds apart, cancels are not held (the exchange keeps a higher cap for them).
    pub fn on_wallet_quota(&mut self, now_ms: u64) -> u64 {
        self.rate_limited += 1;
        self.wallet_quota_hits += 1;
        self.last_wallet_quota_ms = now_ms;
        self.over_quota = true;
        self.budget_left = Some(0);
        self.last_spaced_ms = now_ms;
        QUOTA_SPACING_MS
    }

    /// HTTP 429: the weight of this IP address. Returns the new push-back length (ms).
    pub fn on_rate_limited(&mut self, now_ms: u64) -> u64 {
        self.rate_limited += 1;
        self.ip_429_hits += 1;
        self.last_ip_429_ms = now_ms;
        self.backoff_level = (self.backoff_level + 1).min(7);
        self.backoff_len_ms = (1_000u64 << (self.backoff_level - 1)).min(MAX_BACKOFF_MS);
        self.backoff_until_ms = now_ms.saturating_add(self.backoff_len_ms);
        self.last_rate_limit_ms = now_ms;
        self.tokens = 0.0;
        self.backoff_len_ms
    }

    /// The exchange gave a definite answer that was not a rate-limit error.
    pub fn on_accepted(&mut self, now_ms: u64) {
        if self.backoff_level > 0
            && now_ms >= self.backoff_until_ms
            && now_ms.saturating_sub(self.last_rate_limit_ms) >= BACKOFF_RESET_MS
        {
            self.backoff_level = 0;
            self.backoff_len_ms = 0;
        }
    }

    /// The address budget as last reported by the exchange (`userRateLimit`).
    pub fn set_budget(&mut self, used: u64, cap: u64) {
        self.set_budget_at(used, cap, u64::MAX);
    }

    /// The same for an answer that was asked for at `requested_ms`: what was sent since is not in
    /// it yet and is taken off.
    pub fn set_budget_at(&mut self, used: u64, cap: u64, requested_ms: u64) {
        while self
            .spends
            .front()
            .is_some_and(|(at, _)| *at < requested_ms)
        {
            self.spends.pop_front();
        }
        let since: u64 = self.spends.iter().map(|(_, weight)| *weight).sum();
        let left = cap.saturating_sub(used).saturating_sub(since);
        self.budget_left = Some(left);
        self.budget_used = Some(used);
        self.budget_cap = Some(cap);
        self.budget_peak = self.budget_peak.max(left);
        if left > 0 {
            self.over_quota = false;
        }
    }

    /// `cumVlm` of the same answer: the volume the cap was earned with.
    pub fn set_cum_vlm(&mut self, cum_vlm: Option<f64>) {
        self.cum_vlm = cum_vlm;
    }

    /// The volume the cap was earned with, once the exchange has told it.
    pub fn cum_vlm(&self) -> Option<f64> {
        self.cum_vlm
    }

    pub fn is_backing_off(&self, now_ms: u64) -> bool {
        now_ms < self.backoff_until_ms
    }

    pub fn view(&self, now_ms: u64) -> LimiterView {
        let state = if self.over_quota
            || self
                .budget_left
                .is_some_and(|left| left <= EXHAUSTED_BUDGET)
        {
            "budget-exhausted"
        } else if now_ms < self.backoff_until_ms {
            "backoff"
        } else if self.is_reserved() {
            "budget-reserve"
        } else if self.is_low() {
            "budget-low"
        } else if self.last_denial == Some(DenyReason::Burst) {
            "burst"
        } else {
            "ok"
        };
        let some = |at: u64| (at != 0).then_some(at);
        LimiterView {
            state,
            sent: self.sent,
            actions: self.actions,
            budget_used: self.budget_used,
            budget_cap: self.budget_cap,
            cum_vlm: self.cum_vlm,
            reserve: self.reserve(),
            slowed: self.is_low() && !self.is_reserved(),
            paused: self.is_reserved() || now_ms < self.backoff_until_ms,
            wallet_quota_hits: self.wallet_quota_hits,
            last_wallet_quota_ms: some(self.last_wallet_quota_ms),
            ip_429_hits: self.ip_429_hits,
            last_ip_429_ms: some(self.last_ip_429_ms),
            denied: self.denied,
            rate_limited: self.rate_limited,
            backoff_ms_left: self.backoff_until_ms.saturating_sub(now_ms),
            tokens: (self.tokens * 10.0).round() / 10.0,
            budget_left: self.budget_left,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requote_storm_is_cut_off() {
        let mut limiter = ActionLimiter::new();
        let t0 = 1_000_000;
        let sent = (0..100)
            .filter(|_| limiter.check(ActionClass::Optional, t0) == Verdict::Send)
            .count();
        assert_eq!(
            sent, BURST_CAPACITY as usize,
            "only the burst gets through at once"
        );
        match limiter.check(ActionClass::Optional, t0) {
            Verdict::Deny {
                reason: DenyReason::Burst,
                retry_in_ms,
            } => assert_eq!(retry_in_ms, 250, "4 per second"),
            other => panic!("expected a burst refusal, got {other:?}"),
        }
        // One second later: four more.
        let later = (0..10)
            .filter(|_| limiter.check(ActionClass::Optional, t0 + 1_000) == Verdict::Send)
            .count();
        assert_eq!(later, 4);
        // Exits are never refused by the bucket.
        assert_eq!(
            limiter.check(ActionClass::Essential, t0 + 1_000),
            Verdict::Send
        );
        let view = limiter.view(t0 + 1_000);
        assert_eq!((view.sent, view.state), (35, "burst"));
        assert!(view.denied >= 76);
    }

    #[test]
    fn push_back_grows_and_spaces_exits() {
        let mut limiter = ActionLimiter::new();
        let t0 = 5_000_000;
        assert_eq!(limiter.on_rate_limited(t0), 1_000);
        assert!(matches!(
            limiter.check(ActionClass::Optional, t0 + 10),
            Verdict::Deny {
                reason: DenyReason::Backoff,
                ..
            }
        ));
        assert_eq!(limiter.on_rate_limited(t0 + 100), 2_000);
        assert_eq!(limiter.on_rate_limited(t0 + 200), 4_000);
        for _ in 0..10 {
            limiter.on_rate_limited(t0 + 300);
        }
        assert_eq!(
            limiter.view(t0 + 300).backoff_ms_left,
            MAX_BACKOFF_MS,
            "capped at a minute"
        );
        // Exits keep flowing, one every 10 s at most while pushed back that hard.
        assert_eq!(
            limiter.check(ActionClass::Essential, t0 + 400),
            Verdict::Send
        );
        assert!(matches!(
            limiter.check(ActionClass::Essential, t0 + 500),
            Verdict::Deny {
                reason: DenyReason::Backoff,
                ..
            }
        ));
        assert_eq!(
            limiter.check(ActionClass::Essential, t0 + 10_400),
            Verdict::Send
        );
        assert_eq!(limiter.view(t0 + 400).state, "backoff");
        // After the push-back and a calm period, everything is back to normal.
        let after = t0 + 300 + MAX_BACKOFF_MS + BACKOFF_RESET_MS;
        limiter.on_accepted(after);
        assert_eq!(
            limiter.check(ActionClass::Optional, after + 10_000),
            Verdict::Send
        );
        assert_eq!(
            limiter.on_rate_limited(after + 20_000),
            1_000,
            "a new episode starts small again"
        );
    }

    #[test]
    fn low_budget_slows_then_stops_optional() {
        let mut limiter = ActionLimiter::new();
        let t0 = 9_000_000;
        limiter.set_budget(98_500, 100_000);
        limiter.check(ActionClass::Optional, t0);
        for _ in 0..40 {
            limiter.check(ActionClass::Optional, t0);
        }
        match limiter.check(ActionClass::Optional, t0) {
            Verdict::Deny {
                reason: DenyReason::BudgetLow,
                retry_in_ms,
            } => assert_eq!(retry_in_ms, 5_000, "one every 5 s"),
            other => panic!("{other:?}"),
        }
        assert_eq!(limiter.view(t0).state, "budget-low");
        limiter.set_budget(99_800, 100_000);
        assert!(matches!(
            limiter.check(ActionClass::Optional, t0 + 60_000),
            Verdict::Deny {
                reason: DenyReason::BudgetLow,
                ..
            }
        ));
        assert_eq!(
            limiter.check(ActionClass::Essential, t0 + 60_000),
            Verdict::Send,
            "exits still go out"
        );
        assert_eq!(limiter.view(t0 + 60_000).state, "budget-exhausted");
    }

    /// The address is charged per action: one request with 40 orders takes 40 off the budget and
    /// one token off the burst bucket.
    #[test]
    fn a_batch_is_charged_by_its_actions() {
        let mut limiter = ActionLimiter::new();
        let t0 = 1_000_000;
        limiter.set_budget_at(0, 10_000, t0);
        assert_eq!(
            limiter.check_weighted(ActionClass::Optional, 40, false, t0 + 1),
            Verdict::Send
        );
        assert_eq!(
            limiter.check_weighted(ActionClass::Essential, 25, true, t0 + 2),
            Verdict::Send
        );
        assert_eq!(limiter.check(ActionClass::Optional, t0 + 3), Verdict::Send);
        let view = limiter.view(t0 + 3);
        assert_eq!((view.sent, view.actions), (3, 66));
        assert_eq!(view.budget_left, Some(10_000 - 66));
        // one token a request (the essential draws one too), whatever the weight
        assert_eq!(view.tokens, BURST_CAPACITY - 3.0);
    }

    /// An answer asked for before a send does not hold it: the send stays charged. One asked for
    /// after holds it and replaces the estimate.
    #[test]
    fn a_budget_answer_in_flight_does_not_refund_later_sends() {
        let mut limiter = ActionLimiter::new();
        let t0 = 2_000_000;
        limiter.set_budget_at(1_000, 10_000, t0);
        limiter.check_weighted(ActionClass::Optional, 100, false, t0 + 500);
        // asked at t0 + 400, before the batch; arrives after it
        limiter.set_budget_at(1_000, 10_000, t0 + 400);
        assert_eq!(limiter.view(t0 + 600).budget_left, Some(8_900));
        // asked after the batch: the exchange has counted it
        limiter.set_budget_at(1_100, 10_000, t0 + 900);
        assert_eq!(limiter.view(t0 + 1_000).budget_left, Some(8_900));
    }

    /// The panic reserve: 15 % of the largest budget seen (300 to 5,000 actions). Optional
    /// actions slow at twice the reserve and stop at it; the kill switch is never refused and
    /// has the whole reserve to spend.
    #[test]
    fn the_panic_reserve_is_kept_for_the_kill_switch() {
        let mut limiter = ActionLimiter::new();
        let t0 = 3_000_000;
        limiter.set_budget_at(0, 10_000, t0);
        assert_eq!(limiter.reserve(), 1_500);
        assert_eq!(limiter.view(t0).state, "ok");
        // down to twice the reserve: slowed
        limiter.set_budget_at(7_100, 10_000, t0 + 1);
        let view = limiter.view(t0 + 1);
        assert_eq!(
            (view.state, view.slowed, view.paused),
            ("budget-low", true, false)
        );
        // down to the reserve: optional actions stop
        limiter.set_budget_at(8_500, 10_000, t0 + 2);
        assert!(matches!(
            limiter.check(ActionClass::Optional, t0 + 2),
            Verdict::Deny {
                reason: DenyReason::BudgetLow,
                retry_in_ms: 5_000
            }
        ));
        let view = limiter.view(t0 + 2);
        assert_eq!(
            (view.state, view.slowed, view.paused),
            ("budget-reserve", false, true)
        );
        assert_eq!(view.reserve, 1_500);
        // CANCEL ALL of 1,000 orders in batches, then a FLATTEN ALL: all of it goes out
        for batch in 0..10 {
            assert_eq!(
                limiter.check_weighted(ActionClass::Essential, 100, true, t0 + 3 + batch),
                Verdict::Send
            );
        }
        for close in 0..20 {
            assert_eq!(
                limiter.check_weighted(ActionClass::Essential, 1, false, t0 + 20 + close),
                Verdict::Send
            );
        }
        assert_eq!(limiter.view(t0 + 50).budget_left, Some(480));
        // a large account does not idle a six-figure budget, a small one keeps the floor
        let mut whale = ActionLimiter::new();
        whale.set_budget_at(0, 5_000_000, t0);
        assert_eq!(whale.reserve(), RESERVE_MAX);
        let mut small = ActionLimiter::new();
        small.set_budget_at(9_500, 10_000, t0);
        assert_eq!(small.reserve(), RESERVE_MIN);
    }

    /// The two limits are told apart and counted apart; a 429 does not touch the wallet's budget
    /// and a quota refusal does not start the IP push-back.
    #[test]
    fn wallet_quota_and_ip_429_are_separate() {
        assert_eq!(
            rate_limit_class(
                "Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $4290.00."
            ),
            RateLimitClass::WalletQuota
        );
        assert_eq!(
            rate_limit_class("HTTP 429: rate limited"),
            RateLimitClass::Ip
        );
        assert_eq!(
            rate_limit_class("429 Too Many Requests"),
            RateLimitClass::Ip
        );

        let mut limiter = ActionLimiter::new();
        let t0 = 4_000_000;
        limiter.set_budget_at(0, 10_000, t0);
        assert_eq!(limiter.on_limit(RateLimitClass::Ip, t0 + 1), 1_000);
        let view = limiter.view(t0 + 2);
        assert_eq!((view.ip_429_hits, view.wallet_quota_hits), (1, 0));
        assert_eq!((view.state, view.budget_left), ("backoff", Some(10_000)));
        assert_eq!(view.last_ip_429_ms, Some(t0 + 1));
        assert_eq!(view.last_wallet_quota_ms, None);

        let mut limiter = ActionLimiter::new();
        limiter.set_budget_at(0, 10_000, t0);
        assert_eq!(
            limiter.on_limit(RateLimitClass::WalletQuota, t0 + 1),
            QUOTA_SPACING_MS
        );
        let view = limiter.view(t0 + 2);
        assert_eq!((view.ip_429_hits, view.wallet_quota_hits), (0, 1));
        assert_eq!((view.state, view.backoff_ms_left), ("budget-exhausted", 0));
        assert!(!limiter.is_backing_off(t0 + 2), "no IP push-back");
        // nothing optional; cancels at once; exits ten seconds apart
        assert!(matches!(
            limiter.check(ActionClass::Optional, t0 + 3),
            Verdict::Deny {
                reason: DenyReason::BudgetLow,
                ..
            }
        ));
        for k in 0..5 {
            assert_eq!(
                limiter.check_weighted(ActionClass::Essential, 10, true, t0 + 4 + k),
                Verdict::Send,
                "cancels have a cap of their own"
            );
        }
        assert!(matches!(
            limiter.check(ActionClass::Essential, t0 + 100),
            Verdict::Deny {
                reason: DenyReason::BudgetLow,
                ..
            }
        ));
        assert_eq!(
            limiter.check(ActionClass::Essential, t0 + 1 + QUOTA_SPACING_MS),
            Verdict::Send
        );
        // an answer that shows room again ends it
        limiter.set_budget_at(5_000, 20_000, t0 + 30_000);
        assert_eq!(limiter.view(t0 + 30_001).state, "ok");
        assert_eq!(
            limiter.check(ActionClass::Essential, t0 + 30_002),
            Verdict::Send
        );
        assert_eq!(
            limiter.check(ActionClass::Essential, t0 + 30_003),
            Verdict::Send
        );
    }
}

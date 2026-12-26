// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What the desk does to stay first in Hyperliquid's queue of actions, by the documented rules
//! only (docs, "Optimizing latency"):
//!
//! - **Fast cancels.** `cancel` and `cancelByCloid` take an optional `fast` flag (`"f": true`).
//!   The docs name no disadvantage but one: an order that is a trigger order is refused. So the
//!   desk sets the flag on every cancel whose orders it knows are not triggers - every cancel of
//!   a Smart Maker, a ladder, an iceberg, CANCEL ALL's resting orders - and sends the cancels of
//!   exchange stops and stop-entries the ordinary way. A fast cancel the exchange refuses for
//!   anything but the order being gone goes again at once without the flag; a refusal of the
//!   whole action switches the flag off for the session.
//! - **No non-trading action while an algorithm works.** An action other than `noop`,
//!   `scheduledCancel`, `cancel`, `cancelByCloid`, `order`, `modify`, `batchModify` puts every
//!   action of the master account behind until it is committed, its sub-accounts' included. The
//!   desk has three: `updateLeverage`, `setReferrer` and the two approvals a browser wallet signs
//!   (`approveAgent`, `approveBuilderFee`). None is sent while an algorithm has working orders,
//!   unless the person allowed it for the next half minute.

use super::*;

/// How long an allowance to send a non-trading action lasts.
pub(super) const NON_TRADING_ALLOW_MS: u64 = 30_000;

/// The exchange's words for a cancel that found nothing to cancel: not a refusal of the flag.
fn order_gone(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("never placed") || m.contains("already canceled") || m.contains("filled")
}

/// A fast cancel that was refused for something else than the order being gone.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct FastRefusal {
    pub reason: String,
    /// the whole action was refused, not one of its orders
    pub whole: bool,
}

/// Whether the answer to a cancel sent with the fast flag is a refusal worth a second, plain
/// cancel. A lost answer or a 429 is not one: the ordinary retries deal with those.
pub(super) fn fast_refusal_of(
    answer: &hl_core::Result<(
        hl_core::client::ExchangeResponse,
        hl_core::client::ExecTiming,
    )>,
) -> Option<FastRefusal> {
    match answer {
        Err(hl_core::Error::Exchange(message)) if !order_gone(message) => Some(FastRefusal {
            reason: message.clone(),
            whole: true,
        }),
        Ok((response, _)) => response.statuses.iter().find_map(|status| match status {
            OrderStatus::Error(message) if !order_gone(message) => Some(FastRefusal {
                reason: message.clone(),
                whole: false,
            }),
            _ => None,
        }),
        _ => None,
    }
}

impl Core {
    /// Whether an order of the exchange's list is a trigger order (a stop, a take-profit, a
    /// stop-entry). An order the list does not hold yet is one an engine just placed: the
    /// triggers of this session are known by their cloid (`placed_triggers`), never by an oid.
    fn trigger_by_oid(&self, oid: u64) -> bool {
        self.live_orders
            .get(&oid)
            .is_some_and(|order| order.trigger_px.is_some())
    }

    fn trigger_by_cloid(&self, cloid: &Cloid) -> bool {
        self.placed_triggers.contains(cloid)
            || self
                .live_orders
                .values()
                .any(|order| order.trigger_px.is_some() && order.cloid.as_ref() == Some(cloid))
    }

    /// Whether a cancel of these orders goes with the fast flag: none of them is a trigger.
    pub(super) fn fast_by_oid(&self, mut oids: impl Iterator<Item = u64>) -> bool {
        !self.fast_cancel_off && oids.all(|oid| !self.trigger_by_oid(oid))
    }

    pub(super) fn fast_by_cloid<'a>(&self, mut cloids: impl Iterator<Item = &'a Cloid>) -> bool {
        !self.fast_cancel_off && cloids.all(|cloid| !self.trigger_by_cloid(cloid))
    }

    /// The orders of a CANCEL ALL that no engine owns, in two parts: the resting orders (their
    /// cancel is fast) and the triggers (theirs is not).
    pub(super) fn split_triggers(&self, cancels: Vec<(u32, u64)>) -> [Vec<(u32, u64)>; 2] {
        let (triggers, resting): (Vec<_>, Vec<_>) = cancels
            .into_iter()
            .partition(|(_, oid)| self.trigger_by_oid(*oid));
        [resting, triggers]
    }

    /// The exchange refused a fast cancel and the same cancel went again without the flag.
    pub(super) fn on_fast_cancel_refused(&mut self, coin: &str, reason: String, whole: bool) {
        if whole && !self.fast_cancel_off {
            self.fast_cancel_off = true;
            self.alert(
                AlertLevel::Info,
                "",
                format!("the exchange refused a cancel with the fast flag ({reason}): cancels go without it until the next start"),
            );
        }
        self.log_exec(
            "desk",
            "cancel",
            coin,
            "a fast cancel was refused: sent again without the flag".into(),
            reason,
            true,
            Timing::default(),
        );
    }

    /// Why a non-trading action (`kind`, in the exchange's name) is not sent now; `None` when it
    /// may go. Paper sends nothing to the exchange, so nothing is held there.
    pub(super) fn non_trading_hold(&self, kind: &str, now: u64) -> Option<String> {
        if self.exec_mode != ExecMode::Live || now < self.non_trading_ok_until {
            return None;
        }
        let working = self.active_engine_ids().len();
        (working > 0).then(|| {
            format!(
                "{kind} waits: {working} algorithm{} with working orders. On Hyperliquid an action that is not an order or a cancel puts every order and cancel of the account behind in the queue until it is committed, so the desk does not send one while its algorithms work. Stop them or let them finish, or allow it for {} s (POST /api/priority/allow)",
                if working == 1 { "" } else { "s" },
                NON_TRADING_ALLOW_MS / 1000
            )
        })
    }

    /// `POST /api/priority/allow`: non-trading actions may go for the next half minute although
    /// algorithms work.
    pub(super) fn allow_non_trading(&mut self, now: u64) -> Value {
        self.non_trading_ok_until = now + NON_TRADING_ALLOW_MS;
        let working = self.active_engine_ids().len();
        self.log_exec(
            "manual",
            "priority",
            "",
            format!("non-trading actions allowed for {} s", NON_TRADING_ALLOW_MS / 1000),
            format!("{working} algorithm(s) working: their orders and cancels queue behind such an action until it is committed"),
            true,
            Timing::default(),
        );
        json!({ "until_ms": self.non_trading_ok_until, "working": working })
    }

    /// `GET /api/priority`: what holds a non-trading action now, and how cancels are sent.
    pub(super) fn priority_view(&self, now: u64) -> Value {
        json!({
            "fast_cancels": !self.fast_cancel_off,
            "working": self.active_engine_ids().len(),
            "hold": self.non_trading_hold("a non-trading action", now),
            "allowed_until_ms": (now < self.non_trading_ok_until).then_some(self.non_trading_ok_until),
            "reprice": if self.modify_strips_builder { "cancel_replace" } else { "modify" },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::client::{ExchangeResponse, ExecTiming};

    fn view(oid: u64, cloid: Option<Cloid>, trigger: bool) -> OrderView {
        OrderView {
            oid,
            coin: "BTC".into(),
            is_buy: true,
            px: "100".into(),
            sz: "1".into(),
            orig_sz: "1".into(),
            owner: "manual".into(),
            reduce_only: trigger,
            t_ms: 1,
            trigger_px: trigger.then(|| "90".to_string()),
            tpsl: trigger.then(|| "sl".to_string()),
            cloid,
        }
    }

    fn is_fast(action: &Action) -> bool {
        matches!(
            action,
            Action::Cancel { fast: true, .. } | Action::CancelByCloid { fast: true, .. }
        )
    }

    /// What the desk signs for a cancel: the flag on everything that is known to rest on the
    /// book, none on anything that is or may hold a trigger order.
    #[test]
    fn the_fast_flag_is_set_on_cancels_of_resting_orders_only() {
        let (mut core, _rx, _ui) = offline_core(2);
        let coin = core.universe.markets[0].coin.clone();
        let asset = core.universe.markets[0].asset_id;
        let earlier_stop = make_cloid(9, 1, 1);
        let own_stop = make_cloid(7, 1, 2);
        let resting = make_cloid(7, 0, 3);
        core.live_orders.insert(1, view(1, Some(resting), false));
        core.live_orders
            .insert(2, view(2, Some(earlier_stop), true));
        core.placed_triggers.insert(own_stop);
        let by_oid = |core: &Core, oid: u64| {
            let cmd = ExecCmd::Cancel {
                req_id: 1,
                coin: coin.clone(),
                asset,
                oid,
            };
            is_fast(&core.build_action(Owner::Manual, &cmd).unwrap())
        };
        let batch = |core: &Core, oids: &[u64]| {
            let cmd = ExecCmd::CancelBatch {
                req_id: 1,
                coin: coin.clone(),
                cancels: oids.iter().map(|oid| (asset, *oid)).collect(),
            };
            is_fast(&core.build_action(Owner::Manual, &cmd).unwrap())
        };
        let by_cloid = |core: &Core, cloids: &[Cloid]| {
            let cmd = ExecCmd::CancelByCloidBatch {
                req_id: 1,
                coin: coin.clone(),
                asset,
                cloids: cloids.to_vec(),
            };
            let one = ExecCmd::CancelByCloid {
                req_id: 1,
                coin: coin.clone(),
                asset,
                cloid: cloids[0],
            };
            let fast = is_fast(&core.build_action(Owner::Manual, &cmd).unwrap());
            if cloids.len() == 1 {
                assert_eq!(
                    fast,
                    is_fast(&core.build_action(Owner::Manual, &one).unwrap())
                );
            }
            fast
        };
        // a resting order, and an order an engine placed a moment ago (not in the list yet)
        assert!(by_oid(&core, 1) && by_oid(&core, 77));
        assert!(batch(&core, &[1, 77]));
        assert!(by_cloid(&core, &[resting]) && by_cloid(&core, &[make_cloid(7, 0, 9)]));
        // a trigger: by its oid, by its cloid (an earlier session's, and this session's own)
        assert!(!by_oid(&core, 2));
        assert!(
            !batch(&core, &[1, 2]),
            "one trigger in the batch: no flag on it"
        );
        assert!(!by_cloid(&core, &[earlier_stop]) && !by_cloid(&core, &[own_stop]));
        assert!(!by_cloid(&core, &[resting, own_stop]));
        // CANCEL ALL sends the two kinds apart
        let [rest, triggers] = core.split_triggers(vec![(asset, 1), (asset, 2), (asset, 77)]);
        assert_eq!(rest, [(asset, 1), (asset, 77)]);
        assert_eq!(triggers, [(asset, 2)]);
        // one order refused: the flag stays; the whole action refused: off until the next start
        core.on_fast_cancel_refused(
            &coin,
            "Fast cancel cannot be used for trigger orders.".into(),
            false,
        );
        assert!(by_oid(&core, 1));
        core.on_fast_cancel_refused(&coin, "Failed to deserialize the action".into(), true);
        assert!(!by_oid(&core, 1) && !batch(&core, &[1, 77]) && !by_cloid(&core, &[resting]));
        assert_eq!(core.priority_view(now_ms())["fast_cancels"], false);
    }

    /// The hold of a non-trading action: only on a live account, only while an algorithm works,
    /// and not within the half minute the person allowed.
    #[test]
    fn a_non_trading_action_is_held_only_while_an_algorithm_works() {
        let (mut core, _rx, _ui) = offline_core(2);
        let coin = core.universe.markets[0].coin.clone();
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        let now = now_ms();
        assert_eq!(core.non_trading_hold("updateLeverage", now), None);
        let params: ChaseParams =
            serde_json::from_value(json!({ "coin": coin, "is_buy": true, "usd": 100.0 })).unwrap();
        core.on_api(ApiRequest::ChaseStart(params)).unwrap();
        // paper sends nothing to the exchange: nothing to hold
        assert_eq!(core.non_trading_hold("updateLeverage", now), None);
        core.exec_mode = ExecMode::Live;
        let hold = core.non_trading_hold("updateLeverage", now).expect("held");
        assert!(
            hold.starts_with("updateLeverage waits: 1 algorithm with working orders"),
            "{hold}"
        );
        assert!(core
            .on_api(ApiRequest::NonTradingCheck {
                kind: "approveAgent".into()
            })
            .unwrap_err()
            .starts_with("approveAgent waits"));
        // allowed: for half a minute and no longer
        core.exec_mode = ExecMode::Paper;
        let until = core.allow_non_trading(now)["until_ms"].as_u64().unwrap();
        core.exec_mode = ExecMode::Live;
        assert_eq!(until, now + NON_TRADING_ALLOW_MS);
        assert_eq!(core.non_trading_hold("setReferrer", until - 1), None);
        assert!(core.non_trading_hold("setReferrer", until).is_some());
    }

    fn answered(statuses: Vec<OrderStatus>) -> hl_core::Result<(ExchangeResponse, ExecTiming)> {
        Ok((
            ExchangeResponse {
                statuses,
                raw: Value::Null,
            },
            ExecTiming::default(),
        ))
    }

    #[test]
    fn a_fast_cancel_goes_again_only_for_a_refusal_that_is_not_a_gone_order() {
        // canceled, or nothing left to cancel: the flag was not the reason
        assert_eq!(fast_refusal_of(&answered(vec![OrderStatus::Success])), None);
        let gone =
            OrderStatus::Error("Order was never placed, already canceled, or filled.".into());
        assert_eq!(
            fast_refusal_of(&answered(vec![OrderStatus::Success, gone])),
            None
        );
        // one order of the action refused: a trigger among them
        let refused = OrderStatus::Error("Fast cancel cannot be used for trigger orders.".into());
        let refusal = fast_refusal_of(&answered(vec![OrderStatus::Success, refused])).unwrap();
        assert!(!refusal.whole && refusal.reason.contains("trigger"));
        // the whole action refused
        let whole = fast_refusal_of(&Err(hl_core::Error::Exchange(
            "Failed to deserialize the action".into(),
        )))
        .unwrap();
        assert!(whole.whole);
        // a lost answer and a 429 are not refusals of the flag
        assert_eq!(fast_refusal_of(&Err(hl_core::Error::RateLimited)), None);
    }
}

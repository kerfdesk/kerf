// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! `expiresAfter` on ordinary placements only (v1.2.3).
//!
//! Hyperliquid rejects an action that arrives after the `expiresAfter` it was signed with, and its
//! documentation says (exchange endpoint, "Expires After") that "actions consume 5x the usual
//! address-based rate limit when canceled due to a stale `expiresAfter` field": each such refusal
//! costs five times the usual. It does not say what the exchange answers. For an order that
//! nobody wants any more once it is late - a limit ticket, a Smart Maker quote, a ladder rung, a
//! TWAP slice - that refusal is the right answer. For anything that takes risk off, it is the
//! wrong one: a late close is better than none. So the desk signs an expiry on the first kind
//! only, and which kind an order is, is decided in ONE place, [`expiry_of`]:
//!
//! * the orders that carry one: a placement or a modify of the person's own ticket, of a Smart
//!   Maker, a ladder, a split, a TWAP, an iceberg or a conditional entry, that opens (or adds);
//! * everything else carries none: cancels (CANCEL ALL included), exchange stops and take-profits,
//!   every reduce-only order, every order that reduces the position it meets (a close sent
//!   without the flag), a spot sell, FLATTEN ALL and the guard's closes, a pair's legs (the
//!   hedge of an entry and the unwinds of a carry), a reverse, a re-sync's cleanup; leverage and
//!   margin updates, the dead man's switch and the referral are sent through the calls that take
//!   no expiry at all. [`expiry_of`] matches on [`Owner`] and on the command without a wildcard,
//!   so a new owner or a new command cannot compile until it says which it is; what is not known
//!   carries none.
//!
//! The expiry is `exchange time + expires_after_s` (`kerf.toml`, 30; 0 turns it off). Exchange
//! time is this machine's clock plus the offset the desk measures from what the exchange stamps on
//! its own frames (the `time` of every book it follows): the newest ones, the largest difference
//! (a frame that was late shows a smaller one). Without a fresh measure, or when the clocks differ
//! by more than [`MAX_SKEW_MS`], the order goes without an expiry rather than as a refusal that
//! costs five times the usual. After two refusals for expiry in a row the desk stops adding one for the
//! rest of the session and says so once; such a refusal has a reason of its own in the execution
//! log and is never sent again by the desk (an engine that wants the order places a new one).

use super::*;

/// Whether an order carries an expiry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Expiry {
    /// a placement that is worth nothing once it is late
    Ordinary,
    /// carries none; the words say why
    Never(&'static str),
}

/// What every refusal for expiry starts with (the execution log).
pub(super) const EXPIRED: &str = "KERF expiry";

/// The clocks may differ by this much before the desk sends no expiry at all: past it, the
/// machine's clock needs fixing first (the desk says so at the start, see `CLOCK_SKEW_WARN_MS`).
pub(super) const MAX_SKEW_MS: i64 = 5_000;
/// The measure of the exchange's clock uses the frames of this long, and needs one this fresh.
const CLOCK_WINDOW_MS: u64 = 20_000;
const CLOCK_FRESH_MS: u64 = 15_000;
const CLOCK_SAMPLES: usize = 512;
/// A frame seen later than now by more than this was seen before this machine's clock stepped back.
const CLOCK_STEP_MS: u64 = 1_000;
/// This many refusals for expiry in a row turn the expiry off for the session.
pub(super) const EXPIRED_IN_A_ROW: u32 = 2;

/// Decides, for one command of one owner, whether it carries an expiry. The one place.
///
/// `reduces`: the order takes the position it meets down (a sell of a long, a buy of a short);
/// `emergency`: the desk sends it as an emergency close (FLATTEN ALL, a guard's close, a stop);
/// `spot`: the market is spot, where a sell only ever takes exposure off.
pub(super) fn expiry_of(
    owner: Owner,
    cmd: &ExecCmd,
    reduces: bool,
    emergency: bool,
    spot: bool,
) -> Expiry {
    match cmd {
        ExecCmd::Cancel { .. }
        | ExecCmd::CancelBatch { .. }
        | ExecCmd::CancelByCloid { .. }
        | ExecCmd::CancelByCloidBatch { .. } => return Expiry::Never("a cancel"),
        ExecCmd::PlaceTrigger {
            reduce_only: true, ..
        }
        | ExecCmd::ModifyTrigger {
            reduce_only: true, ..
        } => return Expiry::Never("a stop or a take-profit"),
        ExecCmd::Place {
            reduce_only: true, ..
        }
        | ExecCmd::Modify {
            reduce_only: true, ..
        } => return Expiry::Never("a reduce-only order"),
        ExecCmd::PlaceBatch { orders, .. } if orders.iter().any(|o| o.reduce_only) => {
            return Expiry::Never("a reduce-only order")
        }
        // the group's children are reduce-only: an expiry of the action would drop them too
        ExecCmd::PlaceTpsl { .. } => return Expiry::Never("an entry with its stop and target"),
        ExecCmd::Place { .. }
        | ExecCmd::Modify { .. }
        | ExecCmd::PlaceBatch { .. }
        | ExecCmd::PlaceTrigger { .. }
        | ExecCmd::ModifyTrigger { .. } => {}
    }
    if emergency {
        return Expiry::Never("an emergency close");
    }
    if reduces {
        return Expiry::Never("an order that reduces the position it meets");
    }
    let sells = match cmd {
        ExecCmd::Place { is_buy, .. } | ExecCmd::Modify { is_buy, .. } => !*is_buy,
        ExecCmd::PlaceTrigger { is_buy, .. } | ExecCmd::ModifyTrigger { is_buy, .. } => !*is_buy,
        ExecCmd::PlaceBatch { orders, .. } => orders.iter().any(|o| !o.is_buy),
        _ => false,
    };
    if spot && sells {
        return Expiry::Never("a spot sell");
    }
    match owner {
        Owner::Manual
        | Owner::Chase(_)
        | Owner::Ladder(_)
        | Owner::Router(_)
        | Owner::Twap(_)
        | Owner::Entry(_)
        | Owner::Iceberg(_) => Expiry::Ordinary,
        Owner::Pair(_) => Expiry::Never("a leg of a pair"),
        Owner::Reverse(_) => Expiry::Never("a reverse"),
        Owner::Bracket(_) => Expiry::Never("a stop's own order"),
        Owner::Guard => Expiry::Never("the guard"),
        Owner::Resync => Expiry::Never("a re-sync's cleanup"),
    }
}

/// The exchange's clock against this machine's, and how the expiry has fared this session.
#[derive(Debug, Default)]
pub(super) struct ExpiryState {
    /// (when it was seen by this machine, the exchange's stamp less that time), newest last
    samples: VecDeque<(u64, i64)>,
    /// refusals for expiry since the last order that carried one and was not refused for it
    in_a_row: u32,
    /// the expiry is off for the rest of the session
    pub(super) stopped: bool,
    /// orders sent with an expiry / refused for it, this session
    pub(super) sent: u64,
    pub(super) expired: u64,
}

impl ExpiryState {
    /// A stamp of the exchange (`theirs_ms`, the `time` of a frame it sent) seen at `ours_ms`.
    pub(super) fn sample(&mut self, theirs_ms: u64, ours_ms: u64) {
        if theirs_ms == 0 {
            return;
        }
        // this machine's clock stepped back: what was measured before it is another clock's
        if self
            .samples
            .back()
            .is_some_and(|(at, _)| ours_ms + CLOCK_STEP_MS < *at)
        {
            self.samples.clear();
        }
        self.samples
            .push_back((ours_ms, theirs_ms as i64 - ours_ms as i64));
        while self.samples.len() > CLOCK_SAMPLES
            || self
                .samples
                .front()
                .is_some_and(|(at, _)| ours_ms.saturating_sub(*at) > CLOCK_WINDOW_MS)
        {
            self.samples.pop_front();
        }
    }

    /// The exchange's clock less this machine's, in ms, when it was measured lately: the largest
    /// difference of the last seconds (a frame that spent time on the way shows less). `None`
    /// when no frame has been seen for a while, or since this machine's clock stepped back.
    pub(super) fn offset(&self, now: u64) -> Option<i64> {
        let fresh = self.samples.back().is_some_and(|(at, _)| {
            *at <= now + CLOCK_STEP_MS && now.saturating_sub(*at) <= CLOCK_FRESH_MS
        });
        if !fresh {
            return None;
        }
        self.samples
            .iter()
            .filter(|(at, _)| now.saturating_sub(*at) <= CLOCK_WINDOW_MS)
            .map(|(_, delta)| *delta)
            .max()
    }
}

/// Hyperliquid does not document the words of a refusal for expiry (its documentation says the
/// action "will be rejected"). A refusal that says the action expired or went stale counts, and
/// only for a request that carried an expiry; the agent wallet's own "expired" is not one.
pub(super) fn looks_expired(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    (m.contains("expire") || m.contains("stale")) && !m.contains("agent") && !m.contains("wallet")
}

/// `result` with a refusal for expiry in the desk's own words, and whether there was one.
pub(super) fn relabel(result: ExecResult, seconds: u64) -> (ExecResult, bool) {
    match result {
        ExecResult::Rejected { message, .. } if looks_expired(&message) => (
            ExecResult::Rejected {
                kind: RejectKind::Other,
                message: format!(
                    "{EXPIRED}: the order reached Hyperliquid after its expiry ({seconds} s after it was signed) and was refused (\"{message}\") - the clock or the network was too slow. It is not sent again by the desk"
                ),
            },
            true,
        ),
        ExecResult::Batch(items) => {
            let mut any = false;
            let items = items
                .into_iter()
                .map(|item| {
                    let (item, expired) = relabel(item, seconds);
                    any |= expired;
                    item
                })
                .collect();
            (ExecResult::Batch(items), any)
        }
        other => (other, false),
    }
}

impl Core {
    /// The expiry (ms, exchange time) the order of `owner` carries, or none: live only, on
    /// `expires_after_s` above 0, for an ordinary placement ([`expiry_of`]), with a fresh and
    /// believable measure of the exchange's clock, and until the expiry was refused twice in a row.
    pub(super) fn expires_after_for(&self, owner: Owner, cmd: &ExecCmd, now: u64) -> Option<u64> {
        let seconds = self.cfg.expires_after_s;
        if self.exec_mode != ExecMode::Live || seconds == 0 || self.expiry.stopped {
            return None;
        }
        let coin = cmd.coin();
        let position = self.position_of(coin);
        let reduces_side = |is_buy: bool| {
            (position > Decimal::ZERO && !is_buy) || (position < Decimal::ZERO && is_buy)
        };
        let reduces = match cmd {
            ExecCmd::Place { is_buy, .. }
            | ExecCmd::Modify { is_buy, .. }
            | ExecCmd::PlaceTrigger { is_buy, .. } => reduces_side(*is_buy),
            ExecCmd::PlaceBatch { orders, .. } => orders.iter().any(|o| reduces_side(o.is_buy)),
            _ => false,
        };
        let spot = self.universe.get(coin).is_some_and(|m| m.is_spot());
        let emergency = self.emergency_close(owner, cmd);
        if expiry_of(owner, cmd, reduces, emergency, spot) != Expiry::Ordinary {
            return None;
        }
        let offset = self.expiry.offset(now)?;
        if offset.abs() > MAX_SKEW_MS {
            return None;
        }
        let exchange_now = (now as i64 + offset).max(0) as u64;
        Some(exchange_now + seconds * 1_000)
    }

    /// The answer of an order that carried an expiry: refused for it, or not.
    pub(super) fn on_expiry_answer(&mut self, expired: bool, coin: &str, message: &str) {
        if !expired {
            self.expiry.in_a_row = 0;
            return;
        }
        self.expiry.expired += 1;
        self.expiry.in_a_row += 1;
        tracing::warn!("order refused for its expiry on {coin}: {message}");
        if self.expiry.in_a_row >= EXPIRED_IN_A_ROW && !self.expiry.stopped {
            self.expiry.stopped = true;
            let text = format!(
                "{EXPIRED}: {} orders in a row reached Hyperliquid after their expiry - orders carry no expiry for the rest of this session (check this machine's clock and its connection; expires_after_s in kerf.toml sets the allowance, 0 turns the expiry off)",
                self.expiry.in_a_row
            );
            self.log_exec(
                "desk",
                "expiry",
                coin,
                text.clone(),
                "expiry off".into(),
                true,
                Timing::default(),
            );
            self.alert(AlertLevel::Info, coin, text);
        }
        self.state_dirty = true;
    }

    /// What the page and the live check read: the allowance, whether the expiry is on, the clock
    /// offset the desk measures, and how the session has gone.
    pub(super) fn expiry_view(&self, now: u64) -> Value {
        json!({
            "seconds": self.cfg.expires_after_s,
            "on": self.exec_mode == ExecMode::Live
                && self.cfg.expires_after_s > 0
                && !self.expiry.stopped,
            "stopped": self.expiry.stopped,
            "offset_ms": self.expiry.offset(now),
            "sent": self.expiry.sent,
            "refused": self.expiry.expired,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::actions::Tpsl;
    use hl_engines::{make_cloid, BatchOrder};

    fn d(text: &str) -> Decimal {
        Decimal::from_str(text).unwrap()
    }

    fn place(is_buy: bool, tif: Tif, reduce_only: bool) -> ExecCmd {
        ExecCmd::Place {
            req_id: 1,
            coin: "SOAK2".into(),
            asset: 2,
            is_buy,
            px: d("24"),
            sz: d("1"),
            tif,
            reduce_only,
            cloid: make_cloid(0, 1, 1),
        }
    }

    fn modify(reduce_only: bool) -> ExecCmd {
        ExecCmd::Modify {
            req_id: 2,
            coin: "SOAK2".into(),
            asset: 2,
            oid: 9,
            is_buy: true,
            px: d("24"),
            sz: d("1"),
            reduce_only,
            tif: hl_core::actions::Tif::Alo,
            cloid: make_cloid(0, 1, 2),
        }
    }

    fn batch(reduce_only: bool) -> ExecCmd {
        ExecCmd::PlaceBatch {
            req_id: 3,
            coin: "SOAK2".into(),
            asset: 2,
            orders: (0..3)
                .map(|i| BatchOrder {
                    is_buy: true,
                    px: d("24"),
                    sz: d("1"),
                    tif: Tif::Alo,
                    reduce_only: reduce_only && i == 1,
                    cloid: make_cloid(0, 2, i),
                })
                .collect(),
        }
    }

    fn trigger(reduce_only: bool, tpsl: Tpsl) -> ExecCmd {
        ExecCmd::PlaceTrigger {
            req_id: 4,
            coin: "SOAK2".into(),
            asset: 2,
            is_buy: false,
            trigger_px: d("20"),
            limit_px: d("19"),
            sz: d("1"),
            tpsl,
            reduce_only,
            cloid: make_cloid(0, 3, 4),
        }
    }

    fn cancels() -> Vec<ExecCmd> {
        vec![
            ExecCmd::Cancel {
                req_id: 5,
                coin: "SOAK2".into(),
                asset: 2,
                oid: 1,
            },
            ExecCmd::CancelBatch {
                req_id: 6,
                coin: "SOAK2".into(),
                cancels: vec![(2, 1), (2, 2)],
            },
            ExecCmd::CancelByCloid {
                req_id: 7,
                coin: "SOAK2".into(),
                asset: 2,
                cloid: make_cloid(0, 1, 1),
            },
            ExecCmd::CancelByCloidBatch {
                req_id: 8,
                coin: "SOAK2".into(),
                asset: 2,
                cloids: vec![make_cloid(0, 1, 1)],
            },
        ]
    }

    /// Every kind of order, by every owner that can send it: which carry an expiry. Whatever is
    /// not an ordinary placement carries none.
    #[test]
    fn only_ordinary_placements_carry_an_expiry() {
        use Expiry::{Never, Ordinary};
        let id = 1;
        let ordinary_owners = [
            Owner::Manual,
            Owner::Chase(id),
            Owner::Ladder(id),
            Owner::Router(id),
            Owner::Twap(id),
            Owner::Entry(id),
            Owner::Iceberg(id),
        ];
        let never_owners = [
            Owner::Pair(id),
            Owner::Reverse(id),
            Owner::Bracket(id),
            Owner::Guard,
            Owner::Resync,
        ];
        // what an ordinary owner opens with
        let opening = [
            ("a limit order", place(true, Tif::Gtc, false)),
            ("a post-only quote", place(false, Tif::Alo, false)),
            ("a market ticket (IOC)", place(true, Tif::Ioc, false)),
            ("a modify", modify(false)),
            ("a ladder's grid", batch(false)),
            ("a stop-entry", trigger(false, Tpsl::Sl)),
        ];
        for owner in ordinary_owners {
            for (what, cmd) in &opening {
                assert_eq!(
                    expiry_of(owner, cmd, false, false, false),
                    Ordinary,
                    "{owner:?} {what}"
                );
            }
        }
        // the same orders from owners that are not ordinary placers
        for owner in never_owners {
            for (what, cmd) in &opening {
                assert!(
                    matches!(expiry_of(owner, cmd, false, false, false), Never(_)),
                    "{owner:?} {what}"
                );
            }
        }
        // closes and cancels, from every owner
        let closing = [
            ("a reduce-only IOC", place(false, Tif::Ioc, true)),
            ("a reduce-only limit", place(false, Tif::Gtc, true)),
            ("a reduce-only modify", modify(true)),
            ("a batch with a reduce-only order", batch(true)),
            ("an exchange stop", trigger(true, Tpsl::Sl)),
            ("a take-profit", trigger(true, Tpsl::Tp)),
        ];
        for owner in ordinary_owners.into_iter().chain(never_owners) {
            for (what, cmd) in &closing {
                assert!(
                    matches!(expiry_of(owner, cmd, false, false, false), Never(_)),
                    "{owner:?} {what}"
                );
            }
            for cmd in cancels() {
                assert!(
                    matches!(
                        expiry_of(owner, &cmd, false, false, false),
                        Never("a cancel")
                    ),
                    "{owner:?} {cmd:?}"
                );
            }
        }
        // an order that opens but reduces the position it meets, an emergency close, a spot sell
        let ticket = place(false, Tif::Ioc, false);
        assert!(matches!(
            expiry_of(Owner::Manual, &ticket, true, false, false),
            Never(_)
        ));
        assert!(matches!(
            expiry_of(Owner::Manual, &ticket, false, true, false),
            Never(_)
        ));
        assert!(matches!(
            expiry_of(Owner::Manual, &ticket, false, false, true),
            Never("a spot sell")
        ));
        // a spot buy is an ordinary placement
        assert_eq!(
            expiry_of(
                Owner::Manual,
                &place(true, Tif::Ioc, false),
                false,
                false,
                true
            ),
            Ordinary
        );
    }

    /// A live offline core with fresh frames of the exchange's clock at `offset` ms.
    fn live_core(offset: i64, now: u64) -> Core {
        let (mut core, _rx, _ui) = super::super::offline_core(4);
        core.exec_mode = ExecMode::Live;
        for back in [3_000u64, 2_000, 1_000, 0] {
            // the newest frame is the quickest (the older ones spent more time on the way): the
            // exchange's clock is what the largest difference shows
            let seen = now - back;
            let spent = (back / 10) as i64;
            core.expiry
                .sample((seen as i64 + offset - spent) as u64, seen);
        }
        core
    }

    /// The value of the expiry is in the exchange's time; the cases in which a placement goes
    /// without one: no measure of the clock, a stale one, clocks too far apart, the allowance at
    /// 0, paper, the session's expiry stopped, an order that reduces what the account holds.
    #[test]
    fn the_expiry_is_in_exchange_time_and_absent_where_it_cannot_be_trusted() {
        let now = 1_800_000_000_000u64;
        let order = place(true, Tif::Gtc, false);
        let mut core = live_core(0, now);
        assert_eq!(core.cfg.expires_after_s, 30, "the default allowance");
        assert_eq!(
            core.expires_after_for(Owner::Manual, &order, now),
            Some(now + 30_000)
        );
        // this machine's clock 3 s behind the exchange's: the expiry is in the exchange's time
        let behind = live_core(3_000, now);
        assert_eq!(
            behind.expires_after_for(Owner::Manual, &order, now),
            Some(now + 3_000 + 30_000)
        );
        // 3 s ahead
        let ahead = live_core(-3_000, now);
        assert_eq!(
            ahead.expires_after_for(Owner::Manual, &order, now),
            Some(now - 3_000 + 30_000)
        );
        // the allowance is the person's
        core.cfg.expires_after_s = 5;
        assert_eq!(
            core.expires_after_for(Owner::Manual, &order, now),
            Some(now + 5_000)
        );
        core.cfg.expires_after_s = 0;
        assert_eq!(
            core.expires_after_for(Owner::Manual, &order, now),
            None,
            "0 turns it off"
        );
        core.cfg.expires_after_s = 30;
        // clocks too far apart: none, behind or ahead
        for far in [MAX_SKEW_MS + 500, -(MAX_SKEW_MS + 500)] {
            assert_eq!(
                live_core(far, now).expires_after_for(Owner::Manual, &order, now),
                None,
                "{far}"
            );
        }
        // no frame seen, or the last one long ago
        let (mut silent, _rx, _ui) = super::super::offline_core(4);
        silent.exec_mode = ExecMode::Live;
        assert_eq!(silent.expires_after_for(Owner::Manual, &order, now), None);
        assert_eq!(
            core.expires_after_for(Owner::Manual, &order, now + CLOCK_FRESH_MS + 1),
            None
        );
        // paper sends nothing
        core.exec_mode = ExecMode::Paper;
        assert_eq!(core.expires_after_for(Owner::Manual, &order, now), None);
        core.exec_mode = ExecMode::Live;
        // never kinds, through the core
        assert_eq!(
            core.expires_after_for(Owner::Manual, &place(false, Tif::Ioc, true), now),
            None
        );
        assert_eq!(core.expires_after_for(Owner::Guard, &order, now), None);
        for cancel in cancels() {
            assert_eq!(core.expires_after_for(Owner::Manual, &cancel, now), None);
        }
        // an order that opens, sent while the account is long: a sell reduces it, a buy does not
        core.live_positions.push(PositionView {
            coin: "SOAK2".into(),
            szi: "1".into(),
            entry_px: 10.0,
            mark_px: None,
            notional: None,
            upnl: None,
            realized: None,
            realized_open: None,
            margin_used: None,
            liquidation_px: None,
            leverage: None,
            cross: None,
            adl_index: None,
            adl_rank: None,
        });
        assert_eq!(
            core.expires_after_for(Owner::Manual, &place(false, Tif::Ioc, false), now),
            None
        );
        assert!(core
            .expires_after_for(Owner::Manual, &place(true, Tif::Ioc, false), now)
            .is_some());
        // an emergency close of the desk
        assert_eq!(
            core.expires_after_for(Owner::Manual, &trigger(false, Tpsl::Sl), now),
            None,
            "it sells a long"
        );
        // the exchange's stamps of the last seconds: the largest difference is the clock, a late frame shows less
        let mut state = ExpiryState::default();
        state.sample(now - 900, now);
        state.sample(now - 40, now);
        state.sample(now - 300, now);
        assert_eq!(state.offset(now), Some(-40));
        // ... from the step itself, not from the first frame after it
        assert_eq!(state.offset(now - 1_000), Some(-40));
        assert_eq!(state.offset(now - 1_001), None);
        // this machine's clock stepped back: what was measured before is dropped
        state.sample(now + 10_000, now - 60_000);
        assert_eq!(state.offset(now - 60_000), Some(10_000 + 60_000));
    }

    /// The words of a refusal for expiry are the desk's own, in a batch too; the agent wallet's
    /// "expired" and every other refusal stay as they were.
    #[test]
    fn a_refusal_for_expiry_has_a_reason_of_its_own() {
        let refused = |text: &str| ExecResult::Rejected {
            kind: RejectKind::Other,
            message: text.into(),
        };
        let (result, expired) = relabel(
            refused("Action expired: expiresAfter 1700000030000 < 1700000031000"),
            30,
        );
        assert!(expired);
        let ExecResult::Rejected { message, kind } = result else {
            panic!()
        };
        assert_eq!(kind, RejectKind::Other);
        assert!(message.starts_with(EXPIRED), "{message}");
        assert!(
            message.contains("30 s after it was signed") && message.contains("not sent again"),
            "{message}"
        );
        let (_, expired) = relabel(refused("Order could not immediately match"), 30);
        assert!(!expired);
        let (_, expired) = relabel(refused("API wallet expired"), 30);
        assert!(!expired, "an agent's own expiry is not one");
        let (batch, expired) = relabel(
            ExecResult::Batch(vec![
                ExecResult::Resting { oid: 1 },
                refused("order has expired"),
            ]),
            30,
        );
        assert!(expired);
        let ExecResult::Batch(items) = batch else {
            panic!()
        };
        assert!(matches!(items[0], ExecResult::Resting { .. }));
        assert!(
            matches!(&items[1], ExecResult::Rejected { message, .. } if message.starts_with(EXPIRED))
        );
    }

    /// Two refusals for expiry in a row turn the expiry off for the session, said once; an order
    /// that carried one and was not refused for it starts the count again.
    #[test]
    fn two_refusals_for_expiry_in_a_row_turn_it_off_and_say_so_once() {
        let now = 1_800_000_000_000u64;
        let mut core = live_core(0, now);
        let order = place(true, Tif::Gtc, false);
        core.on_expiry_answer(true, "SOAK2", "expired");
        core.on_expiry_answer(false, "SOAK2", "");
        core.on_expiry_answer(true, "SOAK2", "expired");
        assert!(!core.expiry.stopped, "not in a row");
        assert!(core.expires_after_for(Owner::Manual, &order, now).is_some());
        core.on_expiry_answer(true, "SOAK2", "expired");
        assert!(core.expiry.stopped);
        assert_eq!(core.expires_after_for(Owner::Manual, &order, now), None);
        core.on_expiry_answer(true, "SOAK2", "expired");
        let said = core
            .exec_log
            .iter()
            .filter(|e| e.result == "expiry off")
            .count();
        assert_eq!(said, 1, "said once");
        let alerts: Vec<&str> = core.alerts.iter().map(|a| a.message.as_str()).collect();
        assert_eq!(
            alerts
                .iter()
                .filter(|m| m.contains("for the rest of this session"))
                .count(),
            1,
            "{alerts:?}"
        );
        assert_eq!(core.expiry_view(now)["stopped"], true);
        assert_eq!(core.expiry_view(now)["refused"], 4);
    }
}

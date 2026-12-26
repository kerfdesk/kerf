// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! The order check at the door of [`Core::exec`]: nothing whose price or size is not above zero
//! goes any further.
//!
//! A price or size that is missing, not a number, infinite or beyond the decimal range reads as
//! ZERO once it is a `Decimal` ([`px::from_f64`]), so a zero is how a broken number reaches an
//! order. Before this check each call path guarded its own numbers, and a zero price from a NaN
//! mid was checked in no common place: a sell at zero was even moved to the edge of the price
//! corridor by [`Core::band_gate`], which made it a live order at a price nobody chose.
//!
//! Every placement and every modify reaches the exchange through `exec`, so the check sits at its
//! first line, before the corridor, the spot gate, the rate guard and the order bookkeeping: a
//! refused order costs no request budget and leaves no trace but its log line. Nothing the desk
//! sends carries a zero price or size on purpose - a market order has a bounding price, a stop a
//! size and a trigger price, cancels carry none of them - so there is no exemption. The signer
//! ([`hl_core::client::sign_action`]) refuses the same numbers for any caller that does not come
//! through the desk, with the same definition ([`px::positive`]).

use super::*;

/// What every refusal of this check starts with (the execution log, the answer to the caller).
pub(super) const ORDER_CHECK: &str = "KERF order check";

/// (which order of a batch as `(place, of)`, the name of the number, its value)
type BadNumber = (Option<(usize, usize)>, &'static str, Decimal);

/// The first number of `cmd` that is not above zero. The price comes before the size, the size before a
/// trigger price, as in [`hl_core::actions::OrderWire::bad_number`].
fn first_bad_number(cmd: &ExecCmd) -> Option<BadNumber> {
    let pair = |px: Decimal, sz: Decimal| {
        if !px::positive(px) {
            Some(("price", px))
        } else if !px::positive(sz) {
            Some(("size", sz))
        } else {
            None
        }
    };
    match cmd {
        ExecCmd::Place { px, sz, .. } | ExecCmd::Modify { px, sz, .. } => {
            pair(*px, *sz).map(|(what, value)| (None, what, value))
        }
        ExecCmd::PlaceBatch { orders, .. } => orders.iter().enumerate().find_map(|(at, order)| {
            pair(order.px, order.sz)
                .map(|(what, value)| (Some((at + 1, orders.len())), what, value))
        }),
        ExecCmd::PlaceTrigger {
            trigger_px,
            limit_px,
            sz,
            ..
        }
        | ExecCmd::ModifyTrigger {
            trigger_px,
            limit_px,
            sz,
            ..
        } => pair(*limit_px, *sz)
            .or_else(|| (!px::positive(*trigger_px)).then_some(("trigger price", *trigger_px)))
            .map(|(what, value)| (None, what, value)),
        ExecCmd::PlaceTpsl {
            entry, children, ..
        } => {
            let of = 1 + children.len();
            pair(entry.px, entry.sz)
                .map(|(what, value)| (Some((1, of)), what, value))
                .or_else(|| {
                    children.iter().enumerate().find_map(|(at, child)| {
                        pair(child.limit_px, child.sz)
                            .or_else(|| {
                                (!px::positive(child.trigger_px))
                                    .then_some(("trigger price", child.trigger_px))
                            })
                            .map(|(what, value)| (Some((at + 2, of)), what, value))
                    })
                })
        }
        ExecCmd::Cancel { .. }
        | ExecCmd::CancelBatch { .. }
        | ExecCmd::CancelByCloid { .. }
        | ExecCmd::CancelByCloidBatch { .. } => None,
    }
}

impl Core {
    /// Why `cmd` must not be sent, when a price, a size or a trigger price of it is not above
    /// zero: the market, which number and what it was. `None`: the numbers are fine (a cancel has
    /// none).
    pub(super) fn bad_order_number(&self, cmd: &ExecCmd) -> Option<String> {
        let (place, what, value) = first_bad_number(cmd)?;
        let market = self.display_name(cmd.coin());
        let which = match place {
            Some((at, of)) => format!(" order {at} of {of}"),
            None => String::new(),
        };
        Some(format!(
            "{ORDER_CHECK}: {market}{which} - the {what} is {} (missing, not a number or out of range); an order needs a price and a size above zero - nothing was sent",
            px::wire(value)
        ))
    }

    /// Answers a refused command to its owner as a definite rejection (what the exchange would
    /// have said of such a number, without the round trip) and leaves it in the execution log
    /// and the process log. Nothing was sent, so nothing is counted against the rate guard.
    pub(super) fn refuse_bad_number(&mut self, owner: Owner, cmd: &ExecCmd, message: String) {
        tracing::warn!("{message} ({})", owner.label());
        let timing = Timing {
            decide_us: self.origin.map(|at| at.elapsed().as_micros() as u64),
            ..Default::default()
        };
        let _ = self.tx.send(CoreMsg::Exec(ExecDone {
            owner,
            req_id: cmd.req_id(),
            result: ExecResult::Rejected {
                kind: RejectKind::Other,
                message,
            },
            timing,
            kind: cmd.kind(),
            coin: cmd.coin().to_string(),
            detail: self.exec_detail(cmd),
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hl_core::actions::{Tif, Tpsl};
    use hl_engines::{classify_reject, make_cloid, BatchOrder};

    fn d(text: &str) -> Decimal {
        Decimal::from_str(text).unwrap()
    }

    /// The first market of the offline universe, the way the engines name it.
    fn market(core: &Core) -> (String, u32) {
        let m = &core.universe.markets[0];
        (m.coin.clone(), m.asset_id)
    }

    fn place(core: &Core, px: Decimal, sz: Decimal, tif: Tif, reduce_only: bool) -> ExecCmd {
        let (coin, asset) = market(core);
        ExecCmd::Place {
            req_id: 11,
            coin,
            asset,
            is_buy: false,
            px,
            sz,
            tif,
            reduce_only,
            cloid: make_cloid(0, 1, 11),
        }
    }

    fn modify(core: &Core, px: Decimal, sz: Decimal) -> ExecCmd {
        let (coin, asset) = market(core);
        ExecCmd::Modify {
            req_id: 12,
            coin,
            asset,
            oid: 77,
            is_buy: true,
            px,
            sz,
            reduce_only: false,
            tif: Tif::Alo,
            cloid: make_cloid(0, 1, 12),
        }
    }

    fn batch(core: &Core, numbers: &[(Decimal, Decimal)]) -> ExecCmd {
        let (coin, asset) = market(core);
        ExecCmd::PlaceBatch {
            req_id: 13,
            coin,
            asset,
            orders: numbers
                .iter()
                .enumerate()
                .map(|(i, (px, sz))| BatchOrder {
                    is_buy: true,
                    px: *px,
                    sz: *sz,
                    tif: Tif::Alo,
                    reduce_only: false,
                    cloid: make_cloid(0, 2, i as u64),
                })
                .collect(),
        }
    }

    fn trigger(
        core: &Core,
        trigger_px: Decimal,
        limit_px: Decimal,
        sz: Decimal,
        reduce_only: bool,
    ) -> ExecCmd {
        let (coin, asset) = market(core);
        ExecCmd::PlaceTrigger {
            req_id: 14,
            coin,
            asset,
            is_buy: false,
            trigger_px,
            limit_px,
            sz,
            tpsl: Tpsl::Sl,
            reduce_only,
            cloid: make_cloid(0, 3, 14),
        }
    }

    fn cancels(core: &Core) -> Vec<ExecCmd> {
        let (coin, asset) = market(core);
        vec![
            ExecCmd::Cancel {
                req_id: 21,
                coin: coin.clone(),
                asset,
                oid: 5,
            },
            ExecCmd::CancelBatch {
                req_id: 22,
                coin: coin.clone(),
                cancels: vec![(asset, 5), (asset, 6)],
            },
            ExecCmd::CancelByCloid {
                req_id: 23,
                coin: coin.clone(),
                asset,
                cloid: make_cloid(0, 1, 11),
            },
            ExecCmd::CancelByCloidBatch {
                req_id: 24,
                coin,
                asset,
                cloids: vec![make_cloid(0, 1, 11)],
            },
        ]
    }

    /// Every command that carries numbers, with a zero or a NaN-derived price or size in each
    /// place it can be: (what it is, the command, the number named, what it was).
    fn table(
        core: &Core,
    ) -> Vec<(
        &'static str,
        ExecCmd,
        &'static str,
        &'static str,
        Option<&'static str>,
    )> {
        let nan = px::from_f64(f64::NAN);
        let inf = px::from_f64(f64::INFINITY);
        let (one, hundred) = (d("1"), d("100"));
        vec![
            (
                "a limit order at a zero price",
                place(core, Decimal::ZERO, one, Tif::Gtc, false),
                "price",
                "0",
                None,
            ),
            (
                "a limit order at a NaN price",
                place(core, nan, one, Tif::Gtc, false),
                "price",
                "0",
                None,
            ),
            (
                "a post-only order at an infinite price",
                place(core, inf, one, Tif::Alo, false),
                "price",
                "0",
                None,
            ),
            (
                "an IOC of a zero size",
                place(core, hundred, Decimal::ZERO, Tif::Ioc, false),
                "size",
                "0",
                None,
            ),
            (
                "a reduce-only close at a NaN price",
                place(core, nan, one, Tif::Ioc, true),
                "price",
                "0",
                None,
            ),
            (
                "a reduce-only close of a NaN size",
                place(core, hundred, nan, Tif::Ioc, true),
                "size",
                "0",
                None,
            ),
            (
                "an order at a negative price",
                place(core, d("-5"), one, Tif::Gtc, false),
                "price",
                "-5",
                None,
            ),
            (
                "a modify to a NaN price",
                modify(core, nan, one),
                "price",
                "0",
                None,
            ),
            (
                "a modify to a zero size",
                modify(core, hundred, Decimal::ZERO),
                "size",
                "0",
                None,
            ),
            (
                "a batch whose first order has no price",
                batch(core, &[(Decimal::ZERO, one), (hundred, one)]),
                "price",
                "0",
                Some("order 1 of 2"),
            ),
            (
                "a batch whose last order has no size",
                batch(core, &[(hundred, one), (d("101"), one), (d("102"), nan)]),
                "size",
                "0",
                Some("order 3 of 3"),
            ),
            (
                "a stop with no bounding price",
                trigger(core, hundred, Decimal::ZERO, one, true),
                "price",
                "0",
                None,
            ),
            (
                "a stop of no size",
                trigger(core, hundred, d("99"), Decimal::ZERO, true),
                "size",
                "0",
                None,
            ),
            (
                "a stop with no trigger price",
                trigger(core, nan, d("99"), one, true),
                "trigger price",
                "0",
                None,
            ),
            (
                "a stop-entry with no trigger price",
                trigger(core, Decimal::ZERO, d("99"), one, false),
                "trigger price",
                "0",
                None,
            ),
        ]
    }

    fn drain(rx: &mut mpsc::UnboundedReceiver<CoreMsg>) -> Vec<ExecDone> {
        let mut done = Vec::new();
        while let Ok(message) = rx.try_recv() {
            if let CoreMsg::Exec(answer) = message {
                done.push(answer);
            }
        }
        done
    }

    #[test]
    fn the_check_names_the_market_and_the_number_for_every_kind_of_order() {
        let (core, _rx, _ui) = offline_core(4);
        let name = core.display_name(&market(&core).0);
        for (what, cmd, number, wire, place) in table(&core) {
            let why = core
                .bad_order_number(&cmd)
                .unwrap_or_else(|| panic!("{what}: not refused"));
            assert!(why.starts_with(ORDER_CHECK), "{what}: {why}");
            assert!(
                why.contains(&format!("{name} ")),
                "{what}: names the market: {why}"
            );
            assert!(
                why.contains(&format!("the {number} is {wire} ")),
                "{what}: {why}"
            );
            if let Some(place) = place {
                assert!(why.contains(place), "{what}: {why}");
            }
            assert!(why.contains("nothing was sent"), "{what}: {why}");
            // the exchange's own words for these numbers are not borrowed: a rate limit or a
            // margin refusal this is not
            assert_eq!(classify_reject(&why), RejectKind::Other, "{what}: {why}");
        }
        // sound numbers and cancels pass, whatever their kind
        let ok = [
            place(&core, d("100"), d("1"), Tif::Gtc, false),
            place(&core, d("0.00001"), d("0.001"), Tif::Ioc, true),
            modify(&core, d("100"), d("1")),
            batch(&core, &[(d("100"), d("1")), (d("101"), d("2"))]),
            trigger(&core, d("100"), d("99"), d("1"), true),
            trigger(&core, d("100"), d("99"), d("1"), false),
        ];
        for cmd in ok.iter().chain(cancels(&core).iter()) {
            assert_eq!(core.bad_order_number(cmd), None, "{cmd:?}");
        }
    }

    /// PAPER, through `exec`: the caller gets the reason, the log says it, the paper exchange
    /// receives nothing, and a sound order after the bad ones goes through as always.
    #[test]
    fn exec_refuses_bad_numbers_and_the_exchange_engine_never_sees_them() {
        let (mut core, mut rx, _ui) = offline_core(4);
        let (coin, _) = market(&core);
        core.on_ws(WsEvent::Book(synthetic_book(&coin, 10.0, 3)));
        let name = core.display_name(&coin);
        let wanted = table(&core);
        let count = wanted.len();
        for (what, cmd, number, wire, _) in wanted {
            let (req_id, kind) = (cmd.req_id(), cmd.kind());
            core.exec(Owner::Manual, cmd);
            let mut answers = drain(&mut rx);
            assert_eq!(answers.len(), 1, "{what}: one answer");
            let answer = answers.pop().unwrap();
            assert_eq!(
                (answer.req_id, answer.kind, answer.coin.as_str()),
                (req_id, kind, coin.as_str()),
                "{what}"
            );
            match &answer.result {
                ExecResult::Rejected {
                    kind: RejectKind::Other,
                    message,
                } => {
                    assert!(message.starts_with(ORDER_CHECK), "{what}: {message}");
                    assert!(
                        message.contains(&name)
                            && message.contains(&format!("the {number} is {wire} ")),
                        "{what}: {message}"
                    );
                }
                other => panic!("{what}: {other:?}"),
            }
            // the desk takes the answer as it takes every one: it lands in the execution log
            core.on_exec_done(answer);
        }
        assert_eq!(
            core.paper.orders().count(),
            0,
            "no order reached the paper exchange"
        );
        assert_eq!(
            core.paper.triggers().count(),
            0,
            "no stop reached the paper exchange"
        );
        assert!(core.paper.positions().is_empty());
        // the refusals are in the log, as refusals
        let refused: Vec<_> = core
            .exec_log
            .iter()
            .filter(|entry| entry.result.starts_with(ORDER_CHECK))
            .collect();
        assert_eq!(refused.len(), count, "every refusal is logged");
        assert!(refused.iter().all(|entry| !entry.ok));
        // nothing was charged to the rate guard
        assert_eq!(core.stats.orders_sent, 0);

        // a sound order right after: resting on the paper book
        let (cmd_coin, asset) = market(&core);
        let mid = core.mid_of(&cmd_coin).expect("a mid");
        assert!(mid > 5.0, "a book to rest under: {mid}");
        let resting = ExecCmd::Place {
            req_id: 90,
            coin: cmd_coin,
            asset,
            is_buy: true,
            px: px::from_f64(mid * 0.5),
            sz: px::from_f64(2000.0 / mid),
            tif: Tif::Alo,
            reduce_only: false,
            cloid: make_cloid(0, 1, 90),
        };
        core.exec(Owner::Manual, resting);
        let answers = drain(&mut rx);
        assert!(
            matches!(answers[0].result, ExecResult::Resting { .. }),
            "a sound order after the bad ones rests: {:?}",
            answers[0].result
        );
        assert_eq!(core.paper.orders().count(), 1);
    }

    /// LIVE, over a real socket to the mock exchange: bad numbers send no request at all (not
    /// even to be refused), and the sound order after them does.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn live_bad_numbers_send_nothing_to_the_exchange() {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let mock =
            crate::mock_exchange::MockExchange::start(&user.to_hex(), &agent.address().to_hex())
                .await;
        let (mut core, mut rx, _ui) = offline_core(4);
        core.client = Arc::new(
            HlClient::with_test_endpoint(Network::Mainnet, &mock.api_url).expect("a client"),
        );
        core.exec_mode = ExecMode::Live;
        core.agent = Some(Arc::new(agent));
        core.user = Some(user);
        core.account_role = AccountRole::Master;
        for (what, cmd, ..) in table(&core) {
            core.exec(Owner::Manual, cmd);
            let answers = drain(&mut rx);
            let results: Vec<&ExecResult> = answers.iter().map(|done| &done.result).collect();
            assert!(
                matches!(&results[..], [ExecResult::Rejected { message, .. }] if message.starts_with(ORDER_CHECK)),
                "{what}: {results:?}"
            );
        }
        // a sound order goes out
        let sound = place(&core, d("100"), d("1"), Tif::Alo, false);
        core.exec(Owner::Manual, sound);
        super::super::mock_exchange_tests::wait_for("the sound order at the exchange", || {
            let sent = mock.requests().len();
            async move { (sent > 0).then_some(()) }
        })
        .await;
        let sent = mock.requests();
        assert_eq!(sent.len(), 1, "only the sound order was sent: {sent:?}");
        assert_eq!(sent[0].action["type"], "order");
        assert_eq!(sent[0].action["orders"][0]["p"], "100");
    }
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A strategy started in Propose mode on a LIVE desk over a mock exchange: its signals become
//! proposals on the desk's queue and reach the exchange only when the desk page confirms; the
//! bus's limits and clock apply; a proposal that is rejected, expired or refused leaves the
//! strategy flat (an exit of nothing proposes nothing); stopping it takes its waiting proposal
//! back; at its loss limit it asks for the exit and closes nothing itself. The strategy's time is a
//! clock the test moves; the desk's page is the request the page's routes send (`ProposalOp`).

use super::*;
use crate::core::mock_chaos_tests::{desk_on, stop};
use crate::core::mock_exchange_tests::{wait_for, LiveDesk};
use crate::mock_exchange::{MockExchange, PERP_COIN};
use crate::script_runner::{self, Clock, EntryMode, ExitMode, Limits, Mode, StartBody, Strategies};
use std::sync::atomic::{AtomicU64, Ordering};

const MINUTE: u64 = 60_000;
const NAME: &str = "bar bot";

/// A desk on the mock, the strategies of its process, and the time they go by.
struct Run {
    mock: MockExchange,
    desk: LiveDesk,
    strategies: Strategies,
    time: Arc<AtomicU64>,
    clock: Clock,
    /// the open of the bar in which the strategy starts
    open: u64,
}

impl Run {
    /// `plan[i]` is the close of the bar `i` minutes after the start (40 for any other): every bar
    /// of the story is on the mock from the start and only the strategy's clock moves, so what the
    /// desk caches of the history (it reads it again only after 5 s) is never out of date.
    async fn new(plan: &[f64]) -> Run {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        let open = now_ms() / MINUTE * MINUTE;
        let time = Arc::new(AtomicU64::new(open + 30_000));
        let clock: Clock = {
            let time = time.clone();
            Arc::new(move || time.load(Ordering::SeqCst))
        };
        let at = |m: i64| (open as i64 + m * MINUTE as i64) as u64;
        let bars: Vec<(u64, f64, f64, f64, f64, f64)> = (-40..=plan.len() as i64 + 4)
            .map(|m| {
                let c = usize::try_from(m)
                    .ok()
                    .and_then(|i| plan.get(i).copied())
                    .unwrap_or(40.0);
                (at(m), c, c + 0.05, c - 0.05, c, 10.0)
            })
            .collect();
        mock.set_candles(PERP_COIN, &bars);
        let run = Run {
            mock,
            desk,
            strategies: Arc::default(),
            time,
            clock,
            open,
        };
        // the proposals live a long time: the strategy's time is not the queue's
        run.page(ProposalOp::Settings(Some(json!({ "ttl_default_s": 300 }))))
            .await
            .unwrap();
        run
    }

    /// The bar `k` minutes after the start has closed: the strategy sees it on its next poll.
    fn close_bar(&self, k: u64) {
        self.time
            .store(self.open + (k + 1) * MINUTE + 3_000, Ordering::SeqCst);
    }

    async fn start(&self, source: &str, mode: Mode, kill_usd: f64) -> u32 {
        let body = StartBody {
            name: NAME.into(),
            source: source.into(),
            coin: PERP_COIN.into(),
            interval: Interval::M1,
            inputs: Default::default(),
            limits: Some(Limits {
                max_notional_usd: 30.0,
                max_trades_per_hour: 8,
                kill_on_drawdown_usd: kill_usd,
            }),
            entry: EntryMode::SmartMaker,
            exit: ExitMode::ChaseClose,
            order_usd: Some(20.0),
            urgency: None,
        };
        let started = script_runner::start_with_clock_as(
            &self.strategies,
            self.desk.handle.link(""),
            body,
            mode,
            self.clock.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            started["mode"],
            if mode == Mode::Propose {
                "propose"
            } else {
                "trade"
            }
        );
        started["id"].as_u64().unwrap() as u32
    }

    async fn strategy(&self, id: u32) -> script_runner::StrategyView {
        script_runner::views(&self.strategies)
            .await
            .into_iter()
            .find(|v| v.id == id)
            .unwrap()
    }

    async fn evaluated(&self, id: u32, n: u64) {
        wait_for(&format!("evaluation {n}"), || async move {
            (self.strategy(id).await.evaluations >= n).then_some(())
        })
        .await;
    }

    async fn status_is(&self, id: u32, want: &str) -> script_runner::StrategyView {
        wait_for(&format!("strategy {id} {want}"), || async move {
            Some(self.strategy(id).await).filter(|v| v.status == want)
        })
        .await
    }

    /// An action of the strategy's list by its word (and a part of its detail).
    async fn action(&self, id: u32, word: &str, part: &str) -> script_runner::Action {
        wait_for(&format!("the action {word} {part}"), || async move {
            self.strategy(id)
                .await
                .actions
                .into_iter()
                .find(|a| a.action == word && a.detail.contains(part))
        })
        .await
    }

    /// What the desk page sends.
    async fn page(&self, op: ProposalOp) -> Result<Value, String> {
        self.desk.handle.request(ApiRequest::Proposal(op)).await
    }

    async fn queue(&self) -> Value {
        self.page(ProposalOp::View { finished: 50 }).await.unwrap()
    }

    /// The first proposal waiting in the desk's queue.
    async fn waiting(&self) -> Value {
        wait_for("a proposal waiting", || async move {
            self.queue().await["pending"].get(0).cloned()
        })
        .await
    }

    async fn pending_count(&self) -> usize {
        self.queue().await["pending"].as_array().unwrap().len()
    }

    async fn finished(&self, status: &str) -> Vec<Value> {
        self.queue().await["finished"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|p| p["status"] == status)
            .cloned()
            .collect()
    }

    async fn confirm(&self, id: &str) -> Result<Value, String> {
        self.page(ProposalOp::Confirm {
            id: id.into(),
            double: true,
        })
        .await
    }

    async fn reject(&self, id: &str) {
        self.page(ProposalOp::Reject { id: id.into() })
            .await
            .unwrap();
    }

    fn orders(&self) -> usize {
        self.mock
            .requests()
            .iter()
            .filter(|r| r.kind() == "order")
            .count()
    }

    async fn the_exchange_has_orders(&self, n: usize) {
        wait_for(&format!("{n} orders at the exchange"), || async move {
            (self.orders() >= n).then_some(())
        })
        .await;
    }

    /// The desk's own position on the market, from its summary.
    async fn desk_position(&self) -> f64 {
        let summary = self
            .desk
            .handle
            .request(ApiRequest::DeskSummary)
            .await
            .unwrap();
        summary["positions"]
            .as_array()
            .and_then(|rows| rows.iter().find(|p| p["coin"] == PERP_COIN))
            .and_then(|p| p["szi"].as_str().and_then(|s| s.parse::<f64>().ok()))
            .unwrap_or(0.0)
    }

    async fn desk_is_long(&self) {
        wait_for("the desk long", || async move {
            (self.desk_position().await > 0.0).then_some(())
        })
        .await;
    }

    async fn desk_is_flat(&self) {
        wait_for("the desk flat", || async move {
            (self.desk_position().await == 0.0).then_some(())
        })
        .await;
    }

    /// The strategy is long: its entry was proposed, confirmed, and the exchange filled it.
    async fn go_long(&self, id: u32, bar: u64, evaluations: u64) {
        self.close_bar(bar);
        self.evaluated(id, evaluations).await;
        let waiting = self.waiting().await;
        self.confirm(waiting["id"].as_str().unwrap()).await.unwrap();
        self.the_exchange_has_orders(1).await;
        // another trader sells into the resting bid: the desk is long
        self.mock.taker(PERP_COIN, false, "39.9", "5");
        self.desk_is_long().await;
    }
}

/// A signal in Propose mode puts nothing on the exchange: the proposal waits in the desk's queue
/// under the strategy's name with its numbers, one at a time, and exactly one order goes out when
/// the page confirms. A LIVE desk never confirms by itself, whatever the setting says.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_signal_in_propose_mode_reaches_the_exchange_only_when_the_page_confirms() {
    let r = Run::new(&[]).await;
    r.page(ProposalOp::Settings(Some(
        json!({ "auto_confirm_paper": true }),
    )))
    .await
    .unwrap();
    let id = r.start("enter_long(close > 39)", Mode::Propose, 50.0).await;
    r.close_bar(1);
    let waiting = r.waiting().await;
    assert_eq!(waiting["source"], "script");
    assert_eq!(waiting["client"], NAME);
    assert_eq!(waiting["label"], "script:bar bot");
    assert_eq!(waiting["method"], "smart_maker");
    assert_eq!(waiting["side"], "buy");
    assert_eq!(waiting["size_usd"], 20.0);
    let reason = waiting["reason"].as_str().unwrap();
    assert!(
        reason.contains("enter_long") && reason.contains("close 40"),
        "{reason}"
    );
    assert_eq!(waiting["mode"], "live");
    assert_eq!(r.queue().await["auto_confirm_active"], false, "LIVE: never");
    r.evaluated(id, 1).await;
    assert_eq!(r.orders(), 0, "proposed, not placed");
    let said = r.action(id, "enter_long", "waiting for a person").await;
    assert!(
        said.ok && said.detail.contains("$20.00 by Smart Maker"),
        "{said:?}"
    );
    assert_eq!(r.strategy(id).await.mode, Mode::Propose);

    // the same signal on the next bars: one proposal waits, never two, and nothing is placed
    r.close_bar(2);
    r.evaluated(id, 2).await;
    assert_eq!(r.pending_count().await, 1);
    assert_eq!(r.orders(), 0);

    // the page confirms: exactly one order, the Smart Maker's, post-only at the touch
    let pid = waiting["id"].as_str().unwrap();
    let done = r.confirm(pid).await.unwrap();
    assert_eq!(done["status"], "executed");
    assert_eq!(done["decided_by"], "desk");
    r.the_exchange_has_orders(1).await;
    assert_eq!(r.orders(), 1);
    r.action(id, "confirmed", "confirmed").await;
    // the entry works: the next bars ask for nothing on top of it
    r.close_bar(3);
    r.evaluated(id, 3).await;
    assert_eq!(
        r.pending_count().await,
        0,
        "an entry is working: no second one"
    );
    assert_eq!(r.orders(), 1);

    // stopping it cancels the entry that works, like a strategy that trades
    script_runner::stop(&r.strategies, id, false).await.unwrap();
    r.status_is(id, "stopped").await;
    wait_for("nothing resting", || async {
        r.mock
            .orders()
            .iter()
            .all(|o| o.coin != PERP_COIN)
            .then_some(())
    })
    .await;
    stop(r.desk).await;
}

/// The bus's limit refuses a proposal in the bus's words and the strategy goes on; one nobody
/// decides expires and is never executed; the strategy asks again on a later signal.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_over_limit_proposal_is_refused_with_its_reason_and_an_expired_one_is_never_executed() {
    let r = Run::new(&[]).await;
    r.page(ProposalOp::Settings(Some(
        json!({ "max_usd_per_proposal": 15 }),
    )))
    .await
    .unwrap();
    let id = r.start("enter_long(close > 39)", Mode::Propose, 50.0).await;
    r.close_bar(1);
    let refused = r.action(id, "enter_long", "limit_per_proposal").await;
    assert!(!refused.ok, "{refused:?}");
    assert!(
        refused.detail.contains("$20.00") && refused.detail.contains("$15.00"),
        "{}",
        refused.detail
    );
    assert_eq!(r.strategy(id).await.status, "running");
    assert_eq!(r.pending_count().await, 0);
    assert_eq!(r.orders(), 0);

    // within the limit it is asked; nobody decides; its time runs out
    r.page(ProposalOp::Settings(Some(
        json!({ "max_usd_per_proposal": 100 }),
    )))
    .await
    .unwrap();
    r.close_bar(2);
    let waiting = r.waiting().await;
    let pid = waiting["id"].as_str().unwrap().to_string();
    r.page(ProposalOp::Clock(400_000)).await.unwrap();
    wait_for("the proposal expired", || async {
        Some(r.finished("expired").await)
            .filter(|rows| rows.iter().any(|p| p["id"] == pid.as_str()))
    })
    .await;
    assert_eq!(r.orders(), 0, "an expired proposal sends nothing");
    let late = r.confirm(&pid).await.unwrap_err();
    assert!(
        late.starts_with("not_pending: ") || late.starts_with("expired: "),
        "{late}"
    );
    r.action(id, "expired", "not decided within").await;
    assert_eq!(r.orders(), 0);

    // it believes nothing is in flight: the next signal asks again
    r.page(ProposalOp::Clock(0)).await.unwrap();
    r.close_bar(3);
    let again = r.waiting().await;
    assert_ne!(again["id"], pid.as_str());
    assert_eq!(r.orders(), 0);
    script_runner::stop(&r.strategies, id, false).await.unwrap();
    stop(r.desk).await;
}

/// An entry that a person rejects leaves the strategy flat: the exit signal that follows proposes
/// nothing (an exit of nothing would open the other side), and a later entry signal asks again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rejected_entry_leaves_the_strategy_flat_and_an_exit_of_nothing_proposes_nothing() {
    let r = Run::new(&[40.0, 41.0, 38.0, 41.0]).await;
    let id = r
        .start(
            "enter_long(close > 40.5)\nexit_long(close < 39.5)",
            Mode::Propose,
            50.0,
        )
        .await;
    r.close_bar(1);
    let entry = r.waiting().await;
    assert_eq!(entry["side"], "buy");
    r.reject(entry["id"].as_str().unwrap()).await;
    r.action(id, "rejected", "rejected at the desk").await;
    // the exit signal arrives on the next bar: the desk holds nothing, so nothing is proposed
    r.close_bar(2);
    r.evaluated(id, 2).await;
    assert_eq!(r.pending_count().await, 0);
    let queue = r.queue().await;
    assert!(
        queue["finished"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["method"] == "smart_maker"),
        "no exit was proposed: {queue}"
    );
    assert_eq!(queue["finished_total"], 1);
    let strategy = r.strategy(id).await;
    assert!(
        strategy.actions.iter().all(|a| a.action != "exit_long"),
        "{:?}",
        strategy.actions
    );
    assert_eq!(strategy.position, 0.0);
    assert_eq!(r.orders(), 0);
    // a later entry signal asks again
    r.close_bar(3);
    let again = r.waiting().await;
    assert_eq!(again["side"], "buy");
    script_runner::stop(&r.strategies, id, false).await.unwrap();
    stop(r.desk).await;
}

/// Entry confirmed and filled, then the exit: proposed as a Chase Exit of the whole position;
/// rejected, it is asked again on a later exit signal, one at a time; confirmed, the position closes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_is_proposed_while_the_position_is_held_one_at_a_time_and_closes_when_confirmed() {
    let r = Run::new(&[40.0, 41.0, 38.0, 38.0, 38.0, 38.0]).await;
    let id = r
        .start(
            "enter_long(close > 40.5)\nexit_long(close < 39.5)",
            Mode::Propose,
            50.0,
        )
        .await;
    r.go_long(id, 1, 1).await;

    // the exit signal: a Chase Exit of the whole position, with the numbers of the bar
    r.close_bar(2);
    let exit = r.waiting().await;
    assert_eq!(exit["method"], "chase_exit");
    assert_eq!(exit["side"], "sell");
    assert_eq!(exit["source"], "script");
    assert!(exit["reason"].as_str().unwrap().contains("exit_long"));
    assert_eq!(r.orders(), 1, "only the entry is at the exchange");
    // the person says no: it is still long and says so
    r.reject(exit["id"].as_str().unwrap()).await;
    r.action(id, "rejected", "rejected at the desk").await;
    assert!(r.desk_position().await > 0.0);

    // the next exit signal asks again; the one after it does not pile on while it waits
    r.close_bar(3);
    let again = r.waiting().await;
    assert_ne!(again["id"], exit["id"]);
    r.close_bar(4);
    r.evaluated(id, 4).await;
    assert_eq!(r.pending_count().await, 1, "one exit proposal at a time");
    r.action(id, "skipped", "still waiting or working").await;
    assert_eq!(r.orders(), 1);

    // the page confirms: the reduce-only close reaches the exchange, and the fill closes the position
    r.confirm(again["id"].as_str().unwrap()).await.unwrap();
    r.the_exchange_has_orders(2).await;
    r.mock.taker(PERP_COIN, true, "40.1", "5");
    r.desk_is_flat().await;
    // flat again: the exit signal that remains proposes nothing
    r.close_bar(5);
    r.evaluated(id, 5).await;
    assert_eq!(r.pending_count().await, 0);
    assert_eq!(r.orders(), 2);
    script_runner::stop(&r.strategies, id, false).await.unwrap();
    stop(r.desk).await;
}

/// A strategy stopped with a proposal waiting takes it back, and Stop & flatten, which would be an
/// order of its own, is refused for a strategy that proposes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_a_strategy_cancels_its_waiting_proposal_and_it_never_flattens_itself() {
    let r = Run::new(&[]).await;
    let id = r.start("enter_long(close > 39)", Mode::Propose, 50.0).await;
    r.close_bar(1);
    let waiting = r.waiting().await;
    let pid = waiting["id"].as_str().unwrap().to_string();
    let refused = script_runner::stop(&r.strategies, id, true)
        .await
        .unwrap_err();
    assert!(refused.contains("places nothing itself"), "{refused}");
    assert_eq!(r.strategy(id).await.status, "running");
    script_runner::stop(&r.strategies, id, false).await.unwrap();
    let stopped = r.status_is(id, "stopped").await;
    assert_eq!(stopped.reason.as_deref(), Some("stopped"));
    let taken = wait_for("the proposal taken back", || async {
        Some(r.finished("cancelled").await)
            .filter(|rows| rows.iter().any(|p| p["id"] == pid.as_str()))
    })
    .await;
    let row = taken.iter().find(|p| p["id"] == pid.as_str()).unwrap();
    assert!(row["status_reason"]
        .as_str()
        .unwrap()
        .starts_with("withdrawn by the strategy"));
    assert_eq!(r.pending_count().await, 0);
    // the stopped strategy's proposal cannot be confirmed any more: nothing is sent
    assert!(r
        .confirm(&pid)
        .await
        .unwrap_err()
        .starts_with("not_pending: "));
    assert_eq!(r.orders(), 0);
    stop(r.desk).await;
}

/// At its loss limit a strategy that proposes stops and asks for the exit; it places nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn at_its_loss_limit_a_proposing_strategy_stops_and_asks_for_the_exit() {
    let r = Run::new(&[40.0, 41.0]).await;
    let id = r
        .start("enter_long(close > 40.5)", Mode::Propose, 1.0)
        .await;
    r.go_long(id, 1, 1).await;
    r.mock.shock(PERP_COIN, "-10");
    let killed = r.status_is(id, "killed").await;
    let reason = killed.reason.unwrap();
    assert!(reason.contains("limit is $1.00"), "{reason}");
    assert!(reason.contains("places nothing itself"), "{reason}");
    let exit = r.waiting().await;
    assert_eq!(exit["method"], "chase_exit");
    assert_eq!(exit["source"], "script");
    assert!(exit["reason"].as_str().unwrap().contains("loss limit"));
    let kill = killed.actions.iter().find(|a| a.action == "kill").unwrap();
    assert!(
        kill.detail.contains("Proposed a Chase Exit"),
        "{}",
        kill.detail
    );
    // no flatten, no order of its own: only the entry the page confirmed
    assert_eq!(r.orders(), 1);
    assert!(
        r.desk_position().await > 0.0,
        "the position stays until a person decides"
    );
    stop(r.desk).await;
}

/// A close is exempt from the dollar limits, and the exemption cannot open or grow a position: a
/// million-dollar close of a small long, from an AI agent, is taken, is capped to the position, and
/// what reaches the exchange is a reduce-only sell of what is held and nothing more.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exempt_close_reaches_the_exchange_as_a_reduce_only_sell_of_the_position_at_most() {
    let r = Run::new(&[40.0, 41.0]).await;
    // a long of 0.5 (about $20) built by a strategy's proposal the page confirmed, under the usual limits
    let id = r
        .start("enter_long(close > 40.5)", Mode::Propose, 50.0)
        .await;
    r.go_long(id, 1, 1).await;
    script_runner::stop(&r.strategies, id, false).await.unwrap();
    r.status_is(id, "stopped").await;
    r.page(ProposalOp::Settings(Some(
        json!({ "max_usd_per_proposal": 15, "max_usd_per_hour": 15 }),
    )))
    .await
    .unwrap();
    let held = r.desk_position().await;
    assert!(held > 0.0);
    // a million dollars of close: taken, capped to the position
    let asked = r
        .desk
        .handle
        .request(ApiRequest::McpProposal(McpProposalOp::Propose(
            ProposeParams {
                origin: Origin {
                    source: ProposalSource::Mcp,
                    name: "cursor".into(),
                },
                coin: PERP_COIN.into(),
                is_buy: false,
                size_usd: 1_000_000.0,
                method: ProposalMethod::ChaseExit,
                limit_px: None,
                stop_px: None,
                reason: "get out".into(),
                ttl_s: Some(120),
                urgency: None,
            },
        )))
        .await
        .unwrap();
    assert!(asked["size_usd"].as_f64().unwrap() < 1_000.0, "{asked}");
    // the same size as an entry is refused with its limit's words
    let grow = r
        .desk
        .handle
        .request(ApiRequest::McpProposal(McpProposalOp::Propose(
            ProposeParams {
                origin: Origin {
                    source: ProposalSource::Mcp,
                    name: "cursor".into(),
                },
                coin: PERP_COIN.into(),
                is_buy: true,
                size_usd: 1_000_000.0,
                method: ProposalMethod::SmartMaker,
                limit_px: None,
                stop_px: None,
                reason: "more".into(),
                ttl_s: Some(120),
                urgency: None,
            },
        )))
        .await
        .unwrap_err();
    assert!(grow.starts_with("limit_per_proposal: "), "{grow}");
    let before = r.orders();
    r.confirm(asked["id"].as_str().unwrap()).await.unwrap();
    r.the_exchange_has_orders(before + 1).await;
    let order = r
        .mock
        .requests()
        .into_iter()
        .rfind(|q| q.kind() == "order")
        .unwrap();
    let sent = &order.action["orders"][0];
    assert_eq!(sent["r"], true, "reduce-only");
    assert_eq!(sent["b"], false, "a sell");
    let size: f64 = sent["s"].as_str().unwrap().parse().unwrap();
    assert!(size <= held + 1e-9 && size > 0.0, "{size} against {held}");
    stop(r.desk).await;
}

// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! What a strategy decides on is the position as it is when it decides: an entry that fills while the bars are read, a
//! reverse that comes due with the next bar, an order whose fill the desk has not read yet. The strategy is taken
//! through its looks one at a time, so nothing here depends on how fast the machine is.

use super::*;
use crate::script_runner::Mode;
use std::future::Future;

/// The strategy's clock with a door in it: every look at the desk starts by asking for the time, and waits there until
/// the test lets it through. Opened for good when the test ends, however it ends.
struct Door {
    time: Arc<AtomicU64>,
    came: Arc<AtomicU64>,
    let_in: Arc<AtomicU64>,
    shut: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for Door {
    fn drop(&mut self) {
        self.let_in.store(u64::MAX, Ordering::SeqCst);
    }
}

impl Door {
    fn new(now: u64) -> Door {
        Door {
            time: Arc::new(AtomicU64::new(now)),
            came: Arc::default(),
            let_in: Arc::default(),
            shut: Arc::default(),
        }
    }

    fn clock(&self) -> Clock {
        let (time, came) = (self.time.clone(), self.came.clone());
        let (let_in, shut) = (self.let_in.clone(), self.shut.clone());
        Arc::new(move || {
            if shut.load(Ordering::SeqCst) {
                let nth = came.fetch_add(1, Ordering::SeqCst) + 1;
                tokio::task::block_in_place(|| {
                    while let_in.load(Ordering::SeqCst) < nth {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                });
            }
            time.load(Ordering::SeqCst)
        })
    }
}

/// An order that opens, as the exchange got it.
#[derive(Debug, Clone, PartialEq)]
struct Opened {
    is_buy: bool,
    ioc: bool,
}

struct Stage {
    mock: MockExchange,
    desk: super::super::mock_exchange_tests::LiveDesk,
    strategies: Strategies,
    door: Door,
    open: u64,
    id: u32,
    closes: std::sync::Mutex<Vec<(u64, f64)>>,
}

impl Stage {
    /// A strategy on HYPE 1m started in the middle of a minute, on forty flat bars. $20 an order, $100 a position: the
    /// largest position hides no second entry.
    async fn new(source: &str, change: impl FnOnce(&mut StartBody)) -> Stage {
        let (mock, desk) = desk_on(&[PERP_COIN]).await;
        let open = now_ms() / MINUTE * MINUTE;
        let door = Door::new(open + 30_000);
        bars_closing(&mock, open - 40 * MINUTE, open, &[]);
        let mut spec = body(source, 50.0);
        spec.exit = ExitMode::ChaseClose;
        spec.limits = Some(Limits {
            max_notional_usd: 100.0,
            max_trades_per_hour: 20,
            kill_on_drawdown_usd: 50.0,
        });
        change(&mut spec);
        Stage::with(mock, desk, open, door, spec, Mode::Trade).await
    }

    async fn with(
        mock: MockExchange,
        desk: super::super::mock_exchange_tests::LiveDesk,
        open: u64,
        door: Door,
        spec: StartBody,
        mode: Mode,
    ) -> Stage {
        let strategies: Strategies = Arc::default();
        let (link, clock) = (desk.handle.link(""), door.clock());
        let started = script_runner::start_with_clock_as(&strategies, link, spec, mode, clock)
            .await
            .unwrap();
        door.shut.store(true, Ordering::SeqCst);
        Stage {
            id: started["id"].as_u64().unwrap() as u32,
            mock,
            desk,
            strategies,
            door,
            open,
            closes: Default::default(),
        }
    }

    /// The bar `n` after the start has closed at `close`, three seconds ago. The desk's copy of the bars (5 s) is over.
    async fn bar(&self, n: u64, close: f64) {
        tokio::time::sleep(Duration::from_millis(5_200)).await;
        self.closes_at(n, close);
        self.clock_at(n, 3_000);
    }

    /// `ms` after the bar `n` has closed (before it: negative).
    fn clock_at(&self, n: u64, ms: i64) {
        let closed = self.open + (n + 1) * MINUTE;
        let now = closed.saturating_add_signed(ms);
        self.door.time.store(now, Ordering::SeqCst);
    }

    fn closes_at(&self, n: u64, close: f64) {
        let closes = {
            let mut closes = self.closes.lock().unwrap();
            closes.push((self.open + n * MINUTE, close));
            closes.clone()
        };
        let forming = self.open + (n + 1) * MINUTE;
        bars_closing(&self.mock, self.open - 40 * MINUTE, forming, &closes);
    }

    /// Lets the strategy in for one look.
    async fn look_starts(&self) -> u64 {
        let nth = self.door.let_in.load(Ordering::SeqCst) + 1;
        self.at_the_door(nth).await;
        self.door.let_in.store(nth, Ordering::SeqCst);
        nth
    }

    /// The strategy stands at its door for the `nth` time (or has ended): the look before is over.
    async fn at_the_door(&self, nth: u64) {
        wait_for(&format!("the look {nth} of the strategy"), || async move {
            let came = self.door.came.load(Ordering::SeqCst) >= nth;
            (came || self.view().await.status != "running").then_some(())
        })
        .await;
    }

    async fn look(&self) {
        let nth = self.look_starts().await;
        self.at_the_door(nth + 1).await;
    }

    async fn looks(&self, n: usize) {
        for _ in 0..n {
            self.look().await;
        }
    }

    /// A look whose read of the bars takes six seconds: `meanwhile` happens during it.
    async fn look_while<F: Future<Output = ()>>(&self, meanwhile: F) {
        self.mock.delay_candles(6_000);
        let nth = self.look_starts().await;
        wait_for("the slow read of the bars", || async {
            (self.mock.candles_waiting() > 0).then_some(())
        })
        .await;
        meanwhile.await;
        assert!(
            self.mock.candles_waiting() > 0,
            "the scene did not build: the read of the bars is over"
        );
        self.mock.delay_candles(0);
        self.at_the_door(nth + 1).await;
    }

    async fn the_exchange_holds(&self, what: &str, want: impl Fn(Decimal) -> bool) {
        let want = &want;
        wait_for(what, || async move { want(self.held()).then_some(()) }).await;
    }

    async fn view(&self) -> script_runner::StrategyView {
        let views = script_runner::views(&self.strategies).await;
        views.into_iter().find(|v| v.id == self.id).unwrap()
    }

    /// The orders that open the exchange has taken.
    fn opened(&self) -> Vec<Opened> {
        let mut opened = Vec::new();
        for request in self.mock.requests() {
            if request.kind() != "order" || request.status != 200 {
                continue;
            }
            for order in request.action["orders"].as_array().unwrap() {
                if order["r"] == false && order["t"]["limit"].is_object() {
                    opened.push(Opened {
                        is_buy: order["b"] == true,
                        ioc: order["t"]["limit"]["tif"] == "Ioc",
                    });
                }
            }
        }
        opened
    }

    fn resting(&self, is_buy: bool) -> usize {
        let orders = self.mock.orders();
        let ours = orders
            .iter()
            .filter(|o| o.coin == PERP_COIN && o.is_buy == is_buy && o.trigger_px.is_none());
        ours.count()
    }

    async fn rests(&self, is_buy: bool) {
        wait_for("an order of the strategy resting", || async move {
            (self.resting(is_buy) > 0).then_some(())
        })
        .await;
    }

    fn held(&self) -> Decimal {
        self.mock.position(PERP_COIN)
    }

    /// The position the desk's summary shows: what the exchange's last state said.
    async fn summary_shows(&self, what: &str, want: impl Fn(f64) -> bool) {
        let want = &want;
        wait_for(what, || async move {
            let summary = self.desk.handle.request(ApiRequest::DeskSummary).await;
            let summary = summary.ok()?;
            let row = summary["positions"].as_array()?.iter();
            let row = row.into_iter().find(|p| p["coin"] == PERP_COIN);
            let size = row.map_or(Some(0.0), |p| p["szi"].as_str()?.parse::<f64>().ok())?;
            want(size).then_some(())
        })
        .await;
    }

    /// Another trader takes everything the account has resting on that side, and nothing of the others: the book around
    /// it is what it was.
    /// How many fills of the market the desk has seen: a fill comes on the stream, seconds before the account's read.
    async fn fills_known(&self) -> u64 {
        let ask = ApiRequest::MarketResult {
            coin: PERP_COIN.into(),
            since_ms: 0,
        };
        let answer = self.desk.handle.request(ask).await.unwrap();
        answer["fills"].as_u64().unwrap()
    }

    async fn knows_more_fills_than(&self, known: u64) {
        wait_for("the fill on the desk", || async move {
            (self.fills_known().await > known).then_some(())
        })
        .await;
    }

    async fn taken(&self, is_buy: bool) {
        self.taken_of(is_buy, "500").await;
    }

    async fn taken_of(&self, is_buy: bool, sz: &str) {
        let (before, known) = (self.held(), self.fills_known().await);
        let (px, side) = if is_buy { ("39", false) } else { ("41", true) };
        self.mock
            .set_book(PERP_COIN, &[("38", "500")], &[("42", "500")]);
        self.mock.taker(PERP_COIN, side, px, sz);
        self.mock
            .set_book(PERP_COIN, &[("39.99", "50")], &[("40.01", "50")]);
        assert_ne!(self.held(), before, "the resting order was not taken");
        self.knows_more_fills_than(known).await;
    }

    /// The strategy is long by its first bar, with an IOC, and has asked for a reverse on the second: the close rests.
    async fn reversing(&self) {
        self.bar(0, 42.0).await;
        self.look().await;
        self.summary_shows("the long", |size| size > 0.0).await;
        assert!(self.held() > Decimal::ZERO);
        self.bar(1, 38.0).await;
        self.look().await;
        self.rests(false).await;
        assert_eq!(self.opened().len(), 1, "the entry alone so far");
    }

    async fn end(self) {
        let actions = self.view().await.actions;
        println!("{actions:#?}");
        self.mock.delay_arrival(0);
        self.mock.delay_candles(0);
        self.door.let_in.store(u64::MAX, Ordering::SeqCst);
        let _ = script_runner::stop(&self.strategies, self.id, false).await;
        stop(self.desk).await;
    }
}

const REVERSES: &str =
    "enter_long(close > 41)\nenter_short(close < 39)\nexit_short(close > 39 and close < 41)";

/// (round 69, No 2) The close of a reverse ends as the next bar has closed: the reverse is older than a bar and is not
/// sent, and the bar is decided on the position there is. It was sent all the same, and the bar was decided with the
/// size read before it: a second entry on top of the first, an exit that did not go, or an entry against it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_reverse_and_the_next_bar_of_its_side_are_one_entry() {
    late_reverse(38.0, vec![false], -1).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_reverse_is_not_left_open_by_the_exit_of_the_next_bar() {
    late_reverse(40.0, vec![], 0).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_reverse_is_not_met_by_the_other_entry_of_the_next_bar() {
    late_reverse(42.0, vec![true], 1).await;
}

/// `next`: where the bar after the reverse closes. `after`: the entries that go out for it (true: a buy), `side`: the
/// side of the position it leaves.
async fn late_reverse(next: f64, after: Vec<bool>, side: i64) {
    let s = Stage::new(REVERSES, |_| {}).await;
    s.reversing().await;
    s.bar(2, next).await;
    s.taken(false).await;
    s.summary_shows("the close", |size| size == 0.0).await;
    let first = s.opened().len();
    s.look().await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    let went: Vec<bool> = s.opened()[first..].iter().map(|o| o.is_buy).collect();
    let (held, view) = (s.held(), s.view().await);
    assert_eq!(
        went, after,
        "next bar at {next}: {held}, {:?}",
        view.actions
    );
    let sign = i64::from(held > Decimal::ZERO) - i64::from(held < Decimal::ZERO);
    assert_eq!(sign, side, "next bar at {next}: {held}");
    assert_eq!(view.evaluations, 3, "the bar is decided, once");
    s.end().await;
}

/// A reverse sent in the last second of its bar, and the next bar two seconds later: the entry is on its way
/// (`arrives_ms`), or it has filled and the exchange's state does not show it yet. The bar is an exit: it waits until
/// the entry is seen, and closes it. The size read again would be the old one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bar_waits_for_an_entry_that_is_on_its_way() {
    unseen_entry(3_500).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bar_sees_a_fill_that_the_account_read_does_not_show_yet() {
    unseen_entry(0).await;
}

async fn unseen_entry(arrives_ms: u64) {
    let s = Stage::new(REVERSES, |spec| spec.exit = ExitMode::ChaseClose).await;
    s.reversing().await;
    s.taken(false).await;
    s.summary_shows("the close", |size| size == 0.0).await;
    tokio::time::sleep(Duration::from_millis(5_200)).await;
    s.closes_at(2, 40.0);
    s.clock_at(2, -1_000);
    s.mock.delay_arrival(arrives_ms);
    if arrives_ms == 0 {
        s.mock.freeze_account(60_000);
    }
    s.look().await;
    s.clock_at(2, 3_000);
    s.look().await;
    s.mock.delay_arrival(0);
    wait_for("the entry of the reverse", || async {
        (s.opened().len() == 2).then_some(())
    })
    .await;
    s.looks(2).await;
    let view = s.view().await;
    let exits = view.actions.iter().filter(|a| a.action == "exit_short");
    assert_eq!(exits.count(), 1, "{:?}", view.actions);
    // the close of the exit rests: it is taken, and nothing is left
    s.rests(true).await;
    s.taken(true).await;
    assert_eq!(s.held(), Decimal::ZERO);
    assert_eq!(view.evaluations, 3, "the bar is decided, once");
    s.end().await;
}

const EXITS: &str = "enter_long(close > 41)\nexit_long(close < 39)";

/// (round 69, No 3) A resting entry fills while the bars of the next signal are read. The exit of that bar closes it,
/// and the entry of the other side closes it first: the size was read before the bars, so the exit found nothing to
/// close and the other entry went out against the position.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_closes_a_smart_maker_that_filled_while_the_bars_were_read() {
    filled_meanwhile(EntryMode::SmartMaker, EXITS, "500").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_closes_a_scaled_entry_that_filled_while_the_bars_were_read() {
    filled_meanwhile(EntryMode::Scaled, EXITS, "500").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_part_filled_while_the_bars_were_read_is_closed_and_the_rest_cancelled() {
    filled_meanwhile(EntryMode::SmartMaker, EXITS, "0.5").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_other_entry_closes_what_filled_while_the_bars_were_read_first() {
    filled_meanwhile(EntryMode::SmartMaker, REVERSES, "500").await;
}

fn sixty_dollars(entry: EntryMode) -> impl FnOnce(&mut StartBody) {
    move |spec| {
        spec.entry = entry;
        spec.exit = ExitMode::Flatten;
        spec.order_usd = Some(60.0);
    }
}

async fn filled_meanwhile(entry: EntryMode, source: &str, sz: &str) {
    let s = Stage::new(source, sixty_dollars(entry)).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.rests(true).await;
    let first = s.opened().len();
    s.bar(1, 38.0).await;
    s.look_while(async {
        s.taken_of(true, sz).await;
    })
    .await;
    let (held, view) = (s.held(), s.view().await);
    let went = s.opened()[first..].to_vec();
    assert_eq!(
        held,
        Decimal::ZERO,
        "{entry:?}: the long that filled is not closed, entries after it {went:?}: {:?}",
        view.actions
    );
    // (a Smart Maker that is still working may have moved its own order meanwhile)
    let against = went.iter().any(|o| !o.is_buy);
    assert!(!against, "an entry against the long: {went:?}");
    assert_eq!(s.resting(true), 0, "the rest of the entry");
    assert_eq!(view.evaluations, 2);
    s.end().await;
}

/// The entry of the other side ends an entry that still works, and that one fills before its cancel arrives: the bar is
/// decided again on what the fill left. It closes the long first, and the short goes out from flat.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_that_fills_before_its_cancel_arrives_is_closed_before_the_other_one() {
    let s = Stage::new(REVERSES, sixty_dollars(EntryMode::SmartMaker)).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.rests(true).await;
    s.bar(1, 38.0).await;
    s.mock.delay_arrival(3_000);
    let nth = s.look_starts().await;
    tokio::time::sleep(Duration::from_millis(1_000)).await;
    s.taken(true).await;
    s.mock.delay_arrival(0);
    s.at_the_door(nth + 1).await;
    s.look().await;
    let (held, view) = (s.held(), s.view().await);
    assert!(
        s.opened().iter().all(|o| o.is_buy),
        "a short was sent before the long was closed: {held}, {:?}",
        view.actions
    );
    assert_eq!(held, Decimal::ZERO, "{:?}", view.actions);
    s.summary_shows("the close", |size| size == 0.0).await;
    s.look().await;
    s.rests(false).await;
    let view = s.view().await;
    let said: Vec<&str> = view.actions.iter().map(|a| a.action.as_str()).collect();
    assert_eq!(said, ["enter_long", "exit_long", "enter_short"]);
    assert_eq!(view.evaluations, 2);
    s.end().await;
}

/// An entry that replaces a working one of the other side is one trade of the hour and one decision of its bar, and
/// the limit holds.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_entry_that_replaces_a_working_one_is_counted_once() {
    let s = Stage::new(REVERSES, |spec| {
        spec.entry = EntryMode::SmartMaker;
        spec.limits.as_mut().unwrap().max_trades_per_hour = 2;
    })
    .await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.rests(true).await;
    s.bar(1, 38.0).await;
    s.looks(3).await;
    s.rests(false).await;
    assert_eq!(s.resting(true), 0);
    s.bar(2, 42.0).await;
    s.looks(3).await;
    let view = s.view().await;
    let said: Vec<&str> = view.actions.iter().map(|a| a.action.as_str()).collect();
    assert_eq!(said, ["enter_long", "enter_short", "skipped"]);
    assert_eq!((s.resting(true), s.resting(false)), (0, 0));
    assert_eq!(view.evaluations, 3);
    s.end().await;
}

/// CANCEL ALL pressed between the two looks of such a bar comes before its entry: the bar was decided before it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_all_between_two_looks_at_a_bar_drops_its_entry() {
    let s = Stage::new(REVERSES, |spec| spec.entry = EntryMode::SmartMaker).await;
    s.bar(0, 42.0).await;
    s.look().await;
    s.rests(true).await;
    s.bar(1, 38.0).await;
    s.look().await;
    let pressed = s.desk.handle.request(ApiRequest::CancelAll).await;
    pressed.unwrap();
    s.looks(2).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let view = s.view().await;
    assert_eq!((s.resting(true), s.resting(false)), (0, 0));
    assert_eq!(s.held(), Decimal::ZERO, "{:?}", view.actions);
    assert_eq!(view.evaluations, 2);
    s.end().await;
}

/// The stop closes the position while the bar of a reverse is read: there is nothing left to close, and the entry goes
/// out from flat. It was asked to close a position that was gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_position_its_stop_closed_while_the_bars_were_read_is_not_closed_again() {
    let source = format!("{REVERSES}\nstop_loss_pct(1)");
    let s = Stage::new(&source, |_| {}).await;
    s.bar(0, 42.0).await;
    s.look().await;
    wait_for("the stop", || async {
        (s.held() > Decimal::ZERO && s.mock.open_triggers() == 1).then_some(())
    })
    .await;
    s.bar(1, 38.0).await;
    s.look_while(async {
        let known = s.fills_known().await;
        s.mock.shock(PERP_COIN, "-3");
        s.the_exchange_holds("the stop's close", |held| held.is_zero())
            .await;
        s.knows_more_fills_than(known).await;
    })
    .await;
    s.the_exchange_holds("the short", |held| held < Decimal::ZERO)
        .await;
    let view = s.view().await;
    let said: Vec<&str> = view.actions.iter().map(|a| a.action.as_str()).collect();
    assert_eq!(said, ["enter_long", "enter_short"], "{:?}", view.actions);
    assert_eq!((s.opened().len(), view.evaluations), (2, 2));
    s.end().await;
}

/// The same in Propose mode: the entry a person confirmed fills while the bars are read, and the exit is asked for.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_strategy_that_proposes_asks_for_the_exit_of_what_filled_while_the_bars_were_read() {
    let (mock, desk) = desk_on(&[PERP_COIN]).await;
    let open = now_ms() / MINUTE * MINUTE;
    let door = Door::new(open + 30_000);
    bars_closing(&mock, open - 40 * MINUTE, open, &[]);
    let mut spec = body(EXITS, 50.0);
    spec.entry = EntryMode::SmartMaker;
    spec.exit = ExitMode::ChaseClose;
    let s = Stage::with(mock, desk, open, door, spec, Mode::Propose).await;
    let page = |op: ProposalOp| s.desk.handle.request(ApiRequest::Proposal(op));
    let ttl = ProposalOp::Settings(Some(json!({ "ttl_default_s": 300 })));
    page(ttl).await.unwrap();
    s.bar(0, 42.0).await;
    s.look().await;
    let queue = page(ProposalOp::View { finished: 5 }).await.unwrap();
    let id = queue["pending"][0]["id"].as_str().unwrap().to_string();
    let double = true;
    page(ProposalOp::Confirm { id, double }).await.unwrap();
    s.rests(true).await;
    s.bar(1, 38.0).await;
    s.look_while(async {
        s.taken(true).await;
    })
    .await;
    let queue = page(ProposalOp::View { finished: 5 }).await.unwrap();
    let view = s.view().await;
    let asked = queue["pending"].as_array().unwrap().len();
    assert_eq!(asked, 1, "no exit proposed: {:?}", view.actions);
    assert!(view.actions.iter().any(|a| a.action == "exit_long" && a.ok));
    assert_eq!(view.evaluations, 2);
    s.end().await;
}

/// The second reading of the above.
#[path = "mock_strategy_size_review_tests.rs"]
mod review;

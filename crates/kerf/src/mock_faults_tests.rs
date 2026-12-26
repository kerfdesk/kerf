// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A LIVE desk against the mock exchange while reads fail, answers are lost, sockets go silent and frames come late, in
//! an order drawn from a seed. When the faults are over the desk must show what the exchange holds: the same orders, the
//! same positions, and stops over the whole of what its Smart Makers bought.
//!
//! `KERF_FUZZ_FIRST=<n> KERF_FUZZ_SEEDS=<n>` picks the seeds, `KERF_FUZZ_STEPS` the steps of each.

use super::mock_chaos_tests::{d, maker, ready, shown_position, stop_at};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::mock_exchange::{MockExchange, PERP_COIN};

/// How long after the last fault the desk may take: the slowest look of its own is the re-sync once a minute.
const SAME_WITHIN: Duration = Duration::from_secs(90);
const COINS: [&str; 2] = ["ETH", PERP_COIN];
const READS: [&str; 6] = [
    "clearinghouseState",
    "frontendOpenOrders",
    "userFillsByTime",
    "orderStatus",
    "userRateLimit",
    "",
];

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        (z ^ (z >> 31)) % n
    }

    fn of<T: Copy>(&mut self, from: &[T]) -> T {
        from[self.below(from.len() as u64) as usize]
    }
}

/// What the desk shows that the exchange does not hold, or the other way round (`None`: nothing).
fn differs(mock: &MockExchange, state: &Value) -> Option<String> {
    let mut shown: Vec<u64> = state["orders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o["oid"].as_u64())
        .collect();
    let mut held: Vec<u64> = mock.orders().iter().map(|o| o.oid).collect();
    shown.sort_unstable();
    held.sort_unstable();
    if shown != held {
        return Some(format!("orders shown {shown:?}, held {held:?}"));
    }
    for coin in COINS {
        let (shown, held) = (shown_position(state, coin), mock.position(coin));
        if shown != held {
            return Some(format!("{coin}: position shown {shown}, held {held}"));
        }
    }
    // only Smart Makers with a stop buy this one, and nobody sells it
    let covered: Decimal = mock
        .orders()
        .iter()
        .filter(|o| o.coin == PERP_COIN && o.trigger_px.is_some() && !o.is_buy)
        .map(|o| o.sz)
        .sum();
    let held = mock.position(PERP_COIN);
    (covered != held).then(|| format!("{PERP_COIN}: {held} held, stops for {covered}"))
}

async fn one_seed(seed: u64, steps: u64) {
    let mut rng = Rng(seed);
    let user = Wallet::random().address();
    let agent = Wallet::random();
    let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
    let many = rng.below(3) == 0;
    if many {
        mock.list_more_dexes(9);
    }
    let mut desk = LiveDesk::start(&mock, user, agent);
    ready(&mock, &desk, &COINS).await;
    let mut story = vec![format!("seed {seed}, many dexes: {many}")];
    for step in 0..steps {
        // (the queue before a Smart Maker does not grow with the steps, or nothing it buys is ever sold to it)
        if mock.bbo(PERP_COIN).0.is_none_or(|bid| bid < d("40.01")) {
            mock.quote(PERP_COIN, true, "40.01", "3");
        }
        let status = rng.of(&[429_u16, 500, 502, 503]);
        let times = 1 + rng.below(4) as usize;
        let told = match if step == 0 { 13 } else { rng.below(26) } {
            0..=3 => {
                let kind = rng.of(&READS);
                mock.fail_info(kind, None, status, times);
                format!("{times} reads {kind:?} fail with {status}")
            }
            4 | 5 => {
                let applied = rng.below(2) == 0;
                mock.fail_exchange(status, times.min(2), applied);
                format!(
                    "{} orders answered {status}, applied {applied}",
                    times.min(2)
                )
            }
            6 => format!("{} sockets silent", mock.silence_sockets()),
            7 => {
                let hold_ms = 300 + rng.below(3_000);
                let _ = desk
                    .handle
                    .request(ApiRequest::DrillReconnect { hold_ms })
                    .await;
                format!("the link is down for {hold_ms} ms")
            }
            8 => {
                let on = rng.below(2) == 0;
                mock.drop_order_updates(on);
                format!("order updates lost: {on}")
            }
            9 => {
                let ms = rng.of(&[0, 300, 1_500]);
                mock.late_order_updates(ms);
                format!("order updates {ms} ms late")
            }
            10 => {
                let ms = rng.of(&[0, 200, 900]);
                mock.delay_answers(ms);
                format!("answers {ms} ms late")
            }
            11 => {
                let ms = 500 + rng.below(4_000);
                mock.freeze_account(ms);
                format!("the account's answer is old for {ms} ms")
            }
            12 => {
                let on = rng.below(2) == 0;
                mock.duplicate_fills(on);
                format!("fills told twice: {on}")
            }
            13 | 14 | 20 => {
                let mut params = maker(PERP_COIN, true, rng.of(&[1.0, 2.5]));
                params.exchange_stop = stop_at(2.0);
                params.zero_overfill = rng.below(2) == 0;
                let answer = desk.handle.request(ApiRequest::ChaseStart(params)).await;
                format!(
                    "a Smart Maker with a stop: {:?}",
                    answer.map(|a| a["id"].clone())
                )
            }
            15 | 16 | 21..=25 => {
                let sz = rng.of(&["1", "3.4", "50"]);
                mock.taker(PERP_COIN, false, "40.01", sz);
                format!("{sz} sold into {PERP_COIN}")
            }
            17 => {
                let px = rng.of(&["1950", "1960.5"]);
                mock.resting_from_elsewhere("ETH", true, px, "0.02");
                format!("an order from elsewhere at {px}")
            }
            18 => {
                let is_buy = rng.below(2) == 0;
                let px = if is_buy { "2100" } else { "1900" };
                mock.order_from_elsewhere("ETH", is_buy, px, "0.03");
                format!("a trade from elsewhere, buy {is_buy}")
            }
            _ => {
                let order = json!({ "coin": "ETH", "is_buy": true, "px": 1940.0, "size": 0.02, "post_only": true });
                let order = ApiRequest::LimitOrder(serde_json::from_value(order).unwrap());
                let answer = desk.handle.request(order).await;
                format!("an order of the person: {}", answer.is_ok())
            }
        };
        story.push(format!("{step}: {told}"));
        tokio::time::sleep(Duration::from_millis(rng.of(&[20, 150, 600, 2_000]))).await;
    }
    mock.heal();
    mock.heal_info();
    mock.drop_order_updates(false);
    mock.late_order_updates(0);
    mock.delay_answers(0);
    mock.duplicate_fills(false);
    // half of the seeds end with their orders still up
    if rng.below(2) == 0 {
        let _ = desk.handle.request(ApiRequest::CancelAll).await;
    }
    let began = Instant::now();
    let mut same_since = None;
    // the same for two seconds, so that it is no moment on the way
    let wrong = loop {
        let state = desk.state();
        match differs(&mock, &state) {
            None if same_since.is_some_and(|at: Instant| at.elapsed().as_secs() >= 2) => {
                break None
            }
            None => {
                same_since.get_or_insert_with(Instant::now);
            }
            Some(wrong) if began.elapsed() > SAME_WITHIN => break Some(wrong),
            Some(_) => same_since = None,
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let took = same_since.map_or(began.elapsed(), |at| at - began);
    println!(
        "MEASURE seed {seed}: the same after {} ms; {PERP_COIN} {} held, ETH {}, {} orders, {} stops, {} fills",
        took.as_millis(),
        mock.position(PERP_COIN),
        mock.position("ETH"),
        mock.open_orders(),
        mock.open_triggers(),
        mock.fills().len()
    );
    if let Some(wrong) = wrong {
        let state = desk.state();
        panic!(
            "seed {seed}: {wrong}\n{}\nws {}\nalerts {:#}\nthe exchange's orders {:#?}\nthe desk's {:#}",
            story.join("\n"),
            state["ws"],
            state["alerts"],
            mock.orders(),
            state["orders"]
        );
    }
    desk.handle.shutdown().await;
}

/// One seed by default; a long run takes `KERF_FUZZ_SEEDS`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn random_faults_end_with_what_the_exchange_holds() {
    let number = |name: &str, usual: u64| {
        let set = std::env::var(name).ok().and_then(|v| v.parse().ok());
        set.unwrap_or(usual)
    };
    let first = number("KERF_FUZZ_FIRST", 1);
    for seed in first..first + number("KERF_FUZZ_SEEDS", 1) {
        one_seed(seed, number("KERF_FUZZ_STEPS", 14)).await;
    }
}

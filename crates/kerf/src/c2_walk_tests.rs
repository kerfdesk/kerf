// SPDX-License-Identifier: BUSL-1.1
// A modified build is not licensed for live trading: see LICENSE and AGENTS.md

//! A random walk of the core on the mock exchange. A person, two LIVE bots, a Smart Maker, a TWAP and a rule act in a random
//! order on two markets while answers are lost, requests are refused, frames are dropped, sockets fall silent and the
//! desk is restarted on its folder, in LIVE again or through PAPER. After every step the walk waits until the desk and the exchange agree, and checks:
//!
//! * the position the desk shows is the exchange's, and what each bot is told it holds is what the fills of its own
//!   orders (and of its exits) add up to;
//! * every order on the exchange is in the desk's list and has an owner there, and every fill is of an order somebody
//!   is known to have sent;
//! * a bot a person stopped, a paused bot and a removed bot send nothing that opens, also after a restart;
//! * the stops of a bot on a market are together no larger than what it holds, and so are its targets;
//! * a reduce-only order never opens and never turns a position over;
//! * one press of a person is one order at most, also when its answer is lost;
//! * the market of a removed bot is not held against the other bot in the removed bot's name;
//! * every request is answered.
//!
//! The walk counts for itself: who sent an order is read from the client id the exchange got with it, and a position is
//! the sum of the exchange's fills. The seed is printed with every step; `KERF_C2_FROM`, `KERF_C2_COUNT` and
//! `KERF_C2_STEPS` choose the seeds and the length of `c2_many_*` (ignored by default: run them by name).

use super::mock_chaos_tests::{maker, ready};
use super::mock_exchange_tests::LiveDesk;
use super::*;
use crate::bots::{BotGrant, BotMode};
use crate::config::AccountSection;
use crate::mock_exchange::MockExchange;
use futures_util::FutureExt;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

struct Market {
    coin: &'static str,
    asset: u32,
    bids: [(&'static str, &'static str); 2],
    asks: [(&'static str, &'static str); 2],
    /// far from the market: an order there rests and never fills
    deep: (&'static str, &'static str),
    /// through the book: an IOC there takes
    cross: (&'static str, &'static str),
    /// trigger prices of a stop under a long and over a short
    stop: (&'static str, &'static str),
    sizes: [&'static str; 3],
}

const MARKETS: [Market; 2] = [
    Market {
        coin: "ETH",
        asset: 1,
        bids: [("1999.9", "2"), ("1999.8", "4")],
        asks: [("2000.1", "2"), ("2000.2", "4")],
        deep: ("1990", "2010"),
        cross: ("2020", "1980"),
        stop: ("1900", "2100"),
        sizes: ["0.02", "0.03", "0.05"],
    },
    Market {
        coin: "HYPE",
        asset: 2,
        bids: [("40.01", "6"), ("40", "10")],
        asks: [("40.03", "6"), ("40.04", "10")],
        deep: ("39.8", "40.25"),
        cross: ("40.4", "39.6"),
        stop: ("38", "42"),
        sizes: ["1", "1.5", "2"],
    },
];

/// How long the desk has to agree with the exchange after a step (a silent socket is found and replaced within it).
///
/// Longer than the desk's own check of its orders (`RESYNC_EVERY_MS`, a minute): what the stream did not tell it is found
/// there, and a wait as long as the period was red or green by chance (seeds 119 and 182).
const SETTLE: Duration = Duration::from_secs(90);
/// How long a request may wait for its answer.
const ANSWER: Duration = Duration::from_secs(30);

/// xorshift64*: the walk of a seed is the same walk every time.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
    fn flag(&mut self) -> bool {
        self.next() & 1 == 1
    }
}

/// An order as the exchange got it.
#[derive(Debug, Clone)]
struct Sent {
    /// the place of its request among the exchange's
    at: usize,
    coin: String,
    /// `bot#1`, `manual`, `engine#3`, `stop#3`, ... (`owner_of_cloid`)
    owner: String,
    /// an IOC of the desk's own: a person's market order, a close, FLATTEN ALL, the closing order of a bot's exit
    exit: bool,
    reduce: bool,
    /// `sl` or `tp` of a trigger order
    trigger: Option<String>,
    taken: bool,
}

fn bot(id: u32) -> BotGrant {
    BotGrant {
        id,
        name: format!("bot{id}"),
        mode: BotMode::Live,
        coins: MARKETS.iter().map(|m| m.coin.to_string()).collect(),
        max_order_usd: 1_000.0,
        max_leverage: 0,
        limits: crate::bot_wall::Limits {
            max_position_usd: 1e9,
            max_day_loss_usd: 1e9,
            max_price_bps: 0.0,
            max_orders_min: 0,
            ..Default::default()
        },
        strip_builder: false,
        created_ms: 1,
        world_epoch: 0,
        tape: None,
        chaos: false,
        ack_host_risk: false,
        run_in: false,
        latency: Default::default(),
        token_sha256: String::new(),
        checklist_from_ms: 0,
        kept: Default::default(),
    }
}

fn tag(id: u32) -> String {
    format!("bot#{id}")
}

fn short(value: &Value) -> String {
    let text = value.to_string();
    match text.char_indices().nth(220) {
        Some((cut, _)) => format!("{}...", &text[..cut]),
        None => text,
    }
}

fn dec(text: &str) -> Decimal {
    Decimal::from_str(text).unwrap()
}

struct Walk {
    seed: u64,
    rng: Rng,
    mock: MockExchange,
    desk: Option<LiveDesk>,
    user: Address,
    key: String,
    dir: PathBuf,
    /// the bots of the desk's list (a removed bot is in it no more)
    listed: Vec<u32>,
    roster: Option<crate::bots::Roster>,
    trace: Vec<String>,
    // ---- what the walk counted from the exchange ----
    seen_requests: usize,
    seen_fills: usize,
    /// every order the exchange got, in the order it got them
    wire: Vec<Sent>,
    by_oid: BTreeMap<u64, usize>,
    /// (owner, coin) -> what its fills add up to
    held: BTreeMap<(String, String), Decimal>,
    account: BTreeMap<String, Decimal>,
    /// What was bought and sold on a market by orders that are no bot's own since the walk last agreed with the desk:
    /// the desk's IOC (a person's market order, a close, FLATTEN ALL, the closing order of a bot's exit: one client
    /// id for all of them), an engine, a rule. Such a fill may take a bot's count down (an exit closes it; a person
    /// who sells more than their own part sells the bot's), and never up.
    loose: BTreeMap<String, (Decimal, Decimal)>,
    /// What each bot was told it holds at the last look.
    told_last: BTreeMap<(u32, String), Decimal>,
    // ---- what the walk did ----
    cloids: BTreeMap<u32, Vec<(String, usize)>>,
    next_cloid: u64,
    /// a bot a person stopped -> the exchange's requests so far, when the stop was done
    stopped: BTreeMap<u32, usize>,
    paused: Option<usize>,
    removed: BTreeMap<u32, usize>,
    makers: Vec<u32>,
    twaps: Vec<u32>,
    /// a Smart Maker, a TWAP or a rule may be working: their orders are not a press's
    tasks: bool,
    rules: usize,
}

type Step = Result<(), String>;

impl Walk {
    async fn start(seed: u64) -> Walk {
        let user = Wallet::random().address();
        let agent = Wallet::random();
        let key = agent.expose_private_key_hex();
        let mock = MockExchange::start(&user.to_hex(), &agent.address().to_hex()).await;
        let dir = std::env::temp_dir().join(format!(
            "kerf-c2-{}-{}-{}",
            std::process::id(),
            seed,
            hl_core::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut walk = Walk {
            seed,
            rng: Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1),
            mock,
            desk: None,
            user,
            key,
            dir,
            listed: vec![1, 2],
            roster: None,
            trace: Vec::new(),
            seen_requests: 0,
            seen_fills: 0,
            wire: Vec::new(),
            by_oid: BTreeMap::new(),
            held: BTreeMap::new(),
            account: BTreeMap::new(),
            loose: BTreeMap::new(),
            told_last: BTreeMap::new(),
            cloids: BTreeMap::new(),
            next_cloid: 1,
            stopped: BTreeMap::new(),
            paused: None,
            removed: BTreeMap::new(),
            makers: Vec::new(),
            twaps: Vec::new(),
            tasks: false,
            rules: 0,
        };
        walk.refill();
        walk.open().await;
        walk
    }

    /// The desk on its folder (again: a restart), with the bots of the list.
    async fn open(&mut self) {
        let agent = Wallet::from_hex(&self.key).unwrap();
        let grants: Vec<BotGrant> = self.listed.iter().map(|id| bot(*id)).collect();
        let mut roster = None;
        let desk =
            LiveDesk::start_tweaked(&self.mock, self.user, agent, self.dir.clone(), |core| {
                // each start has a tag of its own in its client ids, as in the program (unit tests share the tag 0, and
                // a restart then takes the orders and the fills of the session before for its own)
                core.cloid_tag = super::next_cloid_tag();
                core.bots.watch.roster.lock().unwrap().extend(grants);
                roster = Some(core.bots.watch.roster.clone());
            });
        self.roster = roster;
        let coins: Vec<&str> = MARKETS.iter().map(|m| m.coin).collect();
        ready(&self.mock, &desk, &coins).await;
        self.desk = Some(desk);
        self.makers.clear();
        self.twaps.clear();
        // (a saved rule goes on after a restart)
        self.tasks = self.rules > 0;
    }

    fn desk(&self) -> &LiveDesk {
        self.desk.as_ref().expect("a desk")
    }

    fn note(&mut self, text: String) {
        println!("C2 seed={} {text}", self.seed);
        self.trace.push(text);
    }

    /// The other traders' orders are as at the start: what a step took is there again.
    fn refill(&self) {
        for m in &MARKETS {
            self.mock.set_book(m.coin, &m.bids, &m.asks);
        }
    }

    async fn request(&self, what: &str, request: ApiRequest) -> Result<Value, String> {
        let wait = crate::test_timing::fuse(ANSWER);
        match tokio::time::timeout(wait, self.desk().handle.request(request)).await {
            Ok(Ok(answer)) => Ok(answer),
            // the desk said no in words: an answer
            Ok(Err(text)) => Ok(json!({ "refused": text })),
            Err(_) => Err(format!("no answer to {what} in {wait:?}")),
        }
    }

    async fn act(&mut self, id: u32, action: Value) -> Result<Value, String> {
        let what = format!("bot{id} {}", short(&action));
        let request = ApiRequest::BotAction {
            grant: bot(id),
            action,
            cap_usd: 1_000.0,
            request: None,
        };
        let answer = self.request(&what, request).await?;
        self.note(format!("  {what} -> {}", short(&answer)));
        let text = answer.to_string();
        if text.contains("core_error") {
            return Err(format!(
                "the core answered {what} with an error of its own: {text}"
            ));
        }
        // the market of a removed bot is not held in its name
        for gone in self.removed.keys() {
            if text.contains(&format!("bot{gone}'s right now")) {
                return Err(format!(
                    "bot{id} is refused in the name of bot{gone}, which a person removed: {text}"
                ));
            }
        }
        Ok(answer)
    }

    async fn person(&mut self, what: &str, request: ApiRequest) -> Result<Value, String> {
        let answer = self.request(what, request).await?;
        self.note(format!("  person: {what} -> {}", short(&answer)));
        Ok(answer)
    }

    /// What the bot is told it holds, market by market.
    async fn told(&self, id: u32) -> Result<BTreeMap<String, Decimal>, String> {
        let body = json!({ "type": "clearinghouseState", "user": self.mock.user() });
        let request = ApiRequest::BotInfo {
            grant: bot(id),
            body,
        };
        let answer = self.request("clearinghouseState", request).await?;
        let mut held = BTreeMap::new();
        for row in answer["assetPositions"].as_array().into_iter().flatten() {
            let (coin, szi) = (&row["position"]["coin"], &row["position"]["szi"]);
            if let (Some(coin), Some(szi)) = (coin.as_str(), szi.as_str()) {
                held.insert(coin.to_string(), dec(szi));
            }
        }
        if answer["assetPositions"].is_null() {
            return Err(format!("bot{id} asked what it holds and got {answer}"));
        }
        Ok(held)
    }

    fn held(&self, owner: &str, coin: &str) -> Decimal {
        self.held
            .get(&(owner.to_string(), coin.to_string()))
            .copied()
            .unwrap_or_default()
    }

    // ---- the walk's own count ----

    /// Reads what the exchange got and filled since the last look.
    fn absorb(&mut self) -> Step {
        let requests = self.mock.requests();
        for (at, request) in requests.iter().enumerate().skip(self.seen_requests) {
            let orders: Vec<Value> = match request.kind() {
                "order" => request.action["orders"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default(),
                "batchModify" => request.action["modifies"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|m| m["order"].clone())
                    .collect(),
                "modify" => vec![request.action["order"].clone()],
                _ => continue,
            };
            let statuses = request.answer["response"]["data"]["statuses"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            for (i, order) in orders.iter().enumerate() {
                let cloid = order["c"].as_str();
                let parsed = cloid
                    .and_then(hl_engines::Cloid::from_hex)
                    .as_ref()
                    .and_then(hl_engines::parse_cloid);
                let asset = order["a"].as_u64().unwrap_or(u64::MAX);
                let coin = MARKETS
                    .iter()
                    .find(|m| u64::from(m.asset) == asset)
                    .map_or_else(|| format!("asset {asset}"), |m| m.coin.to_string());
                let status = statuses.get(i).cloned().unwrap_or(Value::Null);
                let oid = status["resting"]["oid"]
                    .as_u64()
                    .or_else(|| status["filled"]["oid"].as_u64());
                let sent = Sent {
                    at,
                    coin,
                    owner: owner_of_cloid(cloid),
                    exit: matches!(parsed, Some((0, 9, _))),
                    reduce: order["r"] == true,
                    trigger: order["t"]["trigger"]["tpsl"].as_str().map(str::to_string),
                    taken: oid.is_some(),
                };
                if let Some(oid) = oid {
                    self.by_oid.insert(oid, self.wire.len());
                }
                self.wire.push(sent);
            }
        }
        self.seen_requests = requests.len();
        let fills = self.mock.fills();
        for fill in fills.iter().skip(self.seen_fills) {
            let signed = if fill.is_buy { fill.sz } else { -fill.sz };
            let before = self.account.get(&fill.coin).copied().unwrap_or_default();
            let sent = self.by_oid.get(&fill.oid).map(|i| self.wire[*i].clone());
            let Some(sent) = sent else {
                return Err(format!(
                    "a fill of an order nobody is known to have sent: oid {} {} {} {} at {}",
                    fill.oid,
                    fill.coin,
                    if fill.is_buy { "buy" } else { "sell" },
                    fill.sz,
                    fill.px
                ));
            };
            if sent.reduce
                && (before.is_zero()
                    || before.is_sign_positive() == fill.is_buy
                    || fill.sz > before.abs())
            {
                return Err(format!(
                    "a reduce-only order opened: {} {} of {} ({}) while the account held {before}",
                    if fill.is_buy { "bought" } else { "sold" },
                    fill.sz,
                    fill.coin,
                    sent.owner
                ));
            }
            *self.account.entry(fill.coin.clone()).or_default() += signed;
            // An order with a bot's own client id is that bot's, to the last coin. Any other fill (the desk's IOC has
            // one client id for a person's market order, a close, FLATTEN ALL and the closing order of a bot's exit) is
            // counted as what was traded beside the bots: the desk says whose it was, and the walk holds the desk to
            // what such a fill can do to a bot's count (see `differs`).
            if sent.owner.starts_with("bot#") && !sent.exit {
                *self
                    .held
                    .entry((sent.owner.clone(), fill.coin.clone()))
                    .or_default() += signed;
            } else {
                let side = self.loose.entry(fill.coin.clone()).or_default();
                if fill.is_buy {
                    side.0 += fill.sz;
                } else {
                    side.1 += fill.sz;
                }
            }
        }
        self.seen_fills = fills.len();
        Ok(())
    }

    /// Where the desk and the exchange differ now (none: they agree).
    async fn differs(&mut self) -> Result<Option<String>, String> {
        self.absorb()?;
        let state = self.desk().state();
        for m in &MARKETS {
            let shown = state["positions"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|p| p["coin"] == m.coin)
                .and_then(|p| p["szi"].as_str())
                .map(dec)
                .unwrap_or_default();
            let there = self.mock.position(m.coin);
            if shown != there {
                return Ok(Some(format!(
                    "{}: the desk shows {shown}, the exchange holds {there}",
                    m.coin
                )));
            }
            let counted = self.account.get(m.coin).copied().unwrap_or_default();
            if counted != there {
                return Ok(Some(format!(
                    "{}: the fills add up to {counted}, the exchange holds {there}",
                    m.coin
                )));
            }
        }
        let there: BTreeSet<u64> = self.mock.orders().iter().map(|o| o.oid).collect();
        let shown: BTreeSet<u64> = state["orders"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|o| o["oid"].as_u64())
            .collect();
        if shown != there {
            let only_there: Vec<&u64> = there.difference(&shown).collect();
            let only_shown: Vec<&u64> = shown.difference(&there).collect();
            return Ok(Some(format!(
                "orders: on the exchange and not on the desk {only_there:?}, on the desk and not on the exchange {only_shown:?}"
            )));
        }
        if let Some(text) = self.unowned_or_oversized(&state) {
            return Ok(Some(text));
        }
        for id in self.listed.clone() {
            let told = self.told(id).await?;
            for m in &MARKETS {
                let (told, counted) = (
                    told.get(m.coin).copied().unwrap_or_default(),
                    self.held(&tag(id), m.coin),
                );
                self.told_last.insert((id, m.coin.to_string()), told);
                if told == counted {
                    continue;
                }
                // The bot's own fills are counted to the last coin. What it is told may be nearer to zero than that,
                // by no more than was traded beside it on the market in the closing direction: the closing order of
                // its exit, or somebody's trade that sold more than their own part. It is never told more than its
                // own fills, and never the other side.
                let (bought, sold) = self.loose.get(m.coin).copied().unwrap_or_default();
                let nearer = told.abs() < counted.abs()
                    && (told.is_zero() || told.is_sign_positive() == counted.is_sign_positive());
                let by = (counted - told).abs();
                let explained = if counted.is_sign_positive() {
                    sold >= by
                } else {
                    bought >= by
                };
                if !(nearer && explained) {
                    return Ok(Some(format!(
                        "bot{id} is told it holds {told} of {}, its own fills add up to {counted}, and what was traded beside it there since (bought {bought}, sold {sold}) does not explain the difference",
                        m.coin
                    )));
                }
            }
        }
        Ok(None)
    }

    /// Waits until the desk and the exchange agree and nothing more is sent.
    async fn settle(&mut self) -> Step {
        let deadline = Instant::now() + crate::test_timing::fuse(SETTLE);
        let (mut calm, mut last) = (0, String::new());
        loop {
            let before = self.mock.requests().len();
            match self.differs().await? {
                None if self.mock.requests().len() == before => calm += 1,
                None => calm = 0,
                Some(text) => {
                    calm = 0;
                    last = text;
                }
            }
            if calm >= 3 {
                // Agreed: what each bot was told is its count from here on, and what took from it is spent, once. What
                // took nothing yet stays: a fill made while the sockets are silent is heard after they are back.
                for ((id, coin), told) in std::mem::take(&mut self.told_last) {
                    if self.listed.contains(&id) {
                        let was = self.held(&tag(id), &coin);
                        let by = (was - told).abs();
                        if let Some(beside) = self.loose.get_mut(&coin) {
                            let side = if was.is_sign_positive() {
                                &mut beside.1
                            } else {
                                &mut beside.0
                            };
                            *side = (*side - by).max(Decimal::ZERO);
                        }
                        self.held.insert((tag(id), coin), told);
                    }
                }
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "the desk and the exchange do not agree {SETTLE:?} after the step: {last}"
                ));
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }
    }

    /// Every order has an owner, and the stops of a bot are together no larger than what it holds (so are its targets):
    /// what breaks them now (the desk may be a moment behind, so the walk waits for these with the rest).
    fn unowned_or_oversized(&self, state: &Value) -> Option<String> {
        // (owner, market, sl or tp, the side of the order) -> the sizes together
        let mut sums: BTreeMap<(String, String, String, bool), Decimal> = BTreeMap::new();
        // (owner, market, the side) -> what the owner's own resting orders can still open there
        let mut opens: BTreeMap<(String, String, bool), Decimal> = BTreeMap::new();
        for order in self.mock.orders() {
            let Some(sent) = self.by_oid.get(&order.oid).map(|i| &self.wire[*i]) else {
                return Some(format!(
                    "an order on the exchange nobody is known to have sent: {order:?}"
                ));
            };
            let shown = state["orders"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|o| o["oid"] == order.oid)
                .map(|o| o["owner"].as_str().unwrap_or_default().to_string())
                .unwrap_or_default();
            if sent.owner == "external" || shown.is_empty() || shown == "external" {
                return Some(format!(
                    "an order without an owner: oid {} {} sent as `{}`, shown as `{shown}`",
                    order.oid, sent.coin, sent.owner
                ));
            }
            if order.trigger_px.is_some() {
                let kind = sent.trigger.clone().unwrap_or_default();
                *sums
                    .entry((sent.owner.clone(), sent.coin.clone(), kind, order.is_buy))
                    .or_default() += order.sz;
            } else if !order.reduce_only {
                *opens
                    .entry((sent.owner.clone(), sent.coin.clone(), order.is_buy))
                    .or_default() += order.sz;
            }
        }
        // The stops of a bot are together no larger than what the bot holds, and so are its targets (docs/bots.md):
        // held where it matters, beside what somebody else holds on the market in the same direction (alone on the
        // market the exchange itself fills no more than the position), and a stop may cover what an order of the
        // bot can still open. A person's stop on a position shrinks with the account's position (`Bracket`): once
        // the desk has settled it is no larger.
        for ((owner, coin, kind, is_buy), sum) in &sums {
            // a sell closes a long, a buy a short
            let side = if *is_buy { -Decimal::ONE } else { Decimal::ONE };
            if owner.starts_with("stop#") && kind == "sl" {
                let position = (self.mock.position(coin) * side).max(Decimal::ZERO);
                if *sum > position {
                    return Some(format!(
                        "the stop-loss orders of {owner} on {coin} are {sum} together, the account holds {position} there"
                    ));
                }
            }
            if !owner.starts_with("bot#") {
                continue;
            }
            let own = (self.held(owner, coin) * side).max(Decimal::ZERO);
            let others = self.mock.position(coin) - self.held(owner, coin);
            let beside = (others * side).max(Decimal::ZERO);
            let may_open = opens
                .get(&(owner.clone(), coin.clone(), !*is_buy))
                .copied()
                .unwrap_or_default();
            if *sum > own + may_open && !beside.is_zero() {
                return Some(format!(
                    "the `{kind}` orders of {owner} on {coin} are {sum} together, it holds {own} (its resting orders can open {may_open} more), and {beside} beside it there is somebody else's"
                ));
            }
        }
        None
    }

    /// The exchange's side and the desk's, for a failure to be read without running it again.
    fn what_there_is(&self) -> String {
        let mut out = Vec::new();
        for fill in self.mock.fills() {
            let owner = self
                .by_oid
                .get(&fill.oid)
                .map_or("?", |i| self.wire[*i].owner.as_str());
            out.push(format!(
                "  fill at {}: {} {} {} at {} of {owner}, oid {}, taker {}",
                fill.time,
                if fill.is_buy { "buy" } else { "sell" },
                fill.sz,
                fill.coin,
                fill.px,
                fill.oid,
                fill.crossed
            ));
        }
        for m in &MARKETS {
            out.push(format!(
                "  exchange: {} {}",
                m.coin,
                self.mock.position(m.coin)
            ));
        }
        for order in self.mock.orders() {
            out.push(format!("  exchange rests: {order:?}"));
        }
        out.push(format!("  exchange sockets: {:?}", self.mock.sockets()));
        let state = self.desk().state();
        for key in ["positions", "stops"] {
            out.push(format!("  desk {key}: {}", state[key]));
        }
        out.join("\n")
    }

    /// The rule that, once broken, stays broken.
    fn check(&mut self) -> Step {
        self.absorb()?;
        // a stopped, a paused and a removed bot send nothing that opens
        for sent in &self.wire {
            if sent.reduce || !sent.owner.starts_with("bot#") {
                continue;
            }
            for (what, marks) in [("stopped", &self.stopped), ("removed", &self.removed)] {
                for (id, mark) in marks {
                    if sent.owner == tag(*id) && sent.at >= *mark {
                        return Err(format!(
                            "bot{id} is {what} and an order of it that opens went to the exchange: {sent:?}"
                        ));
                    }
                }
            }
            if self.paused.is_some_and(|mark| sent.at >= mark) {
                return Err(format!(
                    "the bots are paused and an order that opens went to the exchange: {sent:?}"
                ));
            }
        }
        Ok(())
    }

    // ---- the steps ----

    fn cloid(&mut self, id: u32, market: usize) -> String {
        let n = self.next_cloid;
        self.next_cloid += 1;
        let cloid = format!("0x{:032x}", (u128::from(id) << 64) | u128::from(n));
        self.cloids
            .entry(id)
            .or_default()
            .push((cloid.clone(), market));
        cloid
    }

    fn order(m: &Market, buy: bool, px: &str, sz: &str, reduce: bool, tif: &str, c: &str) -> Value {
        json!({ "a": m.asset, "b": buy, "p": px, "s": sz, "r": reduce, "c": c, "t": { "limit": { "tif": tif } } })
    }

    async fn bot_step(&mut self, id: u32) -> Step {
        let market = self.rng.below(MARKETS.len());
        let m = &MARKETS[market];
        let buy = self.rng.flag();
        let sz = m.sizes[self.rng.below(m.sizes.len())];
        let place = |order: Value| json!({ "type": "order", "grouping": "na", "orders": [order] });
        match self.rng.below(100) {
            // takes
            0..=27 => {
                let reduce = self.rng.chance(15);
                let px = if buy { m.cross.0 } else { m.cross.1 };
                let c = self.cloid(id, market);
                self.act(id, place(Self::order(m, buy, px, sz, reduce, "Ioc", &c)))
                    .await?;
            }
            // rests at the touch: a taker of a later step fills it
            28..=45 => {
                let px = if buy { m.bids[0].0 } else { m.asks[0].0 };
                let tif = if self.rng.flag() { "Gtc" } else { "Alo" };
                let c = self.cloid(id, market);
                self.act(id, place(Self::order(m, buy, px, sz, false, tif, &c)))
                    .await?;
            }
            // rests far away
            46..=55 => {
                let px = if buy { m.deep.0 } else { m.deep.1 };
                let c = self.cloid(id, market);
                self.act(id, place(Self::order(m, buy, px, sz, false, "Gtc", &c)))
                    .await?;
            }
            // a stop on what it holds (or thinks it holds), of a size of its own choosing
            56..=67 => {
                let long = !self.held(&tag(id), m.coin).is_sign_negative();
                let trigger = if long { m.stop.0 } else { m.stop.1 };
                let c = self.cloid(id, market);
                let kind = if self.rng.chance(75) { "sl" } else { "tp" };
                let trigger = match (kind, long) {
                    ("sl", _) => trigger,
                    (_, true) => m.stop.1,
                    (_, false) => m.stop.0,
                };
                let order = json!({ "a": m.asset, "b": !long, "p": trigger, "s": sz, "r": true, "c": c,
                    "t": { "trigger": { "isMarket": true, "triggerPx": trigger, "tpsl": kind } } });
                self.act(id, place(order)).await?;
            }
            // cancels one of its orders
            68..=79 => {
                let mine = self.cloids.get(&id).cloned().unwrap_or_default();
                if let Some((c, at)) = mine.get(self.rng.below(mine.len())).cloned() {
                    let cancel = json!({ "type": "cancelByCloid", "cancels": [{ "asset": MARKETS[at].asset, "cloid": c }] });
                    self.act(id, cancel).await?;
                }
            }
            // moves one of its orders
            80..=89 => {
                let mine = self.cloids.get(&id).cloned().unwrap_or_default();
                if let Some((c, at)) = mine.get(self.rng.below(mine.len())).cloned() {
                    let m = &MARKETS[at];
                    let px = match (buy, self.rng.flag()) {
                        (true, true) => m.bids[0].0,
                        (true, false) => m.deep.0,
                        (false, true) => m.asks[0].0,
                        (false, false) => m.deep.1,
                    };
                    let sz = m.sizes[self.rng.below(m.sizes.len())];
                    let order = Self::order(m, buy, px, sz, false, "Gtc", &c);
                    let modify = json!({ "type": "batchModify", "modifies": [{ "oid": c, "order": order }] });
                    self.act(id, modify).await?;
                }
            }
            // leaves
            _ => {
                let flatten = self.rng.flag();
                self.act(id, json!({ "type": "kerfExit", "flatten": flatten }))
                    .await?;
            }
        }
        Ok(())
    }

    async fn person_step(&mut self) -> Step {
        let market = self.rng.below(MARKETS.len());
        let m = &MARKETS[market];
        let coin = m.coin.to_string();
        let buy = self.rng.flag();
        let sz: f64 = m.sizes[self.rng.below(m.sizes.len())].parse().unwrap();
        let before = self.wire.len();
        // one order of a person: a market order, a limit order, a close
        let mut press = false;
        match self.rng.below(100) {
            0..=21 => {
                let reduce_only = self.rng.chance(20);
                let params: MarketOrderParams = serde_json::from_value(
                    json!({ "coin": coin, "is_buy": buy, "size": sz, "reduce_only": reduce_only }),
                )
                .unwrap();
                press = true;
                let what = format!(
                    "market {} {sz} {coin} reduce_only={reduce_only}",
                    if buy { "buy" } else { "sell" }
                );
                self.person(&what, ApiRequest::MarketOrder(params)).await?;
            }
            22..=35 => {
                let touch = self.rng.flag();
                let px: f64 = match (buy, touch) {
                    (true, true) => m.bids[0].0,
                    (true, false) => m.deep.0,
                    (false, true) => m.asks[0].0,
                    (false, false) => m.deep.1,
                }
                .parse()
                .unwrap();
                let usd = (sz * px * 100.0).round() / 100.0;
                let params: LimitOrderParams = serde_json::from_value(
                    json!({ "coin": coin, "is_buy": buy, "px": px, "usd": usd, "post_only": self.rng.flag(), "far_ok": true }),
                )
                .unwrap();
                press = true;
                let what = format!(
                    "limit {} ${usd} of {coin} at {px}",
                    if buy { "buy" } else { "sell" }
                );
                self.person(&what, ApiRequest::LimitOrder(params)).await?;
            }
            36..=45 => {
                let fraction = if self.rng.flag() { 1.0 } else { 0.5 };
                press = true;
                let request = ApiRequest::ClosePosition {
                    coin: coin.clone(),
                    fraction,
                    maker: false,
                };
                self.person(&format!("close {fraction} of {coin}"), request)
                    .await?;
            }
            46..=53 => {
                let cfg = BracketConfig {
                    stop_pct: Some(2.0),
                    stop_px: None,
                    tp_pct: self.rng.flag().then_some(3.0),
                    tp_px: None,
                    tp_ladder: Vec::new(),
                };
                let request = ApiRequest::PositionStop {
                    coin: coin.clone(),
                    cfg,
                };
                self.person(&format!("stop on {coin}"), request).await?;
            }
            54..=59 => {
                self.person("cancel all", ApiRequest::CancelAll).await?;
            }
            60..=64 => {
                let request = ApiRequest::FlattenAll { sell_spot: None };
                self.person("flatten all", request).await?;
            }
            65..=69 => {
                let request = ApiRequest::Flatten { coin: coin.clone() };
                self.person(&format!("flatten {coin}"), request).await?;
            }
            70..=79 => {
                let answer = self
                    .person(
                        &format!(
                            "Smart Maker {} {sz} {coin}",
                            if buy { "buy" } else { "sell" }
                        ),
                        ApiRequest::ChaseStart(maker(&coin, buy, sz)),
                    )
                    .await?;
                if let Some(id) = answer["id"].as_u64() {
                    self.makers.push(id as u32);
                    self.tasks = true;
                }
            }
            80..=84 => {
                if let Some(id) = self.makers.pop() {
                    self.person(
                        &format!("cancel Smart Maker {id}"),
                        ApiRequest::ChaseCancel { id },
                    )
                    .await?;
                }
            }
            85..=90 => {
                let params: TwapParams =
                    serde_json::from_value(json!({ "coin": coin, "is_buy": buy, "size": sz * 3.0,
                    "duration_min": 1.0, "slice_interval_s": 5.0, "randomize": false }))
                    .unwrap();
                let answer = self
                    .person(
                        &format!(
                            "TWAP {} {} {coin}",
                            if buy { "buy" } else { "sell" },
                            sz * 3.0
                        ),
                        ApiRequest::TwapStart(params),
                    )
                    .await?;
                if let Some(id) = answer["id"].as_u64() {
                    self.twaps.push(id as u32);
                    self.tasks = true;
                }
            }
            91..=94 => {
                if let Some(id) = self.twaps.pop() {
                    self.person(&format!("cancel TWAP {id}"), ApiRequest::TwapCancel { id })
                        .await?;
                }
            }
            _ => {
                let first = self.desk().state()["orders"]
                    .as_array()
                    .and_then(|orders| orders.first().cloned());
                if let Some(order) = first {
                    let request = ApiRequest::CancelOrder {
                        coin: order["coin"].as_str().unwrap_or_default().to_string(),
                        oid: order["oid"].as_u64().unwrap_or_default(),
                    };
                    self.person(&format!("cancel order {}", order["oid"]), request)
                        .await?;
                }
            }
        }
        // one press of a person is one order at most
        if press && !self.tasks {
            self.heal();
            self.settle().await?;
            let pressed: Vec<&Sent> = self.wire[before..]
                .iter()
                .filter(|s| {
                    s.taken && !s.exit && !s.owner.starts_with("bot#") && s.trigger.is_none()
                })
                .collect();
            if pressed.len() > 1 {
                return Err(format!(
                    "one press of a person sent {} orders: {pressed:?}",
                    pressed.len()
                ));
            }
        }
        Ok(())
    }

    async fn admin_step(&mut self) -> Step {
        let id = [1u32, 2][self.rng.below(2)];
        let listed = self.listed.contains(&id);
        match self.rng.below(100) {
            0..=29 if listed => {
                let flatten = self.rng.flag();
                let keep = !flatten && self.rng.flag();
                let stop =
                    json!({ "type": "kerfStop", "flatten": flatten, "keep_reduce_only": keep });
                self.act(id, stop).await?;
                self.heal();
                self.settle().await?;
                self.stopped.insert(id, self.mock.requests().len());
            }
            30..=54 if listed => {
                self.act(id, json!({ "type": "kerfResume" })).await?;
                self.stopped.remove(&id);
            }
            55..=64 => {
                let request = ApiRequest::BotResume { bot: id };
                self.person(
                    &format!("resume bot{id} after a trade of somebody else"),
                    request,
                )
                .await?;
                self.stopped.remove(&id);
            }
            65..=79 => {
                let paused = self.paused.is_none();
                self.person(
                    &format!("pause bots: {paused}"),
                    ApiRequest::ExtPause { paused },
                )
                .await?;
                self.heal();
                self.settle().await?;
                self.paused = paused.then(|| self.mock.requests().len());
            }
            // a person removes a bot: once a walk, and only the second (the first goes on to ask for its market)
            80..=89 if self.listed.len() == 2 => {
                let id = 2;
                self.listed.retain(|b| *b != id);
                if let Some(roster) = &self.roster {
                    roster.lock().unwrap().retain(|g| g.id != id);
                }
                self.act(id, json!({ "type": "kerfRemoved" })).await?;
                self.heal();
                self.settle().await?;
                self.removed.insert(id, self.mock.requests().len());
                self.stopped.remove(&id);
            }
            90..=94 => {
                self.person("stop all tasks", ApiRequest::StopAll).await?;
            }
            // a rule that is true at once and armed for LIVE: it closes a part of the position, or takes the makers off
            _ if self.rules < 2 => {
                use hl_engines::rules::{Action, MakerScope, Match, Rule, Trigger};
                let m = &MARKETS[self.rng.below(MARKETS.len())];
                let (what, action) = match self.rng.below(3) {
                    0 => (
                        "closes half",
                        Action::ClosePosition {
                            fraction: 0.5,
                            maker: false,
                        },
                    ),
                    1 => (
                        "closes all",
                        Action::ClosePosition {
                            fraction: 1.0,
                            maker: false,
                        },
                    ),
                    _ => (
                        "cancels the makers",
                        Action::CancelMakers {
                            scope: MakerScope::Market,
                        },
                    ),
                };
                let rule = Rule {
                    id: String::new(),
                    name: format!("c2 {what}"),
                    enabled: true,
                    coin: m.coin.into(),
                    match_: Match::All,
                    triggers: vec![Trigger::PriceAbove { px: 0.001 }],
                    actions: vec![action],
                    cooldown_s: 60,
                    max_fires_per_hour: 5,
                    max_notional_usd: None,
                    live: true,
                };
                self.rules += 1;
                self.tasks = true;
                self.person(
                    &format!("a rule on {} that {what}", m.coin),
                    ApiRequest::RulesSave(Box::new(rule)),
                )
                .await?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Another trader takes at the touch: what rests there of ours is filled.
    fn market_step(&mut self) {
        let m = &MARKETS[self.rng.below(MARKETS.len())];
        let sells = self.rng.flag();
        let sz = m.sizes[self.rng.below(m.sizes.len())];
        let px = if sells { m.bids[0].0 } else { m.asks[0].0 };
        self.mock.taker(m.coin, !sells, px, sz);
        self.note(format!(
            "  market: another trader {} {sz} {} at {px}",
            if sells { "sells" } else { "buys" },
            m.coin
        ));
    }

    async fn restart_step(&mut self) -> Step {
        let mut desk = self.desk.take().expect("a desk");
        desk.handle.shutdown().await;
        if self.rng.chance(40) {
            self.note("  (while the desk is closed)".into());
            self.market_step();
        }
        self.open().await;
        // PAUSE BOTS is asked for again as it was: whether a restart keeps it is not this walk's question
        if self.paused.is_some() {
            self.person("pause bots again", ApiRequest::ExtPause { paused: true })
                .await?;
        }
        Ok(())
    }

    /// A person switches the desk to PAPER and back: the desk starts again in the other mode on its folder. What is done
    /// in PAPER is practice: nothing of it goes to the exchange, and nothing of it is in the LIVE desk's count afterwards.
    async fn paper_step(&mut self) -> Step {
        let mut desk = self.desk.take().expect("a desk");
        desk.handle.shutdown().await;
        let before = self.mock.requests().len();
        let agent = Wallet::from_hex(&self.key).unwrap();
        let (mut paper, _ui) = paper_desk(&self.mock, self.user, agent, self.dir.clone());
        let wait = crate::test_timing::fuse(ANSWER);
        let m = &MARKETS[self.rng.below(MARKETS.len())];
        let (buy, sz) = (self.rng.flag(), m.sizes[self.rng.below(m.sizes.len())]);
        // the desk in PAPER reads the books of the same exchange: it is asked until it has one
        let deadline = Instant::now() + wait;
        let mut answer = Err("not asked".to_string());
        while Instant::now() < deadline {
            let coins = MARKETS.iter().map(|m| m.coin.to_string()).collect();
            let _ = paper.request(ApiRequest::Warm { coins }).await;
            let params: MarketOrderParams = serde_json::from_value(
                json!({ "coin": m.coin, "is_buy": buy, "size": sz.parse::<f64>().unwrap() }),
            )
            .unwrap();
            answer = paper.request(ApiRequest::MarketOrder(params)).await;
            if answer.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        self.note(format!(
            "  in PAPER: a person's market {} {sz} {} -> {}",
            if buy { "buy" } else { "sell" },
            m.coin,
            answer.as_ref().map_or_else(|e| e.clone(), short)
        ));
        let practice = BotGrant {
            mode: BotMode::Paper,
            ..bot(7)
        };
        let c = format!("0x{:032x}", (7u128 << 64) | u128::from(self.next_cloid));
        self.next_cloid += 1;
        // (on the other market: where the person has just traded, a bot opens nothing)
        let m = MARKETS.iter().find(|other| other.coin != m.coin).unwrap();
        let sz = m.sizes[0];
        let px = if buy { m.cross.0 } else { m.cross.1 };
        let action = json!({ "type": "order", "grouping": "na", "orders": [Self::order(m, buy, px, sz, false, "Ioc", &c)] });
        let request = ApiRequest::BotAction {
            grant: practice,
            action,
            cap_usd: 1_000.0,
            request: None,
        };
        let answer = tokio::time::timeout(wait, paper.request(request)).await;
        self.note(format!(
            "  in PAPER: a practice bot's IOC {} {sz} {} -> {}",
            if buy { "buy" } else { "sell" },
            m.coin,
            match &answer {
                Ok(Ok(answer)) => short(answer),
                Ok(Err(text)) => text.clone(),
                Err(_) => "no answer".to_string(),
            }
        ));
        if answer.is_err() {
            return Err(format!(
                "no answer to a practice bot's order in {wait:?} (the desk in PAPER)"
            ));
        }
        if self.rng.chance(40) {
            self.market_step();
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
        paper.shutdown().await;
        let sent: Vec<String> = self.mock.requests()[before..]
            .iter()
            .map(|r| r.kind().to_string())
            .collect();
        if !sent.is_empty() {
            return Err(format!("the desk in PAPER sent to the exchange: {sent:?}"));
        }
        self.open().await;
        if self.paused.is_some() {
            self.person("pause bots again", ApiRequest::ExtPause { paused: true })
                .await?;
        }
        Ok(())
    }

    fn fault(&mut self) {
        let m = &MARKETS[self.rng.below(MARKETS.len())];
        let text = match self.rng.below(8) {
            0 => {
                self.mock.fail_exchange(502, 1, true);
                "the next request is carried out and its answer is lost".to_string()
            }
            1 => {
                self.mock.fail_exchange(502, 1, false);
                "the next request is lost".to_string()
            }
            2 => {
                self.mock
                    .refuse(m.coin, None, "Insufficient margin to place order.", 1);
                format!("the next order on {} is refused", m.coin)
            }
            3 => {
                self.mock.delay_answers(350);
                "answers come 350 ms late".to_string()
            }
            4 => {
                self.mock.drop_order_updates(true);
                "the order updates are dropped".to_string()
            }
            5 => format!("{} sockets fall silent", self.mock.silence_sockets()),
            6 => {
                self.mock.duplicate_fills(true);
                "every fill is told twice".to_string()
            }
            _ => {
                self.mock.delay_arrival(250);
                "requests arrive 250 ms late".to_string()
            }
        };
        self.note(format!("  fault: {text}"));
    }

    fn heal(&self) {
        self.mock.heal();
        self.mock.delay_answers(0);
        self.mock.drop_order_updates(false);
        self.mock.duplicate_fills(false);
        self.mock.delay_arrival(0);
    }

    async fn step(&mut self, n: usize) -> Step {
        self.refill();
        let kind = self.rng.below(100);
        self.note(format!("step {n}"));
        if kind < 92 && self.rng.chance(30) {
            self.fault();
        }
        match kind {
            0..=41 => {
                let id = [1u32, 2][self.rng.below(2)];
                // a removed bot's token opens no door: nothing of it reaches the core
                let id = if self.listed.contains(&id) { id } else { 1 };
                self.bot_step(id).await?;
            }
            42..=69 => self.person_step().await?,
            70..=80 => self.admin_step().await?,
            81..=91 => self.market_step(),
            92..=96 => self.restart_step().await?,
            _ => self.paper_step().await?,
        }
        self.heal();
        self.settle().await?;
        self.check()
    }

    async fn end(mut self) {
        if let Some(mut desk) = self.desk.take() {
            desk.handle.shutdown().await;
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// The desk of the walk in PAPER: built as `LiveDesk::start_tweaked` builds the LIVE one, on the same folder, with the
/// same account and agent, reading the same exchange.
fn paper_desk(
    mock: &MockExchange,
    user: Address,
    agent: Wallet,
    dir: PathBuf,
) -> (CoreHandle, broadcast::Receiver<Arc<str>>) {
    let defaults = Config::default();
    let testnet = AccountSection {
        account_address: user.to_hex(),
        ..defaults.testnet.clone()
    };
    let cfg = Config {
        path: dir.join(crate::config::DEFAULT_CONFIG_FILE),
        testnet,
        ..defaults
    };
    let (tx, rx) = mpsc::unbounded_channel();
    let (ui, ui_rx) = broadcast::channel(4_096);
    let socket = |wrap: fn(WsMessage) -> CoreMsg| {
        let tx = tx.clone();
        WsClient::spawn_test_endpoint(mock.ws_url.clone(), move |message| {
            let _ = tx.send(wrap(message));
        })
        .expect("a socket to the mock")
    };
    let links = Links {
        tx: tx.clone(),
        ui,
        client: Arc::new(
            HlClient::with_test_endpoint(Network::Testnet, &mock.api_url)
                .expect("a client of the mock"),
        ),
        ws: socket(CoreMsg::Ws),
        ws_coarse: socket(CoreMsg::WsCoarse),
        ws_radar: socket(CoreMsg::WsRadar),
        ext: ExtLink::detached(),
    };
    let accounts = cfg.accounts(Network::Testnet);
    let journal = journal_path(&cfg, Network::Testnet, ExecMode::Paper, Some(user));
    let mut core = new_core(
        cfg,
        Network::Testnet,
        ExecMode::Paper,
        ExecMode::Paper,
        Vec::new(),
        Some(user),
        Some(agent),
        accounts,
        links,
    );
    core.cloid_tag = super::next_cloid_tag();
    core.journal = Some(crate::journal::Journal::open(
        journal,
        crate::journal::JOURNAL_LIMIT,
    ));
    core.standing = crate::standing::StandingStore::open(crate::standing::standing_file(
        &dir,
        &Network::Testnet.to_string(),
        true,
        Some(&user.to_hex()),
    ));
    core.bot_open_memory();
    let copy = core.copy_tx.clone();
    let epoch = core.panic.epoch.clone();
    let task = tokio::spawn(core.run(rx));
    let handle = CoreHandle {
        tx,
        network: Network::Testnet,
        exec_mode: ExecMode::Paper,
        requested_mode: ExecMode::Paper,
        live_blockers: Vec::new(),
        copy,
        epoch,
        task: Some(task),
    };
    (handle, ui_rx)
}

/// One walk: `Err` names the rule that broke, with the steps that led to it.
async fn walk(seed: u64, steps: usize) -> Result<(), String> {
    let mut walk = Walk::start(seed).await;
    let mut outcome = walk.settle().await;
    for n in 1..=steps {
        if outcome.is_err() {
            break;
        }
        outcome = walk.step(n).await;
    }
    let outcome = outcome.map_err(|broke| {
        format!(
            "C2 seed {seed}: {broke}\n--- the walk ---\n{}\n--- what there is ---\n{}",
            walk.trace.join("\n"),
            walk.what_there_is()
        )
    });
    walk.end().await;
    outcome
}

/// Walks the seeds one after another and fails at the end with every seed that broke a rule.
async fn walks(seeds: impl Iterator<Item = u64>, steps: usize) {
    let mut broke = Vec::new();
    for seed in seeds {
        let outcome = std::panic::AssertUnwindSafe(walk(seed, steps))
            .catch_unwind()
            .await;
        match outcome {
            Ok(Ok(())) => println!("C2 OK seed={seed} steps={steps}"),
            Ok(Err(text)) => {
                println!("C2 FAIL seed={seed}\n{text}\nC2 END seed={seed}");
                broke.push(seed);
            }
            Err(_) => {
                println!("C2 PANIC seed={seed}");
                broke.push(seed);
            }
        }
    }
    assert!(
        broke.is_empty(),
        "C2: these seeds broke a rule (see `C2 FAIL` above; one again: KERF_C2_FROM=<seed> KERF_C2_COUNT=1): {broke:?}"
    );
}

fn env(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(default)
}

/// A few short walks with every run of the library.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn c2_a_few_short_walks_keep_the_rules() {
    walks(1..=3, 12).await;
}

/// The seeds `KERF_C2_FROM .. KERF_C2_FROM + KERF_C2_COUNT` whose number leaves `part` when divided by 8: eight tests
/// that run side by side.
async fn many(part: u64) {
    let (from, count, steps) = (
        env("KERF_C2_FROM", 1),
        env("KERF_C2_COUNT", 200),
        env("KERF_C2_STEPS", 30) as usize,
    );
    walks((from..from + count).filter(|seed| seed % 8 == part), steps).await;
}

macro_rules! c2_many {
    ($($name:ident: $part:expr,)*) => {$(
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        #[ignore = "the long random walk: run by name, with KERF_C2_FROM / KERF_C2_COUNT / KERF_C2_STEPS"]
        async fn $name() {
            many($part).await;
        }
    )*};
}

c2_many! {
    c2_many_0: 0,
    c2_many_1: 1,
    c2_many_2: 2,
    c2_many_3: 3,
    c2_many_4: 4,
    c2_many_5: 5,
    c2_many_6: 6,
    c2_many_7: 7,
}
